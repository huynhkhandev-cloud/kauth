import type { AddonSkuDefinition, BillingCycle, PlanCatalogVersion, PlanCode, PlanDefinition, QuotaBucket, SubscriptionRecord } from '../database/entities.js';

export const RENEWAL_GRACE_MS = 3 * 86_400_000;

/** Paid period as of the database clock, including the interval before the lifecycle worker runs. */
export function subscriptionAt(sub: SubscriptionRecord, now: Date): SubscriptionRecord {
  const paid = sub.pendingRenewal;
  let effective = sub;
  if (paid && paid.periodStart <= now) {
    effective = {
      ...sub,
      planCode: paid.planCode,
      planVersion: paid.planVersion,
      billingCycle: paid.billingCycle,
      currentPeriodStart: paid.periodStart,
      currentPeriodEnd: paid.periodEnd,
      anchorDayUtc: paid.anchorDayUtc,
      status: 'active',
      version: sub.version + 1,
      updatedAt: now,
    };
    delete effective.pendingRenewal;
    delete effective.gracePeriodEnd;
    delete effective.nextRenewalAttemptAt;
    if (effective.scheduledChange && effective.scheduledChange.effectiveAt <= paid.periodStart) {
      delete effective.scheduledChange;
    }
  }

  const end = effective.currentPeriodEnd;
  if (!end || end > now || effective.planCode === 'free' || effective.status === 'cancelled') return effective;
  const graceEnd = new Date(Math.min(end.getTime() + RENEWAL_GRACE_MS, effective.gracePeriodEnd?.getTime() ?? Infinity));
  const change = effective.scheduledChange;
  const freeSince = change?.targetPlanCode === 'free' && change.effectiveAt < graceEnd ? change.effectiveAt : graceEnd;
  if (now >= freeSince) {
    const free: SubscriptionRecord = {
      ...effective, planCode: 'free', billingCycle: 'none', status: 'active', anchorDayUtc: null,
      currentPeriodStart: freeSince, currentPeriodEnd: null, autoRenewFromWallet: false,
      version: sub.version + 1, updatedAt: now,
    };
    delete free.pendingRenewal;
    delete free.scheduledChange;
    delete free.gracePeriodEnd;
    delete free.nextRenewalAttemptAt;
    delete free.approvedRenewalPriceVnd;
    return free;
  }

  if (effective.status === 'past_due' && effective.gracePeriodEnd?.getTime() === graceEnd.getTime()) return effective;
  return { ...effective, status: 'past_due', gracePeriodEnd: graceEnd, version: sub.version + 1, updatedAt: now };
}

export const DEFAULT_PLAN_VERSION = '2026-11-25.v1';
export const DEFAULT_POLICY_VERSION = '2026-11-25.v1';

export const DEFAULT_PLANS: readonly PlanDefinition[] = [
  {
    code: 'free',
    name: { vi: 'Free', en: 'Free' },
    description: {
      vi: 'Toàn bộ chức năng cốt lõi cho cá nhân bắt đầu tích hợp OIDC, MFA và Passkey.',
      en: 'Full core identity platform for individual developers integrating OIDC, MFA, and Passkeys.',
    },
    monthlyVnd: 0,
    yearlyVnd: 0,
    contactSalesOnly: false,
    publishedForCheckout: true,
    features: {
      auditOrgExport: false,
      auditOrgHistoryDays: 0,
      enterpriseSso: false,
      scimDirectory: false,
      orgCollaboration: false,
    },
    quotas: {
      'oidc.clients': 5,
      'personal.workspaces': 3,
      'identity.mau': 1_000,
      'org.members': 0,
      'enterprise.sso_connections': 0,
      'directory.scim_sources': 0,
    },
  },
  {
    code: 'pro',
    name: { vi: 'Pro', en: 'Pro' },
    description: {
      vi: 'Dành cho cá nhân hoặc tổ chức nhỏ cần nhiều dự án, ứng dụng và cộng tác nhóm.',
      en: 'For power developers or small teams managing multiple projects, apps, and org seats.',
    },
    monthlyVnd: 199_000,
    yearlyVnd: 1_990_000,
    contactSalesOnly: false,
    publishedForCheckout: true,
    features: {
      auditOrgExport: false,
      auditOrgHistoryDays: 0,
      enterpriseSso: false,
      scimDirectory: false,
      orgCollaboration: true,
    },
    quotas: {
      'oidc.clients': 25,
      'personal.workspaces': 20,
      'identity.mau': 10_000,
      'org.members': 10,
      'enterprise.sso_connections': 0,
      'directory.scim_sources': 0,
    },
  },
  {
    code: 'business',
    name: { vi: 'Business', en: 'Business' },
    description: {
      vi: 'Dành cho tổ chức cần Enterprise SSO, đồng bộ danh bạ SCIM và nhật ký kiểm toán SOC.',
      en: 'For organizations requiring Enterprise SSO, SCIM directory sync, and SOC audit pull APIs.',
    },
    monthlyVnd: 999_000,
    yearlyVnd: 9_990_000,
    contactSalesOnly: false,
    publishedForCheckout: true,
    features: {
      auditOrgExport: true,
      auditOrgHistoryDays: 90,
      enterpriseSso: true,
      scimDirectory: true,
      orgCollaboration: true,
    },
    quotas: {
      'oidc.clients': 100,
      'personal.workspaces': 100,
      'identity.mau': 50_000,
      'org.members': 100,
      'enterprise.sso_connections': 1,
      'directory.scim_sources': 1,
    },
  },
  {
    code: 'enterprise',
    name: { vi: 'Enterprise', en: 'Enterprise' },
    description: {
      vi: 'Hạn mức, lưu trữ kiểm toán, kết nối SSO/SCIM và SLA tùy chỉnh theo hợp đồng.',
      en: 'Contracted limits, custom audit retention, SSO/SCIM capacity, and dedicated SLA.',
    },
    monthlyVnd: null,
    yearlyVnd: null,
    contactSalesOnly: true,
    publishedForCheckout: false,
    features: {
      auditOrgExport: true,
      auditOrgHistoryDays: 365,
      enterpriseSso: true,
      scimDirectory: true,
      orgCollaboration: true,
    },
    quotas: {
      'oidc.clients': 500,
      'personal.workspaces': 500,
      'identity.mau': 250_000,
      'org.members': 1_000,
      'enterprise.sso_connections': 10,
      'directory.scim_sources': 10,
    },
  },
];

