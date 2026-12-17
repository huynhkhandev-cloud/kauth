import { useEffect, useState, type FormEvent } from 'react'
import { Link } from '@/platform/router/Router.tsx'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { ROUTES } from '@/app/routes.ts'
import { PasswordInput } from '@/shared/ui/PasswordInput.tsx'
import type { EnterpriseSelector, InteractionContext } from '../api/interactions.api.ts'

interface PasswordStepProps {
  clientName: string
  googleEnabled: boolean
  googleSignupAllowed: boolean
  pending: boolean
  onPasswordSubmit: (email: string, password: string) => Promise<void>
  onGoogleClick: () => Promise<void>
  enterpriseConnections: InteractionContext['enterpriseConnections']
  onEnterprise: (selector: EnterpriseSelector) => Promise<void>
}

export function PasswordStep({
  clientName,
  googleEnabled,
  googleSignupAllowed,
  pending,
  onPasswordSubmit,
  onGoogleClick,
  enterpriseConnections,
  onEnterprise,
}: PasswordStepProps) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')

  useEffect(() => {
    return () => {
      setPassword('')
    }
  }, [])

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const currentEmail = email.trim()
    const currentPassword = password
    setPassword('')
    await onPasswordSubmit(currentEmail, currentPassword)
  }

  return (
    <div>
      <h1 className="auth-title">
        {vi ? `Đăng nhập vào ${clientName}` : `Sign in to ${clientName}`}
      </h1>
      <p className="auth-subtitle">
        {vi ? 'Nhập email và mật khẩu để tiếp tục.' : 'Enter your email and password to continue.'}
      </p>

      <form className="form-stack" onSubmit={handleSubmit}>
        <div className="field">
          <label className="label" htmlFor="signin-email">
            {vi ? 'Địa chỉ email' : 'Email address'}
          </label>
          <input
            id="signin-email"
            className="input"
            type="email"
            autoComplete="username"
            placeholder="name@company.com"
            value={email}
            disabled={pending}
            required
            autoFocus
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>

        <div className="field">
          <div className="field-row">
            <label className="label" htmlFor="signin-password">
              {vi ? 'Mật khẩu' : 'Password'}
            </label>
            <Link className="hint" to={ROUTES.forgotPassword}>
              {vi ? 'Quên mật khẩu?' : 'Forgot password?'}
            </Link>
          </div>
          <PasswordInput
            id="signin-password"
            autoComplete="current-password"
            value={password}
            disabled={pending}
            required
            onChange={(event) => setPassword(event.target.value)}
          />
        </div>

        <button className="btn btn--primary btn--full" type="submit" disabled={pending}>
          {pending ? (vi ? 'Đang đăng nhập...' : 'Signing in...') : vi ? 'Tiếp tục' : 'Continue'}
        </button>
      </form>

      <details className="mt-12">
        <summary>{vi ? 'Đăng nhập qua tổ chức' : 'Sign in with your organization'}</summary>
        <div className="form-stack mt-12">
          {enterpriseConnections?.filter(c => c.protocol === 'oidc').map(c =>
            <button key={c.id} type="button" className="btn btn--secondary btn--full" disabled={pending}
              onClick={() => void onEnterprise({ connectionId: c.id })}>{c.name}</button>)}
          <form className="form-stack" onSubmit={event => {
            event.preventDefault()
            void onEnterprise({ email: email.trim() })
          }}>
            <label className="label" htmlFor="enterprise-email">{vi ? 'Email công việc' : 'Work email'}</label>
            <input id="enterprise-email" className="input" type="email" autoComplete="email" required
              value={email} onChange={e => setEmail(e.target.value)} disabled={pending} />
            <button className="btn btn--secondary" disabled={pending}>{vi ? 'Tiếp tục với SSO' : 'Continue with SSO'}</button>
          </form>
        </div>
      </details>

      {googleEnabled && (
        <>
          <div className="divider">{vi ? 'hoặc' : 'or'}</div>
          <button
            type="button"
            className="btn btn--secondary btn--full"
            disabled={pending}
            onClick={() => void onGoogleClick()}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
              <path
                fill="#4285F4"
                d="M23.745 12.27c0-.79-.07-1.54-.19-2.27h-11.3v4.51h6.47c-.29 1.48-1.14 2.73-2.4 3.58v3h3.86c2.26-2.09 3.56-5.17 3.56-8.82z"
              />
              <path
                fill="#34A853"
                d="M12.255 24c3.24 0 5.95-1.08 7.93-2.91l-3.86-3c-1.08.72-2.45 1.16-4.07 1.16-3.13 0-5.78-2.11-6.73-4.96h-3.98v3.09C3.515 21.3 7.565 24 12.255 24z"
              />
              <path
                fill="#FBBC05"
                d="M5.525 14.29c-.25-.72-.38-1.49-.38-2.29s.14-1.57.38-2.29V6.62h-3.98a11.86 11.86 0 0 0 0 10.76l3.98-3.09z"
              />
              <path
                fill="#EA4335"
                d="M12.255 4.75c1.77 0 3.35.61 4.6 1.8l3.42-3.42C18.205 1.19 15.495 0 12.255 0c-4.69 0-8.74 2.7-10.71 6.62l3.98 3.09c.95-2.85 3.6-4.96 6.73-4.96z"
              />
            </svg>
            <span>{vi ? 'Tiếp tục với Google' : 'Continue with Google'}</span>
          </button>
          {googleSignupAllowed && (
            <p className="hint mt-12">
              {vi
                ? 'Tài khoản Google mới có thể tự tạo tài khoản thành viên. Nếu đã có tài khoản cùng email, hãy đăng nhập và liên kết Google trong phần bảo mật.'
                : 'New verified Google accounts can sign up automatically. Existing accounts must link Google from security settings.'}
            </p>
          )}
        </>
      )}
    </div>
  )
}
