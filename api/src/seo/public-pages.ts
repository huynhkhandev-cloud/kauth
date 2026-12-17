export interface PublicPageEntry {
  path: string;
  canonicalPath: string;
  locale: 'vi';
  title: { vi: string; en: string };
  description: { vi: string; en: string };
  published: boolean;
  indexable: boolean;
  publishedAt: string;
  contentUpdatedAt: string;
  navGroup: 'primary' | 'guides' | 'policies' | 'auth';
}

/**
 * Single source of truth for K-SSO public canonical pages (docs/23-public-seo-and-sitemap.md).
 * Shared by sitemap XML generation, HTTP X-Robots-Tag allowlist, and frontend SEO manifest.
 */
export const PUBLIC_PAGE_REGISTRY: readonly PublicPageEntry[] = [
  {
    path: '/',
    canonicalPath: '/',
    locale: 'vi',
    title: {
      vi: 'Tài khoản KWork (K-SSO) — Đăng nhập Một lần SSO, OIDC & Passkey',
      en: 'KWork Account (K-SSO) — Single Sign-On, OpenID Connect & Passkeys',
    },
    description: {
      vi: 'Hệ thống Tài khoản tập trung KWork (K-SSO): đăng nhập một lần (SSO) chuẩn OpenID Connect 1.0, OAuth 2.1, Passkey/WebAuthn, bảo mật 2 lớp 2FA và MCP Server.',
      en: 'Self-hosted OpenID Connect 1.0 and OAuth 2.1 identity provider with Passkeys, TOTP 2FA, organization management, and MCP Server integration.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-17T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'primary',
  },
  {
    path: '/login',
    canonicalPath: '/login',
    locale: 'vi',
    title: {
      vi: 'Đăng nhập Tài khoản KWork (K-SSO)',
      en: 'Sign in to KWork Account (K-SSO)',
    },
    description: {
      vi: 'Đăng nhập một lần vào hệ sinh thái ứng dụng KWork với mật khẩu Argon2id, Google OAuth, Passkey và xác thực hai lớp 2FA.',
      en: 'Sign in once to all KWork applications with Argon2id password, Google OAuth, Passkey, and 2FA.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-17T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'auth',
  },
  {
    path: '/features',
    canonicalPath: '/features',
    locale: 'vi',
    title: {
      vi: 'Tính năng K-SSO — OIDC 1.0, Passkey, 2FA, Tổ chức & SCIM',
      en: 'K-SSO Features — OIDC 1.0, Passkeys, 2FA, Organizations & SCIM',
    },
    description: {
      vi: 'Khám phá bộ tính năng xác thực và quản trị danh tính K-SSO: OpenID Connect, PKCE, Passkey/WebAuthn, tổ chức đa tenant, SCIM v2 và MCP Server.',
      en: 'Explore K-SSO authentication and IAM capabilities: OpenID Connect, PKCE, Passkeys, multi-org management, SCIM v2, and MCP Server.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'primary',
  },
  {
    path: '/pricing',
    canonicalPath: '/pricing',
    locale: 'vi',
    title: {
      vi: 'Bảng giá K-SSO — Gói Free, Pro, Business & Mua thêm Quota',
      en: 'K-SSO Pricing — Free, Pro, Business Plans & Quota Add-ons',
    },
    description: {
      vi: 'So sánh gói dịch vụ K-SSO theo VND, hạn mức ứng dụng OIDC, MAU, thành viên tổ chức và các gói mua thêm quota linh hoạt.',
      en: 'Compare K-SSO plans in VND, OIDC client quotas, MAU limits, organization seats, and flexible quota add-ons.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'primary',
  },
  {
    path: '/guides/oidc',
    canonicalPath: '/guides/oidc',
    locale: 'vi',
    title: {
      vi: 'Hướng dẫn tích hợp OpenID Connect (OIDC) với K-SSO',
      en: 'OpenID Connect (OIDC) Integration Guide for K-SSO',
    },
    description: {
      vi: 'Hướng dẫn từng bước lấy issuer, discovery, cấu hình redirect URI, PKCE S256 và xác minh ID Token RS256 trên K-SSO.',
      en: 'Step-by-step developer guide for OIDC discovery, callback configuration, PKCE S256, and RS256 ID Token verification.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'guides',
  },
  {
    path: '/guides/quotas',
    canonicalPath: '/guides/quotas',
    locale: 'vi',
    title: {
      vi: 'Hướng dẫn cách tính MAU, Quota và Mua thêm dung lượng K-SSO',
      en: 'MAU, Quota Metering & Add-ons Guide — K-SSO',
    },
    description: {
      vi: 'Giải thích rõ cách tính người dùng hoạt động hàng tháng (MAU), suất ứng dụng OIDC, cảnh báo 80%/95%/100% và mua thêm quota.',
      en: 'Learn how monthly active users (MAU), client quotas, 80%/95%/100% alerts, and quota add-ons work on K-SSO.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'guides',
  },
  {
    path: '/policies/purchase',
    canonicalPath: '/policies/purchase',
    locale: 'vi',
    title: {
      vi: 'Chính sách mua hàng & gia hạn dịch vụ K-SSO',
      en: 'Purchase & Subscription Renewal Policy — K-SSO',
    },
    description: {
      vi: 'Quy định về báo giá, thanh toán bằng ví hoặc VietQR SePay, kích hoạt dịch vụ, tự động gia hạn từ ví và hạ gói trên K-SSO.',
      en: 'Terms covering quotes, wallet and SePay VietQR payments, activation, optional wallet auto-renewal, and downgrades.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'policies',
  },
  {
    path: '/policies/refunds',
    canonicalPath: '/policies/refunds',
    locale: 'vi',
    title: {
      vi: 'Chính sách hoàn tiền & tiếp nhận tra soát K-SSO',
      en: 'Refund & Dispute Policy — K-SSO',
    },
    description: {
      vi: 'Điều kiện xét hoàn tiền, công thức phân bổ ví/ngân hàng khi hoàn một phần, thời hạn xử lý và cách gửi yêu cầu tra soát.',
      en: 'Refund eligibility, partial wallet/bank proportional split rules, processing SLAs, and dispute submission.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'policies',
  },
  {
    path: '/policies/wallet',
    canonicalPath: '/policies/wallet',
    locale: 'vi',
    title: {
      vi: 'Chính sách ví trả trước & rút tiền K-SSO',
      en: 'Prepaid Wallet & Withdrawal Policy — K-SSO',
    },
    description: {
      vi: 'Điều kiện số dư đủ điều kiện rút, tài khoản ngân hàng xác minh, hạn mức rút theo ngày và quy trình xét duyệt chuyển khoản thủ công.',
      en: 'Withdrawable balance eligibility, verified bank accounts, daily limits, and manual review/bank transfer payout workflow.',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'policies',
  },
  {
    path: '/contact',
    canonicalPath: '/contact',
    locale: 'vi',
    title: {
      vi: 'Liên hệ hỗ trợ Tài khoản KWork (K-SSO)',
      en: 'Contact KWork Account (K-SSO) Support',
    },
    description: {
      vi: 'Thông tin liên hệ hỗ trợ kỹ thuật, thanh toán, hoàn tiền và rút tiền của Tài khoản KWork (K-SSO) cùng khung giờ tiếp nhận.',
      en: 'Official support email, phone number, business details, and operating hours for KWork Account (K-SSO).',
    },
    published: true,
    indexable: true,
    publishedAt: '2026-11-25T00:00:00.000Z',
    contentUpdatedAt: '2026-11-25T00:00:00.000Z',
    navGroup: 'primary',
  },
];

export const PUBLISHED_PUBLIC_PAGE_BY_PATH = new Map(
  PUBLIC_PAGE_REGISTRY.filter((p) => p.published).map((p) => [p.canonicalPath, p]),
);

export const INDEXABLE_PUBLIC_PATHS = new Set(
  PUBLIC_PAGE_REGISTRY.filter((p) => p.published && p.indexable).map((p) => p.canonicalPath),
);

function escapeXml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[ch]!);
}

export function buildSitemapXml(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  const urls = PUBLIC_PAGE_REGISTRY.filter((p) => p.published && p.indexable)
    .map((page) => {
      const loc = `${cleanOrigin}${page.canonicalPath === '/' ? '/' : page.canonicalPath}`;
      const lastmod = page.contentUpdatedAt.slice(0, 10);
      return `  <url>\n    <loc>${escapeXml(loc)}</loc>\n    <lastmod>${escapeXml(lastmod)}</lastmod>\n  </url>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

export function buildRobotsTxt(origin: string): string {
  const cleanOrigin = origin.replace(/\/+$/, '');
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /account',
    'Disallow: /orgs',
    'Disallow: /internal',
    'Disallow: /interaction/',
    'Disallow: /api/',
    'Disallow: /oidc/',
    'Disallow: /scim/',
    'Disallow: /mcp',
    'Disallow: /invite',
    'Disallow: /reset-password',
    'Disallow: /forgot-password',
    'Disallow: /verify-email',
    'Disallow: /signed-out',
    'Disallow: /error',
    '',
    `Sitemap: ${cleanOrigin}/sitemap.xml`,
    '',
  ].join('\n');
}
