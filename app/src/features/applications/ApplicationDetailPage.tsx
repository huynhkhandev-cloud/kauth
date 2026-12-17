import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { ROUTES } from '@/app/routes.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconArrowLeft,
  IconCheck,
  IconCopy,
  IconKeyRound,
  IconLayers,
  IconLink,
  IconLock,
  IconLogOut,
  IconPlus,
  IconPower,
  IconRefreshCw,
  IconRotateCcw,
  IconSearch,
  IconShieldCheck,
  IconSliders,
  IconTerminal,
  IconUsers,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { SecretRevealBox } from '@/shared/ui/SecretRevealBox.tsx'
import { SelectField, type SelectOption } from '@/shared/ui/SelectField.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatAuditMetadata,
  formatDateTime,
  formatInitials,
  formatShortDate,
  formatShortTime,
  formatUtcTimestamp,
} from '@/shared/utils/format.ts'
import { validateDisplayName, validateRedirectUris } from '@/shared/utils/validation.ts'
import {
  internalClients,
  personalClients,
  type ClientActivityItem,
  type ClientAuthorizedUser,
  type ClientScope,
  type ClientSummary,
  type RegisteredClient,
} from './clients.api.ts'

type DetailTab = 'quickstart' | 'users' | 'settings' | 'activity' | 'security'
type CodeTab = 'env' | 'node' | 'spa' | 'curl'

const ALL_SCOPES: readonly ClientScope[] = ['openid', 'profile', 'email', 'offline_access']

const SCOPE_META: Record<ClientScope, { vi: string; en: string }> = {
  openid: { vi: 'Danh tính cốt lõi', en: 'Core identity' },
  profile: { vi: 'Tên hiển thị & hồ sơ', en: 'Profile & name' },
  email: { vi: 'Địa chỉ email', en: 'Email address' },
  offline_access: { vi: 'Giữ phiên lâu dài', en: 'Stay signed in' },
}

interface SettingsDraft {
  name: string
  redirectUris: string[]
  postLogoutRedirectUris: string[]
  scopes: ClientScope[]
  requireMfa: boolean
  consent: 'explicit' | 'trusted'
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post'
}

function clientToDraft(client: RegisteredClient): SettingsDraft {
  return {
    name: client.name,
    redirectUris:
      (client.metadata.redirect_uris ?? []).length > 0
        ? [...(client.metadata.redirect_uris ?? [])]
        : [''],
    postLogoutRedirectUris: [...(client.metadata.post_logout_redirect_uris ?? [])],
    scopes: [...client.scopes],
    requireMfa: client.requireMfa,
    consent: client.consent,
    tokenEndpointAuthMethod: client.metadata.token_endpoint_auth_method ?? 'client_secret_basic',
  }
}

