import { useEffect, useState, type FormEvent } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import type { TotpEnrollmentPayload } from '../api/interactions.api.ts'
import { QrCodeSvg } from '@/shared/ui/QrCodeSvg.tsx'
import { OtpInput } from '@/shared/ui/OtpInput.tsx'
import { isValidOtp } from '@/shared/utils/validation.ts'

interface TotpEnrollStepProps {
  enrollment: TotpEnrollmentPayload | null
  pending: boolean
  onConfirm: (factorId: string, code: string) => Promise<void>
  preparing: boolean
  onRetryEnroll: () => void
}

export function TotpEnrollStep({
  enrollment,
  pending,
  preparing,
  onConfirm,
  onRetryEnroll,
}: TotpEnrollStepProps) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [code, setCode] = useState('')
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    return () => {
      setCode('')
    }
  }, [])

  const handleCopy = async () => {
    if (!enrollment) return
    try {
      await navigator.clipboard.writeText(enrollment.secret)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!enrollment || !isValidOtp(code)) return
    const submitted = code
    setCode('')
    await onConfirm(enrollment.factorId, submitted)
  }

  return (
    <div>
      <div className="step-dots" aria-hidden="true">
        <span className="step-dot step-dot--done" />
        <span className="step-dot" />
      </div>

      <h1 className="auth-title">
        {vi ? 'Cài đặt xác thực hai lớp' : 'Set up two-factor authentication'}
      </h1>
      <p className="auth-subtitle">
        {vi
          ? 'Quét mã QR bên dưới bằng ứng dụng xác thực như 1Password, Google Authenticator hoặc Authy.'
          : 'Scan this QR code with an authenticator app such as 1Password, Google Authenticator, or Authy.'}
      </p>

      {!enrollment ? (
        <div className="form-stack">
          {preparing && <div className="loading-screen" role="status">
            {vi ? 'Đang chuẩn bị mã thiết lập...' : 'Preparing authenticator setup...'}
          </div>}
          <button
            type="button"
            className="btn btn--secondary btn--full"
            disabled={pending || preparing}
            onClick={() => void onRetryEnroll()}
          >
            {vi ? 'Tạo lại mã QR' : 'Generate QR code'}
          </button>
        </div>
      ) : (
        <>
          <div className="qr-box">
            <QrCodeSvg value={enrollment.uri} />
            <details className="w-full">
              <summary className="hint summary-center">
                {vi
                  ? 'Không quét được mã QR? Nhập khóa thiết lập thủ công'
                  : "Can't scan the QR code? Enter the setup key manually"}
              </summary>
              <div className="setup-key">
                <span>{enrollment.secret}</span>
                <button type="button" className="btn btn--secondary btn--sm" onClick={handleCopy}>
                  {copied ? t('copied') : t('copy')}
                </button>
              </div>
            </details>
          </div>

          <form className="form-stack" onSubmit={handleSubmit}>
            <div className="field">
              <label className="label" htmlFor="enroll-otp">
                {vi ? 'Nhập mã 6 chữ số từ ứng dụng' : 'Enter the 6-digit code from your app'}
              </label>
              <OtpInput
                id="enroll-otp"
                value={code}
                onChange={setCode}
                disabled={pending}
                autoFocus
              />
            </div>
            <button
              type="submit"
              className="btn btn--primary btn--full"
              disabled={pending || !isValidOtp(code)}
            >
              {pending
                ? vi
                  ? 'Đang xác nhận...'
                  : 'Confirming...'
                : vi
                  ? 'Bật xác thực hai lớp'
                  : 'Turn on two-factor authentication'}
            </button>
          </form>
        </>
      )}
    </div>
  )
}
