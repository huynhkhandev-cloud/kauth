import type { Locale } from '@/platform/i18n/messages.ts'

const UTF8 = new TextEncoder()
// Under the Unicode flag a valid surrogate pair is one code point outside this range.
const UNPAIRED_SURROGATE = /[\uD800-\uDFFF]/u

export function hasUnpairedSurrogate(value: string): boolean {
  return UNPAIRED_SURROGATE.test(value)
}

export function validateDisplayName(name: string, locale: Locale = 'vi'): string | null {
  const vi = locale === 'vi'
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > 100) {
    return vi ? 'Tên hiển thị cần có từ 1 đến 100 ký tự.' : 'Display name must be between 1 and 100 characters.'
  }
  if (hasUnpairedSurrogate(trimmed)) {
    return vi ? 'Tên hiển thị chứa ký tự không hợp lệ.' : 'Enter a valid display name.'
  }
  return null
}

/**
 * Matches api/src/common/validation.ts mailboxSchema:
 * ASCII email with local part <= 64 bytes and domain labels <= 63 bytes ending in letter/digit.
 */
export function validateMailbox(email: string, locale: Locale = 'vi'): string | null {
  const vi = locale === 'vi'
  const trimmed = email.trim()
  const at = trimmed.indexOf('@')
  if (
    !trimmed ||
    trimmed.length > 254 ||
    at <= 0 ||
    at > 64 ||
    trimmed.indexOf('@', at + 1) !== -1 ||
    !/^[\x21-\x7E]+$/.test(trimmed)
  ) {
    return vi ? 'Vui lòng nhập địa chỉ email hợp lệ.' : 'Enter a valid email address.'
  }
  const domain = trimmed.slice(at + 1)
  const labels = domain.split('.')
  if (
    labels.length < 2 ||
    !labels.every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[A-Za-z0-9-]+$/.test(label) &&
        !label.startsWith('-') &&
        !label.endsWith('-'),
    )
  ) {
    return vi
      ? 'Địa chỉ email chưa đúng định dạng để nhận thư.'
      : 'Enter an email address suitable for delivery.'
  }
  return null
}

export function validateNewPassword(
  password: string,
  confirmPassword?: string,
  locale: Locale = 'vi',
): string | null {
  const vi = locale === 'vi'
  if (hasUnpairedSurrogate(password)) {
    return vi ? 'Mật khẩu chứa ký tự không hợp lệ.' : 'Password contains unsupported characters.'
  }
  const codePoints = [...password].length
  if (codePoints < 15) {
    return vi
      ? 'Mật khẩu cần có ít nhất 15 ký tự.'
      : 'Password must be at least 15 characters.'
  }
  if (codePoints > 128 || UTF8.encode(password).length > 512) {
    return vi
      ? 'Mật khẩu tối đa 128 ký tự.'
      : 'Password must be 128 characters or fewer.'
  }
  if (confirmPassword !== undefined && password !== confirmPassword) {
    return vi ? 'Hai lần nhập mật khẩu chưa khớp.' : 'Passwords do not match.'
  }
  return null
}

export function normalizeOtpInput(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6)
}

export function isValidOtp(code: string): boolean {
  return /^\d{6}$/.test(code)
}

export function validateClientId(id: string, locale: Locale = 'vi'): string | null {
  const trimmed = id.trim()
  if (trimmed === '.' || trimmed === '..') {
    return locale === 'vi' ? 'Hãy chọn mã ứng dụng khác dấu chấm đơn hoặc đôi.' : 'Choose a client ID other than a single or double dot.'
  }
  if (!trimmed || trimmed.length > 128 || !/^[A-Za-z0-9_.:-]+$/.test(trimmed)) {
    return locale === 'vi'
      ? 'Chỉ dùng chữ cái, chữ số, dấu gạch ngang, gạch dưới, dấu chấm hoặc hai chấm.'
      : 'Use letters, numbers, hyphens, underscores, dots, or colons.'
  }
  return null
}

export function parseUriLines(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
}

/**
 * Matches api/src/clients/clients.service.ts validateUri exact policy.
 */
