import type { Role } from '@/platform/http/types.ts'
import type { Locale } from '@/platform/i18n/messages.ts'

export function formatDateTime(value: string | undefined, locale: Locale = 'vi'): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function formatShortDate(value: string | undefined, locale: Locale = 'vi'): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date)
}

export function formatShortTime(value: string | undefined, locale: Locale = 'vi'): string {
  if (!value) return ''
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date)
}

export function formatUtcTimestamp(value: string | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return date.toISOString().replace('T', ' ').slice(0, 19)
}

export function formatDurationSeconds(seconds: number, locale: Locale = 'vi'): string {
  const vi = locale === 'vi'
  if (seconds <= 0) return vi ? 'vừa xong' : 'just now'
  if (seconds < 60) return vi ? `${seconds} giây` : `${seconds}s`
  const mins = Math.floor(seconds / 60)
  if (mins < 60) return vi ? `${mins} phút` : `${mins}m`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return vi ? `${hours} giờ` : `${hours}h`
  const days = Math.floor(hours / 24)
  return vi ? `${days} ngày` : `${days}d`
}

export function formatRelativeTime(value: string | undefined, locale: Locale = 'vi'): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const vi = locale === 'vi'
  const diffSec = Math.floor((Date.now() - date.getTime()) / 1000)
  if (diffSec < 45) return vi ? 'Vừa xong' : 'Just now'
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60)
    return vi ? `${mins} phút trước` : `${mins}m ago`
  }
  if (diffSec < 86400) {
    const hours = Math.floor(diffSec / 3600)
    return vi ? `${hours} giờ trước` : `${hours}h ago`
  }
  const days = Math.floor(diffSec / 86400)
  return vi ? `${days} ngày trước` : `${days}d ago`
}

export function formatTimeRemaining(value: string | undefined, locale: Locale = 'vi'): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const vi = locale === 'vi'
  const diffSec = Math.floor((date.getTime() - Date.now()) / 1000)
  if (diffSec <= 0) return vi ? 'Đã hết hạn' : 'Expired'
  if (diffSec < 60) return vi ? 'Còn dưới 1 phút' : '<1m left'
  if (diffSec < 3600) {
    const mins = Math.floor(diffSec / 60)
    return vi ? `Còn ${mins} phút` : `${mins}m left`
  }
  if (diffSec < 86400) {
    const hours = Math.floor(diffSec / 3600)
    return vi ? `Còn ${hours} giờ` : `${hours}h left`
  }
  const days = Math.floor(diffSec / 86400)
  return vi ? `Còn ${days} ngày` : `${days}d left`
}

export interface ParsedUserAgent {
  browser: string
  browserVersion: string | null
  os: string | null
  deviceKind: 'desktop' | 'mobile' | 'tablet'
  label: string
}

