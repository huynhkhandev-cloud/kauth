import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { internalClientDetailPath, ROUTES } from '@/app/routes.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import type { Role } from '@/platform/http/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowLeft,
  IconArrowUpRight,
  IconCheck,
  IconClock,
  IconCopy,
  IconFingerprint,
  IconGlobe,
  IconKeyRound,
  IconLaptop,
  IconLayers,
  IconLock,
  IconLogOut,
  IconMail,
  IconRefreshCw,
  IconSend,
  IconShieldCheck,
  IconSmartphone,
  IconTablet,
  IconTrash,
  IconUsers,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatAuditMetadata,
  formatDateTime,
  formatInitials,
  formatRelativeTime,
  formatRole,
  formatTimeRemaining,
  formatUtcTimestamp,
  parseUserAgent,
} from '@/shared/utils/format.ts'
import { validateEvidenceReference } from '@/shared/utils/validation.ts'
import {
  assignMemberRole,
  getAdminUserDetail,
  requestManualRecovery,
  requestUserEmailVerification,
  revokeAdminUserAllSessions,
  revokeAdminUserApplication,
  revokeAdminUserSession,
  revokeMemberRole,
  setMemberStatus,
  triggerAdminPasswordReset,
  type AdminUserDetailData,
} from '../api/admin.api.ts'

const ALL_ROLES: readonly Role[] = ['user', 'support', 'client_admin', 'security_admin', 'finance_reviewer', 'finance_approver', 'finance_operator', 'marketing_admin', 'settings_admin', 'super_admin']

type DetailTab = 'overview' | 'sessions' | 'applications' | 'roles' | 'activity'

type ConfirmAction =
  | { kind: 'suspend' }
  | { kind: 'activate' }
  | { kind: 'revokeAllSessions' }
  | { kind: 'passwordReset' }
  | { kind: 'verifyEmail' }
  | { kind: 'revokeApp'; clientId: string; name: string }
  | null

interface AdminUserDetailPageProps {
  userId: string
}

