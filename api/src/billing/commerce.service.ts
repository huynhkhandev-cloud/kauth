import type { QuotaBucket } from '../database/entities.js';
import { Injectable } from '@nestjs/common';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import QRCode from 'qrcode';
import vietQr from 'vietnam-qr-pay';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { displayNameSchema, idSchema, paginationSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type {
  BannerCampaign,
  BillingAccount,
  BillingCycle,
  BillingOrder,
  BillingQuote,
  CouponRecord,
  PaymentIntent,
  PlanCode,
  SubscriptionRecord,
} from '../database/entities.js';
import { OutboxService } from '../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { GeneralSettingsService } from '../settings/general-settings.service.js';
import {
  advanceUtcPeriod,
  computeCouponDiscountVnd,
  computeUpgradeProrationVnd,
  currentUtcMonthWindow,
  DEFAULT_POLICY_VERSION,
  PLAN_RANK,
  planPriceForCycle,
  RENEWAL_GRACE_MS,
  subscriptionAt,
  vietnamDayKey,
} from './catalog.js';
import { encodeTimeIdCursor, LedgerService, parseTimeIdCursor } from './ledger.service.js';
import { billingPortalPath, QuotaService } from './quota.service.js';

const QUOTE_TTL_MS = 15 * 60 * 1000;
const PAST_DUE_RETRY_BACKOFF_MS = 60 * 60 * 1000;
const LIFECYCLE_BATCH_SIZE = 100;
const LIFECYCLE_MAX_SUBS_PER_RUN = 500;

export const createQuoteInputSchema = z.object({
  kind: z.enum(['subscription_new', 'subscription_upgrade', 'subscription_renewal', 'quota_addon', 'wallet_topup']),
  planCode: z.enum(['free', 'pro', 'business', 'enterprise']).optional(),
  billingCycle: z.enum(['monthly', 'yearly']).optional(),
  addonSku: z.string().trim().min(1).max(64).optional(),
  addonQuantity: z.number().int().min(1).max(20).default(1),
  topupAmountVnd: z.number().int().min(10_000).max(50_000_000).optional(),
  walletAmountVnd: z.number().int().min(0).max(50_000_000).default(0),
  couponCode: z.string().trim().min(2).max(40).optional(),
}).strict();

export const createOrderInputSchema = z.object({
  quoteId: idSchema,
  idempotencyKey: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  acceptedPolicyVersion: z.string().trim().min(1).max(64),
  confirmExpiringMauWindow: z.boolean().default(false),
  expectedSubscriptionVersion: z.number().int().positive().optional(),
}).strict();

export const renewalPreferenceInputSchema = z.object({
  autoRenewFromWallet: z.boolean(),
  approvedRenewalPriceVnd: z.number().int().min(0).optional(),
  expectedVersion: z.number().int().positive(),
}).strict();

export const scheduleChangeInputSchema = z.object({
  action: z.enum(['downgrade', 'cancel', 'cycle_switch', 'clear_schedule']),
  targetPlanCode: z.enum(['free', 'pro', 'business']).optional(),
  targetBillingCycle: z.enum(['none', 'monthly', 'yearly']).optional(),
  expectedVersion: z.number().int().positive(),
}).strict();

export const createCouponInputSchema = z.object({
  name: displayNameSchema,
  codes: z.array(z.string().trim().min(3).max(32).regex(/^[A-Za-z0-9_-]+$/)).min(1).max(50),
  discountType: z.enum(['percent_bps', 'fixed_vnd']),
  discountValue: z.number().int().positive(),
  maxDiscountVnd: z.number().int().positive().optional(),
  minOrderVnd: z.number().int().min(0).default(0),
  allowedPlans: z.array(z.enum(['pro', 'business'])).min(1),
  allowedCycles: z.array(z.enum(['monthly', 'yearly'])).min(1),
  maxTotalRedemptions: z.number().int().min(1).max(1_000_000),
  maxPerAccountRedemptions: z.number().int().min(1).max(100).default(1),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
}).strict();

export const saveBannerInputSchema = z.object({
  placement: z.enum(['home', 'pricing', 'dashboard']),
  title: z.object({ vi: z.string().trim().min(1).max(120), en: z.string().trim().min(1).max(120) }).strict(),
  body: z.object({ vi: z.string().trim().min(1).max(300), en: z.string().trim().min(1).max(300) }).strict(),
  ctaLabel: z.object({ vi: z.string().trim().min(1).max(60), en: z.string().trim().min(1).max(60) }).strict(),
  ctaPath: z.string().trim().min(1).max(200).regex(/^\/(?!\/)[A-Za-z0-9/_?&=-]*$/, 'Banner CTA must be a safe internal path.'),
  imageUrl: z.string().trim().regex(/^\/(?!\/)[A-Za-z0-9/._-]+$/).optional(),
  couponId: idSchema.optional(),
  audiencePlans: z.array(z.enum(['free', 'pro', 'business', 'enterprise'])).default([]),
  audienceLocales: z.array(z.enum(['vi', 'en'])).default(['vi', 'en']),
  priority: z.number().int().min(0).max(1000).default(10),
  frequencyCapPerDay: z.number().int().min(1).max(100).default(5),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  status: z.enum(['draft', 'scheduled', 'active', 'archived']).default('draft'),
}).strict();

function generatePaymentCode(prefix: string): string {
  const token = randomBytes(5).toString('hex').toUpperCase();
  return `${prefix}${token}`;
}

function buildVietQrUrl(bankCode: string, accountNumber: string, amountVnd: number, paymentCode: string, accountName: string): string {
  if (!bankCode || !accountNumber) return '';
  const params = new URLSearchParams({
    amount: String(amountVnd),
    addInfo: paymentCode,
    ...(accountName ? { accountName } : {}),
  });
  return `https://img.vietqr.io/image/${encodeURIComponent(bankCode)}-${encodeURIComponent(accountNumber)}-compact2.png?${params.toString()}`;
}

/**
 * Single shared validator for subscription state transitions across quote, order, SePay allocation, and settlement (docs/21).
 * Throws ApiError when a subscription_new, subscription_renewal, or subscription_upgrade order can no longer be applied.
 */
export function assertSubscriptionOrderTransition(
  kind: BillingQuote['kind'],
  targetPlanCode: PlanCode | undefined,
  targetBillingCycle: BillingCycle | undefined,
  sub: SubscriptionRecord,
  now: Date,
): void {
  if (kind === 'subscription_new') {
    if (sub.planCode !== 'free' && sub.status !== 'cancelled' && sub.currentPeriodEnd !== null) {
      throw new ApiError(
        'subscription_already_active',
        'This billing account already has a paid subscription. Use subscription_upgrade, subscription_renewal, or schedule a plan change.',
        409,
      );
    }
    if (!targetPlanCode || targetPlanCode === 'free' || !targetBillingCycle || targetBillingCycle === 'none') {
      throw new ApiError('invalid_plan', 'Select a paid plan and billing cycle for subscription_new.', 400);
    }
  } else if (kind === 'subscription_renewal') {
    if (sub.status === 'cancelled') {
      throw new ApiError('subscription_cancelled', 'Cancelled subscriptions cannot be renewed. Start a new subscription instead.', 409);
    }
    if (sub.planCode === 'free' || !sub.currentPeriodEnd) {
      throw new ApiError('invalid_renewal', 'Free subscriptions cannot be renewed. Use subscription_new instead.', 409);
    }
    if (
      sub.pendingRenewal
      && sub.pendingRenewal.periodStart.getTime() === sub.currentPeriodEnd.getTime()
      && now < sub.currentPeriodEnd
    ) {
      throw new ApiError(
        'renewal_already_paid',
        'The upcoming renewal period has already been paid and will activate automatically at period rollover.',
        409,
      );
    }
    // Evaluate scheduled changes against the start of the renewal period being purchased (currentPeriodEnd) as well as now,
    // so early renewal honors scheduled downgrades/cancellations instead of charging the old plan and erasing scheduledChange!
    const renewalScheduledChange =
      sub.scheduledChange && (sub.scheduledChange.effectiveAt <= sub.currentPeriodEnd || sub.scheduledChange.effectiveAt <= now)
        ? sub.scheduledChange
        : null;
    if (renewalScheduledChange && renewalScheduledChange.targetPlanCode === 'free') {
      throw new ApiError(
        'subscription_cancelled',
        'This subscription has a scheduled cancellation to Free for the upcoming period. Cancel the scheduled change before renewing, or start a new subscription after it ends.',
        409,
      );
    }
    // Enforce the 3-day grace window anchored strictly to currentPeriodEnd, independent of worker lag!
    const maxGraceEnd = new Date(sub.currentPeriodEnd.getTime() + RENEWAL_GRACE_MS);
    const effectiveGraceEnd = sub.gracePeriodEnd && sub.gracePeriodEnd < maxGraceEnd ? sub.gracePeriodEnd : maxGraceEnd;
    if (effectiveGraceEnd <= now) {
      throw new ApiError(
        'subscription_grace_expired',
        'The 3-day renewal grace window has elapsed. Start a new subscription instead.',
        409,
      );
    }
    const expectedPlan = renewalScheduledChange ? renewalScheduledChange.targetPlanCode : sub.planCode;
    const expectedCycle = renewalScheduledChange ? renewalScheduledChange.targetBillingCycle : sub.billingCycle;
    if (targetPlanCode !== expectedPlan || targetBillingCycle !== expectedCycle) {
      throw new ApiError(
        'renewal_plan_mismatch',
        `Renewal must match the active or scheduled plan for the upcoming period (${expectedPlan}/${expectedCycle}). Use upgrade or schedule-change to switch plans.`,
        409,
      );
    }
  } else if (kind === 'subscription_upgrade') {
    if (sub.planCode === 'free' || !sub.currentPeriodEnd) {
      throw new ApiError('invalid_upgrade', 'Use subscription_new to upgrade from Free to a paid plan.', 400);
    }
    if (sub.status !== 'active' || sub.currentPeriodEnd <= now) {
      throw new ApiError(
        'subscription_period_ended',
        'Mid-cycle upgrade is only allowed during an active paid billing period. Renew the subscription before upgrading.',
        409,
      );
    }
    if (!targetPlanCode || PLAN_RANK[targetPlanCode] <= PLAN_RANK[sub.planCode]) {
      throw new ApiError('invalid_upgrade', 'Mid-cycle upgrade requires a strictly higher plan tier.', 400);
    }
    if (sub.billingCycle !== targetBillingCycle) {
      throw new ApiError('cycle_switch_scheduled', 'Changing billing cycle must be scheduled at period end.', 400);
    }
  }
}

/** Validate that a pending subscription order (new, upgrade, or renewal) can still be settled against current subscription state. */
export function assertSubscriptionOrderSettleable(
  order: Pick<BillingOrder, 'kind' | 'planCode' | 'billingCycle' | 'sourcePlanCode' | 'sourceBillingCycle' | 'sourcePeriodEnd' | 'targetPeriodKey'>,
  storedSub: SubscriptionRecord | null,
  now: Date,
): void {
  if (!storedSub) throw new ApiError('not_found', 'Subscription not found.', 404);
  // For a renewal of the stored period the validator reports its exact cancellation or grace deadline.
  const sub = order.kind === 'subscription_renewal' && !storedSub.pendingRenewal
    ? storedSub
    : subscriptionAt(storedSub, now);
  if (!order.planCode || !order.billingCycle || order.billingCycle === 'none') {
    throw new ApiError('invalid_plan', 'Subscription order is missing plan or billing cycle.', 400);
  }
  assertSubscriptionOrderTransition(order.kind, order.planCode, order.billingCycle, sub, now);
  if (order.kind === 'subscription_upgrade') {
    if (
      (order.sourcePlanCode && sub.planCode !== order.sourcePlanCode)
      || (order.sourceBillingCycle && sub.billingCycle !== order.sourceBillingCycle)
      || (order.sourcePeriodEnd && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() !== order.sourcePeriodEnd.getTime()))
    ) {
      throw new ApiError(
        'subscription_period_changed',
        'The subscription plan or billing period changed after this upgrade was quoted. Route the payment to review.',
        409,
      );
    }
  } else if (order.kind === 'subscription_renewal') {
    if (order.sourcePeriodEnd && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() !== order.sourcePeriodEnd.getTime())) {
      throw new ApiError(
        'subscription_period_changed',
        'The subscription billing period already changed after this renewal was quoted. Route the payment to review.',
        409,
      );
    }
    if (order.targetPeriodKey && sub.currentPeriodEnd) {
      const currentTargetKey = `${order.planCode}:${order.billingCycle}:${sub.currentPeriodEnd.toISOString().slice(0, 10)}`;
      if (order.targetPeriodKey !== currentTargetKey) {
        throw new ApiError(
          'subscription_period_changed',
          'The subscription renewal period no longer matches the quoted target period.',
          409,
        );
      }
    }
  }
}

