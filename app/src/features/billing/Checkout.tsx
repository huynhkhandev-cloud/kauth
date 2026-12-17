import { useEffect, useRef, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import { IconCheck, IconClock, IconCreditCard, IconWallet } from '@/shared/ui/Icons.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { billingTime, cycleLabel, purchaseLabel, quotaLabel } from './labels.ts'
import {
  money,
  type BillingAccount,
  type Catalog,
  type Order,
  type Quote,
  type Subscription,
  type Wallet,
} from './types.ts'

interface Props {
  account: BillingAccount
  catalog: Catalog
  subscription: Subscription
  wallet: Wallet
  initial: string
  sku: string | null
  targetPlan: string | null
  targetCycle: string
  onOrder: (order: Order) => void
}

const TOPUP_PRESETS = [100_000, 200_000, 500_000, 1_000_000, 2_000_000] as const

function formatCountdown(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(totalSec / 60)
  const s = totalSec % 60
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export default function Checkout({
  account,
  catalog,
  subscription,
  wallet,
  initial,
  sku,
  targetPlan,
  targetCycle,
  onOrder,
}: Props) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const action = useFormAction()
  const base = '/billing/accounts/' + encodeURIComponent(account.id)
  const panel = useRef<HTMLElement>(null)

  useEffect(() => {
    if (initial && (targetPlan || sku)) panel.current?.focus({ preventScroll: false })
  }, [initial, targetPlan, sku, catalog.checkoutEnabled])

  const paid =
    subscription.planCode !== 'free' && !!subscription.currentPeriodEnd && subscription.status !== 'cancelled'
  const renewalPlan = subscription.scheduledChange?.targetPlanCode ?? subscription.planCode
  const canRenew =
    paid &&
    !subscription.pendingRenewal &&
    catalog.plans.some(
      (p) => p.code === renewalPlan && p.code !== 'free' && p.publishedForCheckout && !p.contactSalesOnly,
    )
  const addons = catalog.addons.filter(
    (a) => a.allowedPlans.includes(subscription.planCode) && (!a.requiresOrg || account.ownerType === 'org'),
  )
  const kinds = [
    ...(!paid ? [['subscription_new', vi ? 'Đăng ký gói mới' : 'Subscribe', vi ? 'Mở khóa Pro / Business' : 'Activate Pro / Business']] : []),
    ...(canRenew ? [['subscription_renewal', vi ? 'Gia hạn kỳ tiếp' : 'Renew plan', vi ? 'Nối tiếp kỳ hiện tại' : 'Extend current plan']] : []),
    ...(paid && subscription.status === 'active' && subscription.planCode === 'pro'
      ? [['subscription_upgrade', vi ? 'Nâng cấp gói' : 'Upgrade plan', vi ? 'Nâng lên Business giữa kỳ' : 'Upgrade to Business']]
      : []),
    ...(addons.length ? [['quota_addon', vi ? 'Mua thêm hạn mức' : 'Quota add-ons', vi ? 'Cộng thêm suất tài nguyên' : 'Expand specific quotas']] : []),
    ['wallet_topup', vi ? 'Nạp tiền vào ví' : 'Top up wallet', vi ? 'Chuyển khoản VietQR vào ví' : 'Add funds via VietQR'],
  ] as const

  const [selectedKind, setKind] = useState(() => initial || kinds[0][0])
  const kind = kinds.some(([k]) => k === selectedKind) ? selectedKind : ''

  const options = catalog.plans.filter(
    (p) =>
      p.publishedForCheckout &&
      p.code !== 'free' &&
      !p.contactSalesOnly &&
      (kind !== 'subscription_upgrade' || p.code === 'business') &&
      (kind !== 'subscription_renewal' || p.code === renewalPlan),
  )
  const requestedPlan = kind === 'subscription_renewal' ? renewalPlan : targetPlan
  const defaultCycle =
    kind === 'subscription_renewal'
      ? (subscription.scheduledChange?.targetBillingCycle ?? subscription.billingCycle ?? 'monthly')
      : kind === 'subscription_new'
        ? targetCycle
        : (subscription.billingCycle ?? 'monthly')

  const [planCode, setPlanCode] = useState(
    () => (requestedPlan && options.some((p) => p.code === requestedPlan) ? requestedPlan : options[0]?.code ?? ''),
  )
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>(() =>
    defaultCycle === 'yearly' ? 'yearly' : 'monthly',
  )
  const [addonSku, setAddonSku] = useState(() =>
    sku && addons.some((a) => a.sku === sku) ? sku : (addons[0]?.sku ?? ''),
  )
  const [quantity, setQuantity] = useState('1')
  const [topupAmount, setTopupAmount] = useState('200000')
  const [walletAmount, setWalletAmount] = useState('0')
  const [coupon, setCoupon] = useState('')

  const [checkout, setCheckout] = useState<{ quote: Quote; key: string; version: number } | null>(null)
  const [accepted, setAccepted] = useState(false)
  const [shortWindow, setShortWindow] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const [remainingMs, setRemainingMs] = useState(0)

  const activePlanCode = options.some((p) => p.code === planCode) ? planCode : (options[0]?.code ?? '')
  const activeAddonSku = addons.some((a) => a.sku === addonSku) ? addonSku : (addons[0]?.sku ?? '')
  const effectiveCycle =
    kind === 'subscription_new' ? cycle : (defaultCycle === 'yearly' ? 'yearly' : 'monthly')

  const q = checkout?.quote

  useEffect(() => {
    if (!q) return
    const expires = Date.parse(q.expiresAt)
    const tick = () => setRemainingMs(Math.max(0, expires - Date.now()))
    tick()
    const interval = window.setInterval(tick, 1000)
    return () => window.clearInterval(interval)
  }, [q])

  const financial = (value: number) => money(value, locale)

  const estimatedTotal = (() => {
    if (kind === 'wallet_topup') return Number(topupAmount) || 0
    if (kind === 'quota_addon') {
      const a = addons.find((x) => x.sku === activeAddonSku)
      return (a?.priceVnd ?? 0) * Math.max(1, Number(quantity) || 1)
    }
    if (kind.startsWith('subscription_')) {
      const p = options.find((x) => x.code === activePlanCode)
      return (effectiveCycle === 'yearly' ? p?.yearlyVnd : p?.monthlyVnd) ?? 0
    }
    return 0
  })()

  if (!catalog.checkoutEnabled) {
    return (
      <div className="workspace-empty">
        {vi ? 'Hệ thống thanh toán hiện đang tạm đóng.' : 'Checkout is currently unavailable.'}
      </div>
    )
  }

  async function requestQuote() {
    if (!kind) return
    const body = {
      kind,
      ...(kind.startsWith('subscription_') ? { planCode: activePlanCode, billingCycle: effectiveCycle } : {}),
      ...(kind === 'wallet_topup'
        ? { topupAmountVnd: Number(topupAmount) }
        : { walletAmountVnd: Number(walletAmount) || 0 }),
      ...(kind === 'quota_addon' ? { addonSku: activeAddonSku, addonQuantity: Number(quantity) || 1 } : {}),
      ...(kind === 'subscription_new' && coupon.trim() ? { couponCode: coupon.trim() } : {}),
    }
    await action.run(async () => {
      const quote = await apiRequest<Quote>(base + '/quotes', {
        method: 'POST',
        body,
        expectedUserId: session?.user.id,
      })
      setAccepted(false)
      setShortWindow(false)
      setSubmitted(false)
      setCheckout({ quote, key: crypto.randomUUID(), version: subscription.version })
    })
  }

  const quotedPlan =
    catalog.planVersion === q?.planVersion && catalog.plans.find((plan) => plan.code === q?.planCode)
  const quotedAddon =
    catalog.planVersion === q?.planVersion
      ? catalog.addons.find((addon) => addon.sku === q?.addonSku)
      : undefined
  const expired = Boolean(q && remainingMs <= 0)
  const qrUnavailable = Boolean(q && q.qrAmountVnd > 0 && !catalog.qrPaymentAvailable)
  const maxWalletApply = Math.min(wallet.availableVnd, 50_000_000, estimatedTotal > 0 ? estimatedTotal : wallet.availableVnd)

  return (
    <section className="ws-split" ref={panel} tabIndex={-1} aria-labelledby="checkout-heading">
      {/* Left: Configuration Builder */}
      <div className="panel">
        <div className="panel-header">
          <div>
            <h2 id="checkout-heading" className="panel-title">
              {vi ? 'Cấu hình giao dịch' : 'Configure purchase'}
            </h2>
            <p className="panel-subtitle">
              {vi
                ? 'Chọn loại giao dịch, cấu hình chi tiết rồi bấm Xem báo giá để chốt số tiền chính xác.'
                : 'Choose a transaction type and review an itemized 15-minute quote before confirming.'}
            </p>
          </div>
          <span className="badge">
            <IconWallet size={12} />
            <span>{financial(wallet.availableVnd)}</span>
          </span>
        </div>

        <div className="panel-body workspace-stack">
          <RequestState error={action.error} destination="billing" />

          {/* Step 1: Kind Cards */}
          <div className="ws-field">
            <span>{vi ? '1. Loại giao dịch' : '1. Transaction type'}</span>
            <div className="ws-choice-grid">
              {kinds.map(([k, title, sub]) => (
                <button
                  key={k}
                  type="button"
                  className={kind === k ? 'ws-choice-card ws-choice-card--active' : 'ws-choice-card'}
                  onClick={() => {
                    setKind(k)
                    setCheckout(null)
                  }}
                >
                  <strong>{title}</strong>
                  <small>{sub}</small>
                </button>
              ))}
            </div>
          </div>

          {/* Step 2: Plan / Add-on / Topup Details */}
          {kind.startsWith('subscription_') && (
            <div className="workspace-stack">
              <div className="ws-field">
                <span>{vi ? '2. Chọn gói dịch vụ' : '2. Select plan'}</span>
                <div className="ws-choice-grid">
                  {options.map((p) => {
                    const price = effectiveCycle === 'yearly' ? p.yearlyVnd : p.monthlyVnd
                    return (
                      <button
                        key={p.code}
                        type="button"
                        className={activePlanCode === p.code ? 'ws-choice-card ws-choice-card--active' : 'ws-choice-card'}
                        onClick={() => {
                          setPlanCode(p.code)
                          setCheckout(null)
                        }}
                      >
                        <strong>{p.name[locale]}</strong>
                        <small>
                          {price != null ? financial(price) : '—'} /{' '}
                          {effectiveCycle === 'yearly' ? (vi ? 'năm' : 'yr') : vi ? 'tháng' : 'mo'}
                        </small>
                      </button>
                    )
                  })}
                </div>
              </div>

              {kind === 'subscription_new' && (
                <div className="ws-field">
                  <span>{vi ? 'Chu kỳ thanh toán' : 'Billing cycle'}</span>
                  <div className="ws-tabs">
                    <button
                      type="button"
                      className={cycle === 'monthly' ? 'ws-tab ws-tab--active' : 'ws-tab'}
                      onClick={() => {
                        setCycle('monthly')
                        setCheckout(null)
                      }}
                    >
                      {vi ? 'Hàng tháng' : 'Monthly'}
                    </button>
                    <button
                      type="button"
                      className={cycle === 'yearly' ? 'ws-tab ws-tab--active' : 'ws-tab'}
                      onClick={() => {
                        setCycle('yearly')
                        setCheckout(null)
                      }}
                    >
                      {vi ? 'Hàng năm' : 'Yearly'}
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}

          {kind === 'quota_addon' && (
            <div className="workspace-stack">
              <div className="ws-field">
                <span>{vi ? '2. Chọn gói hạn mức bổ sung' : '2. Select quota add-on'}</span>
                <div className="ws-choice-grid">
                  {addons.map((a) => (
                    <button
                      key={a.sku}
                      type="button"
                      className={activeAddonSku === a.sku ? 'ws-choice-card ws-choice-card--active' : 'ws-choice-card'}
                      onClick={() => {
                        setAddonSku(a.sku)
                        setCheckout(null)
                      }}
                    >
                      <strong>{a.name[locale]}</strong>
                      <small>
                        +{a.units.toLocaleString(locale)} {quotaLabel(a.bucket, locale)} · {financial(a.priceVnd)}
                      </small>
                    </button>
                  ))}
                </div>
              </div>
              <label className="ws-field">
                <span>{vi ? 'Số lượng (1–20)' : 'Quantity (1–20)'}</span>
                <input
                  className="ws-input"
                  type="number"
                  min={1}
                  max={20}
                  value={quantity}
                  onChange={(e) => {
                    setQuantity(e.target.value)
                    setCheckout(null)
                  }}
                />
              </label>
            </div>
          )}

          {kind === 'wallet_topup' ? (
            <div className="workspace-stack">
              <div className="ws-field">
                <span>{vi ? '2. Chọn nhanh hoặc nhập số tiền nạp (VND)' : '2. Quick presets or custom amount (VND)'}</span>
                <div className="ws-pills">
                  {TOPUP_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={Number(topupAmount) === preset ? 'ws-pill ws-pill--active' : 'ws-pill'}
                      onClick={() => {
                        setTopupAmount(String(preset))
                        setCheckout(null)
                      }}
                    >
                      {financial(preset)}
                    </button>
                  ))}
                </div>
              </div>
              <label className="ws-field">
                <span>{vi ? 'Số tiền nạp (10.000 – 50.000.000 ₫)' : 'Top-up amount (10,000 – 50,000,000 VND)'}</span>
                <input
                  className="ws-input"
                  type="number"
                  min={10_000}
                  max={50_000_000}
                  step={1000}
                  value={topupAmount}
                  onChange={(e) => {
                    setTopupAmount(e.target.value)
                    setCheckout(null)
                  }}
                />
              </label>
            </div>
          ) : (
            <div className="ws-grid-2">
              <div className="ws-field">
                <span>
                  {vi ? 'Dùng số dư ví (Khả dụng: ' : 'Apply wallet (Available: '}
                  {financial(wallet.availableVnd)})
                </span>
                <div className="ws-actions">
                  <input
                    className="ws-input"
                    type="number"
                    min={0}
                    max={Math.min(wallet.availableVnd, 50_000_000)}
                    value={walletAmount}
                    onChange={(e) => {
                      setWalletAmount(e.target.value)
                      setCheckout(null)
                    }}
                  />
                  {wallet.availableVnd > 0 && (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => {
                        setWalletAmount(String(maxWalletApply))
                        setCheckout(null)
                      }}
                    >
                      {vi ? 'Dùng tối đa' : 'Use max'}
                    </button>
                  )}
                </div>
              </div>

              {kind === 'subscription_new' && (
                <label className="ws-field">
                  <span>{vi ? 'Mã giảm giá (tùy chọn)' : 'Coupon code (optional)'}</span>
                  <input
                    className="ws-input mono"
                    maxLength={40}
                    value={coupon}
                    placeholder="KWORK2026"
                    onChange={(e) => {
                      setCoupon(e.target.value.toUpperCase())
                      setCheckout(null)
                    }}
                  />
                </label>
              )}
            </div>
          )}

          <div>
            <button
              type="button"
              className="btn btn--primary"
              disabled={action.busy || !kind || (kind === 'wallet_topup' && !catalog.qrPaymentAvailable)}
              onClick={() => void requestQuote()}
            >
              <IconCreditCard size={15} />
              <span>{vi ? 'Tính & xem báo giá chính thức' : 'Generate official quote'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Right: Sticky Order Summary & Confirmation */}
      <aside className="panel ws-sticky-summary" aria-label={vi ? 'Tóm tắt đơn hàng' : 'Order summary'}>
        <div className="panel-header">
          <div>
            <h3 className="panel-title">{vi ? 'Tóm tắt báo giá' : 'Quote summary'}</h3>
            <p className="panel-subtitle">{account.displayName}</p>
          </div>
          {q && (
            <span className="ws-countdown">
              <IconClock size={12} />
              <span>{expired ? (vi ? 'Hết hạn' : 'Expired') : formatCountdown(remainingMs)}</span>
            </span>
          )}
        </div>

        <div className="panel-body workspace-stack">
          {!q ? (
            <div className="workspace-stack">
              <dl className="ws-kv-list">
                <div className="ws-kv-row">
                  <dt>{vi ? 'Loại giao dịch' : 'Purchase'}</dt>
                  <dd>{purchaseLabel(kind, locale)}</dd>
                </div>
                <div className="ws-kv-row">
                  <dt>{vi ? 'Ước tính' : 'Estimate'}</dt>
                  <dd>{estimatedTotal > 0 ? financial(estimatedTotal) : '—'}</dd>
                </div>
                <div className="ws-kv-row">
                  <dt>{vi ? 'Số dư ví khả dụng' : 'Wallet available'}</dt>
                  <dd>{financial(wallet.availableVnd)}</dd>
                </div>
              </dl>
              <div className="ws-callout">
                {vi
                  ? 'Bấm "Tính & xem báo giá chính thức" ở bên trái để khóa giá, áp dụng mã giảm giá và tạo đơn hàng.'
                  : 'Click "Generate official quote" on the left to lock pricing, validate coupons, and place your order.'}
              </div>
            </div>
          ) : (
            <div className="workspace-stack">
              <div>
                <strong>{purchaseLabel(q.kind, locale)}</strong>
                <div className="hint">
                  {q.planCode && (quotedPlan ? quotedPlan.name[locale] : q.planCode)}
                  {q.billingCycle && ' · ' + cycleLabel(q.billingCycle, locale)}
                  {q.addonSku && (quotedAddon?.name[locale] ?? q.addonSku) + ' × ' + q.addonQuantity}
                </div>
                {quotedAddon && q.addonQuantity && (
                  <div className="hint">
                    +{ (quotedAddon.units * q.addonQuantity).toLocaleString(locale) } {quotaLabel(quotedAddon.bucket, locale)}
                    {' · '}
                    {quotedAddon.durationKind === 'current_utc_month'
                      ? vi
                        ? 'đến cuối tháng UTC'
                        : 'until UTC month-end'
                      : vi
                        ? '30 ngày từ lúc thanh toán'
                        : '30 days from payment'}
                  </div>
                )}
                {q.renewalStartsAt && (
                  <div className="hint">
                    {vi ? 'Kỳ gia hạn bắt đầu: ' : 'Renewal starts: '}
                    {billingTime(q.renewalStartsAt, locale)}
                  </div>
                )}
                {q.upgradeEndsAt && (
                  <div className="hint">
                    {vi ? 'Nâng cấp phần kỳ còn lại đến: ' : 'Prorated upgrade through: '}
                    {billingTime(q.upgradeEndsAt, locale)}
                  </div>
                )}
              </div>

              <dl className="ws-kv-list">
                <div className="ws-kv-row">
                  <dt>{vi ? 'Tạm tính' : 'Subtotal'}</dt>
                  <dd>{financial(q.subtotalVnd)}</dd>
                </div>
                {q.discountVnd > 0 && (
                  <div className="ws-kv-row">
                    <dt>{vi ? `Giảm giá (${q.couponCode ?? ''})` : `Discount (${q.couponCode ?? ''})`}</dt>
                    <dd className="ws-amount ws-amount--in">−{financial(q.discountVnd)}</dd>
                  </div>
                )}
                {q.taxVnd > 0 && (
                  <div className="ws-kv-row">
                    <dt>{vi ? 'Thuế' : 'Tax'}</dt>
                    <dd>{financial(q.taxVnd)}</dd>
                  </div>
                )}
                <div className="ws-kv-row ws-kv-row--total">
                  <dt>{vi ? 'Tổng đơn hàng' : 'Total'}</dt>
                  <dd>{financial(q.totalVnd)}</dd>
                </div>
                <div className="ws-kv-row">
                  <dt>{vi ? 'Trừ từ ví' : 'Paid from wallet'}</dt>
                  <dd>{financial(q.walletAppliedVnd)}</dd>
                </div>
                <div className="ws-kv-row">
                  <dt>{vi ? 'Cần chuyển khoản VietQR' : 'VietQR transfer due'}</dt>
                  <dd>{financial(q.qrAmountVnd)}</dd>
                </div>
              </dl>

              {expired && (
                <div className="ws-callout ws-callout--danger" role="status">
                  {vi
                    ? 'Báo giá đã hết hạn 15 phút. Hãy tạo lại báo giá mới.'
                    : 'This quote expired. Generate a fresh quote to continue.'}
                </div>
              )}

              {qrUnavailable && (
                <div className="ws-callout ws-callout--warning" role="status">
                  {vi
                    ? 'Kênh chuyển khoản chưa sẵn sàng. Bạn có thể tăng số tiền dùng từ ví.'
                    : 'Bank transfer is temporarily unavailable. Increase wallet amount or try later.'}
                </div>
              )}

              <label className="workspace-check">
                <input
                  type="checkbox"
                  disabled={submitted}
                  checked={accepted}
                  onChange={(e) => setAccepted(e.target.checked)}
                />
                <span>
                  {vi ? 'Tôi đồng ý với ' : 'I accept the '}
                  <a href="/policies/purchase" target="_blank" rel="noreferrer">
                    {vi ? 'chính sách mua hàng' : 'purchase policy'}
                  </a>{' '}
                  &amp;{' '}
                  <a href="/policies/refunds" target="_blank" rel="noreferrer">
                    {vi ? 'hoàn tiền' : 'refund policy'}
                  </a>{' '}
                  ({q.policyVersion})
                </span>
              </label>

              {q.requiresMauShortWindowConfirmation && (
                <label className="workspace-check">
                  <input
                    type="checkbox"
                    disabled={submitted}
                    checked={shortWindow}
                    onChange={(e) => setShortWindow(e.target.checked)}
                  />
                  <span>
                    {vi ? 'Tôi xác nhận thời hạn MAU còn lại' : 'I accept the remaining MAU window'} (
                    {q.mauRemainingHours}h)
                  </span>
                </label>
              )}

              <div className="workspace-stack">
                <button
                  type="button"
                  className="btn btn--primary btn--full"
                  disabled={
                    action.busy ||
                    ((expired || qrUnavailable) && !submitted) ||
                    !accepted ||
                    (q.requiresMauShortWindowConfirmation && !shortWindow)
                  }
                  onClick={() =>
                    void action.run(async () => {
                      if (!checkout) return
                      setSubmitted(true)
                      const order = await apiRequest<Order>(base + '/orders', {
                        method: 'POST',
                        expectedUserId: session?.user.id,
                        body: {
                          quoteId: q.quoteId,
                          idempotencyKey: checkout.key,
                          acceptedPolicyVersion: q.policyVersion,
                          confirmExpiringMauWindow: shortWindow,
                          expectedSubscriptionVersion: checkout.version,
                        },
                      })
                      setCheckout(null)
                      onOrder(order)
                    })
                  }
                >
                  <IconCheck size={15} />
                  <span>{vi ? 'Xác nhận đặt đơn' : 'Confirm & place order'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn--secondary btn--full"
                  disabled={action.busy}
                  onClick={() => setCheckout(null)}
                >
                  {vi ? 'Chỉnh sửa lựa chọn' : 'Reset quote'}
                </button>
              </div>
            </div>
          )}
        </div>
      </aside>
    </section>
  )
}
