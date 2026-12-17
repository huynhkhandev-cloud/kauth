import { useEffect, useMemo, useState } from 'react'
import '@/shared/styles/dashboard.css'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { portalSignInUrl } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconCheck,
  IconGlobe,
  IconShieldCheck,
  IconTerminal,
  IconX,
} from '@/shared/ui/Icons.tsx'
import {
  getMcpOAuthRequest,
  submitMcpOAuthDecision,
  type McpOAuthRequestDetails,
  type McpScope,
} from '../api/mcp.api.ts'

export function McpAuthorizePage() {
  const { location } = useRouter()
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { status, session, refresh } = useSession()
  const flight = useSingleFlight()

  const requestId = useMemo(
    () => new URLSearchParams(location.search).get('request_id')?.trim() ?? '',
    [location.search],
  )

  const [details, setDetails] = useState<McpOAuthRequestDetails | null>(null)
  const [selectedScopes, setSelectedScopes] = useState<McpScope[]>([])
  const [loadingReq, setLoadingReq] = useState(false)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  useEffect(() => {
    if (status === 'idle') {
      void refresh()
    }
  }, [status, refresh])

  useEffect(() => {
    if (status !== 'authenticated' || !session || session.kind !== 'full' || !requestId) return
    const controller = new AbortController()
    setLoadingReq(true)
    setError(null)
    getMcpOAuthRequest(requestId, controller.signal)
      .then((res) => {
        setDetails(res)
        setSelectedScopes(res.defaultScopes)
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setError(errorSummary(err, locale))
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingReq(false)
      })
    return () => controller.abort()
  }, [locale, requestId, session, status])

  const personalScopes = useMemo(
    () => details?.availableScopes.filter((s) => s.audience === 'personal') ?? [],
    [details],
  )
  const internalScopes = useMemo(
    () => details?.availableScopes.filter((s) => s.audience === 'internal') ?? [],
    [details],
  )

  const toggleScope = (scope: McpScope) => {
    setSelectedScopes((prev) =>
      prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
    )
  }

  const handleDecision = async (approve: boolean) => {
    if (!details) return
    setError(null)
    if (approve && selectedScopes.length === 0) {
      setError({
        message: vi
          ? 'Hãy chọn ít nhất một phạm vi quyền MCP để cấp phép.'
          : 'Select at least one MCP scope to approve.',
      })
      return
    }
    await flight.run(async () => {
      try {
        const res = await submitMcpOAuthDecision({
          requestId: details.requestId,
          approve,
          scopes: approve ? selectedScopes : [],
        })
        window.location.assign(res.redirectUrl)
      } catch (err) {
        setError(errorSummary(err, locale))
      }
    })
  }

  if (!requestId) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {vi ? 'Yêu cầu ủy quyền MCP không hợp lệ' : 'Invalid MCP authorization request'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Thiếu mã yêu cầu OAuth. Hãy bắt đầu lại kết nối từ AI client (ví dụ Codex CLI, Cursor hoặc Claude Code).'
            : 'Missing OAuth request identifier. Start the connection again from your AI client.'}
        </p>
        <Link className="btn btn--primary btn--full" to={ROUTES.accountMcp}>
          {vi ? 'Mở trang MCP cá nhân' : 'Open Personal MCP'}
        </Link>
      </AuthLayout>
    )
  }

  if (status === 'idle' || status === 'loading') {
    return (
      <AuthLayout>
        <div className="loading-screen">{t('loadingAccount')}</div>
      </AuthLayout>
    )
  }

  if (status === 'unauthenticated' || !session) {
    return (
      <AuthLayout>
        <div className="mcp-oauth-badge-row">
          <span className="badge badge--success">
            <IconShieldCheck size={12} />
            <span>MCP OAuth 2.1 · PKCE S256</span>
          </span>
        </div>
        <h1 className="auth-title">
          {vi ? 'Đăng nhập để kết nối MCP Client' : 'Sign in to authorize MCP client'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Một ứng dụng AI (Codex CLI, Claude Code, Cursor...) đang yêu cầu kết nối với K-SSO MCP Server. Đăng nhập tài khoản của bạn để xem và phê duyệt phạm vi quyền.'
            : 'An AI client (Codex CLI, Claude Code, Cursor, etc.) is requesting access to K-SSO MCP Server. Sign in to review and approve the scopes.'}
        </p>
        <a
          className="btn btn--primary btn--full"
          href={portalSignInUrl('mcpAuthorize', false, undefined, requestId)}
        >
          {t('navSignIn')}
        </a>
      </AuthLayout>
    )
  }

  if (session.kind === 'recovery') {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {vi ? 'Cần hoàn tất khôi phục tài khoản' : 'Complete account recovery first'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Phiên khôi phục không thể cấp quyền MCP OAuth. Hoàn tất thiết lập bảo mật hai lớp trước khi tiếp tục.'
            : 'Recovery sessions cannot authorize MCP OAuth clients. Complete MFA enrollment first.'}
        </p>
        <Link className="btn btn--primary btn--full" to={ROUTES.accountRecovery}>
          {vi ? 'Tới trang khôi phục' : 'Go to recovery'}
        </Link>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout wide>
      <div className="mcp-oauth-badge-row">
        <span className="badge badge--success">
          <IconShieldCheck size={12} />
          <span>MCP OAuth 2.1 · PKCE S256</span>
        </span>
        <span className="badge mono">RFC 7591</span>
      </div>

      <h1 className="auth-title">
        {vi
          ? `Ủy quyền cho "${details?.clientName ?? 'MCP Client'}"?`
          : `Authorize "${details?.clientName ?? 'MCP Client'}"?`}
      </h1>
      <p className="auth-subtitle">
        {vi
          ? 'Ứng dụng AI này muốn gọi các công cụ MCP thay mặt tài khoản K-SSO của bạn. Bạn có thể tùy chỉnh phạm vi quyền và thu hồi bất cứ lúc nào.'
          : 'This AI client wants to invoke MCP tools on behalf of your K-SSO account. Review the exact scopes below; you can revoke access anytime.'}
      </p>

      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      {loadingReq ? (
        <div className="loading-screen">
          {vi ? 'Đang tải yêu cầu ủy quyền MCP...' : 'Loading MCP authorization request...'}
        </div>
      ) : details ? (
        <div className="form-stack">
          <div className="mcp-oauth-summary">
            <div className="mcp-oauth-row">
              <span className="mcp-oauth-label">
                <IconTerminal size={14} />
                <span>{vi ? 'Ứng dụng yêu cầu' : 'Client'}</span>
              </span>
              <span className="mcp-oauth-val">
                <strong>{details.clientName}</strong>
                <code className="hint mono">{details.clientId}</code>
              </span>
            </div>
            <div className="mcp-oauth-row">
              <span className="mcp-oauth-label">
                <IconGlobe size={14} />
                <span>{vi ? 'Đích chuyển hướng' : 'Redirect URI'}</span>
              </span>
              <code className="mcp-oauth-code mono">{details.redirectUri}</code>
            </div>
            <div className="mcp-oauth-row">
              <span className="mcp-oauth-label">
                <IconShieldCheck size={14} />
                <span>{vi ? 'Tài khoản phê duyệt' : 'Signed in as'}</span>
              </span>
              <span className="mcp-oauth-val">
                <strong>{session.user.name}</strong>
                <span className="hint">{session.user.email}</span>
              </span>
            </div>
          </div>

          <div className="field">
            <div className="mcp-preset-row">
              <span className="label">
                {vi ? 'Phạm vi quyền cá nhân (Tài khoản của bạn)' : 'Personal scopes (Your account only)'}
              </span>
              <div className="btn-group">
                <button
                  type="button"
                  className="ov-copy-mini"
                  onClick={() =>
                    setSelectedScopes(
                      personalScopes.filter((s) => s.category === 'read').map((s) => s.scope),
                    )
                  }
                >
                  {vi ? 'Chỉ đọc cá nhân' : 'Personal read-only'}
                </button>
                <button
                  type="button"
                  className="ov-copy-mini"
                  onClick={() => setSelectedScopes(personalScopes.map((s) => s.scope))}
                >
                  {vi ? 'Tất cả quyền cá nhân' : 'All personal'}
                </button>
              </div>
            </div>

            <div className="mcp-scope-grid">
              {personalScopes.map((sc) => {
                const checked = selectedScopes.includes(sc.scope)
                return (
                  <label
                    key={sc.scope}
                    className={
                      checked ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={flight.pending}
                      onChange={() => toggleScope(sc.scope)}
                    />
                    <span className="mcp-scope-copy">
                      <span className="mcp-scope-title">
                        <span>{vi ? sc.labelVi : sc.labelEn}</span>
                        <span
                          className={
                            sc.category === 'write'
                              ? 'dt-pill dt-pill--warning'
                              : 'dt-pill dt-pill--muted'
                          }
                        >
                          {sc.category === 'write'
                            ? vi
                              ? 'Ghi'
                              : 'Write'
                            : vi
                              ? 'Đọc'
                              : 'Read'}
                        </span>
                      </span>
                      <span className="mcp-scope-desc">
                        {vi ? sc.descriptionVi : sc.descriptionEn}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          </div>

          {internalScopes.length > 0 && (
            <div className="field">
              <div className="mcp-preset-row">
                <span className="label">
                  {vi
                    ? 'Phạm vi quản trị tổ chức (Tùy chọn cho Admin)'
                    : 'Organization admin scopes (Optional)'}
                </span>
                <button
                  type="button"
                  className="ov-copy-mini"
                  onClick={() =>
                    setSelectedScopes((prev) => [
                      ...new Set([
                        ...prev,
                        ...internalScopes.filter((s) => s.category === 'read').map((s) => s.scope),
                      ]),
                    ])
                  }
                >
                  {vi ? '+ Thêm chỉ đọc tổ chức' : '+ Add org read-only'}
                </button>
              </div>
              <div className="mcp-scope-grid">
                {internalScopes.map((sc) => {
                  const checked = selectedScopes.includes(sc.scope)
                  return (
                    <label
                      key={sc.scope}
                      className={
                        checked ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'
                      }
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={flight.pending}
                        onChange={() => toggleScope(sc.scope)}
                      />
                      <span className="mcp-scope-copy">
                        <span className="mcp-scope-title">
                          <span>{vi ? sc.labelVi : sc.labelEn}</span>
                          <span
                            className={
                              sc.category === 'write'
                                ? 'dt-pill dt-pill--warning'
                                : 'dt-pill dt-pill--muted'
                            }
                          >
                            {sc.category === 'write'
                              ? vi
                                ? 'Ghi'
                                : 'Write'
                              : vi
                                ? 'Đọc'
                                : 'Read'}
                          </span>
                        </span>
                        <span className="mcp-scope-desc">
                          {vi ? sc.descriptionVi : sc.descriptionEn}
                        </span>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          )}

          <p className="hint">
            {vi
              ? 'Phiên OAuth này sẽ xuất hiện trong mục MCP Server & AI để bạn giám sát lượt gọi và thu hồi bất kỳ lúc nào.'
              : 'This OAuth token will appear in your MCP Server & AI dashboard so you can audit calls and revoke it anytime.'}
          </p>

          <div className="mcp-oauth-actions">
            <button
              type="button"
              className="btn btn--secondary"
              disabled={flight.pending}
              onClick={() => void handleDecision(false)}
            >
              <IconX size={14} />
              <span>{vi ? 'Từ chối' : 'Deny'}</span>
            </button>
            <button
              type="button"
              className="btn btn--primary"
              disabled={flight.pending || selectedScopes.length === 0}
              onClick={() => void handleDecision(true)}
            >
              <IconCheck size={14} />
              <span>
                {flight.pending
                  ? vi
                    ? 'Đang cấp phép...'
                    : 'Authorizing...'
                  : vi
                    ? `Cho phép kết nối (${selectedScopes.length} quyền)`
                    : `Approve connection (${selectedScopes.length} scopes)`}
              </span>
            </button>
          </div>
        </div>
      ) : (
        <div className="btn-group">
          <Link className="btn btn--secondary btn--full" to={ROUTES.accountMcp}>
            {vi ? 'Quay về trang MCP' : 'Back to MCP dashboard'}
          </Link>
        </div>
      )}
    </AuthLayout>
  )
}
