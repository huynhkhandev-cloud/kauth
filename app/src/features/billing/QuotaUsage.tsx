import { useState } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { IconArrowRight, IconSparkles } from '@/shared/ui/Icons.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { billingTime, quotaLabel } from './labels.ts'
import { money, type LocalText } from './types.ts'

export interface Usage {
  enforcementMode: string
  buckets: {
    bucket: string
    capacity: number
    consumed: number
    available: number
    reserved: number
    planBase: number
    contractOverride: number | null
    legacyFloor: number
    activeAddonUnits: number
    level: string
    resetAt: string | null
  }[]
  activeAddons: {
    id: string
    sku: string
    bucket: string
    totalUnits: number
    consumedUnits: number
    refundedUnits: number
    expiresAt: string
  }[]
}

interface Offer {
  kind: string
  label: LocalText
  units?: number
  priceVnd?: number
  durationKind?: string
  actionPath?: string
}

function isSafeOfferPath(path?: string): path is string {
  return Boolean(
    path &&
      (path === '/contact' ||
        path.startsWith('/account/billing?') ||
        /^\/orgs\/[A-Za-z0-9._:-]+\/billing(?:\?|$)/.test(path)),
  )
}

export function QuotaOffers({
  accountId,
  bucket,
  revision = 0,
  defaultOpen = false,
}: {
  accountId: string
  bucket: string
  revision?: number
  defaultOpen?: boolean
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const [open, setOpen] = useState(defaultOpen)
  const offers = useApiResource<{ items: Offer[] }>(
    open
      ? '/billing/accounts/' +
          encodeURIComponent(accountId) +
          '/usage/' +
          encodeURIComponent(bucket) +
          '/offers'
      : null,
    revision,
  )

  if (!open) {
    return (
      <div>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => setOpen(true)}
        >
          <IconSparkles size={13} />
          <span>{vi ? 'Xem lựa chọn tăng hạn mức' : 'View upgrade & add-on options'}</span>
        </button>
      </div>
    )
  }

  return (
    <div className="ws-quota-offers">
      <div className="workspace-title">
        <strong>{vi ? 'Lựa chọn tăng hạn mức' : 'Options to expand quota'}</strong>
        <button
          type="button"
          className="btn btn--ghost btn--sm"
          onClick={() => setOpen(false)}
        >
          {vi ? 'Thu gọn' : 'Hide'}
        </button>
      </div>
      <RequestState error={offers.error} pending={offers.pending && !offers.data} retry={offers.reload} />
      {offers.data?.items.map((offer) => (
        <div key={offer.kind + (offer.units ?? '')} className="workspace-row">
          <div>
            <strong>{offer.label[locale]}</strong>
            <small>
              {offer.units != null && '+' + offer.units.toLocaleString(locale) + ' ' + quotaLabel(bucket, locale) + ' · '}
              {offer.priceVnd != null && money(offer.priceVnd, locale)}
              {offer.durationKind === 'days_30' && (vi ? ' · 30 ngày' : ' · 30 days')}
              {offer.durationKind === 'current_utc_month' &&
                (vi ? ' · đến cuối tháng UTC' : ' · until UTC month-end')}
              {offer.kind === 'upgrade' &&
                (vi ? ' / tháng · giá cuối cùng tính khi báo giá' : ' / month · exact quote on review')}
            </small>
          </div>
          {isSafeOfferPath(offer.actionPath) && (
            <Link className="btn btn--primary btn--sm" to={offer.actionPath}>
              <span>
                {offer.kind === 'contact_sales'
                  ? vi
                    ? 'Liên hệ'
                    : 'Contact sales'
                  : vi
                    ? 'Xem báo giá'
                    : 'Review quote'}
              </span>
              <IconArrowRight size={13} />
            </Link>
          )}
        </div>
      ))}
      {offers.data && !offers.data.items.length && (
        <Link className="btn btn--secondary btn--sm" to="/contact">
          {vi ? 'Liên hệ hỗ trợ về hạn mức' : 'Contact support about quotas'}
        </Link>
      )}
    </div>
  )
}

