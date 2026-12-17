import { financeFilter, financePage, type FinancePageQuery } from './finance-page.js';
import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError } from '../common/errors.js';
import { idSchema } from '../common/validation.js';
import { Database } from '../database/database.service.js';
import type { BillingAccount, RefundCase } from '../database/entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { splitProportionalRefundVnd } from './catalog.js';
import { CommerceService } from './commerce.service.js';
import { LedgerService } from './ledger.service.js';
import { QuotaService } from './quota.service.js';
import { maskBankReference } from './sepay.service.js';

export const createRefundInputSchema = z.object({
  orderId: idSchema.optional(),
  paymentReviewCaseId: idSchema.optional(),
  kind: z.enum(['order_refund', 'duplicate_charge', 'unallocated_payment', 'deposit_refund']).default('order_refund'),
  requestedAmountVnd: z.number().int().positive(),
  addonUnitsToRevoke: z.number().int().min(0).optional(),
  reason: z.string().trim().min(5).max(500),
}).strict();

export const approveRefundInputSchema = z.object({
  approvedAmountVnd: z.number().int().positive(),
  addonUnitsToRevoke: z.number().int().min(0).optional(),
  note: z.string().trim().min(3).max(300),
  expectedVersion: z.number().int().positive(),
}).strict();

export const rejectRefundInputSchema = z.object({
  reason: z.string().trim().min(5).max(300),
  expectedVersion: z.number().int().positive(),
}).strict();

export const confirmRefundPayoutInputSchema = z.object({
  bankReference: z.string().trim().min(3).max(128),
  note: z.string().trim().min(3).max(300),
  expectedVersion: z.number().int().positive(),
}).strict();

@Injectable()
export class RefundsService {
  constructor(
    private readonly db: Database,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly commerce: CommerceService,
    private readonly ledger: LedgerService,
    private readonly quotas: QuotaService,
    private readonly notifications: NotificationsService,
  ) {}

  async submitRefund(principal: Principal, billingAccountId: string, input: z.infer<typeof createRefundInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      const account = await this.commerce.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`refund:${billingAccountId}`, session);

      let linkedMovementId: string | undefined;

