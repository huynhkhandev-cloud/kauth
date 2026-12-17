import { useEffect, useState } from 'react'
import { orgPath, ROUTES } from '@/app/routes.ts'
import { useNotificationHub } from '@/features/notifications/NotificationHub.tsx'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import {
  IconArrowUpRight,
  IconBank,
  IconBuilding,
  IconCreditCard,
  IconFileText,
  IconLayers,
  IconUser,
  IconWallet,
} from '@/shared/ui/Icons.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import Checkout from './Checkout.tsx'
import { billingStatus, billingTime } from './labels.ts'
import { OrderHistory } from './OrderHistory.tsx'
import { QuotaUsage, type Usage } from './QuotaUsage.tsx'
import { SubscriptionSettings } from './SubscriptionSettings.tsx'
import { money, type BillingAccount, type Catalog, type Subscription, type Wallet } from './types.ts'
import { WalletTools } from './WalletTools.tsx'

interface Review {
  id: string
  caseCode: string
  status: string
  reason: string
  amountVnd: number
  orderId: string | null
  refundId: string | null
  createdAt: string
}

export default function BillingPage({
  walletView = false,
  orgId,
}: {
  walletView?: boolean
  orgId?: string
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { location, navigate } = useRouter()
  const query = new URLSearchParams(location.search)
  const accounts = useApiResource<{ items: BillingAccount[] }>('/me/billing/accounts')

  const requestedAccountId = query.get('account') ?? query.get('billingAccountId')
  const choosingOffer =
    !orgId && !walletView && ['plan', 'addon'].includes(query.get('offer') ?? '') && !requestedAccountId

  // Legacy ?account=<orgBillingAccountId> on /account/billing or /account/wallet -> smoothly redirect into Organization Portal!
  const legacyOrgAccount =
    !orgId && requestedAccountId
      ? accounts.data?.items.find((a) => a.id === requestedAccountId && a.ownerType === 'org')
      : undefined

  useEffect(() => {
    if (!legacyOrgAccount) return
    const nextParams = new URLSearchParams(location.search)
    nextParams.delete('account')
    nextParams.delete('billingAccountId')
    const qs = nextParams.toString()
    const target = orgPath(legacyOrgAccount.ownerId, walletView ? 'wallet' : 'billing')
    navigate(`${target}${qs ? `?${qs}` : ''}`, { replace: true })
  }, [legacyOrgAccount, location.search, navigate, walletView])

  const manageableOrgs = accounts.data?.items.filter((a) => a.ownerType === 'org' && a.canManage) ?? []
  const personalAccount = accounts.data?.items.find((a) => a.ownerType === 'user')
  const orgAccount = orgId
    ? accounts.data?.items.find((a) => a.ownerType === 'org' && a.ownerId === orgId)
    : undefined

  const needsOfferAccountPicker = choosingOffer && manageableOrgs.length > 0

  const account = orgId
    ? orgAccount
    : needsOfferAccountPicker
      ? undefined
      : requestedAccountId
        ? accounts.data?.items.find((a) => a.id === requestedAccountId && a.ownerType === 'user') ??
          personalAccount
        : personalAccount

  function pickOfferTarget(target: BillingAccount) {
    const next = new URLSearchParams()
    for (const k of ['offer', 'plan', 'cycle', 'sku']) {
      const value = query.get(k)
      if (value) next.set(k, value)
    }
    if (target.ownerType === 'org') {
      navigate(`${orgPath(target.ownerId, 'billing')}?${next.toString()}`)
    } else {
      next.set('account', target.id)
      navigate(`${ROUTES.billing}?${next.toString()}`)
    }
  }

  return (
    <div className="ws-page">
      <RequestState
        error={accounts.error}
        pending={!accounts.data && accounts.pending}
        retry={accounts.reload}
      />

      {needsOfferAccountPicker && accounts.data && (
        <>
          <header className="ws-header">
            <div className="ws-header-copy">
              <span className="ws-eyebrow">{vi ? 'Chọn không gian áp dụng' : 'Select billing scope'}</span>
              <h1>{vi ? 'Áp dụng gói cho tài khoản nào?' : 'Choose which account to upgrade'}</h1>
              <p>
                {vi
                  ? 'Chọn tài khoản Cá nhân hoặc một trong các Tổ chức bạn quản trị để xem giá và hạn mức tương ứng.'
                  : 'Pick your Personal account or one of your Organizations to review tailored pricing and quotas.'}
              </p>
            </div>
          </header>

          <div className="ws-org-grid">
            {accounts.data.items
              .filter((a) => a.canManage)
              .map((a) => (
                <button
                  key={a.id}
                  type="button"
                  className="ws-org-card"
                  onClick={() => pickOfferTarget(a)}
                >
                  <div className="ws-org-card-top">
                    <div className="ws-org-card-id">
                      <span className="ws-org-card-avatar" aria-hidden="true">
                        {a.ownerType === 'org' ? <IconBuilding size={18} /> : <IconUser size={18} />}
                      </span>
                      <div>
                        <div className="ws-org-card-title">{a.displayName}</div>
                        <div className="ws-org-card-slug">
                          {a.ownerType === 'org'
                            ? vi
                              ? 'Cổng Tổ chức'
                              : 'Organization Portal'
                            : vi
                              ? 'Cổng Cá nhân'
                              : 'Personal Portal'}
                        </div>
                      </div>
                    </div>
                    <IconArrowUpRight size={16} className="db-nav-icon" />
                  </div>
                </button>
              ))}
          </div>
        </>
      )}

      {!needsOfferAccountPicker && !legacyOrgAccount && !account && accounts.data && (
        <div className="workspace-empty">
          {vi
            ? 'Bạn không có quyền xem tài khoản thanh toán trong không gian này.'
            : 'You do not have access to a billing account in this scope.'}
        </div>
      )}

      {account && !legacyOrgAccount && (
        <BillingWorkspace
          key={account.id + location.pathname}
          account={account}
          orgId={orgId}
          walletView={walletView}
        />
      )}
    </div>
  )
}

function BillingWorkspace({
  account,
  orgId,
  walletView,
}: {
  account: BillingAccount
  orgId?: string
  walletView: boolean
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { location, navigate } = useRouter()
  const hub = useNotificationHub()
  const [version, setVersion] = useState(0)
  const changed = () => setVersion((v) => v + 1)
  const revision = version + hub.revision
  const params = new URLSearchParams(location.search)

  const base = '/billing/accounts/' + encodeURIComponent(account.id)
  const billingRoute = orgId ? orgPath(orgId, 'billing') : ROUTES.billing
  const walletRoute = orgId ? orgPath(orgId, 'wallet') : ROUTES.wallet
  const currentBasePath = walletView ? walletRoute : billingRoute

  const sub = useApiResource<{ subscription: Subscription }>(base + '/subscription', revision)
  const wallet = useApiResource<Wallet>(base + '/wallet', revision)
  const catalog = useApiResource<Catalog>('/public/plans')
  const usage = useApiResource<Usage>(walletView ? null : base + '/usage', revision)
  const caseId = params.get('case')
  const review = useApiResource<Review>(
    caseId ? base + '/review-cases/' + encodeURIComponent(caseId) : null,
    revision,
  )

  const subscription = sub.data?.subscription
  const sku = params.get('sku')
  const targetPlan = params.get('plan')
  const targetCycle = params.get('cycle') === 'yearly' ? 'yearly' : 'monthly'
  const planOffer = params.get('offer') === 'plan' && !!targetPlan
  const scheduledPlan = subscription?.scheduledChange?.targetPlanCode ?? subscription?.planCode
  const scheduledCycle = subscription?.scheduledChange?.targetBillingCycle ?? subscription?.billingCycle
  const isRenewal =
    planOffer &&
    !subscription?.pendingRenewal &&
    targetPlan === scheduledPlan &&
    targetCycle === scheduledCycle
  const prepaid = subscription?.pendingRenewal
  const alreadyPrepaid =
    planOffer && !!prepaid && prepaid.planCode === targetPlan && prepaid.billingCycle === targetCycle
  const isUpgrade =
    subscription?.planCode === 'pro' && subscription.status === 'active' && targetPlan === 'business'
  const offerKind = alreadyPrepaid
    ? ''
    : subscription?.planCode === 'free' || subscription?.status === 'cancelled'
      ? 'subscription_new'
      : isRenewal
        ? 'subscription_renewal'
        : isUpgrade
          ? 'subscription_upgrade'
          : ''
  const initial = planOffer
    ? offerKind
    : params.get('offer') === 'addon'
      ? 'quota_addon'
      : (params.get('kind') ?? (walletView ? 'wallet_topup' : ''))
  const basePlan = prepaid?.planCode ?? subscription?.planCode
  const canScheduleOffer = targetPlan === basePlan || (basePlan === 'business' && targetPlan === 'pro')
  const manageSchedule = planOffer && !!subscription && !offerKind && !alreadyPrepaid && canScheduleOffer
  const unavailableOffer = planOffer && !!subscription && !offerKind && !manageSchedule && !alreadyPrepaid

  // Determine clean active tab
  const urlTab = params.get('tab')
  const hasOrderFocus = Boolean(params.get('order') || params.get('refund') || params.get('case'))
  const hasCheckoutFocus = Boolean(
    !hasOrderFocus &&
      !manageSchedule &&
      !alreadyPrepaid &&
      !unavailableOffer &&
      (params.get('offer') || params.get('kind')),
  )

  const [billingTab, setBillingTab] = useState<'overview' | 'checkout' | 'orders'>(() => {
    if (urlTab === 'checkout' || hasCheckoutFocus) return 'checkout'
    if (urlTab === 'orders' || hasOrderFocus) return 'orders'
    return 'overview'
  })

  const [walletTab, setWalletTab] = useState<'withdraw' | 'banks' | 'ledger'>(() => {
    if (urlTab === 'banks') return 'banks'
    if (urlTab === 'ledger' || params.get('refund')) return 'ledger'
    return 'withdraw'
  })

  const [topupOpen, setTopupOpen] = useState(() => walletView && params.get('kind') === 'wallet_topup')

  useEffect(() => {
    if (hasOrderFocus) setBillingTab('orders')
    else if (hasCheckoutFocus) setBillingTab('checkout')
  }, [hasOrderFocus, hasCheckoutFocus])

  const scopeBadge =
    account.ownerType === 'org'
      ? `${vi ? 'Tổ chức' : 'Organization'} · ${account.displayName}`
      : `${vi ? 'Cá nhân' : 'Personal'} · ${account.displayName}`

  return (
    <>
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{scopeBadge}</span>
          <h1>
            {walletView
              ? vi
                ? 'Ví & rút tiền'
                : 'Wallet & withdrawals'
              : vi
                ? 'Gói dịch vụ & hạn mức'
                : 'Plans & quotas'}
          </h1>
          <p>
            {walletView
              ? vi
                ? 'Theo dõi số dư khả dụng, nạp ví qua VietQR, quản lý tài khoản thụ hưởng và lịch sử sổ cái.'
                : 'Manage available funds, VietQR top-ups, verified beneficiary accounts, and double-entry ledger.'
              : vi
                ? 'Kiểm soát gói đăng ký, hạn mức sử dụng, nâng cấp gói và lịch sử biên nhận.'
                : 'Monitor subscription status, quota usage, upgrades, and official receipts.'}
          </p>
        </div>
        <div className="ws-actions">
          {walletView ? (
            <>
              {account.canManage && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => setTopupOpen((v) => !v)}
                >
                  <IconCreditCard size={14} />
                  <span>{topupOpen ? (vi ? 'Ẩn nạp ví' : 'Close top-up') : vi ? 'Nạp tiền vào ví' : 'Top up wallet'}</span>
                </button>
              )}
              <Link className="btn btn--secondary btn--sm" to={billingRoute}>
                <IconLayers size={14} />
                <span>{vi ? 'Gói & hạn mức' : 'Plans & quotas'}</span>
              </Link>
            </>
          ) : (
            <>
              {account.canManage && billingTab !== 'checkout' && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => setBillingTab('checkout')}
                >
                  <IconCreditCard size={14} />
                  <span>{vi ? 'Nâng cấp / Mua thêm' : 'Upgrade / Buy quota'}</span>
                </button>
              )}
              <Link className="btn btn--secondary btn--sm" to={walletRoute}>
                <IconWallet size={14} />
                <span>{vi ? 'Mở ví & rút tiền' : 'Open wallet'}</span>
              </Link>
            </>
          )}
        </div>
      </header>

      {[wallet, sub, catalog, ...(walletView ? [] : [usage])].map((r, i) => (
        <RequestState key={i} error={r.error} pending={!r.data && r.pending} retry={r.reload} />
      ))}

      {review.data && (
        <div className="ws-callout ws-callout--warning">
          <div className="workspace-title">
            <div>
              <strong>
                {vi ? 'Hồ sơ tra soát thanh toán' : 'Payment review case'} · {review.data.caseCode}
              </strong>
              <div>
                {money(review.data.amountVnd, locale)} · {billingStatus(review.data.status, locale)} ·{' '}
                {review.data.reason}
              </div>
            </div>
            <div className="ws-actions">
              {review.data.orderId && (
                <Link
                  className="btn btn--secondary btn--sm"
                  to={`${currentBasePath}?order=${encodeURIComponent(review.data.orderId)}`}
                >
                  {vi ? 'Xem đơn hàng' : 'View order'}
                </Link>
              )}
              {review.data.refundId && (
                <Link
                  className="btn btn--secondary btn--sm"
                  to={`${currentBasePath}?refund=${encodeURIComponent(review.data.refundId)}`}
                >
                  {vi ? 'Xem hoàn tiền' : 'View refund'}
                </Link>
              )}
              <Link className="btn btn--secondary btn--sm" to="/contact">
                {vi ? 'Liên hệ hỗ trợ' : 'Contact support'}
              </Link>
            </div>
          </div>
        </div>
      )}

      {/* ============ WALLET VIEW ============ */}
      {walletView && wallet.data && (
        <>
          <div className="ws-kpi-grid">
            <div className="ws-kpi">
              <div className="ws-kpi-top">
                <span>{vi ? 'Số dư khả dụng' : 'Available balance'}</span>
                <IconWallet size={15} />
              </div>
              <div className="ws-kpi-value">{money(wallet.data.availableVnd, locale)}</div>
              <div className="ws-kpi-sub">
                {wallet.data.frozen
                  ? vi
                    ? 'Đang đóng băng đối soát'
                    : 'Frozen for audit'
                  : vi
                    ? 'Sẵn sàng thanh toán gói'
                    : 'Ready for checkout'}
              </div>
            </div>

            <div className="ws-kpi">
              <div className="ws-kpi-top">
                <span>{vi ? 'Đang tạm giữ' : 'On hold'}</span>
                <IconCreditCard size={15} />
              </div>
              <div className="ws-kpi-value">{money(wallet.data.heldVnd, locale)}</div>
              <div className="ws-kpi-sub">{vi ? 'Giữ cho đơn/lệnh rút đang xử lý' : 'Held for active orders/payouts'}</div>
            </div>

            <div className="ws-kpi">
              <div className="ws-kpi-top">
                <span>{vi ? 'Có thể rút về ngân hàng' : 'Withdrawable'}</span>
                <IconBank size={15} />
              </div>
              <div className="ws-kpi-value">{money(wallet.data.withdrawableVnd, locale)}</div>
              <div className="ws-kpi-sub">{vi ? 'Rút về tài khoản đã xác minh' : 'To verified bank account'}</div>
            </div>

            <div className="ws-kpi">
              <div className="ws-kpi-top">
                <span>{vi ? 'Đang chờ hoàn tiền' : 'Pending refunds'}</span>
                <IconFileText size={15} />
              </div>
              <div className="ws-kpi-value">{money(wallet.data.pendingRefundVnd, locale)}</div>
              <div className="ws-kpi-sub">{vi ? 'Các hồ sơ hoàn đang xử lý' : 'Refund cases in progress'}</div>
            </div>
          </div>

          {topupOpen && account.canManage && catalog.data && subscription && (
            <Checkout
              key="wallet-topup"
              account={account}
              catalog={catalog.data}
              subscription={subscription}
              wallet={wallet.data}
              initial="wallet_topup"
              sku={null}
              targetPlan={null}
              targetCycle="monthly"
              onOrder={(order) => {
                changed()
                setTopupOpen(false)
                navigate(`${billingRoute}?order=${encodeURIComponent(order.id)}`)
              }}
            />
          )}

          <div className="ws-tabs" role="tablist" aria-label={vi ? 'Mục ví' : 'Wallet sections'}>
            <button
              type="button"
              role="tab"
              aria-selected={walletTab === 'withdraw'}
              className={walletTab === 'withdraw' ? 'ws-tab ws-tab--active' : 'ws-tab'}
              onClick={() => setWalletTab('withdraw')}
            >
              <IconWallet size={14} />
              <span>{vi ? 'Rút tiền' : 'Withdrawals'}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={walletTab === 'banks'}
              className={walletTab === 'banks' ? 'ws-tab ws-tab--active' : 'ws-tab'}
              onClick={() => setWalletTab('banks')}
            >
              <IconBank size={14} />
              <span>{vi ? 'Tài khoản ngân hàng' : 'Bank accounts'}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={walletTab === 'ledger'}
              className={walletTab === 'ledger' ? 'ws-tab ws-tab--active' : 'ws-tab'}
              onClick={() => setWalletTab('ledger')}
            >
              <IconFileText size={14} />
              <span>{vi ? 'Sổ cái & hoàn tiền' : 'Ledger & refunds'}</span>
            </button>
          </div>

          <WalletTools
            base={base}
            account={account}
            wallet={wallet.data}
            walletView
            viewPath={walletRoute}
            revision={revision}
            changed={changed}
            orderId={params.get('order')}
            activeTab={walletTab}
          />
        </>
      )}

      {/* ============ BILLING VIEW ============ */}
      {!walletView && (
        <>
          <div className="ws-tabs" role="tablist" aria-label={vi ? 'Mục thanh toán' : 'Billing sections'}>
            <button
              type="button"
              role="tab"
              aria-selected={billingTab === 'overview'}
              className={billingTab === 'overview' ? 'ws-tab ws-tab--active' : 'ws-tab'}
              onClick={() => setBillingTab('overview')}
            >
              <IconLayers size={14} />
              <span>{vi ? 'Tổng quan & Hạn mức' : 'Overview & Quotas'}</span>
            </button>
            {account.canManage && (
              <button
                type="button"
                role="tab"
                aria-selected={billingTab === 'checkout'}
                className={billingTab === 'checkout' ? 'ws-tab ws-tab--active' : 'ws-tab'}
                onClick={() => setBillingTab('checkout')}
              >
                <IconCreditCard size={14} />
                <span>{vi ? 'Thanh toán & Nâng cấp' : 'Checkout & Upgrade'}</span>
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={billingTab === 'orders'}
              className={billingTab === 'orders' ? 'ws-tab ws-tab--active' : 'ws-tab'}
              onClick={() => setBillingTab('orders')}
            >
              <IconFileText size={14} />
              <span>{vi ? 'Đơn hàng & Hoàn tiền' : 'Orders & Refunds'}</span>
            </button>
          </div>

          {billingTab === 'overview' && (
            <>
              {subscription && (
                <section className="panel">
                  <div className="panel-header">
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Gói dịch vụ hiện tại' : 'Current subscription'} ·{' '}
                        {subscription.planCode.toUpperCase()}
                      </h2>
                      <p className="panel-subtitle">
                        {billingStatus(subscription.status, locale)}
                        {subscription.billingCycle &&
                          ` · ${
                            subscription.billingCycle === 'yearly'
                              ? vi
                                ? 'Chu kỳ hàng năm'
                                : 'Yearly billing'
                              : vi
                                ? 'Chu kỳ hàng tháng'
                                : 'Monthly billing'
                          }`}
                        {subscription.currentPeriodEnd &&
                          ` · ${vi ? 'Đến ' : 'Through '}${billingTime(subscription.currentPeriodEnd, locale)}`}
                      </p>
                    </div>
                    <div className="ws-actions">
                      <span
                        className={
                          subscription.status === 'active'
                            ? 'badge badge--success'
                            : subscription.status === 'past_due'
                              ? 'badge badge--danger'
                              : 'badge'
                        }
                      >
                        {billingStatus(subscription.status, locale)}
                      </span>
                      {wallet.data && (
                        <Link className="badge" to={walletRoute}>
                          {vi ? 'Ví: ' : 'Wallet: '}
                          {money(wallet.data.availableVnd, locale)}
                        </Link>
                      )}
                    </div>
                  </div>

                  {(subscription.gracePeriodEnd || prepaid || subscription.scheduledChange) && (
                    <div className="panel-body workspace-stack">
                      {subscription.gracePeriodEnd && (
                        <div className="ws-callout ws-callout--danger">
                          <strong>{vi ? 'Đang trong thời gian ân hạn: ' : 'Grace period active: '}</strong>
                          {vi ? 'Hết hạn lúc ' : 'Ends '}
                          {billingTime(subscription.gracePeriodEnd, locale)}
                        </div>
                      )}
                      {prepaid && (
                        <div className="ws-callout ws-callout--success">
                          <strong>{vi ? 'Đã thanh toán trước kỳ kế tiếp: ' : 'Next period prepaid: '}</strong>
                          {prepaid.planCode.toUpperCase()} · {billingTime(prepaid.periodStart, locale)} ·{' '}
                          <Link to={`${billingRoute}?order=${encodeURIComponent(prepaid.orderId)}`}>
                            {vi ? 'Xem biên nhận' : 'View order'}
                          </Link>
                        </div>
                      )}
                      {subscription.scheduledChange && (
                        <div className="ws-callout ws-callout--warning">
                          <strong>{vi ? 'Đã lên lịch thay đổi cuối kỳ: ' : 'Scheduled period-end change: '}</strong>
                          {(subscription.scheduledChange.targetPlanCode ?? 'free').toUpperCase()} ·{' '}
                          {billingTime(subscription.scheduledChange.effectiveAt, locale)}
                        </div>
                      )}
                    </div>
                  )}
                </section>
              )}

              {usage.data && (
                <QuotaUsage usage={usage.data} accountId={account.id} revision={revision} />
              )}

              {account.canManage && subscription?.currentPeriodEnd && catalog.data && (
                <SubscriptionSettings
                  key={JSON.stringify([manageSchedule, targetPlan, targetCycle])}
                  base={base}
                  sub={subscription}
                  catalog={catalog.data}
                  changed={changed}
                  selectedPlan={manageSchedule ? targetPlan : null}
                  selectedCycle={targetCycle}
                />
              )}
            </>
          )}

          {billingTab === 'checkout' && (
            <>
              {unavailableOffer && (
                <div className="ws-callout ws-callout--warning">
                  {vi
                    ? 'Tài khoản chưa thể chuyển trực tiếp sang gói này. '
                    : 'This plan transition is unavailable for this account. '}
                  <Link to="/contact">{vi ? 'Liên hệ hỗ trợ' : 'Contact support'}</Link>
                </div>
              )}
              {planOffer &&
                initial === 'subscription_upgrade' &&
                subscription?.billingCycle !== targetCycle && (
                  <div className="ws-callout">
                    {vi
                      ? 'Nâng cấp giữa kỳ áp dụng theo chu kỳ hiện tại. Bạn có thể lên lịch đổi chu kỳ vào cuối kỳ.'
                      : 'Mid-period upgrades follow your current billing cycle. Schedule a cycle switch for next period.'}
                  </div>
                )}
              {account.canManage && catalog.data && subscription && wallet.data && (
                <Checkout
                  key={JSON.stringify([initial, sku, targetPlan, targetCycle])}
                  account={account}
                  catalog={catalog.data}
                  subscription={subscription}
                  wallet={wallet.data}
                  initial={initial}
                  sku={sku}
                  targetPlan={targetPlan}
                  targetCycle={targetCycle}
                  onOrder={(order) => {
                    changed()
                    setBillingTab('orders')
                    navigate(`${billingRoute}?order=${encodeURIComponent(order.id)}`)
                  }}
                />
              )}
            </>
          )}

          {billingTab === 'orders' && (
            <>
              <OrderHistory
                base={base}
                pagePath={billingRoute}
                orderId={params.get('order')}
                revision={revision}
                canManage={account.canManage}
                changed={changed}
              />
              {wallet.data && (
                <WalletTools
                  base={base}
                  account={account}
                  wallet={wallet.data}
                  walletView={false}
                  viewPath={billingRoute}
                  revision={revision}
                  changed={changed}
                  orderId={params.get('order')}
                />
              )}
            </>
          )}
        </>
      )}
    </>
  )
}
