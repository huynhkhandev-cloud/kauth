import { useMemo, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconCheck,
  IconCopy,
  IconEdit,
  IconGlobe,
  IconKeyRound,
  IconPlus,
  IconPower,
  IconRefreshCw,
  IconShieldCheck,
  IconTrash,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SecretRevealBox } from '@/shared/ui/SecretRevealBox.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'
import type { Org } from './OrganizationsPage.tsx'

interface Domain {
  id: string
  domain: string
  status: string
  txtRecordName: string
  txtRecordValue: string
  challengeExpiresAt: string
}

interface Idp {
  id: string
  name: string
  issuer: string
  protocol: string
  status: string
  draftVersion: number
  draftVerified: boolean
  hasActiveConfig: boolean
}

interface Connector {
  id: string
  name: string
  prefix: string
  status: string
  scopes: string[]
  expiresAt: string
}

interface AuditEvent {
  eventId: string
  orgSeq: number
  at: string
  actor: string
  action: string
  outcome: string
}

export function OrgIdentity({
  base,
  org,
  mode = 'sso',
}: {
  base: string
  org: Org
  mode?: 'sso' | 'scim' | 'audit'
}) {
  if (mode === 'scim') return <OrgScimSection base={base} org={org} />
  if (mode === 'audit') return <OrgAuditSection base={base} org={org} />
  return <OrgSsoSection base={base} org={org} />
}

