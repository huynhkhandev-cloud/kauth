import { PromotionBanner } from '@/features/billing/PromotionBanner.tsx'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary, isPasswordStepUpError, isStepUpError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconArrowRight,
  IconArrowUpRight,
  IconCheck,
  IconCopy,
  IconLaptop,
  IconLayers,
  IconLock,
  IconMail,
  IconMailCheck,
  IconRotateCcw,
  IconSend,
  IconShieldCheck,
  IconUser,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatInitials } from '@/shared/utils/format.ts'
import { validateDisplayName, validateMailbox } from '@/shared/utils/validation.ts'
import {
  listLinkedApplications,
  listSessions,
  requestEmailChange,
  updateProfile,
  type LinkedApplication,
} from '../api/account.api.ts'

export function AccountOverviewPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, refresh } = useSession()
  const profileFlight = useSingleFlight()
  const emailFlight = useSingleFlight()
  const appsFlight = useSingleFlight()

  const initialName = session?.user.name ?? ''
  const [name, setName] = useState(initialName)
  const [profileSaved, setProfileSaved] = useState(false)
  const [profileError, setProfileError] = useState<{ message: string; requestId?: string } | null>(null)

  const [nextEmail, setNextEmail] = useState('')
  const [emailMessage, setEmailMessage] = useState<string | null>(null)
  const [emailError, setEmailError] = useState<{ message: string; requestId?: string } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [copiedEmail, setCopiedEmail] = useState(false)

  const [apps, setApps] = useState<LinkedApplication[]>([])
  const [appsCursor, setAppsCursor] = useState<string | null>(null)
  const [appsLoading, setAppsLoading] = useState(true)
  const [appsError, setAppsError] = useState<{ message: string; requestId?: string } | null>(null)

  const [sessionCount, setSessionCount] = useState<number | null>(null)
  const [hasMoreSessions, setHasMoreSessions] = useState(false)

  useEffect(() => {
    if (session?.user.name !== undefined) {
      setName(session.user.name)
    }
  }, [session?.user.name])

  const loadApplications = useCallback(
    async (cursor?: string, append = false, signal?: AbortSignal) => {
      if (!append) setAppsLoading(true)
      setAppsError(null)
      try {
        const page = await listLinkedApplications(cursor, 25, signal)
        setApps((prev) => (append ? [...prev, ...page.items] : page.items))
        setAppsCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) setAppsError(errorSummary(err, locale))
      } finally {
        if (!signal?.aborted) setAppsLoading(false)
      }
    },
    [locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadApplications(undefined, false, controller.signal)
    void listSessions(undefined, 25, controller.signal)
      .then((page) => {
        if (!controller.signal.aborted) {
          setSessionCount(page.items.length)
          setHasMoreSessions(Boolean(page.nextCursor))
        }
      })
      .catch(() => {
        // Keep session KPI graceful if summary request fails
      })
    return () => controller.abort()
  }, [loadApplications])

  const handleSaveProfile = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setProfileSaved(false)
    setProfileError(null)
    const validation = validateDisplayName(name, locale)
    if (validation) {
      setProfileError({ message: validation })
      return
    }
    const trimmed = name.trim()
    await profileFlight.run(async () => {
      try {
        await updateProfile(trimmed)
        await refresh()
        setProfileSaved(true)
      } catch (err) {
        setProfileError(errorSummary(err, locale))
      }
    })
  }

  const handleRequestEmailChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setEmailMessage(null)
    setEmailError(null)
    setStepUpState(null)
    const address = nextEmail.trim()
    const validation = validateMailbox(address, locale)
    if (validation) {
      setEmailError({ message: validation })
      return
    }
    await emailFlight.run(async () => {
      try {
        await requestEmailChange(address)
        setEmailMessage(
          vi
            ? 'Chúng tôi đã gửi liên kết xác nhận đến địa chỉ email mới của bạn. Hãy kiểm tra hộp thư để hoàn tất.'
            : 'Check your new email address for the confirmation link to finish changing your email.',
        )
        setNextEmail('')
      } catch (err) {
        if (isStepUpError(err)) {
          setStepUpState({ requirePassword: isPasswordStepUpError(err) })
        } else {
          setEmailError(errorSummary(err, locale))
        }
      }
    })
  }

  const handleCopyEmail = async () => {
    const email = session?.user.email
    if (!email) return
    try {
      await navigator.clipboard.writeText(email)
      setCopiedEmail(true)
      window.setTimeout(() => setCopiedEmail(false), 1800)
    } catch {
      setCopiedEmail(false)
    }
  }

  const hasMfa = Boolean(session?.assurance.amr.includes('mfa'))
  const emailVerified = Boolean(session?.user.emailVerified)
  const profileDirty = name.trim() !== initialName.trim()
  const displayName = session?.user.name || session?.user.email || t('sidebarAccount')

  return (
    <>
      <PromotionBanner placement="dashboard" />
      <section className="ov-hero" aria-label={vi ? 'Hồ sơ tài khoản' : 'Account identity'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              {formatInitials(session?.user.name ?? '', session?.user.email ?? '')}
            </span>
            <span className="ov-hero-presence" aria-hidden="true" />
          </div>

          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Tài khoản tập trung KWork' : 'KWork Central Account'}
            </span>
            <h1 className="ov-hero-title">{displayName}</h1>
            <div className="ov-hero-meta">
              {session?.user.email && (
                <span className="ov-meta-pill ov-meta-pill--mono">
                  <IconMail size={12} />
                  <span>{session.user.email}</span>
                </span>
              )}
              <span className="ov-meta-pill">
                <IconShieldCheck size={12} />
                <span>
                  {hasMfa
                    ? vi
                      ? 'Bảo vệ 2 lớp đang bật'
                      : '2FA active'
                    : vi
                      ? 'Xác thực tiêu chuẩn'
                      : 'Standard session'}
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <Link className="btn btn--secondary btn--sm" to={ROUTES.accountSecurity}>
            <IconShieldCheck size={15} />
            <span>{vi ? 'Cài đặt bảo mật' : 'Security settings'}</span>
          </Link>
          <Link className="btn btn--primary btn--sm ov-btn-glide" to={ROUTES.accountApplications}>
            <IconLayers size={15} />
            <span>{t('myApplications')}</span>
            <IconArrowRight size={14} />
          </Link>
        </div>
      </section>

      {/* Interactive 4-Column Bento KPI Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Tóm tắt tài khoản' : 'Account summary'}>
        <Link className="ov-kpi-card" to={ROUTES.accountSecurity}>
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className="ov-kpi-corner ov-kpi-corner--glide">
              <IconArrowUpRight size={16} />
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Xác thực hai lớp' : 'Two-factor status'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {hasMfa ? (vi ? 'Đã bảo vệ' : 'Protected') : vi ? 'Tiêu chuẩn' : 'Standard'}
            </span>
            <div className="ov-meter" aria-hidden="true">
              <span className="ov-meter-seg ov-meter-seg--filled" />
              <span className={hasMfa ? 'ov-meter-seg ov-meter-seg--filled' : 'ov-meter-seg'} />
            </div>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {hasMfa
                ? vi
                  ? 'Phiên hiện tại đã xác thực 2FA'
                  : 'Current session verified with 2FA'
                : vi
                  ? 'Khuyên bật xác thực 2 lớp'
                  : 'Enable two-factor protection'}
            </span>
          </div>
        </Link>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconMailCheck size={17} />
            </span>
            <span className={emailVerified ? 'badge badge--success' : 'badge badge--warning'}>
              {emailVerified ? (vi ? 'Hợp lệ' : 'Verified') : vi ? 'Chờ xác minh' : 'Pending'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Xác minh email' : 'Email verification'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {emailVerified
                ? vi
                  ? 'Đã xác minh'
                  : 'Verified'
                : vi
                  ? 'Chưa xác minh'
                  : 'Unverified'}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy mono">{session?.user.email ?? '—'}</span>
            {session?.user.email && (
              <button
                type="button"
                className="ov-copy-mini"
                onClick={() => void handleCopyEmail()}
              >
                {copiedEmail ? <IconCheck size={12} /> : <IconCopy size={12} />}
                <span>{copiedEmail ? t('copied') : t('copy')}</span>
              </button>
            )}
          </div>
        </article>

        <Link className="ov-kpi-card" to={ROUTES.accountApplications}>
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLayers size={17} />
            </span>
            <span className="ov-kpi-corner ov-kpi-corner--glide">
              <IconArrowUpRight size={16} />
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Ứng dụng kết nối' : 'Connected apps'}</span>
            <span className="ov-kpi-value">
              {appsLoading ? '—' : `${apps.length}${appsCursor ? '+' : ''}`}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi ? 'Quyền đăng nhập SSO đang bật' : 'Active SSO app grants'}
            </span>
          </div>
        </Link>

        <Link className="ov-kpi-card" to={ROUTES.accountSessions}>
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLaptop size={17} />
            </span>
            <span className="ov-kpi-corner ov-kpi-corner--glide">
              <IconArrowUpRight size={16} />
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Thiết bị hoạt động' : 'Active devices'}</span>
            <span className="ov-kpi-value">
              {sessionCount === null ? '—' : `${sessionCount}${hasMoreSessions ? '+' : ''}`}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi ? 'Trình duyệt đang giữ phiên' : 'Signed-in browser sessions'}
            </span>
          </div>
        </Link>
      </section>

      {stepUpState && (
        <StepUpNotice destination="account" requirePassword={stepUpState.requirePassword} />
      )}

      {/* 2-Column Workspace Grid with Custom Monochrome Inputs */}
      <div className="db-grid-2">
        <section className="panel ov-card">
          <div className="panel-header">
            <div className="ov-card-head">
              <span className="ov-card-icon">
                <IconUser size={16} />
              </span>
              <div>
                <h2 className="panel-title">{vi ? 'Thông tin cá nhân' : 'Personal information'}</h2>
                <p className="panel-subtitle">
                  {vi
                    ? 'Tên hiển thị xuất hiện trên các ứng dụng bạn đăng nhập.'
                    : 'Display name shown across connected applications.'}
                </p>
              </div>
            </div>
            {profileDirty ? (
              <span className="ov-dirty-pill">
                <span className="ov-dirty-dot" aria-hidden="true" />
                <span>{vi ? 'Chưa lưu' : 'Unsaved'}</span>
              </span>
            ) : (
              <span className="badge">{vi ? 'Đã đồng bộ' : 'Synced'}</span>
            )}
          </div>

          <div className="panel-body ov-card-body">
            {profileSaved && (
              <Alert
                tone="success"
                message={vi ? 'Tên hiển thị của bạn đã được cập nhật.' : 'Your display name has been updated.'}
              />
            )}
            {profileError && (
              <Alert tone="danger" message={profileError.message} requestId={profileError.requestId} />
            )}

            <form className="ov-form" onSubmit={handleSaveProfile}>
              <div className="field">
                <div className="field-row">
                  <label className="label" htmlFor="profile-name">
                    {vi ? 'Tên hiển thị' : 'Display name'}
                  </label>
                  <span className="field-counter">{name.length}/100</span>
                </div>
                <div className="field-box">
                  <span className="field-box-icon">
                    <IconUser size={15} />
                  </span>
                  <input
                    id="profile-name"
                    className="field-box-input"
                    type="text"
                    maxLength={100}
                    placeholder={vi ? 'Nhập tên hiển thị của bạn...' : 'Enter your display name...'}
                    value={name}
                    disabled={profileFlight.pending}
                    required
                    onChange={(event) => {
                      setName(event.target.value)
                      if (profileSaved) setProfileSaved(false)
                    }}
                  />
                  {name.length > 0 && !profileFlight.pending && (
                    <button
                      type="button"
                      className="field-box-clear"
                      aria-label={vi ? 'Xóa nhanh' : 'Clear'}
                      onClick={() => setName('')}
                    >
                      <IconX size={13} />
                    </button>
                  )}
                </div>
                <span className="hint">
                  {vi
                    ? 'Tên này được đồng bộ tự động qua hồ sơ OIDC khi bạn đăng nhập ứng dụng.'
                    : 'Synced automatically to connected apps via your OIDC profile.'}
                </span>
              </div>

              <div className="ov-card-foot">
                <span className="hint">
                  {profileDirty
                    ? vi
                      ? 'Bạn có thay đổi chưa lưu'
                      : 'You have unsaved changes'
                    : vi
                      ? 'Thông tin hiện đang khớp với hồ sơ'
                      : 'Profile is up to date'}
                </span>
                <div className="btn-group">
                  {profileDirty && (
                    <button
                      type="button"
                      className="btn btn--secondary btn--sm"
                      disabled={profileFlight.pending}
                      onClick={() => {
                        setName(initialName)
                        setProfileError(null)
                      }}
                    >
                      <IconRotateCcw size={13} />
                      <span>{vi ? 'Hoàn tác' : 'Reset'}</span>
                    </button>
                  )}
                  <button
                    type="submit"
                    className="btn btn--primary btn--sm"
                    disabled={profileFlight.pending || !profileDirty}
                  >
                    <IconCheck size={14} />
                    <span>{profileFlight.pending ? t('saving') : t('saveChanges')}</span>
                  </button>
                </div>
              </div>
            </form>
          </div>
        </section>

        <section className="panel ov-card">
          <div className="panel-header">
            <div className="ov-card-head">
              <span className="ov-card-icon">
                <IconMail size={16} />
              </span>
              <div>
                <h2 className="panel-title">{vi ? 'Địa chỉ email' : 'Email address'}</h2>
                <p className="panel-subtitle">
                  {vi
                    ? 'Dùng để đăng nhập và nhận thông báo bảo mật quan trọng.'
                    : 'Used for signing in and critical security notifications.'}
                </p>
              </div>
            </div>
            {emailVerified ? (
              <span className="badge badge--success">
                <IconCheck size={12} />
                <span>{vi ? 'Đã xác minh' : 'Verified'}</span>
              </span>
            ) : (
              <span className="badge badge--warning">{vi ? 'Chưa xác minh' : 'Not verified'}</span>
            )}
          </div>

          <div className="panel-body ov-card-body">
            {emailMessage && <Alert tone="success" message={emailMessage} />}
            {emailError && (
              <Alert tone="danger" message={emailError.message} requestId={emailError.requestId} />
            )}

            <form className="ov-form" onSubmit={handleRequestEmailChange}>
              <div className="form-stack">
                <div className="field">
                  <label className="label" htmlFor="current-email">
                    {vi ? 'Email hiện tại' : 'Current email'}
                  </label>
                  <div className="field-box field-box--locked">
                    <span className="field-box-icon">
                      <IconMailCheck size={15} />
                    </span>
                    <input
                      id="current-email"
                      className="field-box-input mono"
                      type="email"
                      value={session?.user.email ?? ''}
                      disabled
                    />
                    <span className="field-box-pill">
                      <IconLock size={11} />
                      <span>{vi ? 'Chính' : 'Primary'}</span>
                    </span>
                  </div>
                </div>

                <div className="field">
                  <label className="label" htmlFor="new-email">
                    {vi ? 'Đổi sang email mới' : 'Change email address'}
                  </label>
                  <div className="field-box">
                    <span className="field-box-icon">
                      <IconMail size={15} />
                    </span>
                    <input
                      id="new-email"
                      className="field-box-input"
                      type="email"
                      placeholder="email-moi@congty.vn"
                      value={nextEmail}
                      disabled={emailFlight.pending}
                      required
                      onChange={(event) => setNextEmail(event.target.value)}
                    />
                    {nextEmail.length > 0 && !emailFlight.pending && (
                      <button
                        type="button"
                        className="field-box-clear"
                        aria-label={vi ? 'Xóa nhanh' : 'Clear'}
                        onClick={() => setNextEmail('')}
                      >
                        <IconX size={13} />
                      </button>
                    )}
                  </div>
                  <span className="hint">
                    {vi
                      ? 'Liên kết xác nhận sẽ gửi tới email mới và thông báo cho địa chỉ hiện tại.'
                      : "We'll send a verification link to your new email and notify your current address."}
                  </span>
                </div>
              </div>

              <div className="ov-card-foot">
                <span className="hint">
                  {vi ? 'Yêu cầu xác nhận kép qua hộp thư' : 'Requires email confirmation'}
                </span>
                <button
                  type="submit"
                  className="btn btn--secondary btn--sm"
                  disabled={emailFlight.pending || nextEmail.trim().length === 0}
                >
                  <IconSend size={13} />
                  <span>
                    {emailFlight.pending
                      ? vi
                        ? 'Đang gửi...'
                        : 'Sending...'
                      : vi
                        ? 'Gửi liên kết xác nhận'
                        : 'Send confirmation link'}
                  </span>
                </button>
              </div>
            </form>
          </div>
        </section>
      </div>

      {/* Connected Applications Showcase Panel */}
      <section className="panel ov-card ov-card--full">
        <div className="panel-header">
          <div className="ov-card-head">
            <span className="ov-card-icon">
              <IconLayers size={16} />
            </span>
            <div>
              <h2 className="panel-title">
                {vi ? 'Ứng dụng đang kết nối' : 'Connected applications'}
              </h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Các ứng dụng hiện có quyền truy cập vào tài khoản KWork của bạn.'
                  : 'Applications that currently have active sign-in access to your KWork Account.'}
              </p>
            </div>
          </div>

          <div className="btn-group">
            {!appsLoading && (
              <span className="badge">
                {vi ? `${apps.length} ứng dụng` : `${apps.length} connected`}
              </span>
            )}
            <Link className="btn btn--secondary btn--sm ov-btn-glide" to={ROUTES.accountApplications}>
              <span>{vi ? 'Quản lý ứng dụng' : 'Manage apps'}</span>
              <IconArrowRight size={13} />
            </Link>
          </div>
        </div>

        {appsError && (
          <div className="panel-body">
            <Alert tone="danger" message={appsError.message} requestId={appsError.requestId} />
          </div>
        )}

        {appsLoading ? (
          <div className="loading-screen">
            {vi ? 'Đang kiểm tra các ứng dụng đã kết nối...' : 'Loading connected applications...'}
          </div>
        ) : apps.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconLayers size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Chưa có ứng dụng nào được kết nối' : 'No connected applications yet'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Khi bạn đăng nhập vào ứng dụng bằng Tài khoản KWork hoặc tự đăng ký ứng dụng riêng, quyền truy cập sẽ hiển thị rõ tại đây.'
                : 'When you sign in to an application with your KWork Account or register your own OIDC app, active access grants will appear here.'}
            </p>
            <Link className="btn btn--primary btn--sm ov-btn-glide" to={ROUTES.accountApplications}>
              <span>{vi ? 'Mở Ứng dụng của tôi' : 'Open My applications'}</span>
              <IconArrowRight size={14} />
            </Link>
          </div>
        ) : (
          <ul className="panel-list">
            {apps.map((app) => (
              <li key={app.clientId} className="ov-app-row">
                <div className="ov-app-left">
                  <span className="ov-app-badge" aria-hidden="true">
                    {formatInitials(app.name, app.clientId)}
                  </span>
                  <div>
                    <div className="row-title">{app.name}</div>
                    <div className="row-meta mono">{app.clientId}</div>
                  </div>
                </div>
                <span className="badge badge--success">
                  <IconCheck size={12} />
                  <span>{vi ? 'Đang kết nối' : 'Active'}</span>
                </span>
              </li>
            ))}
          </ul>
        )}

        {appsCursor && (
          <div className="panel-footer">
            <span className="hint">
              {vi ? 'Vẫn còn ứng dụng khác' : 'More connected applications available'}
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={appsFlight.pending}
              onClick={() => void appsFlight.run(() => loadApplications(appsCursor, true))}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>
    </>
  )
}