export function validateRedirectUris(
  uris: string[],
  required: boolean,
  locale: Locale = 'vi',
): string | null {
  const vi = locale === 'vi'
  if (required && uris.length === 0) {
    return vi ? 'Hãy nhập ít nhất một địa chỉ quay lại.' : 'Add at least one callback URL.'
  }
  if (uris.length > 20) {
    return vi ? 'Tối đa 20 địa chỉ được phép.' : 'A maximum of 20 URLs is allowed.'
  }
  for (const uri of uris) {
    const authority = /^https?:\/\/([^/?#]+)/i.exec(uri)?.[1]
    if (!authority || authority.includes('@') || /[\\*#\s\p{Cc}]/u.test(uri)) {
      return vi
        ? `Địa chỉ không hợp lệ hoặc chứa ký tự không được phép: ${uri}`
        : `Invalid URL or disallowed characters: ${uri}`
    }
    try {
      const parsed = new URL(uri)
      if (parsed.username || parsed.password || /[;,\s]/.test(parsed.origin)) {
        return vi
          ? `Địa chỉ không được chứa thông tin đăng nhập hoặc ký tự phân tách: ${uri}`
          : `URL cannot include credentials or delimiter characters: ${uri}`
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        return vi
          ? `Vui lòng dùng địa chỉ HTTP hoặc HTTPS hợp lệ: ${uri}`
          : `Use a valid HTTP or HTTPS URL: ${uri}`
      }
    } catch {
      return vi ? `Địa chỉ không hợp lệ: ${uri}` : `Invalid URL: ${uri}`
    }
  }
  return null
}

export function validateEvidenceReference(value: string, locale: Locale = 'vi'): string | null {
  const vi = locale === 'vi'
  const trimmed = value.trim()
  if (trimmed.length < 5 || trimmed.length > 200) {
    return vi
      ? 'Hãy nhập mã phiếu hỗ trợ hoặc biên bản xác minh từ 5 đến 200 ký tự.'
      : 'Enter a case or ticket reference between 5 and 200 characters.'
  }
  if (!/^[A-Za-z0-9_:/ .-]+$/.test(trimmed)) {
    return vi
      ? 'Chỉ dùng chữ cái, chữ số, khoảng trắng và các dấu - _ / . :'
      : 'Use only letters, numbers, spaces, hyphens, underscores, slashes, dots, or colons.'
  }
  return null
}

export function validateAuditFilters(
  input: { action?: string; actor?: string; from?: string; to?: string },
  locale: Locale = 'vi',
): string | null {
  const vi = locale === 'vi'
  if (input.action && !/^[a-z0-9_.]{1,100}$/.test(input.action)) {
    return vi
      ? 'Tên sự kiện chỉ gồm chữ thường, số, dấu chấm và gạch dưới.'
      : 'Event name may contain only lowercase letters, numbers, dots, and underscores.'
  }
  if (input.actor && !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.actor)) {
    return vi ? 'Mã người thực hiện chưa đúng định dạng.' : 'Actor ID format is invalid.'
  }
  const isoUtc = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/
  if (input.from && (!isoUtc.test(input.from) || Number.isNaN(Date.parse(input.from)))) {
    return vi
      ? 'Thời điểm bắt đầu cần theo dạng UTC, ví dụ 2026-11-23T00:00:00Z.'
      : 'Start time must be a UTC timestamp, e.g. 2026-11-23T00:00:00Z.'
  }
  if (input.to && (!isoUtc.test(input.to) || Number.isNaN(Date.parse(input.to)))) {
    return vi
      ? 'Thời điểm kết thúc cần theo dạng UTC, ví dụ 2026-11-23T23:59:59Z.'
      : 'End time must be a UTC timestamp, e.g. 2026-11-23T23:59:59Z.'
  }
  if (input.from && input.to && Date.parse(input.from) > Date.parse(input.to)) {
    return vi
      ? 'Thời điểm bắt đầu không được lớn hơn thời điểm kết thúc.'
      : 'Start time cannot be later than end time.'
  }
  return null
}
