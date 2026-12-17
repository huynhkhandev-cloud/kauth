import { useEffect, useState } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { getAuthMethods, portalSignInUrl, type AuthMethods } from '@/platform/session/session.api.ts'

export function LoginPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [methods, setMethods] = useState<AuthMethods | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    void getAuthMethods(controller.signal)
      .then((res) => setMethods(res))
      .catch(() => {
        // Keep clean default copy if methods check is temporarily unavailable.
      })
    return () => controller.abort()
  }, [])

  const subtitle = methods
    ? methods.google
      ? methods.googleSignupAllowed
        ? vi
          ? 'Tiếp tục để đăng nhập bằng email, mật khẩu hoặc tài khoản Google của bạn.'
          : 'Continue to sign in with your email and password, or continue with Google.'
        : vi
          ? 'Tiếp tục để đăng nhập bằng email, mật khẩu hoặc tài khoản Google đã liên kết.'
          : 'Continue to sign in with your email, password, or connected Google account.'
      : vi
        ? 'Tiếp tục để đăng nhập an toàn bằng email và mật khẩu tài khoản của bạn.'
        : 'Continue to sign in securely with your account email and password.'
    : t('loginSub')

  return (
    <AuthLayout
      footer={
        <>
          <Link to={ROUTES.home}>{t('backHome')}</Link>
          <span>·</span>
          <Link to={ROUTES.forgotPassword}>{t('ctaForgot')}</Link>
        </>
      }
    >
      <h1 className="auth-title">{t('loginTitle')}</h1>
      <p className="auth-subtitle">{subtitle}</p>
      <a className="btn btn--primary btn--full" href={portalSignInUrl('account', false, undefined, undefined, true)}>
        {t('loginCta')}
      </a>
      {methods && (
        <div className="btn-group mt-16">
          <span className="badge">{vi ? 'Email & mật khẩu' : 'Email & password'}</span>
          {methods.google && (
            <span className="badge badge--success">
              {vi ? 'Hỗ trợ Google' : 'Google supported'}
            </span>
          )}
        </div>
      )}
    </AuthLayout>
  )
}