@Injectable()
export class CommerceService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly generalSettings: GeneralSettingsService,
    private readonly quotas: QuotaService,
    private readonly ledger: LedgerService,
    private readonly notifications: NotificationsService,
    private readonly outbox: OutboxService,
  ) {}

  /** Resolve and verify caller's access to a billing account (personal owner or org owner/billing_admin/auditor). */
  async authorizeBillingAccount(
    billingAccountId: string,
    userId: string,
    mode: 'read' | 'write',
    session?: ClientSession,
  ): Promise<BillingAccount> {
    return (await this.billingAccountAccess(billingAccountId, userId, mode, session)).account;
  }

  private async billingAccountAccess(billingAccountId: string, userId: string, mode: 'read' | 'write', session?: ClientSession) {
    const account = await this.db.collection('billing_accounts').findOne({ _id: billingAccountId }, { session });
    if (!account) throw new ApiError('not_found', 'Billing account not found.', 404);
    if (account.ownerType === 'user') {
      if (account.ownerId !== userId) throw new ApiError('not_found', 'Billing account not found.', 404);
      return { account, canManage: true };
    }
    const allowedRoles: Array<'owner' | 'billing_admin' | 'auditor'> = mode === 'read' ? ['owner', 'billing_admin', 'auditor'] : ['owner', 'billing_admin'];
    const membership = await this.db.collection('org_memberships').findOne(
      { orgId: account.ownerId, userId, status: 'active', role: { $in: allowedRoles } },
      { session },
    );
    if (!membership) throw new ApiError('forbidden', 'You do not have billing access to this organization account.', 403);
    return { account, canManage: membership.role !== 'auditor' };
  }

  async quotaOffers(billingAccountId: string, userId: string, bucket: QuotaBucket) {
    const { account, canManage } = await this.billingAccountAccess(billingAccountId, userId, 'read');
    const subscription = await this.currentSubscription(billingAccountId, await this.db.primaryTime());
    return { items: await this.quotas.buildOffers(account, subscription, bucket, canManage) };
  }

  async listAccessibleBillingAccounts(userId: string, userName: string) {
    const personal = await this.quotas.ensureBillingAccount('user', userId, userName);
    const memberships = await this.db.collection('org_memberships').find(
      { userId, status: 'active', role: { $in: ['owner', 'billing_admin', 'auditor'] } },
    ).toArray();
    const accounts: Array<{
      id: string; ownerType: 'user' | 'org'; ownerId: string; displayName: string;
      canManage: boolean; planCode: PlanCode; availableVnd: number; heldVnd: number; withdrawableVnd: number;
    }> = [{
      id: personal.account._id,
      ownerType: 'user', canManage: true,
      ownerId: userId,
      displayName: personal.account.displayName,
      planCode: personal.subscription.planCode,
      availableVnd: personal.wallet.availableVnd,
      heldVnd: personal.wallet.heldVnd,
      withdrawableVnd: personal.wallet.withdrawableVnd,
    }];

    for (const m of memberships) {
      const org = await this.db.collection('organizations').findOne({ _id: m.orgId });
      if (!org) continue;
      const orgBilling = await this.quotas.ensureBillingAccount('org', org._id, org.name);
      accounts.push({
        id: orgBilling.account._id,
        ownerType: 'org', canManage: m.role === 'owner' || m.role === 'billing_admin',
        ownerId: org._id,
        displayName: orgBilling.account.displayName,
        planCode: orgBilling.subscription.planCode,
        availableVnd: orgBilling.wallet.availableVnd,
        heldVnd: orgBilling.wallet.heldVnd,
        withdrawableVnd: orgBilling.wallet.withdrawableVnd,
      });
    }
    return { items: accounts };
  }

  /** True only when SePay intake and merchant bank account details are ready to generate and match VietQR transfers. */
  isSePayQrReady(): boolean {
    return (
      this.settings.get('KSSO_SEPAY_ENABLED')
      && this.settings.get('KSSO_SEPAY_BANK_CODE').trim().length > 0
      && this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER').trim().length > 0
      && this.settings.get('KSSO_SEPAY_WEBHOOK_SECRET').trim().length > 0
    );
  }

  /** Validate subscription state transitions for new/upgrade/renewal orders at quote, order, and settlement (docs/21). */
  private assertSubscriptionOrderTransition(
    kind: BillingQuote['kind'],
    targetPlanCode: PlanCode | undefined,
    targetBillingCycle: BillingCycle | undefined,
    sub: SubscriptionRecord,
    now: Date,
  ): void {
    assertSubscriptionOrderTransition(kind, targetPlanCode, targetBillingCycle, sub, now);
  }

  /* ============ PUBLIC CATALOG & BANNERS ============ */
  async getPublicPlans() {
    const catalog = await this.quotas.getPublishedCatalog();
    const general = await this.generalSettings.getPublished();
    return {
      planVersion: catalog.planVersion,
      currency: catalog.currency,
      taxRateBps: catalog.taxRateBps,
      taxInclusive: catalog.taxInclusive,
      effectiveAt: catalog.effectiveAt.toISOString(),
      checkoutEnabled: this.settings.get('KSSO_BILLING_ENABLED') && general.commercialContactReady,
      qrPaymentAvailable: this.isSePayQrReady(),
      plans: catalog.plans,
      addons: catalog.addons.filter((a) => a.publishedForCheckout),
      policyVersion: DEFAULT_POLICY_VERSION,
    };
  }

  async personalBannerPlan(userId: string): Promise<PlanCode> {
    const account = await this.db.collection('billing_accounts').findOne({ ownerType: 'user', ownerId: userId }, { projection: { _id: 1 } });
    if (!account) return 'free';
    const sub = await this.db.collection('subscriptions').findOne({ billingAccountId: account._id });
    return sub ? subscriptionAt(sub, await this.db.primaryTime()).planCode : 'free';
  }

  async getPublicBanners(params: { placement?: 'home' | 'pricing' | 'dashboard'; locale: 'vi' | 'en'; planCode?: PlanCode; actorKey?: string }) {
    const now = await this.db.primaryTime();
    const dayKeyVn = vietnamDayKey(now);
    const filter: Record<string, unknown> = {
      status: { $in: ['active', 'scheduled'] },
      startsAt: { $lte: now },
      endsAt: { $gt: now },
    };
    if (params.placement) filter.placement = params.placement;
    const campaigns = await this.db.collection('banner_campaigns')
      .find(filter)
      .sort({ priority: -1, _id: 1 })
      .limit(50)
      .toArray();

    const dismissals = params.actorKey
      ? new Set(
          (await this.db.collection('banner_dismissals').find({ actorKey: params.actorKey }).toArray())
            .map((d) => `${d.campaignId}:v${d.campaignVersion}`),
        )
      : new Set<string>();

    const activeByPlacement = new Map<string, BannerCampaign>();
    for (const c of campaigns) {
      if (activeByPlacement.has(c.placement)) continue;
      if (c.audienceLocales.length && !c.audienceLocales.includes(params.locale)) continue;
      if (c.audiencePlans.length && !c.audiencePlans.includes(params.planCode ?? 'free')) continue;
      const key = `${c._id}:v${c.version}`;
      if (dismissals.has(key)) continue;

      // Hide banner automatically if linked coupon is paused, expired, or exhausted (docs/21)
      if (c.couponId) {
        const coupon = await this.db.collection('coupons').findOne({ _id: c.couponId });
        if (!coupon || coupon.status !== 'active' || coupon.endsAt <= now || coupon.startsAt > now) continue;
        const usedOrHeld = await this.countCouponActiveUses(coupon._id);
        if (usedOrHeld >= coupon.maxTotalRedemptions) continue;
      }
      if (params.actorKey) {
        const impressions = this.db.collection('banner_impressions');
        const identity = { actorKey: params.actorKey, campaignId: c._id, campaignVersion: c.version, dayKeyVn };
        const available = { ...identity, count: { $lt: c.frequencyCapPerDay } };
        const increment = { $inc: { count: 1 }, $set: { updatedAt: now } };
        try {
          await impressions.updateOne(available, {
            ...increment,
            $setOnInsert: { ...identity, _id: randomUUID(), purgeAt: new Date(now.getTime() + 7 * 86_400_000) },
          }, { upsert: true });
        } catch (err) {
          if (!isDuplicate(err)) throw err;
          // A concurrent request may just have inserted this actor's first impression.
          const claim = await impressions.updateOne(available, increment);
          if (!claim.modifiedCount) continue;
        }
      }
      activeByPlacement.set(c.placement, c);
    }

    return {
      items: [...activeByPlacement.values()].map((c) => ({
        id: c._id,
        placement: c.placement,
        title: c.title[params.locale],
        body: c.body[params.locale],
        ctaLabel: c.ctaLabel[params.locale],
        ctaPath: c.ctaPath,
        imageUrl: c.imageUrl ?? null,
        couponId: c.couponId ?? null,
        priority: c.priority,
        version: c.version,
        endsAt: c.endsAt.toISOString(),
      })),
    };
  }

  async dismissBanner(actorKey: string, campaignId: string, version: number) {
    const now = await this.db.primaryTime();
    const purgeAt = new Date(now.getTime() + 90 * 86_400_000);
    await this.db.collection('banner_dismissals').updateOne(
      { actorKey, campaignId, campaignVersion: version },
      { $setOnInsert: { _id: randomUUID(), actorKey, campaignId, campaignVersion: version, dismissedAt: now, purgeAt } },
      { upsert: true },
    );
    return { dismissed: true };
  }

  /* ============ QUOTES & ORDERS ============ */
  private async countCouponActiveUses(couponId: string, session?: ClientSession, billingAccountId?: string): Promise<number> {
    return this.db.collection('coupon_redemptions').countDocuments(
      {
        couponId,
        ...(billingAccountId ? { billingAccountId } : {}),
        // Expiration releases the hold after checking for a timely webhook.
        status: { $in: ['redeemed', 'held'] },
      },
      { session },
    );
  }

  private async validateCouponForOrder(params: {
    couponCode: string;
    kind: BillingQuote['kind'];
    planCode?: PlanCode;
    billingCycle?: BillingCycle;
    subtotalVnd: number;
    billingAccountId: string;
    now: Date;
    session?: ClientSession;
  }): Promise<{ coupon: CouponRecord; codeNormalized: string; discountVnd: number }> {
    // V1 rule: coupons apply to first-time subscription purchases only; not topup, upgrade proration, or renewal
    if (params.kind !== 'subscription_new') {
      throw new ApiError('coupon_not_applicable', 'Promotional codes apply only to initial subscription purchases.', 400);
    }
    const codeNormalized = params.couponCode.trim().toUpperCase();
    const codeDoc = await this.db.collection('coupon_codes').findOne(
      { codeNormalized, status: 'active' },
      { session: params.session },
    );
    if (!codeDoc) throw new ApiError('invalid_coupon', 'The promotional code is invalid or inactive.', 400);
    const coupon = await this.db.collection('coupons').findOne({ _id: codeDoc.couponId }, { session: params.session });
    if (!coupon || coupon.status !== 'active' || params.now < coupon.startsAt || params.now >= coupon.endsAt) {
      throw new ApiError('coupon_expired', 'The promotional code has expired or is not active.', 400);
    }
    if (params.planCode && !coupon.allowedPlans.includes(params.planCode)) {
      throw new ApiError('coupon_not_applicable', 'This promotional code is not valid for the selected plan.', 400);
    }
    if (params.billingCycle && !coupon.allowedCycles.includes(params.billingCycle)) {
      throw new ApiError('coupon_not_applicable', 'This promotional code is not valid for the selected billing cycle.', 400);
    }
    if (params.subtotalVnd < coupon.minOrderVnd) {
      throw new ApiError('coupon_min_order', `Minimum order amount of ${coupon.minOrderVnd} VND is required for this code.`, 400);
    }
    const [totalUsed, accountUsed] = await Promise.all([
      this.countCouponActiveUses(coupon._id, params.session),
      this.countCouponActiveUses(coupon._id, params.session, params.billingAccountId),
    ]);
    if (totalUsed >= coupon.maxTotalRedemptions) {
      throw new ApiError('coupon_exhausted', 'This promotional code has reached its redemption limit.', 409);
    }
    if (accountUsed >= coupon.maxPerAccountRedemptions) {
      throw new ApiError('coupon_account_limit', 'This billing account has already used this promotional code.', 409);
    }
    const discountVnd = computeCouponDiscountVnd({
      eligibleAmountVnd: params.subtotalVnd,
      discountType: coupon.discountType,
      discountValue: coupon.discountValue,
      maxDiscountVnd: coupon.maxDiscountVnd,
    });
    return { coupon, codeNormalized, discountVnd };
  }

  private async currentSubscription(billingAccountId: string, now: Date, session?: ClientSession) {
    const stored = await this.db.collection('subscriptions').findOne({ billingAccountId }, { session });
    if (!stored) throw new ApiError('not_found', 'Subscription not found.', 404);
    return this.persistSubscriptionPeriod(stored, subscriptionAt(stored, now), now, session);
  }

  private async persistSubscriptionPeriod(stored: SubscriptionRecord, sub: SubscriptionRecord, now: Date, session?: ClientSession) {
    if (session && sub !== stored) {
      const result = await this.db.collection('subscriptions').updateOne(
        { _id: stored._id, version: stored.version },
        {
          $set: {
            planCode: sub.planCode, planVersion: sub.planVersion, billingCycle: sub.billingCycle,
            status: sub.status, anchorDayUtc: sub.anchorDayUtc, currentPeriodStart: sub.currentPeriodStart,
            currentPeriodEnd: sub.currentPeriodEnd, autoRenewFromWallet: sub.autoRenewFromWallet, updatedAt: now,
            ...(sub.gracePeriodEnd ? { gracePeriodEnd: sub.gracePeriodEnd } : {}),
          },
          $unset: {
            ...(!sub.pendingRenewal ? { pendingRenewal: '' } : {}),
            ...(!sub.nextRenewalAttemptAt ? { nextRenewalAttemptAt: '' } : {}),
            ...(!sub.gracePeriodEnd ? { gracePeriodEnd: '' } : {}),
            ...(sub.approvedRenewalPriceVnd === undefined ? { approvedRenewalPriceVnd: '' } : {}),
            ...(!sub.scheduledChange ? { scheduledChange: '' } : {}),
          },
          $inc: { version: 1 },
        },
        { session },
      );
      if (result.modifiedCount !== 1) throw new ApiError('version_conflict', 'Subscription changed concurrently.', 409);
    }
    return sub;
  }

  async createQuote(principal: Principal, billingAccountId: string, input: z.infer<typeof createQuoteInputSchema>) {
    const account = await this.authorizeBillingAccount(billingAccountId, principal.user._id, 'write');
    const now = await this.db.primaryTime();
    const catalog = await this.quotas.getPublishedCatalog();
    const sub = await this.currentSubscription(billingAccountId, now);
    const wallet = await this.ledger.getWallet(billingAccountId);

    let subtotalVnd = 0;
    let planCode: PlanCode | undefined = input.planCode;
    let billingCycle: BillingCycle | undefined = input.billingCycle;
    let addonSku: string | undefined;
    let addonQuantity: number | undefined;
    let topupAmountVnd: number | undefined;
    let mauRemainingHours: number | null = null;
    let sourcePlanCode: PlanCode | undefined;
    let sourceBillingCycle: BillingCycle | undefined;
    let sourcePeriodEnd: Date | undefined;
    let sourceSubscriptionVersion: number | undefined;
    let targetPeriodKey: string | undefined;

    if (input.kind === 'wallet_topup') {
      if (!this.isSePayQrReady()) {
        throw new ApiError('qr_payment_unavailable', 'Bank transfer / VietQR top-up channel is not currently ready.', 503);
      }
      if (!input.topupAmountVnd) throw new ApiError('invalid_input', 'topupAmountVnd is required for wallet top-up.', 400);
      subtotalVnd = input.topupAmountVnd;
      topupAmountVnd = input.topupAmountVnd;
    } else if (input.kind === 'quota_addon') {
      const sku = catalog.addons.find((a) => a.sku === input.addonSku && a.publishedForCheckout);
      if (!sku) throw new ApiError('not_found', 'Add-on SKU not found.', 404);
      if (sku.requiresOrg && account.ownerType !== 'org') {
        throw new ApiError('addon_requires_org', 'This add-on is available only for organization billing accounts.', 400);
      }
      if (!sku.allowedPlans.includes(sub.planCode)) {
        throw new ApiError('addon_not_eligible', 'Your current plan is not eligible for this add-on.', 400);
      }
      subtotalVnd = sku.priceVnd * input.addonQuantity;
      addonSku = sku.sku;
      addonQuantity = input.addonQuantity;
      if (sku.durationKind === 'current_utc_month') {
        const { resetAt } = currentUtcMonthWindow(now);
        mauRemainingHours = Math.max(0, Math.floor((resetAt.getTime() - now.getTime()) / 3_600_000));
      }
    } else if (input.kind === 'subscription_upgrade') {
      if (!input.planCode || !input.billingCycle) throw new ApiError('invalid_input', 'planCode and billingCycle are required.', 400);
      this.assertSubscriptionOrderTransition('subscription_upgrade', input.planCode, input.billingCycle, sub, now);
      const oldPlan = catalog.plans.find((p) => p.code === sub.planCode);
      const newPlan = catalog.plans.find((p) => p.code === input.planCode && p.publishedForCheckout);
      if (!oldPlan || !newPlan) throw new ApiError('not_found', 'Target plan is not available for self-serve upgrade.', 404);
      const oldPrice = planPriceForCycle(oldPlan, sub.billingCycle) ?? 0;
      const newPrice = planPriceForCycle(newPlan, input.billingCycle);
      if (newPrice === null) throw new ApiError('contact_sales', 'Enterprise plan requires a custom quote.', 400);
      subtotalVnd = computeUpgradeProrationVnd({
        oldPriceVnd: oldPrice,
        newPriceVnd: newPrice,
        periodStart: sub.currentPeriodStart,
        periodEnd: sub.currentPeriodEnd!,
        now,
      });
      sourcePlanCode = sub.planCode;
      sourceBillingCycle = sub.billingCycle;
      sourcePeriodEnd = sub.currentPeriodEnd!;
      sourceSubscriptionVersion = sub.version;
    } else {
      // subscription_new or subscription_renewal — strictly validate subscription transition!
      if (!input.planCode || !input.billingCycle) throw new ApiError('invalid_input', 'planCode and billingCycle are required.', 400);
      this.assertSubscriptionOrderTransition(input.kind, input.planCode, input.billingCycle, sub, now);
      const targetPlan = catalog.plans.find((p) => p.code === input.planCode && p.publishedForCheckout);
      if (!targetPlan) throw new ApiError('not_found', 'Plan is not available for checkout.', 404);
      const price = planPriceForCycle(targetPlan, input.billingCycle);
      if (price === null || price <= 0) throw new ApiError('invalid_plan', 'Select a paid plan cycle for checkout.', 400);
      subtotalVnd = price;
      // Lock the target renewal period at quote time so two concurrent tabs can never double-renew consecutive periods!
      if (input.kind === 'subscription_renewal' && sub.currentPeriodEnd) {
        sourcePeriodEnd = sub.currentPeriodEnd;
        sourceSubscriptionVersion = sub.version;
        targetPeriodKey = `${input.planCode}:${input.billingCycle}:${sub.currentPeriodEnd.toISOString().slice(0, 10)}`;
      }
    }

    let discountVnd = 0;
    let couponId: string | undefined;
    let couponCode: string | undefined;
    if (input.couponCode) {
      const evaluated = await this.validateCouponForOrder({
        couponCode: input.couponCode,
        kind: input.kind,
        planCode,
        billingCycle,
        subtotalVnd,
        billingAccountId,
        now,
      });
      discountVnd = evaluated.discountVnd;
      couponId = evaluated.coupon._id;
      couponCode = evaluated.codeNormalized;
    }

    const netAfterDiscount = Math.max(0, subtotalVnd - discountVnd);
    const taxVnd = catalog.taxInclusive
      ? Math.floor((netAfterDiscount * catalog.taxRateBps) / (10_000 + catalog.taxRateBps))
      : Math.floor((netAfterDiscount * catalog.taxRateBps) / 10_000);
    const totalVnd = catalog.taxInclusive ? netAfterDiscount : netAfterDiscount + taxVnd;

    const maxWalletUsable = input.kind === 'wallet_topup' ? 0 : Math.min(wallet.availableVnd, totalVnd);
    const walletAppliedVnd = Math.min(input.walletAmountVnd, maxWalletUsable);
    const qrAmountVnd = totalVnd - walletAppliedVnd;

    const settingsSnapshot = await this.generalSettings.snapshotForTransaction();
    const expiresAt = new Date(now.getTime() + QUOTE_TTL_MS);
    const quote: BillingQuote = {
      _id: randomUUID(),
      billingAccountId,
      kind: input.kind,
      planVersion: catalog.planVersion,
      ...(planCode ? { planCode } : {}),
      ...(billingCycle ? { billingCycle } : {}),
      ...(sourcePlanCode ? { sourcePlanCode } : {}),
      ...(sourceBillingCycle ? { sourceBillingCycle } : {}),
      ...(sourcePeriodEnd ? { sourcePeriodEnd } : {}),
      ...(sourceSubscriptionVersion !== undefined ? { sourceSubscriptionVersion } : {}),
      ...(targetPeriodKey ? { targetPeriodKey } : {}),
      ...(addonSku ? { addonSku, addonQuantity } : {}),
      ...(topupAmountVnd ? { topupAmountVnd } : {}),
      subtotalVnd,
      discountVnd,
      taxVnd,
      totalVnd,
      walletAppliedVnd,
      qrAmountVnd,
      ...(couponId ? { couponId, couponCode } : {}),
      policyVersion: DEFAULT_POLICY_VERSION,
      settingsSnapshot,
      createdBy: principal.user._id,
      expiresAt,
      purgeAt: new Date(expiresAt.getTime() + 7 * 86_400_000),
      createdAt: now,
    };
    await this.db.collection('billing_quotes').insertOne(quote);

    return {
      quoteId: quote._id,
      billingAccountId,
      billingAccountName: account.displayName,
      kind: quote.kind,
      planVersion: quote.planVersion,
      planCode: quote.planCode ?? null,
      billingCycle: quote.billingCycle ?? null,
      renewalStartsAt: quote.kind === 'subscription_renewal' ? quote.sourcePeriodEnd?.toISOString() ?? null : null,
      upgradeEndsAt: quote.kind === 'subscription_upgrade' ? quote.sourcePeriodEnd?.toISOString() ?? null : null,
      addonSku: quote.addonSku ?? null,
      addonQuantity: quote.addonQuantity ?? null,
      subtotalVnd: quote.subtotalVnd,
      discountVnd: quote.discountVnd,
      taxVnd: quote.taxVnd,
      totalVnd: quote.totalVnd,
      walletAvailableVnd: wallet.availableVnd,
      walletAppliedVnd: quote.walletAppliedVnd,
      qrAmountVnd: quote.qrAmountVnd,
      couponCode: quote.couponCode ?? null,
      policyVersion: quote.policyVersion,
      mauRemainingHours,
      requiresMauShortWindowConfirmation: mauRemainingHours !== null && mauRemainingHours < 48,
      expiresAt: quote.expiresAt.toISOString(),
      settingsSnapshot: quote.settingsSnapshot,
    };
  }

  async createOrder(principal: Principal, billingAccountId: string, input: z.infer<typeof createOrderInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      const account = await this.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`billing:${billingAccountId}`, session);

      const requestFingerprint = createHash('sha256')
        .update(JSON.stringify({
          quoteId: input.quoteId,
          acceptedPolicyVersion: input.acceptedPolicyVersion,
          confirmExpiringMauWindow: input.confirmExpiringMauWindow,
          expectedSubscriptionVersion: input.expectedSubscriptionVersion ?? null,
        }))
        .digest('hex');

      // Idempotency return ONLY when request inputs match — reject mismatched reuse with 409 conflict (docs/21)
      const existingOrder = await this.db.collection('billing_orders').findOne(
        { billingAccountId, idempotencyKey: input.idempotencyKey },
        { session },
      );
      if (existingOrder) {
        const sameInputs = existingOrder.requestFingerprint
          ? existingOrder.requestFingerprint === requestFingerprint
          : (existingOrder.quoteId === input.quoteId && existingOrder.policyVersion === input.acceptedPolicyVersion);
        if (!sameInputs) {
          throw new ApiError('idempotency_conflict', 'This idempotency key was already used with different order parameters.', 409);
        }
        const intent = existingOrder.paymentIntentId
          ? await this.db.collection('payment_intents').findOne({ _id: existingOrder.paymentIntentId }, { session })
          : null;
        return this.serializeOrder(existingOrder, intent);
      }

      if (!this.settings.get('KSSO_BILLING_ENABLED')) {
        throw new ApiError('billing_disabled', 'Commercial checkout is not enabled in this environment.', 503);
      }
      const pubSettings = await this.generalSettings.getPublished(session);
      if (!pubSettings.commercialContactReady) {
        throw new ApiError('contact_not_configured', 'Verified support email, phone, and legal entity details must be published before accepting orders.', 503);
      }

      const quote = await this.db.collection('billing_quotes').findOne({ _id: input.quoteId, billingAccountId }, { session });
      if (!quote) throw new ApiError('not_found', 'Quote not found.', 404);
      if (quote.expiresAt <= now) throw new ApiError('quote_expired', 'Quote has expired. Request a new quote to confirm current pricing.', 410);
      if (quote.consumedOrderId) throw new ApiError('quote_consumed', 'This quote has already been converted into an order.', 409);

      // Verify acceptedPolicyVersion matches the quoted policyVersion (docs/21 & docs/22)
      if (input.acceptedPolicyVersion !== quote.policyVersion) {
        throw new ApiError(
          'policy_version_mismatch',
          `Accepted policy version (${input.acceptedPolicyVersion}) does not match the quoted policy version (${quote.policyVersion}). Request a new quote.`,
          409,
        );
      }

      // Reject QR checkout BEFORE reserving wallet holds or creating an order if SePay / bank details are not ready (docs/21)
      if (quote.qrAmountVnd > 0 && !this.isSePayQrReady()) {
        throw new ApiError(
          'qr_payment_unavailable',
          'Bank transfer / VietQR payment channel is not configured and enabled. Use wallet balance or try again later.',
          503,
        );
      }

      const sub = await this.currentSubscription(billingAccountId, now, session);
      if (input.expectedSubscriptionVersion !== undefined && sub.version !== input.expectedSubscriptionVersion) {
        throw new ApiError('version_conflict', 'Subscription state changed concurrently. Refresh and review the updated quote.', 409);
      }
      this.assertSubscriptionOrderTransition(quote.kind, quote.planCode, quote.billingCycle, sub, now);
      if (
        quote.kind === 'subscription_upgrade'
        && (
          (quote.sourcePlanCode && sub.planCode !== quote.sourcePlanCode)
          || (quote.sourceBillingCycle && sub.billingCycle !== quote.sourceBillingCycle)
          || (quote.sourcePeriodEnd && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() !== quote.sourcePeriodEnd.getTime()))
        )
      ) {
        throw new ApiError(
          'subscription_period_changed',
          'The subscription plan or billing period changed after this upgrade quote was created. Request a fresh upgrade quote.',
          409,
        );
      }
      if (quote.kind === 'subscription_renewal') {
        const expectedPeriodKey = sub.currentPeriodEnd
          ? `${quote.planCode ?? sub.planCode}:${quote.billingCycle ?? sub.billingCycle}:${sub.currentPeriodEnd.toISOString().slice(0, 10)}`
          : null;
        if (
          (quote.sourcePeriodEnd && (!sub.currentPeriodEnd || sub.currentPeriodEnd.getTime() !== quote.sourcePeriodEnd.getTime()))
          || (quote.targetPeriodKey && quote.targetPeriodKey !== expectedPeriodKey)
        ) {
          throw new ApiError(
            'subscription_period_changed',
            'This renewal quote was generated for an earlier billing period that has already changed. Request a fresh quote.',
            409,
          );
        }
      }

      if (quote.kind === 'quota_addon' && quote.addonSku) {
        const catalog = await this.quotas.getPublishedCatalog(session);
        const sku = catalog.addons.find((a) => a.sku === quote.addonSku);
        if (sku?.durationKind === 'current_utc_month') {
          const remainingHours = (currentUtcMonthWindow(now).resetAt.getTime() - now.getTime()) / 3_600_000;
          if (remainingHours < 48 && !input.confirmExpiringMauWindow) {
            throw new ApiError('mau_window_confirmation_required', 'Less than 48 hours remain in the current UTC month. Explicit confirmation is required.', 409);
          }
        }
      }

      const orderId = randomUUID();
      const orderCode = `ORD-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`;

      // Atomic coupon cap hold (15 minutes)
      if (quote.couponId && quote.couponCode) {
        await this.db.lockState(`coupon:${quote.couponId}`, session);
        await this.validateCouponForOrder({
          couponCode: quote.couponCode,
          kind: quote.kind,
          planCode: quote.planCode,
          billingCycle: quote.billingCycle,
          subtotalVnd: quote.subtotalVnd,
          billingAccountId,
          now,
          session,
        });
        await this.db.collection('coupon_redemptions').insertOne(
          {
            _id: randomUUID(),
            couponId: quote.couponId,
            codeNormalized: quote.couponCode,
            billingAccountId,
            orderId,
            status: 'held',
            discountVnd: quote.discountVnd,
            expiresAt: new Date(now.getTime() + QUOTE_TTL_MS),
            createdAt: now,
            updatedAt: now,
          },
          { session },
        );
      }

      // Hold wallet funds if user elected wallet payment (full or hybrid)
      let walletHoldId: string | undefined;
      if (quote.walletAppliedVnd > 0) {
        const hold = await this.ledger.createHold({
          billingAccountId,
          purpose: 'order',
          referenceId: orderId,
          amountVnd: quote.walletAppliedVnd,
          expiresAt: new Date(now.getTime() + QUOTE_TTL_MS),
          session,
        });
        walletHoldId = hold._id;
      }

      // Create SePay payment intent if QR remainder > 0
      let paymentIntent: PaymentIntent | null = null;
      if (quote.qrAmountVnd > 0) {
        const prefix = this.settings.get('KSSO_SEPAY_PAYMENT_PREFIX');
        const bankCode = this.settings.get('KSSO_SEPAY_BANK_CODE').trim();
        const accountNumber = this.settings.get('KSSO_SEPAY_ACCOUNT_NUMBER').trim();
        const accountName = this.settings.get('KSSO_SEPAY_ACCOUNT_NAME').trim();
        const paymentCode = generatePaymentCode(prefix);
        const qrUrl = buildVietQrUrl(bankCode, accountNumber, quote.qrAmountVnd, paymentCode, accountName);
        if (!qrUrl) {
          throw new ApiError('qr_payment_unavailable', 'VietQR destination bank details are incomplete.', 503);
        }
        paymentIntent = {
          _id: randomUUID(),
          environment: this.settings.get('KSSO_SEPAY_ENV'),
          paymentCode,
          billingAccountId,
          orderId,
          amountVnd: quote.qrAmountVnd,
          currency: 'VND',
          bankCode,
          accountNumber,
          accountName,
          qrUrl,
          status: 'pending',
          expiresAt: new Date(now.getTime() + QUOTE_TTL_MS),
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('payment_intents').insertOne(paymentIntent, { session });
      }

      const targetPeriodKey = quote.kind === 'subscription_renewal'
        ? (quote.targetPeriodKey ?? (sub.currentPeriodEnd ? `${quote.planCode ?? sub.planCode}:${quote.billingCycle ?? sub.billingCycle}:${sub.currentPeriodEnd.toISOString().slice(0, 10)}` : undefined))
        : undefined;

      const order: BillingOrder = {
        _id: orderId,
        orderCode,
        billingAccountId,
        idempotencyKey: input.idempotencyKey,
        requestFingerprint,
        kind: quote.kind,
        status: 'awaiting_payment',
        quoteId: quote._id,
        planVersion: quote.planVersion,
        ...(quote.planCode ? { planCode: quote.planCode } : {}),
        ...(quote.billingCycle ? { billingCycle: quote.billingCycle } : {}),
        ...(targetPeriodKey ? { targetPeriodKey } : {}),
        ...(quote.sourcePlanCode ? { sourcePlanCode: quote.sourcePlanCode } : {}),
        ...(quote.sourceBillingCycle ? { sourceBillingCycle: quote.sourceBillingCycle } : {}),
        ...(quote.sourcePeriodEnd ? { sourcePeriodEnd: quote.sourcePeriodEnd } : {}),
        ...(quote.sourceSubscriptionVersion !== undefined ? { sourceSubscriptionVersion: quote.sourceSubscriptionVersion } : {}),
        ...(quote.addonSku ? { addonSku: quote.addonSku, addonQuantity: quote.addonQuantity } : {}),
        subtotalVnd: quote.subtotalVnd,
        discountVnd: quote.discountVnd,
        taxVnd: quote.taxVnd,
        totalVnd: quote.totalVnd,
        walletAppliedVnd: quote.walletAppliedVnd,
        qrAmountVnd: quote.qrAmountVnd,
        ...(walletHoldId ? { walletHoldId } : {}),
        ...(paymentIntent ? { paymentIntentId: paymentIntent._id } : {}),
        ...(quote.couponId ? { couponId: quote.couponId, couponCode: quote.couponCode } : {}),
        policyVersion: quote.policyVersion,
        settingsSnapshot: quote.settingsSnapshot,
        createdBy: user._id,
        expiresAt: new Date(now.getTime() + QUOTE_TTL_MS),
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('billing_orders').insertOne(order, { session });
      await this.db.collection('billing_quotes').updateOne({ _id: quote._id }, { $set: { consumedOrderId: order._id } }, { session });

      await this.audit.record(
        {
          actor: user._id,
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          target: order._id,
          action: 'billing.order_created',
          metadata: { billingAccountId, orderId: order._id, amountVnd: order.totalVnd },
        },
        session,
      );

      // Zero-total or 100%-wallet orders settle immediately in the same commit
      if (order.qrAmountVnd === 0) {
        const settled = await this.settleOrderInTx({ order, actor: user._id, session });
        return this.serializeOrder(settled, null);
      }

      return this.serializeOrder(order, paymentIntent);
    });
  }

  /**
   * Atomically settle a billing order (called immediately for wallet/zero-total orders,
   * or by SePay webhook / reconciliation upon exact payment match).
   */
  async settleOrderInTx(params: {
    order: BillingOrder;
    actor: string;
    movementId?: string;
    session: ClientSession;
  }): Promise<BillingOrder> {
    const { order, actor, movementId, session } = params;
    const now = await this.db.primaryTime(session);
    const current = await this.db.collection('billing_orders').findOne({ _id: order._id }, { session });
    if (!current) throw new ApiError('not_found', 'Order not found.', 404);
    if (current.status === 'paid') return current;
    if (current.status !== 'awaiting_payment') {
      throw new ApiError('order_not_payable', `Order is in state ${current.status} and cannot be settled.`, 409);
    }

    const account = await this.db.collection('billing_accounts').findOne({ _id: current.billingAccountId }, { session });
    if (!account) throw new ApiError('not_found', 'Billing account not found.', 404);

    // 1. Capture wallet hold + post double-entry journal for wallet portion
    if (current.walletAppliedVnd > 0) {
      if (!current.walletHoldId) throw new ApiError('hold_missing', 'Order wallet hold missing.', 500);
      await this.ledger.captureHold(current.walletHoldId, session);
      await this.ledger.postJournal(
        {
          sourceKey: `order:${current._id}:wallet`,
          kind: 'order_wallet_payment',
          billingAccountId: current.billingAccountId,
          orderId: current._id,
          postings: [
            { account: 'wallet_liability', direction: 'debit', amountVnd: current.walletAppliedVnd },
            { account: 'service_revenue_clearing', direction: 'credit', amountVnd: current.walletAppliedVnd },
          ],
          actor,
          note: `Wallet payment for ${current.orderCode}`,
        },
        session,
      );
    }

    // 2. Post double-entry journal for bank QR portion
    if (current.qrAmountVnd > 0) {
      if (current.kind === 'wallet_topup') {
        await this.ledger.postJournal(
          {
            sourceKey: `order:${current._id}:topup`,
            kind: 'wallet_topup',
            billingAccountId: current.billingAccountId,
            orderId: current._id,
            movementId,
            postings: [
              { account: 'unallocated_receipts', direction: 'debit', amountVnd: current.qrAmountVnd },
              { account: 'wallet_liability', direction: 'credit', amountVnd: current.qrAmountVnd },
            ],
            actor,
            note: `SePay VietQR wallet top-up ${current.orderCode}`,
            walletDelta: {
              billingAccountId: current.billingAccountId,
              availableDeltaVnd: current.qrAmountVnd,
              withdrawableDeltaVnd: current.qrAmountVnd,
            },
          },
          session,
        );
        // Clear any past-due renewal retry backoff so auto-renewal can pick up immediately on the next tick
        await this.db.collection('subscriptions').updateOne(
          { billingAccountId: current.billingAccountId, status: 'past_due' },
          { $unset: { nextRenewalAttemptAt: '' } },
          { session },
        );
      } else {
        await this.ledger.postJournal(
          {
            sourceKey: `order:${current._id}:qr`,
            kind: 'order_qr_payment',
            billingAccountId: current.billingAccountId,
            orderId: current._id,
            movementId,
            postings: [
              { account: 'unallocated_receipts', direction: 'debit', amountVnd: current.qrAmountVnd },
              { account: 'service_revenue_clearing', direction: 'credit', amountVnd: current.qrAmountVnd },
            ],
            actor,
            note: `SePay VietQR payment for ${current.orderCode}`,
          },
          session,
        );
      }
    }

    // 3. Finalize coupon redemption
    if (current.couponId) {
      await this.db.collection('coupon_redemptions').updateOne(
        { orderId: current._id, status: 'held' },
        { $set: { status: 'redeemed', updatedAt: now } },
        { session },
      );
    }

    // 4. Grant entitlement (subscription or quota add-on)
    if (current.kind === 'quota_addon' && current.addonSku) {
      const catalog = await this.quotas.getPublishedCatalog(session);
      const sku = catalog.addons.find((a) => a.sku === current.addonSku);
      if (!sku) throw new ApiError('not_found', 'Add-on SKU missing during settlement.', 500);
      await this.quotas.grantAddonFromOrder({
        billingAccountId: current.billingAccountId,
        orderId: current._id,
        orderLineKey: sku.sku,
        sku: sku.sku,
        bucket: sku.bucket,
        units: sku.units * (current.addonQuantity ?? 1),
        durationKind: sku.durationKind,
        now,
        session,
      });
    } else if (current.kind === 'subscription_new' || current.kind === 'subscription_upgrade' || current.kind === 'subscription_renewal') {
      await this.applySubscriptionSettlement(current, now, session);
    }

    // 5. Mark order paid with receipt number
    const receiptNumber = `RCPT-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${current.orderCode.slice(-6)}`;
    const updatedOrder = await this.db.collection('billing_orders').findOneAndUpdate(
      { _id: current._id, status: 'awaiting_payment', version: current.version },
      {
        $set: { status: 'paid', paidAt: now, receiptNumber, updatedAt: now },
        $inc: { version: 1 },
      },
      { returnDocument: 'after', session },
    );
    if (!updatedOrder) throw new ApiError('version_conflict', 'Order settled concurrently.', 409);

    // 6. Emit Notification Hub event + receipt email outbox
    const recipients = await this.billingRecipients(account, session);
    await this.notifications.enqueue(
      {
        eventId: `order:paid:${updatedOrder._id}`,
        type: 'order.paid',
        category: 'billing',
        scope: account.ownerType === 'org' ? 'org' : 'personal',
        ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
        billingAccountId: account._id,
        recipientUserIds: recipients,
        title: { vi: `Đơn ${updatedOrder.orderCode} đã thanh toán thành công`, en: `Order ${updatedOrder.orderCode} paid` },
        body: {
          vi: `Đã ghi nhận thanh toán ${updatedOrder.totalVnd.toLocaleString('vi-VN')} ₫ (biên nhận ${receiptNumber}).`,
          en: `Payment of ${updatedOrder.totalVnd.toLocaleString('en-US')} VND confirmed (receipt ${receiptNumber}).`,
        },
        actionPath: billingPortalPath(account, 'billing', { order: updatedOrder._id }),
        metadata: { billingAccountId: account._id, orderId: updatedOrder._id, amountVnd: updatedOrder.totalVnd },
      },
      session,
    );

    const buyer = await this.db.collection('users').findOne({ _id: updatedOrder.createdBy }, { projection: { email: 1 }, session });
    if (buyer?.email) {
      const supportLine = updatedOrder.settingsSnapshot.supportEmail
        ? `\nSupport: ${updatedOrder.settingsSnapshot.supportEmail}${updatedOrder.settingsSnapshot.supportPhoneE164 ? ` | ${updatedOrder.settingsSnapshot.supportPhoneE164}` : ''}`
        : '';
      await this.outbox.enqueue(
        'billing_receipt',
        {
          to: buyer.email,
          subject: `K-SSO Receipt ${receiptNumber} (${updatedOrder.orderCode})`,
          text: `Payment confirmed for ${account.displayName}.\nOrder: ${updatedOrder.orderCode}\nReceipt: ${receiptNumber}\nTotal: ${updatedOrder.totalVnd} VND\nPolicy version: ${updatedOrder.policyVersion}${supportLine}`,
        },
        session,
      );
    }

    await this.audit.record(
      {
        actor,
        ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
        target: updatedOrder._id,
        action: 'billing.order_paid',
        metadata: { billingAccountId: account._id, orderId: updatedOrder._id, amountVnd: updatedOrder.totalVnd },
      },
      session,
    );
    return updatedOrder;
  }

  private async applySubscriptionSettlement(order: BillingOrder, now: Date, session: ClientSession): Promise<void> {
    const sub = await this.currentSubscription(order.billingAccountId, now, session);
    if (!order.planCode || !order.billingCycle || order.billingCycle === 'none') {
      throw new ApiError('invalid_plan', 'Subscription order is missing a paid plan or cycle.', 409);
    }

    // Re-validate transition atomically right before granting entitlement using shared settlement validator (docs/21)
    assertSubscriptionOrderSettleable(order, sub, now);

    if (order.kind === 'subscription_upgrade') {
      // Mid-cycle upgrade: keep existing period anchor/end, update plan tier immediately
      await this.db.collection('subscriptions').updateOne(
        { _id: sub._id },
        {
          $set: {
            planCode: order.planCode,
            planVersion: order.planVersion,
            status: 'active',
            updatedAt: now,
          },
          $unset: {
            ...(!sub.pendingRenewal ? { scheduledChange: '' } : {}),
            gracePeriodEnd: '', nextRenewalAttemptAt: '',
          },
          $inc: { version: 1 },
        },
        { session },
      );
      return;
    }

    // Early renewal before currentPeriodEnd: preserve current paid period & entitlements intact until currentPeriodEnd,
    // and store the paid upcoming cycle in `pendingRenewal` so it activates cleanly on the exact effective date!
    if (order.kind === 'subscription_renewal' && sub.currentPeriodEnd && now < sub.currentPeriodEnd) {
      const anchorDayUtc = sub.anchorDayUtc ?? sub.currentPeriodEnd.getUTCDate();
      const periodStart = sub.currentPeriodEnd;
      const periodEnd = advanceUtcPeriod(periodStart, order.billingCycle, anchorDayUtc);
      const clearScheduledChange =
        !sub.scheduledChange
        || sub.scheduledChange.effectiveAt <= periodStart
        || sub.scheduledChange.effectiveAt <= now;

      await this.db.collection('subscriptions').updateOne(
        { _id: sub._id },
        {
          $set: {
            pendingRenewal: {
              planCode: order.planCode,
              billingCycle: order.billingCycle,
              planVersion: order.planVersion,
              periodStart,
              periodEnd,
              anchorDayUtc,
              orderId: order._id,
              ...(order.targetPeriodKey ? { targetPeriodKey: order.targetPeriodKey } : {}),
              paidAt: now,
            },
            updatedAt: now,
          },
          ...(clearScheduledChange ? { $unset: { scheduledChange: '' } } : {}),
          $inc: { version: 1 },
        },
        { session },
      );
      return;
    }

    // subscription_new or on-time/in-grace subscription_renewal (now >= currentPeriodEnd)
    const keepAnchor = order.kind === 'subscription_renewal' && sub.currentPeriodEnd && sub.anchorDayUtc;
    const periodStart = keepAnchor && sub.currentPeriodEnd ? sub.currentPeriodEnd : now;
    const anchorDayUtc = keepAnchor && sub.anchorDayUtc ? sub.anchorDayUtc : periodStart.getUTCDate();
    const periodEnd = advanceUtcPeriod(periodStart, order.billingCycle, anchorDayUtc);

    const clearScheduledChange =
      order.kind !== 'subscription_renewal'
      || !sub.scheduledChange
      || sub.scheduledChange.effectiveAt <= periodStart
      || sub.scheduledChange.effectiveAt <= now;

    await this.db.collection('subscriptions').updateOne(
      { _id: sub._id },
      {
        $set: {
          planCode: order.planCode,
          planVersion: order.planVersion,
          billingCycle: order.billingCycle,
          status: 'active',
          anchorDayUtc,
          currentPeriodStart: periodStart,
          currentPeriodEnd: periodEnd,
          updatedAt: now,
        },
        $unset: {
          pendingRenewal: '',
          ...(clearScheduledChange ? { scheduledChange: '' } : {}),
          gracePeriodEnd: '',
          nextRenewalAttemptAt: '',
        },
        $inc: { version: 1 },
      },
      { session },
    );
  }

  async cancelOrder(principal: Principal, billingAccountId: string, orderId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      await this.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`billing:${billingAccountId}`, session);
      const order = await this.db.collection('billing_orders').findOne({ _id: orderId, billingAccountId }, { session });
      if (!order) throw new ApiError('not_found', 'Order not found.', 404);
      if (order.status !== 'awaiting_payment') throw new ApiError('order_not_cancellable', 'Only awaiting_payment orders can be cancelled.', 409);

      if (order.pendingWebhookReceipts?.length) {
        throw new ApiError('payment_received', 'A bank payment is being reconciled for this order.', 409);
      }
      if (order.walletHoldId) await this.ledger.releaseHold(order.walletHoldId, session);
      if (order.couponId) {
        await this.db.collection('coupon_redemptions').updateOne(
          { orderId: order._id, status: 'held' },
          { $set: { status: 'released', updatedAt: now } },
          { session },
        );
      }
      if (order.paymentIntentId) {
        await this.db.collection('payment_intents').updateOne(
          { _id: order.paymentIntentId, status: 'pending' },
          { $set: { status: 'cancelled', updatedAt: now } },
          { session },
        );
      }
      const updated = await this.db.collection('billing_orders').findOneAndUpdate(
        { _id: order._id, status: 'awaiting_payment' },
        { $set: { status: 'cancelled', updatedAt: now }, $inc: { version: 1 } },
        { returnDocument: 'after', session },
      );
      await this.audit.record(
        { actor: user._id, target: order._id, action: 'billing.order_cancelled', metadata: { billingAccountId, orderId: order._id } },
        session,
      );
      return this.serializeOrder(updated ?? order, null);
    });
  }

  async updateRenewalPreference(principal: Principal, billingAccountId: string, input: z.infer<typeof renewalPreferenceInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      await this.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`billing:${billingAccountId}`, session);
      const sub = await this.currentSubscription(billingAccountId, now, session);
      if (sub.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Subscription changed concurrently.', 409);

      let approvedRenewalPriceVnd: number | undefined = sub.approvedRenewalPriceVnd;
      if (input.autoRenewFromWallet) {
        if (sub.planCode === 'free') {
          throw new ApiError('invalid_input', 'Free subscriptions do not renew.', 400);
        }
        if (sub.scheduledChange?.targetPlanCode === 'free') {
          throw new ApiError('invalid_state', 'Clear the scheduled cancellation before enabling wallet auto-renewal.', 409);
        }
        const effectivePlanCode = sub.scheduledChange?.targetPlanCode ?? sub.pendingRenewal?.planCode ?? sub.planCode;
        const effectiveCycle = sub.scheduledChange?.targetBillingCycle ?? sub.pendingRenewal?.billingCycle ?? sub.billingCycle;
        const catalog = await this.quotas.getPublishedCatalog(session);
        const plan = catalog.plans.find((p) => p.code === effectivePlanCode);
        const currentPrice = plan ? planPriceForCycle(plan, effectiveCycle) : null;
        if (currentPrice === null || currentPrice <= 0) {
          throw new ApiError('invalid_plan', 'This plan/cycle cannot auto-renew from wallet.', 400);
        }
        if (input.approvedRenewalPriceVnd !== undefined && input.approvedRenewalPriceVnd < currentPrice) {
          throw new ApiError(
            'price_changed',
            `Current renewal price is ${currentPrice} VND. Review and confirm the current price before enabling auto-renewal.`,
            409,
          );
        }
        // Always lock an explicit approved ceiling price when enabling auto-renew (docs/21)
        approvedRenewalPriceVnd = input.approvedRenewalPriceVnd ?? currentPrice;
      }

      const updated = await this.db.collection('subscriptions').findOneAndUpdate(
        { _id: sub._id, version: sub.version },
        {
          $set: {
            autoRenewFromWallet: input.autoRenewFromWallet,
            ...(input.autoRenewFromWallet && approvedRenewalPriceVnd !== undefined ? { approvedRenewalPriceVnd } : {}),
            updatedAt: now,
          },
          $unset: {
            ...(!input.autoRenewFromWallet ? { approvedRenewalPriceVnd: '' } : {}),
            nextRenewalAttemptAt: '',
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Subscription changed concurrently.', 409);
      await this.audit.record(
        { actor: user._id, target: sub._id, action: 'subscription.renewal_preference_updated', metadata: { billingAccountId, ...(approvedRenewalPriceVnd !== undefined ? { amountVnd: approvedRenewalPriceVnd } : {}) } },
        session,
      );
      return this.serializeSubscription(updated);
    });
  }

  async schedulePlanChange(principal: Principal, billingAccountId: string, input: z.infer<typeof scheduleChangeInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      await this.authorizeBillingAccount(billingAccountId, user._id, 'write', session);
      const now = await this.db.lockState(`billing:${billingAccountId}`, session);
      const sub = await this.currentSubscription(billingAccountId, now, session);
      if (sub.version !== input.expectedVersion) throw new ApiError('version_conflict', 'Subscription changed concurrently.', 409);

      if (input.action === 'clear_schedule') {
        const updated = await this.db.collection('subscriptions').findOneAndUpdate(
          { _id: sub._id, version: sub.version },
          { $unset: { scheduledChange: '' }, $set: { updatedAt: now }, $inc: { version: 1 } },
          { returnDocument: 'after', session },
        );
        return this.serializeSubscription(updated!);
      }

      if (!sub.currentPeriodEnd) throw new ApiError('invalid_input', 'Free subscriptions have no paid period end to schedule changes.', 400);
      const targetPlanCode: PlanCode = input.action === 'cancel' ? 'free' : (input.targetPlanCode ?? sub.pendingRenewal?.planCode ?? sub.planCode);
      const targetBillingCycle: BillingCycle = targetPlanCode === 'free' ? 'none' : (input.targetBillingCycle ?? sub.pendingRenewal?.billingCycle ?? sub.billingCycle);

      const updated = await this.db.collection('subscriptions').findOneAndUpdate(
        { _id: sub._id, version: sub.version },
        {
          $set: {
            autoRenewFromWallet: input.action === 'cancel' ? false : sub.autoRenewFromWallet,
            scheduledChange: {
              targetPlanCode,
              targetBillingCycle,
              effectiveAt: sub.pendingRenewal?.periodEnd ?? sub.currentPeriodEnd,
              reason: input.action,
              requestedBy: user._id,
              requestedAt: now,
            },
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Subscription changed concurrently.', 409);
      await this.audit.record(
        { actor: user._id, target: sub._id, action: `subscription.${input.action}_scheduled`, metadata: { billingAccountId, planCode: targetPlanCode } },
        session,
      );
      return this.serializeSubscription(updated);
    });
  }

  /** Worker routine: process expired awaiting_payment orders & due wallet auto-renewals / grace expirations. */
  async runLifecycleMaintenance(): Promise<{ expiredOrders: number; renewed: number; markedPastDue: number; downgradedToFree: number }> {
    const now = await this.db.primaryTime();
    let expiredOrders = 0;
    let renewed = 0;
    let markedPastDue = 0;
    let downgradedToFree = 0;

    // 1. Expire unpaid orders & release wallet holds + coupon holds
    const dueOrders = await this.db.collection('billing_orders')
      .find({ status: 'awaiting_payment', expiresAt: { $lte: now }, 'pendingWebhookReceipts.0': { $exists: false } })
      .limit(100)
      .toArray();
    for (const order of dueOrders) {
      await this.db.transaction(async (session) => {
        await this.db.lockState(`billing:${order.billingAccountId}`, session);
        const fresh = await this.db.collection('billing_orders').findOne({ _id: order._id, status: 'awaiting_payment' }, { session });
        if (!fresh || fresh.pendingWebhookReceipts?.length) return true;
        // Pre-upgrade inbox rows have no order link. Keep their contemporary QR holds until the worker drains them.
        if (fresh.paymentIntentId && await this.db.collection('payment_provider_events').findOne({
          businessDigest: { $exists: false }, status: { $in: ['received', 'failed'] },
          receivedAt: { $gte: fresh.createdAt, $lt: fresh.expiresAt },
          $or: [{ attempts: { $exists: false } }, { attempts: { $lt: 12 } }],
        }, { projection: { _id: 1 }, session })) return true;
        if (fresh.walletHoldId) await this.ledger.releaseHold(fresh.walletHoldId, session);
        if (fresh.couponId) {
          await this.db.collection('coupon_redemptions').updateOne(
            { orderId: fresh._id, status: 'held' },
            { $set: { status: 'released', updatedAt: now } },
            { session },
          );
        }
        if (fresh.paymentIntentId) {
          await this.db.collection('payment_intents').updateOne(
            { _id: fresh.paymentIntentId, status: 'pending' },
            { $set: { status: 'expired', updatedAt: now } },
            { session },
          );
        }
        await this.db.collection('billing_orders').updateOne(
          { _id: fresh._id, status: 'awaiting_payment' },
          { $set: { status: 'expired', updatedAt: now }, $inc: { version: 1 } },
          { session },
        );
        expiredOrders += 1;
        return true;
      });
    }

    // 2. Process subscriptions reaching currentPeriodEnd with retry scheduling so past_due accounts never starve others
    const processedSubIds = new Set<string>();
    while (processedSubIds.size < LIFECYCLE_MAX_SUBS_PER_RUN) {
      const dueSubs = await this.db.collection('subscriptions')
        .find({
          planCode: { $ne: 'free' },
          status: { $ne: 'cancelled' },
          currentPeriodEnd: { $lte: now },
          $or: [
            { nextRenewalAttemptAt: { $exists: false } },
            { nextRenewalAttemptAt: { $lte: now } },
            { status: 'past_due', gracePeriodEnd: { $lte: now } },
            { currentPeriodEnd: { $lte: new Date(now.getTime() - RENEWAL_GRACE_MS) } },
            { 'pendingRenewal.periodStart': { $lte: now } },
          ],
          ...(processedSubIds.size > 0 ? { _id: { $nin: [...processedSubIds] } } : {}),
        })
        .sort({ nextRenewalAttemptAt: 1, currentPeriodEnd: 1, _id: 1 })
        .limit(LIFECYCLE_BATCH_SIZE)
        .toArray();
      if (dueSubs.length === 0) break;

      for (const sub of dueSubs) {
        processedSubIds.add(sub._id);
        await this.db.transaction(async (session) => {
          await this.db.lockState(`billing:${sub.billingAccountId}`, session);
          const stored = await this.db.collection('subscriptions').findOne({ _id: sub._id }, { session });
          if (!stored?.currentPeriodEnd || stored.currentPeriodEnd > now || stored.status === 'cancelled') return true;
          const account = await this.db.collection('billing_accounts').findOne({ _id: stored.billingAccountId }, { session });
          if (!account) return true;

          const current = subscriptionAt(stored, now);
          const prepaidStarted = stored.pendingRenewal && stored.pendingRenewal.periodStart <= now;
          if (prepaidStarted || !current.currentPeriodEnd) {
            await this.persistSubscriptionPeriod(stored, current, now, session);
          }
          if (!current.currentPeriodEnd) {
            downgradedToFree += 1;
            return true;
          }
          if (prepaidStarted) renewed += 1;
          if (current.currentPeriodEnd > now) return true;

          const change = current.scheduledChange;
          const dueChange = change && change.effectiveAt <= now ? change : undefined;
          const effectivePlanCode = dueChange?.targetPlanCode ?? current.planCode;
          const effectiveBillingCycle = dueChange?.targetBillingCycle ?? current.billingCycle;

          // Attempt auto-renewal from wallet ONLY when opted in AND catalog price <= explicitly approved ceiling (docs/21)
          const catalog = await this.quotas.getPublishedCatalog(session);
          const plan = catalog.plans.find((p) => p.code === effectivePlanCode);
          const renewalPrice = plan ? planPriceForCycle(plan, effectiveBillingCycle) : null;
          const priceApproved =
            renewalPrice !== null
            && typeof current.approvedRenewalPriceVnd === 'number'
            && renewalPrice <= current.approvedRenewalPriceVnd;

          if (current.autoRenewFromWallet && renewalPrice !== null && renewalPrice > 0 && !priceApproved) {
            const recipients = await this.billingRecipients(account, session);
            await this.notifications.enqueue(
              {
                eventId: `sub:price_confirm:${current._id}:${current.currentPeriodEnd.toISOString()}:${renewalPrice}`,
                type: 'subscription.renewal_price_changed',
                category: 'billing',
                scope: account.ownerType === 'org' ? 'org' : 'personal',
                ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
                billingAccountId: account._id,
                recipientUserIds: recipients,
                title: { vi: 'Cần xác nhận lại giá gia hạn trước khi tự trừ ví', en: 'Re-approve renewal price before wallet auto-renewal' },
                body: {
                  vi: `Giá gia hạn mới cho gói ${effectivePlanCode} (${effectiveBillingCycle}) là ${renewalPrice.toLocaleString('vi-VN')} ₫, cao hơn mức đã xác nhận. Hệ thống tạm dừng tự trừ ví.`,
                  en: `The renewal price for ${effectivePlanCode} (${effectiveBillingCycle}) is now ${renewalPrice.toLocaleString('en-US')} VND, above your approved limit. Auto-debit was paused.`,
                },
                actionPath: billingPortalPath(account, 'billing'),
                metadata: { billingAccountId: account._id, planCode: effectivePlanCode, amountVnd: renewalPrice },
              },
              session,
            );
          }

          if (current.autoRenewFromWallet && renewalPrice !== null && renewalPrice > 0 && priceApproved) {
            const wallet = await this.ledger.getWallet(current.billingAccountId, session);
            const targetPeriodKey = `${effectivePlanCode}:${effectiveBillingCycle}:${current.currentPeriodEnd.toISOString().slice(0, 10)}`;
            const alreadyOrdered = await this.db.collection('billing_orders').findOne(
              { billingAccountId: current.billingAccountId, kind: 'subscription_renewal', targetPeriodKey, status: { $in: ['awaiting_payment', 'paid'] } },
              { session },
            );
            if (!alreadyOrdered && !wallet.frozen && wallet.availableVnd >= renewalPrice) {
              const orderId = randomUUID();
              const hold = await this.ledger.createHold({
                billingAccountId: current.billingAccountId,
                purpose: 'order',
                referenceId: orderId,
                amountVnd: renewalPrice,
                session,
              });
              const settingsSnapshot = await this.generalSettings.snapshotForTransaction(session);
              const renewalOrder: BillingOrder = {
                _id: orderId,
                orderCode: `RNW-${now.toISOString().slice(0, 10).replace(/-/g, '')}-${randomBytes(3).toString('hex').toUpperCase()}`,
                billingAccountId: current.billingAccountId,
                idempotencyKey: `auto-renew:${targetPeriodKey}`,
                kind: 'subscription_renewal',
                status: 'awaiting_payment',
                planVersion: catalog.planVersion,
                planCode: effectivePlanCode,
                billingCycle: effectiveBillingCycle,
                targetPeriodKey,
                subtotalVnd: renewalPrice,
                discountVnd: 0,
                taxVnd: 0,
                totalVnd: renewalPrice,
                walletAppliedVnd: renewalPrice,
                qrAmountVnd: 0,
                walletHoldId: hold._id,
                policyVersion: DEFAULT_POLICY_VERSION,
                settingsSnapshot,
                createdBy: 'system:auto_renew',
                expiresAt: new Date(now.getTime() + QUOTE_TTL_MS),
                version: 1,
                createdAt: now,
                updatedAt: now,
              };
              await this.db.collection('billing_orders').insertOne(renewalOrder, { session });
              await this.settleOrderInTx({ order: renewalOrder, actor: 'system:auto_renew', session });
              renewed += 1;
              return true;
            }
          }

          const graceEnd = current.gracePeriodEnd ?? new Date(current.currentPeriodEnd.getTime() + RENEWAL_GRACE_MS);
          const nextAttemptAt = new Date(Math.min(now.getTime() + PAST_DUE_RETRY_BACKOFF_MS, graceEnd.getTime()));
          if (current.status !== 'past_due' || !current.nextRenewalAttemptAt) {
            await this.db.collection('subscriptions').updateOne(
              { _id: current._id },
              { $set: { status: 'past_due', gracePeriodEnd: graceEnd, nextRenewalAttemptAt: nextAttemptAt, updatedAt: now }, $inc: { version: 1 } },
              { session },
            );
            const recipients = await this.billingRecipients(account, session);
            await this.notifications.enqueue(
              {
                eventId: `sub:past_due:${current._id}:${current.currentPeriodEnd.toISOString()}`,
                type: 'subscription.past_due',
                category: 'billing',
                scope: account.ownerType === 'org' ? 'org' : 'personal',
                ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
                billingAccountId: account._id,
                recipientUserIds: recipients,
                title: { vi: 'Thuê bao đến hạn thanh toán (ân hạn 3 ngày)', en: 'Subscription past due (3-day grace period)' },
                body: {
                  vi: `Thuê bao gói ${effectivePlanCode} của ${account.displayName} chưa thể gia hạn. Vui lòng nạp ví hoặc thanh toán trước ${graceEnd.toISOString()}.`,
                  en: `Your ${effectivePlanCode} subscription for ${account.displayName} could not renew. Top up your wallet or pay before ${graceEnd.toISOString()}.`,
                },
                actionPath: billingPortalPath(account, 'billing'),
                metadata: { billingAccountId: account._id, planCode: effectivePlanCode },
              },
              session,
            );
            markedPastDue += 1;
          } else {
            await this.db.collection('subscriptions').updateOne(
              { _id: current._id },
              { $set: { nextRenewalAttemptAt: nextAttemptAt, updatedAt: now } },
              { session },
            );
          }
          return true;
        });
      }

      if (dueSubs.length < LIFECYCLE_BATCH_SIZE) break;
    }

    return { expiredOrders, renewed, markedPastDue, downgradedToFree };
  }

  /* ============ READ VIEWS ============ */
  async getSubscriptionView(userId: string, billingAccountId: string) {
    const account = await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const sub = await this.currentSubscription(billingAccountId, await this.db.primaryTime());
    return {
      billingAccountId: account._id,
      ownerType: account.ownerType,
      ownerId: account.ownerId,
      displayName: account.displayName,
      subscription: this.serializeSubscription(sub),
    };
  }

  async getWalletView(userId: string, billingAccountId: string) {
    const account = await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const wallet = await this.ledger.getWallet(billingAccountId);
    return {
      billingAccountId: account._id,
      displayName: account.displayName,
      walletId: wallet._id,
      currency: wallet.currency,
      availableVnd: wallet.availableVnd,
      heldVnd: wallet.heldVnd,
      withdrawableVnd: wallet.withdrawableVnd,
      pendingRefundVnd: wallet.pendingRefundVnd,
      frozen: wallet.frozen,
      version: wallet.version,
      updatedAt: wallet.updatedAt.toISOString(),
    };
  }

  async listOrders(userId: string, billingAccountId: string, query: z.infer<typeof paginationSchema>) {
    await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const filter: Record<string, unknown> = { billingAccountId };
    if (query.cursor) {
      const parsed = parseTimeIdCursor(query.cursor);
      filter.$or = [
        { createdAt: { $lt: parsed.createdAt } },
        { createdAt: parsed.createdAt, _id: { $lt: parsed.id } },
      ];
    }
    const rows = await this.db.collection('billing_orders')
      .find(filter)
      .sort({ createdAt: -1, _id: -1 })
      .limit(query.limit + 1)
      .toArray();
    const page = rows.slice(0, query.limit);
    const intentIds = page.map((o) => o.paymentIntentId).filter((x): x is string => Boolean(x));
    const intents = intentIds.length
      ? await this.db.collection('payment_intents').find({ _id: { $in: intentIds } }).toArray()
      : [];
    const byId = new Map(intents.map((i) => [i._id, i]));
    const last = page[page.length - 1];
    return {
      items: page.map((o) => this.serializeOrder(o, o.paymentIntentId ? byId.get(o.paymentIntentId) ?? null : null)),
      nextCursor: rows.length > query.limit && last ? encodeTimeIdCursor(last.createdAt, last._id) : null,
    };
  }

  async getPaymentReview(userId: string, billingAccountId: string, caseId: string) {
    await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const record = await this.db.collection('payment_review_cases').findOne({ _id: caseId, billingAccountId });
    if (!record) throw new ApiError('not_found', 'Payment review not found.', 404);
    return {
      id: record._id, caseCode: record.caseCode, status: record.status, reason: record.reason,
      amountVnd: record.amountVnd, orderId: record.orderId ?? null,
      refundId: record.refundCaseId ?? null, createdAt: record.createdAt.toISOString(),
    };
  }

  async getOrderDetail(userId: string, billingAccountId: string, orderId: string) {
    await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const order = await this.db.collection('billing_orders').findOne({ _id: orderId, billingAccountId });
    if (!order) throw new ApiError('not_found', 'Order not found.', 404);
    const intent = order.paymentIntentId
      ? await this.db.collection('payment_intents').findOne({ _id: order.paymentIntentId })
      : null;
    const currentSupport = await this.generalSettings.getPublished();
    return {
      ...this.serializeOrder(order, intent),
      currentSupportContact: currentSupport.support,
    };
  }

  async getOrderQrImage(userId: string, billingAccountId: string, orderId: string) {
    await this.authorizeBillingAccount(billingAccountId, userId, 'read');
    const now = await this.db.primaryTime();
    const order = await this.db.collection('billing_orders').findOne(
      { _id: orderId, billingAccountId, status: 'awaiting_payment', expiresAt: { $gt: now } },
      { projection: { paymentIntentId: 1 } },
    );
    const intent = order?.paymentIntentId && await this.db.collection('payment_intents').findOne({
      _id: order.paymentIntentId, orderId, billingAccountId, status: 'pending', expiresAt: { $gt: now },
    });
    if (!intent) throw new ApiError('not_found', 'There is no active payment QR for this order.', 404);
    if (!this.isSePayQrReady()) throw new ApiError('qr_payment_unavailable', 'Bank transfers are unavailable.', 503);
    const bankCode = intent.bankCode.trim().toUpperCase();
    const bankBin = /^\d{6}$/.test(bankCode) ? bankCode : vietQr.Banks.find(bank =>
      [bank.code, bank.key, bank.shortName].some(name => name.toUpperCase() === bankCode),
    )?.bin;
    if (bankBin) {
      const payload = vietQr.QRPay.initVietQR({
        bankBin,
        bankNumber: intent.accountNumber,
        amount: String(intent.amountVnd),
        purpose: intent.paymentCode,
      }).build();
      return QRCode.toBuffer(payload, { type: 'png', width: 448, margin: 4, errorCorrectionLevel: 'M' });
    }
    // Older intents may use bank aliases supported only by the image provider.
    const url = buildVietQrUrl(intent.bankCode, intent.accountNumber, intent.amountVnd, intent.paymentCode, intent.accountName);
    const maxBytes = 1024 * 1024;
    const signal = AbortSignal.timeout(5000);
    try {
      const response = await fetch(url, { headers: { Accept: 'image/png' }, redirect: 'error', signal });
      if (response.status !== 200 || !response.body || response.headers.get('content-type')?.split(';')[0].trim() !== 'image/png'
        || Number(response.headers.get('content-length')) > maxBytes) {
        await response.body?.cancel();
        throw new Error('Invalid QR image response');
      }
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > maxBytes) {
          await reader.cancel();
          throw new Error('QR image too large');
        }
        chunks.push(value);
      }
      const image = Buffer.concat(chunks, size);
      if (!image.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new Error('Invalid PNG');
      return image;
    } catch {
      throw new ApiError('qr_image_unavailable', 'The payment QR image is temporarily unavailable.', 503);
    }
  }

  /* ============ ADMIN COUPONS & BANNERS ============ */
  async createCoupon(principal: Principal, input: z.infer<typeof createCouponInputSchema>) {
    try {
      return await this.db.transaction(async (session) => {
        const { user } = await this.auth.lock(principal, session, { permission: 'billing:catalog', fresh: true, mfa: true });
        const now = await this.db.primaryTime(session);
        const coupon: CouponRecord = {
          _id: randomUUID(),
          name: input.name,
          discountType: input.discountType,
          discountValue: input.discountValue,
          ...(input.maxDiscountVnd ? { maxDiscountVnd: input.maxDiscountVnd } : {}),
          minOrderVnd: input.minOrderVnd,
          allowedPlans: input.allowedPlans,
          allowedCycles: input.allowedCycles,
          maxTotalRedemptions: input.maxTotalRedemptions,
          maxPerAccountRedemptions: input.maxPerAccountRedemptions,
          activeRedemptions: 0,
          startsAt: new Date(input.startsAt),
          endsAt: new Date(input.endsAt),
          status: 'active',
          createdBy: user._id,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('coupons').insertOne(coupon, { session });
        const normalizedCodes = [...new Set(input.codes.map((c) => c.trim().toUpperCase()))];
        for (const codeNormalized of normalizedCodes) {
          await this.db.collection('coupon_codes').insertOne(
            { _id: randomUUID(), couponId: coupon._id, codeNormalized, status: 'active', createdAt: now },
            { session },
          );
        }
        await this.audit.record(
          { actor: user._id, target: coupon._id, action: 'billing.coupon_created', metadata: { couponCode: normalizedCodes[0] ?? '' } },
          session,
        );
        return { id: coupon._id, name: coupon.name, codes: normalizedCodes, status: coupon.status };
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ApiError('coupon_code_conflict', 'One or more coupon codes already exist.', 409);
      throw error;
    }
  }

  async listCoupons() {
    const coupons = await this.db.collection('coupons').find({}).sort({ createdAt: -1 }).limit(100).toArray();
    const codes = await this.db.collection('coupon_codes').find({ couponId: { $in: coupons.map((c) => c._id) } }).toArray();
    return {
      items: coupons.map((c) => ({
        ...c,
        id: c._id,
        codes: codes.filter((cd) => cd.couponId === c._id).map((cd) => cd.codeNormalized),
        startsAt: c.startsAt.toISOString(),
        endsAt: c.endsAt.toISOString(),
      })),
    };
  }

  async saveBanner(principal: Principal, input: z.infer<typeof saveBannerInputSchema>, bannerId?: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'billing:banners', fresh: true, mfa: true });
      const now = await this.db.primaryTime(session);
      if (bannerId) {
        const existing = await this.db.collection('banner_campaigns').findOne({ _id: bannerId }, { session });
        if (!existing) throw new ApiError('not_found', 'Banner campaign not found.', 404);
        const updated = await this.db.collection('banner_campaigns').findOneAndUpdate(
          { _id: bannerId },
          {
            $set: {
              ...input,
              startsAt: new Date(input.startsAt),
              endsAt: new Date(input.endsAt),
              updatedBy: user._id,
              updatedAt: now,
            },
            ...(!input.couponId || !input.imageUrl ? { $unset: {
              ...(!input.couponId ? { couponId: '' as const } : {}),
              ...(!input.imageUrl ? { imageUrl: '' as const } : {}),
            } } : {}),
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        );
        await this.audit.record(
          { actor: user._id, target: bannerId, action: 'billing.banner_updated', metadata: { campaignId: bannerId, status: input.status } },
          session,
        );
        return { id: updated!._id, version: updated!.version, status: updated!.status };
      }
      const doc: BannerCampaign = {
        _id: randomUUID(),
        ...input,
        startsAt: new Date(input.startsAt),
        endsAt: new Date(input.endsAt),
        version: 1,
        createdBy: user._id,
        updatedBy: user._id,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('banner_campaigns').insertOne(doc, { session });
      await this.audit.record(
        { actor: user._id, target: doc._id, action: 'billing.banner_created', metadata: { campaignId: doc._id, status: doc.status } },
        session,
      );
      return { id: doc._id, version: doc.version, status: doc.status };
    });
  }

  async listAdminBanners() {
    const rows = await this.db.collection('banner_campaigns').find({}).sort({ priority: -1, createdAt: -1 }).limit(100).toArray();
    return {
      items: rows.map((b) => ({
        ...b,
        id: b._id,
        startsAt: b.startsAt.toISOString(),
        endsAt: b.endsAt.toISOString(),
        createdAt: b.createdAt.toISOString(),
        updatedAt: b.updatedAt.toISOString(),
      })),
    };
  }

  private async billingRecipients(account: BillingAccount, session?: ClientSession): Promise<string[]> {
    if (account.ownerType === 'user') return [account.ownerId];
    const admins = await this.db.collection('org_memberships').find(
      { orgId: account.ownerId, status: 'active', role: { $in: ['owner', 'billing_admin'] } },
      { projection: { userId: 1 }, session },
    ).toArray();
    return admins.map((a) => a.userId);
  }

  private serializeSubscription(sub: SubscriptionRecord) {
    return {
      id: sub._id,
      billingAccountId: sub.billingAccountId,
      planCode: sub.planCode,
      planVersion: sub.planVersion,
      billingCycle: sub.billingCycle,
      status: sub.status,
      anchorDayUtc: sub.anchorDayUtc,
      currentPeriodStart: sub.currentPeriodStart.toISOString(),
      currentPeriodEnd: sub.currentPeriodEnd?.toISOString() ?? null,
      gracePeriodEnd: sub.gracePeriodEnd?.toISOString() ?? null,
      autoRenewFromWallet: sub.autoRenewFromWallet,
      approvedRenewalPriceVnd: sub.approvedRenewalPriceVnd ?? null,
      scheduledChange: sub.scheduledChange
        ? {
            ...sub.scheduledChange,
            effectiveAt: sub.scheduledChange.effectiveAt.toISOString(),
            requestedAt: sub.scheduledChange.requestedAt.toISOString(),
          }
        : null,
      pendingRenewal: sub.pendingRenewal
        ? {
            planCode: sub.pendingRenewal.planCode,
            billingCycle: sub.pendingRenewal.billingCycle,
            planVersion: sub.pendingRenewal.planVersion,
            periodStart: sub.pendingRenewal.periodStart.toISOString(),
            periodEnd: sub.pendingRenewal.periodEnd.toISOString(),
            orderId: sub.pendingRenewal.orderId,
            paidAt: sub.pendingRenewal.paidAt.toISOString(),
          }
        : null,
      version: sub.version,
    };
  }

  private serializeOrder(order: BillingOrder, intent: PaymentIntent | null) {
    return {
      id: order._id,
      orderCode: order.orderCode,
      billingAccountId: order.billingAccountId,
      kind: order.kind,
      status: order.status,
      planVersion: order.planVersion,
      planCode: order.planCode ?? null,
      billingCycle: order.billingCycle ?? null,
      addonSku: order.addonSku ?? null,
      addonQuantity: order.addonQuantity ?? null,
      subtotalVnd: order.subtotalVnd,
      discountVnd: order.discountVnd,
      taxVnd: order.taxVnd,
      totalVnd: order.totalVnd,
      walletAppliedVnd: order.walletAppliedVnd,
      qrAmountVnd: order.qrAmountVnd,
      couponCode: order.couponCode ?? null,
      policyVersion: order.policyVersion,
      receiptNumber: order.receiptNumber ?? null,
      settingsSnapshot: order.settingsSnapshot,
      paidAt: order.paidAt?.toISOString() ?? null,
      expiresAt: order.expiresAt.toISOString(),
      createdAt: order.createdAt.toISOString(),
      paymentIntent: intent
        ? {
            id: intent._id,
            environment: intent.environment ?? this.settings.get('KSSO_SEPAY_ENV'),
            paymentCode: intent.paymentCode,
            amountVnd: intent.amountVnd,
            bankCode: intent.bankCode,
            accountNumber: intent.accountNumber,
            accountName: intent.accountName,
            qrUrl: order.status === 'awaiting_payment' && intent.status === 'pending' ? intent.qrUrl : null,
            status: order.status === 'paid' ? 'matched' as const : intent.status,
            expiresAt: intent.expiresAt.toISOString(),
          }
        : null,
    };
  }
}
