import type { Locale } from '@/platform/i18n/messages.ts'

export interface QuotaOfferMessage {
  label: { vi: string; en: string }
  actionPath?: string
}

function parseQuotaOffers(value: unknown): QuotaOfferMessage[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(offer => {
    if (typeof offer?.label?.vi !== 'string' || typeof offer?.label?.en !== 'string') return []
    const path = offer.actionPath
    if (offer.kind === 'request_admin') return [{ label: offer.label }]
    if (
      path === '/contact' ||
      (typeof path === 'string' &&
        (path.startsWith('/account/billing?') ||
          /^\/orgs\/[A-Za-z0-9._:-]+\/billing(?:\?|$)/.test(path)))
    ) {
      return [{ label: offer.label, actionPath: path }]
    }
    return []
  })
}

export class AppApiError extends Error {
  readonly status: number
  readonly code: string
  readonly requestId?: string
  readonly retryAfterSeconds?: number
  readonly quotaOffers: QuotaOfferMessage[]

  constructor(
    status: number,
    code: string,
    message: string,
    requestId?: string,
    retryAfterSeconds?: number,
    offers?: unknown,
  ) {
    super(message)
    this.name = 'AppApiError'
    this.status = status
    this.code = code
    this.requestId = requestId
    this.retryAfterSeconds = retryAfterSeconds
    this.quotaOffers = code === 'quota_exceeded' || code === 'feature_not_in_plan' ? parseQuotaOffers(offers) : []
  }
}

export function isApiError(error: unknown): error is AppApiError {
  return error instanceof AppApiError
}

export function isStepUpError(error: unknown): boolean {
  return (
    error instanceof AppApiError &&
    error.status === 403 &&
    (error.code === 'step_up_required' || error.code === 'password_step_up_required')
  )
}

export function isPasswordStepUpError(error: unknown): boolean {
  return (
    error instanceof AppApiError &&
    error.status === 403 &&
    error.code === 'password_step_up_required'
  )
}

export function isUnauthenticatedError(error: unknown): boolean {
  return error instanceof AppApiError && error.status === 401
}

export function isRecoveryRestrictedError(error: unknown): boolean {
  return (
    error instanceof AppApiError &&
    error.status === 403 &&
    error.code === 'recovery_restricted'
  )
}

export function isExpiredActionError(error: unknown): boolean {
  return (
    error instanceof AppApiError &&
    (error.status === 410 || error.code === 'invalid_action' || error.code === 'invalid_enrollment')
  )
}

