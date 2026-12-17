import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { Database } from '../database/database.service.js';
import type { LedgerJournal, LedgerPosting, WalletHold, WalletRecord } from '../database/entities.js';

export interface PostJournalInput {
  sourceKey: string;
  kind: LedgerJournal['kind'];
  billingAccountId?: string;
  orderId?: string;
  refundId?: string;
  withdrawalId?: string;
  movementId?: string;
  postings: LedgerPosting[];
  actor: string;
  note?: string;
  /** Optional wallet projection delta applied atomically with this journal entry. */
  walletDelta?: {
    billingAccountId: string;
    availableDeltaVnd?: number;
    withdrawableDeltaVnd?: number;
    pendingRefundDeltaVnd?: number;
  };
}

export function encodeTimeIdCursor(createdAt: Date, id: string): string {
  return `${createdAt.toISOString()}|${id}`;
}

export function parseTimeIdCursor(cursor: string): { createdAt: Date; id: string } {
  const parts = cursor.split('|');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ApiError('invalid_cursor', 'The pagination cursor is invalid.', 400);
  }
  const ms = Date.parse(parts[0]);
  if (!Number.isFinite(ms)) {
    throw new ApiError('invalid_cursor', 'The pagination cursor timestamp is invalid.', 400);
  }
  return { createdAt: new Date(ms), id: parts[1] };
}

export function assertBalancedPostings(postings: readonly LedgerPosting[]): number {
  if (!postings.length) throw new ApiError('unbalanced_journal', 'A ledger journal must contain at least two postings.', 500);
  let debits = 0;
  let credits = 0;
  for (const p of postings) {
    if (!Number.isSafeInteger(p.amountVnd) || p.amountVnd <= 0) {
      throw new ApiError('invalid_ledger_amount', 'Ledger postings require positive integer VND amounts.', 400);
    }
    if (p.direction === 'debit') debits += p.amountVnd;
    else credits += p.amountVnd;
  }
  if (debits !== credits || debits <= 0) {
    throw new ApiError('unbalanced_journal', 'Double-entry journal debits must strictly equal credits.', 500);
  }
  return debits;
}

@Injectable()
export class LedgerService {
  constructor(
    private readonly db: Database,
    private readonly audit: AuditService,
  ) {}

  async getWallet(billingAccountId: string, session?: ClientSession): Promise<WalletRecord> {
    const wallet = await this.db.collection('wallets').findOne({ billingAccountId }, { session });
    if (!wallet) throw new ApiError('not_found', 'Wallet not found.', 404);
    return wallet;
  }

