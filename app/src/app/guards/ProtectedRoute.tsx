import { useEffect, type ReactNode } from 'react'
import { errorSummary, isApiError, isPasswordStepUpError, isStepUpError } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import type { Permission } from '@/platform/http/types.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import { rememberPortalView, takePortalView } from '@/platform/session/return-view.ts'
import { portalSignInUrl, type PortalDestination } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'

interface ProtectedRouteProps {
  destination: PortalDestination
  permission?: Permission
  requireAdmin?: boolean
  allowRecoveryOnly?: boolean
  children: ReactNode
}

export function ProtectedRoute({
  destination,
  permission,
  requireAdmin = false,
  allowRecoveryOnly = false,
  children,
}: ProtectedRouteProps) {
  const { navigate } = useRouter()
  const { locale, t } = useI18n()
  const { status, session, sessionError, refresh, hasPermission, hasAnyAdminAccess } = useSession()

  useEffect(() => {
    if (status === 'idle') {
      void refresh()
    }
  }, [status, refresh])

  useEffect(() => {
    if (status !== 'authenticated' || !session) return
    if (session.kind === 'recovery' && !allowRecoveryOnly) {
      navigate(ROUTES.accountRecovery, { replace: true })
    } else if (session.kind === 'full' && allowRecoveryOnly) {
      navigate(ROUTES.accountSecurity, { replace: true })
    } else if (session.kind === 'full') {
      const path = takePortalView(destination,session.user.id)
      if (path) navigate(path, { replace: true })
    }
  }, [status, session, allowRecoveryOnly, navigate, destination])

  if (status === 'idle' || status === 'loading') {
    return <div className="loading-screen">{t('loadingAccount')}</div>
  }

  if (status === 'error') {
    const info = errorSummary(sessionError, locale)
    if (isApiError(sessionError) && sessionError.status === 403) {
      return (
        <AuthLayout>
          <h1 className="auth-title">{locale === 'vi' ? 'Truy cập bị giới hạn' : 'Access restricted'}</h1>
          {isStepUpError(sessionError)
            ? <StepUpNotice destination={destination} requirePassword={isPasswordStepUpError(sessionError)} />
            : <Alert tone="warning" {...info} />}
        </AuthLayout>
      )
    }
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {locale === 'vi' ? 'Tạm thời không kết nối được' : 'Temporarily unavailable'}
        </h1>
        <p className="auth-subtitle">
          {locale === 'vi'
            ? 'Không thể kiểm tra phiên tài khoản lúc này. Bạn có thể thử tải lại ngay.'
            : 'We could not check your session right now. Please try again in a moment.'}
        </p>
        <Alert tone="danger" message={info.message} requestId={info.requestId} />
        <button
          type="button"
          className="btn btn--primary btn--full"
          onClick={() => void refresh()}
        >
          {locale === 'vi' ? 'Thử lại' : 'Try again'}
        </button>
      </AuthLayout>
    )
  }

  if (status === 'unauthenticated' || !session) {
    return (
      <AuthLayout>
        <h1 className="auth-title">{t('loginTitle')}</h1>
        <p className="auth-subtitle">
          {destination.startsWith('internal')
            ? locale === 'vi'
              ? 'Đăng nhập bằng tài khoản quản trị viên để tiếp tục.'
              : 'Sign in with an administrator account to continue.'
            : destination === 'applications'
              ? locale === 'vi'
                ? 'Đăng nhập để tạo workspace và cấu hình OIDC cho dự án của bạn.'
                : 'Sign in to create a workspace and configure OIDC for your projects.'
            : locale === 'vi'
              ? 'Đăng nhập để quản lý hồ sơ, bảo mật hai lớp và các thiết bị đang hoạt động.'
              : 'Sign in to manage your profile, two-factor security, and active devices.'}
        </p>
        <a className="btn btn--primary btn--full" onClick={() => rememberPortalView(destination)} href={portalSignInUrl(destination, false)}>
          {t('navSignIn')}
        </a>
      </AuthLayout>
    )
  }

  if ((session.kind === 'recovery') !== allowRecoveryOnly) {
    return null
  }

  if ((permission && !hasPermission(permission)) || (requireAdmin && !hasAnyAdminAccess())) {
    return (
      <AuthLayout>
        <h1 className="auth-title">
          {locale === 'vi' ? 'Không có quyền truy cập' : 'Access denied'}
        </h1>
        <p className="auth-subtitle">
          {locale === 'vi'
            ? 'Tài khoản của bạn không có quyền mở trang này. Hãy liên hệ quản trị viên nếu bạn cho rằng đây là nhầm lẫn.'
            : 'Your account does not have permission to view this page. Contact an administrator if you think this is a mistake.'}
        </p>
        <button
          type="button"
          className="btn btn--secondary btn--full"
          onClick={() => navigate(ROUTES.account)}
        >
          {t('navMyAccount')}
        </button>
      </AuthLayout>
    )
  }

  return <>{children}</>
}
