import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { portalSignInUrl } from '@/platform/session/session.api.ts'

export function SignedOutPage() {
  const { t } = useI18n()

  return (
    <AuthLayout footer={<Link to={ROUTES.home}>{t('backHome')}</Link>}>
      <h1 className="auth-title">{t('signedOutTitle')}</h1>
      <p className="auth-subtitle">{t('signedOutSub')}</p>
      <a className="btn btn--primary btn--full" href={portalSignInUrl('account', false, undefined, undefined, true)}>
        {t('signInAgain')}
      </a>
    </AuthLayout>
  )
}
