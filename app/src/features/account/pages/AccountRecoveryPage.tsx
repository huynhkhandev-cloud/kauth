import { useState, type FormEvent } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary, isExpiredActionError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import { useTotpEnrollment } from '@/shared/hooks/useTotpEnrollment.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { portalSignInUrl, signOutPortal } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { OtpInput } from '@/shared/ui/OtpInput.tsx'
import { QrCodeSvg } from '@/shared/ui/QrCodeSvg.tsx'
import { RecoveryCodesView } from '@/shared/ui/RecoveryCodesView.tsx'
import { ThemeLocaleControls } from '@/shared/ui/ThemeLocaleControls.tsx'
import { isValidOtp } from '@/shared/utils/validation.ts'
import {
  confirmPortalTotpEnroll,
  startPortalTotpEnroll,
} from '../api/account.api.ts'

export function AccountRecoveryPage() {
  const { navigate } = useRouter()
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { clear } = useSession()
  const flight = useSingleFlight()

  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)
  const [newCodes, setNewCodes] = useState<string[] | null>(null)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  const setup = useTotpEnrollment(newCodes ? null : startPortalTotpEnroll)
  const enrollment = setup.value
  const notice = error ?? (setup.error ? errorSummary(setup.error, locale) : null)

  const handleConfirm = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!enrollment || !isValidOtp(code)) return
    setError(null)
    const submitted = code
    setCode('')
    await flight.run(async () => {
      try {
        const result = await confirmPortalTotpEnroll(enrollment.factorId, submitted)
        setNewCodes(result.recoveryCodes)
      } catch (err) {
        if (isExpiredActionError(err)) {
          setup.discard(err)
        }
        setError(errorSummary(err, locale))
      }
    })
  }

  const handleSignOut = () => flight.run(async () => {
    setError(null)
    try {
      await signOutPortal('portal')
      clear()
      navigate(ROUTES.signedOut, { replace: true })
    } catch (err) {
      setError(errorSummary(err, locale))
    }
  })

  return (
    <div>
      <header className="topbar">
        <div className="topbar-inner">
          <div className="topbar-left">
            <span className="brand-mark" aria-hidden="true">K</span>
            <span className="brand-name">{t('brandFull')}</span>
            <span className="topbar-divider" aria-hidden="true" />
            <span className="topbar-section">{t('navCompleteRecovery')}</span>
          </div>
          <div className="topbar-right">
            <ThemeLocaleControls />
            <button type="button" className="btn btn--link" disabled={flight.pending || Boolean(newCodes)} onClick={() => void handleSignOut()}>
              {t('signOut')}
            </button>
          </div>
        </div>
      </header>

      <main className="auth-page auth-page--embedded">
        <div className="auth-card auth-card--wide">
          {newCodes ? (
            <div>
              <h1 className="auth-title">
                {vi ? 'Lưu lại bộ mã dự phòng mới' : 'Save your new recovery codes'}
              </h1>
              <p className="auth-subtitle">
                {vi
                  ? 'Ứng dụng xác thực mới đã hoạt động và các phiên cũ đã đóng. Hãy cất giữ bộ mã dự phòng này trước khi đăng nhập lại.'
                  : 'Your new authenticator app is active and all previous sessions were signed out. Save these backup codes before signing in again.'}
              </p>
              <RecoveryCodesView
                codes={newCodes}
                continueLabel={vi ? 'Tiếp tục đăng nhập lại' : 'Continue to sign in'}
                onContinue={() => {
                  clear()
                  window.location.assign(portalSignInUrl('account', false))
                }}
              />
            </div>
          ) : (
            <div>
              <Alert
                tone="warning"
                title={vi ? 'Phiên khôi phục giới hạn' : 'Limited recovery session'}
                message={
                  vi
                    ? 'Bạn vừa đăng nhập bằng mã dự phòng. Hãy cài ứng dụng xác thực mới bên dưới để khôi phục quyền truy cập đầy đủ. Các thiết bị xác thực và phiên cũ sẽ được thay thế.'
                    : 'You signed in with a recovery code. Set up a new authenticator app below to regain full access. Previous authenticators, security keys, and sessions will be replaced.'
                }
              />

              <h1 className="auth-title">
                {vi ? 'Cài ứng dụng xác thực mới' : 'Set up a new authenticator app'}
              </h1>
              <p className="auth-subtitle">
                {vi
                  ? 'Quét mã QR này bằng ứng dụng xác thực trên điện thoại, sau đó nhập mã 6 chữ số để hoàn tất.'
                  : 'Scan this QR code with your authenticator app, then enter the 6-digit code to finish recovery.'}
              </p>

              {notice && <Alert tone="danger" {...notice} />}

              {setup.loading ? (
                <div className="loading-screen">
                  {vi ? 'Đang chuẩn bị mã thiết lập...' : 'Preparing authenticator setup...'}
                </div>
              ) : !enrollment ? (
                <button
                  type="button"
                  className="btn btn--secondary btn--full"
                  disabled={flight.pending}
                  onClick={() => { setError(null); setCode(''); setup.retry() }}
                >
                  {vi ? 'Tạo mã QR mới' : 'Generate new QR code'}
                </button>
              ) : (
                <>
                  <div className="qr-box">
                    <QrCodeSvg value={enrollment.uri} />
                    <details className="w-full">
                      <summary className="hint summary-center">
                        {vi
                          ? 'Không quét được? Nhập khóa thiết lập thủ công'
                          : "Can't scan? Enter the setup key manually"}
                      </summary>
                      <div className="setup-key">
                        <span>{enrollment.secret}</span>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          onClick={async () => {
                            try {
                              await navigator.clipboard.writeText(enrollment.secret)
                              setCopied(true)
                              window.setTimeout(() => setCopied(false), 2000)
                            } catch {
                              setCopied(false)
                            }
                          }}
                        >
                          {copied ? t('copied') : t('copy')}
                        </button>
                      </div>
                    </details>
                  </div>

                  <form className="form-stack" onSubmit={handleConfirm}>
                    <div className="field">
                      <label className="label" htmlFor="recovery-totp-code">
                        {vi ? 'Mã 6 chữ số từ ứng dụng mới' : '6-digit code from your new app'}
                      </label>
                      <OtpInput
                        id="recovery-totp-code"
                        value={code}
                        onChange={setCode}
                        disabled={flight.pending}
                        autoFocus
                      />
                    </div>
                    <button
                      type="submit"
                      className="btn btn--primary btn--full"
                      disabled={flight.pending || !isValidOtp(code)}
                    >
                      {flight.pending
                        ? vi
                          ? 'Đang cập nhật ứng dụng...'
                          : 'Updating authenticator...'
                        : vi
                          ? 'Thay ứng dụng xác thực'
                          : 'Replace authenticator'}
                    </button>
                  </form>
                </>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  )
}
