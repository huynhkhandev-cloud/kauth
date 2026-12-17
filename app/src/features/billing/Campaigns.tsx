import { useMemo, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import { IconCheck, IconEdit, IconPlus } from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatShortDate } from '@/shared/utils/format.ts'
import { financeBase } from './finance-workflows.ts'
import { BannerContent, type BannerView } from './PromotionBanner.tsx'
import { money, type LocalText } from './types.ts'

interface Coupon {
  id: string
  name: string
  codes: string[]
  discountType: string
  discountValue: number
  status: string
  startsAt: string
  endsAt: string
}

interface Banner {
  id: string
  placement: string
  status: string
  startsAt: string
  endsAt: string
  title: LocalText
  body: LocalText
  ctaLabel: LocalText
  ctaPath: string
  imageUrl?: string
  couponId?: string
  audiencePlans: string[]
  audienceLocales: string[]
  priority: number
  frequencyCapPerDay: number
}

function localDate(iso?: string) {
  if (!iso) return ''
  const d = new Date(iso)
  return new Date(d.getTime() - 60000 * d.getTimezoneOffset()).toISOString().slice(0, 19)
}

function Schedule({ from, until }: { from?: string; until?: string }) {
  const { locale } = useI18n()
  return (
    <div className="ws-grid-2">
      <label className="ws-field">
        <span>{locale === 'vi' ? 'Thời điểm bắt đầu' : 'Starts at'}</span>
        <input className="ws-input" name="startsAt" type="datetime-local" step="1" required defaultValue={localDate(from)} />
      </label>
      <label className="ws-field">
        <span>{locale === 'vi' ? 'Thời điểm kết thúc' : 'Ends at'}</span>
        <input className="ws-input" name="endsAt" type="datetime-local" step="1" required defaultValue={localDate(until)} />
      </label>
    </div>
  )
}

function Checks({
  name,
  title,
  options,
  initial,
}: {
  name: string
  title: string
  options: string[]
  initial: string[]
}) {
  return (
    <div className="ws-field">
      <span>{title}</span>
      <div className="ws-pills">
        {options.map((o) => (
          <label key={o} className="ws-check-card">
            <input type="checkbox" name={name} value={o} defaultChecked={initial.includes(o)} />
            <span className="mono">{o}</span>
          </label>
        ))}
      </div>
    </div>
  )
}