export const DEFAULT_ADDON_SKUS: readonly AddonSkuDefinition[] = [
  {
    sku: 'addon_oidc_clients_5',
    bucket: 'oidc.clients',
    units: 5,
    priceVnd: 49_000,
    durationKind: 'days_30',
    allowedPlans: ['free', 'pro', 'business'],
    requiresOrg: false,
    name: { vi: '+5 suất ứng dụng OIDC (30 ngày)', en: '+5 OIDC application slots (30 days)' },
    publishedForCheckout: true,
  },
  {
    sku: 'addon_mau_1000',
    bucket: 'identity.mau',
    units: 1_000,
    priceVnd: 39_000,
    durationKind: 'current_utc_month',
    allowedPlans: ['free', 'pro', 'business'],
    requiresOrg: false,
    name: { vi: '+1.000 MAU tháng UTC hiện tại', en: '+1,000 MAU (current UTC month)' },
    publishedForCheckout: true,
  },
  {
    sku: 'addon_org_members_10',
    bucket: 'org.members',
    units: 10,
    priceVnd: 99_000,
    durationKind: 'days_30',
    allowedPlans: ['pro', 'business'],
    requiresOrg: true,
    name: { vi: '+10 suất thành viên tổ chức (30 ngày)', en: '+10 organization member seats (30 days)' },
    publishedForCheckout: true,
  },
  {
    sku: 'addon_workspaces_5',
    bucket: 'personal.workspaces',
    units: 5,
    priceVnd: 29_000,
    durationKind: 'days_30',
    allowedPlans: ['free', 'pro', 'business'],
    requiresOrg: false,
    name: { vi: '+5 suất workspace (30 ngày)', en: '+5 workspace slots (30 days)' },
    publishedForCheckout: true,
  },
];

export const PLAN_RANK: Record<PlanCode, number> = {
  free: 0,
  pro: 1,
  business: 2,
  enterprise: 3,
};

export function defaultCatalogSnapshot(now = new Date('2026-11-25T00:00:00.000Z')): PlanCatalogVersion {
  return {
    _id: 'default-v1',
    planVersion: DEFAULT_PLAN_VERSION,
    status: 'published',
    currency: 'VND',
    taxRateBps: 0,
    taxInclusive: true,
    effectiveAt: now,
    plans: DEFAULT_PLANS.map((p) => ({ ...p, features: { ...p.features }, quotas: { ...p.quotas } })),
    addons: DEFAULT_ADDON_SKUS.map((a) => ({ ...a, allowedPlans: [...a.allowedPlans], name: { ...a.name } })),
    createdBy: 'system',
    createdAt: now,
    updatedAt: now,
  };
}

export function planPriceForCycle(plan: PlanDefinition, cycle: BillingCycle): number | null {
  if (cycle === 'monthly') return plan.monthlyVnd;
  if (cycle === 'yearly') return plan.yearlyVnd;
  return plan.code === 'free' ? 0 : null;
}

/** Days in a UTC calendar month (month is 0-indexed: 0=Jan..11=Dec). */
export function utcDaysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

/**
 * Exact UTC calendar anchor advancement (docs/21-commerce-sepay-wallet.md):
 * Jan 31 + 1 month -> Feb 28 (or 29 in leap year); next cycle from Feb 28 with anchorDayUtc=31 -> Mar 31.
 */
