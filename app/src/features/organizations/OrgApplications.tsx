import { useMemo, useState, type FormEvent } from 'react'
import type { ClientInputPayload, RegisteredClient } from '@/features/applications/clients.api.ts'
import { readClientSave, storeClientSave, takeClientSave } from '@/features/applications/client-save-draft.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { isStepUpError, isUnauthenticatedError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconCheck,
  IconCopy,
  IconEdit,
  IconKeyRound,
  IconPlus,
  IconPower,
  IconRefreshCw,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { SecretRevealBox } from '@/shared/ui/SecretRevealBox.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'

const optionalScopes = ['profile', 'email', 'offline_access'] as const

export function OrgApplications({ base, orgId, role }: { base: string; orgId: string; role: string }) {
  const { locale } = useI18n()
  const { location, navigate } = useRouter()
  const vi = locale === 'vi'
  const [cursors, setCursors] = useState<string[]>([])
  const [copiedId, setCopiedId] = useState('')
  const cursor = cursors.at(-1)
  const root = base + '/clients'
  const list = useApiResource<{ items: RegisteredClient[]; nextCursor: string | null }>(
    root + '?limit=25' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
  )
  const params = new URLSearchParams(location.search)
  const selected = params.get('client')
  const creating = role === 'owner' && !selected && params.get('create') === '1'
  const basePath = location.pathname
  const discoveryUrl = `${window.location.origin}/oidc/.well-known/openid-configuration`

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedId(key)
      window.setTimeout(() => setCopiedId(''), 1800)
    } catch {
      // Ignore clipboard failures.
    }
  }

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">OpenID Connect 1.0</span>
          <h1>{vi ? 'Ứng dụng OIDC của tổ chức' : 'Organization OIDC applications'}</h1>
          <p>
            {vi
              ? 'Đăng ký ứng dụng tích hợp SSO, quản lý Redirect URI, xoay secret và chính sách bắt buộc 2FA.'
              : 'Register SSO client apps, configure redirect URIs, rotate client secrets, and enforce MFA.'}
          </p>
        </div>
        <div className="ws-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={list.reload}
            disabled={list.pending}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          {role === 'owner' && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => navigate(`${basePath}?create=1`)}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Đăng ký ứng dụng' : 'New application'}</span>
            </button>
          )}
        </div>
      </header>

      <div className="ws-copy-row">
        <div className="ws-copy-row-meta">
          <small>OIDC Discovery Endpoint</small>
          <code className="mono">{discoveryUrl}</code>
        </div>
        <button
          type="button"
          className="btn btn--secondary btn--sm"
          onClick={() => void copyValue('discovery', discoveryUrl)}
        >
          {copiedId === 'discovery' ? <IconCheck size={13} /> : <IconCopy size={13} />}
          <span>{copiedId === 'discovery' ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
        </button>
      </div>

      <RequestState
        error={list.error}
        pending={!list.data && list.pending}
        retry={list.reload}
        destination="orgs"
      />

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Danh sách ứng dụng đã đăng ký' : 'Registered clients'}</h2>
            <p className="panel-subtitle">
              {list.data
                ? vi
                  ? `${list.data.items.length}${list.data.nextCursor ? '+' : ''} ứng dụng`
                  : `${list.data.items.length}${list.data.nextCursor ? '+' : ''} applications`
                : ''}
            </p>
          </div>
        </div>

        {list.data && list.data.items.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              <p>
                {vi
                  ? 'Tổ chức chưa đăng ký ứng dụng OIDC nào.'
                  : 'No OIDC applications registered in this organization yet.'}
              </p>
              {role === 'owner' && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  onClick={() => navigate(`${basePath}?create=1`)}
                >
                  <IconPlus size={14} />
                  <span>{vi ? 'Tạo ứng dụng đầu tiên' : 'Register first application'}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {list.data && list.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Ứng dụng' : 'Application'}</th>
                  <th>Client ID</th>
                  <th>{vi ? 'Bảo mật' : 'Security'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th className="table-right">{vi ? 'Cấu hình' : 'Configure'}</th>
                </tr>
              </thead>
              <tbody>
                {list.data.items.map((c) => (
                  <tr key={c.clientId}>
                    <td className="dt-primary">{c.name}</td>
                    <td>
                      <span className="badge mono">{c.clientId}</span>
                    </td>
                    <td>
                      <div className="ws-pills">
                        {c.requireMfa && (
                          <span className="badge badge--success">2FA</span>
                        )}
                        <span className="badge">{c.consent}</span>
                      </div>
                    </td>
                    <td>
                      <span className={c.status === 'active' ? 'badge badge--success' : 'badge badge--danger'}>
                        {c.status === 'active'
                          ? vi
                            ? 'Hoạt động'
                            : 'Active'
                          : vi
                            ? 'Vô hiệu hóa'
                            : 'Disabled'}
                      </span>
                    </td>
                    <td className="table-right dt-nowrap">
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        onClick={() =>
                          navigate(`${basePath}?client=${encodeURIComponent(c.clientId)}`)
                        }
                      >
                        <IconEdit size={13} />
                        <span>{vi ? 'Cấu hình' : 'Configure'}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {(cursor || list.data?.nextCursor) && (
          <div className="panel-footer">
            <div className="ws-actions">
              {cursor && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setCursors((stack) => stack.slice(0, -1))}
                >
                  {vi ? 'Trang trước' : 'Previous'}
                </button>
              )}
              {list.data?.nextCursor && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setCursors((stack) => [...stack, list.data!.nextCursor!])}
                >
                  {vi ? 'Trang sau' : 'Next'}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      <ModalDialog
        open={Boolean(creating || selected)}
        wide
        title={
          selected
            ? `${vi ? 'Cấu hình ứng dụng' : 'Application settings'} · ${selected}`
            : vi
              ? 'Đăng ký ứng dụng OIDC mới'
              : 'Register new OIDC application'
        }
        onClose={() => navigate(basePath)}
      >
        {(creating || selected) && (
          <OrgClientEditor
            key={JSON.stringify([orgId, selected])}
            root={root}
            orgId={orgId}
            selected={selected}
            canEdit={role === 'owner' || role === 'app_admin'}
            basePath={basePath}
            reloadList={list.reload}
          />
        )}
      </ModalDialog>
    </div>
  )
}

function OrgClientEditor({
  root,
  orgId,
  selected,
  canEdit,
  basePath,
  reloadList,
}: {
  root: string
  orgId: string
  selected: string | null
  canEdit: boolean
  basePath: string
  reloadList: () => void
}) {
  const { locale, t } = useI18n()
  const { navigate } = useRouter()
  const { session } = useSession()
  const vi = locale === 'vi'
  const userId = session?.user.id
  const [created, setCreated] = useState<RegisteredClient | null>(null)
  const id = selected ?? created?.clientId
  const target = id ? root + '/' + encodeURIComponent(id) : null
  const detail = useApiResource<RegisteredClient>(target)
  const client = detail.data ?? created
  const action = useFormAction()
  const [secret, setSecret] = useState('')
  const [storageFailed, setStorageFailed] = useState(false)
  const [draft, setDraft] = useState(() => {
    if (!userId || !canEdit) return null
    const saved = readClientSave(userId, { orgId })
    return saved && (saved.version ? selected === saved.input.clientId : !selected) ? saved : null
  })

  const [rotateConfirmOpen, setRotateConfirmOpen] = useState(false)
  const [rotateInput, setRotateInput] = useState('')
  const [statusConfirmOpen, setStatusConfirmOpen] = useState(false)

  const input = draft?.input
  const [authMethod, setAuthMethod] = useState(
    () =>
      input?.tokenEndpointAuthMethod ??
      client?.metadata.token_endpoint_auth_method ??
      'client_secret_basic',
  )
  const [consentMode, setConsentMode] = useState(
    () => input?.consent ?? client?.consent ?? 'explicit',
  )

  const effectiveMethod = client
    ? input?.tokenEndpointAuthMethod ?? authMethod ?? client.metadata.token_endpoint_auth_method
    : authMethod
  const effectiveConsent = client
    ? input?.consent ?? consentMode ?? client.consent
    : consentMode

  const stale = !!client && !!draft && draft.version !== client.version

  const methodOptions = useMemo(
    () => [
      { value: 'client_secret_basic' as const, label: 'client_secret_basic', description: 'HTTP Basic Authorization header' },
      { value: 'client_secret_post' as const, label: 'client_secret_post', description: 'POST form body parameters' },
    ],
    [],
  )

  const consentOptions = useMemo(
    () => [
      { value: 'explicit' as const, label: vi ? 'Hỏi xác nhận (explicit)' : 'Explicit user consent' },
      { value: 'trusted' as const, label: vi ? 'Tin cậy nội bộ (trusted)' : 'Trusted first-party app' },
    ],
    [vi],
  )

  function discardDraft() {
    if (draft) takeClientSave(draft, { orgId })
    setDraft(null)
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!userId || !canEdit || stale || (target && !client)) return
    const f = new FormData(event.currentTarget)
    const text = (k: string) => String(f.get(k) ?? '').trim()
    const urls = (k: string) =>
      text(k)
        .split(/\r?\n/)
        .map((v) => v.trim())
        .filter(Boolean)
    const payload: ClientInputPayload = {
      clientId: text('clientId'),
      name: text('name'),
      redirectUris: urls('redirectUris'),
      postLogoutRedirectUris: urls('logout'),
      scopes: ['openid', ...optionalScopes.filter((s) => f.getAll('scope').includes(s))],
      requireMfa: f.has('mfa'),
      consent: effectiveConsent === 'trusted' ? 'trusted' : 'explicit',
      tokenEndpointAuthMethod:
        effectiveMethod === 'client_secret_post' ? 'client_secret_post' : 'client_secret_basic',
    }
    void action.run(async () => {
      setStorageFailed(false)
      try {
        const saved = await apiRequest<{ client: RegisteredClient; clientSecret?: string }>(
          target ?? root,
          {
            method: target ? 'PUT' : 'POST',
            body: { ...payload, ...(client ? { version: client.version } : {}) },
            expectedUserId: userId,
          },
        )
        discardDraft()
        setCreated(saved.client)
        if (saved.clientSecret) setSecret(saved.clientSecret)
        reloadList()
        detail.reload()
      } catch (error) {
        if (isStepUpError(error) || isUnauthenticatedError(error)) {
          try {
            storeClientSave({ input: payload, version: client?.version, personalPolicy: false }, userId, {
              orgId,
            })
            setDraft(readClientSave(userId, { orgId }))
          } catch {
            setStorageFailed(true)
          }
        }
        throw error
      }
    })
  }

  return (
    <div className="workspace-stack">
      <RequestState
        error={action.error || detail.error}
        pending={!!selected && !client && detail.pending}
        destination="orgs"
        retry={detail.error ? detail.reload : undefined}
      />

      {storageFailed && (
        <div className="ws-callout ws-callout--warning" role="alert">
          {vi
            ? 'Trình duyệt chưa lưu được bản nháp. Hãy sao chép cấu hình trước khi xác thực.'
            : 'Your browser could not retain this draft. Copy the configuration before verifying.'}
        </div>
      )}

      {secret && (
        <div className="ws-callout ws-callout--success">
          <strong>
            {vi
              ? 'Lưu client secret ngay trước khi đóng cửa sổ này'
              : 'Save this client secret before closing this dialog'}
          </strong>
          <div>
            <SecretRevealBox key={secret} secret={secret} />
          </div>
        </div>
      )}

      {!selected && created && (
        <div className="ws-actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => navigate(`${basePath}?client=${encodeURIComponent(created.clientId)}`)}
          >
            {vi ? 'Đã lưu secret · Mở cấu hình ứng dụng' : 'Secret saved · Open application'}
          </button>
        </div>
      )}

      {(!selected ? !created : !!client) && (
        <>
          {draft && (
            <div className="ws-callout ws-callout--warning">
              <p>
                {stale
                  ? vi
                    ? 'Cấu hình trên máy chủ đã đổi. Xem lại cấu hình hiện tại trước khi sửa.'
                    : 'The server configuration changed. Review the current settings before editing.'
                  : vi
                    ? 'Đã khôi phục bản nháp từ phiên trước. Kiểm tra rồi bấm Lưu cấu hình.'
                    : 'Your draft was retained. Review and click Save configuration.'}
              </p>
              <button type="button" className="btn btn--secondary btn--sm" onClick={discardDraft}>
                {vi ? 'Bỏ bản nháp' : 'Discard draft'}
              </button>
            </div>
          )}

          <form
            key={JSON.stringify([client?.clientId, client?.version, draft?.id])}
            className="form-stack"
            onSubmit={save}
          >
            <div className="ws-grid-2">
              <label className="ws-field">
                <span>Client ID</span>
                <input
                  className="ws-input mono"
                  name="clientId"
                  required
                  defaultValue={input?.clientId ?? client?.clientId}
                  readOnly={!!client || !canEdit}
                />
              </label>
              <label className="ws-field">
                <span>{vi ? 'Tên ứng dụng' : 'Application name'}</span>
                <input
                  className="ws-input"
                  name="name"
                  required
                  defaultValue={input?.name ?? client?.name}
                  readOnly={!canEdit}
                />
              </label>
            </div>

            <div className="ws-grid-2">
              <label className="ws-field">
                <span>Redirect URIs ({vi ? 'mỗi dòng 1 URL' : 'one per line'})</span>
                <textarea
                  className="ws-textarea mono"
                  required
                  name="redirectUris"
                  defaultValue={(input?.redirectUris ?? client?.metadata.redirect_uris)?.join('\n')}
                  readOnly={!canEdit}
                />
              </label>
              <label className="ws-field">
                <span>Post-logout URIs ({vi ? 'tùy chọn' : 'optional'})</span>
                <textarea
                  className="ws-textarea mono"
                  name="logout"
                  defaultValue={(
                    input?.postLogoutRedirectUris ?? client?.metadata.post_logout_redirect_uris
                  )?.join('\n')}
                  readOnly={!canEdit}
                />
              </label>
            </div>

            <div className="ws-grid-2">
              <div className="ws-field">
                <span>{vi ? 'Phương thức xác thực client' : 'Client authentication'}</span>
                <SelectField
                  value={effectiveMethod}
                  options={methodOptions}
                  disabled={!canEdit}
                  onChange={(v) => setAuthMethod(v)}
                />
              </div>
              <div className="ws-field">
                <span>{vi ? 'Chính sách chấp thuận (Consent)' : 'Consent policy'}</span>
                <SelectField
                  value={effectiveConsent}
                  options={consentOptions}
                  disabled={!canEdit}
                  onChange={(v) => setConsentMode(v)}
                />
              </div>
            </div>

            <div className="ws-field">
              <span>Scopes (openid {vi ? 'mặc định' : 'always included'})</span>
              <div className="ws-pills">
                {optionalScopes.map((s) => (
                  <label className="ws-check-card" key={s}>
                    <input
                      type="checkbox"
                      name="scope"
                      value={s}
                      disabled={!canEdit}
                      defaultChecked={(input?.scopes ?? client?.scopes)?.includes(s)}
                    />
                    <span className="mono">{s}</span>
                  </label>
                ))}
              </div>
            </div>

            <label className="workspace-check">
              <input
                type="checkbox"
                name="mfa"
                defaultChecked={input?.requireMfa ?? client?.requireMfa ?? true}
                disabled={!canEdit}
              />
              <span>{vi ? 'Bắt buộc xác thực hai lớp (MFA) khi đăng nhập' : 'Require 2FA / MFA on sign-in'}</span>
            </label>

            {canEdit && (
              <div className="btn-group justify-end">
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => navigate(basePath)}
                >
                  {t('cancel')}
                </button>
                <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy || stale}>
                  <IconCheck size={14} />
                  <span>{vi ? 'Lưu cấu hình' : 'Save configuration'}</span>
                </button>
              </div>
            )}
          </form>
        </>
      )}

      {selected && client && target && canEdit && (
        <div className="ws-callout">
          <div className="workspace-title">
            <div>
              <strong>{vi ? 'Thao tác nhạy cảm' : 'Sensitive operations'}</strong>
              <p className="hint">
                {vi
                  ? 'Xoay client secret sẽ vô hiệu hóa secret cũ ngay lập tức.'
                  : 'Rotating client secret immediately invalidates the previous secret.'}
              </p>
            </div>
            <div className="ws-actions">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={action.busy}
                onClick={() => {
                  setRotateInput('')
                  setRotateConfirmOpen(true)
                }}
              >
                <IconKeyRound size={13} />
                <span>{vi ? 'Xoay secret' : 'Rotate secret'}</span>
              </button>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={action.busy || (client.status === 'disabled' && client.disabledByAdmin)}
                onClick={() => setStatusConfirmOpen(true)}
              >
                <IconPower size={13} />
                <span>
                  {client.status === 'active'
                    ? vi
                      ? 'Vô hiệu hóa'
                      : 'Disable'
                    : vi
                      ? 'Kích hoạt lại'
                      : 'Enable'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rotate Secret Confirmation Modal */}
      {client && target && (
        <ModalDialog
          open={rotateConfirmOpen}
          title={vi ? 'Xác nhận xoay Client Secret' : 'Confirm secret rotation'}
          onClose={() => setRotateConfirmOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setRotateConfirmOpen(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className="btn btn--danger-solid btn--sm"
                disabled={action.busy || rotateInput.trim() !== client.clientId}
                onClick={() =>
                  void action.run(async () => {
                    const data = await apiRequest<{ clientSecret: string }>(target + '/secret', {
                      method: 'POST',
                      expectedUserId: userId,
                    })
                    setSecret(data.clientSecret)
                    setRotateConfirmOpen(false)
                    detail.reload()
                    reloadList()
                  })
                }
              >
                <IconKeyRound size={13} />
                <span>{vi ? 'Phát hành secret mới' : 'Rotate secret'}</span>
              </button>
            </>
          }
        >
          <div className="form-stack">
            <p>
              {vi
                ? `Nhập chính xác Client ID (${client.clientId}) để xác nhận xoay secret. Ứng dụng đang chạy cần cập nhật secret mới ngay.`
                : `Type the exact Client ID (${client.clientId}) to rotate this secret. Running servers must be updated with the new secret.`}
            </p>
            <input
              className="ws-input mono"
              value={rotateInput}
              placeholder={client.clientId}
              autoFocus
              onChange={(e) => setRotateInput(e.target.value)}
            />
          </div>
        </ModalDialog>
      )}

      {/* Toggle Status Modal */}
      {client && target && (
        <ModalDialog
          open={statusConfirmOpen}
          title={
            client.status === 'active'
              ? vi
                ? 'Vô hiệu hóa ứng dụng OIDC'
                : 'Disable OIDC application'
              : vi
                ? 'Kích hoạt lại ứng dụng OIDC'
                : 'Enable OIDC application'
          }
          onClose={() => setStatusConfirmOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setStatusConfirmOpen(false)}
              >
                {t('cancel')}
              </button>
              <button
                type="button"
                className={client.status === 'active' ? 'btn btn--danger-solid btn--sm' : 'btn btn--primary btn--sm'}
                disabled={action.busy}
                onClick={() => {
                  const status = client.status === 'active' ? 'disabled' : 'active'
                  void action.run(async () => {
                    await apiRequest(target + '/status', {
                      method: 'PATCH',
                      body: { status },
                      expectedUserId: userId,
                    })
                    setStatusConfirmOpen(false)
                    detail.reload()
                    reloadList()
                  })
                }}
              >
                <span>
                  {client.status === 'active'
                    ? vi
                      ? 'Vô hiệu hóa'
                      : 'Disable'
                    : vi
                      ? 'Kích hoạt'
                      : 'Enable'}
                </span>
              </button>
            </>
          }
        >
          <p>
            {client.status === 'active'
              ? vi
                ? `Người dùng sẽ không thể đăng nhập SSO vào "${client.name}" cho đến khi bạn kích hoạt lại.`
                : `Users will be unable to sign in to "${client.name}" until re-enabled.`
              : vi
                ? `Cho phép ứng dụng "${client.name}" tiếp nhận phiên đăng nhập OIDC trở lại?`
                : `Allow "${client.name}" to accept OIDC sign-ins again?`}
          </p>
        </ModalDialog>
      )}
    </div>
  )
}