function levelBadge(level: string, vi: boolean): { text: string; cls: string } | null {
  switch (level) {
    case 'warn_80':
      return { text: vi ? '≥ 80% đã dùng' : '80%+ used', cls: 'badge badge--warning' }
    case 'warn_95':
      return { text: vi ? '≥ 95% sắp hết' : '95%+ critical', cls: 'badge badge--danger' }
    case 'exhausted':
      return { text: vi ? 'Đã hết hạn mức' : 'Exhausted', cls: 'badge badge--danger' }
    case 'unavailable':
      return { text: vi ? 'Ngoài gói hiện tại' : 'Not in plan', cls: 'badge' }
    default:
      return null
  }
}

export function QuotaUsage({
  usage,
  accountId,
  revision,
}: {
  usage: Usage
  accountId: string
  revision: number
}) {
  const { locale } = useI18n()
  const vi = locale === 'vi'

  return (
    <section className="panel">
      <div className="panel-header">
        <div>
          <h2 className="panel-title">{vi ? 'Hạn mức sử dụng (Quotas)' : 'Quota usage'}</h2>
          <p className="panel-subtitle">
            {vi
              ? 'Theo dõi công suất tiêu thụ theo gói hiện tại và gói mua thêm còn hiệu lực.'
              : 'Real-time consumption across your current plan base and active add-ons.'}
          </p>
        </div>
        <span className="badge mono">{usage.enforcementMode}</span>
      </div>

      <div className="panel-body workspace-stack">
        <div className="ws-quota-list">
          {usage.buckets.map((b) => {
            const used = b.consumed + b.reserved
            const pct = b.capacity > 0 ? Math.min(100, Math.round((used / b.capacity) * 100)) : 0
            const badge = levelBadge(b.level, vi)
            return (
              <div className="ws-quota-item" key={b.bucket}>
                <div className="ws-quota-head">
                  <div className="ws-actions">
                    <span className="ws-quota-title">{quotaLabel(b.bucket, locale)}</span>
                    {badge && <span className={badge.cls}>{badge.text}</span>}
                  </div>
                  <span className="ws-quota-nums">
                    <strong>{b.consumed.toLocaleString(locale)}</strong> / {b.capacity.toLocaleString(locale)}
                    {b.capacity > 0 && ` (${pct}%)`}
                  </span>
                </div>

                {b.capacity > 0 && (
                  <progress
                    className="ws-progress"
                    max={100}
                    value={pct}
                    data-level={b.level}
                    aria-label={quotaLabel(b.bucket, locale)}
                  />
                )}

                <div className="ws-quota-meta">
                  <span>
                    {vi ? 'Khả dụng: ' : 'Available: '}
                    <strong>{b.available.toLocaleString(locale)}</strong>
                    {!!b.reserved &&
                      ` · ${vi ? 'Đang giữ: ' : 'Reserved: '}${b.reserved.toLocaleString(locale)}`}
                    {b.activeAddonUnits > 0 &&
                      ` · ${vi ? 'Từ add-on: +' : 'From add-ons: +'}${b.activeAddonUnits.toLocaleString(locale)}`}
                  </span>
                  {b.resetAt && (
                    <span>
                      {vi ? 'Đặt lại: ' : 'Resets: '}
                      {billingTime(b.resetAt, locale)}
                    </span>
                  )}
                </div>

                {b.level !== 'ok' && (
                  <QuotaOffers
                    accountId={accountId}
                    bucket={b.bucket}
                    revision={revision}
                    defaultOpen={b.level === 'exhausted'}
                  />
                )}
              </div>
            )
          })}
        </div>

        {usage.activeAddons.length > 0 && (
          <div className="workspace-stack">
            <h3>{vi ? 'Gói mua thêm còn hiệu lực' : 'Active quota add-ons'}</h3>
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>{vi ? 'Tài nguyên' : 'Resource'}</th>
                    <th>SKU</th>
                    <th>{vi ? 'Còn lại' : 'Remaining'}</th>
                    <th className="table-right">{vi ? 'Hết hạn' : 'Expires'}</th>
                  </tr>
                </thead>
                <tbody>
                  {usage.activeAddons.map((a) => {
                    const unused = Math.max(0, a.totalUnits - a.refundedUnits - a.consumedUnits)
                    return (
                      <tr key={a.id}>
                        <td className="dt-primary">{quotaLabel(a.bucket, locale)}</td>
                        <td><code className="mono">{a.sku}</code></td>
                        <td className="ws-amount">
                          {unused.toLocaleString(locale)} / {a.totalUnits.toLocaleString(locale)}
                        </td>
                        <td className="table-right dt-secondary">{billingTime(a.expiresAt, locale)}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}
