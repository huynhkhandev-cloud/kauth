import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type {
  AddonGrant,
  BillingAccount,
  PlanCatalogVersion,
  PlanCode,
  PlanDefinition,
  QuotaBucket,
  SubscriptionRecord,
  WalletRecord,
} from '../database/entities.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { GeneralSettingsService } from '../settings/general-settings.service.js';
import {
  currentUtcMonthWindow,
  defaultCatalogSnapshot,
  minimumPlanForBucket,
  PLAN_RANK,
  subscriptionAt,
} from './catalog.js';

const RESERVATION_TTL_MS = 2 * 60 * 1000;

export interface QuotaBucketStatus {
  bucket: QuotaBucket;
  planBase: number;
  legacyFloor: number;
  contractOverride: number | null;
  activeAddonUnits: number;
  capacity: number;
  consumed: number;
  reserved: number;
  available: number;
  level: 'ok' | 'warn_80' | 'warn_95' | 'exhausted' | 'unavailable';
  resetAt: string | null;
}

export function billingPortalPath(
  account: Pick<BillingAccount, '_id' | 'ownerType'> & { ownerId?: string },
  section: 'billing' | 'wallet' = 'billing',
  params?: Record<string, string | undefined>,
): string {
  const isOrg = account.ownerType === 'org' && Boolean(account.ownerId);
  const query = new URLSearchParams();
  if (!isOrg) query.set('account', account._id);
  if (params) {
    for (const [key, value] of Object.entries(params)) {
      if (value) query.set(key, value);
    }
  }
  const base = isOrg
    ? `/orgs/${encodeURIComponent(account.ownerId!)}/${section}`
    : `/account/${section}`;
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
}

export interface QuotaOffer {
  kind: 'addon' | 'upgrade' | 'contact_sales' | 'request_admin';
  label: { vi: string; en: string };
  sku?: string;
  units?: number;
  priceVnd?: number;
  durationKind?: 'days_30' | 'current_utc_month';
  targetPlanCode?: PlanCode;
  actionPath?: string;
}

