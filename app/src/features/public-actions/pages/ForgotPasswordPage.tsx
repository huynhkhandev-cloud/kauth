import { useState, type FormEvent } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { requestPasswordReset } from '../api/public-actions.api.ts'

export function ForgotPasswordPage() {
  const { locale, t } = useI18n()
  const { pending, run } = useSingleFlight()
  const [email, setEmail] = useState('')
  const [submitted, setSubmitted] = useState(false)
  const [error, setError] = useState<{ message: string; requestId?: string } | null>(null)

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setError(null)
    const address = email.trim()
    await run(async () => {
      try {
        await requestPasswordReset(address)
        setSubmitted(true)
      } catch (err) {
        setError(errorSummary(err, locale))
      }
    })
  }

  return (
    <AuthLayout footer={<Link to={ROUTES.login}>{t('backToSignIn')}</Link>}>
      {submitted ? (
        <div>
          <h1 className="auth-title">{t('forgotSentTitle')}</h1>
          <p className="auth-subtitle">{t('forgotSentDesc')}</p>
          <Link className="btn btn--secondary btn--full" to={ROUTES.login}>
            {t('backToSignIn')}
          </Link>
        </div>
      ) : (
        <div>
          <h1 className="auth-title">{t('forgotTitle')}</h1>
          <p className="auth-subtitle">{t('forgotSub')}</p>

          {error && <Alert tone="danger" message={error.message} requestId={error.requestId} />}

          <form className="form-stack" onSubmit={handleSubmit}>
            <div className="field">
              <label className="label" htmlFor="forgot-email">
                {t('forgotEmailLabel')}
              </label>
              <input
                id="forgot-email"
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

            <button type="submit" className="btn btn--primary btn--full" disabled={pending}>
              {pending ? t('forgotSending') : t('forgotSubmit')}
            </button>
          </form>
        </div>
      )}
    </AuthLayout>
  )
}
