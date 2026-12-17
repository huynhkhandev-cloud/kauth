const statuses: Record<string, readonly [string, string]> = {
  active: ['Đang hoạt động', 'Active'],
  past_due: ['Đang trong ân hạn', 'Past due'],
  awaiting_payment: ['Chờ thanh toán', 'Awaiting payment'],
  expired: ['Đã hết hạn', 'Expired'],
  paid: ['Đã thanh toán', 'Paid'],
  cancelled: ['Đã hủy', 'Cancelled'],
  submitted: ['Đã gửi', 'Submitted'],
  under_review: ['Đang xét duyệt', 'Under review'],
  verifying: ['Đang xác minh', 'Verifying'],
  pending_verification: ['Chờ xác minh', 'Awaiting verification'],
  verified: ['Đã xác minh', 'Verified'],
  revoked: ['Đã thu hồi', 'Revoked'],
  approved: ['Đã duyệt', 'Approved'],
  rejected: ['Đã từ chối', 'Rejected'],
  transferring: ['Đang chuyển khoản', 'Transferring'],
  reconciling: ['Đang đối soát', 'Reconciling'],
  failed: ['Thất bại', 'Failed'],
  payout_returned: ['Ngân hàng đã trả lại', 'Returned by bank'],
  preparing_payout: ['Đang chuẩn bị chi', 'Preparing payout'],
  refunded: ['Đã hoàn tiền', 'Refunded'],
  needs_reconciliation: ['Cần đối soát', 'Needs reconciliation'],
  open: ['Chờ xử lý', 'Open'],
  refund_pending: ['Chờ hoàn tiền', 'Refund pending'],
  resolved_allocated: ['Đã khớp đơn', 'Allocated to order'],
  resolved_wallet_credited: ['Đã ghi có ví', 'Credited to wallet'],
  resolved_refunded: ['Đã hoàn tiền', 'Refunded'],
  resolved_conflict: ['Đã xử lý sai lệch', 'Conflict resolved'],
  resolved_dismissed: ['Đã đóng', 'Dismissed'],
}
export const billingStatus = (status: string, locale: string) =>
  statuses[status]?.[locale === 'vi' ? 0 : 1] ?? status

const purchases: Record<string, readonly [string, string]> = {
  subscription_new: ['Đăng ký gói', 'New subscription'],
  subscription_upgrade: ['Nâng gói', 'Plan upgrade'],
  subscription_renewal: ['Gia hạn', 'Renewal'],
  quota_addon: ['Mua thêm hạn mức', 'Quota add-on'],
  wallet_topup: ['Nạp tiền vào ví', 'Wallet top-up'],
}
export const purchaseLabel = (kind: string, locale: string) => purchases[kind]?.[locale === 'vi' ? 0 : 1] ?? kind
export const cycleLabel = (cycle: string | null, locale: string) => {
  if (cycle === 'yearly') return locale === 'vi' ? 'Hàng năm' : 'Yearly'
  if (cycle === 'monthly') return locale === 'vi' ? 'Hàng tháng' : 'Monthly'
  return cycle
}

const buckets: Record<string, readonly [string, string]> = {
  'oidc.clients': ['Ứng dụng OIDC', 'OIDC applications'],
  'personal.workspaces': ['Workspace cá nhân', 'Personal workspaces'],
  'identity.mau': ['Người dùng hoạt động trong tháng', 'Monthly active users'],
  'org.members': ['Thành viên tổ chức', 'Organization members'],
  'enterprise.sso_connections': ['Kết nối SSO doanh nghiệp', 'Enterprise SSO connections'],
  'directory.scim_sources': ['Nguồn đồng bộ SCIM', 'SCIM directories'],
}
export const quotaLabel = (bucket: string, locale: string) =>
  buckets[bucket]?.[locale === 'vi' ? 0 : 1] ?? bucket

export const billingTime = (date: string, locale: string) =>
  new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(new Date(date)) + ' (UTC+7)'
