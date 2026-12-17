import { useEffect } from 'react'
import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'

export function AdminRedirectPage() {
  const { navigate } = useRouter()
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { hasPermission } = useSession()

  const firstTarget = hasPermission('users:read')
    ? ROUTES.internalUsers
    : hasPermission('clients:write')
      ? ROUTES.internalClients
      : hasPermission('recovery:request') || hasPermission('recovery:approve')
        ? ROUTES.internalRecoveries
        : hasPermission('audit:read')
          ? ROUTES.internalAudit
          : null

  useEffect(() => {
    if (firstTarget) {
      navigate(firstTarget, { replace: true })
    }
  }, [firstTarget, navigate])

  if (firstTarget) {
    return (
      <div className="loading-screen">
        {vi ? 'Đang mở trang quản trị...' : 'Opening admin console...'}
      </div>
    )
  }

  return (
    <AuthLayout>
      <h1 className="auth-title">{vi ? 'Không có quyền truy cập' : 'Access denied'}</h1>
      <p className="auth-subtitle">
        {vi
          ? 'Tài khoản của bạn hiện không có quyền quản trị viên.'
          : 'Your account does not have administrator permissions.'}
      </p>
      <button
        type="button"
        className="btn btn--secondary btn--full"
        onClick={() => navigate(ROUTES.account)}
      >
        {vi ? 'Về tài khoản của tôi' : 'Back to my account'}
      </button>
    </AuthLayout>
  )
}
