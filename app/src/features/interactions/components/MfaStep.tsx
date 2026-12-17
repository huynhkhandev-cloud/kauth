import { useEffect, useState, type FormEvent } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { isWebAuthnSupported } from '@/platform/security/webauthn.ts'
import { OtpInput } from '@/shared/ui/OtpInput.tsx'
import { Alert } from '@/shared/ui/Alert.tsx'
import { isValidOtp } from '@/shared/utils/validation.ts'

type MfaMethod = 'totp' | 'webauthn' | 'recovery'

interface MfaStepProps {
  clientName: string
  webauthnEnabled: boolean
  pending: boolean
  onTotpSubmit: (code: string) => Promise<void>
  onWebAuthnVerify: () => Promise<void>
  onRecoverySubmit: (code: string) => Promise<void>
}

export function MfaStep({
  clientName,
  webauthnEnabled,
  pending,
  onTotpSubmit,
  onWebAuthnVerify,
  onRecoverySubmit,
}: MfaStepProps) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const [method, setMethod] = useState<MfaMethod>('totp')
  const [totpCode, setTotpCode] = useState('')
  const [recoveryCode, setRecoveryCode] = useState('')
  const canUseWebAuthn = webauthnEnabled && isWebAuthnSupported()

  useEffect(() => {
    return () => {
      setTotpCode('')
      setRecoveryCode('')
    }
  }, [])

  const handleTotp = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!isValidOtp(totpCode)) return
    const submitted = totpCode
    setTotpCode('')
    await onTotpSubmit(submitted)
  }

  const handleRecovery = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const trimmed = recoveryCode.trim()
    if (!trimmed) return
    setRecoveryCode('')
    await onRecoverySubmit(trimmed)
  }

  return (
    <div>
      <h1 className="auth-title">
        {vi ? 'Xác thực hai lớp' : 'Two-factor authentication'}
      </h1>
      <p className="auth-subtitle">
        {vi ? `Xác nhận đúng là bạn để vào ${clientName}.` : `Confirm it's you to continue to ${clientName}.`}
      </p>

      <div className="method-tabs" role="tablist" aria-label={vi ? 'Phương thức xác thực' : 'Verification method'}>
        <button
          type="button"
          role="tab"
          className="method-tab"
          aria-selected={method === 'totp'}
          onClick={() => setMethod('totp')}
        >
          {vi ? 'Ứng dụng mã' : 'Authenticator'}
        </button>
        {canUseWebAuthn && (
          <button
            type="button"
            role="tab"
            className="method-tab"
            aria-selected={method === 'webauthn'}
            onClick={() => setMethod('webauthn')}
          >
            {vi ? 'Khóa bảo mật' : 'Security key'}
          </button>
        )}
        <button
          type="button"
          role="tab"
          className="method-tab"
          aria-selected={method === 'recovery'}
          onClick={() => setMethod('recovery')}
        >
          {vi ? 'Mã dự phòng' : 'Recovery code'}
        </button>
      </div>

      {method === 'totp' && (
        <form className="form-stack" onSubmit={handleTotp}>
          <div className="field">
            <label className="label" htmlFor="mfa-totp">
              {vi ? 'Mã xác thực 6 chữ số' : '6-digit authentication code'}
            </label>
            <OtpInput
              id="mfa-totp"
              value={totpCode}
              onChange={setTotpCode}
              disabled={pending}
              autoFocus
            />
            <span className="hint">
              {vi
                ? 'Mở ứng dụng xác thực trên điện thoại và nhập mã 6 số hiện tại.'
                : 'Open your authenticator app and enter the current 6-digit code.'}
            </span>
          </div>
          <button
            type="submit"
            className="btn btn--primary btn--full"
            disabled={pending || !isValidOtp(totpCode)}
          >
            {pending ? (vi ? 'Đang kiểm tra...' : 'Verifying...') : vi ? 'Xác nhận' : 'Verify'}
          </button>
        </form>
      )}

      {method === 'webauthn' && canUseWebAuthn && (
        <div className="form-stack">
          <Alert
            tone="info"
            title={vi ? 'Dùng khóa bảo mật hoặc sinh trắc học' : 'Use your passkey or security key'}
            message={
              vi
                ? 'Khi trình duyệt hỏi, hãy dùng Touch ID, Face ID, Windows Hello hoặc chạm vào khóa bảo mật USB.'
                : 'When prompted by your browser, use Touch ID, Face ID, Windows Hello, or touch your USB security key.'
            }
          />
          <button
            type="button"
            className="btn btn--primary btn--full"
            disabled={pending}
            onClick={() => void onWebAuthnVerify()}
          >
            {pending
              ? vi
                ? 'Đang chờ khóa bảo mật...'
                : 'Waiting for security key...'
              : vi
                ? 'Xác nhận bằng khóa bảo mật'
                : 'Verify with security key'}
          </button>
        </div>
      )}

      {method === 'recovery' && (
        <form className="form-stack" onSubmit={handleRecovery}>
          <Alert
            tone="warning"
            title={vi ? 'Chế độ khôi phục tài khoản' : 'Account recovery mode'}
            message={
              vi
                ? 'Dùng mã dự phòng sẽ mở phiên khôi phục để bạn cài lại ứng dụng xác thực mới. Sau đó bạn sẽ đăng nhập lại để sử dụng ứng dụng.'
                : 'Using a recovery code opens a limited recovery session so you can set up a new authenticator app. You will need to sign in again afterward.'
            }
          />
          <div className="field">
            <label className="label" htmlFor="mfa-recovery-code">
              {vi ? 'Mã dự phòng' : 'Recovery code'}
            </label>
            <input
              id="mfa-recovery-code"
              className="input mono"
              type="text"
              autoComplete="off"
              placeholder={vi ? 'Nhập một mã dự phòng chưa sử dụng' : 'Enter one unused recovery code'}
              value={recoveryCode}
              disabled={pending}
              required
              autoFocus
              onChange={(event) => setRecoveryCode(event.target.value)}
            />
          </div>
          <button type="submit" className="btn btn--primary btn--full" disabled={pending || !recoveryCode.trim()}>
            {pending
              ? vi
                ? 'Đang kiểm tra mã...'
                : 'Checking code...'
              : vi
                ? 'Tiếp tục khôi phục'
                : 'Continue to recovery'}
          </button>
        </form>
      )}
    </div>
  )
}