      if (input.kind === 'order_refund' || input.kind === 'duplicate_charge') {
        if (!input.orderId) throw new ApiError('invalid_input', 'orderId is required for order refund requests.', 400);
        if (input.paymentReviewCaseId) {
          throw new ApiError('invalid_input', 'paymentReviewCaseId cannot be combined with order refund requests.', 400);
        }
        const order = await this.db.collection('billing_orders').findOne({ _id: input.orderId, billingAccountId }, { session });
        if (!order || order.status !== 'paid') throw new ApiError('not_found', 'Paid order not found.', 404);
        const orderIntent = await this.db.collection('payment_intents').findOne(
          { orderId: order._id },
          { projection: { matchedMovementId: 1 }, session },
        );
        if (orderIntent?.matchedMovementId) linkedMovementId = orderIntent.matchedMovementId;

        const existingRefunds = await this.db.collection('refund_cases').find(
          { orderId: order._id, status: { $in: ['submitted', 'verifying', 'approved', 'preparing_payout', 'refunded'] } },
          { session },
        ).toArray();
        const committedTotal = existingRefunds.reduce((sum, r) => sum + (r.approvedAmountVnd ?? r.requestedAmountVnd), 0);
        const remainingCap = Math.max(0, order.totalVnd - committedTotal);
        if (input.requestedAmountVnd > remainingCap) {
          throw new ApiError('refund_exceeds_paid', `Requested refund exceeds remaining refundable amount (${remainingCap} VND).`, 409);
        }

        // Wallet top-up refunds draw from unspent withdrawable wallet balance (docs/22)
        if (order.kind === 'wallet_topup') {
          const wallet = await this.ledger.getWallet(billingAccountId, session);
          if (wallet.frozen) throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation.', 409);
          if (wallet.availableVnd < input.requestedAmountVnd || wallet.withdrawableVnd < input.requestedAmountVnd) {
            throw new ApiError(
              'insufficient_unspent_topup',
              'Wallet top-up refund cannot exceed current unspent withdrawable wallet balance.',
              409,
            );
          }
        }
      } else if (input.kind === 'unallocated_payment') {
        if (!input.paymentReviewCaseId) {
          throw new ApiError('invalid_input', 'paymentReviewCaseId is required for unallocated_payment refund requests.', 400);
        }
        if (input.orderId) {
          throw new ApiError('invalid_input', 'orderId cannot be supplied for unallocated_payment refund requests.', 400);
        }
        const reviewCase = await this.db.collection('payment_review_cases').findOne(
          { _id: input.paymentReviewCaseId },
          { session },
        );
        if (!reviewCase || (reviewCase.status !== 'open' && reviewCase.status !== 'refund_pending') || reviewCase.reason === 'movement_data_conflict') {
          throw new ApiError('not_found', 'Open unallocated payment review case not found.', 404);
        }
        if (!reviewCase.billingAccountId || reviewCase.billingAccountId !== billingAccountId) {
          throw new ApiError(
            'forbidden',
            'This payment review case is not assigned to your billing account. Finance must verify ownership first.',
            403,
          );
        }
        await this.db.lockState(`movement:${reviewCase.movementId}`, session);
        const movement = await this.db.collection('bank_movements').findOne({ _id: reviewCase.movementId }, { session });
        if (
          !movement
          || movement.direction !== 'in'
          || movement.receiptBooked === false
          || movement.allocationStatus === 'allocated'
          || movement.allocationStatus === 'refunded'
        ) {
          throw new ApiError('invalid_state', 'The backing bank movement is not eligible for unallocated refund.', 409);
        }
        // Only sum open/unsettled refund cases here; settled 'refunded' cases are already reflected in movement.refundedAmountVnd!
        const openRefundsOnMovement = await this.db.collection('refund_cases').find(
          { movementId: movement._id, status: { $in: ['submitted', 'verifying', 'approved', 'preparing_payout'] } },
          { session },
        ).toArray();
        const openCommitted = openRefundsOnMovement.reduce((sum, r) => sum + (r.approvedAmountVnd ?? r.requestedAmountVnd), 0);
        const remainingMovementCap = Math.max(0, movement.amountVnd - (movement.refundedAmountVnd ?? 0) - openCommitted);
        if (input.requestedAmountVnd > remainingMovementCap) {
          throw new ApiError(
            'refund_exceeds_movement',
            `Requested refund exceeds remaining refundable balance (${remainingMovementCap} VND) on this bank movement.`,
            409,
          );
        }
        linkedMovementId = movement._id;
      } else if (input.kind === 'deposit_refund') {
        if (input.orderId || input.paymentReviewCaseId) {
          throw new ApiError('invalid_input', 'deposit_refund must not specify orderId or paymentReviewCaseId.', 400);
        }
        const wallet = await this.ledger.getWallet(billingAccountId, session);
        if (wallet.frozen) throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation.', 409);
        if (wallet.availableVnd < input.requestedAmountVnd || wallet.withdrawableVnd < input.requestedAmountVnd) {
          throw new ApiError('insufficient_withdrawable_balance', 'Insufficient withdrawable wallet balance for deposit refund.', 409);
        }
      }

