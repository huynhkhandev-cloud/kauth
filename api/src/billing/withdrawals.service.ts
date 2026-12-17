import { financeFilter, financePage, type FinancePageQuery } from './finance-page.js';
import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { displayNameSchema, idSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type { BillingAccount, VerifiedBankAccount, WithdrawalRequest } from '../database/entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { vietnamDayKey } from './catalog.js';
import { CommerceService } from './commerce.service.js';
import { LedgerService } from './ledger.service.js';
import { normalizeBankAccount } from './sepay.service.js';

export const WITHDRAWAL_POLICY_V1 = {
  feeVnd: 0,
  minAmountVnd: 50_000,
  maxPerRequestVnd: 5_000_000,
  maxPerDayVnd: 10_000_000,
  timeZone: 'Asia/Ho_Chi_Minh',
} as const;

export const registerBankAccountInputSchema = z.object({
  bankCode: z.string().trim().min(2).max(24).regex(/^[A-Za-z0-9_-]+$/),
  bankName: displayNameSchema,
  accountNumber: z.string().trim().min(6).max(32).regex(/^[0-9A-Za-z]+$/),
  holderName: displayNameSchema,
}).strict();

export const verifyBankAccountInputSchema = z.object({
  evidence: z.string().trim().min(3).max(200),
}).strict();

export const createWithdrawalInputSchema = z.object({
  bankAccountId: idSchema,
  amountVnd: z.number().int().positive(),
  idempotencyKey: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
}).strict();

export const withdrawalVersionInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().max(300).optional(),
}).strict();

export const rejectWithdrawalInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  reason: z.string().trim().min(5).max(300),
}).strict();

export const submitTransferReferenceInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  bankReference: z.string().trim().min(3).max(128),
  actualPaidVnd: z.number().int().positive(),
  receiptReference: z.string().trim().max(256).optional(),
  note: z.string().trim().max(300).optional(),
}).strict();

export const reconcileWithdrawalInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  outcome: z.enum(['paid', 'failed']),
  bankReference: z.string().trim().min(3).max(128),
  movementId: idSchema.optional(),
  evidence: z.string().trim().min(5).max(300),
}).strict();

export const payoutReturnInputSchema = z.object({
  expectedVersion: z.number().int().positive(),
  returnMovementReference: z.string().trim().min(3).max(128),
  returnMovementId: idSchema.optional(),
  reason: z.string().trim().min(5).max(300),
}).strict();

export interface BankDestinationSnapshot {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  holderName: string;
}

function maskAccountNumber(num: string): string {
  const clean = num.trim();
  if (clean.length <= 4) return '****';
  return `${'*'.repeat(Math.max(4, clean.length - 4))}${clean.slice(-4)}`;
}

