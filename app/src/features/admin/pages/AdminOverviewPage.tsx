import { useCallback, useEffect, useState } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary, isPasswordStepUpError, isStepUpError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconArrowRight,
  IconArrowUpRight,
  IconCheck,
  IconCopy,
  IconCreditCard,
  IconFingerprint,
  IconGlobe,
  IconKeyRound,
  IconLaptop,
  IconLayers,
  IconLayoutGrid,
  IconMail,
  IconRefreshCw,
  IconSettings,
  IconShieldCheck,
  IconSliders,
  IconSmartphone,
  IconTerminal,
  IconUsers,
} from '@/shared/ui/Icons.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatRelativeTime,
  formatRole,
  formatUtcTimestamp,
} from '@/shared/utils/format.ts'
import { getAdminOverview, type AdminOverviewData } from '../api/admin.api.ts'

export function AdminOverviewPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, hasPermission } = useSession()

  const [data, setData] = useState<AdminOverviewData | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [copiedIssuer, setCopiedIssuer] = useState(false)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  const loadOverview = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (silent) setRefreshing(true)
      else setLoading(true)
      setError(null)
      setStepUpState(null)
      try {
        setData(await getAdminOverview(signal))
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            setError(errorSummary(err, locale))
          }
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadOverview(controller.signal)
    return () => controller.abort()
  }, [loadOverview])

  const handleCopyIssuer = async () => {
    if (!data?.system.issuer) return
    try {
      await navigator.clipboard.writeText(data.system.issuer)
      setCopiedIssuer(true)
      window.setTimeout(() => setCopiedIssuer(false), 2000)
    } catch {
      setCopiedIssuer(false)
    }
  }

  const mfaPercent =
    data?.users && data.users.active > 0
      ? Math.min(100, Math.round((data.users.mfaEnrolled / data.users.active) * 100))
      : 0
  const mfaFilledSegments = Math.round(mfaPercent / 10)

  const canReadUsers = hasPermission('users:read')
  const canWriteClients = hasPermission('clients:write')
  const canManageRecovery = hasPermission('recovery:request') || hasPermission('recovery:approve')
  const canReadAudit = hasPermission('audit:read')
  const canReadBilling = hasPermission('billing:read')
  const canReadSettings = hasPermission('general_settings:read')

  const systemHealthy =
    !data?.system.health ||
    (data.system.health.databaseConnected &&
      data.system.health.providerInitialized &&
      data.system.health.mailDead === 0)

  return (
    <>
      {/* Sculpted Monochrome Enterprise Command Center Hero */}
      <section className="ov-hero" aria-label={vi ? 'Trung tâm quản trị IAM' : 'IAM command center'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconLayoutGrid size={24} />
            </span>
            {systemHealthy && <span className="ov-hero-presence" aria-hidden="true" />}
          </div>

          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Cổng quản trị định danh & SSO' : 'Enterprise IAM & OIDC console'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Trung tâm quản trị tổ chức' : 'Organization command center'}
            </h1>
            <div className="ov-hero-meta">
              <span className={systemHealthy ? 'badge badge--success' : 'badge badge--warning'}>
                <IconShieldCheck size={12} />
                <span>
                  {loading
                    ? vi
                      ? 'Đang đồng bộ...'
                      : 'Syncing...'
                    : systemHealthy
                      ? vi
                        ? 'Hệ thống ổn định'
                        : 'All systems operational'
                      : vi
                        ? 'Cần kiểm tra vận hành'
                        : 'Attention needed'}
                </span>
              </span>
              {session && (
                <span className="ov-meta-pill">
                  <span>{session.roles.map((r) => formatRole(r, locale)).join(' · ')}</span>
                </span>
              )}
              {data?.system.issuer && (
                <span className="ap-issuer-pill">
                  <span className="ap-issuer-url">{data.system.issuer}</span>
                  <button
                    type="button"
                    className="ov-copy-mini"
                    onClick={() => void handleCopyIssuer()}
                  >
                    {copiedIssuer ? <IconCheck size={11} /> : <IconCopy size={11} />}
                    <span>{copiedIssuer ? t('copied') : t('copy')}</span>
                  </button>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading || refreshing}
            onClick={() => void loadOverview(undefined, true)}
          >
            <IconRefreshCw size={14} />
            <span>
              {refreshing ? (vi ? 'Đang làm mới...' : 'Refreshing...') : vi ? 'Làm mới' : 'Refresh'}
            </span>
          </button>
          {canReadUsers && (
            <Link className="btn btn--secondary btn--sm" to={ROUTES.internalInvitations}>
              <IconMail size={14} />
              <span>{vi ? 'Lời mời' : 'Invitations'}</span>
            </Link>
          )}
          {canWriteClients && (
            <Link className="btn btn--primary btn--sm" to={ROUTES.internalClients}>
              <IconLayers size={14} />
              <span>{vi ? 'Ứng dụng OIDC' : 'OIDC apps'}</span>
            </Link>
          )}
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải bức tranh tổng quan hệ thống...' : 'Loading organization overview...'}
          </div>
        </div>
      ) : (
        data && (
          <>
            {/* 4 Live Monochrome KPI Bento Cards */}
            <section
              className="ov-kpi-grid"
              aria-label={vi ? 'Chỉ số định danh và bảo mật' : 'Identity & security metrics'}
            >
              {data.users && (
                <Link className="ov-kpi-card" to={ROUTES.internalUsers}>
                  <div className="ov-kpi-top">
                    <span className="ov-kpi-icon-box">
                      <IconUsers size={17} />
                    </span>
                    <span className="ov-kpi-corner ov-kpi-corner--glide">
                      <IconArrowUpRight size={15} />
                    </span>
                  </div>
                  <div className="ov-kpi-body">
                    <span className="ov-kpi-label">{vi ? 'Thành viên tổ chức' : 'Directory users'}</span>
                    <span className="ov-kpi-value">{data.users.total}</span>
                  </div>
                  <div className="ov-kpi-foot">
                    <span className="ov-kpi-foot-copy">
                      {vi
                        ? `${data.users.active} hoạt động · ${data.users.suspended} tạm khóa`
                        : `${data.users.active} active · ${data.users.suspended} suspended`}
                    </span>
                  </div>
                </Link>
              )}

              {data.users && (
                <Link className="ov-kpi-card" to={ROUTES.internalPolicies}>
                  <div className="ov-kpi-top">
                    <span className="ov-kpi-icon-box">
                      <IconShieldCheck size={17} />
                    </span>
                    <span className={mfaPercent >= 80 ? 'badge badge--success' : 'badge badge--warning'}>
                      {mfaPercent}%
                    </span>
                  </div>
                  <div className="ov-kpi-body">
                    <span className="ov-kpi-label">{vi ? 'Tỷ lệ bật xác thực 2FA' : 'MFA adoption'}</span>
                    <span className="ov-kpi-value">
                      {data.users.mfaEnrolled}/{data.users.active}
                    </span>
                    <div className="ov-meter" aria-hidden="true">
                      {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((idx) => (
                        <span
                          key={idx}
                          className={
                            idx <= mfaFilledSegments
                              ? 'ov-meter-seg ov-meter-seg--filled'
                              : 'ov-meter-seg'
                          }
                        />
                      ))}
                    </div>
                  </div>
                  <div className="ov-kpi-foot">
                    <span className="ov-kpi-foot-copy">
                      {vi
                        ? `${data.users.totpEnrolled} TOTP · ${data.users.passkeyEnrolled} Passkey`
                        : `${data.users.totpEnrolled} TOTP · ${data.users.passkeyEnrolled} Passkeys`}
                    </span>
                  </div>
                </Link>
              )}

              {data.sessions && (
                <Link className="ov-kpi-card" to={ROUTES.internalSessions}>
                  <div className="ov-kpi-top">
                    <span className="ov-kpi-icon-box">
                      <IconLaptop size={17} />
                    </span>
                    <span className="ov-kpi-corner ov-kpi-corner--glide">
                      <IconArrowUpRight size={15} />
                    </span>
                  </div>
                  <div className="ov-kpi-body">
                    <span className="ov-kpi-label">{vi ? 'Phiên đang mở' : 'Active sessions'}</span>
                    <span className="ov-kpi-value">{data.sessions.activeTotal}</span>
                  </div>
                  <div className="ov-kpi-foot">
                    <span className="ov-kpi-foot-copy">
                      {vi
                        ? `${data.sessions.uniqueActiveUsers} người dùng · ${data.sessions.recoverySessions} khôi phục`
                        : `${data.sessions.uniqueActiveUsers} users · ${data.sessions.recoverySessions} recovery`}
                    </span>
                  </div>
                </Link>
              )}

              {data.clients && (
                <Link className="ov-kpi-card" to={ROUTES.internalClients}>
                  <div className="ov-kpi-top">
                    <span className="ov-kpi-icon-box">
                      <IconLayers size={17} />
                    </span>
                    <span className="ov-kpi-corner ov-kpi-corner--glide">
                      <IconArrowUpRight size={15} />
                    </span>
                  </div>
                  <div className="ov-kpi-body">
                    <span className="ov-kpi-label">{vi ? 'Ứng dụng OIDC & SSO' : 'OIDC applications'}</span>
                    <span className="ov-kpi-value">{data.clients.active}</span>
                  </div>
                  <div className="ov-kpi-foot">
                    <span className="ov-kpi-foot-copy">
                      {vi
                        ? `${data.clients.total} ứng dụng · ${data.clients.totalLiveGrants} lượt cấp quyền`
                        : `${data.clients.total} total · ${data.clients.totalLiveGrants} live grants`}
                    </span>
                  </div>
                </Link>
              )}

              {!data.users && data.system && (
                <Link className="ov-kpi-card" to={ROUTES.internalPolicies}>
                  <div className="ov-kpi-top">
                    <span className="ov-kpi-icon-box">
                      <IconKeyRound size={17} />
                    </span>
                    <span className="badge mono">{data.system.signingKeyCount} JWKS</span>
                  </div>
                  <div className="ov-kpi-body">
                    <span className="ov-kpi-label">{vi ? 'Khóa ký JWT hiện tại' : 'Active signing key'}</span>
                    <span className="ov-kpi-value ov-kpi-value--text mono">
                      {data.system.activeSigningKid}
                    </span>
                  </div>
                  <div className="ov-kpi-foot">
                    <span className="ov-kpi-foot-copy">
                      {vi ? 'Phát hành qua /.well-known/openid-configuration' : 'Published via OIDC discovery'}
                    </span>
                  </div>
                </Link>
              )}
            </section>

            {/* 2-Column Main Operations Grid */}
            <div className="db-grid-2">
              {/* Left: Security Posture Breakdown & Quick Console Modules */}
              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconShieldCheck size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Tình trạng danh tính & hàng đợi' : 'Identity posture & queues'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Tổng hợp phân bổ phương thức xác thực, lời mời và yêu cầu cần duyệt.'
                          : 'Live breakdown of authentication methods, onboarding, and pending actions.'}
                      </p>
                    </div>
                  </div>
                </div>

                <div className="panel-body ov-card-body">
                  <div className="adm-posture-list">
                    {data.users && (
                      <>
                        <div className="adm-posture-row">
                          <div className="adm-posture-left">
                            <span className="ov-card-icon">
                              <IconSmartphone size={15} />
                            </span>
                            <div>
                              <div className="adm-posture-title">
                                {vi ? 'Ứng dụng xác thực (TOTP)' : 'Authenticator apps (TOTP)'}
                              </div>
                              <div className="adm-posture-sub">
                                {vi ? 'Tài khoản đã kích hoạt mã 6 số' : 'Accounts enrolled with 6-digit codes'}
                              </div>
                            </div>
                          </div>
                          <span className="adm-posture-num">{data.users.totpEnrolled}</span>
                        </div>

                        <div className="adm-posture-row">
                          <div className="adm-posture-left">
                            <span className="ov-card-icon">
                              <IconFingerprint size={15} />
                            </span>
                            <div>
                              <div className="adm-posture-title">
                                {vi ? 'Passkey & Khóa bảo mật WebAuthn' : 'Passkeys & WebAuthn keys'}
                              </div>
                              <div className="adm-posture-sub">
                                {data.system.webauthnEnabled
                                  ? vi
                                    ? 'WebAuthn đang bật trên toàn hệ thống'
                                    : 'WebAuthn enabled organization-wide'
                                  : vi
                                    ? 'WebAuthn đang tắt trong cấu hình'
                                    : 'WebAuthn disabled in config'}
                              </div>
                            </div>
                          </div>
                          <span className="adm-posture-num">{data.users.passkeyEnrolled}</span>
                        </div>

                        <div className="adm-posture-row">
                          <div className="adm-posture-left">
                            <span className="ov-card-icon">
                              <IconGlobe size={15} />
                            </span>
                            <div>
                              <div className="adm-posture-title">
                                {vi ? 'Tài khoản liên kết Google' : 'Linked Google identities'}
                              </div>
                              <div className="adm-posture-sub">
                                {data.system.googleEnabled
                                  ? vi
                                    ? 'Đăng nhập liên kết Google đang hoạt động'
                                    : 'Google federation active'
                                  : vi
                                    ? 'Liên kết Google hiện chưa bật'
                                    : 'Google federation disabled'}
                              </div>
                            </div>
                          </div>
                          <span className="adm-posture-num">{data.users.googleLinked}</span>
                        </div>
                      </>
                    )}

                    {data.invitations && (
                      <div className="adm-posture-row">
                        <div className="adm-posture-left">
                          <span className="ov-card-icon">
                            <IconMail size={15} />
                          </span>
                          <div>
                            <div className="adm-posture-title">
                              {vi ? 'Lời mời đang chờ kích hoạt' : 'Pending member invitations'}
                            </div>
                            <div className="adm-posture-sub">
                              {vi
                                ? `${data.invitations.accepted} đã nhận · ${data.invitations.expired} hết hạn`
                                : `${data.invitations.accepted} accepted · ${data.invitations.expired} expired`}
                            </div>
                          </div>
                        </div>
                        <Link className="btn btn--secondary btn--sm" to={ROUTES.internalInvitations}>
                          <span>{data.invitations.pending}</span>
                          <IconArrowRight size={12} />
                        </Link>
                      </div>
                    )}

                    {data.recoveries && (
                      <div className="adm-posture-row">
                        <div className="adm-posture-left">
                          <span className="ov-card-icon">
                            <IconKeyRound size={15} />
                          </span>
                          <div>
                            <div className="adm-posture-title">
                              {vi ? 'Yêu cầu khôi phục 2FA' : '2FA recovery reviews'}
                            </div>
                            <div className="adm-posture-sub">
                              {vi
                                ? `${data.recoveries.pending} chờ duyệt · ${data.recoveries.awaitingHold} chờ 24h · ${data.recoveries.readyToComplete} sẵn sàng`
                                : `${data.recoveries.pending} pending · ${data.recoveries.awaitingHold} holding · ${data.recoveries.readyToComplete} ready`}
                            </div>
                          </div>
                        </div>
                        <Link className="btn btn--secondary btn--sm" to={ROUTES.internalRecoveries}>
                          <span>{data.recoveries.pending + data.recoveries.approved}</span>
                          <IconArrowRight size={12} />
                        </Link>
                      </div>
                    )}

                    {data.clients && (
                      <div className="adm-posture-row">
                        <div className="adm-posture-left">
                          <span className="ov-card-icon">
                            <IconLayers size={15} />
                          </span>
                          <div>
                            <div className="adm-posture-title">
                              {vi ? 'Ứng dụng bắt buộc 2FA' : 'MFA-enforced OIDC clients'}
                            </div>
                            <div className="adm-posture-sub">
                              {vi
                                ? `${data.clients.trusted} ứng dụng nội bộ tin cậy · ${data.clients.disabled} đang tắt`
                                : `${data.clients.trusted} trusted apps · ${data.clients.disabled} disabled`}
                            </div>
                          </div>
                        </div>
                        <span className="adm-posture-num">
                          {data.clients.mfaRequired}/{data.clients.total}
                        </span>
                      </div>
                    )}
                  </div>
                </div>
              </section>

              {/* Right: 24h Security Activity & Quick Navigation */}
              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconActivity size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {data.security24h
                          ? vi
                            ? 'Hoạt động bảo mật 24 giờ qua'
                            : 'Security activity (last 24h)'
                          : vi
                            ? 'Điều hướng nhanh quản trị'
                            : 'Admin modules'}
                      </h2>
                      <p className="panel-subtitle">
                        {data.security24h
                          ? vi
                            ? `${data.security24h.signInSucceeded} đăng nhập thành công · ${data.security24h.signInFailed} sai mật khẩu · ${data.security24h.mfaFailed} lỗi 2FA`
                            : `${data.security24h.signInSucceeded} sign-ins · ${data.security24h.signInFailed} failed logins · ${data.security24h.mfaFailed} MFA failures`
                          : vi
                            ? 'Chuyển nhanh tới các phân hệ bạn được cấp quyền quản lý.'
                            : 'Jump directly to the administration consoles available for your role.'}
                      </p>
                    </div>
                  </div>
                  {canReadAudit && (
                    <Link className="btn btn--secondary btn--sm" to={ROUTES.internalAudit}>
                      <span>{vi ? 'Xem toàn bộ' : 'Full log'}</span>
                      <IconArrowRight size={12} />
                    </Link>
                  )}
                </div>

                {data.security24h && data.security24h.recentEvents.length > 0 ? (
                  <ul className="adm-event-list">
                    {data.security24h.recentEvents.slice(0, 7).map((ev) => (
                      <li key={ev.eventId} className="adm-event-row">
                        <div className="adm-event-main">
                          <div className="adm-event-title">
                            <span>{formatAuditAction(ev.action, locale)}</span>
                            <span
                              className={
                                ev.outcome === 'success'
                                  ? 'badge badge--success'
                                  : 'badge badge--danger'
                              }
                            >
                              {ev.outcome === 'success'
                                ? vi
                                  ? 'Thành công'
                                  : 'OK'
                                : vi
                                  ? 'Thất bại'
                                  : 'Failed'}
                            </span>
                          </div>
                          <div className="adm-event-meta">
                            <span className="mono">{ev.action}</span>
                            <span>·</span>
                            <span>{formatRelativeTime(ev.at, locale)}</span>
                          </div>
                        </div>
                        <span className="hint mono">{formatUtcTimestamp(ev.at).slice(11)} UTC</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <div className="panel-body">
                    <div className="adm-quick-grid">
                      {canReadUsers && (
                        <Link className="adm-quick-tile" to={ROUTES.internalUsers}>
                          <div className="adm-quick-left">
                            <span className="ov-card-icon">
                              <IconUsers size={15} />
                            </span>
                            <div className="adm-quick-copy">
                              <span className="adm-quick-title">{vi ? 'Thành viên' : 'People'}</span>
                              <span className="adm-quick-sub">
                                {vi ? 'Hồ sơ 360° & vai trò' : '360° profiles & RBAC'}
                              </span>
                            </div>
                          </div>
                          <IconArrowRight size={14} />
                        </Link>
                      )}
                      {canWriteClients && (
                        <Link className="adm-quick-tile" to={ROUTES.internalClients}>
                          <div className="adm-quick-left">
                            <span className="ov-card-icon">
                              <IconLayers size={15} />
                            </span>
                            <div className="adm-quick-copy">
                              <span className="adm-quick-title">
                                {vi ? 'Ứng dụng OIDC' : 'OIDC apps'}
                              </span>
                              <span className="adm-quick-sub">
                                {vi ? 'Client, Secret & SSO users' : 'Clients, secrets & grants'}
                              </span>
                            </div>
                          </div>
                          <IconArrowRight size={14} />
                        </Link>
                      )}
                      {canManageRecovery && (
                        <Link className="adm-quick-tile" to={ROUTES.internalRecoveries}>
                          <div className="adm-quick-left">
                            <span className="ov-card-icon">
                              <IconKeyRound size={15} />
                            </span>
                            <div className="adm-quick-copy">
                              <span className="adm-quick-title">
                                {vi ? 'Khôi phục 2FA' : 'Recoveries'}
                              </span>
                              <span className="adm-quick-sub">
                                {vi ? 'Duyệt kép & chờ 24h' : 'Dual-admin hold'}
                              </span>
                            </div>
                          </div>
                          <IconArrowRight size={14} />
                        </Link>
                      )}
                      <Link className="adm-quick-tile" to={ROUTES.internalMcp}>
                        <div className="adm-quick-left">
                          <span className="ov-card-icon">
                            <IconTerminal size={15} />
                          </span>
                          <div className="adm-quick-copy">
                            <span className="adm-quick-title">MCP Server & AI</span>
                            <span className="adm-quick-sub">
                              {vi ? 'Token, 14 Tools & Playground' : 'Tokens, 14 tools & playground'}
                            </span>
                          </div>
                        </div>
                        <IconArrowRight size={14} />
                      </Link>
                      <Link className="adm-quick-tile" to={ROUTES.internalPolicies}>
                        <div className="adm-quick-left">
                          <span className="ov-card-icon">
                            <IconSliders size={15} />
                          </span>
                          <div className="adm-quick-copy">
                            <span className="adm-quick-title">
                              {vi ? 'Chính sách & Hệ thống' : 'Policies & system'}
                            </span>
                            <span className="adm-quick-sub">
                              {vi ? 'RBAC, TTL & JWKS' : 'RBAC, TTLs & JWKS'}
                            </span>
                          </div>
                        </div>
                        <IconArrowRight size={14} />
                      </Link>
                    </div>
                  </div>
                )}
              </section>
            </div>

            {/* Bottom Console Directory & Infrastructure Strip */}
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconSliders size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Phân hệ quản trị & hạ tầng OIDC' : 'Admin modules & OIDC infrastructure'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? `Khóa ký JWT: ${data.system.activeSigningKid} (${data.system.signingKeyCount} khóa công khai) · Chế độ đăng ký: ${data.system.registrationMode}`
                        : `Signing key: ${data.system.activeSigningKid} (${data.system.signingKeyCount} published) · Registration: ${data.system.registrationMode}`}
                    </p>
                  </div>
                </div>
                <Link className="btn btn--secondary btn--sm ov-btn-glide" to={ROUTES.internalPolicies}>
                  <span>{vi ? 'Chính sách & JWKS' : 'Policies & JWKS'}</span>
                  <IconArrowRight size={13} />
                </Link>
              </div>
              <div className="panel-body">
                <div className="adm-quick-grid">
                  {canReadUsers && (
                    <Link className="adm-quick-tile" to={ROUTES.internalUsers}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconUsers size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Danh bạ thành viên & Hồ sơ 360°' : 'User directory & 360° profiles'}
                          </span>
                          <span className="adm-quick-sub">
                            {vi
                              ? 'Xem 2FA, thu hồi phiên, cấp quyền vai trò và đặt lại mật khẩu'
                              : 'Inspect MFA, revoke sessions, assign RBAC roles, and reset credentials'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}

                  {canReadUsers && (
                    <Link className="adm-quick-tile" to={ROUTES.internalSessions}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconLaptop size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Giám sát phiên toàn tổ chức' : 'Global active sessions monitor'}
                          </span>
                          <span className="adm-quick-sub">
                            {vi
                              ? 'Theo dõi trình duyệt đang hoạt động và ngắt phiên tức thì'
                              : 'Monitor active browsers across the org and revoke sessions instantly'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}

                  {canWriteClients && (
                    <Link className="adm-quick-tile" to={ROUTES.internalClients}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconLayers size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Ứng dụng OIDC & Người dùng SSO' : 'OIDC applications & SSO users'}
                          </span>
                          <span className="adm-quick-sub">
                            {vi
                              ? 'Đăng ký Client, xoay Secret, quản lý grant người dùng'
                              : 'Register clients, rotate secrets, and manage per-app user grants'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}

                  {canReadBilling && (
                    <Link className="adm-quick-tile" to={ROUTES.internalBilling}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconCreditCard size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Tài chính, Rút tiền & Đối soát SePay' : 'Finance, payouts & SePay reconciliation'}
                          </span>
                          <span className="adm-quick-sub">
                            {vi
                              ? 'Duyệt lệnh rút 4 mắt, hoàn tiền, tra soát sao kê và khuyến mại'
                              : '4-eyes withdrawal approval, refunds, statement review & promotions'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}

                  {canReadSettings && (
                    <Link className="adm-quick-tile" to={ROUTES.internalSettings}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconSettings size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Cấu hình chung & Thông tin pháp nhân' : 'General settings & business profile'}
                          </span>
                          <span className="adm-quick-sub">
                            {vi
                              ? 'Quản lý bản nháp, xác minh email/SĐT hỗ trợ và công bố công khai'
                              : 'Draft, verify support channels, and publish public business metadata'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}

                  {canReadAudit && (
                    <Link className="adm-quick-tile" to={ROUTES.internalAudit}>
                      <div className="adm-quick-left">
                        <span className="ov-card-icon">
                          <IconActivity size={15} />
                        </span>
                        <div className="adm-quick-copy">
                          <span className="adm-quick-title">
                            {vi ? 'Nhật ký kiểm toán & Xuất dữ liệu' : 'Audit trail & compliance export'}
                          </span>
                          <span className="adm-quick-sub">
                            {data.system.health
                              ? vi
                                ? `Hàng đợi mail: ${data.system.health.mailPending} chờ · ${data.system.health.mailDead} lỗi`
                                : `Mail outbox: ${data.system.health.mailPending} pending · ${data.system.health.mailDead} dead`
                              : vi
                                ? 'Tra cứu sự kiện đăng nhập, thay đổi quyền và tải JSON'
                                : 'Filter security events, admin actions, and export JSON logs'}
                          </span>
                        </div>
                      </div>
                      <IconArrowRight size={14} />
                    </Link>
                  )}
                </div>
              </div>
            </section>
          </>
        )
      )}
    </>
  )
}