export function AdminUserDetailPage({ userId }: AdminUserDetailPageProps) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, hasPermission } = useSession()
  const flight = useSingleFlight()

  const [data, setData] = useState<AdminUserDetailData | null>(null)
  const [loading, setLoading] = useState(true)
  const [tab, setTab] = useState<DetailTab>('overview')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null)

  // Manual recovery modal
  const [recoveryOpen, setRecoveryOpen] = useState(false)
  const [evidenceRef, setEvidenceRef] = useState('')
  const [recoveryError, setRecoveryError] = useState<{ message: string; requestId?: string } | null>(null)

  const canSuspend = hasPermission('users:suspend')
  const canInvite = hasPermission('users:invite')
  const canWriteRoles = hasPermission('roles:write')
  const canRequestRecovery = hasPermission('recovery:request')
  const canWriteClients = hasPermission('clients:write')

  const loadDetail = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      try {
        setData(await getAdminUserDetail(userId, signal))
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            const info = errorSummary(err, locale)
            setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
          }
        }
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [locale, userId],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadDetail(controller.signal)
    return () => controller.abort()
  }, [loadDetail])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000)
    } catch {
      setCopiedKey(null)
    }
  }

  const handleConfirmedAction = async () => {
    if (!confirmAction || !data) return
    const action = confirmAction
    setConfirmAction(null)
    setBanner(null)
    setStepUpState(null)

    await flight.run(async () => {
      try {
        if (action.kind === 'suspend' || action.kind === 'activate') {
          const next = action.kind === 'suspend' ? 'suspended' : 'active'
          await setMemberStatus(data.user.id, next)
          setBanner({
            tone: 'success',
            message:
              next === 'suspended'
                ? vi
                  ? 'Đã tạm khóa tài khoản và đóng toàn bộ phiên đang hoạt động.'
                  : 'Account suspended and all active sessions signed out.'
                : vi
                  ? 'Đã mở lại tài khoản thành viên.'
                  : 'Account reactivated successfully.',
          })
        } else if (action.kind === 'revokeAllSessions') {
          await revokeAdminUserAllSessions(data.user.id)
          setBanner({
            tone: 'success',
            message: vi
              ? 'Đã đăng xuất toàn bộ phiên trình duyệt và thu hồi phiên SSO tập trung của thành viên.'
              : 'All active browser sessions and central SSO sessions were revoked.',
          })
        } else if (action.kind === 'passwordReset') {
          await triggerAdminPasswordReset(data.user.id)
          setBanner({
            tone: 'success',
            message: vi
              ? `Đã xếp lịch gửi liên kết đặt lại mật khẩu tới ${data.user.email}.`
              : `Password reset email queued for ${data.user.email}.`,
          })
        } else if (action.kind === 'verifyEmail') {
          await requestUserEmailVerification(data.user.id)
          setBanner({
            tone: 'success',
            message: vi
              ? `Đã xếp lịch gửi thư xác minh email tới ${data.user.email}.`
              : `Email verification link queued for ${data.user.email}.`,
          })
        } else if (action.kind === 'revokeApp') {
          await revokeAdminUserApplication(data.user.id, action.clientId)
          setBanner({
            tone: 'success',
            message: vi
              ? `Đã thu hồi quyền truy cập SSO vào ứng dụng "${action.name}".`
              : `Revoked SSO access to "${action.name}".`,
          })
        }
        await loadDetail()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleRevokeOneSession = async (sessionId: string) => {
    if (!data) return
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await revokeAdminUserSession(data.user.id, sessionId)
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã ngắt phiên trình duyệt đã chọn.'
            : 'Selected browser session terminated.',
        })
        await loadDetail()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleToggleRole = async (role: Role, assign: boolean) => {
    if (!data) return
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        if (assign) await assignMemberRole(data.user.id, role)
        else await revokeMemberRole(data.user.id, role)
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã cập nhật vai trò. Phiên cũ của thành viên đã được thu hồi để áp dụng quyền mới.'
            : 'Role updated. Previous sessions were revoked so updated permissions apply immediately.',
        })
        await loadDetail()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleOpenRecovery = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!data) return
    setRecoveryError(null)
    const errText = validateEvidenceReference(evidenceRef, locale)
    if (errText) {
      setRecoveryError({ message: errText })
      return
    }
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await requestManualRecovery(data.user.id, evidenceRef.trim())
        setRecoveryOpen(false)
        setEvidenceRef('')
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã mở yêu cầu khôi phục 2FA. Cần hai quản trị viên bảo mật độc lập phê duyệt.'
            : 'Recovery request opened. Requires two independent security administrator approvals.',
        })
        await loadDetail()
      } catch (err) {
        if (isStepUpError(err)) {
          setRecoveryOpen(false)
          handleMutationError(err)
        } else {
          setRecoveryError(errorSummary(err, locale))
        }
      }
    })
  }

  const isSelf = Boolean(data && session?.user.id === data.user.id)
  const hasMfa = Boolean(data && (data.credentials.totp || data.credentials.passkeys.length > 0))
  const assignedRoles = new Set(data?.roles.map((r) => r.role) ?? [])

  return (
    <>
      <div className="adm-back-row">
        <Link className="btn btn--secondary btn--sm" to={ROUTES.internalUsers}>
          <IconArrowLeft size={14} />
          <span>{vi ? 'Danh bạ thành viên' : 'Back to people'}</span>
        </Link>
      </div>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải hồ sơ định danh 360°...' : 'Loading Identity 360° profile...'}
          </div>
        </div>
      ) : !data ? (
        <div className="panel ov-card ov-card--full">
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconUsers size={22} />
            </span>
            <h1 className="ov-empty-title">
              {vi ? 'Không tìm thấy tài khoản' : 'Account not found'}
            </h1>
            <Link className="btn btn--primary btn--sm" to={ROUTES.internalUsers}>
              {vi ? 'Quay về danh bạ' : 'Back to directory'}
            </Link>
          </div>
        </div>
      ) : (
        <>
          {/* Sculpted User Identity 360° Hero */}
          <section className="ov-hero" aria-label={vi ? 'Hồ sơ định danh 360°' : 'Identity 360°'}>
            <div className="ov-hero-identity">
              <div className="ov-hero-avatar-wrap">
                <span className="ov-hero-avatar" aria-hidden="true">
                  {formatInitials(data.user.name, data.user.email)}
                </span>
                {data.user.status === 'active' && data.sessions.length > 0 && (
                  <span className="ov-hero-presence" aria-hidden="true" />
                )}
              </div>
              <div className="ov-hero-copy">
                <span className="ov-hero-eyebrow">
                  {vi ? 'Hồ sơ định danh 360°' : 'Identity 360° console'}
                </span>
                <h1 className="ov-hero-title">{data.user.name || data.user.email}</h1>
                <div className="ov-hero-meta">
                  <span
                    className={
                      data.user.status === 'active'
                        ? 'badge badge--success'
                        : data.user.status === 'suspended'
                          ? 'badge badge--danger'
                          : 'badge badge--warning'
                    }
                  >
                    {data.user.status === 'active'
                      ? vi
                        ? 'Đang hoạt động'
                        : 'Active'
                      : data.user.status === 'suspended'
                        ? vi
                          ? 'Đang tạm khóa'
                          : 'Suspended'
                        : data.user.status}
                  </span>
                  <span className={data.user.emailVerified ? 'ov-meta-pill' : 'badge badge--warning'}>
                    <IconMail size={12} />
                    <span>{data.user.email}</span>
                  </span>
                  <span className="ap-issuer-pill">
                    <span className="ap-issuer-url">sub: {data.user.subject}</span>
                    <button
                      type="button"
                      className="ov-copy-mini"
                      onClick={() => void handleCopy('sub', data.user.subject)}
                    >
                      {copiedKey === 'sub' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                      <span>{copiedKey === 'sub' ? t('copied') : t('copy')}</span>
                    </button>
                  </span>
                </div>
              </div>
            </div>

            <div className="ov-hero-actions">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                disabled={flight.pending}
                onClick={() => void loadDetail()}
              >
                <IconRefreshCw size={14} />
                <span>{vi ? 'Làm mới' : 'Refresh'}</span>
              </button>
              {canSuspend && data.user.status === 'active' && data.user.emailVerified && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                  onClick={() => setConfirmAction({ kind: 'passwordReset' })}
                >
                  <IconSend size={14} />
                  <span>{vi ? 'Đặt lại mật khẩu' : 'Reset password'}</span>
                </button>
              )}
              {canInvite && !data.user.emailVerified && data.user.status === 'active' && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                  onClick={() => setConfirmAction({ kind: 'verifyEmail' })}
                >
                  <IconMail size={14} />
                  <span>{vi ? 'Xác minh email' : 'Verify email'}</span>
                </button>
              )}
              {canRequestRecovery && data.user.status === 'active' && data.user.emailVerified && !isSelf && (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                  onClick={() => {
                    setRecoveryError(null)
                    setEvidenceRef('')
                    setRecoveryOpen(true)
                  }}
                >
                  <IconKeyRound size={14} />
                  <span>{vi ? 'Khôi phục 2FA' : '2FA recovery'}</span>
                </button>
              )}
              {canSuspend && (data.user.status === 'active' || data.user.status === 'suspended') && (
                <button
                  type="button"
                  className={data.user.status === 'active' ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm'}
                  disabled={flight.pending}
                  onClick={() =>
                    setConfirmAction({
                      kind: data.user.status === 'active' ? 'suspend' : 'activate',
                    })
                  }
                >
                  <span>
                    {data.user.status === 'active'
                      ? vi
                        ? 'Tạm khóa'
                        : 'Suspend'
                      : vi
                        ? 'Mở khóa'
                        : 'Reactivate'}
                  </span>
                </button>
              )}
            </div>
          </section>

          {/* 4 Live KPI Cards */}
          <section className="ov-kpi-grid" aria-label={vi ? 'Tổng quan tài khoản' : 'Account metrics'}>
            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconShieldCheck size={17} />
                </span>
                <span className={hasMfa ? 'badge badge--success' : 'badge badge--warning'}>
                  {hasMfa ? (vi ? 'Đã bảo vệ' : 'Protected') : vi ? 'Chưa bật' : 'Off'}
                </span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Xác thực hai lớp' : 'Two-factor auth'}</span>
                <span className="ov-kpi-value ov-kpi-value--text">
                  {data.credentials.totp ? 'TOTP' : vi ? 'Không TOTP' : 'No TOTP'} ·{' '}
                  {data.credentials.passkeys.length} Passkey
                </span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {vi
                    ? `Còn ${data.credentials.remainingRecoveryCodes} mã dự phòng`
                    : `${data.credentials.remainingRecoveryCodes} recovery codes left`}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconLaptop size={17} />
                </span>
                <span className="badge">{vi ? 'Trực tuyến' : 'Live'}</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Phiên đang mở' : 'Active sessions'}</span>
                <span className="ov-kpi-value">{data.sessions.length}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {data.sessions[0]
                    ? vi
                      ? `Gần nhất ${formatRelativeTime(data.sessions[0].lastSeenAt, locale)}`
                      : `Last active ${formatRelativeTime(data.sessions[0].lastSeenAt, locale)}`
                    : vi
                      ? 'Không có trình duyệt đang mở'
                      : 'No active browsers'}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconLayers size={17} />
                </span>
                <span className="badge">OIDC</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Ứng dụng SSO đã cấp quyền' : 'Authorized SSO apps'}</span>
                <span className="ov-kpi-value">{data.applications.length}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {vi ? 'Có thể thu hồi quyền từng ứng dụng' : 'Revocable per application'}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconUsers size={17} />
                </span>
                <span className="badge">RBAC</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Vai trò gán' : 'Assigned roles'}</span>
                <span className="ov-kpi-value">{data.roles.length}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {data.roles.map((r) => formatRole(r.role, locale)).join(', ')}
                </span>
              </div>
            </article>
          </section>

          {/* 5-Tab Identity 360° Workspace */}
          <div className="apd-tabs" role="tablist" aria-label={vi ? 'Mục hồ sơ 360°' : 'Identity 360° tabs'}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'overview'}
              className={tab === 'overview' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('overview')}
            >
              <IconShieldCheck size={14} />
              <span>{vi ? 'Xác thực & Hồ sơ' : 'Auth & Profile'}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'sessions'}
              className={tab === 'sessions' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('sessions')}
            >
              <IconLaptop size={14} />
              <span>{vi ? 'Phiên đang mở' : 'Sessions'}</span>
              <span className="apd-tab-count">{data.sessions.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'applications'}
              className={tab === 'applications' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('applications')}
            >
              <IconLayers size={14} />
              <span>{vi ? 'Ứng dụng SSO' : 'SSO Apps'}</span>
              <span className="apd-tab-count">{data.applications.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'roles'}
              className={tab === 'roles' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('roles')}
            >
              <IconUsers size={14} />
              <span>{vi ? 'Vai trò RBAC' : 'RBAC Roles'}</span>
              <span className="apd-tab-count">{data.roles.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'activity'}
              className={tab === 'activity' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('activity')}
            >
              <IconActivity size={14} />
              <span>{vi ? 'Nhật ký hoạt động' : 'Activity'}</span>
              <span className="apd-tab-count">{data.recentActivity.length}</span>
            </button>
          </div>

          {/* TAB 1: Overview & Credentials */}
          {tab === 'overview' && (
            <div className="db-grid-2">
              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconLock size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Phương thức đăng nhập & 2FA' : 'Credentials & MFA posture'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Chi tiết mật khẩu, ứng dụng tạo mã, khóa Passkey và tài khoản liên kết.'
                          : 'Breakdown of local password, TOTP authenticator, passkeys, and Google federation.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-list">
                  <div className="sec-factor-row">
                    <div className="sec-factor-left">
                      <span className="sec-factor-icon">
                        <IconLock size={16} />
                      </span>
                      <div>
                        <div className="row-title">
                          <span>{vi ? 'Mật khẩu cục bộ' : 'Local password'}</span>
                          <span className={data.credentials.hasPassword ? 'badge badge--success' : 'badge'}>
                            {data.credentials.hasPassword ? (vi ? 'Đã đặt' : 'Set') : vi ? 'Chưa có' : 'None'}
                          </span>
                        </div>
                        <div className="row-meta">
                          {data.credentials.passwordChangedAt
                            ? vi
                              ? `Đổi gần nhất: ${formatDateTime(data.credentials.passwordChangedAt, locale)}`
                              : `Last changed: ${formatDateTime(data.credentials.passwordChangedAt, locale)}`
                            : vi
                              ? 'Chưa thiết lập mật khẩu riêng'
                              : 'No local password configured'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="sec-factor-row">
                    <div className="sec-factor-left">
                      <span className="sec-factor-icon">
                        <IconSmartphone size={16} />
                      </span>
                      <div>
                        <div className="row-title">
                          <span>{vi ? 'Ứng dụng xác thực (TOTP)' : 'Authenticator app (TOTP)'}</span>
                          <span className={data.credentials.totp ? 'badge badge--success' : 'badge badge--warning'}>
                            {data.credentials.totp ? (vi ? 'Đã bật' : 'Active') : vi ? 'Chưa bật' : 'Off'}
                          </span>
                        </div>
                        <div className="row-meta">
                          {data.credentials.totp
                            ? `${vi ? 'Kích hoạt ' : 'Enrolled '}${formatDateTime(data.credentials.totp.createdAt, locale)}`
                            : vi
                              ? 'Thành viên chưa cài đặt mã 6 số'
                              : 'No TOTP authenticator enrolled'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="sec-factor-row">
                    <div className="sec-factor-left">
                      <span className="sec-factor-icon">
                        <IconFingerprint size={16} />
                      </span>
                      <div>
                        <div className="row-title">
                          <span>{vi ? 'Passkey & Khóa bảo mật' : 'Passkeys & security keys'}</span>
                          <span className="badge mono">{data.credentials.passkeys.length}</span>
                        </div>
                        <div className="row-meta">
                          {data.credentials.passkeys.length > 0
                            ? data.credentials.passkeys.map((pk) => pk.name).join(' · ')
                            : vi
                              ? 'Chưa đăng ký khóa phần cứng hoặc Passkey'
                              : 'No hardware keys or passkeys registered'}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="sec-factor-row">
                    <div className="sec-factor-left">
                      <span className="sec-factor-icon">
                        <IconGlobe size={16} />
                      </span>
                      <div>
                        <div className="row-title">
                          <span>Google</span>
                          <span className={data.credentials.google.linked ? 'badge badge--success' : 'badge'}>
                            {data.credentials.google.linked
                              ? vi
                                ? 'Đã liên kết'
                                : 'Linked'
                              : vi
                                ? 'Chưa liên kết'
                                : 'Not linked'}
                          </span>
                        </div>
                        <div className="row-meta">
                          {data.credentials.google.linkedAt
                            ? `${vi ? 'Liên kết ' : 'Linked '}${formatDateTime(data.credentials.google.linkedAt, locale)}`
                            : vi
                              ? 'Chưa liên kết tài khoản Google'
                              : 'No Google identity linked'}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              <section className="panel ov-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconClock size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Metadata tài khoản & Khôi phục' : 'Account metadata & recoveries'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Định danh kỹ thuật, mốc thời gian và lịch sử yêu cầu khôi phục gần đây.'
                          : 'Canonical identifiers, timestamps, and recent recovery history.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body">
                  <div className="adm-kv-list">
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">User ID</span>
                      <code className="adm-kv-code">{data.user.id}</code>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Xác minh email' : 'Email verified'}</span>
                      <span className={data.user.emailVerified ? 'badge badge--success' : 'badge badge--warning'}>
                        {data.user.emailVerifiedAt
                          ? formatDateTime(data.user.emailVerifiedAt, locale)
                          : vi
                            ? 'Chưa xác minh'
                            : 'Unverified'}
                      </span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Bắt buộc cài 2FA lần tới' : 'Force MFA enrollment'}</span>
                      <span className={data.user.requireMfaEnrollment ? 'badge badge--warning' : 'badge'}>
                        {data.user.requireMfaEnrollment ? (vi ? 'Có' : 'Required') : vi ? 'Không' : 'No'}
                      </span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Ngày tạo' : 'Created'}</span>
                      <span className="hint">{formatDateTime(data.user.createdAt, locale)}</span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Cập nhật gần nhất' : 'Last updated'}</span>
                      <span className="hint">{formatDateTime(data.user.updatedAt, locale)}</span>
                    </div>
                    <div className="adm-kv-row">
                      <span className="adm-kv-label">{vi ? 'Yêu cầu khôi phục gần đây' : 'Recent recoveries'}</span>
                      <span className="badge mono">{data.recoveries.length}</span>
                    </div>
                  </div>
                </div>
              </section>
            </div>
          )}

          {/* TAB 2: Active Sessions */}
          {tab === 'sessions' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconLaptop size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Phiên trình duyệt đang hoạt động' : 'Active browser sessions'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Ngắt từng trình duyệt cụ thể hoặc buộc đăng xuất toàn bộ thiết bị của thành viên.'
                        : 'Revoke individual browsers or force sign-out across all devices and SSO grants.'}
                    </p>
                  </div>
                </div>
                {canSuspend && data.sessions.length > 0 && (
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    disabled={flight.pending}
                    onClick={() => setConfirmAction({ kind: 'revokeAllSessions' })}
                  >
                    <IconLogOut size={13} />
                    <span>{vi ? 'Đăng xuất mọi thiết bị' : 'Revoke all sessions'}</span>
                  </button>
                )}
              </div>

              {data.sessions.length === 0 ? (
                <div className="ov-empty">
                  <span className="ov-empty-emblem" aria-hidden="true">
                    <IconLaptop size={22} />
                  </span>
                  <h3 className="ov-empty-title">
                    {vi ? 'Không có phiên nào đang mở' : 'No active sessions'}
                  </h3>
                  <p className="ov-empty-desc">
                    {vi
                      ? 'Thành viên hiện không đăng nhập trên bất kỳ trình duyệt nào.'
                      : 'This member does not currently have any active portal browser sessions.'}
                  </p>
                </div>
              ) : (
                <ul className="ses-list">
                  {data.sessions.map((s) => {
                    const device = parseUserAgent(s.userAgent, locale)
                    return (
                      <li key={s.id} className="ses-row">
                        <div className="ses-row-main">
                          <div className="ses-row-left">
                            <span className="sec-factor-icon" aria-hidden="true">
                              {device.deviceKind === 'mobile' ? (
                                <IconSmartphone size={17} />
                              ) : device.deviceKind === 'tablet' ? (
                                <IconTablet size={17} />
                              ) : (
                                <IconLaptop size={17} />
                              )}
                            </span>
                            <div>
                              <div className="row-title">
                                <span>{device.label}</span>
                                {s.current && (
                                  <span className="badge badge--success">
                                    {vi ? 'Phiên của bạn' : 'Your session'}
                                  </span>
                                )}
                                {s.amr.includes('mfa') && <span className="badge">2FA</span>}
                                {s.kind === 'recovery' && (
                                  <span className="badge badge--warning">
                                    {vi ? 'Khôi phục' : 'Recovery'}
                                  </span>
                                )}
                              </div>
                              <div className="ses-row-pills">
                                <span className="ses-row-pill">
                                  <IconClock size={12} />
                                  <span>{formatDateTime(s.createdAt, locale)}</span>
                                </span>
                                <span className="ses-row-pill">
                                  <IconActivity size={12} />
                                  <span>{formatRelativeTime(s.lastSeenAt, locale)}</span>
                                </span>
                                <span className="ses-row-pill">
                                  <IconShieldCheck size={12} />
                                  <span>{formatTimeRemaining(s.expiresAt, locale)}</span>
                                </span>
                              </div>
                            </div>
                          </div>

                          {canSuspend && (
                            <button
                              type="button"
                              className="btn btn--danger btn--sm"
                              disabled={flight.pending || s.current}
                              onClick={() => void handleRevokeOneSession(s.id)}
                            >
                              <IconLogOut size={13} />
                              <span>{vi ? 'Ngắt phiên' : 'Revoke'}</span>
                            </button>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          )}

          {/* TAB 3: Authorized SSO Applications */}
          {tab === 'applications' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconLayers size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Ứng dụng SSO đã ủy quyền' : 'Authorized OIDC applications'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Các ứng dụng hiện giữ grant hợp lệ của thành viên này.'
                        : 'Applications currently holding active OIDC grants for this user.'}
                    </p>
                  </div>
                </div>
              </div>

              {data.applications.length === 0 ? (
                <div className="ov-empty">
                  <span className="ov-empty-emblem" aria-hidden="true">
                    <IconLayers size={22} />
                  </span>
                  <h3 className="ov-empty-title">
                    {vi ? 'Chưa ủy quyền ứng dụng SSO nào' : 'No active SSO application grants'}
                  </h3>
                  <p className="ov-empty-desc">
                    {vi
                      ? 'Thành viên chưa có grant OIDC nào đang hoạt động.'
                      : 'This member currently has no live OIDC application grants.'}
                  </p>
                </div>
              ) : (
                <div className="panel-list">
                  {data.applications.map((app) => (
                    <div key={app.clientId} className="sec-factor-row">
                      <div className="sec-factor-left">
                        <span className="sec-factor-icon">
                          <IconLayers size={16} />
                        </span>
                        <div>
                          <div className="row-title">
                            {canWriteClients ? (
                              <Link
                                className="adm-user-link"
                                to={internalClientDetailPath(app.clientId)}
                              >
                                {app.name}
                              </Link>
                            ) : (
                              <span>{app.name}</span>
                            )}
                            <code className="badge mono">{app.clientId}</code>
                            {app.offlineAccess && (
                              <span className="badge badge--warning">offline_access</span>
                            )}
                          </div>
                          <div className="row-meta">
                            {vi ? 'Cấp lúc ' : 'Granted '}
                            {formatDateTime(app.createdAt, locale)} · {vi ? 'Hết hạn ' : 'Expires '}
                            {formatTimeRemaining(app.expiresAt, locale)}
                          </div>
                          <div className="adm-perm-chips mt-12">
                            {app.scopes.map((sc) => (
                              <span key={sc} className="adm-perm-chip">
                                {sc}
                              </span>
                            ))}
                          </div>
                        </div>
                      </div>
                      <div className="btn-group">
                        {canWriteClients && (
                          <Link
                            className="btn btn--secondary btn--sm"
                            to={internalClientDetailPath(app.clientId)}
                          >
                            <span>{vi ? 'Mở ứng dụng' : 'Open app'}</span>
                            <IconArrowUpRight size={13} />
                          </Link>
                        )}
                        {canSuspend && (
                          <button
                            type="button"
                            className="btn btn--danger btn--sm"
                            disabled={flight.pending}
                            onClick={() =>
                              setConfirmAction({
                                kind: 'revokeApp',
                                clientId: app.clientId,
                                name: app.name,
                              })
                            }
                          >
                            <IconTrash size={13} />
                            <span>{vi ? 'Thu hồi' : 'Revoke'}</span>
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          {/* TAB 4: RBAC Roles */}
          {tab === 'roles' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconUsers size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">{vi ? 'Quản lý vai trò RBAC' : 'RBAC role assignments'}</h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Thay đổi vai trò sẽ tự động đóng phiên hiện tại của thành viên để áp dụng phân quyền mới.'
                        : 'Assigning or revoking a role revokes active sessions so new permissions apply cleanly.'}
                    </p>
                  </div>
                </div>
              </div>
              <div className="panel-list">
                {ALL_ROLES.map((role) => {
                  const assignment = data.roles.find((r) => r.role === role)
                  const assigned = assignedRoles.has(role)
                  const isBase = role === 'user'
                  return (
                    <div key={role} className="sec-factor-row">
                      <div className="sec-factor-left">
                        <span className="sec-factor-icon">
                          <IconShieldCheck size={16} />
                        </span>
                        <div>
                          <div className="row-title">
                            <span>{formatRole(role, locale)}</span>
                            <span className="badge mono">{role}</span>
                            {assigned && (
                              <span className="badge badge--success">
                                {vi ? 'Đang hoạt động' : 'Assigned'}
                              </span>
                            )}
                          </div>
                          <div className="row-meta">
                            {assignment
                              ? vi
                                ? `Cấp lúc ${formatDateTime(assignment.createdAt, locale)} · bởi ${assignment.assignedBy}`
                                : `Assigned ${formatDateTime(assignment.createdAt, locale)} · by ${assignment.assignedBy}`
                              : vi
                                ? 'Chưa gán cho thành viên này'
                                : 'Not assigned to this account'}
                          </div>
                        </div>
                      </div>
                      {canWriteRoles && (
                        <button
                          type="button"
                          className={assigned ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm'}
                          disabled={flight.pending || (isBase && assigned) || data.user.status === 'deleted'}
                          onClick={() => void handleToggleRole(role, !assigned)}
                        >
                          {assigned ? (vi ? 'Gỡ vai trò' : 'Revoke') : vi ? 'Cấp vai trò' : 'Assign'}
                        </button>
                      )}
                    </div>
                  )
                })}
              </div>
            </section>
          )}

          {/* TAB 5: Activity Audit Trail */}
          {tab === 'activity' && (
            <section className="panel ov-card ov-card--full">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconActivity size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? '25 sự kiện kiểm toán gần nhất' : 'Recent 25 audit events'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Bao gồm cả thao tác do thành viên thực hiện và thay đổi quản trị tác động lên tài khoản này.'
                        : 'Includes actions performed by this member and administrative changes targeting this account.'}
                    </p>
                  </div>
                </div>
              </div>

              {data.recentActivity.length === 0 ? (
                <div className="ov-empty">
                  <span className="ov-empty-emblem" aria-hidden="true">
                    <IconActivity size={22} />
                  </span>
                  <h3 className="ov-empty-title">
                    {vi ? 'Chưa có nhật ký hoạt động' : 'No recent audit events'}
                  </h3>
                </div>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                        <th>{vi ? 'Sự kiện' : 'Event'}</th>
                        <th>{vi ? 'Kết quả' : 'Outcome'}</th>
                        <th>{vi ? 'Chi tiết' : 'Details'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.recentActivity.map((ev) => {
                        const chips = formatAuditMetadata(ev.metadata, locale)
                        const utc = formatUtcTimestamp(ev.at)
                        const [utcDate, utcTime] = utc.split(' ')
                        return (
                          <tr key={ev.eventId}>
                            <td className="dt-num">
                              <div className="dt-time">
                                <span className="dt-time-main mono">{utcDate}</span>
                                <span className="dt-time-sub mono">{utcTime ? `${utcTime} UTC` : ''}</span>
                              </div>
                            </td>
                            <td>
                              <div className="dt-entity-copy">
                                <span className="dt-entity-name">{formatAuditAction(ev.action, locale)}</span>
                                <span className="dt-entity-sub mono">{ev.action}</span>
                              </div>
                            </td>
                            <td className="dt-nowrap">
                              <span className="dt-status">
                                <span
                                  className={
                                    ev.outcome === 'success'
                                      ? 'dt-dot dt-dot--success'
                                      : 'dt-dot dt-dot--danger'
                                  }
                                  aria-hidden="true"
                                />
                                <span>
                                  {ev.outcome === 'success'
                                    ? vi
                                      ? 'Thành công'
                                      : 'Success'
                                    : vi
                                      ? 'Thất bại'
                                      : 'Failure'}
                                </span>
                              </span>
                            </td>
                            <td className="dt-nowrap">
                              {chips.length > 0 ? (
                                <div className="dt-chips" title={chips.join(' · ')}>
                                  <span className="dt-pill dt-pill--muted">{chips[0]}</span>
                                  {chips.length > 1 && (
                                    <span className="dt-pill dt-pill--muted">+{chips.length - 1}</span>
                                  )}
                                </div>
                              ) : (
                                <span className="hint">—</span>
                              )}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}
        </>
      )}

      {/* Confirmation Modal for Account Remediation */}
      <ModalDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === 'suspend'
            ? vi
              ? 'Tạm khóa tài khoản'
              : 'Suspend account'
            : confirmAction?.kind === 'activate'
              ? vi
                ? 'Mở lại tài khoản'
                : 'Reactivate account'
              : confirmAction?.kind === 'revokeAllSessions'
                ? vi
                  ? 'Đăng xuất toàn bộ thiết bị'
                  : 'Force sign out everywhere'
                : confirmAction?.kind === 'passwordReset'
                  ? vi
                    ? 'Gửi liên kết đặt lại mật khẩu'
                    : 'Send password reset link'
                  : confirmAction?.kind === 'verifyEmail'
                    ? vi
                      ? 'Gửi liên kết xác minh email'
                      : 'Send email verification'
                    : vi
                      ? 'Thu hồi quyền ứng dụng SSO'
                      : 'Revoke SSO application access'
        }
        onClose={() => setConfirmAction(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setConfirmAction(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className={
                confirmAction?.kind === 'suspend' ||
                confirmAction?.kind === 'revokeAllSessions' ||
                confirmAction?.kind === 'revokeApp'
                  ? 'btn btn--danger-solid btn--sm'
                  : 'btn btn--primary btn--sm'
              }
              disabled={flight.pending}
              onClick={() => void handleConfirmedAction()}
            >
              <span>{vi ? 'Xác nhận thực hiện' : 'Confirm action'}</span>
            </button>
          </>
        }
      >
        {confirmAction && data && (
          <div className="ses-modal-warn">
            <IconAlertTriangle size={16} />
            <span>
              {confirmAction.kind === 'suspend' &&
                (vi
                  ? `Tạm khóa ${data.user.email} sẽ đăng xuất ngay mọi trình duyệt và chặn đăng nhập SSO mới.`
                  : `Suspending ${data.user.email} signs out all devices immediately and blocks new SSO logins.`)}
              {confirmAction.kind === 'activate' &&
                (vi
                  ? `Mở lại ${data.user.email} cho phép thành viên đăng nhập trở lại.`
                  : `Reactivating ${data.user.email} restores normal sign-in access.`)}
              {confirmAction.kind === 'revokeAllSessions' &&
                (vi
                  ? `Toàn bộ phiên cổng tài khoản và phiên OIDC tập trung của ${data.user.email} sẽ bị thu hồi ngay lập tức.`
                  : `All active portal and central OIDC sessions for ${data.user.email} will be terminated immediately.`)}
              {confirmAction.kind === 'passwordReset' &&
                (vi
                  ? `Hệ thống sẽ xếp lịch gửi liên kết đặt lại mật khẩu dùng 1 lần tới ${data.user.email}.`
                  : `A one-time password reset email will be queued for ${data.user.email}.`)}
              {confirmAction.kind === 'verifyEmail' &&
                (vi
                  ? `Hệ thống sẽ gửi liên kết xác nhận địa chỉ email tới ${data.user.email}.`
                  : `A verification link will be sent to ${data.user.email}.`)}
              {confirmAction.kind === 'revokeApp' &&
                (vi
                  ? `Thu hồi mọi grant OIDC hiện hành của ${data.user.email} đối với ứng dụng "${confirmAction.name}".`
                  : `Revoke all active OIDC grants for ${data.user.email} on "${confirmAction.name}".`)}
            </span>
          </div>
        )}
      </ModalDialog>

      {/* Manual 2FA Recovery Modal */}
      <ModalDialog
        open={recoveryOpen}
        title={vi ? 'Mở yêu cầu khôi phục 2FA' : 'Open 2FA recovery request'}
        onClose={() => setRecoveryOpen(false)}
      >
        <form className="form-stack" onSubmit={handleOpenRecovery}>
          {recoveryError && (
            <Alert
              tone="danger"
              message={recoveryError.message}
              requestId={recoveryError.requestId}
            />
          )}
          <div className="field">
            <label className="label" htmlFor="detail-recovery-evidence">
              {vi ? 'Mã hồ sơ / ticket xác minh' : 'Evidence / ticket reference'}
            </label>
            <div className="field-box">
              <span className="field-box-icon">
                <IconKeyRound size={15} />
              </span>
              <input
                id="detail-recovery-evidence"
                className="field-box-input mono"
                type="text"
                maxLength={120}
                value={evidenceRef}
                disabled={flight.pending}
                required
                autoFocus
                placeholder="VD: SEC-2026-0412"
                onChange={(event) => setEvidenceRef(event.target.value)}
              />
            </div>
          </div>
          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setRecoveryOpen(false)}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={flight.pending}>
              <span>{vi ? 'Mở yêu cầu khôi phục' : 'Open request'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>
    </>
  )
}