@Injectable()
export class WithdrawalsService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly commerce: CommerceService,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
  ) {}

  /* ============ VERIFIED BANK ACCOUNTS ============ */
  async listBankAccounts(userId: string, billingAccountId: string) {
    await this.commerce.authorizeBillingAccount(billingAccountId, userId, 'read');
    const rows = await this.db.collection('verified_bank_accounts')
      .find({ billingAccountId, status: { $ne: 'revoked' } })
      .sort({ createdAt: -1 })
      .toArray();
    return { items: rows.map(b => this.maskBankAccount(b)) };
  }

  async listPendingBankAccounts(query: FinancePageQuery = { limit: 100 }) {
    const rows = await this.db.collection('verified_bank_accounts')
      .find({ ...financeFilter(query, undefined, true), status: 'pending_verification' })
      .sort({ createdAt: 1, _id: 1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, b => this.maskBankAccount(b));
  }

  private maskBankAccount(b: VerifiedBankAccount) {
    return {
      id: b._id,
      billingAccountId: b.billingAccountId,
      bankCode: b.bankCode,
      bankName: b.bankName,
      accountMasked: b.accountMasked,
      holderName: b.holderName,
      status: b.status,
      verifiedAt: b.verifiedAt?.toISOString() ?? null,
      createdAt: b.createdAt.toISOString(),
    };
  }

  async registerBankAccount(principal: Principal, billingAccountId: string, input: z.infer<typeof registerBankAccountInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const account = await this.commerce.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.primaryTime(session);
      const id = randomUUID();
      const snapshot: BankDestinationSnapshot = {
        bankCode: input.bankCode.toUpperCase(),
        bankName: input.bankName,
        accountNumber: input.accountNumber,
        holderName: input.holderName,
      };
      const doc: VerifiedBankAccount = {
        _id: id,
        billingAccountId,
        bankCode: snapshot.bankCode,
        bankName: snapshot.bankName,
        accountMasked: maskAccountNumber(snapshot.accountNumber),
        holderName: snapshot.holderName,
        detailsSealed: this.keys.seal(snapshot, `bank:${billingAccountId}:${id}`),
        status: 'pending_verification',
        createdBy: user._id,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('verified_bank_accounts').insertOne(doc, { session });
      await this.audit.record(
        {
          actor: user._id,
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          target: doc._id,
          action: 'wallet.bank_account_added',
          metadata: { billingAccountId },
        },
        session,
      );
      return {
        id: doc._id,
        bankCode: doc.bankCode,
        bankName: doc.bankName,
        accountMasked: doc.accountMasked,
        holderName: doc.holderName,
        status: doc.status,
      };
    });
  }

  async verifyBankAccountAdmin(principal: Principal, bankAccountId: string, input: z.infer<typeof verifyBankAccountInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:review', fresh: true, mfa: true });
      const now = await this.db.primaryTime(session);
      const bank = await this.db.collection('verified_bank_accounts').findOneAndUpdate(
        { _id: bankAccountId, status: 'pending_verification' },
        { $set: { status: 'verified', verifiedAt: now, verifiedBy: user._id, updatedAt: now } },
        { returnDocument: 'after', session },
      );
      if (!bank) throw new ApiError('not_found', 'Pending bank account not found.', 404);
      await this.audit.record(
        { actor: user._id, target: bank._id, action: 'wallet.bank_account_verified', metadata: { billingAccountId: bank.billingAccountId, reason: input.evidence } },
        session,
      );
      return { id: bank._id, status: bank.status, verifiedAt: now.toISOString() };
    });
  }

  async revokeBankAccount(principal: Principal, billingAccountId: string, bankAccountId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.commerce.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.primaryTime(session);
      const res = await this.db.collection('verified_bank_accounts').updateOne(
        { _id: bankAccountId, billingAccountId, status: { $ne: 'revoked' } },
        { $set: { status: 'revoked', updatedAt: now } },
        { session },
      );
      if (!res.matchedCount) throw new ApiError('not_found', 'Bank account not found.', 404);
      await this.audit.record({ actor: user._id, target: bankAccountId, action: 'wallet.bank_account_revoked', metadata: { billingAccountId } }, session);
      return { revoked: true, id: bankAccountId };
    });
  }

  /* ============ WITHDRAWAL SUBMISSION & USER CANCELLATION ============ */
  async submitWithdrawal(principal: Principal, billingAccountId: string, input: z.infer<typeof createWithdrawalInputSchema>) {
    return this.db.transaction(async (session) => {
      // Fresh MFA required for every withdrawal submission (docs/25)
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const account = await this.commerce.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`withdrawal:${billingAccountId}`, session);

      // Idempotent return if same account + idempotencyKey
      const existing = await this.db.collection('withdrawal_requests').findOne(
        { billingAccountId, idempotencyKey: input.idempotencyKey },
        { session },
      );
      if (existing) {
        if (existing.amountVnd !== input.amountVnd || existing.bankAccountId !== input.bankAccountId) {
          throw new ApiError('idempotency_conflict', 'This idempotency key was already used with different withdrawal parameters.', 409);
        }
        return this.serialize(existing);
      }

      if (!this.settings.get('KSSO_WITHDRAWALS_ENABLED')) {
        throw new ApiError('withdrawals_disabled', 'Wallet withdrawals are not currently enabled.', 503);
      }

      if (input.amountVnd < WITHDRAWAL_POLICY_V1.minAmountVnd) {
        throw new ApiError('below_min_withdrawal', `Minimum withdrawal amount is ${WITHDRAWAL_POLICY_V1.minAmountVnd} VND.`, 400);
      }
      if (input.amountVnd > WITHDRAWAL_POLICY_V1.maxPerRequestVnd) {
        throw new ApiError('above_max_withdrawal', `Maximum single withdrawal amount is ${WITHDRAWAL_POLICY_V1.maxPerRequestVnd} VND.`, 400);
      }

      const bank = await this.db.collection('verified_bank_accounts').findOne(
        { _id: input.bankAccountId, billingAccountId, status: 'verified' },
        { session },
      );
      if (!bank) {
        throw new ApiError('bank_account_unverified', 'Select a verified beneficiary bank account belonging to this billing account.', 400);
      }

      // Daily limit enforced in Asia/Ho_Chi_Minh timezone across submitted/active/completed requests
      const dayKeyVn = vietnamDayKey(now);
      const todayRows = await this.db.collection('withdrawal_requests').find(
        {
          billingAccountId,
          dayKeyVn,
          status: { $in: ['submitted', 'under_review', 'approved', 'transferring', 'reconciling', 'paid'] },
        },
        { projection: { amountVnd: 1 }, session },
      ).toArray();
      const todayUsed = todayRows.reduce((sum, r) => sum + r.amountVnd, 0);
      if (todayUsed + input.amountVnd > WITHDRAWAL_POLICY_V1.maxPerDayVnd) {
        throw new ApiError(
          'daily_withdrawal_limit_exceeded',
          `Daily withdrawal limit (${WITHDRAWAL_POLICY_V1.maxPerDayVnd} VND in Asia/Ho_Chi_Minh) exceeded. Remaining today: ${Math.max(0, WITHDRAWAL_POLICY_V1.maxPerDayVnd - todayUsed)} VND.`,
          409,
        );
      }

      const withdrawalId = randomUUID();
      const wallet = await this.ledger.getWallet(billingAccountId, session);
      // Immediately place hold requiring withdrawable-eligible funds ONLY (docs/25)
      const hold = await this.ledger.createHold({
        billingAccountId,
        purpose: 'withdrawal',
        referenceId: withdrawalId,
        amountVnd: input.amountVnd,
        requireWithdrawableOnly: true,
        session,
      });

      // Snapshot immutable bank destination at submission time (later edits cannot alter in-flight destination)
      const rawBankDetails = this.keys.open<BankDestinationSnapshot>(bank.detailsSealed, `bank:${billingAccountId}:${bank._id}`);
      const destinationSnapshotSealed = this.keys.seal(rawBankDetails, `withdrawal_dest:${withdrawalId}`);

      const feeVnd = WITHDRAWAL_POLICY_V1.feeVnd;
      const netVnd = input.amountVnd - feeVnd;
      const doc: WithdrawalRequest = {
        _id: withdrawalId,
        withdrawalCode: `WDR-${dayKeyVn.replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`,
        billingAccountId,
        walletId: wallet._id,
        idempotencyKey: input.idempotencyKey,
        amountVnd: input.amountVnd,
        feeVnd,
        netVnd,
        dayKeyVn,
        bankAccountId: bank._id,
        destinationMasked: `${bank.bankCode} ${bank.accountMasked} (${bank.holderName})`,
        destinationSnapshotSealed,
        holdId: hold._id,
        status: 'submitted',
        requestedBy: user._id,
        timeline: [{ status: 'submitted', at: now, actor: user._id }],
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('withdrawal_requests').insertOne(doc, { session });

      await this.notifyStatusChange(account, doc, session);
      await this.audit.record(
        {
          actor: user._id,
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          target: doc._id,
          action: 'withdrawal.submitted',
          metadata: { billingAccountId, withdrawalId: doc._id, amountVnd: doc.amountVnd },
        },
        session,
      );
      return this.serialize(doc);
    });
  }

  async listAccountWithdrawals(userId: string, billingAccountId: string, query: FinancePageQuery = {limit: 100}) {
    await this.commerce.authorizeBillingAccount(billingAccountId, userId, 'read');
    const rows = await this.db.collection('withdrawal_requests').find({ ...financeFilter(query), billingAccountId })
      .sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, row => this.serialize(row));
  }

  async getAccountWithdrawal(userId: string, billingAccountId: string, withdrawalId: string) {
    await this.commerce.authorizeBillingAccount(billingAccountId, userId, 'read');
    const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId, billingAccountId });
    if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
    return this.serialize(doc);
  }

  async cancelByOwner(principal: Principal, billingAccountId: string, withdrawalId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      const account = await this.commerce.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`withdrawal:${billingAccountId}`, session);
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId, billingAccountId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.status !== 'submitted' && doc.status !== 'under_review') {
        throw new ApiError('invalid_state', 'Only submitted or under_review withdrawals can be cancelled by the owner.', 409);
      }

      if (doc.holdId) await this.ledger.releaseHold(doc.holdId, session);
      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: { $in: ['submitted', 'under_review'] }, version: doc.version },
        {
          $set: { status: 'cancelled', updatedAt: now },
          $push: { timeline: { status: 'cancelled', at: now, actor: user._id, note: 'Cancelled by wallet owner' } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: updated._id, action: 'withdrawal.cancelled', metadata: { billingAccountId, withdrawalId: updated._id } },
        session,
      );
      return this.serialize(updated);
    });
  }

  /* ============ FINANCE ADMIN STATE MACHINE (SEPARATION OF DUTIES) ============ */
  async listAdminWithdrawals(status?: WithdrawalRequest['status'], query: FinancePageQuery = { limit: 100 }) {
    const filter = { ...financeFilter(query, 'withdrawalCode'), ...(status ? { status } : {}) };
    const rows = await this.db.collection('withdrawal_requests').find(filter)
      .sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, (row) => this.serialize(row));
  }

  async claimReview(principal: Principal, withdrawalId: string, input: z.infer<typeof withdrawalVersionInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:review', mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.requestedBy === user._id) throw new ApiError('separation_of_duties', 'You cannot review your own withdrawal request.', 403);
      if (doc.status !== 'submitted') throw new ApiError('invalid_state', 'Withdrawal must be in submitted status.', 409);
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'submitted', version: doc.version },
        {
          $set: { status: 'under_review', reviewedBy: user._id, updatedAt: now },
          $push: { timeline: { status: 'under_review', at: now, actor: user._id, ...(input.note ? { note: input.note } : {}) } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      await this.audit.record({ actor: user._id, target: doc._id, action: 'withdrawal.under_review', metadata: { withdrawalId: doc._id } }, session);
      return this.serialize(updated);
    });
  }

  async rejectWithdrawal(principal: Principal, withdrawalId: string, input: z.infer<typeof rejectWithdrawalInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:review', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.status !== 'submitted' && doc.status !== 'under_review') {
        throw new ApiError('invalid_state', 'Only submitted or under_review withdrawals can be rejected.', 409);
      }
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      if (doc.holdId) await this.ledger.releaseHold(doc.holdId, session);
      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, version: doc.version },
        {
          $set: { status: 'rejected', rejectionReason: input.reason, reviewedBy: user._id, updatedAt: now },
          $push: { timeline: { status: 'rejected', at: now, actor: user._id, note: input.reason } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const account = await this.db.collection('billing_accounts').findOne({ _id: doc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record({ actor: user._id, target: doc._id, action: 'withdrawal.rejected', metadata: { withdrawalId: doc._id } }, session);
      return this.serialize(updated);
    });
  }

  async approveWithdrawal(principal: Principal, withdrawalId: string, input: z.infer<typeof withdrawalVersionInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:approve', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.requestedBy === user._id) throw new ApiError('separation_of_duties', 'You cannot approve your own withdrawal request.', 403);
      if (doc.status !== 'under_review') throw new ApiError('invalid_state', 'Withdrawal must be under_review before approval.', 409);
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      // Re-verify beneficiary bank account is still verified/active and wallet is not frozen BEFORE approving (docs/25)
      const bank = await this.db.collection('verified_bank_accounts').findOne(
        { _id: doc.bankAccountId, billingAccountId: doc.billingAccountId, status: 'verified' },
        { session },
      );
      if (!bank) {
        throw new ApiError('bank_account_revoked', 'Beneficiary bank account has been revoked or is no longer verified.', 409);
      }
      const wallet = await this.ledger.getWallet(doc.billingAccountId, session);
      if (wallet.frozen) {
        throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation and cannot approve withdrawals.', 409);
      }

      if (!doc.holdId) throw new ApiError('hold_missing', 'Withdrawal wallet hold missing.', 500);
      await this.ledger.captureHold(doc.holdId, session);
      await this.ledger.postJournal(
        {
          sourceKey: `withdrawal:${doc._id}:approved`,
          kind: 'withdrawal_approved',
          billingAccountId: doc.billingAccountId,
          withdrawalId: doc._id,
          postings: [
            { account: 'wallet_liability', direction: 'debit', amountVnd: doc.amountVnd },
            { account: 'withdrawal_payable', direction: 'credit', amountVnd: doc.amountVnd },
          ],
          actor: user._id,
          note: `Approved withdrawal ${doc.withdrawalCode}`,
        },
        session,
      );

      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'under_review', version: doc.version },
        {
          $set: { status: 'approved', approvedBy: user._id, updatedAt: now },
          $push: { timeline: { status: 'approved', at: now, actor: user._id, ...(input.note ? { note: input.note } : {}) } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const account = await this.db.collection('billing_accounts').findOne({ _id: doc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: doc._id, action: 'withdrawal.approved', metadata: { billingAccountId: doc.billingAccountId, withdrawalId: doc._id, amountVnd: doc.amountVnd } },
        session,
      );
      return this.serialize(updated);
    });
  }

  /**
   * Claim manual transfer execution: enforces approver !== payer, generates unique bank transfer memo code,
   * and reveals full decrypted destination snapshot ONLY to the authorized payout operator.
   */
  async beginTransfer(principal: Principal, withdrawalId: string, input: z.infer<typeof withdrawalVersionInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:pay', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.requestedBy === user._id || doc.approvedBy === user._id) {
        throw new ApiError('separation_of_duties', 'Payout transfer must be initiated by a distinct finance operator (not the requester or approver).', 403);
      }

      // Idempotent recovery for the same claiming operator after a network disconnect (docs/25)
      if (doc.status === 'transferring') {
        if (doc.transferBy !== user._id) {
          throw new ApiError('version_conflict', 'Withdrawal transfer was already claimed by another operator.', 409);
        }
        if (input.expectedVersion !== doc.version && input.expectedVersion !== doc.version - 1) {
          throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
        }
        if (!doc.transferCode) throw new ApiError('invalid_state', 'Transfer code missing on claimed withdrawal.', 500);
        const destination = this.keys.open<BankDestinationSnapshot>(doc.destinationSnapshotSealed, `withdrawal_dest:${doc._id}`);
        return {
          ...this.serialize(doc),
          transferCode: doc.transferCode,
          payoutDestination: destination,
        };
      }

      if (doc.status !== 'approved') throw new ApiError('invalid_state', 'Withdrawal must be approved before beginning transfer.', 409);
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      const transferCode = `PAY-${doc.withdrawalCode.slice(-8)}-${randomBytes(2).toString('hex').toUpperCase()}`;
      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'approved', version: doc.version },
        {
          $set: { status: 'transferring', transferBy: user._id, transferCode, updatedAt: now },
          $push: { timeline: { status: 'transferring', at: now, actor: user._id, note: `Transfer code ${transferCode}` } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal transfer was already claimed by another operator.', 409);

      const destination = this.keys.open<BankDestinationSnapshot>(updated.destinationSnapshotSealed, `withdrawal_dest:${updated._id}`);
      await this.audit.record(
        { actor: user._id, target: updated._id, action: 'withdrawal.transfer_started', metadata: { withdrawalId: updated._id, amountVnd: updated.netVnd } },
        session,
      );
      return {
        ...this.serialize(updated),
        transferCode,
        payoutDestination: destination,
      };
    });
  }

  /** Read-only recovery of transferCode & immutable destination snapshot strictly for the claiming operator (docs/25). */
  async getClaimedTransferDetails(principal: Principal, withdrawalId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:pay', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.status !== 'transferring' || doc.transferBy !== user._id || !doc.transferCode) {
        throw new ApiError('forbidden', 'Only the operator currently executing this transfer may view its payout destination.', 403);
      }
      const destination = this.keys.open<BankDestinationSnapshot>(doc.destinationSnapshotSealed, `withdrawal_dest:${doc._id}`);
      return {
        ...this.serialize(doc),
        transferCode: doc.transferCode,
        payoutDestination: destination,
      };
    });
  }

  async submitTransferReference(principal: Principal, withdrawalId: string, input: z.infer<typeof submitTransferReferenceInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:pay', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.status !== 'transferring') throw new ApiError('invalid_state', 'Withdrawal must be in transferring status.', 409);
      if (doc.transferBy && doc.transferBy !== user._id) {
        throw new ApiError('forbidden', 'Only the operator who claimed this transfer may submit its bank reference.', 403);
      }
      if (doc.bankReference) {
        throw new ApiError('transfer_reference_immutable', 'A bank transfer reference has already been submitted for this withdrawal.', 409);
      }
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      const receiptSealed = input.receiptReference
        ? this.keys.seal({ receiptReference: input.receiptReference, submittedBy: user._id, at: now.toISOString() }, `withdrawal_receipt:${doc._id}`)
        : undefined;
      const amountMismatchNote = input.actualPaidVnd !== doc.netVnd
        ? ` [DISCREPANCY: paid ${input.actualPaidVnd} VND vs expected net ${doc.netVnd} VND]`
        : '';

      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'transferring', version: doc.version, bankReference: { $exists: false } },
        {
          $set: {
            status: 'reconciling',
            bankReference: input.bankReference.trim(),
            transferReferenceSubmittedAt: now,
            actualPaidVnd: input.actualPaidVnd,
            ...(receiptSealed ? { receiptSealed } : {}),
            updatedAt: now,
          },
          $push: {
            timeline: {
              status: 'reconciling',
              at: now,
              actor: user._id,
              note: `${input.note ?? 'Bank transfer submitted for reconciliation'}${amountMismatchNote}`,
            },
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const account = await this.db.collection('billing_accounts').findOne({ _id: doc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: doc._id, action: 'withdrawal.reference_submitted', metadata: { withdrawalId: doc._id, amountVnd: input.actualPaidVnd } },
        session,
      );
      return this.serialize(updated);
    });
  }

  async reconcileWithdrawal(principal: Principal, withdrawalId: string, input: z.infer<typeof reconcileWithdrawalInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:reconcile', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc) throw new ApiError('not_found', 'Withdrawal request not found.', 404);
      if (doc.status !== 'reconciling') throw new ApiError('invalid_state', 'Withdrawal must be in reconciling status.', 409);
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      const submittedRef = doc.bankReference?.trim();
      const reconcileRef = input.bankReference.trim();
      let reconciledMovementId: string | undefined;

      if (input.outcome === 'paid') {
        if (!submittedRef || doc.actualPaidVnd === undefined) {
          throw new ApiError('missing_transfer_reference', 'Transfer reference and actual paid amount must be submitted before marking paid.', 409);
        }
        if (reconcileRef !== submittedRef) {
          throw new ApiError(
            'payout_reference_mismatch',
            'Reconciliation bank reference does not match the submitted transfer reference. Keep in reconciling until resolved.',
            409,
          );
        }
        if (doc.actualPaidVnd !== doc.netVnd) {
          throw new ApiError(
            'payout_amount_mismatch',
            `Submitted paid amount (${doc.actualPaidVnd} VND) does not match expected net payout (${doc.netVnd} VND). Keep in reconciling until discrepancy is resolved.`,
            409,
          );
        }

        // Cross-check outbound bank movement strictly scoped to expected merchant/environment/source account (docs/21 & docs/25)
        const expectedMerchantId = String(this.settings.get('KSSO_SEPAY_MERCHANT_ID') ?? '').trim() || 'default';
        const expectedEnvironment = this.settings.get('KSSO_SEPAY_ENV') || 'production';
        const expectedAccountNorm = normalizeBankAccount(String(this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER') ?? '').trim());
        const movementScopeFilter: Record<string, unknown> = {
          provider: 'sepay',
          merchantId: expectedMerchantId,
          environment: expectedEnvironment,
          direction: 'out',
          ...(expectedAccountNorm ? { bankAccountNormalized: expectedAccountNorm } : {}),
        };

        const outboundMovement = input.movementId
          ? await this.db.collection('bank_movements').findOne({ _id: input.movementId, direction: 'out' }, { session })
          : await this.db.collection('bank_movements').findOne({ ...movementScopeFilter, bankReference: reconcileRef }, { session });

        if ((input.movementId || this.settings.get('KSSO_SEPAY_ENABLED')) && !outboundMovement) {
          throw new ApiError(
            'outbound_movement_not_found',
            'Matching outbound bank movement not found for the configured payout source account. Wait for SePay statement sync before settling payout.',
            409,
          );
        }
        if (outboundMovement) {
          await this.db.lockState(`movement:${outboundMovement._id}`, session);
          const lockedOutbound = await this.db.collection('bank_movements').findOne(
            { _id: outboundMovement._id, direction: 'out' },
            { session },
          );
          if (!lockedOutbound) {
            throw new ApiError(
              'outbound_movement_not_found',
              'Matching outbound bank movement is no longer available.',
              409,
            );
          }
          const outboundConflict = await this.db.collection('payment_review_cases').findOne(
            { movementId: lockedOutbound._id, reason: 'movement_data_conflict', status: 'open' },
            { session },
          );
          if (outboundConflict || lockedOutbound.allocationStatus === 'review_required') {
            throw new ApiError(
              'conflict_requires_audit',
              'This outbound bank movement has an unresolved data conflict or review hold. Resolve the review case before settling payout.',
              409,
            );
          }
          const sourceAccountMismatch =
            lockedOutbound.provider !== 'sepay'
            || lockedOutbound.merchantId !== expectedMerchantId
            || lockedOutbound.environment !== expectedEnvironment
            || (expectedAccountNorm.length > 0 && lockedOutbound.bankAccountNormalized !== expectedAccountNorm);
          if (sourceAccountMismatch) {
            throw new ApiError(
              'payout_source_account_mismatch',
              'Outbound bank movement does not belong to the configured SePay merchant, environment, and source bank account.',
              409,
            );
          }
          if (lockedOutbound.bankReference.trim() !== reconcileRef || lockedOutbound.amountVnd !== doc.netVnd) {
            throw new ApiError(
              'payout_movement_mismatch',
              `Outbound bank movement (${lockedOutbound.amountVnd} VND, ref ${lockedOutbound.bankReference}) does not match expected payout (${doc.netVnd} VND, ref ${reconcileRef}).`,
              409,
            );
          }
          if (lockedOutbound.allocatedWithdrawalId && lockedOutbound.allocatedWithdrawalId !== doc._id) {
            throw new ApiError('movement_already_allocated', 'This outbound bank movement is already linked to another withdrawal.', 409);
          }
          await this.db.collection('bank_movements').updateOne(
            { _id: lockedOutbound._id },
            { $set: { allocationStatus: 'allocated', allocatedWithdrawalId: doc._id, updatedAt: now } },
            { session },
          );
          reconciledMovementId = lockedOutbound._id;
        }

        await this.ledger.postJournal(
          {
            sourceKey: `withdrawal:${doc._id}:paid`,
            kind: 'withdrawal_paid',
            billingAccountId: doc.billingAccountId,
            withdrawalId: doc._id,
            ...(reconciledMovementId ? { movementId: reconciledMovementId } : {}),
            postings: [
              { account: 'withdrawal_payable', direction: 'debit', amountVnd: doc.amountVnd },
              { account: 'bank_clearing', direction: 'credit', amountVnd: doc.amountVnd },
            ],
            actor: user._id,
            note: `Reconciled bank payout ${doc.withdrawalCode}: ${input.evidence}`,
          },
          session,
        );
      } else {
        // Bank confirmed failure/return -> reverse withdrawal_payable back into wallet available & withdrawable
        await this.ledger.postJournal(
          {
            sourceKey: `withdrawal:${doc._id}:failed_reversal`,
            kind: 'withdrawal_failed_reversal',
            billingAccountId: doc.billingAccountId,
            withdrawalId: doc._id,
            postings: [
              { account: 'withdrawal_payable', direction: 'debit', amountVnd: doc.amountVnd },
              { account: 'wallet_liability', direction: 'credit', amountVnd: doc.amountVnd },
            ],
            actor: user._id,
            note: `Bank payout failed for ${doc.withdrawalCode}: ${input.evidence}`,
            walletDelta: {
              billingAccountId: doc.billingAccountId,
              availableDeltaVnd: doc.amountVnd,
              withdrawableDeltaVnd: doc.amountVnd,
            },
          },
          session,
        );
      }

      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'reconciling', version: doc.version },
        {
          $set: {
            status: input.outcome,
            ...(reconciledMovementId ? { reconciledMovementId } : {}),
            reconciledBy: user._id,
            updatedAt: now,
          },
          $push: { timeline: { status: input.outcome, at: now, actor: user._id, note: input.evidence } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const account = await this.db.collection('billing_accounts').findOne({ _id: doc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: doc._id, action: `withdrawal.${input.outcome}`, metadata: { billingAccountId: doc.billingAccountId, withdrawalId: doc._id, amountVnd: doc.amountVnd } },
        session,
      );
      return this.serialize(updated);
    });
  }

  /** Record a post-paid bank bounce/return, matching & clearing the actual inbound return movement so bank_clearing is never double-debited. */
  async recordPayoutReturn(principal: Principal, withdrawalId: string, input: z.infer<typeof payoutReturnInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'withdrawals:reconcile', fresh: true, mfa: true });
      const doc = await this.db.collection('withdrawal_requests').findOne({ _id: withdrawalId }, { session });
      if (!doc || doc.status !== 'paid') throw new ApiError('invalid_state', 'Only paid withdrawals can be marked payout_returned.', 409);
      if (doc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const now = await this.db.lockState(`withdrawal:${doc.billingAccountId}`, session);

      const returnRef = input.returnMovementReference.trim();
      const expectedMerchantId = String(this.settings.get('KSSO_SEPAY_MERCHANT_ID') ?? '').trim() || 'default';
      const expectedEnvironment = this.settings.get('KSSO_SEPAY_ENV') || 'production';
      const expectedAccountNorm = normalizeBankAccount(String(this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER') ?? '').trim());
      const inboundScopeFilter: Record<string, unknown> = {
        provider: 'sepay',
        merchantId: expectedMerchantId,
        environment: expectedEnvironment,
        direction: 'in',
        ...(expectedAccountNorm ? { bankAccountNormalized: expectedAccountNorm } : {}),
      };

      const candidate = input.returnMovementId
        ? await this.db.collection('bank_movements').findOne({ _id: input.returnMovementId, direction: 'in' }, { session })
        : await this.db.collection('bank_movements').findOne({ ...inboundScopeFilter, bankReference: returnRef }, { session });

      if ((input.returnMovementId || this.settings.get('KSSO_SEPAY_ENABLED')) && !candidate) {
        throw new ApiError(
          'return_movement_not_found',
          'Matching inbound bank return movement not found for the configured payout account. Wait for SePay statement sync before recording payout return.',
          409,
        );
      }

      let matchedReturnMovementId: string | undefined;
      let debitAccount: 'unallocated_receipts' | 'bank_clearing' = 'bank_clearing';

      if (candidate) {
        await this.db.lockState(`movement:${candidate._id}`, session);
        const returnMovement = await this.db.collection('bank_movements').findOne({ _id: candidate._id }, { session });
        if (!returnMovement) throw new ApiError('return_movement_not_found', 'Inbound return movement not found.', 409);

        const sourceAccountMismatch =
          returnMovement.provider !== 'sepay'
          || returnMovement.merchantId !== expectedMerchantId
          || returnMovement.environment !== expectedEnvironment
          || (expectedAccountNorm.length > 0 && returnMovement.bankAccountNormalized !== expectedAccountNorm);
        if (sourceAccountMismatch) {
          throw new ApiError(
            'payout_source_account_mismatch',
            'Inbound return movement does not belong to the configured SePay merchant, environment, and bank account.',
            409,
          );
        }
        if (returnMovement.direction !== 'in' || returnMovement.bankReference.trim() !== returnRef || returnMovement.amountVnd !== doc.netVnd) {
          throw new ApiError(
            'payout_return_movement_mismatch',
            `Inbound bank movement (${returnMovement.amountVnd} VND, ref ${returnMovement.bankReference}) does not match returned payout (${doc.netVnd} VND, ref ${returnRef}).`,
            409,
          );
        }
        // Check backing payment_review_cases inside the same transaction so conflicted or pending-refund movements cannot be credited!
        const existingReview = await this.db.collection('payment_review_cases').findOne(
          { movementId: returnMovement._id },
          { session },
        );
        if (existingReview?.reason === 'movement_data_conflict') {
          throw new ApiError(
            'conflict_requires_audit',
            'This inbound return movement has an unresolved data conflict. Resolve the conflict before applying payout return.',
            409,
          );
        }
        if (existingReview && existingReview.status !== 'open') {
          throw new ApiError(
            'movement_already_allocated',
            'This inbound return movement already has a resolved or refund-pending review case.',
            409,
          );
        }
        const movementAvailable =
          (returnMovement.allocationStatus === 'unallocated' || returnMovement.allocationStatus === 'review_required')
          && !returnMovement.allocatedOrderId
          && !returnMovement.allocatedWithdrawalId
          && (returnMovement.refundedAmountVnd ?? 0) === 0
          && (returnMovement.reservedRefundAmountVnd ?? 0) === 0;
        if (!movementAvailable) {
          throw new ApiError('movement_already_allocated', 'This inbound return movement has already been allocated or refunded.', 409);
        }

        // If this inbound return was quarantined without a receipt journal, book bank_receipt once first so unallocated_receipts stays balanced.
        if (returnMovement.receiptBooked === false) {
          await this.ledger.postJournal(
            {
              sourceKey: `movement:${returnMovement._id}:receipt`,
              kind: 'bank_receipt',
              movementId: returnMovement._id,
              postings: [
                { account: 'bank_clearing', direction: 'debit', amountVnd: returnMovement.amountVnd },
                { account: 'unallocated_receipts', direction: 'credit', amountVnd: returnMovement.amountVnd },
              ],
              actor: user._id,
              note: `Verified returned payout receipt (${returnRef}) for ${doc.withdrawalCode}`,
            },
            session,
          );
        }

        // Consume the inbound suspense movement and close any open non-conflict review case in the same transaction!
        await this.db.collection('bank_movements').updateOne(
          { _id: returnMovement._id },
          { $set: { allocationStatus: 'allocated', allocatedWithdrawalId: doc._id, receiptBooked: true, updatedAt: now } },
          { session },
        );
        await this.db.collection('payment_review_cases').updateOne(
          { movementId: returnMovement._id, status: 'open', reason: { $ne: 'movement_data_conflict' } },
          {
            $set: {
              status: 'resolved_allocated',
              billingAccountId: doc.billingAccountId,
              resolutionNote: `Matched to returned payout ${doc.withdrawalCode}: ${input.reason}`,
              resolvedBy: user._id,
              resolvedAt: now,
              updatedAt: now,
            },
          },
          { session },
        );
        matchedReturnMovementId = returnMovement._id;
        debitAccount = 'unallocated_receipts';
      } else {
        // Manual offline payout-return path (SePay disabled): atomically claim unique returnMovementReference
        // so two withdrawals can NEVER both credit wallets from the same bank return transfer!
        await this.db.lockState(`withdrawal:return:${expectedMerchantId}:${expectedEnvironment}:${returnRef}`, session);
        const alreadyClaimed = await this.db.collection('withdrawal_requests').findOne(
          { _id: { $ne: doc._id }, returnMovementReference: returnRef, status: 'payout_returned' },
          { session },
        );
        if (alreadyClaimed) {
          throw new ApiError(
            'return_reference_already_used',
            'This bank return reference has already been used to credit another withdrawal.',
            409,
          );
        }
        const manualMovementId = randomUUID();
        try {
          await this.db.collection('bank_movements').insertOne(
            {
              _id: manualMovementId,
              provider: 'sepay',
              merchantId: expectedMerchantId,
              environment: expectedEnvironment,
              bankAccountNormalized: expectedAccountNorm || 'MANUAL',
              bankReference: returnRef,
              missingBankReference: false,
              receiptBooked: false,
              direction: 'in',
              amountVnd: doc.netVnd,
              occurredAt: now,
              allocationStatus: 'allocated',
              allocatedWithdrawalId: doc._id,
              createdAt: now,
              updatedAt: now,
            },
            { session },
          );
        } catch (error) {
          if (isDuplicate(error)) {
            throw new ApiError(
              'return_reference_already_used',
              'This bank return reference has already been claimed by another movement or withdrawal.',
              409,
            );
          }
          throw error;
        }
        matchedReturnMovementId = manualMovementId;
      }

      await this.ledger.postJournal(
        {
          sourceKey: `withdrawal:${doc._id}:payout_returned`,
          kind: 'withdrawal_payout_returned',
          billingAccountId: doc.billingAccountId,
          withdrawalId: doc._id,
          ...(matchedReturnMovementId ? { movementId: matchedReturnMovementId } : {}),
          postings: [
            { account: debitAccount, direction: 'debit', amountVnd: doc.amountVnd },
            { account: 'wallet_liability', direction: 'credit', amountVnd: doc.amountVnd },
          ],
          actor: user._id,
          note: `Bank returned payout (${returnRef}): ${input.reason}`,
          walletDelta: {
            billingAccountId: doc.billingAccountId,
            availableDeltaVnd: doc.amountVnd,
            withdrawableDeltaVnd: doc.amountVnd,
          },
        },
        session,
      );

      const updated = await this.db.collection('withdrawal_requests').findOneAndUpdate(
        { _id: doc._id, status: 'paid', version: doc.version },
        {
          $set: {
            status: 'payout_returned',
            ...(matchedReturnMovementId ? { returnMovementId: matchedReturnMovementId } : {}),
            returnMovementReference: returnRef,
            updatedAt: now,
          },
          $push: { timeline: { status: 'payout_returned', at: now, actor: user._id, note: input.reason } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Withdrawal changed concurrently.', 409);
      const account = await this.db.collection('billing_accounts').findOne({ _id: doc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: doc._id, action: 'withdrawal.payout_returned', metadata: { billingAccountId: doc.billingAccountId, withdrawalId: doc._id, amountVnd: doc.amountVnd } },
        session,
      );
      return this.serialize(updated);
    });
  }

  private async notifyStatusChange(account: BillingAccount, doc: WithdrawalRequest, session: ClientSession): Promise<void> {
    const recipients = account.ownerType === 'user'
      ? [account.ownerId]
      : [
          ...new Set([
            doc.requestedBy,
            ...(await this.db.collection('org_memberships').find({ orgId: account.ownerId, status: 'active', role: { $in: ['owner', 'billing_admin'] } }, { projection: { userId: 1 }, session }).toArray()).map((m) => m.userId),
          ]),
        ];
    await this.notifications.enqueue(
      {
        eventId: `withdrawal:${doc._id}:v${doc.version}:${doc.status}`,
        type: 'withdrawal.status_changed',
        category: 'withdrawal',
        scope: account.ownerType === 'org' ? 'org' : 'personal',
        ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
        billingAccountId: account._id,
        recipientUserIds: recipients,
        title: { vi: `Lệnh rút tiền ${doc.withdrawalCode}: ${doc.status}`, en: `Withdrawal ${doc.withdrawalCode}: ${doc.status}` },
        body: {
          vi: `Yêu cầu rút ${doc.amountVnd.toLocaleString('vi-VN')} ₫ (${doc.withdrawalCode}) đã cập nhật trạng thái: ${doc.status}.`,
          en: `Withdrawal request ${doc.withdrawalCode} for ${doc.amountVnd.toLocaleString('en-US')} VND is now ${doc.status}.`,
        },
        actionPath: account.ownerType === 'org' && account.ownerId
          ? `/orgs/${encodeURIComponent(account.ownerId)}/wallet?withdrawal=${encodeURIComponent(doc._id)}`
          : '/account/wallet?account=' + encodeURIComponent(account._id) + '&withdrawal=' + encodeURIComponent(doc._id),
        metadata: { billingAccountId: account._id, withdrawalId: doc._id, status: doc.status },
      },
      session,
    );
  }

  private serialize(w: WithdrawalRequest) {
    return {
      id: w._id,
      withdrawalCode: w.withdrawalCode,
      billingAccountId: w.billingAccountId,
      walletId: w.walletId,
      amountVnd: w.amountVnd,
      feeVnd: w.feeVnd,
      netVnd: w.netVnd,
      dayKeyVn: w.dayKeyVn,
      destinationMasked: w.destinationMasked,
      transferCode: w.transferCode ?? null,
      status: w.status,
      requestedBy: w.requestedBy,
      rejectionReason: w.rejectionReason ?? null,
      timeline: w.timeline.map((t) => ({ ...t, at: t.at.toISOString() })),
      version: w.version,
      createdAt: w.createdAt.toISOString(),
      updatedAt: w.updatedAt.toISOString(),
    };
  }
}