export function ApplicationDetailPage({
  clientId,
  personal,
}: {
  clientId: string
  personal: boolean
}) {
  const api = personal ? personalClients : internalClients
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const flight = useSingleFlight()

  const [tab, setTab] = useState<DetailTab>('users')
  const [codeTab, setCodeTab] = useState<CodeTab>('env')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const [client, setClient] = useState<RegisteredClient | null>(null)
  const [summary, setSummary] = useState<ClientSummary | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<{ message: string; requestId?: string } | null>(null)

  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

  // Authorized SSO Users state
  const [users, setUsers] = useState<ClientAuthorizedUser[]>([])
  const [usersCursor, setUsersCursor] = useState<string | null>(null)
  const [usersLoading, setUsersLoading] = useState(true)
  const [usersError, setUsersError] = useState<{ message: string; requestId?: string } | null>(null)
  const [userSearchInput, setUserSearchInput] = useState('')
  const [appliedUserSearch, setAppliedUserSearch] = useState('')
  const [revokeUserTarget, setRevokeUserTarget] = useState<ClientAuthorizedUser | null>(null)
  const [confirmRevokeAll, setConfirmRevokeAll] = useState(false)

  // Activity state
  const [activity, setActivity] = useState<ClientActivityItem[]>([])
  const [activityCursor, setActivityCursor] = useState<string | null>(null)
  const [activityLoading, setActivityLoading] = useState(true)
  const [activityError, setActivityError] = useState<{ message: string; requestId?: string } | null>(null)
  const [outcomeFilter, setOutcomeFilter] = useState<'all' | 'success' | 'failure'>('all')

  // Settings form state
  const [draft, setDraft] = useState<SettingsDraft | null>(null)
  const [settingsError, setSettingsError] = useState<{ message: string; requestId?: string } | null>(null)

  // Security modals
  const [confirmRotate, setConfirmRotate] = useState(false)
  const [confirmStatus, setConfirmStatus] = useState<'active' | 'disabled' | null>(null)
  const [oneTimeSecret, setOneTimeSecret] = useState<string | null>(null)

  const backRoute = personal ? ROUTES.accountApplications : ROUTES.internalClients
  const destination = personal ? 'applications' : 'internalClients'

  const copyText = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current))
      }, 1800)
    } catch {
      setCopiedKey(null)
    }
  }, [])

  const loadCore = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      setLoadError(null)
      try {
        const [clientRes, summaryRes] = await Promise.all([
          api.get(clientId, signal),
          api.summary(clientId, signal),
        ])
        if (signal?.aborted) return
        setClient(clientRes)
        setSummary(summaryRes)
        setDraft(clientToDraft(clientRes))
      } catch (err) {
        if (!signal?.aborted) setLoadError(errorSummary(err, locale))
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [api, clientId, locale],
  )

  const loadUsers = useCallback(
    async (options: { cursor?: string; append?: boolean; search?: string } = {}, signal?: AbortSignal) => {
      if (!options.append) setUsersLoading(true)
      setUsersError(null)
      try {
        const page = await api.listUsers(
          clientId,
          { cursor: options.cursor, limit: 25, search: options.search },
          signal,
        )
        if (signal?.aborted) return
        setUsers((prev) => (options.append ? [...prev, ...page.items] : page.items))
        setUsersCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) setUsersError(errorSummary(err, locale))
      } finally {
        if (!signal?.aborted) setUsersLoading(false)
      }
    },
    [api, clientId, locale],
  )

  const loadActivity = useCallback(
    async (
      options: { cursor?: string; append?: boolean; outcome?: 'all' | 'success' | 'failure' } = {},
      signal?: AbortSignal,
    ) => {
      if (!options.append) setActivityLoading(true)
      setActivityError(null)
      try {
        const outcome = options.outcome && options.outcome !== 'all' ? options.outcome : undefined
        const page = await api.listActivity(
          clientId,
          { cursor: options.cursor, limit: 25, outcome },
          signal,
        )
        if (signal?.aborted) return
        setActivity((prev) => (options.append ? [...prev, ...page.items] : page.items))
        setActivityCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) setActivityError(errorSummary(err, locale))
      } finally {
        if (!signal?.aborted) setActivityLoading(false)
      }
    },
    [api, clientId, locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadCore(controller.signal)
    return () => controller.abort()
  }, [loadCore])

  useEffect(() => {
    const controller = new AbortController()
    void loadUsers({ search: appliedUserSearch }, controller.signal)
    return () => controller.abort()
  }, [appliedUserSearch, loadUsers])

  useEffect(() => {
    const controller = new AbortController()
    void loadActivity({ outcome: outcomeFilter }, controller.signal)
    return () => controller.abort()
  }, [loadActivity, outcomeFilter])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    setBanner({ tone: 'danger', ...errorSummary(err, locale) })
  }

  const refreshAll = async () => {
    await Promise.all([
      loadCore(),
      loadUsers({ search: appliedUserSearch }),
      loadActivity({ outcome: outcomeFilter }),
    ])
  }

  const handleRevokeUser = async () => {
    if (!revokeUserTarget) return
    const target = revokeUserTarget
    setRevokeUserTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const res = await api.revokeUser(clientId, target.userId)
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã thu hồi quyền SSO của ${target.name || target.email} (${res.revokedGrants} phiên cấp quyền). Người dùng này sẽ phải đăng nhập và cấp quyền lại.`
            : `Revoked SSO access for ${target.name || target.email} (${res.revokedGrants} grant(s)). They will need to sign in again.`,
        })
        await refreshAll()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleRevokeAll = async () => {
    setConfirmRevokeAll(false)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const res = await api.revokeAll(clientId)
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã thu hồi toàn bộ ${res.revokedGrants} phiên cấp quyền SSO và tăng phiên bản chính sách ứng dụng.`
            : `Revoked ${res.revokedGrants} active SSO grant(s) and advanced the application policy version.`,
        })
        await refreshAll()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleRotateSecret = async () => {
    setConfirmRotate(false)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const { clientSecret } = await api.rotate(clientId)
        setOneTimeSecret(clientSecret)
        await refreshAll()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleToggleStatus = async () => {
    if (!confirmStatus || !client) return
    const next = confirmStatus
    setConfirmStatus(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await api.setStatus(client.clientId, next)
        setBanner({
          tone: 'success',
          message:
            next === 'disabled'
              ? vi
                ? `Đã tắt ứng dụng ${client.name}. Toàn bộ phiên kết nối mới đã bị chặn.`
                : `${client.name} has been disabled. New sign-ins are blocked.`
              : vi
                ? `Đã bật lại ứng dụng ${client.name}.`
                : `${client.name} is now active again.`,
        })
        await refreshAll()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleSaveSettings = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!client || !draft || !session) return
    setSettingsError(null)
    setBanner(null)
    setStepUpState(null)

    const nameErr = validateDisplayName(draft.name, locale)
    if (nameErr) {
      setSettingsError({ message: nameErr })
      return
    }
    const redirectUris = draft.redirectUris.map((u) => u.trim()).filter(Boolean)
    const redirectErr = validateRedirectUris(redirectUris, true, locale)
    if (redirectErr) {
      setSettingsError({ message: redirectErr })
      return
    }
    const postLogoutRedirectUris = draft.postLogoutRedirectUris.map((u) => u.trim()).filter(Boolean)
    const logoutErr = validateRedirectUris(postLogoutRedirectUris, false, locale)
    if (logoutErr) {
      setSettingsError({ message: logoutErr })
      return
    }
    if (draft.scopes.includes('offline_access') && draft.consent !== 'explicit') {
      setSettingsError({
        message: vi
          ? 'Quyền giữ phiên lâu dài (offline_access) bắt buộc phải hỏi sự đồng ý của người dùng.'
          : 'Offline access requires explicit user consent.',
      })
      return
    }

    await flight.run(async () => {
      try {
        const res = await api.update(
          client.clientId,
          {
            clientId: client.clientId,
            name: draft.name.trim(),
            redirectUris,
            postLogoutRedirectUris,
            scopes: draft.scopes,
            requireMfa: draft.requireMfa,
            consent: draft.consent,
            tokenEndpointAuthMethod: draft.tokenEndpointAuthMethod,
            version: client.version,
          },
          session.user.id,
        )
        setClient(res.client)
        setDraft(clientToDraft(res.client))
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã lưu cấu hình mới (v${res.client.version}). Các phiên cũ của ứng dụng sẽ cần đăng nhập lại.`
            : `Settings saved (v${res.client.version}). Existing sessions for this application will need to sign in again.`,
        })
        await Promise.all([
          loadCore(),
          loadUsers({ search: appliedUserSearch }),
          loadActivity({ outcome: outcomeFilter }),
        ])
      } catch (err) {
        if (isStepUpError(err)) {
          setStepUpState({ requirePassword: isPasswordStepUpError(err) })
        } else {
          setSettingsError(errorSummary(err, locale))
        }
      }
    })
  }

  const settingsDirty = useMemo(() => {
    if (!client || !draft) return false
    const cleanRedirects = draft.redirectUris.map((u) => u.trim()).filter(Boolean)
    const cleanLogouts = draft.postLogoutRedirectUris.map((u) => u.trim()).filter(Boolean)
    const sameList = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i])
    return (
      draft.name.trim() !== client.name ||
      !sameList(cleanRedirects, client.metadata.redirect_uris ?? []) ||
      !sameList(cleanLogouts, client.metadata.post_logout_redirect_uris ?? []) ||
      !sameList(draft.scopes, client.scopes) ||
      draft.requireMfa !== client.requireMfa ||
      draft.consent !== client.consent ||
      draft.tokenEndpointAuthMethod !==
        (client.metadata.token_endpoint_auth_method ?? 'client_secret_basic')
    )
  }, [client, draft])

  const issuer = `${window.location.origin}/oidc`
  const primaryRedirect = client?.metadata.redirect_uris?.[0] ?? 'https://your-app.example.com/auth/callback'
  const primaryPostLogout = client?.metadata.post_logout_redirect_uris?.[0] ?? 'https://your-app.example.com/'
  const scopeList = client?.scopes.join(' ') ?? 'openid profile email'

  const endpoints = useMemo(
    () => [
      { key: 'issuer', label: 'Issuer URL', value: issuer },
      { key: 'discovery', label: 'Discovery (.well-known)', value: `${issuer}/.well-known/openid-configuration` },
      { key: 'auth', label: 'Authorization Endpoint', value: `${issuer}/auth` },
      { key: 'token', label: 'Token Endpoint', value: `${issuer}/token` },
      { key: 'userinfo', label: 'UserInfo Endpoint', value: `${issuer}/me` },
      { key: 'jwks', label: 'JWKS Public Keys', value: `${issuer}/jwks` },
      { key: 'logout', label: 'End Session (RP Logout)', value: `${issuer}/session/end` },
      { key: 'revoke', label: 'Token Revocation (RFC 7009)', value: `${issuer}/token/revocation` },
    ],
    [issuer],
  )

  const codeSnippets = useMemo<Record<CodeTab, string>>(() => {
    const cid = client?.clientId ?? clientId
    const authMethod = client?.metadata.token_endpoint_auth_method ?? 'client_secret_basic'
    return {
      env: `KSSO_ISSUER=${issuer}
KSSO_CLIENT_ID=${cid}
KSSO_CLIENT_SECRET=<your-one-time-client-secret>
KSSO_REDIRECT_URI=${primaryRedirect}
KSSO_POST_LOGOUT_URI=${primaryPostLogout}
KSSO_SCOPES="${scopeList}"`,
      node: `import * as client from 'openid-client'

const config = await client.discovery(
  new URL('${issuer}'),
  '${cid}',
  process.env.KSSO_CLIENT_SECRET,
)

// 1. Build Authorization Code + PKCE (S256) URL
const codeVerifier = client.randomPKCECodeVerifier()
const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier)
const state = client.randomState()

const redirectTo = client.buildAuthorizationUrl(config, {
  redirect_uri: '${primaryRedirect}',
  scope: '${scopeList}',
  code_challenge: codeChallenge,
  code_challenge_method: 'S256',
  state,
})

// 2. Exchange callback code for ID Token & Access Token
const tokens = await client.authorizationCodeGrant(config, currentUrl, {
  pkceCodeVerifier: codeVerifier,
  expectedState: state,
})
const claims = tokens.claims() // { sub, amr, acr, auth_time }`,
      spa: `// Build Authorization Request URL (PKCE S256 required)
const params = new URLSearchParams({
  client_id: '${cid}',
  response_type: 'code',
  redirect_uri: '${primaryRedirect}',
  scope: '${scopeList}',
  code_challenge: base64UrlSha256(codeVerifier),
  code_challenge_method: 'S256',
  state: crypto.randomUUID(),
  nonce: crypto.randomUUID(),
})

window.location.assign('${issuer}/auth?' + params.toString())`,
      curl:
        authMethod === 'client_secret_post'
          ? `# Exchange Authorization Code (client_secret_post)
curl -X POST "${issuer}/token" \\
  -H "Content-Type: application/x-www-form-urlencoded" \\
  -d "grant_type=authorization_code" \\
  -d "client_id=${cid}" \\
  -d "client_secret=$KSSO_CLIENT_SECRET" \\
  -d "code=$AUTH_CODE" \\
  -d "redirect_uri=${primaryRedirect}" \\
  -d "code_verifier=$PKCE_VERIFIER"

# Fetch UserInfo with Access Token
curl "${issuer}/me" \\
  -H "Authorization: Bearer $ACCESS_TOKEN"`
          : `# Exchange Authorization Code (client_secret_basic)
curl -X POST "${issuer}/token" \\
  -u "${cid}:$KSSO_CLIENT_SECRET" \\
  -H "Content-Type: application/x-www-form-urlencoded" \\
  -d "grant_type=authorization_code" \\
  -d "code=$AUTH_CODE" \\
  -d "redirect_uri=${primaryRedirect}" \\
  -d "code_verifier=$PKCE_VERIFIER"

# Fetch UserInfo with Access Token
curl "${issuer}/me" \\
  -H "Authorization: Bearer $ACCESS_TOKEN"`,
    }
  }, [client, clientId, issuer, primaryPostLogout, primaryRedirect, scopeList])

  const isActive = client?.status === 'active'
  const personalPolicy = Boolean(personal || client?.personal)

  return (
    <>
      <div className="apd-back-row">
        <Link className="apd-back-link" to={backRoute}>
          <IconArrowLeft size={15} />
          <span>
            {personal
              ? vi
                ? 'Quay lại Ứng dụng của tôi'
                : 'Back to My applications'
              : vi
                ? 'Quay lại Ứng dụng OIDC'
                : 'Back to OIDC applications'}
          </span>
        </Link>
      </div>

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải chi tiết ứng dụng...' : 'Loading application details...'}
          </div>
        </div>
      ) : loadError || !client || !draft ? (
        <div className="panel panel-body stack-md">
          <Alert
            tone="danger"
            message={
              loadError?.message ??
              (vi ? 'Không tìm thấy ứng dụng này.' : 'This application could not be found.')
            }
            requestId={loadError?.requestId}
          />
          <div className="btn-group">
            <Link className="btn btn--secondary btn--sm" to={backRoute}>
              <IconArrowLeft size={14} />
              <span>{vi ? 'Quay lại danh sách' : 'Back to list'}</span>
            </Link>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => void loadCore()}>
              <IconRefreshCw size={14} />
              <span>{vi ? 'Thử lại' : 'Retry'}</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Sculpted Monochrome Application Hero */}
          <section className="ov-hero" aria-label={client.name}>
            <div className="ov-hero-identity">
              <div className="ov-hero-avatar-wrap">
                <span className="ov-hero-avatar" aria-hidden="true">
                  {formatInitials(client.name, client.clientId)}
                </span>
                {isActive && <span className="ov-hero-presence" aria-hidden="true" />}
              </div>

              <div className="ov-hero-copy">
                <span className="ov-hero-eyebrow">
                  {personalPolicy
                    ? vi
                      ? 'Ứng dụng OIDC cá nhân'
                      : 'Personal OIDC application'
                    : vi
                      ? 'Ứng dụng OIDC tổ chức'
                      : 'Organization OIDC application'}
                </span>
                <h1 className="ov-hero-title">{client.name}</h1>
                <div className="ov-hero-meta">
                  <span className={isActive ? 'badge badge--success' : 'badge badge--danger'}>
                    {isActive ? (vi ? 'Đang hoạt động' : 'Active') : vi ? 'Đã tắt' : 'Disabled'}
                  </span>
                  <span className="ap-issuer-pill">
                    <IconTerminal size={12} />
                    <span>{client.clientId}</span>
                    <button
                      type="button"
                      className="ov-copy-mini"
                      onClick={() => void copyText('hero-cid', client.clientId)}
                    >
                      {copiedKey === 'hero-cid' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                      <span>{copiedKey === 'hero-cid' ? t('copied') : t('copy')}</span>
                    </button>
                  </span>
                  <span className="ov-meta-pill ov-meta-pill--mono">v{client.version}</span>
                  {client.requireMfa && (
                    <span className="ov-meta-pill">
                      <IconShieldCheck size={12} />
                      <span>{vi ? 'Bắt buộc 2FA' : '2FA enforced'}</span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            <div className="ov-hero-actions">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={flight.pending}
                onClick={() => setConfirmRotate(true)}
              >
                <IconRefreshCw size={14} />
                <span>{vi ? 'Đổi mã bí mật' : 'Rotate secret'}</span>
              </button>
              <button
                type="button"
                className={isActive ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm'}
                disabled={flight.pending || (personal && client.disabledByAdmin)}
                title={
                  personal && client.disabledByAdmin
                    ? vi
                      ? 'Quản trị viên đã tắt ứng dụng này'
                      : 'Disabled by an administrator'
                    : undefined
                }
                onClick={() => setConfirmStatus(isActive ? 'disabled' : 'active')}
              >
                <IconPower size={14} />
                <span>{isActive ? (vi ? 'Tắt ứng dụng' : 'Disable app') : vi ? 'Bật lại' : 'Enable app'}</span>
              </button>
            </div>
          </section>

          {/* 4 Live Monochrome Telemetry KPI Cards */}
          <section className="ov-kpi-grid" aria-label={vi ? 'Số liệu SSO ứng dụng' : 'SSO telemetry'}>
            <button
              type="button"
              className="ov-kpi-card"
              onClick={() => setTab('users')}
            >
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconUsers size={17} />
                </span>
                <span className="badge">{vi ? 'Đang hoạt động' : 'Live'}</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Người dùng SSO' : 'Authorized SSO users'}</span>
                <span className="ov-kpi-value">{summary ? summary.activeUsers : '—'}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {summary
                    ? vi
                      ? `${summary.activeGrants} phiên cấp quyền đang hiệu lực`
                      : `${summary.activeGrants} active OIDC grant(s)`
                    : '—'}
                </span>
              </div>
            </button>

            <button
              type="button"
              className="ov-kpi-card"
              onClick={() => setTab('activity')}
            >
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconActivity size={17} />
                </span>
                <span className="badge">7d</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Lượt đăng nhập (7 ngày)' : 'Sign-ins (7 days)'}</span>
                <span className="ov-kpi-value">{summary ? summary.signIns7d : '—'}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {summary
                    ? vi
                      ? `${summary.signIns24h} lượt trong 24 giờ qua`
                      : `${summary.signIns24h} in the last 24h`
                    : '—'}
                </span>
              </div>
            </button>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconKeyRound size={17} />
                </span>
                <span className="badge mono">offline</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">
                  {vi ? 'Giữ phiên dài hạn' : 'Offline refresh users'}
                </span>
                <span className="ov-kpi-value">{summary ? summary.offlineAccessUsers : '—'}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {client.scopes.includes('offline_access')
                    ? vi
                      ? 'Đang bật cấp Refresh Token'
                      : 'Refresh tokens enabled'
                    : vi
                      ? 'Chưa bật quyền offline_access'
                      : 'offline_access not enabled'}
                </span>
              </div>
            </article>

            <button
              type="button"
              className="ov-kpi-card"
              onClick={() => setTab('activity')}
            >
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconShieldCheck size={17} />
                </span>
                <span
                  className={
                    summary && summary.failedSignIns7d > 0 ? 'badge badge--warning' : 'badge badge--success'
                  }
                >
                  {summary ? `${summary.failedSignIns7d} ${vi ? 'hủy' : 'cancelled'}` : '—'}
                </span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Đăng nhập gần nhất' : 'Last SSO sign-in'}</span>
                <span className="ov-kpi-value ov-kpi-value--text">
                  {summary?.lastSignInAt
                    ? formatDateTime(summary.lastSignInAt, locale)
                    : vi
                      ? 'Chưa có'
                      : 'None yet'}
                </span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {summary
                    ? vi
                      ? `Cập nhật ${formatDateTime(summary.updatedAt, locale)}`
                      : `Updated ${formatDateTime(summary.updatedAt, locale)}`
                    : '—'}
                </span>
              </div>
            </button>
          </section>

          {stepUpState && (
            <StepUpNotice destination={destination} requirePassword={stepUpState.requirePassword} />
          )}
          {banner && (
            <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
          )}

          {/* 5-Tab Pro Navigation Bar */}
          <div className="apd-tabs" role="tablist" aria-label={vi ? 'Mục quản lý ứng dụng' : 'Application sections'}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'users'}
              className={tab === 'users' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('users')}
            >
              <IconUsers size={15} />
              <span>{vi ? 'Người dùng SSO' : 'SSO users'}</span>
              {summary && <span className="apd-tab-count">{summary.activeUsers}</span>}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'quickstart'}
              className={tab === 'quickstart' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('quickstart')}
            >
              <IconTerminal size={15} />
              <span>{vi ? 'Tích hợp & Endpoints' : 'Quickstart & endpoints'}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'settings'}
              className={tab === 'settings' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('settings')}
            >
              <IconSliders size={15} />
              <span>{vi ? 'Cấu hình OIDC' : 'OIDC settings'}</span>
              {settingsDirty && <span className="ov-dirty-dot" aria-hidden="true" />}
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'activity'}
              className={tab === 'activity' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('activity')}
            >
              <IconActivity size={15} />
              <span>{vi ? 'Nhật ký đăng nhập' : 'Sign-in activity'}</span>
            </button>

            <button
              type="button"
              role="tab"
              aria-selected={tab === 'security'}
              className={tab === 'security' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('security')}
            >
              <IconShieldCheck size={15} />
              <span>{vi ? 'Bảo mật & Vùng nguy hiểm' : 'Credentials & danger zone'}</span>
            </button>
          </div>

          {/* ============ TAB 1: SSO USERS & GRANTS MANAGEMENT ============ */}
          {tab === 'users' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconUsers size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Người dùng đang đăng nhập qua SSO' : 'Authorized SSO users'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Danh sách tài khoản đang có phiên cấp quyền (OIDC Grant) hợp lệ trên ứng dụng này. Thu hồi sẽ vô hiệu hóa ngay Access & Refresh Token của người dùng đó.'
                        : 'Accounts with active OIDC grants on this application. Revoking immediately invalidates their active tokens and forces fresh sign-in.'}
                    </p>
                  </div>
                </div>

                <div className="btn-group">
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={usersLoading}
                    onClick={() => void loadUsers({ search: appliedUserSearch })}
                  >
                    <IconRefreshCw size={13} />
                    <span>{vi ? 'Làm mới' : 'Refresh'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    disabled={flight.pending || users.length === 0}
                    onClick={() => setConfirmRevokeAll(true)}
                  >
                    <IconLogOut size={13} />
                    <span>{vi ? 'Thu hồi tất cả' : 'Revoke all users'}</span>
                  </button>
                </div>
              </div>

              <form
                className="ap-toolbar"
                onSubmit={(event) => {
                  event.preventDefault()
                  setAppliedUserSearch(userSearchInput.trim())
                }}
              >
                <div className="ap-search-wrap">
                  <div className="field-box ap-search-box">
                    <span className="field-box-icon">
                      <IconSearch size={14} />
                    </span>
                    <input
                      type="text"
                      className="field-box-input"
                      value={userSearchInput}
                      placeholder={vi ? 'Tìm theo tên, email hoặc subject...' : 'Search by name, email, or sub...'}
                      aria-label={vi ? 'Tìm người dùng SSO' : 'Search authorized users'}
                      onChange={(event) => setUserSearchInput(event.target.value)}
                    />
                    {userSearchInput.length > 0 && (
                      <button
                        type="button"
                        className="field-box-clear"
                        aria-label={vi ? 'Xóa tìm kiếm' : 'Clear search'}
                        onClick={() => {
                          setUserSearchInput('')
                          setAppliedUserSearch('')
                        }}
                      >
                        <IconX size={13} />
                      </button>
                    )}
                  </div>
                </div>
                <div className="ap-toolbar-right">
                  <button type="submit" className="btn btn--secondary btn--sm" disabled={usersLoading}>
                    <IconSearch size={13} />
                    <span>{vi ? 'Tìm kiếm' : 'Search'}</span>
                  </button>
                </div>
              </form>

              {usersError && (
                <div className="panel-body">
                  <Alert tone="danger" message={usersError.message} requestId={usersError.requestId} />
                </div>
              )}

              {usersLoading ? (
                <div className="loading-screen">
                  {vi ? 'Đang tải danh sách người dùng SSO...' : 'Loading authorized SSO users...'}
                </div>
              ) : users.length === 0 ? (
                <div className="ov-empty">
                  <span className="ov-empty-emblem" aria-hidden="true">
                    <IconUsers size={22} />
                  </span>
                  <h3 className="ov-empty-title">
                    {appliedUserSearch
                      ? vi
                        ? 'Không tìm thấy người dùng nào khớp từ khóa'
                        : 'No authorized users match your search'
                      : vi
                        ? 'Chưa có người dùng nào đăng nhập SSO vào ứng dụng này'
                        : 'No users have signed in to this application yet'}
                  </h3>
                  <p className="ov-empty-desc">
                    {appliedUserSearch
                      ? vi
                        ? 'Thử nhập email hoặc tên khác, hoặc xóa bộ lọc tìm kiếm.'
                        : 'Try another name or email, or clear the active search.'
                      : vi
                        ? 'Khi người dùng hoàn tất đăng nhập OIDC vào ứng dụng của bạn, thông tin tài khoản, quyền đã cấp và nút thu hồi sẽ xuất hiện tại đây.'
                        : 'Once users complete OIDC sign-in for this application, their granted permissions, expiry, and revocation controls will appear here.'}
                  </p>
                  {appliedUserSearch ? (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => {
                        setUserSearchInput('')
                        setAppliedUserSearch('')
                      }}
                    >
                      <IconX size={13} />
                      <span>{vi ? 'Xóa bộ lọc' : 'Clear search'}</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      onClick={() => setTab('quickstart')}
                    >
                      <IconTerminal size={14} />
                      <span>{vi ? 'Xem hướng dẫn tích hợp OIDC' : 'View OIDC quickstart'}</span>
                    </button>
                  )}
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Người dùng' : 'User'}</th>
                        <th>{vi ? 'Quyền (Scopes)' : 'Scopes'}</th>
                        <th>{vi ? 'Cấp quyền gần nhất' : 'Last authorized'}</th>
                        <th>{vi ? 'Hiệu lực đến' : 'Grant expires'}</th>
                        <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {users.map((u) => (
                        <tr key={u.userId}>
                          <td>
                            <div className="dt-entity">
                              <span className="dt-avatar" aria-hidden="true">
                                {formatInitials(u.name, u.email)}
                              </span>
                              <div className="dt-entity-copy">
                                <div className="dt-entity-top">
                                  <span className="dt-entity-name" title={u.name || u.email}>
                                    {u.name || u.email}
                                  </span>
                                  {u.emailVerified && (
                                    <span className="dt-micro-tag">
                                      <IconCheck size={10} />
                                    </span>
                                  )}
                                  {u.offlineAccess && (
                                    <span className="dt-micro-tag mono">offline</span>
                                  )}
                                </div>
                                <span className="dt-entity-sub" title={u.email}>
                                  {u.email} · {u.grantCount} grant(s)
                                </span>
                              </div>
                            </div>
                          </td>
                          <td className="dt-nowrap">
                            <div className="dt-chips" title={u.scopes.join(', ')}>
                              {u.scopes.slice(0, 2).map((scope) => (
                                <span key={scope} className="dt-pill dt-pill--muted">
                                  {scope}
                                </span>
                              ))}
                              {u.scopes.length > 2 && (
                                <span className="dt-pill dt-pill--muted">
                                  +{u.scopes.length - 2}
                                </span>
                              )}
                            </div>
                          </td>
                          <td className="dt-num">
                            <div className="dt-time">
                              <span className="dt-time-main">
                                {formatShortDate(u.lastAuthorizedAt, locale)}
                              </span>
                              <span className="dt-time-sub">
                                {formatShortTime(u.lastAuthorizedAt, locale)}
                              </span>
                            </div>
                          </td>
                          <td className="dt-num">
                            <div className="dt-time">
                              <span className="dt-time-main">
                                {formatShortDate(u.expiresAt, locale)}
                              </span>
                              <span className="dt-time-sub">
                                {formatShortTime(u.expiresAt, locale)}
                              </span>
                            </div>
                          </td>
                          <td className="table-right dt-nowrap">
                            <button
                              type="button"
                              className="btn btn--danger btn--sm"
                              disabled={flight.pending}
                              onClick={() => setRevokeUserTarget(u)}
                            >
                              <IconLogOut size={13} />
                              <span>{vi ? 'Thu hồi' : 'Revoke'}</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {usersCursor && (
                <div className="panel-footer">
                  <span className="hint">
                    {vi ? 'Vẫn còn người dùng khác' : 'More authorized users available'}
                  </span>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={usersLoading}
                    onClick={() =>
                      void loadUsers({
                        cursor: usersCursor,
                        append: true,
                        search: appliedUserSearch,
                      })
                    }
                  >
                    {vi ? 'Tải thêm' : 'Load more'}
                  </button>
                </div>
              )}
            </section>
          )}

          {/* ============ TAB 2: QUICKSTART & OIDC ENDPOINTS ============ */}
          {tab === 'quickstart' && (
            <div className="stack-md">
              <section className="panel ov-card ov-card--full">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconLink size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Thông số giao thức & OIDC Endpoints' : 'Protocol profile & OIDC endpoints'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Tự động điền đúng domain máy chủ hiện tại. Mọi luồng ủy quyền đều bắt buộc PKCE S256 và ký ID Token bằng RS256.'
                          : 'Auto-populated for this issuer. All authorization flows enforce PKCE S256 and RS256 signed ID tokens.'}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="panel-body stack-md">
                  <div className="apd-spec-grid">
                    <div className="apd-spec-item">
                      <span className="apd-spec-k">Grant Types</span>
                      <span className="apd-spec-v">
                        {(client.metadata.grant_types ?? ['authorization_code']).join(', ')}
                      </span>
                    </div>
                    <div className="apd-spec-item">
                      <span className="apd-spec-k">PKCE Method</span>
                      <span className="apd-spec-v">S256 ({vi ? 'Bắt buộc' : 'Required'})</span>
                    </div>
                    <div className="apd-spec-item">
                      <span className="apd-spec-k">ID Token Signing</span>
                      <span className="apd-spec-v">
                        {client.metadata.id_token_signed_response_alg ?? 'RS256'}
                      </span>
                    </div>
                    <div className="apd-spec-item">
                      <span className="apd-spec-k">Token Auth</span>
                      <span className="apd-spec-v">
                        {client.metadata.token_endpoint_auth_method ?? 'client_secret_basic'}
                      </span>
                    </div>
                  </div>

                  <div className="apd-endpoints">
                    {endpoints.map((ep) => (
                      <div key={ep.key} className="apd-endpoint-tile">
                        <div className="apd-endpoint-head">
                          <span className="apd-endpoint-label">{ep.label}</span>
                          <button
                            type="button"
                            className="ov-copy-mini"
                            onClick={() => void copyText(`ep:${ep.key}`, ep.value)}
                          >
                            {copiedKey === `ep:${ep.key}` ? (
                              <IconCheck size={11} />
                            ) : (
                              <IconCopy size={11} />
                            )}
                            <span>{copiedKey === `ep:${ep.key}` ? t('copied') : t('copy')}</span>
                          </button>
                        </div>
                        <span className="apd-endpoint-val">{ep.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              </section>

              <section className="panel ov-card ov-card--full">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconTerminal size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Mã mẫu tích hợp nhanh' : 'Context-aware integration quickstart'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? `Đã điền sẵn Client ID (${client.clientId}), Issuer và Callback URL của ứng dụng này.`
                          : `Pre-filled with this application's Client ID (${client.clientId}), Issuer, and Callback URL.`}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="apd-code-bar">
                  <div className="ap-segment" role="tablist" aria-label="Code examples">
                    {(
                      [
                        ['env', '.env'],
                        ['node', 'Node.js / Next.js'],
                        ['spa', 'Browser PKCE'],
                        ['curl', 'cURL'],
                      ] as const
                    ).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        role="tab"
                        aria-selected={codeTab === id}
                        className={codeTab === id ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                        onClick={() => setCodeTab(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => void copyText(`code:${codeTab}`, codeSnippets[codeTab])}
                  >
                    {copiedKey === `code:${codeTab}` ? <IconCheck size={13} /> : <IconCopy size={13} />}
                    <span>{copiedKey === `code:${codeTab}` ? t('copied') : t('copy')}</span>
                  </button>
                </div>

                <pre className="apd-code-pre">
                  <code>{codeSnippets[codeTab]}</code>
                </pre>
              </section>
            </div>
          )}

          {/* ============ TAB 3: INLINE OIDC SETTINGS EDITOR ============ */}
          {tab === 'settings' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconSliders size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">{vi ? 'Cấu hình ứng dụng OIDC' : 'OIDC configuration'}</h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Thay đổi cấu hình sẽ tăng phiên bản chính sách và yêu cầu người dùng đăng nhập lại để đảm bảo an toàn.'
                        : 'Saving changes bumps the policy version and requires existing users to sign in again.'}
                    </p>
                  </div>
                </div>
                {settingsDirty ? (
                  <span className="ov-dirty-pill">
                    <span className="ov-dirty-dot" aria-hidden="true" />
                    <span>{vi ? 'Chưa lưu' : 'Unsaved changes'}</span>
                  </span>
                ) : (
                  <span className="badge">{vi ? 'Đã đồng bộ' : 'Synced'}</span>
                )}
              </div>

              <div className="panel-body ov-card-body">
                {settingsError && (
                  <div className="mt-12">
                    <Alert
                      tone="danger"
                      message={settingsError.message}
                      requestId={settingsError.requestId}
                    />
                  </div>
                )}

                <form className="ov-form" onSubmit={handleSaveSettings}>
                  <div className="form-stack">
                    <div className="ap-form-cols">
                      <div className="field">
                        <div className="field-row">
                          <label className="label" htmlFor="det-name">
                            {vi ? 'Tên hiển thị' : 'Display name'}
                          </label>
                          <span className="field-counter">{draft.name.length}/100</span>
                        </div>
                        <div className="field-box">
                          <span className="field-box-icon">
                            <IconLayers size={15} />
                          </span>
                          <input
                            id="det-name"
                            className="field-box-input"
                            type="text"
                            maxLength={100}
                            value={draft.name}
                            required
                            disabled={flight.pending}
                            onChange={(event) =>
                              setDraft((prev) => (prev ? { ...prev, name: event.target.value } : prev))
                            }
                          />
                        </div>
                      </div>

                      <div className="field">
                        <label className="label" htmlFor="det-client-id">
                          {vi ? 'Mã định danh (Client ID)' : 'Client ID'}
                        </label>
                        <div className="field-box field-box--locked">
                          <span className="field-box-icon">
                            <IconTerminal size={15} />
                          </span>
                          <input
                            id="det-client-id"
                            className="field-box-input mono"
                            type="text"
                            value={client.clientId}
                            disabled
                          />
                          <span className="field-box-pill">
                            <IconLock size={11} />
                            <span>v{client.version}</span>
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Callback URIs Row Manager */}
                    <div className="field">
                      <div className="field-row">
                        <label className="label">
                          {vi ? 'Địa chỉ quay lại sau đăng nhập (Redirect URIs)' : 'Allowed callback URLs'}
                        </label>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending || draft.redirectUris.length >= 20}
                          onClick={() =>
                            setDraft((prev) =>
                              prev ? { ...prev, redirectUris: [...prev.redirectUris, ''] } : prev,
                            )
                          }
                        >
                          <IconPlus size={13} />
                          <span>{vi ? 'Thêm URL' : 'Add URL'}</span>
                        </button>
                      </div>
                      <div className="apd-uri-editor">
                        {draft.redirectUris.map((uri, index) => (
                          <div key={index} className="apd-uri-row">
                            <div className="field-box">
                              <span className="field-box-icon">
                                <IconLink size={14} />
                              </span>
                              <input
                                className="field-box-input mono"
                                type="text"
                                placeholder="https://app.example.com/auth/callback"
                                value={uri}
                                required={index === 0}
                                disabled={flight.pending}
                                onChange={(event) => {
                                  const next = [...draft.redirectUris]
                                  next[index] = event.target.value
                                  setDraft((prev) => (prev ? { ...prev, redirectUris: next } : prev))
                                }}
                              />
                            </div>
                            {draft.redirectUris.length > 1 && (
                              <button
                                type="button"
                                className="db-trigger-btn"
                                aria-label={vi ? 'Xóa địa chỉ' : 'Remove URL'}
                                disabled={flight.pending}
                                onClick={() => {
                                  const next = draft.redirectUris.filter((_, i) => i !== index)
                                  setDraft((prev) => (prev ? { ...prev, redirectUris: next } : prev))
                                }}
                              >
                                <IconX size={15} />
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                      <span className="hint">
                        {vi
                          ? 'Chấp nhận địa chỉ HTTP hoặc HTTPS chính xác (không chứa dấu # hoặc ký tự thừa).'
                          : 'Exact HTTP or HTTPS URLs (without fragments or whitespace).'}
                      </span>
                    </div>

                    {/* Post-logout URIs Row Manager */}
                    <div className="field">
                      <div className="field-row">
                        <label className="label">
                          {vi ? 'Địa chỉ sau khi đăng xuất (tùy chọn)' : 'Post-logout redirect URLs (optional)'}
                        </label>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending || draft.postLogoutRedirectUris.length >= 20}
                          onClick={() =>
                            setDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    postLogoutRedirectUris: [...prev.postLogoutRedirectUris, ''],
                                  }
                                : prev,
                            )
                          }
                        >
                          <IconPlus size={13} />
                          <span>{vi ? 'Thêm URL' : 'Add URL'}</span>
                        </button>
                      </div>
                      {draft.postLogoutRedirectUris.length === 0 ? (
                        <span className="hint">
                          {vi ? 'Chưa cấu hình URL quay lại sau đăng xuất.' : 'No post-logout URLs configured.'}
                        </span>
                      ) : (
                        <div className="apd-uri-editor">
                          {draft.postLogoutRedirectUris.map((uri, index) => (
                            <div key={index} className="apd-uri-row">
                              <div className="field-box">
                                <span className="field-box-icon">
                                  <IconLink size={14} />
                                </span>
                                <input
                                  className="field-box-input mono"
                                  type="text"
                                  placeholder="https://app.example.com/"
                                  value={uri}
                                  disabled={flight.pending}
                                  onChange={(event) => {
                                    const next = [...draft.postLogoutRedirectUris]
                                    next[index] = event.target.value
                                    setDraft((prev) =>
                                      prev ? { ...prev, postLogoutRedirectUris: next } : prev,
                                    )
                                  }}
                                />
                              </div>
                              <button
                                type="button"
                                className="db-trigger-btn"
                                aria-label={vi ? 'Xóa địa chỉ' : 'Remove URL'}
                                disabled={flight.pending}
                                onClick={() => {
                                  const next = draft.postLogoutRedirectUris.filter((_, i) => i !== index)
                                  setDraft((prev) =>
                                    prev ? { ...prev, postLogoutRedirectUris: next } : prev,
                                  )
                                }}
                              >
                                <IconX size={15} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Scopes */}
                    <div className="field">
                      <span className="label">
                        {vi ? 'Thông tin được phép truy cập (Scopes)' : 'Allowed OIDC scopes'}
                      </span>
                      <div className="ap-scope-grid">
                        {ALL_SCOPES.map((scope) => {
                          const checked = draft.scopes.includes(scope)
                          const locked = scope === 'openid'
                          return (
                            <label
                              key={scope}
                              className={
                                checked ? 'ap-scope-card ap-scope-card--active' : 'ap-scope-card'
                              }
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={locked || flight.pending}
                                onChange={() => {
                                  if (locked) return
                                  setDraft((prev) => {
                                    if (!prev) return prev
                                    const nextScopes = prev.scopes.includes(scope)
                                      ? prev.scopes.filter((s) => s !== scope)
                                      : [...prev.scopes, scope]
                                    const nextConsent = nextScopes.includes('offline_access')
                                      ? 'explicit'
                                      : prev.consent
                                    return { ...prev, scopes: nextScopes, consent: nextConsent }
                                  })
                                }}
                              />
                              <span className="ap-scope-check" aria-hidden="true">
                                {locked ? <IconLock size={11} /> : <IconCheck size={12} />}
                              </span>
                              <span className="ap-scope-text">
                                <span className="ap-scope-title">
                                  {vi ? SCOPE_META[scope].vi : SCOPE_META[scope].en}
                                </span>
                                <span className="ap-scope-code">{scope}</span>
                              </span>
                            </label>
                          )
                        })}
                      </div>
                    </div>

                    {/* Custom SelectField Controls */}
                    <div className="ap-form-cols">
                      <div className="field">
                        <label className="label" htmlFor="det-consent">
                          {vi ? 'Màn hình hỏi quyền' : 'Consent policy'}
                        </label>
                        <SelectField<'explicit' | 'trusted'>
                          id="det-consent"
                          icon={<IconShieldCheck size={14} />}
                          value={draft.consent}
                          disabled={
                            flight.pending ||
                            personalPolicy ||
                            draft.scopes.includes('offline_access')
                          }
                          options={
                            !personalPolicy
                              ? ([
                                  {
                                    value: 'explicit',
                                    label: vi ? 'Hỏi ý kiến người dùng' : 'Ask user for consent',
                                    description: vi
                                      ? 'Hiển thị danh sách quyền trước khi kết nối'
                                      : 'Show requested permissions before connecting',
                                  },
                                  {
                                    value: 'trusted',
                                    label: vi ? 'Nội bộ tin cậy (bỏ qua)' : 'Trusted (skip consent)',
                                    description: vi
                                      ? 'Chỉ dùng cho ứng dụng nội bộ đáng tin cậy'
                                      : 'For first-party trusted internal apps',
                                  },
                                ] satisfies SelectOption<'explicit' | 'trusted'>[])
                              : ([
                                  {
                                    value: 'explicit',
                                    label: vi ? 'Hỏi ý kiến người dùng' : 'Ask user for consent',
                                    description: vi
                                      ? 'Bắt buộc đối với ứng dụng cá nhân'
                                      : 'Required for personal applications',
                                  },
                                ] satisfies SelectOption<'explicit' | 'trusted'>[])
                          }
                          onChange={(nextValue) =>
                            setDraft((prev) => (prev ? { ...prev, consent: nextValue } : prev))
                          }
                        />
                      </div>

                      <div className="field">
                        <label className="label" htmlFor="det-auth">
                          {vi ? 'Cách gửi mã bí mật' : 'Secret auth method'}
                        </label>
                        <SelectField<'client_secret_basic' | 'client_secret_post'>
                          id="det-auth"
                          icon={<IconKeyRound size={14} />}
                          value={draft.tokenEndpointAuthMethod}
                          disabled={flight.pending}
                          options={[
                            {
                              value: 'client_secret_basic',
                              label: vi ? 'Tiêu đề HTTP Basic' : 'HTTP Basic auth',
                              description: vi ? 'Khuyên dùng theo chuẩn OIDC' : 'Recommended OIDC default',
                            },
                            {
                              value: 'client_secret_post',
                              label: vi ? 'Nội dung biểu mẫu' : 'Form body credentials',
                              description: vi ? 'Gửi trong body POST /token' : 'Sent in POST /token form body',
                            },
                          ]}
                          onChange={(nextValue) =>
                            setDraft((prev) =>
                              prev ? { ...prev, tokenEndpointAuthMethod: nextValue } : prev,
                            )
                          }
                        />
                      </div>
                    </div>

                    <label className="ap-switch-card">
                      <span className="ap-switch-copy">
                        <span className="ap-switch-title">
                          {vi ? 'Bắt buộc xác thực hai lớp (2FA)' : 'Require two-factor authentication'}
                        </span>
                        <span className="ap-switch-sub">
                          {vi
                            ? 'Yêu cầu xác thực hai lớp cho mọi lượt đăng nhập vào ứng dụng này.'
                            : 'Require a second verification step on every sign-in.'}
                        </span>
                      </span>
                      <span className="ap-switch">
                        <input
                          type="checkbox"
                          checked={draft.requireMfa}
                          disabled={flight.pending}
                          onChange={(event) =>
                            setDraft((prev) =>
                              prev ? { ...prev, requireMfa: event.target.checked } : prev,
                            )
                          }
                        />
                        <span className="ap-switch-track" aria-hidden="true">
                          <span className="ap-switch-thumb" />
                        </span>
                      </span>
                    </label>
                  </div>

                  <div className="ov-card-foot">
                    <span className="hint">
                      {settingsDirty
                        ? vi
                          ? 'Bấm Lưu để phát hành phiên bản chính sách mới'
                          : 'Save to publish a new policy version'
                        : vi
                          ? `Đang áp dụng phiên bản v${client.version}`
                          : `Currently active policy v${client.version}`}
                    </span>
                    <div className="btn-group">
                      {settingsDirty && (
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending}
                          onClick={() => {
                            setDraft(clientToDraft(client))
                            setSettingsError(null)
                          }}
                        >
                          <IconRotateCcw size={13} />
                          <span>{vi ? 'Hoàn tác' : 'Reset'}</span>
                        </button>
                      )}
                      <button
                        type="submit"
                        className="btn btn--primary btn--sm"
                        disabled={flight.pending || !settingsDirty}
                      >
                        <IconCheck size={14} />
                        <span>{flight.pending ? t('saving') : t('saveChanges')}</span>
                      </button>
                    </div>
                  </div>
                </form>
              </div>
            </section>
          )}

          {/* ============ TAB 4: PER-APP SSO ACTIVITY & AUDIT LOG ============ */}
          {tab === 'activity' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconActivity size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Nhật ký đăng nhập & thay đổi ứng dụng' : 'Sign-in & configuration activity'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Theo dõi toàn bộ lượt đăng nhập SSO, lượt hủy, thu hồi người dùng và thay đổi bảo mật của ứng dụng này.'
                        : 'Track SSO sign-ins, cancellations, user revocations, and policy updates for this application.'}
                    </p>
                  </div>
                </div>

                <div className="btn-group">
                  <div className="ap-segment" role="group" aria-label={vi ? 'Lọc kết quả' : 'Filter outcome'}>
                    {(
                      [
                        ['all', vi ? 'Tất cả' : 'All'],
                        ['success', vi ? 'Thành công' : 'Success'],
                        ['failure', vi ? 'Thất bại' : 'Failure'],
                      ] as const
                    ).map(([val, label]) => (
                      <button
                        key={val}
                        type="button"
                        className={outcomeFilter === val ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                        onClick={() => setOutcomeFilter(val)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={activityLoading}
                    onClick={() => void loadActivity({ outcome: outcomeFilter })}
                  >
                    <IconRefreshCw size={13} />
                    <span>{vi ? 'Làm mới' : 'Refresh'}</span>
                  </button>
                </div>
              </div>

              {activityError && (
                <div className="panel-body">
                  <Alert tone="danger" message={activityError.message} requestId={activityError.requestId} />
                </div>
              )}

              {activityLoading ? (
                <div className="loading-screen">
                  {vi ? 'Đang tải nhật ký ứng dụng...' : 'Loading application activity...'}
                </div>
              ) : activity.length === 0 ? (
                <div className="ov-empty">
                  <span className="ov-empty-emblem" aria-hidden="true">
                    <IconActivity size={20} />
                  </span>
                  <h3 className="ov-empty-title">
                    {vi ? 'Chưa có hoạt động nào khớp bộ lọc' : 'No matching activity recorded'}
                  </h3>
                  <p className="ov-empty-desc">
                    {vi
                      ? 'Mọi lượt đăng nhập SSO hoặc thay đổi cài đặt cho ứng dụng này sẽ được ghi nhận ngay tại đây.'
                      : 'Sign-in completions, cancellations, and configuration updates for this app appear here in real time.'}
                  </p>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                        <th>{vi ? 'Sự kiện' : 'Event'}</th>
                        <th>{vi ? 'Người thực hiện' : 'Actor'}</th>
                        <th>{vi ? 'Kết quả' : 'Outcome'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activity.map((item) => {
                        const chips = formatAuditMetadata(item.metadata, locale)
                        const utc = formatUtcTimestamp(item.at)
                        const [utcDate, utcTime] = utc.split(' ')
                        return (
                          <tr key={item.eventId}>
                            <td className="dt-num">
                              <div className="dt-time">
                                <span className="dt-time-main mono">{utcDate}</span>
                                <span className="dt-time-sub mono">
                                  {utcTime ? `${utcTime} UTC` : ''}
                                </span>
                              </div>
                            </td>
                            <td>
                              <div className="dt-entity-copy">
                                <span className="dt-entity-name">
                                  {formatAuditAction(item.action, locale)}
                                </span>
                                <span className="dt-entity-sub mono">{item.action}</span>
                                {chips.length > 0 && (
                                  <div className="dt-chips mt-6" title={chips.join(' · ')}>
                                    <span className="dt-pill dt-pill--muted">{chips[0]}</span>
                                    {chips.length > 1 && (
                                      <span className="dt-pill dt-pill--muted">
                                        +{chips.length - 1}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </td>
                            <td>
                              {item.actorName || item.actorEmail ? (
                                <div className="dt-entity-copy">
                                  <span
                                    className="dt-entity-name"
                                    title={item.actorName || item.actorEmail}
                                  >
                                    {item.actorName || item.actorEmail}
                                  </span>
                                  {item.actorEmail && (
                                    <span className="dt-entity-sub" title={item.actorEmail}>
                                      {item.actorEmail}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                <span className="dt-truncate dt-truncate--sm mono" title={item.actor}>
                                  {item.actor}
                                </span>
                              )}
                            </td>
                            <td className="dt-nowrap">
                              <span className="dt-status">
                                <span
                                  className={
                                    item.outcome === 'success'
                                      ? 'dt-dot dt-dot--success'
                                      : 'dt-dot dt-dot--danger'
                                  }
                                  aria-hidden="true"
                                />
                                <span>
                                  {item.outcome === 'success'
                                    ? vi
                                      ? 'Thành công'
                                      : 'Success'
                                    : vi
                                      ? 'Thất bại'
                                      : 'Failed'}
                                </span>
                              </span>
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {activityCursor && (
                <div className="panel-footer">
                  <span className="hint">
                    {vi ? 'Hiển thị sự kiện mới nhất trước' : 'Showing newest events first'}
                  </span>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={activityLoading}
                    onClick={() =>
                      void loadActivity({
                        cursor: activityCursor,
                        append: true,
                        outcome: outcomeFilter,
                      })
                    }
                  >
                    {vi ? 'Tải thêm' : 'Load more'}
                  </button>
                </div>
              )}
            </section>
          )}

          {/* ============ TAB 5: CREDENTIALS & DANGER ZONE ============ */}
          {tab === 'security' && (
            <div className="stack-md">
              <section className="panel ov-card ov-card--full">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconKeyRound size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Thông tin xác thực ứng dụng' : 'Application credentials'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Mã bí mật được mã hóa bảo vệ ở máy chủ và chỉ hiển thị một lần duy nhất lúc tạo hoặc xoay vòng.'
                          : 'Client secrets are sealed at rest and only displayed once upon creation or rotation.'}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="panel-body stack-md">
                  <div className="apd-cred-box">
                    <div>
                      <div className="row-title">{vi ? 'Mã định danh (Client ID)' : 'Client ID'}</div>
                      <div className="row-meta mono">{client.clientId}</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      onClick={() => void copyText('sec-cid', client.clientId)}
                    >
                      {copiedKey === 'sec-cid' ? <IconCheck size={13} /> : <IconCopy size={13} />}
                      <span>{copiedKey === 'sec-cid' ? t('copied') : t('copy')}</span>
                    </button>
                  </div>

                  <div className="apd-cred-box">
                    <div>
                      <div className="row-title">{vi ? 'Mã bí mật (Client Secret)' : 'Client Secret'}</div>
                      <div className="apd-cred-mask">••••••••••••••••••••••••••••••••</div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={flight.pending}
                      onClick={() => setConfirmRotate(true)}
                    >
                      <IconRefreshCw size={13} />
                      <span>{vi ? 'Tạo lại mã bí mật' : 'Rotate client secret'}</span>
                    </button>
                  </div>
                </div>
              </section>

              <section className="panel ov-card ov-card--full apd-danger-panel">
                <div className="panel-header apd-danger-head">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconPower size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">{vi ? 'Vùng thao tác nguy hiểm' : 'Danger zone'}</h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Các hành động bên dưới ảnh hưởng ngay lập tức tới mọi người dùng đang đăng nhập vào ứng dụng.'
                          : 'Actions below immediately impact active users signed in to this application.'}
                      </p>
                    </div>
                  </div>
                </div>

                <ul className="panel-list">
                  <li className="panel-row">
                    <div>
                      <div className="row-title">
                        {vi ? 'Thu hồi toàn bộ người dùng SSO' : 'Sign out all SSO users'}
                      </div>
                      <div className="row-meta">
                        {vi
                          ? 'Hủy ngay toàn bộ quyền cấp (OIDC Grants) và Token hiện có trên ứng dụng này. Mọi người dùng sẽ phải đăng nhập lại.'
                          : 'Immediately revokes all active OIDC grants and tokens for this application. Every user will need to sign in again.'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--danger btn--sm"
                      disabled={flight.pending}
                      onClick={() => setConfirmRevokeAll(true)}
                    >
                      <IconLogOut size={13} />
                      <span>{vi ? 'Thu hồi tất cả' : 'Revoke all grants'}</span>
                    </button>
                  </li>

                  <li className="panel-row">
                    <div>
                      <div className="row-title">
                        {isActive
                          ? vi
                            ? 'Tắt ứng dụng này'
                            : 'Disable this application'
                          : vi
                            ? 'Bật lại ứng dụng này'
                            : 'Re-enable this application'}
                      </div>
                      <div className="row-meta">
                        {isActive
                          ? vi
                            ? 'Chặn hoàn toàn lượt đăng nhập mới và hủy các phiên kết nối hiện tại.'
                            : 'Immediately blocks new sign-ins and invalidates active application sessions.'
                          : personal && client.disabledByAdmin
                            ? vi
                              ? 'Ứng dụng này đã bị quản trị viên tổ chức tạm tắt. Liên hệ quản trị viên để mở lại.'
                              : 'This application was disabled by an administrator. Contact your admin to re-enable it.'
                            : vi
                              ? 'Cho phép người dùng đăng nhập trở lại vào ứng dụng này.'
                              : 'Allows users to sign in to this application again.'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={isActive ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm'}
                      disabled={flight.pending || (personal && client.disabledByAdmin)}
                      onClick={() => setConfirmStatus(isActive ? 'disabled' : 'active')}
                    >
                      <IconPower size={13} />
                      <span>{isActive ? (vi ? 'Tắt ứng dụng' : 'Disable') : vi ? 'Bật lại' : 'Enable'}</span>
                    </button>
                  </li>
                </ul>
              </section>
            </div>
          )}

          {/* Revoke Single User Modal */}
          <ModalDialog
            open={Boolean(revokeUserTarget)}
            title={vi ? 'Thu hồi quyền SSO của người dùng' : 'Revoke user SSO access'}
            onClose={() => setRevokeUserTarget(null)}
            footer={
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setRevokeUserTarget(null)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn--danger-solid btn--sm"
                  disabled={flight.pending}
                  onClick={() => void handleRevokeUser()}
                >
                  <IconLogOut size={13} />
                  <span>{vi ? 'Thu hồi ngay' : 'Revoke access'}</span>
                </button>
              </>
            }
          >
            {revokeUserTarget && (
              <p className="page-desc">
                {vi ? (
                  <>
                    Thu hồi quyền truy cập của{' '}
                    <strong>{revokeUserTarget.name || revokeUserTarget.email}</strong> (
                    <span className="mono">{revokeUserTarget.email}</span>) trên ứng dụng{' '}
                    <strong>{client.name}</strong> sẽ vô hiệu hóa ngay mọi Access Token và Refresh
                    Token hiện hành của họ.
                  </>
                ) : (
                  <>
                    Revoking SSO access for{' '}
                    <strong>{revokeUserTarget.name || revokeUserTarget.email}</strong> (
                    <span className="mono">{revokeUserTarget.email}</span>) on{' '}
                    <strong>{client.name}</strong> immediately invalidates their active Access and
                    Refresh Tokens.
                  </>
                )}
              </p>
            )}
          </ModalDialog>

          {/* Revoke All Users Modal */}
          <ModalDialog
            open={confirmRevokeAll}
            title={vi ? 'Thu hồi toàn bộ người dùng SSO' : 'Revoke all SSO users'}
            onClose={() => setConfirmRevokeAll(false)}
            footer={
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setConfirmRevokeAll(false)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn--danger-solid btn--sm"
                  disabled={flight.pending}
                  onClick={() => void handleRevokeAll()}
                >
                  <IconLogOut size={13} />
                  <span>{vi ? 'Thu hồi tất cả ngay' : 'Revoke all now'}</span>
                </button>
              </>
            }
          >
            <p className="page-desc">
              {vi ? (
                <>
                  Thao tác này sẽ thu hồi mọi phiên cấp quyền (OIDC Grants) đang hoạt động trên{' '}
                  <strong>{client.name}</strong> và tăng phiên bản chính sách. Tất cả người dùng sẽ
                  cần đăng nhập và xác nhận lại quyền khi mở lại ứng dụng.
                </>
              ) : (
                <>
                  This revokes every active OIDC grant on <strong>{client.name}</strong> and
                  advances the policy version. Every user will have to sign in and approve access
                  again.
                </>
              )}
            </p>
          </ModalDialog>

          {/* Rotate Secret Confirmation Modal */}
          <ModalDialog
            open={confirmRotate}
            title={vi ? `Đổi mã bí mật cho ${client.name}` : `Rotate secret for ${client.name}`}
            onClose={() => setConfirmRotate(false)}
            footer={
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setConfirmRotate(false)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className="btn btn--danger-solid btn--sm"
                  disabled={flight.pending}
                  onClick={() => void handleRotateSecret()}
                >
                  <IconRefreshCw size={13} />
                  <span>{vi ? 'Đổi mã ngay' : 'Rotate secret now'}</span>
                </button>
              </>
            }
          >
            <p className="page-desc">
              {vi
                ? 'Đổi mã bí mật sẽ vô hiệu hóa mã cũ ngay lập tức và đóng các kết nối cũ. Hãy chuẩn bị sẵn sàng cập nhật mã mới trên máy chủ ứng dụng.'
                : 'Rotating the secret immediately stops accepting the previous secret and invalidates older grants. Be ready to update your server configuration immediately.'}
            </p>
          </ModalDialog>

          {/* One-Time Secret Reveal Modal */}
          <ModalDialog
            open={Boolean(oneTimeSecret)}
            title={vi ? 'Mã bí mật mới của ứng dụng' : 'New application secret'}
            hideCloseButton
            onClose={() => undefined}
            footer={
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => setOneTimeSecret(null)}
              >
                <IconCheck size={14} />
                <span>{vi ? 'Tôi đã lưu lại mã bí mật' : "I've saved the secret"}</span>
              </button>
            }
          >
            {oneTimeSecret && (
              <div>
                <Alert
                  tone="warning"
                  title={vi ? 'Hãy sao chép mã này ngay bây giờ' : 'Copy this secret now'}
                  message={
                    vi
                      ? `Bạn sẽ không thể xem lại mã này sau khi đóng cửa sổ. Hãy cập nhật ngay cho máy chủ của ${client.name}.`
                      : `You won't be able to view this secret again after closing this window. Update ${client.name}'s server configuration right away.`
                  }
                />
                <SecretRevealBox
                  secret={oneTimeSecret}
                  label={vi ? 'Mã bí mật ứng dụng' : 'Application secret'}
                />
              </div>
            )}
          </ModalDialog>

          {/* Toggle App Status Modal */}
          <ModalDialog
            open={Boolean(confirmStatus)}
            title={
              confirmStatus === 'disabled'
                ? vi
                  ? 'Tắt ứng dụng'
                  : 'Disable application'
                : vi
                  ? 'Bật lại ứng dụng'
                  : 'Enable application'
            }
            onClose={() => setConfirmStatus(null)}
            footer={
              <>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => setConfirmStatus(null)}
                >
                  {t('cancel')}
                </button>
                <button
                  type="button"
                  className={
                    confirmStatus === 'disabled'
                      ? 'btn btn--danger-solid btn--sm'
                      : 'btn btn--primary btn--sm'
                  }
                  disabled={flight.pending}
                  onClick={() => void handleToggleStatus()}
                >
                  <IconPower size={13} />
                  <span>
                    {confirmStatus === 'disabled'
                      ? vi
                        ? 'Tắt ứng dụng'
                        : 'Disable application'
                      : vi
                        ? 'Bật lại ứng dụng'
                        : 'Enable application'}
                  </span>
                </button>
              </>
            }
          >
            <p className="page-desc">
              {confirmStatus === 'disabled'
                ? vi
                  ? `Tắt ${client.name} sẽ chặn đăng nhập mới và hủy các phiên hiện tại kết nối tới ứng dụng này.`
                  : `Disabling ${client.name} immediately blocks new sign-ins and invalidates existing sessions for it.`
                : vi
                  ? `Bật lại ${client.name} cho phép người dùng đăng nhập trở lại.`
                  : `Enabling ${client.name} allows users to sign in to it again.`}
            </p>
          </ModalDialog>
        </>
      )}
    </>
  )
}