function OrgSsoSection({ base, org }: { base: string; org: Org }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const owner = org.role === 'owner'
  const auditAccess = owner || org.role === 'auditor'

  const [version, setVersion] = useState(0)
  const [domainOpen, setDomainOpen] = useState(false)
  const [domainRole, setDomainRole] = useState('member')
  const [idpModal, setIdpModal] = useState<'new' | Idp | null>(null)
  const [protocol, setProtocol] = useState('oidc')
  const [disableTarget, setDisableTarget] = useState<Idp | null>(null)
  const [copied, setCopied] = useState('')

  const action = useFormAction()
  const domains = useApiResource<{ items: Domain[] }>(base + '/domains', version)
  const providers = useApiResource<{ items: Idp[] }>(
    auditAccess ? base + '/idp-connections' : null,
    version,
  )

  const mutate = async <T,>(path: string, body: object, method: 'POST' | 'PUT' | 'DELETE' = 'POST') => {
    const data = await apiRequest<T>(base + path, {
      method,
      body,
      expectedUserId: session?.user.id,
    })
    setVersion((v) => v + 1)
    return data
  }

  async function copyText(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(key)
      window.setTimeout(() => setCopied(''), 1800)
    } catch {
      // Ignore clipboard failures.
    }
  }

  const defaultRoleOptions = useMemo(
    () => [
      { value: 'member', label: vi ? 'Thành viên (member)' : 'Member' },
      { value: 'auditor', label: vi ? 'Kiểm toán (auditor)' : 'Auditor' },
      { value: 'app_admin', label: vi ? 'Quản trị ứng dụng (app_admin)' : 'App admin' },
    ],
    [vi],
  )

  const protocolOptions = useMemo(
    () => [
      { value: 'oidc', label: 'OpenID Connect (OIDC)', description: vi ? 'Hỗ trợ đăng nhập thử & kích hoạt' : 'Full verification & live activation' },
      { value: 'saml', label: 'SAML 2.0', description: vi ? 'Lưu cấu hình nháp' : 'Draft configuration storage' },
    ],
    [vi],
  )

  const params = new URLSearchParams(window.location.search)
  const callbackUrl = `${window.location.origin}/api/v1/auth/enterprise/callback`
  const editing = idpModal && idpModal !== 'new' ? idpModal : null

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{org.name}</span>
          <h1>{vi ? 'Tên miền & Enterprise SSO' : 'Domains & Enterprise SSO'}</h1>
          <p>
            {vi
              ? 'Xác minh quyền sở hữu tên miền qua DNS TXT và kết nối nhà cung cấp danh tính (IdP) cho tổ chức.'
              : 'Verify domain ownership with DNS TXT records and connect enterprise Identity Providers.'}
          </p>
        </div>
        <div className="ws-actions">
          {owner && (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => {
                setDomainRole('member')
                setDomainOpen(true)
              }}
            >
              <IconGlobe size={14} />
              <span>{vi ? 'Thêm tên miền' : 'Add domain'}</span>
            </button>
          )}
          {owner && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => {
                setProtocol('oidc')
                setIdpModal('new')
              }}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Kết nối IdP mới' : 'Add IdP connection'}</span>
            </button>
          )}
        </div>
      </header>

      <RequestState error={action.error} destination="orgs" />
      {params.has('idpError') && (
        <div className="ws-callout ws-callout--danger" role="alert">
          {vi
            ? 'Phiên đăng nhập thử với nhà cung cấp danh tính (IdP) chưa thành công. Vui lòng kiểm tra cấu hình và thử lại.'
            : 'IdP test sign-in did not complete. Check your provider settings and try again.'}
        </div>
      )}
      {params.has('idpVerified') && (
        <div className="ws-callout ws-callout--success" role="status">
          {vi
            ? 'Đăng nhập thử IdP thành công! Bạn có thể bấm Kích hoạt bản đã xác minh bên dưới.'
            : 'IdP test sign-in succeeded! You can now activate the verified draft below.'}
        </div>
      )}

      {/* Domains Panel */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Tên miền đã khai báo' : 'Organization domains'}</h2>
            <p className="panel-subtitle">
              {vi
                ? 'Tên miền đã xác minh cho phép định tuyến đăng nhập SSO và cấp thành viên tự động (JIT).'
                : 'Verified domains enable email-domain SSO routing and optional JIT membership provisioning.'}
            </p>
          </div>
        </div>
        <div className="panel-body workspace-stack">
          <RequestState error={domains.error} pending={!domains.data && domains.pending} retry={domains.reload} />
          {domains.data && domains.data.items.length === 0 && (
            <div className="workspace-empty">
              {vi ? 'Chưa có tên miền nào được khai báo.' : 'No organization domains added yet.'}
            </div>
          )}
          {domains.data?.items.map((d) => (
            <div key={d.id} className="workspace-panel workspace-stack">
              <div className="workspace-title">
                <div className="ws-actions">
                  <strong className="mono">{d.domain}</strong>
                  <span className={d.status === 'verified' ? 'badge badge--success' : 'badge badge--warning'}>
                    {d.status === 'verified'
                      ? vi
                        ? 'Đã xác minh'
                        : 'Verified'
                      : vi
                        ? 'Chờ xác minh DNS'
                        : 'Pending DNS'}
                  </span>
                </div>
                {d.status === 'pending' && owner && (
                  <button
                    type="button"
                    className="btn btn--primary btn--sm"
                    disabled={action.busy}
                    onClick={() => void action.run(async () => { await mutate('/domains/' + d.id + '/verify', {}) })}
                  >
                    <IconCheck size={13} />
                    <span>{vi ? 'Kiểm tra bản ghi DNS' : 'Verify DNS'}</span>
                  </button>
                )}
              </div>

              {d.status === 'pending' && (
                <div className="workspace-stack">
                  <div className="ws-copy-row">
                    <div className="ws-copy-row-meta">
                      <small>TXT Host / Name</small>
                      <code className="mono">{d.txtRecordName}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => void copyText(d.id + ':name', d.txtRecordName)}
                    >
                      {copied === d.id + ':name' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                      <span>{copied === d.id + ':name' ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
                    </button>
                  </div>
                  <div className="ws-copy-row">
                    <div className="ws-copy-row-meta">
                      <small>TXT Value</small>
                      <code className="mono">{d.txtRecordValue}</code>
                    </div>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => void copyText(d.id + ':val', d.txtRecordValue)}
                    >
                      {copied === d.id + ':val' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                      <span>{copied === d.id + ':val' ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
                    </button>
                  </div>
                  <small className="hint">
                    {vi ? 'Hạn xác minh: ' : 'Verification challenge expires: '}
                    {formatDateTime(d.challengeExpiresAt, locale)}
                  </small>
                </div>
              )}
            </div>
          ))}
        </div>
      </section>

      {/* Enterprise IdPs Panel */}
      {auditAccess && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Nhà cung cấp danh tính (Enterprise IdP)' : 'Identity providers'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Quy trình an toàn 3 bước: Lưu bản nháp → Đăng nhập thử → Kích hoạt.'
                  : 'Safe 3-step rollout: Save draft → Test sign-in → Activate.'}
              </p>
            </div>
          </div>
          <div className="panel-body workspace-stack">
            <div className="ws-copy-row">
              <div className="ws-copy-row-meta">
                <small>Enterprise Callback URL</small>
                <code className="mono">{callbackUrl}</code>
              </div>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => void copyText('callback', callbackUrl)}
              >
                {copied === 'callback' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                <span>{copied === 'callback' ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
              </button>
            </div>

            <RequestState error={providers.error} pending={!providers.data && providers.pending} retry={providers.reload} />

            {providers.data && providers.data.items.length === 0 && (
              <div className="workspace-empty">
                {vi ? 'Chưa có kết nối IdP doanh nghiệp nào.' : 'No enterprise IdP connections configured yet.'}
              </div>
            )}

            {providers.data?.items.map((p) => (
              <div key={p.id} className="workspace-panel workspace-stack">
                <div className="workspace-title">
                  <div>
                    <strong>{p.name}</strong>
                    <div className="ws-pills">
                      <span className="badge mono">{p.protocol.toUpperCase()}</span>
                      <span className={p.hasActiveConfig ? 'badge badge--success' : 'badge badge--warning'}>
                        {p.status}
                      </span>
                      <span className="badge mono">draft v{p.draftVersion}</span>
                    </div>
                  </div>
                  {owner && (
                    <div className="ws-actions">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() => {
                          setProtocol(p.protocol)
                          setIdpModal(p)
                        }}
                      >
                        <IconEdit size={13} />
                        <span>{vi ? 'Sửa bản nháp' : 'Replace draft'}</span>
                      </button>
                      {p.protocol === 'oidc' && (
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={action.busy}
                          onClick={() =>
                            void action.run(async () => {
                              const r = await mutate<{ redirectTo: string }>('/idp-connections/' + p.id + '/verify', {})
                              const url = new URL(r.redirectTo)
                              if (url.protocol !== 'https:') throw new Error('Invalid authorization URL')
                              window.location.assign(url.href)
                            })
                          }
                        >
                          <IconShieldCheck size={13} />
                          <span>{vi ? 'Đăng nhập thử' : 'Test sign-in'}</span>
                        </button>
                      )}
                      {p.draftVerified && (
                        <button
                          type="button"
                          className="btn btn--primary btn--sm"
                          disabled={action.busy}
                          onClick={() =>
                            void action.run(async () => {
                              await mutate('/idp-connections/' + p.id + '/activate', {})
                            })
                          }
                        >
                          <IconCheck size={13} />
                          <span>{vi ? 'Kích hoạt' : 'Activate'}</span>
                        </button>
                      )}
                      {p.hasActiveConfig && (
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={action.busy}
                          onClick={() => setDisableTarget(p)}
                        >
                          <IconPower size={13} />
                          <span>{vi ? 'Tắt' : 'Disable'}</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div className="hint mono">{p.issuer}</div>

                <div className="ws-stepper">
                  <div className="ws-step ws-step--done">
                    <span className="ws-step-num">1</span>
                    <span className="ws-step-copy">
                      <span className="ws-step-title">{vi ? 'Lưu bản nháp' : 'Draft saved'}</span>
                      <span className="ws-step-sub">v{p.draftVersion}</span>
                    </span>
                  </div>
                  <div className={p.draftVerified ? 'ws-step ws-step--done' : 'ws-step ws-step--active'}>
                    <span className="ws-step-num">2</span>
                    <span className="ws-step-copy">
                      <span className="ws-step-title">{vi ? 'Đăng nhập thử' : 'Test sign-in'}</span>
                      <span className="ws-step-sub">
                        {p.draftVerified ? (vi ? 'Đã xác minh' : 'Verified') : vi ? 'Chưa kiểm thử' : 'Pending test'}
                      </span>
                    </span>
                  </div>
                  <div className={p.hasActiveConfig ? 'ws-step ws-step--done' : 'ws-step'}>
                    <span className="ws-step-num">3</span>
                    <span className="ws-step-copy">
                      <span className="ws-step-title">{vi ? 'Hoạt động' : 'Live SSO'}</span>
                      <span className="ws-step-sub">
                        {p.hasActiveConfig ? (vi ? 'Đang bật' : 'Active') : vi ? 'Chưa kích hoạt' : 'Inactive'}
                      </span>
                    </span>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Add Domain Modal */}
      <ModalDialog
        open={domainOpen}
        title={vi ? 'Khai báo tên miền tổ chức' : 'Add organization domain'}
        onClose={() => setDomainOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault()
            const form = e.currentTarget
            const f = new FormData(form)
            void action.run(async () => {
              await mutate('/domains', {
                domain: String(f.get('domain') ?? '').trim(),
                jitEnabled: f.has('jit'),
                defaultRole: domainRole,
              })
              setDomainOpen(false)
            })
          }}
        >
          <RequestState error={action.error} destination="orgs" />
          <label className="ws-field">
            <span>{vi ? 'Tên miền' : 'Domain'}</span>
            <input className="ws-input mono" name="domain" required autoFocus placeholder="company.com" />
          </label>
          <div className="ws-field">
            <span>{vi ? 'Vai trò mặc định khi cấp JIT' : 'Default JIT role'}</span>
            <SelectField value={domainRole} options={defaultRoleOptions} onChange={(v) => setDomainRole(v)} />
          </div>
          <label className="workspace-check">
            <input type="checkbox" name="jit" />
            <span>{vi ? 'Tự động thêm thành viên mới (JIT provisioning)' : 'Enable JIT membership provisioning'}</span>
          </label>
          <div className="btn-group justify-end">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDomainOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <span>{vi ? 'Tạo bản ghi DNS TXT' : 'Generate DNS TXT'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Add / Replace IdP Draft Modal */}
      <ModalDialog
        open={Boolean(idpModal)}
        wide
        title={
          editing
            ? vi
              ? `Thay cấu hình nháp — ${editing.name}`
              : `Replace draft — ${editing.name}`
            : vi
              ? 'Thêm kết nối Identity Provider'
              : 'Add Identity Provider connection'
        }
        onClose={() => setIdpModal(null)}
      >
        {idpModal && (
          <form
            key={editing?.id ?? 'new'}
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault()
              const form = e.currentTarget
              const f = new FormData(form)
              const fields = Object.fromEntries(
                [...f].filter(([key, v]) => key !== 'domains' && v !== ''),
              )
              void action.run(async () => {
                await mutate(
                  '/idp-connections' + (editing ? '/' + editing.id : ''),
                  {
                    ...fields,
                    protocol,
                    allowedDomains: String(f.get('domains') ?? '')
                      .split(/[\s,]+/)
                      .filter(Boolean),
                  },
                  editing ? 'PUT' : 'POST',
                )
                setIdpModal(null)
              })
            }}
          >
            <RequestState error={action.error} destination="orgs" />
            <div className="ws-grid-2">
              <label className="ws-field">
                <span>{vi ? 'Tên kết nối' : 'Connection name'}</span>
                <input className="ws-input" name="name" defaultValue={editing?.name} required />
              </label>
              <div className="ws-field">
                <span>Protocol</span>
                <SelectField value={protocol} options={protocolOptions} onChange={(v) => setProtocol(v)} />
              </div>
            </div>
            <label className="ws-field">
              <span>Issuer URL</span>
              <input className="ws-input mono" type="url" name="issuer" defaultValue={editing?.issuer} required />
            </label>
            {protocol === 'oidc' ? (
              <>
                <div className="ws-grid-2">
                  <label className="ws-field">
                    <span>Client ID</span>
                    <input className="ws-input mono" name="clientId" required />
                  </label>
                  <label className="ws-field">
                    <span>Client Secret</span>
                    <input className="ws-input mono" type="password" name="clientSecret" autoComplete="new-password" required />
                  </label>
                </div>
                <div className="ws-grid-3">
                  {(['authorizationEndpoint', 'tokenEndpoint', 'jwksUri'] as const).map((k) => (
                    <label className="ws-field" key={k}>
                      <span>{k}</span>
                      <input className="ws-input mono" type="url" name={k} placeholder="Optional (discovery)" />
                    </label>
                  ))}
                </div>
              </>
            ) : (
              <>
                <div className="ws-grid-2">
                  <label className="ws-field">
                    <span>SAML Entity ID</span>
                    <input className="ws-input mono" name="samlEntityId" required />
                  </label>
                  <label className="ws-field">
                    <span>SSO URL</span>
                    <input className="ws-input mono" type="url" name="samlSsoUrl" required />
                  </label>
                </div>
                <label className="ws-field">
                  <span>Certificate PEM</span>
                  <textarea className="ws-textarea mono" name="samlCertificatePem" required />
                </label>
                <div className="ws-callout">
                  {vi ? 'SAML 2.0 hiện hỗ trợ lưu cấu hình nháp để kiểm tra trước.' : 'SAML 2.0 currently supports draft configuration storage.'}
                </div>
              </>
            )}
            <label className="ws-field">
              <span>{vi ? 'Tên miền cho phép (phân cách bằng dấu phẩy)' : 'Allowed domains (comma-separated)'}</span>
              <input className="ws-input mono" name="domains" placeholder="company.com" />
            </label>
            <div className="btn-group justify-end">
              <button type="button" className="btn btn--secondary btn--sm" onClick={() => setIdpModal(null)}>
                {t('cancel')}
              </button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
                <IconCheck size={14} />
                <span>{vi ? 'Lưu bản nháp' : 'Save draft'}</span>
              </button>
            </div>
          </form>
        )}
      </ModalDialog>

      {/* Disable IdP Confirmation Modal */}
      <ModalDialog
        open={Boolean(disableTarget)}
        title={vi ? 'Tắt kết nối đăng nhập SSO' : 'Disable SSO connection'}
        onClose={() => setDisableTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setDisableTarget(null)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!disableTarget) return
                void action.run(async () => {
                  await mutate('/idp-connections/' + disableTarget.id + '/disable', {})
                  setDisableTarget(null)
                })
              }}
            >
              <IconPower size={13} />
              <span>{vi ? 'Tắt kết nối' : 'Disable'}</span>
            </button>
          </>
        }
      >
        {disableTarget && (
          <div className="ws-callout ws-callout--danger">
            {vi
              ? `Tắt kết nối "${disableTarget.name}" sẽ dừng định tuyến đăng nhập doanh nghiệp qua IdP này cho đến khi kích hoạt lại.`
              : `Disabling "${disableTarget.name}" pauses enterprise SSO login through this provider until re-activated.`}
          </div>
        )}
      </ModalDialog>
    </div>
  )
}

function OrgScimSection({ base, org }: { base: string; org: Org }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const owner = org.role === 'owner'
  const auditAccess = owner || org.role === 'auditor'

  const [version, setVersion] = useState(0)
  const [token, setToken] = useState('')
  const [issueOpen, setIssueOpen] = useState(false)
  const [revokeTarget, setRevokeTarget] = useState<Connector | null>(null)
  const [copied, setCopied] = useState(false)

  const action = useFormAction()
  const connectors = useApiResource<{ items: Connector[] }>(
    auditAccess ? base + '/scim-connectors' : null,
    version,
  )

  const scimBaseUrl = `${window.location.origin}/scim/v2/${org.id}`

  if (!auditAccess) {
    return (
      <div className="workspace-empty">
        {vi
          ? 'Chỉ Chủ sở hữu và Kiểm toán viên mới có quyền truy cập cấu hình SCIM.'
          : 'Only organization owners and auditors can access SCIM directory settings.'}
      </div>
    )
  }

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">SCIM 2.0 Provisioning</span>
          <h1>{vi ? 'Danh bạ SCIM v2' : 'SCIM v2 directory'}</h1>
          <p>
            {vi
              ? 'Cấp bearer token để đồng bộ tự động người dùng và nhóm từ Okta, Entra ID hoặc Google Workspace.'
              : 'Issue scoped bearer tokens for automated user and group provisioning from Okta, Entra ID, or Google Workspace.'}
          </p>
        </div>
        <div className="ws-actions">
          {owner && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => setIssueOpen(true)}
            >
              <IconKeyRound size={14} />
              <span>{vi ? 'Cấp token SCIM' : 'Issue SCIM token'}</span>
            </button>
          )}
        </div>
      </header>

      <div className="ws-copy-row">
        <div className="ws-copy-row-meta">
          <small>SCIM v2 Base URL</small>
          <code className="mono">{scimBaseUrl}</code>
        </div>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(scimBaseUrl)
              setCopied(true)
              window.setTimeout(() => setCopied(false), 1800)
            } catch {
              // Ignore clipboard failures.
            }
          }}
        >
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
          <span>{copied ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
        </button>
      </div>

      <RequestState error={action.error || connectors.error} pending={!connectors.data && connectors.pending} retry={connectors.reload} destination="orgs" />

      {token && (
        <div className="ws-callout ws-callout--success">
          <strong>{vi ? 'Sao chép SCIM Bearer Token ngay bây giờ (chỉ hiển thị một lần)' : 'Copy your SCIM Bearer Token now (shown once)'}</strong>
          <SecretRevealBox secret={token} label="SCIM bearer token" />
        </div>
      )}

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'SCIM Connectors đang quản lý' : 'SCIM connectors'}</h2>
          </div>
        </div>
        {connectors.data && connectors.data.items.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              {vi ? 'Chưa có SCIM connector nào được cấp.' : 'No SCIM connectors issued yet.'}
            </div>
          </div>
        )}
        {connectors.data && connectors.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Tên connector' : 'Connector'}</th>
                  <th>Prefix</th>
                  <th>Scopes</th>
                  <th>{vi ? 'Hết hạn' : 'Expires'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  {owner && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                </tr>
              </thead>
              <tbody>
                {connectors.data.items.map((c) => (
                  <tr key={c.id}>
                    <td className="dt-primary">{c.name}</td>
                    <td><code className="mono">{c.prefix}</code></td>
                    <td>
                      <div className="ws-pills">
                        {c.scopes.map((s) => <span key={s} className="badge mono">{s}</span>)}
                      </div>
                    </td>
                    <td className="dt-secondary">{new Date(c.expiresAt).toLocaleDateString(locale)}</td>
                    <td>
                      <span className={c.status === 'active' ? 'badge badge--success' : 'badge badge--danger'}>
                        {c.status}
                      </span>
                    </td>
                    {owner && (
                      <td className="table-right dt-nowrap">
                        {c.status === 'active' ? (
                          <button
                            type="button"
                            className="btn btn--secondary btn--sm"
                            disabled={action.busy}
                            onClick={() => setRevokeTarget(c)}
                          >
                            <IconTrash size={13} />
                            <span>{vi ? 'Thu hồi' : 'Revoke'}</span>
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

      {/* Issue Token Modal */}
      <ModalDialog
        open={issueOpen}
        title={vi ? 'Cấp SCIM Connector Token mới' : 'Issue new SCIM connector token'}
        onClose={() => setIssueOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault()
            const f = new FormData(e.currentTarget)
            void action.run(async () => {
              const r = await apiRequest<{ bearerToken: string }>(base + '/scim-connectors', {
                method: 'POST',
                expectedUserId: session?.user.id,
                body: {
                  name: String(f.get('name') ?? '').trim(),
                  ttlDays: Number(f.get('ttl')),
                  scopes: f.getAll('scopes'),
                },
              })
              setToken(r.bearerToken)
              setIssueOpen(false)
              setVersion((v) => v + 1)
            })
          }}
        >
          <RequestState error={action.error} destination="orgs" />
          <label className="ws-field">
            <span>{vi ? 'Tên connector' : 'Connector name'}</span>
            <input className="ws-input" name="name" required autoFocus placeholder="Okta Production Sync" />
          </label>
          <label className="ws-field">
            <span>{vi ? 'Thời hạn hiệu lực (ngày, 1–365)' : 'Validity (days, 1–365)'}</span>
            <input className="ws-input" type="number" name="ttl" min={1} max={365} defaultValue={90} required />
          </label>
          <div className="ws-field">
            <span>Scopes</span>
            <div className="ws-checklist">
              {['scim.users', 'scim.groups', 'audit.events.read'].map((s) => (
                <label className="ws-check-card" key={s}>
                  <input type="checkbox" name="scopes" value={s} defaultChecked={s === 'scim.users'} />
                  <span className="mono">{s}</span>
                </label>
              ))}
            </div>
          </div>
          <div className="btn-group justify-end">
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setIssueOpen(false)}>
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <IconKeyRound size={13} />
              <span>{vi ? 'Phát hành token' : 'Issue token'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Revoke SCIM Token Modal */}
      <ModalDialog
        open={Boolean(revokeTarget)}
        title={vi ? 'Thu hồi SCIM Token' : 'Revoke SCIM token'}
        onClose={() => setRevokeTarget(null)}
        footer={
          <>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => setRevokeTarget(null)}>
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!revokeTarget) return
                void action.run(async () => {
                  await apiRequest(base + '/scim-connectors/' + revokeTarget.id, {
                    method: 'DELETE',
                    body: {},
                    expectedUserId: session?.user.id,
                  })
                  setToken('')
                  setRevokeTarget(null)
                  setVersion((v) => v + 1)
                })
              }}
            >
              <IconTrash size={13} />
              <span>{vi ? 'Thu hồi ngay' : 'Revoke token'}</span>
            </button>
          </>
        }
      >
        {revokeTarget && (
          <div className="ws-callout ws-callout--danger">
            {vi
              ? `Thu hồi connector "${revokeTarget.name}" (${revokeTarget.prefix}) sẽ ngắt đồng bộ SCIM đang dùng token này ngay lập tức.`
              : `Revoking "${revokeTarget.name}" (${revokeTarget.prefix}) immediately stops SCIM requests using this token.`}
          </div>
        )}
      </ModalDialog>
    </div>
  )
}

function OrgAuditSection({ base, org }: { base: string; org: Org }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const auditAccess = org.role === 'owner' || org.role === 'auditor'
  const [cursor, setCursor] = useState('')
  const [filter, setFilter] = useState('')

  const audit = useApiResource<{
    items: AuditEvent[]
    nextCursor: string | null
    retentionGapDetected: boolean
  }>(
    auditAccess
      ? base + '/audit/events?limit=25' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
      : null,
  )

  if (!auditAccess) {
    return (
      <div className="workspace-empty">
        {vi
          ? 'Chỉ Chủ sở hữu và Kiểm toán viên mới có quyền xem nhật ký tổ chức.'
          : 'Only organization owners and auditors can view the organization audit log.'}
      </div>
    )
  }

  const normalized = filter.trim().toLowerCase()
  const rows = (audit.data?.items ?? []).filter(
    (e) =>
      !normalized ||
      e.action.toLowerCase().includes(normalized) ||
      e.actor.toLowerCase().includes(normalized),
  )

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{org.name}</span>
          <h1>{vi ? 'Nhật ký kiểm toán tổ chức' : 'Organization audit log'}</h1>
          <p>
            {vi
              ? 'Chuỗi sự kiện bảo mật và vận hành gắn số thứ tự liên tục riêng của tổ chức.'
              : 'Sequential security and governance events scoped to this organization.'}
          </p>
        </div>
        <div className="ws-actions">
          <input
            className="ws-input"
            value={filter}
            placeholder={vi ? 'Lọc theo hành động / tác nhân…' : 'Filter by action or actor…'}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button type="button" className="btn btn--secondary btn--sm" onClick={audit.reload}>
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
        </div>
      </header>

      <RequestState error={audit.error} pending={!audit.data && audit.pending} retry={audit.reload} destination="orgs" />

      {audit.data?.retentionGapDetected && (
        <div className="ws-callout ws-callout--warning">
          {vi
            ? 'Một phần lịch sử cũ hơn đã vượt quá thời gian lưu trữ theo chính sách gói hiện tại.'
            : 'Older audit entries have aged past the retention window for the current plan.'}
        </div>
      )}

      <section className="panel">
        {audit.data && rows.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              {vi ? 'Chưa có sự kiện nào phù hợp.' : 'No matching audit events.'}
            </div>
          </div>
        )}
        {rows.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>{vi ? 'Thời gian' : 'Timestamp'}</th>
                  <th>{vi ? 'Hành động' : 'Action'}</th>
                  <th>{vi ? 'Tác nhân' : 'Actor'}</th>
                  <th className="table-right">{vi ? 'Kết quả' : 'Outcome'}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((ev) => (
                  <tr key={ev.eventId}>
                    <td className="mono dt-secondary">{ev.orgSeq}</td>
                    <td className="dt-secondary dt-nowrap">{formatDateTime(ev.at, locale)}</td>
                    <td><code className="mono">{ev.action}</code></td>
                    <td className="mono dt-secondary">{ev.actor}</td>
                    <td className="table-right">
                      <span className={ev.outcome === 'success' ? 'badge badge--success' : 'badge badge--danger'}>
                        {ev.outcome}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {(cursor || audit.data?.nextCursor) && (
          <div className="panel-footer">
            <div className="ws-actions">
              {cursor && (
                <button type="button" className="btn btn--secondary btn--sm" onClick={() => setCursor('')}>
                  {vi ? 'Trang đầu' : 'First page'}
                </button>
              )}
              {audit.data?.nextCursor && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setCursor(audit.data!.nextCursor!)}
                >
                  {vi ? 'Trang sau' : 'Next page'}
                </button>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
