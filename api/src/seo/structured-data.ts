import type { PublicGeneralSettingsDto } from '../settings/general-settings.service.js';
import type { PublicPageEntry } from './public-pages.js';

export function publicOrganization(dto: PublicGeneralSettingsDto, origin: string) {
  return {
    '@context': 'https://schema.org',
    '@type': 'Organization',
    '@id': origin + '/#organization',
    name: dto.business.displayName || 'KWork',
    url: origin + '/',
    logo: { '@type': 'ImageObject', url: origin + '/icon-512.png', width: 512, height: 512 },
    ...(dto.business.legalName ? { legalName: dto.business.legalName } : {}),
    ...(dto.support.email ? { email: dto.support.email } : {}),
    ...(dto.support.phoneE164 ? { telephone: dto.support.phoneE164 } : {}),
    ...(dto.business.address ? { address: dto.business.address } : {}),
  };
}

export function structuredData(
  page: PublicPageEntry,
  origin: string,
  organization?: ReturnType<typeof publicOrganization>,
) {
  const url = origin + page.canonicalPath;
  const site = { '@id': origin + '/#website' };
  const publisher = { '@id': origin + '/#organization' };
  const graph: Record<string, unknown>[] = [
    {
      '@type': page.path === '/contact' ? 'ContactPage' : 'WebPage',
      '@id': url + '#page',
      url,
      name: page.title.vi,
      description: page.description.vi,
      inLanguage: 'vi',
      isPartOf: site,
      publisher,
    },
  ];
  if (organization && (page.path === '/' || page.path === '/contact')) graph.push(organization);
  if (page.path !== '/') {
    graph.push({
      '@type': 'BreadcrumbList',
      '@id': url + '#breadcrumb',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Tài khoản KWork (K-SSO)', item: origin + '/' },
        { '@type': 'ListItem', position: 2, name: page.title.vi, item: url },
      ],
    });
  }
  if (page.path === '/')
    graph.push(
      { '@type': 'WebSite', ...site, url, name: 'KWork', inLanguage: ['vi', 'en'], publisher },
      {
        '@type': 'SoftwareApplication',
        '@id': origin + '/#software',
        name: 'KWork Account (K-SSO)',
        applicationCategory: 'SecurityApplication',
        operatingSystem: 'Web',
        url,
        provider: publisher,
        description: page.description.vi,
        featureList: homeFeatures,
      },
      { '@type': 'FAQPage', '@id': origin + '/#faq', inLanguage: 'vi', mainEntity: homeQuestions },
    );
  return { '@context': 'https://schema.org', '@graph': graph };
}

const homeFeatures = [
  'Đăng nhập một lần (Single Sign-On) chuẩn OpenID Connect 1.0 và OAuth 2.1 PKCE S256',
  'Xác thực sinh trắc học Passkey / WebAuthn (Touch ID, Face ID, Windows Hello, khóa USB FIDO2)',
  'Bảo mật hai lớp (2FA) bằng ứng dụng tạo mã TOTP 6 số và mã dự phòng dùng một lần',
  'Liên kết đăng nhập nhanh với Google Sign-In an toàn, không tự ý gộp tài khoản',
  'MCP Server tích hợp OAuth 2.1, RFC 9728, RFC 8414 và Dynamic Client Registration (RFC 7591) cho Codex, Claude Code, Cursor, VS Code',
  'Quản trị danh tính doanh nghiệp IAM, phân quyền RBAC nhiều cấp, quản lý phiên thiết bị từ xa và nhật ký kiểm toán',
];

const homeQuestions = [
  {
    '@type': 'Question',
    name: 'Tài khoản KWork (K-SSO) là gì và dùng để làm gì?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'Tài khoản KWork (K-SSO) là hệ thống đăng nhập một lần (Single Sign-On) và quản trị danh tính tập trung (IAM). Chỉ với một tài khoản duy nhất, thành viên có thể truy cập liền mạch mọi ứng dụng nội bộ, quản lý thiết bị đang đăng nhập và bảo vệ danh tính bằng Passkey hoặc xác thực hai lớp (2FA).',
    },
  },
  {
    '@type': 'Question',
    name: 'K-SSO hỗ trợ những phương thức đăng nhập và bảo mật hai lớp nào?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'Hệ thống hỗ trợ đăng nhập bằng email & mật khẩu dài (Argon2id) hoặc tài khoản Google đã liên kết, kết hợp bảo vệ hai lớp bằng Passkey/WebAuthn (Touch ID, Face ID, Windows Hello, khóa FIDO2), ứng dụng tạo mã TOTP 6 số và bộ mã khôi phục dự phòng dùng một lần.',
    },
  },
  {
    '@type': 'Question',
    name: 'Làm sao tích hợp ứng dụng web hoặc dự án mới với K-SSO?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'K-SSO tuân thủ chuẩn OpenID Connect 1.0 và OAuth 2.1 với PKCE S256 và khóa ký RS256 JWKS. Nhà phát triển chỉ cần đăng ký ứng dụng mới trong mục Ứng dụng của tôi hoặc Quản trị ứng dụng OIDC, sau đó cấu hình Issuer https://auth.kwork.io.vn/oidc cùng Client ID và Client Secret.',
    },
  },
  {
    '@type': 'Question',
    name: 'K-SSO hỗ trợ kết nối MCP Server cho AI Agent như thế nào?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'K-SSO tích hợp sẵn MCP Server theo chuẩn Streamable HTTP 2025, RFC 9728, RFC 8414 và Dynamic Client Registration (RFC 7591). Cả thành viên thường lẫn quản trị viên đều có thể kết nối trực tiếp Codex CLI, Claude Code, Cursor, VS Code hoặc Antigravity thông qua OAuth 2.1 hoặc Personal MCP Token có phạm vi quyền rõ ràng.',
    },
  },
  {
    '@type': 'Question',
    name: 'Nếu mất điện thoại hoặc quên mật khẩu thì khôi phục tài khoản ra sao?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'Khi quên mật khẩu, bạn có thể yêu cầu liên kết đặt lại dùng một lần gửi về email đã xác minh. Nếu mất ứng dụng xác thực 2FA, bạn dùng mã dự phòng cá nhân; trong trường hợp mất cả thiết bị lẫn mã dự phòng, quy trình khôi phục yêu cầu hai quản trị viên bảo mật duyệt độc lập và thời gian chờ an toàn 24 giờ.',
    },
  },
  {
    '@type': 'Question',
    name: 'Phiên đăng nhập và quyền riêng tư dữ liệu trên Tài khoản KWork được bảo vệ thế nào?',
    acceptedAnswer: {
      '@type': 'Answer',
      text: 'Mọi phiên đều sử dụng cookie bảo mật gắn chặt nguồn gốc (__Host-), bảo vệ CSRF, mã hóa dữ liệu nhạy cảm bằng AES-256-GCM và ghi nhật ký kiểm toán đầy đủ. Bạn luôn nhìn rõ từng thiết bị đang mở tài khoản và có thể đăng xuất từ xa chỉ bằng một chạm.',
    },
  },
];