const VI_CODE_MESSAGES: Record<string, string> = {
  invalid_credentials: 'Thông tin xác thực chưa đúng. Vui lòng kiểm tra và thử lại.',
  unauthenticated: 'Phiên đăng nhập đã kết thúc. Vui lòng đăng nhập lại để tiếp tục.',
  invalid_browser: 'Thao tác này cần thực hiện trên đúng trình duyệt đã bắt đầu. Hãy tải lại trang và thử lại.',
  account_unavailable: 'Tài khoản hiện không khả dụng hoặc chưa hoàn tất xác minh email.',
  invalid_input: 'Một số thông tin nhập vào chưa hợp lệ. Vui lòng kiểm tra lại.',
  invalid_origin: 'Yêu cầu không đến từ đúng địa chỉ trang hợp lệ.',
  invalid_redirect: 'Địa chỉ quay lại phải là đường dẫn HTTP hoặc HTTPS chính xác.',
  invalid_scope: 'Quyền danh tính (openid) là bắt buộc cho mọi ứng dụng.',
  invalid_consent: 'Quyền giữ trạng thái đăng nhập lâu dài bắt buộc phải hỏi ý kiến người dùng.',
  invalid_client: 'Ứng dụng không tồn tại hoặc cấu hình đã thay đổi. Hãy bắt đầu đăng nhập lại.',
  portal_client: 'Ứng dụng cổng quản lý nội bộ chỉ có thể thay đổi qua công cụ vận hành máy chủ.',
  forbidden: 'Bạn không có quyền thực hiện thao tác này.',
  step_up_required: 'Vui lòng xác nhận lại danh tính (bao gồm xác thực hai lớp) trước khi tiếp tục.',
  password_step_up_required: 'Thao tác này yêu cầu bạn xác nhận lại bằng email, mật khẩu và xác thực hai lớp.',
  recovery_restricted: 'Bạn đang ở phiên khôi phục giới hạn. Hãy cài đặt ứng dụng xác thực mới trước khi tiếp tục.',
  password_required: 'Thao tác này yêu cầu tài khoản của bạn đã có mật khẩu riêng.',
  recovery_password_required: 'Hãy đăng nhập bằng mật khẩu vừa đặt lại và cài đặt ứng dụng xác thực mới để hoàn tất khôi phục.',
  registration_unavailable: 'Tài khoản mới không thể tự đăng ký qua Google. Hãy đăng nhập tài khoản hiện có rồi liên kết Google trong phần bảo mật.',
  independent_review: 'Yêu cầu khôi phục cần được một quản trị viên bảo mật khác độc lập rà soát.',
  reauthentication_required: 'Phiên đăng nhập vừa rồi đã quá thời gian quy định. Hãy quay lại ứng dụng và đăng nhập lại.',
  mfa_required: 'Ứng dụng này yêu cầu hoàn tất xác thực hai lớp trước khi tiếp tục.',
  invalid_csrf: 'Phiên làm việc của trang đã hết hạn. Hãy thử lại thao tác vừa rồi.',
  not_found: 'Không tìm thấy mục bạn đang yêu cầu.',
  conflict: 'Dữ liệu vừa được cập nhật ở nơi khác. Hãy tải lại trang trước khi thử lại.',
  account_changed: 'Tài khoản đang đăng nhập đã thay đổi. Hãy mở lại trang ứng dụng bằng tài khoản ban đầu.',
  interaction_conflict: 'Trạng thái đăng nhập vừa thay đổi. Trang đang được cập nhật lại.',
  invalid_step: 'Bước xác thực đã thay đổi. Hãy tải lại trang để tiếp tục đúng bước hiện tại.',
  account_exists: 'Đã có tài khoản sử dụng địa chỉ email này.',
  email_unavailable: 'Địa chỉ email này hiện không thể sử dụng.',
  client_conflict: 'Mã ứng dụng này đã tồn tại hoặc không còn khớp.',
  last_security_admin: 'Không thể gỡ quyền hoặc tạm khóa quản trị viên bảo mật cuối cùng đang hoạt động.',
  last_super_admin: 'Không thể gỡ quyền hoặc tạm khóa Quản trị tối cao (Super Admin) cuối cùng đang hoạt động.',
  factor_required: 'Tài khoản quản trị cần giữ lại ít nhất một phương thức xác thực hai lớp khả dụng trước khi gỡ phương thức này.',
  recovery_pending: 'Thành viên này đã có một yêu cầu khôi phục đang chờ xử lý.',
  recovery_changed: 'Thông tin bảo mật của tài khoản đã thay đổi sau khi mở yêu cầu khôi phục. Hãy hủy và tạo yêu cầu mới.',
  recovery_unavailable: 'Yêu cầu khôi phục chưa đủ điều kiện hoặc đã hết thời hạn xử lý.',
  review_expired: 'Phê duyệt trước đó không còn hiệu lực. Hãy hủy và tạo lại yêu cầu khôi phục.',
  verification_unavailable: 'Chỉ có thể gửi xác minh email cho tài khoản đang hoạt động và chưa xác minh địa chỉ email.',
  google_link_required: 'Đã có tài khoản dùng email này. Hãy đăng nhập bằng email và mật khẩu rồi liên kết Google trong phần bảo mật.',
  google_link_conflict: 'Tài khoản Google này đã được liên kết với tài khoản khác hoặc không thể liên kết lúc này.',
  google_identity_invalid: 'Cần dùng tài khoản Google đã xác minh địa chỉ email.',
  google_login_failed: 'Không thể xác nhận đăng nhập Google lúc này. Vui lòng thử lại.',
  google_reauthentication_required: 'Google chưa xác nhận được phiên đăng nhập gần đây. Hãy đăng nhập lại bằng Google hoặc dùng mật khẩu cục bộ.',
  google_not_configured: 'Đăng nhập bằng Google hiện chưa được bật trên hệ thống.',
  google_unavailable: 'Kết nối tới Google đang tạm gián đoạn. Vui lòng thử lại sau ít phút.',
  invalid_action: 'Liên kết hoặc phiên thao tác này không hợp lệ hoặc đã hết hạn.',
  invalid_enrollment: 'Phiên cài đặt ứng dụng xác thực đã hết hạn hoặc nhập sai quá số lần cho phép. Hãy tạo mã QR mới.',
  body_too_large: 'Dữ liệu gửi lên vượt quá kích thước cho phép.',
  webauthn_disabled: 'Xác thực bằng khóa bảo mật hiện chưa được bật trên hệ thống.',
  audit_integrity: 'Không thể đọc bản ghi nhật ký lúc này. Vui lòng thử lại sau.',
  ai_disabled: 'Trợ lý AI hiện đang tạm tắt hoặc chưa cấu hình kết nối.',
  ai_not_configured: 'Chưa cấu hình Endpoint URL hoặc Model cho Trợ lý AI.',
  ai_blocked: 'Quyền sử dụng Trợ lý AI của phiên/tài khoản này đang bị tạm khóa.',
  ai_quota_exceeded: 'Bạn đã dùng hết hạn mức token AI trong ngày. Đăng nhập để tăng hạn mức hoặc thử lại vào ngày mai.',
  ai_upstream_error: 'Không thể kết nối tới máy chủ AI lúc này. Vui lòng thử lại sau.',
}

