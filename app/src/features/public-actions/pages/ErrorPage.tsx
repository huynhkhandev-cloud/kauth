import { AuthLayout } from '@/app/layouts/AuthLayout.tsx'
import { ROUTES } from '@/app/routes.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'

interface ErrorPageProps {
  notFound?: boolean
  title?: string
  message?: string
  requestId?: string
}

const SAFE_REQUEST_ID = /^[A-Za-z0-9_.:-]{1,128}$/

const REASON_MESSAGES: Record<string, { vi: string; en: string }> = {
  expired: {
    vi: 'Phiên đăng nhập hoặc liên kết vừa mở đã hết hạn. Hãy quay lại ứng dụng và thử đăng nhập lại.',
    en: 'This sign-in request or link has expired. Return to your application and start sign-in again.',
  },
  access_denied: {
    vi: 'Yêu cầu đăng nhập đã bị hủy hoặc từ chối. Bạn có thể thử lại bất cứ lúc nào.',
    en: 'The sign-in request was cancelled or declined. You can try again anytime.',
  },
  unavailable: {
    vi: 'Dịch vụ đăng nhập đang tạm bận hoặc bảo trì. Vui lòng đợi ít phút rồi thử lại.',
    en: 'The sign-in service is temporarily unavailable. Please wait a moment and try again.',
  },
  invalid_request: {
    vi: 'Yêu cầu đăng nhập từ ứng dụng không hợp lệ hoặc đã thay đổi. Hãy mở lại từ ứng dụng ban đầu.',
    en: 'The sign-in request could not be processed. Please start again from your application.',
  },
  login_failed: {
    vi: 'Không thể hoàn tất bước đăng nhập. Vui lòng thử đăng nhập lại từ đầu.',
    en: 'Sign-in could not be completed. Please start again.',
  },
}

export function ErrorPage({ notFound = false, title, message, requestId }: ErrorPageProps) {
  const { locale, t } = useI18n()
  const { location } = useRouter()

  const params = new URLSearchParams(location.search)
  const reasonKey = params.get('reason') ?? ''
  const reasonCopy = !notFound && reasonKey ? REASON_MESSAGES[reasonKey] : undefined
  const rawQueryRef = params.get('requestId') ?? ''
  const resolvedRequestId =
    requestId ?? (SAFE_REQUEST_ID.test(rawQueryRef) ? rawQueryRef : undefined)

  const resolvedTitle = title ?? (notFound ? t('notFoundTitle') : t('errorDefaultTitle'))
  const resolvedMessage =
    message ??
    (notFound
      ? t('notFoundSub')
      : reasonCopy
        ? locale === 'vi'
          ? reasonCopy.vi
          : reasonCopy.en
        : t('errorDefaultSub'))

  return (
    <AuthLayout footer={<Link to={ROUTES.home}>{t('backHome')}</Link>}>
      <h1 className="auth-title">{resolvedTitle}</h1>
      <p className="auth-subtitle">{resolvedMessage}</p>
      {resolvedRequestId && <Alert tone="info" requestId={resolvedRequestId} />}
      <Link className="btn btn--primary btn--full" to={ROUTES.login}>
        {t('backToSignIn')}
      </Link>
    </AuthLayout>
  )
}