  /**
   * Append a balanced double-entry journal idempotently on `sourceKey` and update materialized wallet projection.
   */
  async postJournal(input: PostJournalInput, session: ClientSession): Promise<{ journal: LedgerJournal; created: boolean }> {
    assertBalancedPostings(input.postings);
    const existing = await this.db.collection('ledger_journals').findOne({ sourceKey: input.sourceKey }, { session });
    if (existing) return { journal: existing, created: false };

    const now = await this.db.primaryTime(session);
    const journal: LedgerJournal = {
      _id: randomUUID(),
      sourceKey: input.sourceKey,
      kind: input.kind,
      ...(input.billingAccountId ? { billingAccountId: input.billingAccountId } : {}),
      ...(input.orderId ? { orderId: input.orderId } : {}),
      ...(input.refundId ? { refundId: input.refundId } : {}),
      ...(input.withdrawalId ? { withdrawalId: input.withdrawalId } : {}),
      ...(input.movementId ? { movementId: input.movementId } : {}),
      currency: 'VND',
      postings: input.postings.map((p) => ({ ...p })),
      actor: input.actor,
      ...(input.note ? { note: input.note } : {}),
      createdAt: now,
    };

    try {
      await this.db.collection('ledger_journals').insertOne(journal, { session });
    } catch (error) {
      if (isDuplicate(error)) {
        const raced = await this.db.collection('ledger_journals').findOne({ sourceKey: input.sourceKey }, { session });
        if (raced) return { journal: raced, created: false };
      }
      throw error;
    }

    if (input.walletDelta) {
      const { billingAccountId, availableDeltaVnd = 0, withdrawableDeltaVnd = 0, pendingRefundDeltaVnd = 0 } = input.walletDelta;
      await this.db.lockState(`wallet:${billingAccountId}`, session);
      const wallet = await this.getWallet(billingAccountId, session);
      if (wallet.frozen && (availableDeltaVnd < 0 || withdrawableDeltaVnd < 0)) {
        throw new ApiError('wallet_frozen', 'Wallet financial operations are temporarily paused pending reconciliation.', 409);
      }
      const nextAvailable = wallet.availableVnd + availableDeltaVnd;
      const nextWithdrawable = Math.max(0, Math.min(nextAvailable, wallet.withdrawableVnd + withdrawableDeltaVnd));
      const nextPendingRefund = Math.max(0, wallet.pendingRefundVnd + pendingRefundDeltaVnd);
      if (nextAvailable < 0) {
        throw new ApiError('insufficient_wallet_balance', 'Insufficient available wallet balance.', 409);
      }
      const updated = await this.db.collection('wallets').updateOne(
        { _id: wallet._id, version: wallet.version },
        {
          $set: {
            availableVnd: nextAvailable,
            withdrawableVnd: nextWithdrawable,
            pendingRefundVnd: nextPendingRefund,
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        { session },
      );
      if (updated.modifiedCount !== 1) throw new ApiError('version_conflict', 'Wallet updated concurrently.', 409);
    }

    return { journal, created: true };
  }

  /**
   * Place a hold on wallet funds (immediately reduces available balance without recording expenditure).
   * Enforces `available >= debit` (and `withdrawable >= debit` for withdrawals) atomically.
   */
  async createHold(params: {
    billingAccountId: string;
    purpose: WalletHold['purpose'];
    referenceId: string;
    amountVnd: number;
    requireWithdrawableOnly?: boolean;
    expiresAt?: Date;
    session: ClientSession;
  }): Promise<WalletHold> {
    if (!Number.isSafeInteger(params.amountVnd) || params.amountVnd <= 0) {
      throw new ApiError('invalid_amount', 'Hold amount must be a positive integer VND amount.', 400);
    }
    const existing = await this.db.collection('wallet_holds').findOne(
      { billingAccountId: params.billingAccountId, purpose: params.purpose, referenceId: params.referenceId },
      { session: params.session },
    );
    if (existing) return existing;

    const now = await this.db.lockState(`wallet:${params.billingAccountId}`, params.session);
    const wallet = await this.getWallet(params.billingAccountId, params.session);
    if (wallet.frozen) {
      throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation.', 409);
    }
    if (wallet.availableVnd < params.amountVnd) {
      throw new ApiError('insufficient_wallet_balance', 'Insufficient available wallet balance.', 409);
    }
    if (params.requireWithdrawableOnly && wallet.withdrawableVnd < params.amountVnd) {
      throw new ApiError('insufficient_withdrawable_balance', 'Insufficient withdrawable balance.', 409);
    }

    const withdrawablePartVnd = params.requireWithdrawableOnly
      ? params.amountVnd
      : Math.min(wallet.withdrawableVnd, params.amountVnd);

    const updated = await this.db.collection('wallets').updateOne(
      { _id: wallet._id, version: wallet.version, availableVnd: { $gte: params.amountVnd } },
      {
        $inc: {
          availableVnd: -params.amountVnd,
          heldVnd: params.amountVnd,
          withdrawableVnd: -withdrawablePartVnd,
          version: 1,
        },
        $set: { updatedAt: now },
      },
      { session: params.session },
    );
    if (updated.modifiedCount !== 1) throw new ApiError('insufficient_wallet_balance', 'Insufficient available wallet balance.', 409);

    const hold: WalletHold = {
      _id: randomUUID(),
      walletId: wallet._id,
      billingAccountId: params.billingAccountId,
      purpose: params.purpose,
      referenceId: params.referenceId,
      amountVnd: params.amountVnd,
      withdrawablePartVnd,
      status: 'active',
      ...(params.expiresAt ? { expiresAt: params.expiresAt } : {}),
      createdAt: now,
      updatedAt: now,
    };
    await this.db.collection('wallet_holds').insertOne(hold, { session: params.session });
    return hold;
  }

  /** Release an active hold once, restoring available & withdrawable funds. */
  async releaseHold(holdId: string, session: ClientSession): Promise<boolean> {
    const hold = await this.db.collection('wallet_holds').findOne({ _id: holdId }, { session });
    if (!hold || hold.status !== 'active') return false;
    const now = await this.db.lockState(`wallet:${hold.billingAccountId}`, session);
    const claimed = await this.db.collection('wallet_holds').updateOne(
      { _id: hold._id, status: 'active' },
      { $set: { status: 'released', updatedAt: now } },
      { session },
    );
    if (claimed.modifiedCount !== 1) return false;

    const wallet = await this.getWallet(hold.billingAccountId, session);
    await this.db.collection('wallets').updateOne(
      { _id: wallet._id, version: wallet.version },
      {
        $inc: {
          availableVnd: hold.amountVnd,
          heldVnd: -hold.amountVnd,
          withdrawableVnd: hold.withdrawablePartVnd,
          version: 1,
        },
        $set: { updatedAt: now },
      },
      { session },
    );
    return true;
  }

  /** Capture an active hold into expenditure (caller posts corresponding Debit wallet_liability journal in same tx). */
  async captureHold(holdId: string, session: ClientSession): Promise<WalletHold> {
    const hold = await this.db.collection('wallet_holds').findOne({ _id: holdId }, { session });
    if (!hold || hold.status !== 'active') {
      throw new ApiError('hold_unavailable', 'Wallet hold is no longer active.', 409);
    }
    const now = await this.db.lockState(`wallet:${hold.billingAccountId}`, session);
    const wallet = await this.getWallet(hold.billingAccountId, session);
    if (wallet.frozen) {
      throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation and cannot capture held funds.', 409);
    }
    const claimed = await this.db.collection('wallet_holds').updateOne(
      { _id: hold._id, status: 'active' },
      { $set: { status: 'captured', updatedAt: now } },
      { session },
    );
    if (claimed.modifiedCount !== 1) throw new ApiError('hold_unavailable', 'Wallet hold changed concurrently.', 409);

    const updated = await this.db.collection('wallets').updateOne(
      { _id: wallet._id, version: wallet.version, frozen: { $ne: true } },
      { $inc: { heldVnd: -hold.amountVnd, version: 1 }, $set: { updatedAt: now } },
      { session },
    );
    if (updated.modifiedCount !== 1) throw new ApiError('wallet_frozen', 'Wallet changed or was frozen concurrently.', 409);
    return { ...hold, status: 'captured', updatedAt: now };
  }

  /**
   * Reconstruct wallet balance directly from immutable double-entry ledger journals and verify projection.
   * Freezes the wallet and records an audit event if any discrepancy is detected.
   */
  async reconcileWallet(billingAccountId: string, actor = 'system:reconciler') {
    return this.db.transaction(async (session) => {
      const now = await this.db.lockState(`wallet:${billingAccountId}`, session);
      const wallet = await this.getWallet(billingAccountId, session);
      const journals = await this.db.collection('ledger_journals')
        .find({ billingAccountId }, { session })
        .toArray();
      let ledgerLiabilityVnd = 0;
      for (const j of journals) {
        for (const p of j.postings) {
          if (p.account !== 'wallet_liability') continue;
          ledgerLiabilityVnd += p.direction === 'credit' ? p.amountVnd : -p.amountVnd;
        }
      }
      const activeHolds = await this.db.collection('wallet_holds')
        .find({ billingAccountId, status: 'active' }, { session })
        .toArray();
      const activeHoldTotal = activeHolds.reduce((sum, h) => sum + h.amountVnd, 0);
      const expectedAvailable = ledgerLiabilityVnd - activeHoldTotal;
      const matched = wallet.availableVnd === expectedAvailable && wallet.heldVnd === activeHoldTotal;

      if (!matched && !wallet.frozen) {
        await this.db.collection('wallets').updateOne(
          { _id: wallet._id },
          { $set: { frozen: true, freezeReason: 'ledger_reconciliation_mismatch', updatedAt: now }, $inc: { version: 1 } },
          { session },
        );
        await this.audit.record(
          {
            actor,
            actorType: 'system',
            target: billingAccountId,
            action: 'wallet.reconciliation_mismatch',
            outcome: 'failure',
            metadata: { billingAccountId, reason: 'ledger_reconciliation_mismatch' },
          },
          session,
        );
      }

      return {
        billingAccountId,
        matched,
        ledgerLiabilityVnd,
        activeHoldTotalVnd: activeHoldTotal,
        expectedAvailableVnd: expectedAvailable,
        materializedAvailableVnd: wallet.availableVnd,
        materializedHeldVnd: wallet.heldVnd,
        frozen: !matched || wallet.frozen,
      };
    });
  }

  async listEntries(billingAccountId: string, limit = 25, cursor?: string) {
    const filter: Record<string, unknown> = { billingAccountId };
    if (cursor) {
      const parsed = parseTimeIdCursor(cursor);
      filter.$or = [
        { createdAt: { $lt: parsed.createdAt } },
        { createdAt: parsed.createdAt, _id: { $lt: parsed.id } },
      ];
    }
    const rows = await this.db.collection('ledger_journals')
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(limit + 1)
      .toArray();
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      items: page.map((j) => ({
        id: j._id,
        sourceKey: j.sourceKey,
        kind: j.kind,
        orderId: j.orderId ?? null,
        refundId: j.refundId ?? null,
        withdrawalId: j.withdrawalId ?? null,
        currency: j.currency,
        postings: j.postings,
        note: j.note ?? null,
        createdAt: j.createdAt.toISOString(),
      })),
      nextCursor: rows.length > limit && last ? encodeTimeIdCursor(last.createdAt, last._id) : null,
    };
  }
}