@Injectable()
export class QuotaService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly audit: AuditService,
    private readonly notifications: NotificationsService,
    private readonly generalSettings: GeneralSettingsService,
  ) {}

  async getPublishedCatalog(session?: ClientSession): Promise<PlanCatalogVersion> {
    const stored = await this.db.collection('plan_catalog_versions').findOne(
      { status: 'published' },
      { sort: { effectiveAt: -1, createdAt: -1 }, session },
    );
    return stored ?? defaultCatalogSnapshot();
  }

  /**
   * Ensure a billing account, Free subscription, and 0-balance wallet exist for a user or org.
   * Captures legacy compatibility floors on first creation so existing Free accounts are never disrupted.
   */
  async ensureBillingAccount(
    ownerType: 'user' | 'org',
    ownerId: string,
    displayName: string,
    session?: ClientSession,
  ): Promise<{ account: BillingAccount; subscription: SubscriptionRecord; wallet: WalletRecord }> {
    const accounts = this.db.collection('billing_accounts');
    const subs = this.db.collection('subscriptions');
    const wallets = this.db.collection('wallets');

    let account = await accounts.findOne({ ownerType, ownerId }, { session });
    const now = await this.db.primaryTime(session);
    const catalog = await this.getPublishedCatalog(session);

    if (!account) {
      const legacyFloors: Partial<Record<QuotaBucket, number>> = {};
      if (ownerType === 'user') {
        const [clientCount, wsCount] = await Promise.all([
          this.db.collection('client_policies').countDocuments({ ownerId }, { session }),
          this.db.collection('workspaces').countDocuments({ ownerId }, { session }),
        ]);
        if (clientCount > 5) legacyFloors['oidc.clients'] = clientCount;
        if (wsCount > 3) legacyFloors['personal.workspaces'] = wsCount;
      } else {
        const [clientCount, memberCount] = await Promise.all([
          this.db.collection('client_policies').countDocuments({ orgId: ownerId }, { session }),
          this.db.collection('org_memberships').countDocuments({ orgId: ownerId, status: 'active' }, { session }),
        ]);
        if (clientCount > 5) legacyFloors['oidc.clients'] = clientCount;
        if (memberCount > 0) legacyFloors['org.members'] = memberCount;
      }

      const candidate: BillingAccount = {
        _id: randomUUID(),
        ownerType,
        ownerId,
        displayName: displayName.trim() || ownerId,
        legacyFloors,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await accounts.insertOne(candidate, { session });
        account = candidate;
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        account = await accounts.findOne({ ownerType, ownerId }, { session });
        if (!account) throw new ApiError('unavailable', 'Could not initialize billing account.', 503);
      }
    }

    let subscription = await subs.findOne({ billingAccountId: account._id }, { session });
    if (!subscription) {
      const subCandidate: SubscriptionRecord = {
        _id: randomUUID(),
        billingAccountId: account._id,
        planCode: 'free',
        planVersion: catalog.planVersion,
        billingCycle: 'none',
        status: 'active',
        anchorDayUtc: null,
        currentPeriodStart: now,
        currentPeriodEnd: null,
        autoRenewFromWallet: false,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await subs.insertOne(subCandidate, { session });
        subscription = subCandidate;
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        subscription = await subs.findOne({ billingAccountId: account._id }, { session });
        if (!subscription) throw new ApiError('unavailable', 'Could not initialize subscription.', 503);
      }
    }

    let wallet = await wallets.findOne({ billingAccountId: account._id }, { session });
    if (!wallet) {
      const walletCandidate: WalletRecord = {
        _id: randomUUID(),
        billingAccountId: account._id,
        currency: 'VND',
        availableVnd: 0,
        heldVnd: 0,
        withdrawableVnd: 0,
        pendingRefundVnd: 0,
        frozen: false,
        version: 1,
        createdAt: now,
        updatedAt: now,
      };
      try {
        await wallets.insertOne(walletCandidate, { session });
        wallet = walletCandidate;
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        wallet = await wallets.findOne({ billingAccountId: account._id }, { session });
        if (!wallet) throw new ApiError('unavailable', 'Could not initialize wallet.', 503);
      }
    }

    return { account, subscription: subscriptionAt(subscription, now), wallet };
  }

  /** Compute live usage for a specific quota bucket. */
  async countConsumed(account: BillingAccount, bucket: QuotaBucket, now: Date, session?: ClientSession): Promise<number> {
    if (bucket === 'oidc.clients') {
      const filter = account.ownerType === 'user' ? { ownerId: account.ownerId } : { orgId: account.ownerId };
      return this.db.collection('client_policies').countDocuments(filter, { session });
    }
    if (bucket === 'personal.workspaces') {
      if (account.ownerType !== 'user') return 0;
      return this.db.collection('workspaces').countDocuments({ ownerId: account.ownerId }, { session });
    }
    if (bucket === 'identity.mau') {
      const { monthUtc } = currentUtcMonthWindow(now);
      return this.db.collection('mau_monthly_users').countDocuments({ billingAccountId: account._id, monthUtc }, { session });
    }
    if (bucket === 'org.members') {
      if (account.ownerType !== 'org') return 0;
      const [activeMembers, pendingInvites] = await Promise.all([
        this.db.collection('org_memberships').countDocuments({ orgId: account.ownerId, status: 'active' }, { session }),
        this.db.collection('org_invitations').countDocuments({ orgId: account.ownerId, status: 'pending', expiresAt: { $gt: now } }, { session }),
      ]);
      return activeMembers + pendingInvites;
    }
    if (bucket === 'enterprise.sso_connections') {
      if (account.ownerType !== 'org') return 0;
      return this.db.collection('org_identity_connections').countDocuments({ orgId: account.ownerId, status: 'active' }, { session });
    }
    if (bucket === 'directory.scim_sources') {
      if (account.ownerType !== 'org') return 0;
      return this.db.collection('scim_connectors').countDocuments({ orgId: account.ownerId, status: 'active' }, { session });
    }
    return 0;
  }

  async activeAddonUnits(billingAccountId: string, bucket: QuotaBucket, now: Date, session?: ClientSession): Promise<number> {
    const { monthUtc } = currentUtcMonthWindow(now);
    const grants = await this.db.collection('addon_grants').find(
      {
        billingAccountId,
        bucket,
        status: 'active',
        startsAt: { $lte: now },
        expiresAt: { $gt: now },
        ...(bucket === 'identity.mau' ? { $or: [{ monthUtc }, { monthUtc: { $exists: false } }] } : {}),
      },
      { session },
    ).toArray();
    return grants.reduce((sum, g) => sum + Math.max(0, g.totalUnits - g.refundedUnits), 0);
  }

  async activeReservedUnits(billingAccountId: string, bucket: QuotaBucket, now: Date, session?: ClientSession): Promise<number> {
    const rows = await this.db.collection('quota_reservations').find(
      { billingAccountId, bucket, status: 'reserved', expiresAt: { $gt: now } },
      { projection: { units: 1 }, session },
    ).toArray();
    return rows.reduce((sum, r) => sum + r.units, 0);
  }

  private resolvePlan(catalog: PlanCatalogVersion, planCode: PlanCode): PlanDefinition {
    return catalog.plans.find((p) => p.code === planCode) ?? defaultCatalogSnapshot().plans[0]!;
  }

  computeLevel(capacity: number, used: number): QuotaBucketStatus['level'] {
    if (capacity <= 0) return 'unavailable';
    if (used >= capacity) return 'exhausted';
    if (used >= Math.ceil(capacity * 0.95)) return 'warn_95';
    if (used >= Math.ceil(capacity * 0.8)) return 'warn_80';
    return 'ok';
  }

  async getBucketStatus(
    account: BillingAccount,
    subscription: SubscriptionRecord,
    bucket: QuotaBucket,
    now: Date,
    session?: ClientSession,
  ): Promise<QuotaBucketStatus> {
    const catalog = await this.getPublishedCatalog(session);
    const effectivePlanCode = subscriptionAt(subscription, now).planCode;
    const plan = this.resolvePlan(catalog, effectivePlanCode);
    const planBase = plan.quotas[bucket] ?? 0;
    const legacyFloor = account.legacyFloors[bucket] ?? 0;
    const contractValid = account.contractOverrides?.[bucket] !== undefined
      && (!account.contractExpiresAt || account.contractExpiresAt > now);
    const contractOverride = contractValid ? account.contractOverrides![bucket]! : null;
    const effectiveBase = contractOverride !== null ? contractOverride : planBase;
    const addonUnits = await this.activeAddonUnits(account._id, bucket, now, session);
    const capacity = Math.max(effectiveBase, legacyFloor) + addonUnits;
    const [consumed, reserved] = await Promise.all([
      this.countConsumed(account, bucket, now, session),
      this.activeReservedUnits(account._id, bucket, now, session),
    ]);
    const available = Math.max(0, capacity - consumed - reserved);
    const resetAt = bucket === 'identity.mau' ? currentUtcMonthWindow(now).resetAt.toISOString() : null;
    const level = this.computeLevel(capacity, consumed + reserved);

    return {
      bucket,
      planBase,
      legacyFloor,
      contractOverride,
      activeAddonUnits: addonUnits,
      capacity,
      consumed,
      reserved,
      available,
      level,
      resetAt,
    };
  }

  async getAllBucketStatuses(billingAccountId: string, session?: ClientSession) {
    const account = await this.db.collection('billing_accounts').findOne({ _id: billingAccountId }, { session });
    if (!account) throw new ApiError('not_found', 'Billing account not found.', 404);
    const subscription = await this.db.collection('subscriptions').findOne({ billingAccountId }, { session });
    if (!subscription) throw new ApiError('not_found', 'Subscription not found.', 404);
    const now = await this.db.primaryTime(session);
    const buckets: QuotaBucket[] = [
      'oidc.clients',
      'personal.workspaces',
      'identity.mau',
      'org.members',
      'enterprise.sso_connections',
      'directory.scim_sources',
    ];
    const items = await Promise.all(buckets.map((b) => this.getBucketStatus(account, subscription, b, now, session)));
    const activeAddons = await this.db.collection('addon_grants').find(
      { billingAccountId, status: 'active', expiresAt: { $gt: now } },
      { sort: { expiresAt: 1 }, session },
    ).toArray();
    const effectivePlanCode = subscriptionAt(subscription, now).planCode;
    return {
      billingAccountId: account._id,
      ownerType: account.ownerType,
      ownerId: account.ownerId,
      planCode: effectivePlanCode,
      enforcementMode: this.settings.get('KSSO_BILLING_ENFORCEMENT_MODE'),
      buckets: items,
      activeAddons: activeAddons.map((g) => ({
        id: g._id,
        sku: g.sku,
        bucket: g.bucket,
        totalUnits: g.totalUnits,
        consumedUnits: g.consumedUnits,
        refundedUnits: g.refundedUnits,
        remainingUnits: Math.max(0, g.totalUnits - g.refundedUnits),
        startsAt: g.startsAt.toISOString(),
        expiresAt: g.expiresAt.toISOString(),
        monthUtc: g.monthUtc ?? null,
      })),
    };
  }

  async buildOffers(
    account: BillingAccount,
    subscription: SubscriptionRecord,
    bucket: QuotaBucket,
    canPurchase: boolean,
    session?: ClientSession,
  ): Promise<QuotaOffer[]> {
    const catalog = await this.getPublishedCatalog(session);
    const now = await this.db.primaryTime(session);
    const effective = subscriptionAt(subscription, now);
    const effectivePlanCode = effective.planCode;
    const offers: QuotaOffer[] = [];
    if (!canPurchase) {
      offers.push({
        kind: 'request_admin',
        label: { vi: 'Yêu cầu quản trị viên thanh toán mua thêm', en: 'Request billing administrator to purchase quota' },
      });
      return offers;
    }

    const checkoutEnabled = this.settings.get('KSSO_BILLING_ENABLED')
      && (await this.generalSettings.getPublished(session)).commercialContactReady;
    const canChangePlan = effectivePlanCode === 'free'
      || (effective.status === 'active' && effective.currentPeriodEnd && effective.currentPeriodEnd > now);
    const matchingAddon = catalog.addons.find(
      (a) =>
        a.publishedForCheckout
        && a.bucket === bucket
        && a.allowedPlans.includes(effectivePlanCode)
        && (!a.requiresOrg || account.ownerType === 'org'),
    );
    if (matchingAddon) {
      offers.push({
        kind: 'addon',
        label: matchingAddon.name,
        sku: matchingAddon.sku,
        units: matchingAddon.units,
        priceVnd: matchingAddon.priceVnd,
        durationKind: matchingAddon.durationKind,
        ...(checkoutEnabled
          ? { actionPath: billingPortalPath(account, 'billing', { kind: 'quota_addon', sku: matchingAddon.sku }) }
          : {}),
      });
    }

    const higherPlan = [...catalog.plans]
      .filter((p) => (p.publishedForCheckout || p.contactSalesOnly) && PLAN_RANK[p.code] > PLAN_RANK[effectivePlanCode] && (p.quotas[bucket] ?? 0) > (this.resolvePlan(catalog, effectivePlanCode).quotas[bucket] ?? 0))
      .sort((a, b) => PLAN_RANK[a.code] - PLAN_RANK[b.code])[0];

    if (higherPlan) {
      if (higherPlan.contactSalesOnly) {
        offers.push({
          kind: 'contact_sales',
          label: { vi: 'Liên hệ để tăng hạn mức Enterprise', en: 'Contact sales for Enterprise limits' },
          targetPlanCode: higherPlan.code,
          actionPath: '/contact',
        });
      } else {
        offers.push({
          kind: 'upgrade',
          label: { vi: `Nâng lên gói ${higherPlan.name.vi}`, en: `Upgrade to ${higherPlan.name.en}` },
          targetPlanCode: higherPlan.code,
          priceVnd: higherPlan.monthlyVnd ?? undefined,
          ...(checkoutEnabled && canChangePlan ? {
            actionPath: billingPortalPath(account, 'billing', {
              kind: effectivePlanCode === 'free' ? 'subscription_new' : 'subscription_upgrade',
              plan: higherPlan.code,
            }),
          } : {}),
        });
      }
    }
    return offers;
  }

  private async billingRecipients(account: BillingAccount, session?: ClientSession): Promise<string[]> {
    if (account.ownerType === 'user') return [account.ownerId];
    const admins = await this.db.collection('org_memberships').find(
      { orgId: account.ownerId, status: 'active', role: { $in: ['owner', 'billing_admin'] } },
      { projection: { userId: 1 }, session },
    ).toArray();
    return admins.map((a) => a.userId);
  }

  /**
   * Evaluate threshold transitions (80%, 95%, 100%, restored) with dedupe and emit Notification Hub events.
   * When crossing multiple thresholds at once, emits only the highest threshold level.
   */
  async evaluateThresholds(
    account: BillingAccount,
    status: QuotaBucketStatus,
    now: Date,
    session?: ClientSession,
  ): Promise<void> {
    if (status.capacity <= 0) return;
    const windowKey = status.bucket === 'identity.mau' ? currentUtcMonthWindow(now).monthUtc : `cap:${status.capacity}`;
    const stateCol = this.db.collection('quota_alert_states');
    const prev = await stateCol.findOne({ billingAccountId: account._id, bucket: status.bucket, windowKey }, { session });
    const nextLevel: 'ok' | 'warn_80' | 'warn_95' | 'exhausted' =
      status.level === 'unavailable' ? 'ok' : status.level;

    const severityRank = { ok: 0, warn_80: 1, warn_95: 2, exhausted: 3 };
    const prevLevel = prev?.lastLevel ?? 'ok';

    if (prevLevel === nextLevel && prev?.capacitySnapshot === status.capacity) return;

    await stateCol.updateOne(
      { billingAccountId: account._id, bucket: status.bucket, windowKey },
      {
        $set: {
          lastLevel: nextLevel,
          capacitySnapshot: status.capacity,
          updatedAt: now,
        },
        $setOnInsert: { _id: randomUUID(), billingAccountId: account._id, bucket: status.bucket, windowKey },
      },
      { upsert: true, session },
    );

    const recipients = await this.billingRecipients(account, session);
    if (!recipients.length) return;

    // Escalation: emit highest crossed threshold once
    if (severityRank[nextLevel] > severityRank[prevLevel]) {
      const isExhausted = nextLevel === 'exhausted';
      const pctLabel = nextLevel === 'exhausted' ? '100%' : nextLevel === 'warn_95' ? '95%' : '80%';
      await this.notifications.enqueue(
        {
          eventId: `quota:${account._id}:${status.bucket}:${windowKey}:${nextLevel}:${status.capacity}`,
          type: isExhausted ? 'quota.exhausted' : 'quota.warning',
          category: 'quota',
          scope: account.ownerType === 'org' ? 'org' : 'personal',
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          billingAccountId: account._id,
          recipientUserIds: recipients,
          title: isExhausted
            ? { vi: `Đã dùng hết hạn mức ${status.bucket}`, en: `${status.bucket} quota exhausted` }
            : { vi: `Sắp chạm hạn mức ${status.bucket} (${pctLabel})`, en: `${status.bucket} quota at ${pctLabel}` },
          body: {
            vi: `Tài khoản ${account.displayName} đã sử dụng ${status.consumed}/${status.capacity} (còn ${status.available}).`,
            en: `Account ${account.displayName} has used ${status.consumed}/${status.capacity} (${status.available} remaining).`,
          },
          actionPath: billingPortalPath(account, 'billing'),
          metadata: {
            billingAccountId: account._id,
            bucket: status.bucket,
            consumed: status.consumed,
            capacity: status.capacity,
            available: status.available,
          },
        },
        session,
      );
    } else if (prevLevel === 'exhausted' && nextLevel !== 'exhausted') {
      await this.notifications.enqueue(
        {
          eventId: `quota:restored:${account._id}:${status.bucket}:${windowKey}:${status.capacity}:${now.getTime()}`,
          type: 'quota.restored',
          category: 'quota',
          scope: account.ownerType === 'org' ? 'org' : 'personal',
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          billingAccountId: account._id,
          recipientUserIds: recipients,
          title: { vi: `Hạn mức ${status.bucket} đã được khôi phục`, en: `${status.bucket} quota restored` },
          body: {
            vi: `Tài khoản ${account.displayName} hiện có ${status.available} suất khả dụng trên trần ${status.capacity}.`,
            en: `Account ${account.displayName} now has ${status.available} available units out of ${status.capacity}.`,
          },
          actionPath: billingPortalPath(account, 'billing'),
          metadata: { billingAccountId: account._id, bucket: status.bucket, capacity: status.capacity, available: status.available },
        },
        session,
      );
    }
  }

  /**
   * Atomically verify & reserve quota inside a transaction before creating a metered resource.
   * Serializes on `quota:<accountId>:<bucket>` so two concurrent requests cannot both claim the last slot.
   */
  async assertAndConsumeSlot(params: {
    ownerType: 'user' | 'org';
    ownerId: string;
    displayName: string;
    bucket: QuotaBucket;
    needed?: number;
    operationKey: string;
    canPurchase?: boolean;
    session: ClientSession;
  }): Promise<{ account: BillingAccount; statusAfter: QuotaBucketStatus }> {
    const needed = params.needed ?? 1;
    const { account, subscription } = await this.ensureBillingAccount(
      params.ownerType,
      params.ownerId,
      params.displayName,
      params.session,
    );
    const now = await this.db.lockState(`quota:${account._id}:${params.bucket}`, params.session);
    const current = await this.getBucketStatus(account, subscription, params.bucket, now, params.session);
    const enforce = this.settings.get('KSSO_BILLING_ENFORCEMENT_MODE') === 'enforce';

    if (current.capacity <= 0) {
      if (enforce) {
        const catalog = await this.getPublishedCatalog(params.session);
        const minPlan = minimumPlanForBucket(catalog, params.bucket);
        const offers = await this.buildOffers(account, subscription, params.bucket, params.canPurchase ?? true, params.session);
        throw new ApiError(
          'feature_not_in_plan',
          `This capability (${params.bucket}) is not included in your current plan.`,
          403,
          {
            bucket: params.bucket,
            accountId: account._id,
            minimumPlanCode: minPlan,
            offers,
          },
        );
      }
      return { account, statusAfter: current };
    }

    if (current.available < needed) {
      await this.evaluateThresholds(account, { ...current, level: 'exhausted' }, now, params.session);
      if (enforce) {
        const offers = await this.buildOffers(account, subscription, params.bucket, params.canPurchase ?? true, params.session);
        throw new ApiError(
          'quota_exceeded',
          `Quota exceeded for ${params.bucket}. Available: ${current.available}, needed: ${needed}.`,
          409,
          {
            bucket: params.bucket,
            needed,
            available: current.available,
            capacity: current.capacity,
            consumed: current.consumed,
            resetAt: current.resetAt,
            accountId: account._id,
            offers,
          },
        );
      }
      return { account, statusAfter: current };
    }

    // Record short-lived reservation key for idempotency & auditability; caller commits actual resource in same tx.
    const purgeAt = new Date(now.getTime() + RESERVATION_TTL_MS);
    try {
      await this.db.collection('quota_reservations').insertOne(
        {
          _id: randomUUID(),
          billingAccountId: account._id,
          bucket: params.bucket,
          operationKey: params.operationKey,
          units: needed,
          status: 'committed',
          expiresAt: purgeAt,
          purgeAt,
          createdAt: now,
        },
        { session: params.session },
      );
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }

    const projectedConsumed = current.consumed + needed;
    const projectedStatus: QuotaBucketStatus = {
      ...current,
      consumed: projectedConsumed,
      available: Math.max(0, current.capacity - projectedConsumed - current.reserved),
      level: this.computeLevel(current.capacity, projectedConsumed + current.reserved),
    };
    await this.evaluateThresholds(account, projectedStatus, now, params.session);

    // Track FIFO add-on unit consumption if usage exceeds base+legacyFloor
    const baseCap = Math.max(current.contractOverride ?? current.planBase, current.legacyFloor);
    if (projectedConsumed > baseCap) {
      await this.allocateAddonConsumption(account._id, params.bucket, needed, now, params.session);
    }
    return { account, statusAfter: projectedStatus };
  }

  /** Record distinct monthly active user (MAU) for an OIDC client grant. */
  async recordMauAdmission(params: {
    ownerType: 'user' | 'org';
    ownerId: string;
    displayName: string;
    clientId: string;
    userId: string;
    session?: ClientSession;
  }): Promise<{ admitted: boolean; alreadyCounted: boolean; billingAccountId: string }> {
    const run = async (session: ClientSession) => {
      const { account, subscription } = await this.ensureBillingAccount(
        params.ownerType,
        params.ownerId,
        params.displayName,
        session,
      );
      const now = await this.db.lockState(`quota:${account._id}:identity.mau`, session);
      const { monthUtc } = currentUtcMonthWindow(now);
      const existing = await this.db.collection('mau_monthly_users').findOne(
        { billingAccountId: account._id, monthUtc, userId: params.userId },
        { projection: { _id: 1 }, session },
      );
      if (existing) {
        return { admitted: true, alreadyCounted: true, billingAccountId: account._id };
      }

      const current = await this.getBucketStatus(account, subscription, 'identity.mau', now, session);
      const enforce = this.settings.get('KSSO_BILLING_ENFORCEMENT_MODE') === 'enforce';

      if (current.available < 1) {
        await this.evaluateThresholds(account, { ...current, level: 'exhausted' }, now, session);
        if (enforce) {
          await this.audit.record(
            {
              actor: params.userId,
              target: params.clientId,
              action: 'quota.mau_denied',
              outcome: 'failure',
              metadata: { billingAccountId: account._id, clientId: params.clientId, bucket: 'identity.mau' },
            },
            session,
          );
          return { admitted: false, alreadyCounted: false, billingAccountId: account._id };
        }
      }

      try {
        await this.db.collection('mau_monthly_users').insertOne(
          {
            _id: randomUUID(),
            billingAccountId: account._id,
            monthUtc,
            userId: params.userId,
            firstClientId: params.clientId,
            firstSeenAt: now,
          },
          { session },
        );
      } catch (error) {
        if (!isDuplicate(error)) throw error;
        return { admitted: true, alreadyCounted: true, billingAccountId: account._id };
      }

      const projectedConsumed = current.consumed + 1;
      const projected: QuotaBucketStatus = {
        ...current,
        consumed: projectedConsumed,
        available: Math.max(0, current.capacity - projectedConsumed),
        level: this.computeLevel(current.capacity, projectedConsumed),
      };
      await this.evaluateThresholds(account, projected, now, session);
      const baseCap = Math.max(current.contractOverride ?? current.planBase, current.legacyFloor);
      if (projectedConsumed > baseCap) {
        await this.allocateAddonConsumption(account._id, 'identity.mau', 1, now, session);
      }
      return { admitted: true, alreadyCounted: false, billingAccountId: account._id };
    };

    return params.session ? run(params.session) : this.db.transaction(run);
  }

  /** Allocate consumed units against active add-on grants in earliest-expiry (FIFO) order. */
  private async allocateAddonConsumption(
    billingAccountId: string,
    bucket: QuotaBucket,
    units: number,
    now: Date,
    session: ClientSession,
  ): Promise<void> {
    let remaining = units;
    const grants = await this.db.collection('addon_grants').find(
      { billingAccountId, bucket, status: 'active', expiresAt: { $gt: now } },
      { sort: { expiresAt: 1, createdAt: 1 }, session },
    ).toArray();
    for (const grant of grants) {
      if (remaining <= 0) break;
      const free = Math.max(0, grant.totalUnits - grant.refundedUnits - grant.consumedUnits);
      if (free <= 0) continue;
      const take = Math.min(free, remaining);
      await this.db.collection('addon_grants').updateOne(
        { _id: grant._id },
        { $inc: { consumedUnits: take }, $set: { updatedAt: now } },
        { session },
      );
      remaining -= take;
    }
  }

  /** Grant an add-on from a settled order line (idempotent on orderId + orderLineKey). */
  async grantAddonFromOrder(params: {
    billingAccountId: string;
    orderId: string;
    orderLineKey: string;
    sku: string;
    bucket: QuotaBucket;
    units: number;
    durationKind: 'days_30' | 'current_utc_month';
    now: Date;
    session: ClientSession;
  }): Promise<AddonGrant> {
    const existing = await this.db.collection('addon_grants').findOne(
      { orderId: params.orderId, orderLineKey: params.orderLineKey },
      { session: params.session },
    );
    if (existing) return existing;

    const expiresAt = params.durationKind === 'current_utc_month'
      ? currentUtcMonthWindow(params.now).resetAt
      : new Date(params.now.getTime() + 30 * 86_400_000);
    const monthUtc = params.durationKind === 'current_utc_month'
      ? currentUtcMonthWindow(params.now).monthUtc
      : undefined;

    const grant: AddonGrant = {
      _id: randomUUID(),
      billingAccountId: params.billingAccountId,
      orderId: params.orderId,
      orderLineKey: params.orderLineKey,
      sku: params.sku,
      bucket: params.bucket,
      totalUnits: params.units,
      consumedUnits: 0,
      refundedUnits: 0,
      status: 'active',
      startsAt: params.now,
      expiresAt,
      ...(monthUtc ? { monthUtc } : {}),
      createdAt: params.now,
      updatedAt: params.now,
    };
    await this.db.collection('addon_grants').insertOne(grant, { session: params.session });

    const account = await this.db.collection('billing_accounts').findOne({ _id: params.billingAccountId }, { session: params.session });
    const sub = await this.db.collection('subscriptions').findOne({ billingAccountId: params.billingAccountId }, { session: params.session });
    if (account && sub) {
      const status = await this.getBucketStatus(account, sub, params.bucket, params.now, params.session);
      await this.evaluateThresholds(account, status, params.now, params.session);
      const recipients = await this.billingRecipients(account, params.session);
      await this.notifications.enqueue(
        {
          eventId: `addon:activated:${grant._id}`,
          type: 'addon.activated',
          category: 'quota',
          scope: account.ownerType === 'org' ? 'org' : 'personal',
          ...(account.ownerType === 'org' ? { orgId: account.ownerId } : {}),
          billingAccountId: account._id,
          recipientUserIds: recipients,
          title: { vi: `Đã kích hoạt gói mua thêm ${params.bucket}`, en: `Quota add-on activated (${params.bucket})` },
          body: {
            vi: `Đã cộng +${params.units} đơn vị cho ${params.bucket}. Trần mới hiện tại: ${status.capacity}.`,
            en: `Added +${params.units} units to ${params.bucket}. New capacity: ${status.capacity}.`,
          },
          actionPath: billingPortalPath(account, 'billing', { order: params.orderId }),
          metadata: { billingAccountId: account._id, orderId: params.orderId, bucket: params.bucket, count: params.units },
        },
        params.session,
      );
    }
    return grant;
  }

  /** Revoke unused add-on units during an approved refund (preserving prior resources). */
  async revokeAddonUnitsForRefund(
    orderId: string,
    unitsToRevoke: number,
    now: Date,
    session: ClientSession,
  ): Promise<number> {
    const grant = await this.db.collection('addon_grants').findOne({ orderId }, { session });
    if (!grant) return 0;
    const refundable = Math.max(0, grant.totalUnits - grant.consumedUnits - grant.refundedUnits);
    if (unitsToRevoke > refundable) {
      throw new ApiError('insufficient_refundable_units', `Only ${refundable} unused add-on units remain refundable.`, 409);
    }
    const nextRefunded = grant.refundedUnits + unitsToRevoke;
    const nextStatus = nextRefunded >= grant.totalUnits ? 'revoked' : grant.status;
    await this.db.collection('addon_grants').updateOne(
      { _id: grant._id },
      { $set: { refundedUnits: nextRefunded, status: nextStatus, updatedAt: now } },
      { session },
    );
    return unitsToRevoke;
  }
}
