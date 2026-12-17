import { useMemo, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import { IconCheck, IconPower } from '@/shared/ui/Icons.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { billingTime } from './labels.ts'
import { money, type Catalog, type Subscription } from './types.ts'

export function SubscriptionSettings({
  base,
  sub,
  catalog,
  changed,
  selectedPlan,
  selectedCycle,
}: {
  base: string
  sub: Subscription
  catalog: Catalog
  changed: () => void
  selectedPlan: string | null
  selectedCycle: string
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const action = useFormAction()

  const canDowngrade = (sub.pendingRenewal?.planCode ?? sub.planCode) === 'business'
  const [change, setChange] = useState(
    selectedPlan ? (selectedPlan === 'pro' && canDowngrade ? 'downgrade' : 'cycle_switch') : 'cancel',
  )
  const plan = catalog.plans.find(
    (p) => p.code === (sub.scheduledChange?.targetPlanCode ?? sub.pendingRenewal?.planCode ?? sub.planCode),
  )
  const yearly =
    (sub.scheduledChange?.targetBillingCycle ?? sub.pendingRenewal?.billingCycle ?? sub.billingCycle) ===
    'yearly'
  const [nextCycle, setNextCycle] = useState(() =>
    selectedPlan
      ? selectedCycle
      : change === 'downgrade'
        ? sub.billingCycle ?? 'monthly'
        : yearly
          ? 'monthly'
          : 'yearly',
  )

  const renewPrice = yearly ? plan?.yearlyVnd : plan?.monthlyVnd
  const canApprove = renewPrice != null && renewPrice > 0 && plan?.code !== 'free'
  const effectiveAt = sub.pendingRenewal?.periodEnd ?? sub.currentPeriodEnd

  const changeOptions = useMemo(
    () => [
      { value: 'cancel', label: vi ? 'Hủy gia hạn (về Free cuối kỳ)' : 'Return to Free at period end' },
      ...(canDowngrade
        ? [{ value: 'downgrade', label: vi ? 'Hạ xuống gói Pro cuối kỳ' : 'Downgrade to Pro at period end' }]
        : []),
      { value: 'cycle_switch', label: vi ? 'Đổi chu kỳ thanh toán' : 'Switch billing cycle' },
      ...(sub.scheduledChange
        ? [{ value: 'clear_schedule', label: vi ? 'Xóa lịch thay đổi hiện tại' : 'Clear scheduled change' }]
        : []),
    ],
    [canDowngrade, sub.scheduledChange, vi],
  )

  const cycleOptions = useMemo(
    () => [
      { value: 'monthly', label: vi ? 'Hàng tháng' : 'Monthly' },
      { value: 'yearly', label: vi ? 'Hàng năm' : 'Yearly' },
    ],
    [vi],
  )

  function updateRenewal(enabled: boolean) {
    if (enabled && !canApprove) return
    void action.run(async () => {
      await apiRequest(base + '/subscription/renewal-preference', {
        method: 'PATCH',
        expectedUserId: session?.user.id,
        body: {
          expectedVersion: sub.version,
          autoRenewFromWallet: enabled,
          ...(enabled ? { approvedRenewalPriceVnd: renewPrice } : {}),
        },
      })
      changed()
    })
  }

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">
            {vi ? 'Cài đặt gia hạn & chuyển đổi gói' : 'Renewal & plan schedule'}
          </h2>
          <p className="panel-subtitle">
            {vi
              ? 'Cấu hình tự động trừ ví khi đến kỳ và lên lịch thay đổi gói cho kỳ tiếp theo.'
              : 'Configure automatic wallet renewal and schedule changes for the next billing cycle.'}
          </p>
        </div>
        <span className={sub.autoRenewFromWallet ? 'badge badge--success' : 'badge'}>
          {sub.autoRenewFromWallet
            ? vi
              ? 'Tự gia hạn: Bật'
              : 'Auto-renew: On'
            : vi
              ? 'Tự gia hạn: Tắt'
              : 'Auto-renew: Off'}
        </span>
      </div>

      <div className="panel-body workspace-stack">
        <RequestState error={action.error} destination="billing" />

        <div className="ws-grid-2">
          {/* Auto-renew card */}
          <div className="workspace-panel workspace-stack">
            <div>
              <strong>{vi ? 'Tự động gia hạn từ số dư ví' : 'Auto-renew from wallet'}</strong>
              <p className="hint">
                {sub.approvedRenewalPriceVnd !== null
                  ? `${vi ? 'Mức giá đã chấp thuận: ' : 'Approved renewal cap: '}${money(sub.approvedRenewalPriceVnd, locale)}`
                  : vi
                    ? 'Chỉ tự trừ ví khi giá gia hạn không vượt quá mức bạn đã xác nhận.'
                    : 'Only debits wallet automatically if renewal price stays within your approved cap.'}
              </p>
            </div>
            <div className="ws-actions">
              {(sub.autoRenewFromWallet || canApprove) && (
                <button
                  type="button"
                  className={sub.autoRenewFromWallet ? 'btn btn--secondary btn--sm' : 'btn btn--primary btn--sm'}
                  disabled={action.busy}
                  onClick={() => updateRenewal(!sub.autoRenewFromWallet)}
                >
                  <IconPower size={13} />
                  <span>
                    {sub.autoRenewFromWallet
                      ? vi
                        ? 'Tắt tự gia hạn'
                        : 'Disable auto-renew'
                      : (vi ? 'Bật tự gia hạn · ' : 'Enable auto-renew · ') + money(renewPrice!, locale)}
                  </span>
                </button>
              )}
              {sub.autoRenewFromWallet && canApprove && (sub.approvedRenewalPriceVnd ?? 0) < renewPrice && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={action.busy}
                  onClick={() => updateRenewal(true)}
                >
                  <IconCheck size={13} />
                  <span>
                    {(vi ? 'Chấp thuận giá mới ' : 'Approve new price ') + money(renewPrice, locale)}
                  </span>
                </button>
              )}
            </div>
          </div>

          {/* Schedule change form */}
          <div className="workspace-panel">
            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault()
                void action.run(async () => {
                  await apiRequest(base + '/subscription/schedule-change', {
                    method: 'POST',
                    expectedUserId: session?.user.id,
                    body: {
                      action: change,
                      expectedVersion: sub.version,
                      ...(change === 'downgrade' ? { targetPlanCode: 'pro' } : {}),
                      ...(['cycle_switch', 'downgrade'].includes(change)
                        ? { targetBillingCycle: nextCycle }
                        : {}),
                    },
                  })
                  changed()
                })
              }}
            >
              <div className="ws-field">
                <span>{vi ? 'Thay đổi vào cuối kỳ' : 'Scheduled change at period end'}</span>
                <SelectField
                  value={change}
                  options={changeOptions}
                  disabled={action.busy}
                  onChange={(val) => {
                    setChange(val)
                    if (val === 'downgrade') setNextCycle(sub.billingCycle ?? 'monthly')
                    if (val === 'cycle_switch') setNextCycle(yearly ? 'monthly' : 'yearly')
                  }}
                />
              </div>

              {['cycle_switch', 'downgrade'].includes(change) && (
                <div className="ws-field">
                  <span>{vi ? 'Chu kỳ mới' : 'New billing cycle'}</span>
                  <SelectField
                    value={nextCycle}
                    options={cycleOptions}
                    disabled={action.busy}
                    onChange={(v) => setNextCycle(v)}
                  />
                </div>
              )}

              {effectiveAt && change !== 'clear_schedule' && (
                <small className="hint">
                  {vi ? 'Hiệu lực từ: ' : 'Takes effect: '}
                  {billingTime(effectiveAt, locale)}
                </small>
              )}

              <div>
                <button type="submit" className="btn btn--secondary btn--sm" disabled={action.busy}>
                  <IconCheck size={13} />
                  <span>{vi ? 'Xác nhận lịch thay đổi' : 'Confirm schedule'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      </div>
    </section>
  )
}
