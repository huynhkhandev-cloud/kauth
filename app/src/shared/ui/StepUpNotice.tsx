import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { rememberPortalView } from '@/platform/session/return-view.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { portalSignInUrl, type PortalDestination } from '@/platform/session/session.api.ts'

interface StepUpNoticeProps {
  destination: PortalDestination
  requirePassword?: boolean
  message?: string
}

export function StepUpNotice({
  destination,
  requirePassword = false,
  message,
}: StepUpNoticeProps) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()

  const body =
    message ??
    (requirePassword
      ? vi
        ? 'Để thực hiện thay đổi quan trọng này, vui lòng xác minh lại bằng email, mật khẩu và xác thực hai lớp (không dùng đăng nhập Google).'
        : 'For your security, please verify again using your email, password, and two-factor authentication (rather than Google) before completing this change.'
      : vi
        ? 'Để bảo vệ tài khoản của bạn, vui lòng xác nhận lại danh tính và xác thực hai lớp trước khi thực hiện thay đổi này.'
        : 'For your security, please confirm your identity and two-factor authentication again before completing this change.')

  return (
    <div className="callout callout--warning" role="alert">
      <div className="callout-row">
        <div>
          <div className="callout-title">
            {requirePassword
              ? vi
                ? 'Cần xác nhận lại bằng mật khẩu & 2 lớp'
                : 'Confirm with password & two-factor authentication'
              : vi
                ? 'Xác nhận đúng là bạn'
                : "Confirm it's you"}
          </div>
          <p>{body}</p>
        </div>
        <a className="btn btn--primary btn--sm" onClick={() => rememberPortalView(destination,session?.user.id)} href={portalSignInUrl(destination, true)}>
          {vi ? 'Xác minh ngay' : 'Verify identity'}
        </a>
      </div>
    </div>
  )
}
