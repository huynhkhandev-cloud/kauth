import { useState } from 'react'
import { cycleLabel, quotaLabel } from '@/features/billing/labels.ts'
import { money, type Catalog } from '@/features/billing/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { IconArrowRight } from '@/shared/ui/Icons.tsx'

export function PricingCatalog({ catalog }: { catalog: Catalog }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const [cycle, setCycle] = useState<'monthly' | 'yearly'>('monthly')

  const maxSavingsPct = catalog.plans.reduce((best, plan) => {
    if (!plan.monthlyVnd || !plan.yearlyVnd || plan.monthlyVnd <= 0) return best
    const pct = Math.round((1 - plan.yearlyVnd / (plan.monthlyVnd * 12)) * 100)
    return pct > best ? pct : best
  }, 0)

  return (
    <div className="workspace-stack">
      <div className="pricing-header">
        <div className="pricing-toggle" role="tablist" aria-label={vi ? 'Kỳ thanh toán' : 'Billing cycle'}>
          <button
            type="button"
            role="tab"
            aria-selected={cycle === 'monthly'}
            className={cycle === 'monthly' ? 'pricing-toggle-btn pricing-toggle-btn--active' : 'pricing-toggle-btn'}
            onClick={() => setCycle('monthly')}
          >
            {cycleLabel('monthly', locale)}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={cycle === 'yearly'}
            className={cycle === 'yearly' ? 'pricing-toggle-btn pricing-toggle-btn--active' : 'pricing-toggle-btn'}
            onClick={() => setCycle('yearly')}
          >
            <span>{cycleLabel('yearly', locale)}</span>
            {maxSavingsPct > 0 && (
              <span className="badge badge--success">
                -{maxSavingsPct}%
              </span>
            )}
          </button>
        </div>

        <span className="hint">
          {vi
            ? 'Áp dụng cho cả Cổng Cá nhân và Cổng Tổ chức · Thanh toán VietQR hoặc Ví'
            : 'Available for both Personal & Organization portals · VietQR or Wallet checkout'}
        </span>
      </div>

      <div className="info-prices">
        {catalog.plans.map((plan) => {
          const price = cycle === 'monthly' ? plan.monthlyVnd : plan.yearlyVnd
          const featured = plan.code === 'business'
          return (
            <section
              key={plan.code}
              className={featured ? 'price-card price-card--featured' : 'price-card'}
            >
              <div className="price-card-top">
                <h2>{plan.name[locale]}</h2>
                {featured && (
                  <span className="badge badge--success">{vi ? 'Khuyên dùng' : 'Popular'}</span>
                )}
              </div>
              <p className="price-card-desc">{plan.description[locale]}</p>

              <div className="price-amount">
                {plan.contactSalesOnly ? (
                  <strong>{vi ? 'Tùy chỉnh' : 'Custom'}</strong>
                ) : price !== null ? (
                  <>
                    <strong>{money(price, locale)}</strong>
                    <span>
                      / {cycle === 'yearly' ? (vi ? 'năm' : 'year') : vi ? 'tháng' : 'month'}
                    </span>
                  </>
                ) : (
                  <strong>—</strong>
                )}
              </div>

              <dl className="price-quotas">
                {Object.entries(plan.quotas).map(([bucket, limit]) => (
                  <div key={bucket}>
                    <dt>{quotaLabel(bucket, locale)}</dt>
                    <dd>{limit.toLocaleString(locale)}</dd>
                  </div>
                ))}
              </dl>

              {plan.contactSalesOnly ? (
                <Link className="btn btn--secondary btn--full" to="/contact">
                  <span>{vi ? 'Liên hệ Enterprise' : 'Contact sales'}</span>
                  <IconArrowRight size={14} />
                </Link>
              ) : plan.code === 'free' ? (
                <Link className="btn btn--secondary btn--full" to="/account/applications">
                  <span>{vi ? 'Bắt đầu miễn phí' : 'Get started free'}</span>
                  <IconArrowRight size={14} />
                </Link>
              ) : (
                catalog.checkoutEnabled &&
                plan.publishedForCheckout &&
                price !== null && (
                  <Link
                    className={featured ? 'btn btn--primary btn--full' : 'btn btn--secondary btn--full'}
                    to={'/account/billing?' + new URLSearchParams({ offer: 'plan', plan: plan.code, cycle })}
                  >
                    <span>{(vi ? 'Chọn gói ' : 'Choose ') + plan.name[locale]}</span>
                    <IconArrowRight size={14} />
                  </Link>
                )
              )}
            </section>
          )
        })}
      </div>

      {catalog.addons.length > 0 && (
        <section className="workspace-stack">
          <div>
            <h2>{vi ? 'Gói mua thêm hạn mức (Quota Add-ons)' : 'Quota add-ons'}</h2>
            <p className="hint">
              {vi
                ? 'Mở rộng tức thì từng loại tài nguyên mà không cần đổi toàn bộ gói.'
                : 'Expand individual resource limits on demand without switching plans.'}
            </p>
          </div>
          <div className="info-addons-grid">
            {catalog.addons.map((addon) => (
              <div className="info-addon-card" key={addon.sku}>
                <div className="workspace-stack">
                  <div className="workspace-title">
                    <strong>{addon.name[locale]}</strong>
                    <span className="ws-amount">{money(addon.priceVnd, locale)}</span>
                  </div>
                  <div className="ws-pills">
                    <span className="badge badge--success">
                      +{addon.units.toLocaleString(locale)} {quotaLabel(addon.bucket, locale)}
                    </span>
                    <span className="badge">
                      {addon.durationKind === 'current_utc_month'
                        ? vi
                          ? 'Đến cuối tháng UTC'
                          : 'Until UTC month-end'
                        : vi
                          ? 'Hiệu lực 30 ngày'
                          : '30-day validity'}
                    </span>
                    {addon.requiresOrg && (
                      <span className="badge">{vi ? 'Chỉ Tổ chức' : 'Org only'}</span>
                    )}
                  </div>
                  <small className="hint">
                    {vi ? 'Áp dụng cho gói: ' : 'Eligible plans: '}
                    {addon.allowedPlans.map((p) => p.toUpperCase()).join(', ')}
                  </small>
                </div>
                {catalog.checkoutEnabled && (
                  <Link
                    className="btn btn--secondary btn--sm btn--full"
                    to={'/account/billing?' + new URLSearchParams({ offer: 'addon', sku: addon.sku })}
                  >
                    <span>{vi ? 'Chọn tài khoản mua' : 'Select account & buy'}</span>
                    <IconArrowRight size={13} />
                  </Link>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
