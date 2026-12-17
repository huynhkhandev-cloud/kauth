import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
  isUnauthenticatedError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { portalSignInUrl, type PortalDestination } from '@/platform/session/session.api.ts'
import { rememberPortalView } from '@/platform/session/return-view.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from './Alert.tsx'
import { StepUpNotice } from './StepUpNotice.tsx'

export function RequestState({
  error,
  pending,
  retry,
  destination,
}: {
  error?: unknown
  pending?: boolean
  retry?: () => void
  destination?: PortalDestination
}) {
  const { locale } = useI18n()
  const { session } = useSession()
  if (error && destination && isStepUpError(error))
    return <StepUpNotice destination={destination} requirePassword={isPasswordStepUpError(error)} />
  if (destination && isUnauthenticatedError(error))
    return (
      <Alert tone="warning" {...errorSummary(error, locale)}>
        <a
          className="btn btn--primary btn--sm"
          href={portalSignInUrl(destination)}
          onClick={() => rememberPortalView(destination, session?.user.id)}
        >
          {locale === 'vi' ? 'Đăng nhập lại' : 'Sign in again'}
        </a>
      </Alert>
    )
  if (error)
    return (
      <Alert tone="danger" {...errorSummary(error, locale)}>
        {retry && (
          <button type="button" className="btn btn--secondary btn--sm" onClick={retry}>
            {locale === 'vi' ? 'Thử lại' : 'Retry'}
          </button>
        )}
      </Alert>
    )
  return pending ? <p role="status">{locale === 'vi' ? 'Đang tải…' : 'Loading…'}</p> : null
}
