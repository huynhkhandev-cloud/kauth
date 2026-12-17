import { useMemo, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconCheck,
  IconRefreshCw,
  IconRotateCcw,
  IconShieldCheck,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'

interface Version {
  version: number
  revision: number
  status: string
  updatedAt: string
  note: string | null
  support: {
    email: string
    phoneE164: string
    hours: { vi: string; en: string }
    timeZone: string
    emailVerified: boolean
    phoneVerified: boolean
  }
  business: {
    displayName: string
    legalName: string
    address: string
    taxId: string
  }
}

interface Overview {
  latestVersion: number
  publishedVersion: number | null
  draft: Version | null
  published: Version | null
  history: Version[]
}

const base = '/internal/settings/general'

export default function GeneralSettingsPage() {
  const state = useApiResource<Overview>(base)
  const { locale } = useI18n()
  const vi = locale === 'vi'

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{vi ? 'Internal · Pháp nhân & Hỗ trợ công khai' : 'Internal · Public Business & Support'}</span>
          <h1>{vi ? 'Cấu hình chung nền tảng' : 'Platform general settings'}</h1>
          <p>
            {vi
              ? 'Quản lý thông tin pháp nhân, email/điện thoại hỗ trợ xuất hiện trên Footer, trang Liên hệ và biên nhận thanh toán.'
              : 'Manage legal business details and verified support channels shown across the footer, Contact page, and receipts.'}
          </p>
        </div>
        <div className="ws-actions">
          <button type="button" className="btn btn--secondary btn--sm" onClick={state.reload}>
            <IconRefreshCw size={14} />
            <span>{vi ? 'Tải lại' : 'Reload'}</span>
          </button>
        </div>
      </header>

      <RequestState error={state.error} pending={!state.data && state.pending} retry={state.reload} />
      {state.data && (
        <SettingsEditor
          key={[state.data.publishedVersion, state.data.draft?.version, state.data.draft?.revision].join(':')}
          data={state.data}
          reload={state.reload}
        />
      )}
    </div>
  )
}

