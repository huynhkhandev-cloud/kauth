export type LocalText = { vi: string; en: string }
export interface Catalog {
  checkoutEnabled: boolean
  qrPaymentAvailable: boolean
  policyVersion: string
  planVersion: string
  plans: {
    code: string
    name: LocalText
    description: LocalText
    monthlyVnd: number | null
    yearlyVnd: number | null
    publishedForCheckout: boolean
    contactSalesOnly: boolean
    quotas: Record<string, number>
  }[]
  addons: {
    sku: string
    name: LocalText
    bucket: string
    units: number
    priceVnd: number
    durationKind: string
    requiresOrg: boolean
    allowedPlans: string[]
  }[]
}
export interface BillingAccount {
  id: string
  ownerId: string
  displayName: string
  ownerType: 'org' | 'user'
  planCode: string
  canManage: boolean
}
export interface Subscription {
  planCode: string
  billingCycle: string
  status: string
  currentPeriodEnd: string | null
  version: number
  autoRenewFromWallet: boolean
  approvedRenewalPriceVnd: number | null
  gracePeriodEnd: string | null
  scheduledChange: { targetPlanCode: string; targetBillingCycle: string; effectiveAt: string } | null
  pendingRenewal: {
    orderId: string
    planCode: string
    billingCycle: string
    periodStart: string
    periodEnd: string
  } | null
}
export interface Wallet {
  availableVnd: number
  heldVnd: number
  withdrawableVnd: number
  pendingRefundVnd: number
  frozen: boolean
}
export interface Quote {
  quoteId: string
  billingAccountName: string
  kind: string
  subtotalVnd: number
  taxVnd: number
  discountVnd: number
  planCode: string | null
  billingCycle: string | null
  addonSku: string | null
  addonQuantity: number | null
  couponCode: string | null
  planVersion: string
  renewalStartsAt?: string | null
  upgradeEndsAt?: string | null
  totalVnd: number
  walletAvailableVnd: number
  walletAppliedVnd: number
  qrAmountVnd: number
  policyVersion: string
  expiresAt: string
  requiresMauShortWindowConfirmation: boolean
  mauRemainingHours: number | null
}
export interface Order extends Pick<
  Quote,
  | 'kind'
  | 'subtotalVnd'
  | 'taxVnd'
  | 'discountVnd'
  | 'totalVnd'
  | 'walletAppliedVnd'
  | 'qrAmountVnd'
  | 'policyVersion'
  | 'expiresAt'
> {
  settingsSnapshot?: {
    legalName: string
    displayName: string
    address: string
    taxId: string
    supportEmail: string
    supportPhoneE164: string
  }
  currentSupportContact?: { email: string | null; phoneE164: string | null; phoneDisplay: string | null }
  id: string
  orderCode: string
  status: string
  createdAt: string
  paidAt: string | null
  planCode: string | null
  addonSku: string | null
  receiptNumber: string | null
  paymentIntent: {
    environment?: 'sandbox' | 'pilot' | 'production'
    status: string
    expiresAt: string
    bankCode: string
    accountName: string
    accountNumber: string
    paymentCode: string
    amountVnd: number
    qrUrl: string | null
  } | null
  billingCycle: string | null
  addonQuantity: number | null
  couponCode: string | null
}
export interface Page<T> {
  items: T[]
  nextCursor: string | null
}
export const money = (value: number, locale: string) =>
  new Intl.NumberFormat(locale, { style: 'currency', currency: 'VND' }).format(value)
