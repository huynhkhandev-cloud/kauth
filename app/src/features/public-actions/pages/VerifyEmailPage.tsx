import { useState } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useUrlActionToken } from '@/platform/security/url-token.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { confirmEmailAction } from '../api/public-actions.api.ts'

export function VerifyEmailPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [purpose] = useState<'email_verify' | 'email_change'>(() => {
    const raw = new URLSearchParams(window.location.search).get('purpose')
    return raw === 'email_verify' ? 'email_verify' : 'email_change'
  })
  const isChange = purpose === 'email_change'
  const { token, clearToken } = useUrlActionToken('token')
  const { pending, run } = useSingleFlight()
  const [done, setDone] = useState(false)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  const handleConfirm = async () => {
    setError(null)
    await run(async () => {
      try {
        await confirmEmailAction(token, purpose)
        clearToken()
        setDone(true)
      } catch (err) {
        setError(errorSummary(err, locale))
      }
    })
  }

  if (done) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {isChange
            ? vi
              ? 'Đã cập nhật địa chỉ email'
              : 'Email address updated'
            : vi
              ? 'Đã xác nhận email'
              : 'Email confirmed'}
        </h1>
        <p className="auth-subtitle">
          {isChange
            ? vi
              ? 'Địa chỉ email mới đã có hiệu lực và các phiên đăng nhập cũ đã được đóng. Hãy đăng nhập lại bằng email mới.'
              : 'Your new email address is now active and previous sessions were signed out. Sign in with your new address to continue.'
            : vi
              ? 'Địa chỉ email của bạn đã được xác nhận thành công. Hãy đăng nhập để tiếp tục sử dụng tài khoản.'
              : 'Your email address has been verified. Sign in to continue using your account.'}
        </p>
        <Link className="btn btn--primary btn--full" to={ROUTES.login}>
          {t('navSignIn')}
        </Link>
      </AuthLayout>
    )
  }

  if (!token) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {vi ? 'Liên kết xác minh không khả dụng' : 'Verification link unavailable'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Liên kết bị thiếu hoặc đã được xóa khỏi thanh địa chỉ. Hãy mở lại liên kết trong email hoặc yêu cầu gửi lại từ phần cài đặt tài khoản.'
            : 'This link is missing or was already cleared from the address bar. Reopen the link from your email or request a new one from account settings.'}
        </p>
        <Link className="btn btn--secondary btn--full" to={ROUTES.login}>
          {vi ? 'Đi tới đăng nhập' : 'Go to sign in'}
        </Link>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout>
      <h1 className="auth-title">
        {isChange
          ? vi
            ? 'Xác nhận đổi địa chỉ email'
            : 'Confirm your new email address'
          : vi
            ? 'Xác nhận địa chỉ email của bạn'
            : 'Confirm your email address'}
      </h1>
      <p className="auth-subtitle">
        {isChange
          ? vi
            ? 'Nhấn nút bên dưới để hoàn tất chuyển sang địa chỉ email mới. Các phiên đăng nhập cũ sẽ được đóng sau khi xác nhận.'
            : 'Click below to finish switching your account to this email address. Previous sessions will be signed out afterward.'
          : vi
            ? 'Nhấn nút bên dưới để hoàn tất xác nhận địa chỉ email cho tài khoản của bạn.'
            : 'Click the button below to confirm this email address for your account.'}
      </p>

      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      <button
        type="button"
        className="btn btn--primary btn--full"
        disabled={pending}
        onClick={() => void handleConfirm()}
      >
        {pending
          ? vi
            ? 'Đang xác nhận...'
            : 'Confirming...'
          : isChange
            ? vi
              ? 'Xác nhận email mới'
              : 'Confirm new email'
            : vi
              ? 'Xác nhận địa chỉ email'
              : 'Confirm email address'}
      </button>
    </AuthLayout>
  )
}
