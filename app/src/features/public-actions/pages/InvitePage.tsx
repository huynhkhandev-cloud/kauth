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
import { acceptInvitation } from '../api/public-actions.api.ts'

export function InvitePage() {
  const { locale } = useI18n()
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
        await acceptInvitation(token, nextPassword)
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
        <h1 className="auth-title">{vi ? 'Tài khoản của bạn đã sẵn sàng' : 'Your account is ready'}</h1>
        <p className="auth-subtitle">
          {vi
            ? 'Hãy đăng nhập bằng email và mật khẩu vừa tạo để hoàn tất cài đặt xác thực hai lớp.'
            : 'Sign in with your email and new password to finish setting up two-factor authentication.'}
        </p>
        <Link className="btn btn--primary btn--full" to={ROUTES.login}>
          {vi ? 'Tiếp tục đăng nhập' : 'Continue to sign in'}
        </Link>
      </AuthLayout>
    )
  }

  if (!token) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {vi ? 'Liên kết lời mời không khả dụng' : 'Invitation link unavailable'}
        </h1>
        <p className="auth-subtitle">
          {vi
            ? 'Liên kết mời bị thiếu hoặc đã được xóa khỏi thanh địa chỉ. Hãy mở lại liên kết trong email hoặc nhờ quản trị viên gửi lời mời mới.'
            : 'This invitation link is missing or was already cleared from the address bar. Reopen the link from your email or ask your administrator for a new invitation.'}
        </p>
        <Link className="btn btn--secondary btn--full" to={ROUTES.login}>
          {vi ? 'Đi tới đăng nhập' : 'Go to sign in'}
        </Link>
      </AuthLayout>
    )
  }

  return (
    <AuthLayout>
      <h1 className="auth-title">{vi ? 'Chào mừng bạn gia nhập' : 'Accept your invitation'}</h1>
      <p className="auth-subtitle">
        {vi
          ? 'Tạo mật khẩu riêng để kích hoạt tài khoản của bạn. Sau đó bạn có thể đăng nhập ngay.'
          : 'Choose a password to activate your account. You will sign in immediately afterward.'}
      </p>

      {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

      <form className="form-stack" onSubmit={handleSubmit}>
        <div className="field">
          <label className="label" htmlFor="invite-password">
            {vi ? 'Mật khẩu mới' : 'New password'}
          </label>
          <PasswordInput
            id="invite-password"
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
              ? 'Dùng tối thiểu 15 ký tự. Một cụm từ gồm 4 từ ngẫu nhiên dễ nhớ là lựa chọn rất tốt.'
              : 'Use at least 15 characters. A passphrase of four or more random words works well.'}
          </span>
        </div>

        <div className="field">
          <label className="label" htmlFor="invite-confirm">
            {vi ? 'Nhập lại mật khẩu' : 'Confirm password'}
          </label>
          <PasswordInput
            id="invite-confirm"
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
              ? 'Đang kích hoạt...'
              : 'Activating account...'
            : vi
              ? 'Kích hoạt tài khoản'
              : 'Activate account'}
        </button>
      </form>
    </AuthLayout>
  )
}