const EN_CODE_MESSAGES: Record<string, string> = {
  invalid_credentials: 'The credentials could not be verified. Please check and try again.',
  invalid_csrf: 'Your page session has expired. Please try your action again.',
  invalid_enrollment: 'This authenticator setup has expired or reached its attempt limit. Generate a new QR code to continue.',
  password_step_up_required: 'For your security, sign in again with your email, password, and two-factor authentication before continuing.',
  factor_required: 'At least one usable two-factor method must remain active on this account before removing this one.',
  last_security_admin: 'The last active security administrator cannot be removed or suspended.',
  last_super_admin: 'The last active super administrator cannot be removed or suspended.',
  google_reauthentication_required: 'Google could not confirm a recent sign-in. Sign in again with Google or use your local password.',
  webauthn_disabled: 'Security key verification is currently disabled on this system.',
}

export function errorSummary(
  error: unknown,
  locale: Locale = 'vi',
): { message: string; requestId?: string; quotaOffers?: QuotaOfferMessage[] } {
  const vi = locale === 'vi'
  if (error instanceof AppApiError) {
    if (error.code === 'quota_exceeded' || error.code === 'feature_not_in_plan') {
      const message = error.code === 'quota_exceeded'
        ? 'Hạn mức còn lại không đủ cho thao tác này.'
        : 'Gói hiện tại chưa bao gồm tính năng này.'
      return { message: vi ? message : error.message, requestId: error.requestId, quotaOffers: error.quotaOffers }
    }
    if (error.code === 'rate_limited' || error.status === 429) {
      const wait = error.retryAfterSeconds
      return {
        message: vi
          ? wait
            ? `Bạn thao tác quá nhanh. Vui lòng đợi khoảng ${wait} giây rồi thử lại.`
            : 'Bạn đã thao tác quá nhiều lần. Vui lòng đợi một phút rồi thử lại.'
          : wait
            ? `Too many attempts. Please wait about ${wait} seconds and try again.`
            : 'Too many attempts. Please wait a minute and try again.',
        requestId: error.requestId,
      }
    }
    if (error.code === 'busy' || error.code === 'unavailable' || error.status === 503) {
      if (error.code === 'google_not_configured' || error.code === 'google_unavailable') {
        return {
          message: vi ? VI_CODE_MESSAGES[error.code] : error.message,
          requestId: error.requestId,
        }
      }
      const wait = error.retryAfterSeconds
      return {
        message: vi
          ? wait
            ? `Hệ thống đang tạm bận. Vui lòng thử lại sau ${wait} giây.`
            : 'Hệ thống đang tạm bận hoặc bảo trì. Vui lòng thử lại sau ít phút.'
          : wait
            ? `The service is temporarily unavailable. Please try again in ${wait} seconds.`
            : 'The service is temporarily unavailable. Please try again in a few moments.',
        requestId: error.requestId,
      }
    }

    if (vi && VI_CODE_MESSAGES[error.code]) {
      return { message: VI_CODE_MESSAGES[error.code], requestId: error.requestId }
    }
    if (!vi && EN_CODE_MESSAGES[error.code]) {
      return { message: EN_CODE_MESSAGES[error.code], requestId: error.requestId }
    }
    return { message: error.message, requestId: error.requestId }
  }
  return {
    message: vi
      ? 'Không thể kết nối tới máy chủ. Hãy kiểm tra đường truyền mạng và thử lại.'
      : 'Could not reach the server. Check your connection and try again.',
  }
}