export function advanceUtcPeriod(start: Date, cycle: Exclude<BillingCycle, 'none'>, anchorDayUtc: number): Date {
  const year = start.getUTCFullYear();
  const month0 = start.getUTCMonth();
  const clampedAnchor = Math.max(1, Math.min(31, anchorDayUtc));
  const targetYear = cycle === 'yearly' ? year + 1 : year + Math.floor((month0 + 1) / 12);
  const targetMonth0 = cycle === 'yearly' ? month0 : (month0 + 1) % 12;
  const maxDay = utcDaysInMonth(targetYear, targetMonth0);
  const day = Math.min(clampedAnchor, maxDay);
  return new Date(Date.UTC(
    targetYear,
    targetMonth0,
    day,
    start.getUTCHours(),
    start.getUTCMinutes(),
    start.getUTCSeconds(),
    start.getUTCMilliseconds(),
  ));
}

/** Mid-cycle same-cycle upgrade proration: floor((newPrice - oldPrice) * remainingSec / totalSec). */
export function computeUpgradeProrationVnd(params: {
  oldPriceVnd: number;
  newPriceVnd: number;
  periodStart: Date;
  periodEnd: Date;
  now: Date;
}): number {
  const diff = params.newPriceVnd - params.oldPriceVnd;
  if (diff <= 0) return 0;
  const totalSec = Math.max(1, Math.floor((params.periodEnd.getTime() - params.periodStart.getTime()) / 1000));
  const remainingSec = Math.max(0, Math.min(totalSec, Math.floor((params.periodEnd.getTime() - params.now.getTime()) / 1000)));
  return Math.floor((diff * remainingSec) / totalSec);
}

/** Deterministic coupon discount in integer VND, floored for basis-point percentages. */
export function computeCouponDiscountVnd(params: {
  eligibleAmountVnd: number;
  discountType: 'percent_bps' | 'fixed_vnd';
  discountValue: number;
  maxDiscountVnd?: number;
}): number {
  if (params.eligibleAmountVnd <= 0) return 0;
  const raw = params.discountType === 'percent_bps'
    ? Math.floor((params.eligibleAmountVnd * params.discountValue) / 10_000)
    : Math.floor(params.discountValue);
  const capped = params.maxDiscountVnd !== undefined ? Math.min(raw, params.maxDiscountVnd) : raw;
  return Math.max(0, Math.min(params.eligibleAmountVnd, capped));
}

/**
 * Proportional refund allocation across wallet and bank sources (docs/22-purchase-refund-policy.md).
 * Wallet share floors to whole VND; remainder goes to bank within remaining caps.
 */
export function splitProportionalRefundVnd(params: {
  approvedAmountVnd: number;
  orderTotalVnd: number;
  orderWalletAppliedVnd: number;
  remainingWalletRefundableVnd: number;
  remainingBankRefundableVnd: number;
}): { walletRefundVnd: number; bankRefundVnd: number } {
  const approved = Math.max(0, Math.floor(params.approvedAmountVnd));
  if (approved === 0 || params.orderTotalVnd <= 0) return { walletRefundVnd: 0, bankRefundVnd: 0 };
  const proportionalWallet = Math.floor((approved * params.orderWalletAppliedVnd) / params.orderTotalVnd);
  let walletRefundVnd = Math.min(params.remainingWalletRefundableVnd, proportionalWallet);
  let bankRefundVnd = Math.min(params.remainingBankRefundableVnd, approved - walletRefundVnd);
  // If bank cap was tighter than desired remainder, spill remaining into wallet cap if available.
  const leftover = approved - walletRefundVnd - bankRefundVnd;
  if (leftover > 0) {
    const extraWallet = Math.min(params.remainingWalletRefundableVnd - walletRefundVnd, leftover);
    walletRefundVnd += extraWallet;
  }
  return { walletRefundVnd, bankRefundVnd };
}

/** Format UTC calendar month key `YYYY-MM` and end-of-month reset timestamp. */
export function currentUtcMonthWindow(now: Date): { monthUtc: string; startAt: Date; resetAt: Date } {
  const year = now.getUTCFullYear();
  const month0 = now.getUTCMonth();
  const monthUtc = `${year}-${String(month0 + 1).padStart(2, '0')}`;
  const startAt = new Date(Date.UTC(year, month0, 1, 0, 0, 0, 0));
  const resetAt = new Date(Date.UTC(year, month0 + 1, 1, 0, 0, 0, 0));
  return { monthUtc, startAt, resetAt };
}

/** Format Asia/Ho_Chi_Minh (UTC+7) day key `YYYY-MM-DD` for withdrawal daily limits. */
export function vietnamDayKey(now: Date): string {
  const vnMs = now.getTime() + 7 * 3_600_000;
  const d = new Date(vnMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function minimumPlanForBucket(catalog: PlanCatalogVersion, bucket: QuotaBucket): PlanCode | null {
  const ordered = [...catalog.plans].sort((a, b) => PLAN_RANK[a.code] - PLAN_RANK[b.code]);
  for (const plan of ordered) {
    if ((plan.quotas[bucket] ?? 0) > 0) return plan.code;
  }
  return null;
}