function SettingsEditor({ data, reload }: { data: Overview; reload: () => void }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, hasPermission } = useSession()
  const write = hasPermission('general_settings:write')
  const publish = hasPermission('general_settings:publish')
  const action = useFormAction()

  const draft = data.draft
  const src = draft ?? data.published

  const [dirty, setDirty] = useState(false)
  const [channel, setChannel] = useState('both')
  const [publishOpen, setPublishOpen] = useState(false)
  const [rollbackTarget, setRollbackTarget] = useState<Version | null>(null)
  const [rollbackReason, setRollbackReason] = useState('')

  const channelOptions = useMemo(
    () => [
      { value: 'both', label: vi ? 'Cả Email & Điện thoại' : 'Both Email & Phone' },
      { value: 'email', label: 'Email' },
      { value: 'phone', label: vi ? 'Điện thoại' : 'Phone' },
    ],
    [vi],
  )

  const send = (path: string, body: object, method: 'PUT' | 'POST' = 'POST', done?: () => void) =>
    action.run(async () => {
      await apiRequest(base + path, { method, body, expectedUserId: session?.user.id })
      done?.()
      reload()
    })

  const step1Done = Boolean(draft && !dirty)
  const step2Done = Boolean(draft && draft.support.emailVerified && draft.support.phoneVerified)
  const step3Done = Boolean(data.publishedVersion && !draft)

  return (
    <div className="workspace-stack">
      <RequestState error={action.error} destination="internalSettings" />

      {/* 3-Step Publish Pipeline */}
      <div className="ws-stepper" aria-label={vi ? 'Quy trình công bố cấu hình' : 'Publishing pipeline'}>
        <div className={step1Done ? 'ws-step ws-step--done' : 'ws-step ws-step--active'}>
          <span className="ws-step-num">1</span>
          <span className="ws-step-copy">
            <span className="ws-step-title">{vi ? 'Lưu bản nháp' : 'Save draft'}</span>
            <span className="ws-step-sub">
              {draft
                ? `v${draft.version} · r${draft.revision}${dirty ? (vi ? ' (chưa lưu)' : ' (unsaved)') : ''}`
                : vi
                  ? 'Chỉnh sửa để tạo bản nháp mới'
                  : 'Edit fields to start a draft'}
            </span>
          </span>
        </div>
        <div
          className={
            step2Done ? 'ws-step ws-step--done' : step1Done ? 'ws-step ws-step--active' : 'ws-step'
          }
        >
          <span className="ws-step-num">2</span>
          <span className="ws-step-copy">
            <span className="ws-step-title">{vi ? 'Xác minh Email & SĐT' : 'Verify Email & Phone'}</span>
            <span className="ws-step-sub">
              {draft
                ? `Email ${draft.support.emailVerified ? '✓' : '○'} · Phone ${draft.support.phoneVerified ? '✓' : '○'}`
                : vi
                  ? 'Yêu cầu xác minh trước công bố'
                  : 'Required before publishing'}
            </span>
          </span>
        </div>
        <div
          className={
            step3Done
              ? 'ws-step ws-step--done'
              : step2Done && !dirty
                ? 'ws-step ws-step--active'
                : 'ws-step'
          }
        >
          <span className="ws-step-num">3</span>
          <span className="ws-step-copy">
            <span className="ws-step-title">{vi ? 'Công bố (MFA)' : 'Publish (MFA)'}</span>
            <span className="ws-step-sub">
              {data.publishedVersion
                ? `${vi ? 'Đang chạy: ' : 'Live: '}v${data.publishedVersion}`
                : vi
                  ? 'Chưa công bố'
                  : 'Not published yet'}
            </span>
          </span>
        </div>
      </div>

      {/* Main 2-Column Editor + Live Preview */}
      <div className="ws-split">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">
                {vi ? 'Biên tập bản nháp cấu hình' : 'Edit settings draft'}
                {draft ? ` · v${draft.version} (r${draft.revision})` : ''}
              </h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Mọi thay đổi email hoặc SĐT sẽ yêu cầu xác minh lại trước khi công bố.'
                  : 'Changing support email or phone resets verification status until re-verified.'}
              </p>
            </div>
          </div>

          <div className="panel-body">
            <form
              className="form-stack"
              onChange={() => setDirty(true)}
              onSubmit={(e) => {
                e.preventDefault()
                const f = new FormData(e.currentTarget)
                void send(
                  '/draft',
                  {
                    expectedVersion: draft?.version ?? data.latestVersion,
                    ...(draft ? { expectedRevision: draft.revision } : {}),
                    support: {
                      email: f.get('email'),
                      phoneE164: f.get('phone'),
                      timeZone: f.get('timeZone'),
                      hours: { vi: f.get('hoursVi'), en: f.get('hoursEn') },
                    },
                    business: {
                      displayName: f.get('displayName'),
                      legalName: f.get('legalName'),
                      address: f.get('address'),
                      taxId: f.get('taxId'),
                    },
                    note: f.get('note'),
                  },
                  'PUT',
                )
              }}
            >
              <h3>{vi ? '1. Pháp nhân doanh nghiệp' : '1. Business legal identity'}</h3>
              <div className="ws-grid-2">
                <label className="ws-field">
                  <span>{vi ? 'Tên thương hiệu hiển thị' : 'Display name'}</span>
                  <input className="ws-input" name="displayName" defaultValue={src?.business.displayName ?? ''} disabled={!write || action.busy} required />
                </label>
                <label className="ws-field">
                  <span>{vi ? 'Tên pháp nhân đầy đủ' : 'Legal entity name'}</span>
                  <input className="ws-input" name="legalName" defaultValue={src?.business.legalName ?? ''} disabled={!write || action.busy} required />
                </label>
              </div>
              <div className="ws-grid-2">
                <label className="ws-field">
                  <span>{vi ? 'Địa chỉ trụ sở' : 'Registered address'}</span>
                  <input className="ws-input" name="address" defaultValue={src?.business.address ?? ''} disabled={!write || action.busy} required />
                </label>
                <label className="ws-field">
                  <span>{vi ? 'Mã số thuế (tùy chọn)' : 'Tax ID (optional)'}</span>
                  <input className="ws-input mono" name="taxId" defaultValue={src?.business.taxId ?? ''} disabled={!write || action.busy} />
                </label>
              </div>

              <h3>{vi ? '2. Kênh hỗ trợ & Giờ làm việc' : '2. Support channels & operating hours'}</h3>
              <div className="ws-grid-2">
                <label className="ws-field">
                  <span>{vi ? 'Email hỗ trợ' : 'Support email'}</span>
                  <input className="ws-input" type="email" name="email" defaultValue={src?.support.email ?? ''} disabled={!write || action.busy} required />
                </label>
                <label className="ws-field">
                  <span>{vi ? 'Điện thoại (chuẩn E.164, VD: +84...)' : 'Support phone (E.164)'}</span>
                  <input className="ws-input mono" type="tel" name="phone" defaultValue={src?.support.phoneE164 ?? ''} disabled={!write || action.busy} required />
                </label>
              </div>
              <div className="ws-grid-3">
                <label className="ws-field">
                  <span>{vi ? 'Giờ hỗ trợ (Tiếng Việt)' : 'Support hours (VI)'}</span>
                  <input className="ws-input" name="hoursVi" defaultValue={src?.support.hours.vi ?? ''} disabled={!write || action.busy} required />
                </label>
                <label className="ws-field">
                  <span>{vi ? 'Giờ hỗ trợ (English)' : 'Support hours (EN)'}</span>
                  <input className="ws-input" name="hoursEn" defaultValue={src?.support.hours.en ?? ''} disabled={!write || action.busy} required />
                </label>
                <label className="ws-field">
                  <span>{vi ? 'Múi giờ' : 'Time zone'}</span>
                  <input className="ws-input mono" name="timeZone" defaultValue={src?.support.timeZone ?? 'Asia/Ho_Chi_Minh'} disabled={!write || action.busy} required />
                </label>
              </div>
              <label className="ws-field">
                <span>{vi ? 'Ghi chú phiên bản (tùy chọn)' : 'Revision note (optional)'}</span>
                <input className="ws-input" name="note" defaultValue={draft?.note ?? ''} disabled={!write || action.busy} />
              </label>

              {write && (
                <div>
                  <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy || !dirty}>
                    <IconCheck size={14} />
                    <span>{vi ? 'Lưu bản nháp' : 'Save draft'}</span>
                  </button>
                </div>
              )}
            </form>
          </div>
        </section>

        {/* Right: Live Preview & Verification / Publish Box */}
        <aside className="workspace-stack ws-sticky-summary">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h3 className="panel-title">
                  {vi ? 'Hiển thị công khai hiện tại' : 'Live public preview'}
                </h3>
                <p className="panel-subtitle">
                  {data.published
                    ? `${vi ? 'Phiên bản đang phát hành: ' : 'Published: '}v${data.publishedVersion}`
                    : vi
                      ? 'Chưa công bố phiên bản nào'
                      : 'No published version yet'}
                </p>
              </div>
              <span className={data.published ? 'badge badge--success' : 'badge badge--warning'}>
                {data.published ? (vi ? 'Đang công khai' : 'Published') : vi ? 'Chưa cấu hình' : 'Unpublished'}
              </span>
            </div>
            <div className="panel-body">
              {data.published ? (
                <div className="ws-preview-card">
                  <strong>{data.published.business.legalName || data.published.business.displayName}</strong>
                  <div className="hint">{data.published.business.address}</div>
                  {data.published.business.taxId && (
                    <div className="hint mono">
                      {vi ? 'MST: ' : 'Tax ID: '}
                      {data.published.business.taxId}
                    </div>
                  )}
                  <div>
                    <span className="badge">{data.published.support.email}</span>{' '}
                    <span className="badge mono">{data.published.support.phoneE164}</span>
                  </div>
                  <small className="hint">
                    {data.published.support.hours[locale]} · {data.published.support.timeZone}
                  </small>
                </div>
              ) : (
                <div className="ws-callout ws-callout--warning">
                  {vi
                    ? 'Cần công bố thông tin liên hệ thương mại để kích hoạt thanh toán trực tuyến và biên nhận.'
                    : 'Publish verified commercial contact details to unlock online checkout and receipts.'}
                </div>
              )}
            </div>
          </section>

          {draft && (
            <section className="panel">
              <div className="panel-header">
                <div>
                  <h3 className="panel-title">{vi ? 'Xác minh & Công bố' : 'Verify & publish'}</h3>
                </div>
              </div>
              <div className="panel-body workspace-stack">
                <div className="ws-pills">
                  <span className={draft.support.emailVerified ? 'badge badge--success' : 'badge badge--warning'}>
                    Email: {draft.support.emailVerified ? (vi ? 'Đã xác minh' : 'Verified') : vi ? 'Chưa xác minh' : 'Unverified'}
                  </span>
                  <span className={draft.support.phoneVerified ? 'badge badge--success' : 'badge badge--warning'}>
                    {vi ? 'Điện thoại' : 'Phone'}: {draft.support.phoneVerified ? (vi ? 'Đã xác minh' : 'Verified') : vi ? 'Chưa xác minh' : 'Unverified'}
                  </span>
                </div>

                {write && (
                  <form
                    className="form-stack"
                    onSubmit={(e) => {
                      e.preventDefault()
                      const f = new FormData(e.currentTarget)
                      void send('/verify', {
                        version: draft.version,
                        expectedRevision: draft.revision,
                        channel,
                        evidence: String(f.get('evidence') ?? '').trim(),
                      })
                    }}
                  >
                    <div className="ws-field">
                      <span>{vi ? 'Kênh xác minh' : 'Channel'}</span>
                      <SelectField value={channel} options={channelOptions} onChange={(v) => setChannel(v)} />
                    </div>
                    <label className="ws-field">
                      <span>{vi ? 'Bằng chứng kiểm tra (ticket / test log)' : 'Verification evidence'}</span>
                      <input className="ws-input" name="evidence" minLength={3} maxLength={200} required placeholder="Verified via inbox + call check" />
                    </label>
                    <button type="submit" className="btn btn--secondary btn--sm" disabled={dirty || action.busy}>
                      <IconShieldCheck size={13} />
                      <span>{vi ? 'Ghi nhận xác minh' : 'Record verification'}</span>
                    </button>
                  </form>
                )}

                {publish && (
                  <button
                    type="button"
                    className="btn btn--primary btn--full"
                    disabled={dirty || action.busy || !draft.support.emailVerified || !draft.support.phoneVerified}
                    onClick={() => setPublishOpen(true)}
                  >
                    <IconCheck size={14} />
                    <span>
                      {vi ? `Công bố phiên bản v${draft.version}` : `Publish version v${draft.version}`}
                    </span>
                  </button>
                )}
              </div>
            </section>
          )}
        </aside>
      </div>

      {/* Version History Table */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Lịch sử phiên bản' : 'Version history'}</h2>
          </div>
        </div>
        {data.history.length === 0 ? (
          <div className="panel-body">
            <div className="workspace-empty">{vi ? 'Chưa có lịch sử phiên bản.' : 'No version history yet.'}</div>
          </div>
        ) : (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Phiên bản' : 'Version'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th>{vi ? 'Pháp nhân & Hỗ trợ' : 'Business & Support'}</th>
                  <th>{vi ? 'Cập nhật' : 'Updated'}</th>
                  {publish && <th className="table-right">{vi ? 'Khôi phục' : 'Rollback'}</th>}
                </tr>
              </thead>
              <tbody>
                {data.history.map((v) => (
                  <tr key={v.version}>
                    <td className="dt-primary mono">v{v.version}</td>
                    <td>
                      <span
                        className={
                          v.status === 'published'
                            ? 'badge badge--success'
                            : v.status === 'draft'
                              ? 'badge badge--warning'
                              : 'badge'
                        }
                      >
                        {v.status}
                      </span>
                    </td>
                    <td>
                      <div>{v.business.displayName} · {v.support.email} · {v.support.phoneE164}</div>
                      {v.note && <small className="hint">{v.note}</small>}
                    </td>
                    <td className="dt-secondary dt-nowrap">{formatDateTime(v.updatedAt, locale)}</td>
                    {publish && (
                      <td className="table-right dt-nowrap">
                        {v.status === 'archived' ? (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            disabled={action.busy}
                            onClick={() => {
                              setRollbackReason('')
                              setRollbackTarget(v)
                            }}
                          >
                            <IconRotateCcw size={13} />
                            <span>{vi ? 'Khôi phục' : 'Restore'}</span>
                          </button>
                        ) : (
                          <span className="hint">—</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Confirm Publish Modal */}
      <ModalDialog
        open={publishOpen && Boolean(draft)}
        title={vi ? `Công bố cấu hình v${draft?.version ?? ''}` : `Publish settings v${draft?.version ?? ''}`}
        onClose={() => setPublishOpen(false)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setPublishOpen(false)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!draft) return
                void send(
                  '/publish',
                  { expectedVersion: draft.version, expectedRevision: draft.revision },
                  'POST',
                  () => setPublishOpen(false),
                )
              }}
            >
              <IconCheck size={14} />
              <span>{vi ? 'Công bố ngay' : 'Publish live'}</span>
            </button>
          </>
        }
      >
        {draft && (
          <div className="ws-callout ws-callout--warning">
            {vi
              ? `Công bố phiên bản v${draft.version} (${draft.business.legalName}, ${draft.support.email}, ${draft.support.phoneE164}) lên trang công khai, schema JSON-LD và biên nhận đơn hàng mới?`
              : `Publish v${draft.version} (${draft.business.legalName}, ${draft.support.email}, ${draft.support.phoneE164}) to public pages, JSON-LD, and new receipts?`}
          </div>
        )}
      </ModalDialog>

      {/* Confirm Rollback Modal */}
      <ModalDialog
        open={Boolean(rollbackTarget)}
        title={
          rollbackTarget
            ? vi
              ? `Khôi phục phiên bản v${rollbackTarget.version}`
              : `Restore version v${rollbackTarget.version}`
            : ''
        }
        onClose={() => setRollbackTarget(null)}
      >
        {rollbackTarget && (
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault()
              void send(
                '/rollback',
                {
                  targetVersion: rollbackTarget.version,
                  expectedPublishedVersion: data.publishedVersion,
                  reason: rollbackReason.trim(),
                },
                'POST',
                () => setRollbackTarget(null),
              )
            }}
          >
            <p>
              {vi
                ? `Khôi phục cấu hình công khai về bản v${rollbackTarget.version} (${rollbackTarget.business.displayName})?`
                : `Rollback live public settings to v${rollbackTarget.version} (${rollbackTarget.business.displayName})?`}
            </p>
            <label className="ws-field">
              <span>{vi ? 'Lý do khôi phục (bắt buộc)' : 'Restore reason (required)'}</span>
              <input
                className="ws-input"
                required
                minLength={3}
                autoFocus
                value={rollbackReason}
                onChange={(e) => setRollbackReason(e.target.value)}
              />
            </label>
            <div className="btn-group justify-end">
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRollbackTarget(null)}>
                {t('cancel')}
              </button>
              <button type="submit" className="btn btn--danger-solid btn--sm" disabled={action.busy}>
                <IconRotateCcw size={13} />
                <span>{vi ? 'Xác nhận khôi phục' : 'Confirm rollback'}</span>
              </button>
            </div>
          </form>
        )}
      </ModalDialog>
    </div>
  )
}