      const refundCase: RefundCase = {
        _id: randomUUID(),
        caseCode: `RFD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`,
        billingAccountId,
        ...(input.orderId ? { orderId: input.orderId } : {}),
        ...(input.paymentReviewCaseId ? { paymentReviewCaseId: input.paymentReviewCaseId } : {}),
        ...(linkedMovementId ? { movementId: linkedMovementId } : {}),
        kind: input.kind,
        requestedBy: user._id,
        reason: input.reason,
        requestedAmountVnd: input.requestedAmountVnd,
        ...(input.addonUnitsToRevoke !== undefined ? { addonUnitsToRevoke: input.addonUnitsToRevoke } : {}),
        status: 'submitted',
        timeline: [{ status: 'submitted', at: now, actor: user._id, note: input.reason }],
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('refund_cases').insertOne(refundCase, { session });

      await this.notifyStatusChange(account, refundCase, session);
      await this.audit.record(
        {
          actor: user._id,
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          target: refundCase._id,
          action: 'refund.submitted',
          metadata: { billingAccountId, refundId: refundCase._id, amountVnd: refundCase.requestedAmountVnd },
        },
        session,
      );
      return this.serialize(refundCase);
    });
  }

  async listAccountRefunds(userId: string, billingAccountId: string, query: FinancePageQuery = {limit: 100}) {
    await this.commerce.authorizeBillingAccount(billingAccountId, userId, 'read');
    const rows = await this.db.collection('refund_cases').find({ ...financeFilter(query), billingAccountId })
      .sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, row => this.serialize(row));
  }

  async listAdminRefunds(status?: RefundCase['status'], query: FinancePageQuery = { limit: 100 }) {
    const filter = { ...financeFilter(query, 'caseCode'), ...(status ? { status } : {}) };
    const rows = await this.db.collection('refund_cases').find(filter)
      .sort({ createdAt: -1, _id: -1 }).limit(query.limit + 1).toArray();
    return financePage(rows, query.limit, (row) => this.serialize(row));
  }

  async startVerification(principal: Principal, refundId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:review', mfa: true });
      const now = await this.db.primaryTime(session);
      const rc = await this.db.collection('refund_cases').findOne({ _id: refundId, status: 'submitted' }, { session });
      if (!rc) throw new ApiError('not_found', 'Submitted refund case not found.', 404);
      const updated = await this.db.collection('refund_cases').findOneAndUpdate(
        { _id: rc._id, status: 'submitted', version: rc.version },
        {
          $set: { status: 'verifying', reviewedBy: user._id, updatedAt: now },
          $push: { timeline: { status: 'verifying', at: now, actor: user._id } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);
      await this.audit.record({ actor: user._id, target: rc._id, action: 'refund.verifying', metadata: { refundId: rc._id } }, session);
      return this.serialize(updated);
    });
  }

  async approveRefund(principal: Principal, refundId: string, input: z.infer<typeof approveRefundInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:approve_refund', fresh: true, mfa: true });
      const rc = await this.db.collection('refund_cases').findOne({ _id: refundId }, { session });
      if (!rc) throw new ApiError('not_found', 'Refund case not found.', 404);
      if (rc.status !== 'submitted' && rc.status !== 'verifying') {
        throw new ApiError('invalid_state', `Refund case in state ${rc.status} cannot be approved.`, 409);
      }
      if (rc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);
      // Separation of duties: requester cannot approve their own refund!
      if (rc.requestedBy === user._id) {
        throw new ApiError('separation_of_duties', 'You cannot approve a refund request that you submitted.', 403);
      }
      // Never approve more than the customer/case requested, independent of source balance caps!
      if (input.approvedAmountVnd > rc.requestedAmountVnd) {
        throw new ApiError(
          'refund_exceeds_requested',
          `Approved refund amount (${input.approvedAmountVnd} VND) cannot exceed the requested amount (${rc.requestedAmountVnd} VND).`,
          409,
        );
      }

      const now = await this.db.lockState(`refund:${rc.billingAccountId}`, session);
      const account = await this.db.collection('billing_accounts').findOne({ _id: rc.billingAccountId }, { session });
      if (!account) throw new ApiError('not_found', 'Billing account not found.', 404);

      let walletRefundVnd = 0;
      let bankRefundVnd = input.approvedAmountVnd;
      let addonRevokedUnits: number | undefined;
      let journalPostedByBranch = false;

      if (rc.kind === 'unallocated_payment') {
        // Strictly verify backing payment review case and bank movement & atomically reserve refundable portion (docs/21 & docs/22)
        if (!rc.paymentReviewCaseId) {
          throw new ApiError('invalid_state', 'Unallocated payment refund requires a linked paymentReviewCaseId.', 409);
        }
        const reviewCase = await this.db.collection('payment_review_cases').findOne({ _id: rc.paymentReviewCaseId }, { session });
        if (!reviewCase || (reviewCase.status !== 'open' && reviewCase.status !== 'refund_pending') || reviewCase.reason === 'movement_data_conflict') {
          throw new ApiError('invalid_state', 'Linked payment review case is not open for refund.', 409);
        }
        if (!reviewCase.billingAccountId || reviewCase.billingAccountId !== rc.billingAccountId) {
          throw new ApiError(
            'forbidden',
            'Payment review case ownership must be verified and assigned to this billing account before approving a refund.',
            403,
          );
        }
        const movementId = rc.movementId ?? reviewCase.movementId;
        await this.db.lockState(`movement:${movementId}`, session);
        const movement = await this.db.collection('bank_movements').findOne({ _id: movementId }, { session });
        if (
          !movement
          || movement.direction !== 'in'
          || movement.receiptBooked === false
          || movement.allocationStatus === 'allocated'
          || movement.allocationStatus === 'refunded'
        ) {
          throw new ApiError('invalid_state', 'The source bank movement cannot be refunded.', 409);
        }
        const alreadyReserved = movement.reservedRefundAmountVnd ?? 0;
        const alreadyRefunded = movement.refundedAmountVnd ?? 0;
        const remainingMovement = Math.max(0, movement.amountVnd - alreadyReserved - alreadyRefunded);
        if (input.approvedAmountVnd > remainingMovement) {
          throw new ApiError(
            'refund_exceeds_movement',
            `Approved amount exceeds remaining unreserved balance (${remainingMovement} VND) on this bank movement.`,
            409,
          );
        }

        await this.db.collection('bank_movements').updateOne(
          { _id: movement._id },
          {
            $inc: { reservedRefundAmountVnd: input.approvedAmountVnd },
            $set: { allocationStatus: 'refund_pending', updatedAt: now },
          },
          { session },
        );
        await this.db.collection('payment_review_cases').updateOne(
          { _id: reviewCase._id },
          { $set: { status: 'refund_pending', refundCaseId: rc._id, billingAccountId: rc.billingAccountId, updatedAt: now } },
          { session },
        );

        await this.ledger.postJournal(
          {
            sourceKey: `refund:${rc._id}:unallocated`,
            kind: 'unallocated_refund_approved',
            billingAccountId: rc.billingAccountId,
            refundId: rc._id,
            movementId: movement._id,
            postings: [
              { account: 'unallocated_receipts', direction: 'debit', amountVnd: input.approvedAmountVnd },
              { account: 'refund_payable', direction: 'credit', amountVnd: input.approvedAmountVnd },
            ],
            actor: user._id,
            note: `Unallocated payment refund for ${rc.caseCode}: ${input.note}`,
            walletDelta: { billingAccountId: rc.billingAccountId, pendingRefundDeltaVnd: input.approvedAmountVnd },
          },
          session,
        );
        walletRefundVnd = 0;
        bankRefundVnd = input.approvedAmountVnd;
        journalPostedByBranch = true;
      } else if (rc.kind === 'deposit_refund') {
        // Strictly handle deposit_refund by kind regardless of any extraneous orderId (docs/22)
        const wallet = await this.ledger.getWallet(rc.billingAccountId, session);
        if (wallet.frozen) throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation.', 409);
        if (wallet.availableVnd < input.approvedAmountVnd || wallet.withdrawableVnd < input.approvedAmountVnd) {
          throw new ApiError('insufficient_withdrawable_balance', 'Insufficient withdrawable balance for deposit refund.', 409);
        }
        await this.ledger.postJournal(
          {
            sourceKey: `refund:${rc._id}:deposit`,
            kind: 'deposit_refund_approved',
            billingAccountId: rc.billingAccountId,
            refundId: rc._id,
            postings: [
              { account: 'wallet_liability', direction: 'debit', amountVnd: input.approvedAmountVnd },
              { account: 'refund_payable', direction: 'credit', amountVnd: input.approvedAmountVnd },
            ],
            actor: user._id,
            note: input.note,
            walletDelta: {
              billingAccountId: rc.billingAccountId,
              availableDeltaVnd: -input.approvedAmountVnd,
              withdrawableDeltaVnd: -input.approvedAmountVnd,
              pendingRefundDeltaVnd: input.approvedAmountVnd,
            },
          },
          session,
        );
        walletRefundVnd = 0;
        bankRefundVnd = input.approvedAmountVnd;
        journalPostedByBranch = true;
      } else if (rc.kind === 'order_refund' || rc.kind === 'duplicate_charge') {
        if (!rc.orderId) throw new ApiError('invalid_state', 'Order refund case is missing orderId.', 400);
        // Strictly scope order lookup to rc.billingAccountId to prevent cross-account refunds!
        const order = await this.db.collection('billing_orders').findOne(
          { _id: rc.orderId, billingAccountId: rc.billingAccountId },
          { session },
        );
        if (!order || order.status !== 'paid') throw new ApiError('not_found', 'Original paid order not found for this billing account.', 404);
        const prior = await this.db.collection('refund_cases').find(
          { orderId: order._id, _id: { $ne: rc._id }, status: { $in: ['approved', 'preparing_payout', 'refunded'] } },
          { session },
        ).toArray();
        const priorWallet = prior.reduce((s, r) => s + (r.walletRefundVnd ?? 0), 0);
        const priorBank = prior.reduce((s, r) => s + (r.bankRefundVnd ?? 0), 0);
        const remainingWallet = Math.max(0, order.walletAppliedVnd - priorWallet);
        const remainingBank = Math.max(0, order.qrAmountVnd - priorBank);
        if (input.approvedAmountVnd > remainingWallet + remainingBank) {
          throw new ApiError('refund_exceeds_paid', 'Approved amount exceeds remaining refundable balance on this order.', 409);
        }

        if (order.kind === 'subscription_renewal' && input.approvedAmountVnd === remainingWallet + remainingBank) {
          const decisionAt = await this.db.lockState(`billing:${rc.billingAccountId}`, session);
          const revoked = await this.db.collection('subscriptions').updateOne(
            { billingAccountId: rc.billingAccountId, 'pendingRenewal.orderId': order._id, 'pendingRenewal.periodStart': { $gt: decisionAt } },
            { $unset: { pendingRenewal: '' }, $set: { updatedAt: decisionAt }, $inc: { version: 1 } },
            { session },
          );
          if (revoked.modifiedCount && order.targetPeriodKey) {
            // Keep the original period on the receipt while releasing the unique renewal-slot key.
            await this.db.collection('billing_orders').updateOne(
              { _id: order._id },
              { $set: { refundedPeriodKey: order.targetPeriodKey, updatedAt: decisionAt }, $unset: { targetPeriodKey: '' }, $inc: { version: 1 } },
              { session },
            );
          }
        }

        if (order.kind === 'wallet_topup') {
          // Refunding a wallet top-up MUST claw back the credited wallet balance in the same transaction (docs/22)!
          const wallet = await this.ledger.getWallet(rc.billingAccountId, session);
          if (wallet.frozen) {
            throw new ApiError('wallet_frozen', 'Wallet is frozen pending reconciliation.', 409);
          }
          if (wallet.availableVnd < input.approvedAmountVnd || wallet.withdrawableVnd < input.approvedAmountVnd) {
            throw new ApiError(
              'insufficient_unspent_topup',
              'Cannot refund wallet top-up to bank because the credited wallet balance is no longer available/withdrawable.',
              409,
            );
          }
          await this.ledger.postJournal(
            {
              sourceKey: `refund:${rc._id}:topup_clawback`,
              kind: 'deposit_refund_approved',
              billingAccountId: rc.billingAccountId,
              orderId: order._id,
              refundId: rc._id,
              postings: [
                { account: 'wallet_liability', direction: 'debit', amountVnd: input.approvedAmountVnd },
                { account: 'refund_payable', direction: 'credit', amountVnd: input.approvedAmountVnd },
              ],
              actor: user._id,
              note: `Top-up refund clawback for ${order.orderCode}: ${input.note}`,
              walletDelta: {
                billingAccountId: rc.billingAccountId,
                availableDeltaVnd: -input.approvedAmountVnd,
                withdrawableDeltaVnd: -input.approvedAmountVnd,
                pendingRefundDeltaVnd: input.approvedAmountVnd,
              },
            },
            session,
          );
          walletRefundVnd = 0;
          bankRefundVnd = input.approvedAmountVnd;
          journalPostedByBranch = true;
        } else {
          // Fulfilled quota add-on refunds MUST verify unused units & revoke them atomically in this tx (docs/22 & docs/24)
          if (order.kind === 'quota_addon') {
            const grant = await this.db.collection('addon_grants').findOne({ orderId: order._id }, { session });
            if (grant) {
              const unusedRefundable = Math.max(0, grant.totalUnits - grant.consumedUnits - grant.refundedUnits);
              if (unusedRefundable <= 0) {
                throw new ApiError('insufficient_refundable_units', 'All add-on units from this order have already been consumed or refunded.', 409);
              }
              const requestedUnits = input.addonUnitsToRevoke ?? rc.addonUnitsToRevoke;
              const unitsToRevoke = requestedUnits !== undefined
                ? requestedUnits
                : (input.approvedAmountVnd === remainingWallet + remainingBank && grant.consumedUnits === 0
                    ? unusedRefundable
                    : 0);
              if (unitsToRevoke <= 0) {
                throw new ApiError(
                  'addon_units_revoke_required',
                  'Specify positive addonUnitsToRevoke matching the unused add-on entitlement being refunded.',
                  400,
                );
              }
              if (unitsToRevoke > unusedRefundable) {
                throw new ApiError('insufficient_refundable_units', `Only ${unusedRefundable} unused add-on units remain refundable.`, 409);
              }
              const maxAmountForUnits = unitsToRevoke === grant.totalUnits && priorWallet + priorBank === 0
                ? order.totalVnd
                : Math.floor((order.totalVnd * unitsToRevoke) / grant.totalUnits);
              if (input.approvedAmountVnd > maxAmountForUnits) {
                throw new ApiError(
                  'refund_exceeds_unused_entitlement',
                  `Approved refund (${input.approvedAmountVnd} VND) exceeds value of ${unitsToRevoke} revoked unused units (max ${maxAmountForUnits} VND).`,
                  409,
                );
              }
              addonRevokedUnits = await this.quotas.revokeAddonUnitsForRefund(order._id, unitsToRevoke, now, session);
            }
          }

          const split = splitProportionalRefundVnd({
            approvedAmountVnd: input.approvedAmountVnd,
            orderTotalVnd: order.totalVnd,
            orderWalletAppliedVnd: order.walletAppliedVnd,
            remainingWalletRefundableVnd: remainingWallet,
            remainingBankRefundableVnd: remainingBank,
          });
          walletRefundVnd = split.walletRefundVnd;
          bankRefundVnd = split.bankRefundVnd;
        }
      } else {
        throw new ApiError('invalid_state', 'Unsupported refund case kind.', 400);
      }

      if (!journalPostedByBranch) {
        if (walletRefundVnd > 0) {
          await this.ledger.postJournal(
            {
              sourceKey: `refund:${rc._id}:wallet`,
              kind: 'refund_wallet_approved',
              billingAccountId: rc.billingAccountId,
              orderId: rc.orderId,
              refundId: rc._id,
              postings: [
                { account: 'service_refund_adjustment', direction: 'debit', amountVnd: walletRefundVnd },
                { account: 'wallet_liability', direction: 'credit', amountVnd: walletRefundVnd },
              ],
              actor: user._id,
              note: `Wallet refund for ${rc.caseCode}`,
              walletDelta: {
                billingAccountId: rc.billingAccountId,
                availableDeltaVnd: walletRefundVnd,
                withdrawableDeltaVnd: walletRefundVnd,
              },
            },
            session,
          );
        }
        if (bankRefundVnd > 0) {
          await this.ledger.postJournal(
            {
              sourceKey: `refund:${rc._id}:bank`,
              kind: 'refund_bank_approved',
              billingAccountId: rc.billingAccountId,
              orderId: rc.orderId,
              refundId: rc._id,
              postings: [
                { account: 'service_refund_adjustment', direction: 'debit', amountVnd: bankRefundVnd },
                { account: 'refund_payable', direction: 'credit', amountVnd: bankRefundVnd },
              ],
              actor: user._id,
              note: `Bank refund obligation for ${rc.caseCode}`,
              walletDelta: { billingAccountId: rc.billingAccountId, pendingRefundDeltaVnd: bankRefundVnd },
            },
            session,
          );
        }
      }

      // If entire refund went back to wallet (bankRefundVnd === 0), mark directly as refunded!
      const nextStatus: RefundCase['status'] = bankRefundVnd === 0 ? 'refunded' : 'approved';
      const updated = await this.db.collection('refund_cases').findOneAndUpdate(
        { _id: rc._id, version: rc.version },
        {
          $set: {
            status: nextStatus,
            approvedAmountVnd: input.approvedAmountVnd,
            walletRefundVnd,
            bankRefundVnd,
            ...(addonRevokedUnits !== undefined ? { addonRevokedUnits } : {}),
            approvedBy: user._id,
            updatedAt: now,
          },
          $push: { timeline: { status: nextStatus, at: now, actor: user._id, note: input.note } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);

      await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        {
          actor: user._id,
          target: updated._id,
          action: 'refund.approved',
          metadata: { billingAccountId: updated.billingAccountId, refundId: updated._id, amountVnd: input.approvedAmountVnd, status: nextStatus },
        },
        session,
      );
      return this.serialize(updated);
    });
  }

  async rejectRefund(principal: Principal, refundId: string, input: z.infer<typeof rejectRefundInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:approve_refund', fresh: true, mfa: true });
      const now = await this.db.primaryTime(session);
      const rc = await this.db.collection('refund_cases').findOne({ _id: refundId }, { session });
      if (!rc || (rc.status !== 'submitted' && rc.status !== 'verifying')) {
        throw new ApiError('not_found', 'Open refund case not found.', 404);
      }
      if (rc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);
      const updated = await this.db.collection('refund_cases').findOneAndUpdate(
        { _id: rc._id, version: rc.version },
        {
          $set: { status: 'rejected', rejectionReason: input.reason, approvedBy: user._id, updatedAt: now },
          $push: { timeline: { status: 'rejected', at: now, actor: user._id, note: input.reason } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);

      // Re-open the backing payment review case & movement if no other open refund obligation exists (docs/21 & docs/22)
      if (rc.kind === 'unallocated_payment' && rc.movementId) {
        await this.db.lockState(`movement:${rc.movementId}`, session);
        const remainingActive = await this.db.collection('refund_cases').countDocuments(
          {
            _id: { $ne: rc._id },
            movementId: rc.movementId,
            status: { $in: ['submitted', 'verifying', 'approved', 'preparing_payout'] },
          },
          { session },
        );
        if (remainingActive === 0) {
          const mv = await this.db.collection('bank_movements').findOne({ _id: rc.movementId }, { session });
          if (
            mv
            && mv.allocationStatus === 'refund_pending'
            && (mv.reservedRefundAmountVnd ?? 0) === 0
            && (mv.refundedAmountVnd ?? 0) < mv.amountVnd
          ) {
            await this.db.collection('bank_movements').updateOne(
              { _id: mv._id, allocationStatus: 'refund_pending' },
              { $set: { allocationStatus: 'review_required', updatedAt: now } },
              { session },
            );
            if (rc.paymentReviewCaseId) {
              await this.db.collection('payment_review_cases').updateOne(
                { _id: rc.paymentReviewCaseId, status: 'refund_pending' },
                { $set: { status: 'open', updatedAt: now }, $unset: { refundCaseId: '' } },
                { session },
              );
            }
          }
        }
      }

      const account = await this.db.collection('billing_accounts').findOne({ _id: rc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record({ actor: user._id, target: rc._id, action: 'refund.rejected', metadata: { refundId: rc._id } }, session);
      return this.serialize(updated);
    });
  }

  async confirmBankRefundPayout(principal: Principal, refundId: string, input: z.infer<typeof confirmRefundPayoutInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:reconcile', fresh: true, mfa: true });
      const now = await this.db.primaryTime(session);
      const rc = await this.db.collection('refund_cases').findOne({ _id: refundId }, { session });
      if (!rc || (rc.status !== 'approved' && rc.status !== 'preparing_payout')) {
        throw new ApiError('invalid_state', 'Refund case is not awaiting bank payout confirmation.', 409);
      }
      if (rc.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);
      if (rc.approvedBy === user._id) {
        throw new ApiError('separation_of_duties', 'Bank payout reconciliation must be confirmed by a different administrator than the approver.', 403);
      }
      const orderIntent = rc.orderId
        ? await this.db.collection('payment_intents').findOne(
            { orderId: rc.orderId },
            { projection: { matchedMovementId: 1 }, session },
          )
        : null;
      let orderMovementId = orderIntent?.matchedMovementId;
      if (rc.orderId && (rc.bankRefundVnd ?? 0) > 0 && !orderMovementId) {
        // Older manual allocations recorded the movement in the settlement journal only.
        const payment = await this.db.collection('ledger_journals').findOne(
          {
            sourceKey: { $in: [`order:${rc.orderId}:qr`, `order:${rc.orderId}:topup`] },
            billingAccountId: rc.billingAccountId,
          },
          { projection: { movementId: 1 }, session },
        );
        if (!payment?.movementId) {
          throw new ApiError('payment_movement_missing', 'Identify the original bank payment before confirming this refund.', 409);
        }
        orderMovementId = payment.movementId;
      }
      const movementIdsToVerify = [...new Set([
        ...(rc.movementId ? [rc.movementId] : []),
        ...(orderMovementId ? [orderMovementId] : []),
      ])].sort();

      for (const mvId of movementIdsToVerify) {
        await this.db.lockState(`movement:${mvId}`, session);
      }

      const conflictPredicates: Array<Record<string, unknown>> = [];
      if (movementIdsToVerify.length > 0) conflictPredicates.push({ movementId: { $in: movementIdsToVerify } });
      if (rc.paymentReviewCaseId) conflictPredicates.push({ _id: rc.paymentReviewCaseId });
      if (conflictPredicates.length > 0) {
        const activeConflict = await this.db.collection('payment_review_cases').findOne(
          {
            $or: conflictPredicates,
            reason: 'movement_data_conflict',
            status: { $in: ['open', 'refund_pending'] },
          },
          { session },
        );
        if (activeConflict) {
          throw new ApiError(
            'conflict_requires_audit',
            'The backing bank movement has an unresolved data conflict. Resolve the conflict before confirming refund payout.',
            409,
          );
        }
      }
      const lockedMovement = rc.movementId
        ? await this.db.collection('bank_movements').findOne({ _id: rc.movementId }, { session })
        : null;

      const bankRefundVnd = rc.bankRefundVnd ?? 0;
      if (bankRefundVnd > 0) {
        await this.ledger.postJournal(
          {
            sourceKey: `refund:${rc._id}:bank_paid`,
            kind: 'refund_bank_paid',
            billingAccountId: rc.billingAccountId,
            refundId: rc._id,
            ...(rc.movementId ? { movementId: rc.movementId } : {}),
            postings: [
              { account: 'refund_payable', direction: 'debit', amountVnd: bankRefundVnd },
              { account: 'bank_clearing', direction: 'credit', amountVnd: bankRefundVnd },
            ],
            actor: user._id,
            note: `Bank refund settled (${maskBankReference(input.bankReference)})`,
            walletDelta: { billingAccountId: rc.billingAccountId, pendingRefundDeltaVnd: -bankRefundVnd },
          },
          session,
        );
      }

      // Finalize unallocated payment movement & review case ONLY after actual bank refund payout is confirmed (docs/21 & docs/22)
      if (rc.kind === 'unallocated_payment' && lockedMovement) {
        const nextReserved = Math.max(0, (lockedMovement.reservedRefundAmountVnd ?? 0) - bankRefundVnd);
        const nextRefunded = (lockedMovement.refundedAmountVnd ?? 0) + bankRefundVnd;
        const fullyRefunded = nextRefunded >= lockedMovement.amountVnd;
        await this.db.collection('bank_movements').updateOne(
          { _id: lockedMovement._id },
          {
            $set: {
              reservedRefundAmountVnd: nextReserved,
              refundedAmountVnd: nextRefunded,
              allocationStatus: fullyRefunded ? 'refunded' : (nextReserved > 0 ? 'refund_pending' : 'review_required'),
              updatedAt: now,
            },
          },
          { session },
        );
        if (rc.paymentReviewCaseId && fullyRefunded) {
          await this.db.collection('payment_review_cases').updateOne(
            { _id: rc.paymentReviewCaseId, reason: { $ne: 'movement_data_conflict' }, status: { $in: ['open', 'refund_pending'] } },
            {
              $set: {
                status: 'resolved_refunded',
                resolutionNote: `${input.note} (${maskBankReference(input.bankReference)})`,
                resolvedBy: user._id,
                resolvedAt: now,
                updatedAt: now,
              },
            },
            { session },
          );
        }
      }

      const masked = maskBankReference(input.bankReference);
      const updated = await this.db.collection('refund_cases').findOneAndUpdate(
        { _id: rc._id, version: rc.version },
        {
          $set: { status: 'refunded', payoutBy: user._id, maskedBankReference: masked, updatedAt: now },
          $push: { timeline: { status: 'refunded', at: now, actor: user._id, note: `${input.note} (${masked})` } },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Refund case changed concurrently.', 409);

      const account = await this.db.collection('billing_accounts').findOne({ _id: rc.billingAccountId }, { session });
      if (account) await this.notifyStatusChange(account, updated, session);
      await this.audit.record(
        { actor: user._id, target: rc._id, action: 'refund.payout_confirmed', metadata: { refundId: rc._id, amountVnd: bankRefundVnd } },
        session,
      );
      return this.serialize(updated);
    });
  }

  private async notifyStatusChange(account: BillingAccount, rc: RefundCase, session: ClientSession): Promise<void> {
    const recipients = account.ownerType === 'user'
      ? [account.ownerId]
      : [
          ...new Set([
            rc.requestedBy,
            ...(await this.db.collection('org_memberships').find({ orgId: account.ownerId, status: 'active', role: { $in: ['owner', 'billing_admin'] } }, { projection: { userId: 1 }, session }).toArray()).map((m) => m.userId),
          ]),
        ];
    await this.notifications.enqueue(
      {
        eventId: `refund:${rc._id}:v${rc.version}:${rc.status}`,
        type: 'refund.status_changed',
        category: 'refund',
        scope: account.ownerType === 'org' ? 'org' : 'personal',
        ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
        billingAccountId: account._id,
        recipientUserIds: recipients,
        title: { vi: `Hồ sơ hoàn tiền ${rc.caseCode}: ${rc.status}`, en: `Refund case ${rc.caseCode}: ${rc.status}` },
        body: {
          vi: `Trạng thái yêu cầu hoàn tiền ${rc.caseCode} đã chuyển sang "${rc.status}".`,
          en: `Your refund case ${rc.caseCode} status is now "${rc.status}".`,
        },
        actionPath: account.ownerType === 'org' && account.ownerId
          ? `/orgs/${encodeURIComponent(account.ownerId)}/billing?refund=${encodeURIComponent(rc._id)}`
          : '/account/billing?account=' + encodeURIComponent(account._id) + '&refund=' + encodeURIComponent(rc._id),
        metadata: { billingAccountId: account._id, refundId: rc._id, status: rc.status },
      },
      session,
    );
  }

  private serialize(rc: RefundCase) {
    return {
      id: rc._id,
      caseCode: rc.caseCode,
      billingAccountId: rc.billingAccountId,
      orderId: rc.orderId ?? null,
      paymentReviewCaseId: rc.paymentReviewCaseId ?? null,
      movementId: rc.movementId ?? null,
      kind: rc.kind,
      requestedBy: rc.requestedBy,
      reason: rc.reason,
      requestedAmountVnd: rc.requestedAmountVnd,
      approvedAmountVnd: rc.approvedAmountVnd ?? null,
      walletRefundVnd: rc.walletRefundVnd ?? null,
      bankRefundVnd: rc.bankRefundVnd ?? null,
      addonUnitsToRevoke: rc.addonUnitsToRevoke ?? null,
      addonRevokedUnits: rc.addonRevokedUnits ?? null,
      status: rc.status,
      maskedBankReference: rc.maskedBankReference ?? null,
      rejectionReason: rc.rejectionReason ?? null,
      version: rc.version,
      timeline: rc.timeline.map((t) => ({ ...t, at: t.at.toISOString() })),
      createdAt: rc.createdAt.toISOString(),
      updatedAt: rc.updatedAt.toISOString(),
    };
  }
}
