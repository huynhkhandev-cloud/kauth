export const publicLinks = [
  ['/features','Tính năng','Features'], ['/pricing','Bảng giá','Pricing'],
  ['/guides/oidc','Tích hợp OIDC','OIDC integration'], ['/guides/quotas','Hạn mức sử dụng','Usage limits'],
  ['/policies/purchase','Chính sách mua hàng','Purchase policy'], ['/policies/refunds','Hoàn tiền','Refunds'],
  ['/policies/wallet','Chính sách ví','Wallet policy'], ['/contact','Liên hệ','Contact'],
] as const
export const isPublicArticle = (path: string) => publicLinks.some(([href]) => href === path)
export interface PublicContact {
  status: string; commercialContactReady: boolean
  support: { email: string | null; phoneDisplay: string | null; phoneE164: string | null; hours: { vi: string; en: string }; timeZone: string }
  business: { displayName: string; legalName: string; address: string; taxId: string }
}