export function Campaigns() {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { hasPermission } = useSession()
  const coupons = useApiResource<{ items: Coupon[] }>(financeBase + '/coupons')
  const banners = useApiResource<{ items: Banner[] }>(financeBase + '/banners')
  const [editBanner, setEditBanner] = useState<string | null>(null)
  const [createCoupon, setCreateCoupon] = useState(false)

  const currentBanner = banners.data?.items.find((b) => b.id === editBanner)

  return (
    <div className="workspace-stack">
      {/* Coupons Panel */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Mã giảm giá (Coupons)' : 'Coupons'}</h2>
            <p className="panel-subtitle">
              {vi
                ? 'Áp dụng cho đơn đăng ký gói mới với giới hạn lượt dùng theo tài khoản và toàn hệ thống.'
                : 'Discount codes for new subscriptions with per-account and global redemption caps.'}
            </p>
          </div>
          {hasPermission('billing:catalog') && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => setCreateCoupon(true)}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Tạo mã giảm giá' : 'Create coupon'}</span>
            </button>
          )}
        </div>

        <RequestState error={coupons.error} pending={!coupons.data && coupons.pending} retry={coupons.reload} />

        {coupons.data && coupons.data.items.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              {vi ? 'Chưa có mã giảm giá nào.' : 'No coupons created yet.'}
            </div>
          </div>
        )}

        {coupons.data && coupons.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Chương trình' : 'Promotion'}</th>
                  <th>{vi ? 'Mã áp dụng' : 'Codes'}</th>
                  <th>{vi ? 'Mức giảm' : 'Discount'}</th>
                  <th>{vi ? 'Hiệu lực' : 'Window'}</th>
                  <th className="table-right">{vi ? 'Trạng thái' : 'Status'}</th>
                </tr>
              </thead>
              <tbody>
                {coupons.data.items.map((c) => (
                  <tr key={c.id}>
                    <td className="dt-primary">{c.name}</td>
                    <td>
                      <div className="ws-pills">
                        {c.codes.map((code) => (
                          <span key={code} className="badge mono">{code}</span>
                        ))}
                      </div>
                    </td>
                    <td className="ws-amount">
                      {c.discountType === 'fixed_vnd'
                        ? money(c.discountValue, locale)
                        : `${c.discountValue / 100}%`}
                    </td>
                    <td className="dt-secondary dt-nowrap">
                      {formatShortDate(c.startsAt, locale)} – {formatShortDate(c.endsAt, locale)}
                    </td>
                    <td className="table-right">
                      <span className={c.status === 'active' ? 'badge badge--success' : 'badge'}>
                        {c.status}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Banners Panel */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Chiến dịch banner' : 'Banner campaigns'}</h2>
            <p className="panel-subtitle">
              {vi
                ? 'Hiển thị thông điệp ưu đãi trên Trang chủ, Bảng giá hoặc Dashboard với kiểm soát tần suất.'
                : 'Targeted promotional banners for Home, Pricing, or Dashboard with daily frequency caps.'}
            </p>
          </div>
          {hasPermission('billing:banners') && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => setEditBanner('new')}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Tạo chiến dịch' : 'Create campaign'}</span>
            </button>
          )}
        </div>

        <RequestState error={banners.error} pending={!banners.data && banners.pending} retry={banners.reload} />

        {banners.data && banners.data.items.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              {vi ? 'Chưa có chiến dịch banner nào.' : 'No banner campaigns yet.'}
            </div>
          </div>
        )}

        {banners.data && banners.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Tiêu đề' : 'Title'}</th>
                  <th>{vi ? 'Vị trí' : 'Placement'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th>{vi ? 'Kết thúc' : 'Ends'}</th>
                  {hasPermission('billing:banners') && (
                    <th className="table-right">{vi ? 'Chỉnh sửa' : 'Edit'}</th>
                  )}
                </tr>
              </thead>
              <tbody>
                {banners.data.items.map((b) => (
                  <tr key={b.id}>
                    <td className="dt-primary">{b.title[locale]}</td>
                    <td><span className="badge mono">{b.placement}</span></td>
                    <td>
                      <span
                        className={
                          b.status === 'active'
                            ? 'badge badge--success'
                            : b.status === 'scheduled'
                              ? 'badge badge--warning'
                              : 'badge'
                        }
                      >
                        {b.status}
                      </span>
                    </td>
                    <td className="dt-secondary dt-nowrap">{formatShortDate(b.endsAt, locale)}</td>
                    {hasPermission('billing:banners') && (
                      <td className="table-right dt-nowrap">
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={() => setEditBanner(b.id)}
                        >
                          <IconEdit size={13} />
                          <span>{vi ? 'Chỉnh sửa' : 'Edit'}</span>
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Create Coupon Modal */}
      <ModalDialog
        open={createCoupon && hasPermission('billing:catalog')}
        wide
        title={vi ? 'Tạo mã giảm giá mới' : 'Create new coupon'}
        onClose={() => setCreateCoupon(false)}
      >
        <CouponForm
          cancel={() => setCreateCoupon(false)}
          done={() => {
            setCreateCoupon(false)
            coupons.reload()
          }}
        />
      </ModalDialog>

      {/* Create / Edit Banner Modal */}
      <ModalDialog
        open={Boolean(editBanner) && hasPermission('billing:banners')}
        wide
        title={
          currentBanner
            ? vi
              ? `Chỉnh sửa chiến dịch — ${currentBanner.title[locale]}`
              : `Edit campaign — ${currentBanner.title[locale]}`
            : vi
              ? 'Tạo chiến dịch banner mới'
              : 'Create banner campaign'
        }
        onClose={() => setEditBanner(null)}
      >
        {(editBanner === 'new' || currentBanner) && (
          <BannerForm
            key={editBanner}
            banner={currentBanner}
            coupons={coupons.data?.items ?? []}
            cancel={() => setEditBanner(null)}
            done={() => {
              setEditBanner(null)
              banners.reload()
            }}
          />
        )}
      </ModalDialog>
    </div>
  )
}

function CouponForm({ done, cancel }: { done: () => void; cancel: () => void }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const task = useFormAction()
  const [type, setType] = useState('percent_bps')
  const [formError, setFormError] = useState('')

  const typeOptions = useMemo(
    () => [
      { value: 'percent_bps', label: vi ? 'Giảm theo phần trăm (%)' : 'Percentage (%)' },
      { value: 'fixed_vnd', label: vi ? 'Giảm số tiền cố định (VND)' : 'Fixed amount (VND)' },
    ],
    [vi],
  )

  return (
    <form
      className="form-stack"
      onSubmit={(e) => {
        e.preventDefault()
        setFormError('')
        const f = new FormData(e.currentTarget)
        if (!f.getAll('allowedPlans').length || !f.getAll('allowedCycles').length) {
          setFormError(vi ? 'Chọn ít nhất một gói và một chu kỳ áp dụng.' : 'Select at least one plan and billing cycle.')
          return
        }
        const get = (k: string) => String(f.get(k) ?? '').trim()
        if (get('startsAt') >= get('endsAt')) {
          setFormError(vi ? 'Thời điểm kết thúc phải sau thời điểm bắt đầu.' : 'End time must be after start time.')
          return
        }
        void task.run(async () => {
          await apiRequest(financeBase + '/coupons', {
            method: 'POST',
            expectedUserId: session?.user.id,
            body: {
              name: get('name'),
              codes: get('codes').split(/[\s,]+/).filter(Boolean),
              discountType: type,
              discountValue:
                type === 'percent_bps' ? Math.round(Number(get('value')) * 100) : Number(get('value')),
              ...(get('maxDiscount') ? { maxDiscountVnd: Number(get('maxDiscount')) } : {}),
              minOrderVnd: Number(get('minOrder')),
              maxPerAccountRedemptions: Number(get('perAccount')),
              maxTotalRedemptions: Number(get('total')),
              allowedPlans: f.getAll('allowedPlans'),
              allowedCycles: f.getAll('allowedCycles'),
              startsAt: new Date(get('startsAt')).toISOString(),
              endsAt: new Date(get('endsAt')).toISOString(),
            },
          })
          done()
        })
      }}
    >
      <RequestState error={task.error} destination="internalBilling" />
      {formError && <div className="ws-callout ws-callout--danger" role="alert">{formError}</div>}

      <div className="ws-grid-2">
        <label className="ws-field">
          <span>{vi ? 'Tên chương trình' : 'Promotion name'}</span>
          <input className="ws-input" name="name" required maxLength={100} autoFocus />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Các mã (phân cách bằng dấu phẩy)' : 'Coupon codes (comma-separated)'}</span>
          <input className="ws-input mono" name="codes" required placeholder="WELCOME20, LAUNCH20" />
        </label>
      </div>

      <div className="ws-grid-3">
        <div className="ws-field">
          <span>{vi ? 'Loại giảm giá' : 'Discount type'}</span>
          <SelectField value={type} options={typeOptions} onChange={(v) => setType(v)} />
        </div>
        <label className="ws-field">
          <span>{type === 'percent_bps' ? (vi ? 'Phần trăm (%)' : 'Percentage (%)') : 'VND'}</span>
          <input
            className="ws-input"
            key={type}
            name="value"
            type="number"
            required
            min={type === 'percent_bps' ? 0.01 : 1}
            step={type === 'percent_bps' ? 0.01 : 1}
            max={type === 'percent_bps' ? 100 : undefined}
          />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Giảm tối đa (VND, tùy chọn)' : 'Max discount (VND, optional)'}</span>
          <input className="ws-input" name="maxDiscount" type="number" min={1} />
        </label>
      </div>

      <div className="ws-grid-3">
        <label className="ws-field">
          <span>{vi ? 'Đơn tối thiểu (VND)' : 'Minimum order (VND)'}</span>
          <input className="ws-input" name="minOrder" type="number" min={0} defaultValue={0} required />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Tổng lượt dùng' : 'Total redemptions'}</span>
          <input className="ws-input" name="total" type="number" min={1} max={1000000} defaultValue={100} required />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Lượt / mỗi tài khoản' : 'Per-account cap'}</span>
          <input className="ws-input" name="perAccount" type="number" min={1} max={100} defaultValue={1} required />
        </label>
      </div>

      <div className="ws-grid-2">
        <Checks name="allowedPlans" title={vi ? 'Gói áp dụng' : 'Eligible plans'} options={['pro', 'business']} initial={['pro', 'business']} />
        <Checks name="allowedCycles" title={vi ? 'Chu kỳ áp dụng' : 'Eligible cycles'} options={['monthly', 'yearly']} initial={['monthly', 'yearly']} />
      </div>

      <Schedule />

      <div className="btn-group justify-end">
        <button type="button" className="btn btn--secondary btn--sm" onClick={cancel}>
          {t('cancel')}
        </button>
        <button type="submit" className="btn btn--primary btn--sm" disabled={task.busy}>
          <IconCheck size={14} />
          <span>{vi ? 'Tạo mã giảm giá' : 'Create coupon'}</span>
        </button>
      </div>
    </form>
  )
}

function BannerForm({
  banner,
  coupons,
  done,
  cancel,
}: {
  banner?: Banner
  coupons: Coupon[]
  done: () => void
  cancel: () => void
}) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const task = useFormAction()

  const [placement, setPlacement] = useState(banner?.placement ?? 'pricing')
  const [status, setStatus] = useState(banner?.status ?? 'draft')
  const [couponId, setCouponId] = useState(banner?.couponId ?? '')
  const [preview, setPreview] = useState<BannerView | null>(null)
  const [narrow, setNarrow] = useState(false)
  const [formError, setFormError] = useState('')

  const placementOptions = [
    { value: 'home', label: 'home' },
    { value: 'pricing', label: 'pricing' },
    { value: 'dashboard', label: 'dashboard' },
  ]
  const statusOptions = [
    { value: 'draft', label: 'draft' },
    { value: 'scheduled', label: 'scheduled' },
    { value: 'active', label: 'active' },
    { value: 'archived', label: 'archived' },
  ]
  const couponOptions = useMemo(
    () => [
      { value: '', label: '—' },
      ...(banner?.couponId && !coupons.some((c) => c.id === banner.couponId)
        ? [{ value: banner.couponId, label: banner.couponId }]
        : []),
      ...coupons.map((c) => ({ value: c.id, label: c.name })),
    ],
    [banner?.couponId, coupons],
  )

  return (
    <form
      className="form-stack"
      onChange={() => setPreview(null)}
      onSubmit={(e) => {
        e.preventDefault()
        setFormError('')
        const f = new FormData(e.currentTarget)
        const get = (key: string) => String(f.get(key) ?? '').trim()
        const local = (key: string) => ({ en: get(key + 'en'), vi: get(key + 'vi') })
        if (get('startsAt') >= get('endsAt')) {
          setFormError(vi ? 'Thời điểm kết thúc phải sau thời điểm bắt đầu.' : 'End time must follow start time.')
          return
        }
        void task.run(async () => {
          await apiRequest(financeBase + '/banners' + (banner ? '/' + encodeURIComponent(banner.id) : ''), {
            method: banner ? 'PUT' : 'POST',
            expectedUserId: session?.user.id,
            body: {
              title: local('title'),
              body: local('body'),
              ctaLabel: local('cta'),
              ctaPath: get('path'),
              placement,
              status,
              ...(get('image') ? { imageUrl: get('image') } : {}),
              ...(couponId ? { couponId } : {}),
              audiencePlans: f.getAll('plans'),
              audienceLocales: f.getAll('locales'),
              priority: Number(get('priority')),
              frequencyCapPerDay: Number(get('cap')),
              startsAt: new Date(get('startsAt')).toISOString(),
              endsAt: new Date(get('endsAt')).toISOString(),
            },
          })
          done()
        })
      }}
    >
      <RequestState error={task.error} destination="internalBilling" />
      {formError && <div className="ws-callout ws-callout--danger" role="alert">{formError}</div>}

      <div className="ws-grid-2">
        {(['vi', 'en'] as const).map((lang) => (
          <div key={lang} className="workspace-panel workspace-stack">
            <strong>{lang === 'vi' ? 'Nội dung Tiếng Việt' : 'English content'}</strong>
            <label className="ws-field">
              <span>{vi ? 'Tiêu đề' : 'Title'}</span>
              <input className="ws-input" name={'title' + lang} maxLength={120} defaultValue={banner?.title[lang]} required />
            </label>
            <label className="ws-field">
              <span>{vi ? 'Nội dung ngắn' : 'Message'}</span>
              <textarea className="ws-textarea" name={'body' + lang} maxLength={300} defaultValue={banner?.body[lang]} required />
            </label>
            <label className="ws-field">
              <span>{vi ? 'Nhãn nút CTA' : 'CTA label'}</span>
              <input className="ws-input" name={'cta' + lang} maxLength={60} defaultValue={banner?.ctaLabel[lang]} required />
            </label>
          </div>
        ))}
      </div>

      <div className="ws-grid-2">
        <label className="ws-field">
          <span>{vi ? 'Đường dẫn nội bộ' : 'Internal destination'}</span>
          <input className="ws-input mono" name="path" defaultValue={banner?.ctaPath} placeholder="/pricing" required maxLength={200} />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Đường dẫn ảnh nội bộ (tùy chọn)' : 'Internal image path (optional)'}</span>
          <input className="ws-input mono" name="image" defaultValue={banner?.imageUrl} />
        </label>
      </div>

      <div className="ws-grid-3">
        <div className="ws-field">
          <span>{vi ? 'Vị trí hiển thị' : 'Placement'}</span>
          <SelectField value={placement} options={placementOptions} onChange={(v) => setPlacement(v)} />
        </div>
        <div className="ws-field">
          <span>{vi ? 'Trạng thái' : 'Status'}</span>
          <SelectField value={status} options={statusOptions} onChange={(v) => setStatus(v)} />
        </div>
        <div className="ws-field">
          <span>{vi ? 'Mã giảm giá liên kết' : 'Linked coupon'}</span>
          <SelectField value={couponId} options={couponOptions} onChange={(v) => setCouponId(v)} />
        </div>
      </div>

      <div className="ws-grid-2">
        <Checks name="plans" title={vi ? 'Gói mục tiêu (bỏ trống = tất cả)' : 'Target plans (empty = all)'} options={['free', 'pro', 'business', 'enterprise']} initial={banner?.audiencePlans ?? []} />
        <Checks name="locales" title={vi ? 'Ngôn ngữ hiển thị' : 'Languages'} options={['vi', 'en']} initial={banner?.audienceLocales ?? ['vi', 'en']} />
      </div>

      <div className="ws-grid-2">
        <label className="ws-field">
          <span>{vi ? 'Độ ưu tiên (0–1000)' : 'Priority (0–1000)'}</span>
          <input className="ws-input" type="number" name="priority" min={0} max={1000} defaultValue={banner?.priority ?? 10} required />
        </label>
        <label className="ws-field">
          <span>{vi ? 'Giới hạn hiển thị / ngày' : 'Daily frequency cap'}</span>
          <input className="ws-input" type="number" name="cap" min={1} max={100} defaultValue={banner?.frequencyCapPerDay ?? 5} required />
        </label>
      </div>

      <Schedule from={banner?.startsAt} until={banner?.endsAt} />

      {/* Live Preview Toolbar */}
      <div className="ws-actions">
        {(['vi', 'en'] as const).map((lang) => (
          <button
            className="btn btn--secondary btn--sm"
            key={lang}
            type="button"
            onClick={(event) => {
              const form = event.currentTarget.form
              if (!form) return
              const fields = new FormData(form)
              const value = (name: string) => String(fields.get(name) ?? '')
              setPreview({
                title: value('title' + lang),
                body: value('body' + lang),
                ctaLabel: value('cta' + lang),
                ctaPath: value('path'),
                imageUrl: value('image'),
              })
            }}
          >
            {vi ? 'Xem trước' : 'Preview'} · {lang.toUpperCase()}
          </button>
        ))}
        {preview && (
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setNarrow((v) => !v)}>
            {narrow ? (vi ? 'Chuyển sang Desktop' : 'Desktop width') : vi ? 'Chuyển sang Mobile' : 'Mobile width'}
          </button>
        )}
      </div>

      {preview && (
        <div className={'promotion-banner' + (narrow ? ' promotion-banner--narrow' : '')}>
          <BannerContent banner={preview} preview />
        </div>
      )}

      <div className="btn-group justify-end">
        <button type="button" className="btn btn--secondary btn--sm" onClick={cancel} disabled={task.busy}>
          {t('cancel')}
        </button>
        <button type="submit" className="btn btn--primary btn--sm" disabled={task.busy}>
          <IconCheck size={14} />
          <span>{vi ? 'Lưu chiến dịch' : 'Save campaign'}</span>
        </button>
      </div>
    </form>
  )
}
