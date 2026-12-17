import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { ROUTES } from '@/app/routes.ts'
import {
  errorSummary,
  isApiError,
  isExpiredActionError,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { navigateGoogleAuthorization } from '@/platform/security/safe-navigation.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { createPasskeyCredential, isWebAuthnSupported } from '@/platform/security/webauthn.ts'
import { getAuthMethods, portalSignInUrl } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconArrowRight,
  IconCheck,
  IconClock,
  IconCopy,
  IconFingerprint,
  IconGlobe,
  IconKeyRound,
  IconLaptop,
  IconLink,
  IconLock,
  IconPlus,
  IconRefreshCw,
  IconShieldCheck,
  IconSmartphone,
  IconTrash,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { OtpInput } from '@/shared/ui/OtpInput.tsx'
import { PasswordInput } from '@/shared/ui/PasswordInput.tsx'
import { QrCodeSvg } from '@/shared/ui/QrCodeSvg.tsx'
import { RecoveryCodesView } from '@/shared/ui/RecoveryCodesView.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatDateTime } from '@/shared/utils/format.ts'
import {
  isValidOtp,
  validateDisplayName,
  validateNewPassword,
} from '@/shared/utils/validation.ts'
import {
  changePassword,
  confirmPortalTotpEnroll,
  confirmWebAuthnRegistration,
  getLinkedIdentities,
  getMfaStatus,
  regenerateRecoveryCodes,
  removePortalTotp,
  removeSecurityKey,
  requestWebAuthnRegistrationOptions,
  startGoogleLink,
  startPortalTotpEnroll,
  unlinkGoogle,
  type LinkedIdentities,
  type MfaFactorsStatus,
  type TotpEnrollment,
} from '../api/account.api.ts'

function evaluatePasswordStrength(password: string, confirm: string) {
  const length = [...password].length
  const meetsMin = length >= 15
  const hasMix = /[a-z]/.test(password) && (/[A-Z]/.test(password) || /\d/.test(password) || /[^A-Za-z0-9]/.test(password))
  const matches = password.length > 0 && password === confirm

  let score = 0
  if (length >= 8) score += 1
  if (meetsMin) score += 1
  if (hasMix && length >= 15) score += 1
  if (length >= 20 || (meetsMin && /[A-Z]/.test(password) && /\d/.test(password) && /[^A-Za-z0-9]/.test(password))) {
    score += 1
  }

  return { length, meetsMin, hasMix, matches, score }
}

export function AccountSecurityPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, clear } = useSession()
  const flight = useSingleFlight()

  const [mfa, setMfa] = useState<MfaFactorsStatus | null>(null)
  const [identities, setIdentities] = useState<LinkedIdentities | null>(null)
  const [googleEnabled, setGoogleEnabled] = useState(true)
  const [loading, setLoading] = useState(true)
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [signInAgainNotice, setSignInAgainNotice] = useState<string | null>(null)

  // Password form state (kept in local memory only and cleared on unmount)
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')

  // TOTP enrollment modal state
  const [totpEnroll, setTotpEnroll] = useState<TotpEnrollment | null>(null)
  const [totpCode, setTotpCode] = useState('')
  const [totpModalError, setTotpModalError] = useState<{
    message: string
    requestId?: string
  } | null>(null)
  const [copiedSecret, setCopiedSecret] = useState(false)

  // Recovery codes modal state
  const [freshCodes, setFreshCodes] = useState<{
    codes: string[]
    signInRequired: boolean
  } | null>(null)

  // WebAuthn registration modal state
  const [addKeyOpen, setAddKeyOpen] = useState(false)
  const [keyName, setKeyName] = useState('')
  const [keyModalError, setKeyModalError] = useState<string | null>(null)

  // Confirm destructive action modal
  const [confirmRemove, setConfirmRemove] = useState<
    { kind: 'totp' } | { kind: 'key'; id: string; name: string } | { kind: 'google' } | null
  >(null)

  useEffect(() => {
    return () => {
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setTotpCode('')
      setTotpEnroll(null)
      setFreshCodes(null)
    }
  }, [])

  const loadData = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true)
      try {
        const [mfaRes, idRes, methodsRes] = await Promise.all([
          getMfaStatus(signal),
          getLinkedIdentities(signal),
          getAuthMethods(signal).catch(() => null),
        ])
        setMfa(mfaRes)
        setIdentities(idRes)
        if (methodsRes) setGoogleEnabled(methodsRes.google)
      } catch (err) {
        if (!signal?.aborted) {
          const info = errorSummary(err, locale)
          setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
        }
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [locale],
  )

  useEffect(() => {
    const params = new URLSearchParams(window.location.search)
    if (params.get('google') === 'linked') {
      setBanner({
        tone: 'success',
        message: vi
          ? 'Tài khoản Google của bạn đã được liên kết.'
          : 'Your Google account is now connected.',
      })
      params.delete('google')
      const cleaned = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
      window.history.replaceState(null, '', cleaned)
    }
    const controller = new AbortController()
    void loadData(controller.signal)
    return () => controller.abort()
  }, [loadData, vi])

  const handleActionError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    if (err instanceof Error && !isApiError(err)) {
      setBanner({ tone: 'danger', message: err.message })
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handlePasswordChange = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBanner(null)
    setStepUpState(null)
    const validation = validateNewPassword(newPassword, confirmPassword, locale)
    if (validation) {
      setBanner({ tone: 'danger', message: validation })
      return
    }
    const cur = currentPassword
    const next = newPassword
    setCurrentPassword('')
    setNewPassword('')
    setConfirmPassword('')
    await flight.run(async () => {
      try {
        await changePassword(cur, next)
        setSignInAgainNotice(
          vi
            ? 'Mật khẩu của bạn đã được cập nhật và các phiên đăng nhập trước đã được đóng. Hãy đăng nhập lại để tiếp tục.'
            : 'Your password was updated and previous sessions were signed out. Sign in again to continue.',
        )
      } catch (err) {
        handleActionError(err)
      }
    })
  }

  const handleBeginTotp = async () => {
    setBanner(null)
    setStepUpState(null)
    setTotpModalError(null)
    await flight.run(async () => {
      try {
        const payload = await startPortalTotpEnroll()
        setTotpEnroll(payload)
        setTotpCode('')
      } catch (err) {
        handleActionError(err)
      }
    })
  }

  const handleConfirmTotp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!totpEnroll || !isValidOtp(totpCode)) return
    setTotpModalError(null)
    const code = totpCode
    setTotpCode('')
    await flight.run(async () => {
      try {
        const result = await confirmPortalTotpEnroll(totpEnroll.factorId, code)
        setTotpEnroll(null)
        setFreshCodes({ codes: result.recoveryCodes, signInRequired: true })
      } catch (err) {
        // Keep the QR modal open for wrong-code typos; close on step-up or expired enrollment.
        if (isStepUpError(err) || isExpiredActionError(err)) {
          setTotpEnroll(null)
          handleActionError(err)
        } else {
          setTotpModalError(errorSummary(err, locale))
        }
      }
    })
  }

  const handleAddSecurityKey = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setKeyModalError(null)
    const validation = validateDisplayName(keyName, locale)
    if (validation) {
      setKeyModalError(validation)
      return
    }
    const trimmed = keyName.trim()
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const { challengeToken, options } = await requestWebAuthnRegistrationOptions()
        const response = await createPasskeyCredential(options, locale)
        await confirmWebAuthnRegistration(challengeToken, trimmed, response)
        setAddKeyOpen(false)
        setKeyName('')
        setSignInAgainNotice(
          vi
            ? 'Khóa bảo mật đã được thêm và các phiên đăng nhập trước đã được đóng. Hãy đăng nhập lại để tiếp tục.'
            : 'Your security key was added and previous sessions were signed out. Sign in again to continue.',
        )
      } catch (err) {
        setAddKeyOpen(false)
        handleActionError(err)
      }
    })
  }

  const handleRegenerateCodes = async () => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const { recoveryCodes } = await regenerateRecoveryCodes()
        setFreshCodes({ codes: recoveryCodes, signInRequired: false })
        await loadData()
      } catch (err) {
        handleActionError(err)
      }
    })
  }

  const handleConnectGoogle = async () => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const { redirectTo } = await startGoogleLink()
        if (!navigateGoogleAuthorization(redirectTo)) {
          setBanner({
            tone: 'danger',
            message: vi
              ? 'Không thể bắt đầu liên kết tài khoản Google lúc này.'
              : 'Could not start Google account linking.',
          })
        }
      } catch (err) {
        handleActionError(err)
      }
    })
  }

  const handleConfirmedRemoval = async () => {
    if (!confirmRemove) return
    const target = confirmRemove
    setConfirmRemove(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        if (target.kind === 'totp') {
          await removePortalTotp()
        } else if (target.kind === 'key') {
          await removeSecurityKey(target.id)
        } else {
          await unlinkGoogle()
        }
        setSignInAgainNotice(
          vi
            ? 'Phương thức đăng nhập của bạn đã được cập nhật và các phiên cũ đã đóng. Hãy đăng nhập lại để tiếp tục.'
            : 'Your sign-in methods were updated and previous sessions were signed out. Sign in again to continue.',
        )
      } catch (err) {
        handleActionError(err)
      }
    })
  }

  const pwStrength = useMemo(
    () => evaluatePasswordStrength(newPassword, confirmPassword),
    [newPassword, confirmPassword],
  )

  const postureScore = useMemo(() => {
    let score = 0
    if (identities?.hasPassword || identities?.google.linked) score += 1
    if (mfa?.totp) score += 1
    if ((mfa?.securityKeys.length ?? 0) > 0) score += 1
    if ((mfa?.remainingRecoveryCodes ?? 0) > 0) score += 1
    return score
  }, [identities, mfa])

  const postureLabel = useMemo(() => {
    if (postureScore >= 4) return vi ? 'Rất vững chắc' : 'Maximum protection'
    if (postureScore === 3) return vi ? 'Tốt' : 'Strong protection'
    if (postureScore === 2) return vi ? 'Khá an toàn' : 'Standard+'
    return vi ? 'Cơ bản' : 'Basic'
  }, [postureScore, vi])

  const strengthLabel = useMemo(() => {
    if (!newPassword) return vi ? 'Chưa nhập' : 'Empty'
    if (pwStrength.score >= 4) return vi ? 'Rất mạnh' : 'Very strong'
    if (pwStrength.score === 3) return vi ? 'Mạnh' : 'Strong'
    if (pwStrength.score === 2) return vi ? 'Đạt chuẩn' : 'Meets policy'
    return vi ? 'Còn ngắn' : 'Too short'
  }, [newPassword, pwStrength.score, vi])

  if (signInAgainNotice) {
    return (
      <div className="panel ov-card ov-card--full">
        <div className="ov-empty">
          <span className="ov-empty-emblem" aria-hidden="true">
            <IconShieldCheck size={24} />
          </span>
          <h1 className="ov-empty-title">
            {vi ? 'Đã cập nhật cài đặt bảo mật' : 'Security settings updated'}
          </h1>
          <p className="ov-empty-desc">{signInAgainNotice}</p>
          <a
            className="btn btn--primary btn--sm ov-btn-glide"
            href={portalSignInUrl('security', false)}
            onClick={() => clear()}
          >
            <span>{t('signInAgain')}</span>
            <IconArrowRight size={14} />
          </a>
        </div>
      </div>
    )
  }

  const hasMfaSession = Boolean(session?.assurance.amr.includes('mfa'))
  const hasAny2fa = Boolean(mfa && (mfa.totp || mfa.securityKeys.length > 0))
  const passkeysSupported = isWebAuthnSupported()

  return (
    <>
      {/* Sculpted Monochrome Security Posture Hero */}
      <section className="ov-hero" aria-label={vi ? 'Trung tâm bảo mật' : 'Security center'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconShieldCheck size={25} />
            </span>
            {hasMfaSession && <span className="ov-hero-presence" aria-hidden="true" />}
          </div>

          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Trung tâm bảo mật tài khoản' : 'Account security center'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Mật khẩu & xác thực hai lớp' : 'Password & authentication'}
            </h1>
            <div className="ov-hero-meta">
              <span className={hasMfaSession ? 'badge badge--success' : 'badge'}>
                <IconShieldCheck size={12} />
                <span>
                  {hasMfaSession
                    ? vi
                      ? 'Phiên đã xác thực 2 lớp'
                      : '2FA verified session'
                    : vi
                      ? 'Phiên tiêu chuẩn'
                      : 'Standard sign-in'}
                </span>
              </span>
              {session && (
                <span className="ov-meta-pill">
                  <IconClock size={12} />
                  <span>
                    {vi
                      ? `Hiệu lực đến ${formatDateTime(session.expiresAt, locale)}`
                      : `Valid until ${formatDateTime(session.expiresAt, locale)}`}
                  </span>
                </span>
              )}
              {!loading && (
                <span className="ov-meta-pill">
                  <span className="sec-score-bar" aria-hidden="true">
                    {[1, 2, 3, 4].map((step) => (
                      <span
                        key={step}
                        className={
                          postureScore >= step
                            ? 'sec-score-seg sec-score-seg--on'
                            : 'sec-score-seg'
                        }
                      />
                    ))}
                  </span>
                  <span>
                    {postureLabel} ({postureScore}/4)
                  </span>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <Link className="btn btn--secondary btn--sm" to={ROUTES.accountSessions}>
            <IconLaptop size={14} />
            <span>{vi ? 'Thiết bị đăng nhập' : 'Active devices'}</span>
          </Link>
          <a className="btn btn--primary btn--sm" href={portalSignInUrl('security', true)}>
            <IconRefreshCw size={14} />
            <span>{vi ? 'Xác minh lại danh tính' : 'Re-verify identity'}</span>
          </a>
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="security" requirePassword={stepUpState.requirePassword} />
      )}
      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {/* 4 Live Monochrome Security Summary Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Tổng quan phương thức bảo mật' : 'Security methods summary'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconSmartphone size={17} />
            </span>
            <span className={mfa?.totp ? 'badge badge--success' : 'badge'}>
              {loading ? '—' : mfa?.totp ? (vi ? 'Đã bật' : 'Active') : vi ? 'Chưa bật' : 'Off'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Ứng dụng xác thực' : 'Authenticator app'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {loading ? '—' : mfa?.totp ? (vi ? 'Mã 6 chữ số' : '6-digit TOTP') : vi ? 'Chưa thiết lập' : 'Not set up'}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {mfa?.totp
                ? formatDateTime(mfa.totp.createdAt, locale)
                : vi
                  ? '1Password, Google Auth, Authy'
                  : '1Password, Google Auth, Authy'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconFingerprint size={17} />
            </span>
            <span className="badge mono">{loading ? '—' : `${mfa?.securityKeys.length ?? 0}/10`}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Passkey & khóa bảo mật' : 'Passkeys & keys'}</span>
            <span className="ov-kpi-value">
              {loading ? '—' : mfa?.securityKeys.length ?? 0}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {passkeysSupported
                ? vi
                  ? 'Hỗ trợ Touch ID, Face ID, USB'
                  : 'Touch ID, Face ID & hardware keys'
                : vi
                  ? 'Trình duyệt không hỗ trợ WebAuthn'
                  : 'WebAuthn unavailable here'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconKeyRound size={17} />
            </span>
            <span
              className={
                !loading && (mfa?.remainingRecoveryCodes ?? 0) <= 3
                  ? 'badge badge--warning'
                  : 'badge'
              }
            >
              {loading ? '—' : vi ? 'Dùng 1 lần' : 'One-time'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Mã dự phòng còn lại' : 'Recovery codes left'}</span>
            <span className="ov-kpi-value">
              {loading ? '—' : mfa?.remainingRecoveryCodes ?? 0}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi ? 'Phòng khi mất hoặc đổi điện thoại' : 'Backup if you lose your phone'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconGlobe size={17} />
            </span>
            <span className={identities?.google.linked ? 'badge badge--success' : 'badge'}>
              {loading
                ? '—'
                : identities?.google.linked
                  ? vi
                    ? 'Đã liên kết'
                    : 'Connected'
                  : vi
                    ? 'Chưa liên kết'
                    : 'Not linked'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đăng nhập nhanh' : 'Linked provider'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">Google</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {identities?.google.linked
                ? formatDateTime(identities.google.linkedAt, locale)
                : googleEnabled
                  ? vi
                    ? 'Sẵn sàng liên kết một chạm'
                    : 'Available to connect'
                  : vi
                    ? 'Tổ chức chưa bật Google'
                    : 'Disabled by organization'}
            </span>
          </div>
        </article>
      </section>

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải cài đặt bảo mật...' : 'Loading security settings...'}
          </div>
        </div>
      ) : (
        <>
          {/* 2-Column Interactive Security Grid */}
          <div className="db-grid-2">
            {/* Left: Password & Live Strength Checklist */}
            <section className="panel ov-card">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconLock size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">{vi ? 'Mật khẩu đăng nhập' : 'Password'}</h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Đổi mật khẩu sẽ đóng phiên các thiết bị khác đang mở tài khoản.'
                        : 'Changing your password signs out your other active devices.'}
                    </p>
                  </div>
                </div>
                <span className={identities?.hasPassword ? 'badge badge--success' : 'badge'}>
                  {identities?.hasPassword
                    ? vi
                      ? 'Đã thiết lập'
                      : 'Active'
                    : vi
                      ? 'Chưa có'
                      : 'None'}
                </span>
              </div>

              <div className="panel-body ov-card-body">
                {identities && !identities.hasPassword ? (
                  <div className="ov-empty">
                    <span className="ov-empty-emblem" aria-hidden="true">
                      <IconLock size={22} />
                    </span>
                    <h3 className="ov-empty-title">
                      {vi ? 'Bạn đang đăng nhập qua Google' : 'Signing in with Google'}
                    </h3>
                    <p className="ov-empty-desc">
                      {vi
                        ? 'Tài khoản của bạn hiện chưa có mật khẩu riêng. Bạn có thể tạo mật khẩu cục bộ qua liên kết đặt lại mật khẩu.'
                        : 'Your account does not have a local password yet. Create one securely through password reset.'}
                    </p>
                    <Link className="btn btn--primary btn--sm ov-btn-glide" to={ROUTES.forgotPassword}>
                      <span>{vi ? 'Tạo mật khẩu riêng' : 'Set up a password'}</span>
                      <IconArrowRight size={14} />
                    </Link>
                  </div>
                ) : (
                  <form className="ov-form" onSubmit={handlePasswordChange}>
                    <div className="form-stack">
                      <div className="field">
                        <label className="label" htmlFor="sec-cur-pw">
                          {vi ? 'Mật khẩu hiện tại' : 'Current password'}
                        </label>
                        <PasswordInput
                          id="sec-cur-pw"
                          autoComplete="current-password"
                          placeholder={vi ? 'Nhập mật khẩu hiện tại...' : 'Enter current password...'}
                          value={currentPassword}
                          disabled={flight.pending}
                          required
                          onChange={(event) => setCurrentPassword(event.target.value)}
                        />
                      </div>

                      <div className="field">
                        <div className="field-row">
                          <label className="label" htmlFor="sec-new-pw">
                            {vi ? 'Mật khẩu mới' : 'New password'}
                          </label>
                          <span className="field-counter">{pwStrength.length}/128</span>
                        </div>
                        <PasswordInput
                          id="sec-new-pw"
                          autoComplete="new-password"
                          placeholder={vi ? 'Tối thiểu 15 ký tự dễ nhớ...' : 'At least 15 memorable characters...'}
                          minLength={15}
                          maxLength={128}
                          value={newPassword}
                          disabled={flight.pending}
                          required
                          onChange={(event) => setNewPassword(event.target.value)}
                        />
                      </div>

                      <div className="field">
                        <label className="label" htmlFor="sec-confirm-pw">
                          {vi ? 'Nhập lại mật khẩu mới' : 'Confirm new password'}
                        </label>
                        <PasswordInput
                          id="sec-confirm-pw"
                          autoComplete="new-password"
                          placeholder={vi ? 'Nhập lại chính xác mật khẩu mới...' : 'Re-enter your new password...'}
                          minLength={15}
                          maxLength={128}
                          value={confirmPassword}
                          disabled={flight.pending}
                          required
                          onChange={(event) => setConfirmPassword(event.target.value)}
                        />
                      </div>

                      {/* Real-Time Monochrome Strength Meter & Hygiene Checklist */}
                      <div className="sec-strength-box">
                        <div className="sec-strength-head">
                          <span className="hint">{vi ? 'Độ mạnh mật khẩu' : 'Password strength'}</span>
                          <span className="sec-strength-label">{strengthLabel}</span>
                        </div>
                        <div className="sec-strength-meter" aria-hidden="true">
                          {[1, 2, 3, 4].map((step) => (
                            <span
                              key={step}
                              className={
                                pwStrength.score >= step
                                  ? 'sec-strength-seg sec-strength-seg--active'
                                  : 'sec-strength-seg'
                              }
                            />
                          ))}
                        </div>
                        <ul className="sec-checklist">
                          <li
                            className={
                              pwStrength.meetsMin
                                ? 'sec-check-item sec-check-item--pass'
                                : 'sec-check-item'
                            }
                          >
                            <span className="sec-check-dot" aria-hidden="true">
                              <IconCheck size={10} />
                            </span>
                            <span>
                              {vi
                                ? `Tối thiểu 15 ký tự (${Math.min(pwStrength.length, 15)}/15)`
                                : `At least 15 characters (${Math.min(pwStrength.length, 15)}/15)`}
                            </span>
                          </li>
                          <li
                            className={
                              pwStrength.hasMix
                                ? 'sec-check-item sec-check-item--pass'
                                : 'sec-check-item'
                            }
                          >
                            <span className="sec-check-dot" aria-hidden="true">
                              <IconCheck size={10} />
                            </span>
                            <span>
                              {vi
                                ? 'Kết hợp nhiều loại ký tự (hoa, thường, số hoặc ký hiệu)'
                                : 'Mix of letters, numbers, or symbols'}
                            </span>
                          </li>
                          <li
                            className={
                              pwStrength.matches
                                ? 'sec-check-item sec-check-item--pass'
                                : 'sec-check-item'
                            }
                          >
                            <span className="sec-check-dot" aria-hidden="true">
                              <IconCheck size={10} />
                            </span>
                            <span>
                              {vi ? 'Khớp với ô xác nhận mật khẩu' : 'Matches confirmation field'}
                            </span>
                          </li>
                        </ul>
                      </div>
                    </div>

                    <div className="ov-card-foot">
                      <span className="hint">
                        {vi ? 'Yêu cầu đăng nhập lại sau khi đổi' : 'Signs out other devices on save'}
                      </span>
                      <button
                        type="submit"
                        className="btn btn--primary btn--sm"
                        disabled={
                          flight.pending ||
                          !currentPassword ||
                          !pwStrength.meetsMin ||
                          !pwStrength.matches
                        }
                      >
                        <IconCheck size={14} />
                        <span>
                          {flight.pending
                            ? vi
                              ? 'Đang cập nhật...'
                              : 'Updating...'
                            : vi
                              ? 'Đổi mật khẩu'
                              : 'Update password'}
                        </span>
                      </button>
                    </div>
                  </form>
                )}
              </div>
            </section>

            {/* Right: Two-Factor Authentication, Passkeys & Recovery Codes */}
            <section className="panel ov-card">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconShieldCheck size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Xác thực hai lớp (2FA)' : 'Two-factor authentication'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Bảo vệ tài khoản bằng ứng dụng tạo mã, Passkey và mã dự phòng.'
                        : 'Protect sign-in with an authenticator app, passkeys, and backup codes.'}
                    </p>
                  </div>
                </div>
                {hasAny2fa ? (
                  <span className="badge badge--success">
                    <IconCheck size={11} />
                    <span>{vi ? 'Đang bật' : 'Enabled'}</span>
                  </span>
                ) : (
                  <span className="badge">{vi ? 'Chưa bật' : 'Not set up'}</span>
                )}
              </div>

              <div className="panel-list">
                {/* 1. Authenticator App */}
                <div className="sec-factor-row">
                  <div className="sec-factor-left">
                    <span className="sec-factor-icon">
                      <IconSmartphone size={17} />
                    </span>
                    <div>
                      <div className="row-title">
                        <span>{vi ? 'Ứng dụng xác thực' : 'Authenticator app'}</span>
                        {mfa?.totp ? (
                          <span className="badge badge--success">
                            {vi ? 'Đã cài đặt' : 'Configured'}
                          </span>
                        ) : (
                          <span className="badge">{vi ? 'Chưa cài đặt' : 'Not set up'}</span>
                        )}
                      </div>
                      <div className="row-meta">
                        {mfa?.totp
                          ? vi
                            ? `Thêm lúc ${formatDateTime(mfa.totp.createdAt, locale)} · Mã 6 chữ số`
                            : `Added ${formatDateTime(mfa.totp.createdAt, locale)} · 6-digit codes`
                          : vi
                            ? 'Dùng 1Password, Google Authenticator hoặc Authy.'
                            : 'Use 1Password, Google Authenticator, or Authy.'}
                      </div>
                    </div>
                  </div>
                  <div className="btn-group">
                    <button
                      type="button"
                      className={mfa?.totp ? 'btn btn--secondary btn--sm' : 'btn btn--primary btn--sm'}
                      disabled={flight.pending}
                      onClick={() => void handleBeginTotp()}
                    >
                      <IconRefreshCw size={13} />
                      <span>{mfa?.totp ? (vi ? 'Đổi ứng dụng' : 'Replace') : vi ? 'Thiết lập' : 'Set up'}</span>
                    </button>
                    {mfa?.totp && (
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        disabled={flight.pending}
                        onClick={() => setConfirmRemove({ kind: 'totp' })}
                      >
                        <IconTrash size={13} />
                        <span>{vi ? 'Gỡ bỏ' : 'Remove'}</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* 2. Passkeys & Security Keys Header */}
                <div className="sec-factor-row">
                  <div className="sec-factor-left">
                    <span className="sec-factor-icon">
                      <IconFingerprint size={17} />
                    </span>
                    <div>
                      <div className="row-title">
                        <span>{vi ? 'Passkey & khóa bảo mật' : 'Passkeys & security keys'}</span>
                        <span className="badge mono">
                          {mfa?.securityKeys.length ?? 0} / 10
                        </span>
                      </div>
                      <div className="row-meta">
                        {vi
                          ? 'Dùng Touch ID, Face ID hoặc khóa phần cứng USB làm bước xác nhận thứ hai.'
                          : 'Use Touch ID, Face ID, or hardware USB keys as your second verification step.'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={
                      flight.pending ||
                      !passkeysSupported ||
                      (mfa?.securityKeys.length ?? 0) >= 10
                    }
                    onClick={() => {
                      setKeyModalError(null)
                      setKeyName('')
                      setAddKeyOpen(true)
                    }}
                  >
                    <IconPlus size={14} />
                    <span>{vi ? 'Thêm khóa' : 'Add key'}</span>
                  </button>
                </div>

                {/* Registered Security Keys Sub-list */}
                <ul className="sec-key-list" aria-label={vi ? 'Danh sách khóa bảo mật' : 'Registered security keys'}>
                  {mfa && mfa.securityKeys.length > 0 ? (
                    mfa.securityKeys.map((key) => (
                      <li key={key._id} className="sec-key-card">
                        <div className="sec-factor-left">
                          <span className="ov-card-icon">
                            <IconFingerprint size={15} />
                          </span>
                          <div>
                            <div className="row-title">
                              <span>{key.name}</span>
                              <span className="badge">
                                {key.backedUp
                                  ? vi
                                    ? 'Đồng bộ'
                                    : 'Synced'
                                  : vi
                                    ? 'Thiết bị này'
                                    : 'Device-bound'}
                              </span>
                            </div>
                            <div className="row-meta">
                              {vi ? 'Thêm ' : 'Added '}
                              {formatDateTime(key.createdAt, locale)}
                              {key.lastUsedAt
                                ? vi
                                  ? ` · Dùng gần nhất ${formatDateTime(key.lastUsedAt, locale)}`
                                  : ` · Last used ${formatDateTime(key.lastUsedAt, locale)}`
                                : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          className="btn btn--danger btn--sm"
                          disabled={flight.pending}
                          onClick={() =>
                            setConfirmRemove({ kind: 'key', id: key._id, name: key.name })
                          }
                        >
                          <IconTrash size={13} />
                          <span>{vi ? 'Gỡ' : 'Remove'}</span>
                        </button>
                      </li>
                    ))
                  ) : (
                    <li className="sec-key-empty">
                      {vi
                        ? 'Chưa có khóa bảo mật nào. Thêm Touch ID, Face ID hoặc YubiKey để xác thực chỉ với một chạm.'
                        : 'No passkeys registered yet. Add Touch ID, Face ID, or a hardware key for one-tap verification.'}
                    </li>
                  )}
                </ul>

                {/* 3. Recovery Codes */}
                <div className="sec-factor-row">
                  <div className="sec-factor-left">
                    <span className="sec-factor-icon">
                      <IconKeyRound size={17} />
                    </span>
                    <div>
                      <div className="row-title">
                        <span>{vi ? 'Mã dự phòng khôi phục' : 'Recovery codes'}</span>
                        <span
                          className={
                            (mfa?.remainingRecoveryCodes ?? 0) <= 3
                              ? 'badge badge--warning'
                              : 'badge'
                          }
                        >
                          {vi
                            ? `Còn ${mfa?.remainingRecoveryCodes ?? 0} mã`
                            : `${mfa?.remainingRecoveryCodes ?? 0} remaining`}
                        </span>
                      </div>
                      <div className="row-meta">
                        {vi
                          ? 'Mỗi mã chỉ dùng một lần khi bạn không mang theo điện thoại hoặc khóa bảo mật.'
                          : 'Single-use backup codes in case you lose access to your authenticator device.'}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    disabled={flight.pending}
                    onClick={() => void handleRegenerateCodes()}
                  >
                    <IconRefreshCw size={13} />
                    <span>{vi ? 'Tạo bộ mã mới' : 'Generate new codes'}</span>
                  </button>
                </div>
              </div>
            </section>
          </div>

          {/* Connected Accounts Showcase Panel */}
          <section className="panel ov-card ov-card--full">
            <div className="panel-header">
              <div className="ov-card-head">
                <span className="ov-card-icon">
                  <IconLink size={16} />
                </span>
                <div>
                  <h2 className="panel-title">
                    {vi ? 'Tài khoản liên kết ngoài' : 'Connected accounts'}
                  </h2>
                  <p className="panel-subtitle">
                    {vi
                      ? 'Liên kết Google để đăng nhập một chạm. Xác thực hai lớp (2FA) vẫn luôn được áp dụng đầy đủ.'
                      : 'Connect Google for faster sign-in. Two-factor authentication always remains enforced.'}
                  </p>
                </div>
              </div>
            </div>

            <div className="sec-factor-row">
              <div className="sec-factor-left">
                <span className="sec-provider-mark" aria-hidden="true">
                  G
                </span>
                <div>
                  <div className="row-title">
                    <span>Google</span>
                    {identities?.google.linked ? (
                      <span className="badge badge--success">
                        <IconCheck size={11} />
                        <span>{vi ? 'Đã liên kết' : 'Connected'}</span>
                      </span>
                    ) : (
                      <span className="badge">{vi ? 'Chưa liên kết' : 'Not connected'}</span>
                    )}
                  </div>
                  <div className="row-meta">
                    {identities?.google.linked
                      ? vi
                        ? `Liên kết lúc ${formatDateTime(identities.google.linkedAt, locale)}${!identities.hasPassword ? ' · Hãy tạo mật khẩu riêng trước khi ngắt liên kết.' : ''}`
                        : `Connected ${formatDateTime(identities.google.linkedAt, locale)}${!identities.hasPassword ? ' · Set a local password before disconnecting.' : ''}`
                      : googleEnabled
                        ? vi
                          ? 'Liên kết tài khoản Google để đăng nhập nhanh hơn mà không cần gõ mật khẩu.'
                          : 'Link your Google account for faster sign-in without typing your password.'
                        : vi
                          ? 'Đăng nhập bằng Google hiện chưa được bật bởi quản trị viên tổ chức.'
                          : 'Google sign-in is currently disabled by your organization.'}
                  </div>
                </div>
              </div>

              {identities?.google.linked ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending || !identities.hasPassword}
                  title={
                    !identities.hasPassword
                      ? vi
                        ? 'Hãy tạo mật khẩu riêng trước khi ngắt liên kết Google.'
                        : 'Set a local password before disconnecting Google.'
                      : undefined
                  }
                  onClick={() => setConfirmRemove({ kind: 'google' })}
                >
                  <IconX size={13} />
                  <span>{vi ? 'Ngắt liên kết' : 'Disconnect'}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={flight.pending || !googleEnabled}
                  onClick={() => void handleConnectGoogle()}
                >
                  <IconLink size={13} />
                  <span>{vi ? 'Liên kết Google' : 'Connect Google'}</span>
                </button>
              )}
            </div>
          </section>
        </>
      )}

      {/* TOTP Setup Modal */}
      <ModalDialog
        open={Boolean(totpEnroll)}
        title={
          mfa?.totp
            ? vi
              ? 'Đổi ứng dụng xác thực'
              : 'Replace authenticator app'
            : vi
              ? 'Cài ứng dụng xác thực'
              : 'Set up authenticator app'
        }
        onClose={() => {
          setTotpEnroll(null)
          setTotpCode('')
          setTotpModalError(null)
        }}
      >
        {totpEnroll && (
          <div>
            <div className="sec-modal-steps" aria-hidden="true">
              <span className="sec-step-chip">1. {vi ? 'Quét mã QR' : 'Scan QR'}</span>
              <span className="sec-step-chip">2. {vi ? 'Nhập mã 6 số' : 'Enter 6-digit code'}</span>
            </div>
            <p className="page-desc">
              {vi
                ? 'Quét mã QR bằng ứng dụng xác thực trên điện thoại, sau đó nhập mã 6 chữ số để hoàn tất.'
                : 'Scan this QR code with your authenticator app, then enter the 6-digit code to confirm.'}
            </p>
            {totpModalError && (
              <div className="mt-12">
                <Alert
                  tone="danger"
                  message={totpModalError.message}
                  requestId={totpModalError.requestId}
                />
              </div>
            )}
            <div className="qr-box mt-12">
              <QrCodeSvg value={totpEnroll.uri} />
              <details className="w-full">
                <summary className="hint summary-center">
                  {vi
                    ? 'Không quét được? Nhập khóa thiết lập thủ công'
                    : "Can't scan? Enter the setup key manually"}
                </summary>
                <div className="setup-key">
                  <span>{totpEnroll.secret}</span>
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(totpEnroll.secret)
                        setCopiedSecret(true)
                        window.setTimeout(() => setCopiedSecret(false), 2000)
                      } catch {
                        setCopiedSecret(false)
                      }
                    }}
                  >
                    {copiedSecret ? <IconCheck size={12} /> : <IconCopy size={12} />}
                    <span>{copiedSecret ? t('copied') : t('copy')}</span>
                  </button>
                </div>
              </details>
            </div>
            <form className="form-stack" onSubmit={handleConfirmTotp}>
              <div className="field">
                <label className="label" htmlFor="modal-totp-code">
                  {vi ? 'Mã 6 chữ số' : '6-digit code'}
                </label>
                <OtpInput
                  id="modal-totp-code"
                  value={totpCode}
                  onChange={setTotpCode}
                  disabled={flight.pending}
                  autoFocus
                />
              </div>
              <button
                type="submit"
                className="btn btn--primary btn--full"
                disabled={flight.pending || !isValidOtp(totpCode)}
              >
                <IconCheck size={14} />
                <span>
                  {flight.pending
                    ? vi
                      ? 'Đang xác nhận...'
                      : 'Confirming...'
                    : vi
                      ? 'Lưu ứng dụng xác thực'
                      : 'Save authenticator'}
                </span>
              </button>
            </form>
          </div>
        )}
      </ModalDialog>

      {/* Recovery Codes One-Time Display Modal */}
      <ModalDialog
        open={Boolean(freshCodes)}
        title={vi ? 'Lưu lại bộ mã dự phòng mới' : 'Save your new recovery codes'}
        hideCloseButton
        onClose={() => undefined}
      >
        {freshCodes && (
          <div>
            <p className="page-desc">
              {vi
                ? 'Bộ mã dự phòng cũ không còn hiệu lực. Hãy cất giữ các mã mới này ở nơi an toàn trước khi tiếp tục.'
                : 'Your previous recovery codes are no longer valid. Store these codes safely before continuing.'}
            </p>
            <div className="mt-16">
              <RecoveryCodesView
                codes={freshCodes.codes}
                continueLabel={
                  freshCodes.signInRequired
                    ? vi
                      ? 'Tiếp tục đăng nhập lại'
                      : 'Continue to sign in'
                    : vi
                      ? 'Hoàn tất'
                      : 'Done'
                }
                onContinue={() => {
                  const needsRelogin = freshCodes.signInRequired
                  setFreshCodes(null)
                  if (needsRelogin) {
                    clear()
                    window.location.assign(portalSignInUrl('security', false))
                  }
                }}
              />
            </div>
          </div>
        )}
      </ModalDialog>

      {/* Add Security Key Modal (Custom Monochrome Input) */}
      <ModalDialog
        open={addKeyOpen}
        title={vi ? 'Thêm Passkey / khóa bảo mật' : 'Add a passkey or security key'}
        onClose={() => {
          setAddKeyOpen(false)
          setKeyName('')
          setKeyModalError(null)
        }}
      >
        <form className="form-stack" onSubmit={handleAddSecurityKey}>
          {keyModalError && <Alert tone="danger" message={keyModalError} />}
          <div className="field">
            <div className="field-row">
              <label className="label" htmlFor="new-key-name">
                {vi ? 'Tên gợi nhớ cho khóa' : 'Key nickname'}
              </label>
              <span className="field-counter">{keyName.length}/100</span>
            </div>
            <div className="field-box">
              <span className="field-box-icon">
                <IconFingerprint size={15} />
              </span>
              <input
                id="new-key-name"
                className="field-box-input"
                type="text"
                maxLength={100}
                placeholder={vi ? 'VD: Touch ID MacBook hoặc YubiKey công ty' : 'e.g. MacBook Touch ID or Work YubiKey'}
                value={keyName}
                disabled={flight.pending}
                required
                autoFocus
                onChange={(event) => setKeyName(event.target.value)}
              />
              {keyName.length > 0 && !flight.pending && (
                <button
                  type="button"
                  className="field-box-clear"
                  aria-label={vi ? 'Xóa nhanh' : 'Clear'}
                  onClick={() => setKeyName('')}
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
            <span className="hint">
              {vi
                ? 'Đặt tên ngắn gọn để bạn dễ nhận biết thiết bị này khi quản lý sau này.'
                : 'Choose a name that helps you recognize this device later.'}
            </span>
          </div>
          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setAddKeyOpen(false)}
            >
              {t('cancel')}
            </button>
            <button
              type="submit"
              className="btn btn--primary btn--sm"
              disabled={flight.pending || !keyName.trim()}
            >
              <IconFingerprint size={14} />
              <span>
                {flight.pending
                  ? vi
                    ? 'Đang chờ xác nhận từ thiết bị...'
                    : 'Waiting for device...'
                  : vi
                    ? 'Tiếp tục với trình duyệt'
                    : 'Continue with browser'}
              </span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Confirm Removal Modal */}
      <ModalDialog
        open={Boolean(confirmRemove)}
        title={vi ? 'Xác nhận thay đổi bảo mật' : 'Confirm security change'}
        onClose={() => setConfirmRemove(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setConfirmRemove(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleConfirmedRemoval()}
            >
              <IconTrash size={13} />
              <span>
                {flight.pending
                  ? vi
                    ? 'Đang gỡ bỏ...'
                    : 'Removing...'
                  : vi
                    ? 'Xác nhận gỡ bỏ'
                    : 'Confirm removal'}
              </span>
            </button>
          </>
        }
      >
        <p className="page-desc">
          {confirmRemove?.kind === 'totp' &&
            (vi
              ? 'Gỡ ứng dụng xác thực sẽ đăng xuất toàn bộ phiên hiện tại. Bạn sẽ cần đăng nhập lại sau đó.'
              : 'Removing your authenticator app signs you out of all sessions. You will need to sign in again afterward.')}
          {confirmRemove?.kind === 'key' &&
            (vi
              ? `Gỡ "${confirmRemove.name}" sẽ đăng xuất toàn bộ phiên hiện tại. Bạn sẽ cần đăng nhập lại sau đó.`
              : `Removing "${confirmRemove.name}" signs you out of all sessions. You will need to sign in again afterward.`)}
          {confirmRemove?.kind === 'google' &&
            (vi
              ? 'Ngắt liên kết Google sẽ đăng xuất toàn bộ phiên hiện tại. Bạn vẫn có thể đăng nhập bằng email và mật khẩu.'
              : 'Disconnecting Google signs you out of all sessions. You can still sign in with your email and password.')}
        </p>
      </ModalDialog>
    </>
  )
}