export function parseUserAgent(ua: string, locale: Locale = 'vi'): ParsedUserAgent {
  const vi = locale === 'vi'
  const trimmed = ua.trim()
  if (!trimmed) {
    const fallback = vi ? 'Trình duyệt web' : 'Web browser'
    return { browser: fallback, browserVersion: null, os: null, deviceKind: 'desktop', label: fallback }
  }

  let browser = vi ? 'Trình duyệt' : 'Browser'
  let browserVersion: string | null = null
  const edgeMatch = trimmed.match(/Edg(?:A|iOS)?\/(\d+)/)
  const operaMatch = trimmed.match(/(?:OPR|Opera)\/(\d+)/)
  const firefoxMatch = trimmed.match(/(?:Firefox|FxiOS)\/(\d+)/)
  const chromeMatch = trimmed.match(/(?:Chrome|CriOS)\/(\d+)/)
  const safariMatch = trimmed.match(/Version\/(\d+)(?:\.\d+)?.*Safari\//)

  if (edgeMatch) {
    browser = 'Microsoft Edge'
    browserVersion = edgeMatch[1]
  } else if (operaMatch) {
    browser = 'Opera'
    browserVersion = operaMatch[1]
  } else if (firefoxMatch) {
    browser = 'Firefox'
    browserVersion = firefoxMatch[1]
  } else if (chromeMatch && !/Chromium\//.test(trimmed)) {
    browser = 'Chrome'
    browserVersion = chromeMatch[1]
  } else if (/Safari\//.test(trimmed) && !/Chrome\/|CriOS\//.test(trimmed)) {
    browser = 'Safari'
    browserVersion = safariMatch?.[1] ?? null
  } else if (/Chromium\/(\d+)/.test(trimmed)) {
    browser = 'Chromium'
    browserVersion = trimmed.match(/Chromium\/(\d+)/)?.[1] ?? null
  }

  let os: string | null = null
  let deviceKind: 'desktop' | 'mobile' | 'tablet' = 'desktop'

  if (/iPad/.test(trimmed)) {
    os = 'iPadOS'
    deviceKind = 'tablet'
  } else if (/iPhone|iPod/.test(trimmed)) {
    os = 'iOS'
    deviceKind = 'mobile'
  } else if (/Android/.test(trimmed)) {
    os = 'Android'
    deviceKind = /Mobile/.test(trimmed) ? 'mobile' : 'tablet'
  } else if (/CrOS/.test(trimmed)) {
    os = 'ChromeOS'
    deviceKind = 'desktop'
  } else if (/Mac OS X|Macintosh/.test(trimmed)) {
    os = 'macOS'
    deviceKind = 'desktop'
  } else if (/Windows/.test(trimmed)) {
    os = 'Windows'
    deviceKind = 'desktop'
  } else if (/Linux/.test(trimmed)) {
    os = 'Linux'
    deviceKind = 'desktop'
  }

  const label = os ? (vi ? `${browser} trên ${os}` : `${browser} on ${os}`) : browser
  return { browser, browserVersion, os, deviceKind, label }
}

export function formatInitials(name: string, email: string): string {
  const source = name.trim() || email.trim()
  const parts = source.split(/[\s@._-]+/).filter(Boolean)
  if (parts.length >= 2) {
    return `${parts[0][0]}${parts[1][0]}`.toUpperCase()
  }
  return source.slice(0, 2).toUpperCase() || '?'
}

export function describeUserAgent(ua: string, locale: Locale = 'vi'): string {
  return parseUserAgent(ua, locale).label
}

const ROLE_LABELS_EN: Record<Role, string> = {
  user: 'Member',
  support: 'Support',
  client_admin: 'App admin',
  security_admin: 'Security admin',
  super_admin: 'Super admin',
  finance_reviewer: 'Finance reviewer', finance_approver: 'Finance approver', finance_operator: 'Finance operator', marketing_admin: 'Marketing admin', settings_admin: 'Settings admin',
}

const ROLE_LABELS_VI: Record<Role, string> = {
  user: 'Thành viên',
  support: 'Hỗ trợ',
  client_admin: 'Quản trị ứng dụng',
  security_admin: 'Quản trị bảo mật',
  super_admin: 'Quản trị tối cao',
  finance_reviewer: 'Tra soát tài chính', finance_approver: 'Duyệt tài chính', finance_operator: 'Vận hành tài chính', marketing_admin: 'Quản trị tiếp thị', settings_admin: 'Quản trị cấu hình',
}

export function formatRole(role: Role, locale: Locale = 'vi'): string {
  return locale === 'vi' ? ROLE_LABELS_VI[role] : ROLE_LABELS_EN[role]
}

const SCOPE_COPY_EN: Record<string, { title: string; detail: string }> = {
  openid: {
    title: 'Confirm your identity',
    detail: 'Verify who you are and your sign-in status.',
  },
  profile: {
    title: 'View your profile',
    detail: 'Read your display name.',
  },
  email: {
    title: 'View your email address',
    detail: 'Read your email address and verification status.',
  },
  offline_access: {
    title: 'Keep you signed in',
    detail: 'Keep your session active smoothly while you use this application.',
  },
}

const SCOPE_COPY_VI: Record<string, { title: string; detail: string }> = {
  openid: {
    title: 'Xác nhận danh tính của bạn',
    detail: 'Biết bạn đã đăng nhập và hoàn tất xác thực an toàn.',
  },
  profile: {
    title: 'Xem tên hiển thị',
    detail: 'Đọc tên hồ sơ của bạn để hiển thị trong ứng dụng.',
  },
  email: {
    title: 'Xem địa chỉ email',
    detail: 'Đọc địa chỉ email đã xác nhận của tài khoản.',
  },
  offline_access: {
    title: 'Duy trì trạng thái đăng nhập',
    detail: 'Giữ bạn đăng nhập liên tục trong lúc làm việc mà không phải nhập lại mật khẩu.',
  },
}

export function describeScope(
  scope: string,
  locale: Locale = 'vi',
): { title: string; detail: string } {
  const map = locale === 'vi' ? SCOPE_COPY_VI : SCOPE_COPY_EN
  return (
    map[scope] ?? {
      title: scope,
      detail: locale === 'vi' ? 'Quyền truy cập do ứng dụng yêu cầu.' : 'Application-requested permission.',
    }
  )
}

const AUDIT_LABELS_EN: Record<string, string> = {
  'authentication.password_verified': 'Password verified',
  'authentication.password_failed': 'Password sign-in failed',
  'authentication.google_verified': 'Google sign-in verified',
  'authentication.google_failed': 'Google sign-in failed',
  'authentication.mfa_verified': 'Two-factor authentication verified',
  'authentication.mfa_failed': 'Two-factor authentication failed',
  'authentication.recovery_failed': 'Recovery code failed',
  'authentication.completed': 'Sign-in completed',
  'authentication.cancelled': 'Sign-in cancelled',
  'portal.signed_in': 'Signed in to account portal',
  'portal.step_up_completed': 'Identity re-verified',
  'portal.signed_out': 'Signed out',
  'portal.callback_failed': 'Sign-in callback failed',
  'account.invited': 'Member invited',
  'account.invitation_accepted': 'Invitation accepted',
  'account.password_reset': 'Password reset',
  'account.password_reset_requested': 'Password reset requested',
  'account.password_changed': 'Password changed',
  'account.email_verification_requested': 'Email verification sent',
  'account.email_change_requested': 'Email change requested',
  'account.email_change': 'Email address changed',
  'account.email_verify': 'Email address verified',
  'account.profile_updated': 'Profile updated',
  'account.factor_changed': 'Authentication method updated',
  'account.session_revoked': 'Device signed out',
  'account.sessions_revoked': 'All devices signed out',
  'account.google_registered': 'Account created with Google',
  'account.google_linked': 'Google account connected',
  'account.google_unlinked': 'Google account disconnected',
  'mfa.enrollment_started': 'Authenticator setup started',
  'mfa.factor_enrolled': 'Authenticator app turned on',
  'mfa.factor_replaced': 'Authenticator app replaced',
  'mfa.webauthn_enrolled': 'Security key added',
  'admin.account_active': 'Account reactivated',
  'admin.account_suspended': 'Account suspended',
  'admin.role_assigned': 'Role assigned',
  'admin.role_revoked': 'Role removed',
  'admin.invitation_revoked': 'Invitation revoked',
  'recovery.requested': 'Account recovery requested',
  'recovery.reviewed': 'Account recovery approved',
  'recovery.cancelled': 'Account recovery cancelled',
  'recovery.invalidated': 'Pending recovery invalidated',
  'recovery.completed': 'Account recovery completed',
  'client.created': 'Application registered',
  'client.updated': 'Application settings updated',
  'client.active': 'Application enabled',
  'client.disabled': 'Application disabled',
  'client.secret_rotated': 'Application secret rotated',
  'client.user_revoked': 'User SSO access revoked',
  'client.grants_revoked': 'All SSO users signed out',
  'oidc.grant_revoked': 'Application access revoked',
  'authorization.rejected': 'Access denied',
  'operator.restore_started': 'System restore started',
  'operator.restore_completed': 'System restore completed',
  'operator.restore_reconciled': 'System restore reconciled',
  'operator.identity_imported': 'Accounts imported',
  'operator.portal_secret_rotated': 'Portal secret rotated',
  'mcp.token_created': 'MCP access token issued',
  'mcp.token_revoked': 'MCP access token revoked',
  'mcp.tool_called': 'MCP tool executed',
  'mcp.oauth_authorized': 'MCP OAuth client authorized',
  'mcp.oauth_denied': 'MCP OAuth client denied',
  'recovery.emergency_completed': 'Emergency 2FA recovery completed (Super Admin)',
  'telegram.config_updated': 'Telegram Super Admin Bot updated',
  'telegram.secret_rotated': 'Telegram webhook secret rotated',
  'telegram.command_executed': 'Telegram Super Admin command executed',
  'telegram.unauthorized_access': 'Unauthorized Telegram bot access blocked',
}

const AUDIT_LABELS_VI: Record<string, string> = {
  'authentication.password_verified': 'Xác nhận mật khẩu thành công',
  'authentication.password_failed': 'Sai mật khẩu khi đăng nhập',
  'authentication.google_verified': 'Đăng nhập bằng Google thành công',
  'authentication.google_failed': 'Đăng nhập bằng Google thất bại',
  'authentication.mfa_verified': 'Xác thực hai lớp thành công',
  'authentication.mfa_failed': 'Xác thực hai lớp thất bại',
  'authentication.recovery_failed': 'Nhập sai mã dự phòng',
  'authentication.completed': 'Hoàn tất đăng nhập',
  'authentication.cancelled': 'Đã hủy đăng nhập',
  'portal.signed_in': 'Đã vào trang Tài khoản',
  'portal.step_up_completed': 'Đã xác nhận lại danh tính',
  'portal.signed_out': 'Đã đăng xuất',
  'portal.callback_failed': 'Không thể hoàn tất quay lại trang',
  'account.invited': 'Đã gửi lời mời thành viên',
  'account.invitation_accepted': 'Thành viên đã kích hoạt tài khoản',
  'account.password_reset': 'Đã đặt lại mật khẩu',
  'account.password_reset_requested': 'Đã gửi liên kết đặt lại mật khẩu',
  'account.password_changed': 'Đã đổi mật khẩu',
  'account.email_verification_requested': 'Đã gửi thư xác minh email',
  'account.email_change_requested': 'Yêu cầu đổi địa chỉ email',
  'account.email_change': 'Đã cập nhật địa chỉ email',
  'account.email_verify': 'Đã xác minh địa chỉ email',
  'account.profile_updated': 'Đã cập nhật hồ sơ',
  'account.factor_changed': 'Đã thay đổi phương thức bảo mật',
  'account.session_revoked': 'Đã đăng xuất một thiết bị',
  'account.sessions_revoked': 'Đã đăng xuất toàn bộ thiết bị',
  'account.google_registered': 'Tạo tài khoản mới qua Google',
  'account.google_linked': 'Đã liên kết tài khoản Google',
  'account.google_unlinked': 'Đã hủy liên kết Google',
  'mfa.enrollment_started': 'Bắt đầu cài ứng dụng xác thực',
  'mfa.factor_enrolled': 'Đã bật ứng dụng xác thực',
  'mfa.factor_replaced': 'Đã thay ứng dụng xác thực mới',
  'mfa.webauthn_enrolled': 'Đã thêm khóa bảo mật',
  'admin.account_active': 'Đã mở lại tài khoản',
  'admin.account_suspended': 'Đã tạm khóa tài khoản',
  'admin.role_assigned': 'Đã cấp vai trò',
  'admin.role_revoked': 'Đã gỡ vai trò',
  'admin.invitation_revoked': 'Đã thu hồi lời mời',
  'recovery.requested': 'Tạo yêu cầu khôi phục tài khoản',
  'recovery.reviewed': 'Duyệt yêu cầu khôi phục',
  'recovery.cancelled': 'Hủy yêu cầu khôi phục',
  'recovery.invalidated': 'Tự động hủy yêu cầu khôi phục cũ',
  'recovery.completed': 'Hoàn tất khôi phục tài khoản',
  'client.created': 'Đăng ký ứng dụng mới',
  'client.updated': 'Cập nhật cấu hình ứng dụng',
  'client.active': 'Đã bật lại ứng dụng',
  'client.disabled': 'Đã tắt ứng dụng',
  'client.secret_rotated': 'Đã tạo lại mã bí mật ứng dụng',
  'client.user_revoked': 'Đã thu hồi quyền SSO của người dùng',
  'client.grants_revoked': 'Đã thu hồi toàn bộ người dùng SSO',
  'oidc.grant_revoked': 'Đã thu hồi quyền truy cập ứng dụng',
  'authorization.rejected': 'Từ chối quyền truy cập',
  'operator.restore_started': 'Bắt đầu khôi phục dữ liệu hệ thống',
  'operator.restore_completed': 'Hoàn tất khôi phục dữ liệu hệ thống',
  'operator.restore_reconciled': 'Đối soát khôi phục hệ thống',
  'operator.identity_imported': 'Nhập danh sách tài khoản',
  'operator.portal_secret_rotated': 'Đổi mã bí mật cổng tài khoản',
  'mcp.token_created': 'Đã cấp MCP Access Token',
  'mcp.token_revoked': 'Đã thu hồi MCP Access Token',
  'mcp.tool_called': 'Đã gọi công cụ MCP',
  'mcp.oauth_authorized': 'Đã phê duyệt kết nối MCP OAuth',
  'mcp.oauth_denied': 'Đã từ chối kết nối MCP OAuth',
  'recovery.emergency_completed': 'Hoàn tất khôi phục 2FA khẩn cấp (Super Admin)',
  'telegram.config_updated': 'Đã cập nhật cấu hình Telegram Super Admin Bot',
  'telegram.secret_rotated': 'Đã xoay khóa bí mật Webhook Telegram',
  'telegram.command_executed': 'Đã thực thi lệnh Telegram Super Admin',
  'telegram.unauthorized_access': 'Chặn truy cập trái phép vào Bot Telegram',
}

export function formatAuditAction(action: string, locale: Locale = 'vi'): string {
  return (locale === 'vi' ? AUDIT_LABELS_VI[action] : AUDIT_LABELS_EN[action]) ?? action
}

export function formatAuditMetadata(
  metadata: Record<string, string | number | boolean> | undefined,
  locale: Locale = 'vi',
): string[] {
  if (!metadata) return []
  const vi = locale === 'vi'
  const entries: string[] = []
  const labels: Record<string, string> = vi
    ? {
        reason: 'Lý do',
        clientId: 'Ứng dụng',
        method: 'Phương thức',
        role: 'Vai trò',
        count: 'Số lần',
        version: 'Phiên bản',
        manifestId: 'Lô nhập',
        invitationId: 'Lời mời',
      }
    : {
        reason: 'Reason',
        clientId: 'App',
        method: 'Method',
        role: 'Role',
        count: 'Count',
        version: 'Version',
        manifestId: 'Batch',
        invitationId: 'Invitation',
      }

  for (const [key, val] of Object.entries(metadata)) {
    const label = labels[key] ?? key
    entries.push(`${label}: ${String(val)}`)
  }
  return entries
}
