import { useEffect, useState, type FormEvent } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useUrlActionToken } from '@/platform/security/url-token.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { PasswordInput } from '@/shared/ui/PasswordInput.tsx'
import { validateNewPassword } from '@/shared/utils/validation.ts'
import { completePasswordReset } from '../api/public-actions.api.ts'

export function ResetPasswordPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { token, clearToken } = useUrlActionToken('token')
  const { pending, run } = useSingleFlight()
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [done, setDone] = useState(false)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  useEffect(() => {
    return () => {
      setPassword('')
      setConfirm('')
    }
  }, [])

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)
    const validation = validateNewPassword(password, confirm, locale)
    if (validation) {
      setError({ message: validation })
      return
    }
    const nextPassword = password
    await run(async () => {
      try {
        await completePasswordReset(token, nextPassword)
        setPassword('')
        setConfirm('')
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
        <h1 className="auth-title">{vi ? 'Đã cập nhật mật khẩu' : 'Password updated'}</h1>
        <p className="auth-subtitle">
          {vi
            ? 'Mật khẩu mới đã có hiệu lực và các phiên đăng nhập cũ đã được đóng. Hãy đăng nhập lại bằng mật khẩu mới.'
            : 'Your password has been changed and previous sessions were signed out. Sign in with your new password to continue.'}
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
          {vi ? 'Liên kết đặt lại không khả dụng' : 'Reset link unavailable'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Liên kết bị thiếu hoặc đã được xóa khỏi thanh địa chỉ. Hãy mở lại liên kết trong email hoặc yêu cầu gửi liên kết mới.'
            : 'This reset link is missing or was already cleared from the address bar. Reopen the link from your email or request a new one.'}
        </p>
        <Link className="btn btn--primary btn--full" to={ROUTES.forgotPassword}>
          {vi ? 'Yêu cầu liên kết mới' : 'Request a new reset link'}
        </Link>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout>
      <h1 className="auth-title">{vi ? 'Chọn mật khẩu mới' : 'Choose a new password'}</h1>
      <p className="auth-subtitle">
        {vi
          ? 'Đổi mật khẩu sẽ tự động đăng xuất khỏi các thiết bị khác. Cài đặt xác thực hai lớp của bạn vẫn được giữ nguyên.'
          : 'Updating your password signs you out of all other devices. Your two-factor authentication settings will remain active.'}
      </p>

      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      <form className="form-stack" onSubmit={handleSubmit}>
        <div className="field">
          <label className="label" htmlFor="reset-password">
            {vi ? 'Mật khẩu mới' : 'New password'}
          </label>
          <PasswordInput
            id="reset-password"
            autoComplete="new-password"
            minLength={15}
            maxLength={128}
            value={password}
            disabled={pending}
            required
            autoFocus
            onChange={(event) => setPassword(event.target.value)}
          />
          <span className="hint">
            {vi
              ? 'Ít nhất 15 ký tự. Tránh dùng từ phổ biến hoặc địa chỉ email của bạn.'
              : 'At least 15 characters. Avoid common words or your email address.'}
          </span>
        </div>

        <div className="field">
          <label className="label" htmlFor="reset-confirm">
            {vi ? 'Nhập lại mật khẩu mới' : 'Confirm new password'}
          </label>
          <PasswordInput
            id="reset-confirm"
            autoComplete="new-password"
            minLength={15}
            maxLength={128}
            value={confirm}
            disabled={pending}
            required
            onChange={(event) => setConfirm(event.target.value)}
          />
        </div>

        <button type="submit" className="btn btn--primary btn--full" disabled={pending}>
          {pending
            ? vi
              ? 'Đang cập nhật...'
              : 'Updating password...'
            : vi
              ? 'Cập nhật mật khẩu'
              : 'Update password'}
        </button>
      </form>
    </AuthLayout>
  )
}
