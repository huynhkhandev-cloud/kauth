import type { CommerceService } from '../billing/commerce.service.js';
import { DEFAULT_POLICY_VERSION } from '../billing/catalog.js';
import type { GeneralSettingsService } from '../settings/general-settings.service.js';
import { ApiError } from '../common/errors.js';
import { PUBLISHED_PUBLIC_PAGE_BY_PATH } from './public-pages.js';

const text = (vi: string, en: string) => ({ vi, en });
type Copy = ReturnType<typeof text>;
export interface Section { heading: Copy; paragraphs: Copy[] }
const section = (vi: string, en: string, ...paragraphs: Copy[]): Section => ({ heading: text(vi, en), paragraphs });

const articles: Record<string, Section[]> = {
  '/': [
    section(
      'Một tài khoản. Mở trọn mọi ứng dụng KWork.',
      'One account across every KWork application',
      text(
        'Tài khoản KWork (K-SSO) là nền tảng đăng nhập một lần (Single Sign-On / SSO) và quản trị danh tính tập trung (IAM) chuẩn OpenID Connect 1.0 và OAuth 2.1 PKCE S256 cho cá nhân và tổ chức.',
        'KWork Account (K-SSO) is an OpenID Connect 1.0 and OAuth 2.1 PKCE S256 Single Sign-On and Identity Management platform for individuals and organizations.',
      ),
      text(
        'Hệ thống tổ chức theo 3 cổng chuyên biệt: Cổng Cá nhân (hồ sơ, Passkey, 2FA, thiết bị, ứng dụng & MCP cá nhân), Cổng Tổ chức (quản lý thành viên, ứng dụng OIDC, Enterprise SSO, SCIM v2, gói & ví tổ chức) và Cổng Quản trị nội bộ.',
        'Organized into three dedicated portals: Personal Portal, Organization Portal (RBAC, OIDC clients, Enterprise SSO, SCIM v2, billing), and Internal Operations Console.',
      ),
    ),
    section(
      'Tiêu chuẩn xác thực, bảo mật và tích hợp AI Agent',
      'Authentication standards, security, and AI Agent integration',
      text(
        'Hỗ trợ đăng nhập bằng email & mật khẩu Argon2id, liên kết Google Sign-In an toàn, bảo vệ hai lớp bằng Passkey/WebAuthn (Touch ID, Face ID, Windows Hello, khóa FIDO2), ứng dụng tạo mã TOTP 6 số và mã khôi phục dự phòng dùng một lần.',
        'Supports Argon2id email/password sign-in, explicit Google Sign-In linking, Passkeys/WebAuthn, 6-digit TOTP 2FA, and one-time recovery codes.',
      ),
      text(
        'Tích hợp sẵn MCP Server theo chuẩn Streamable HTTP 2025, OAuth 2.1, RFC 9728, RFC 8414 và Dynamic Client Registration (RFC 7591) cho Codex CLI, Claude Code, Cursor, VS Code và Antigravity.',
        'Built-in OAuth 2.1 MCP Server supporting RFC 9728, RFC 8414, and Dynamic Client Registration (RFC 7591) for Codex, Claude Code, Cursor, and VS Code.',
      ),
    ),
    section(
      'Câu hỏi thường gặp về Tài khoản KWork (K-SSO)',
      'Frequently asked questions about KWork Account (K-SSO)',
      text(
        'Tài khoản KWork (K-SSO) là gì? Đây là hệ thống đăng nhập một lần (Single Sign-On) và quản trị danh tính tập trung (IAM), giúp thành viên truy cập liền mạch mọi ứng dụng nội bộ, quản lý thiết bị đang đăng nhập và bảo vệ danh tính bằng Passkey hoặc 2FA.',
        'What is KWork Account (K-SSO)? A central Single Sign-On and IAM platform providing unified access across applications with Passkey and 2FA protection.',
      ),
      text(
        'Tích hợp OIDC như thế nào? Đăng ký ứng dụng trong Cổng Cá nhân hoặc Cổng Tổ chức, lấy Client ID/Secret và cấu hình Issuer /oidc với Authorization Code + PKCE S256 và khóa ký RS256 JWKS.',
        'How do I integrate an OIDC app? Register a client in your Personal or Organization portal and configure the /oidc issuer with Authorization Code + PKCE S256 and RS256 JWKS.',
      ),
      text(
        'Khôi phục tài khoản khi mất 2FA ra sao? Dùng mã dự phòng cá nhân hoặc quy trình khôi phục hai quản trị viên bảo mật phê duyệt độc lập kèm thời gian chờ an toàn 24 giờ.',
        'How does 2FA account recovery work? Use personal recovery codes or dual-admin approval with a 24-hour security delay.',
      ),
    ),
  ],
  '/login': [
    section(
      'Đăng nhập Tài khoản KWork (K-SSO)',
      'Sign in to KWork Account (K-SSO)',
      text(
        'Đăng nhập một lần vào hệ sinh thái ứng dụng KWork bằng email & mật khẩu, tài khoản Google đã liên kết, Passkey/WebAuthn hoặc nhà cung cấp danh tính (Enterprise SSO) của tổ chức bạn.',
        'Sign in once to the KWork ecosystem using email and password, linked Google account, Passkey/WebAuthn, or your organization’s Enterprise SSO identity provider.',
      ),
    ),
  ],
  '/features': [
    section('Một danh tính cho nhiều ứng dụng', 'One identity across applications', text('Mỗi người dùng có thể tạo workspace cá nhân, đăng ký ứng dụng OpenID Connect và quản lý các địa chỉ chuyển hướng trong mục Ứng dụng.', 'Create a personal workspace, register an OpenID Connect client and manage its redirect addresses under Applications.')),
    section('Phiên và phương thức xác thực', 'Sessions and authentication methods', text('Đăng nhập bằng email và mật khẩu hoặc tài khoản Google khi được bật. Trong mục Bảo mật, quản lý passkey, ứng dụng TOTP và mã khôi phục. Mục Phiên cho phép thu hồi quyền truy cập từ thiết bị cũ.', 'Use email and password or Google when enabled. Manage passkeys, TOTP and recovery codes in Security, and revoke old devices in Sessions.')),
    section('Tổ chức', 'Organizations', text('Tổ chức quản lý thành viên, lời mời, ứng dụng và tên miền riêng. Chủ sở hữu phân công quyền quản lý, thanh toán và kiểm toán cho từng thành viên.', 'Organizations manage members, invitations, applications and domains. Owners assign administration, billing and audit responsibilities to members.')),
  ],
  '/guides/oidc': [
    section('1. Đăng ký ứng dụng', '1. Register a client', text('Mở Tài khoản → Ứng dụng, chọn workspace rồi tạo ứng dụng. Nhập chính xác URI callback do ứng dụng tiếp nhận, kể cả cổng và đường dẫn. Lưu client ID và giữ client secret ở máy chủ đối với confidential client.', 'Open Account → Applications, choose a workspace and create a client. Register the exact callback URI including port and path. Keep the client ID and store a confidential client’s secret on the server.')),
    section('2. Khởi tạo đăng nhập', '2. Start sign-in', text('Nạp metadata từ /oidc/.well-known/openid-configuration. Dùng thư viện OIDC với Authorization Code, PKCE S256 và scope openid. Tạo state và nonce riêng cho mỗi lần đăng nhập.', 'Load metadata from /oidc/.well-known/openid-configuration. Configure an OIDC library for Authorization Code with PKCE S256 and the openid scope. Generate fresh state and nonce for each sign-in.')),
    section('3. Hoàn tất callback', '3. Complete the callback', text('Ở callback, kiểm tra state, đổi code với code verifier và kiểm tra chữ ký ID token bằng JWKS. Thư viện phải xác minh issuer, audience, thời hạn và nonce trước khi tạo phiên của ứng dụng.', 'At the callback, validate state, exchange the code with its verifier and verify the ID token using the issuer’s JWKS. Check issuer, audience, expiry and nonce before creating the application session.')),
  ],
  '/guides/quotas': [
    section('Đọc số còn lại', 'Read remaining capacity', text('Chọn đúng tài khoản cá nhân hoặc tổ chức tại Gói & thanh toán. Mỗi loại hạn mức hiển thị mức đã dùng, trần và phần khả dụng. Thành viên, ứng dụng OIDC và người dùng hoạt động theo tháng được tính riêng.', 'Select the personal or organization account in Plans & billing. Each quota shows usage, capacity and remaining units. Seats, OIDC clients and monthly active users are counted separately.')),
    section('Khi gần hết hạn mức', 'When approaching a limit', text('Hộp thông báo ghi nhận cảnh báo khi mức dùng đạt ngưỡng. Khi áp dụng giới hạn, thao tác cần thêm suất sẽ dừng nếu đã hết. Kiểm tra các suất đang sử dụng, xem gói nâng cấp hoặc mua add-on cho đúng tài khoản.', 'The inbox shows threshold warnings. With enforcement enabled, an operation that needs another unit stops when capacity is exhausted. Check allocations, upgrade the plan or purchase an eligible add-on for that account.')),
    section('Thời hạn add-on', 'Add-on expiry', text('Kiểm tra số đơn vị và thời hạn trong báo giá. Add-on MAU gắn với tháng UTC hiện tại. Khi còn rất ít thời gian, checkout yêu cầu xác nhận trước khi lập đơn.', 'Check the units and expiry in your quote. MAU add-ons apply to the current UTC month. Near the end of that month checkout requires an additional confirmation.')),
  ],
  '/policies/purchase': [
    section('Trước khi đặt đơn', 'Before placing an order', text('Chọn tài khoản thanh toán, gói hoặc add-on và chu kỳ. Báo giá bằng VND liệt kê giá trước giảm, giảm giá, thuế, tổng tiền, phần trừ ví và phần chuyển khoản. Xác nhận phiên bản chính sách cùng báo giá trước khi đặt đơn.', 'Choose the billing account, plan or add-on and billing cycle. The VND quote itemizes the subtotal, discounts, tax, total, wallet portion and bank transfer. Review the policy version and quote before confirming.')),
    section('Thanh toán và biên nhận', 'Payment and receipt', text('Đối với đơn QR, dùng đúng tài khoản, số tiền và mã nội dung trong đơn trước giờ hết hạn. Theo dõi trạng thái trong lịch sử đơn. Các khoản thiếu, thừa, trùng hoặc cần tra soát phải được đối chiếu trước khi cấp quyền lợi.', 'For QR orders use the account, exact amount and payment reference shown before expiry. Track the order in your history. Short, excess, duplicate and disputed transfers require reconciliation.')),
    section('Gia hạn', 'Renewals', text('Tự gia hạn từ ví yêu cầu bật riêng và chấp thuận mức giá. Kỳ trả trước có hiệu lực từ ngày bắt đầu trên thuê bao. Có thể xem lịch đổi gói hoặc chuyển về Free trong mục quản lý gia hạn.', 'Wallet auto-renewal requires opt-in and price approval. A prepaid period takes effect on its listed start date. Review scheduled changes or schedule a return to Free under renewal settings.')),
  ],
  '/policies/refunds': [
    section('Gửi yêu cầu', 'Request a refund', text('Mở đơn đã thanh toán, chọn yêu cầu hoàn tiền, ghi số tiền và lý do. Với khoản thu trùng, nêu mã đơn. Với khoản chuyển chưa phân bổ, dùng mã hồ sơ đối soát đã xác minh thuộc tài khoản của bạn.', 'Open a paid order, request a refund and specify the amount and reason. For duplicate charges include the order ID. For an unallocated transfer use the review case assigned to your billing account.')),
    section('Đối chiếu nguồn tiền', 'How refunds are reviewed', text('Bộ phận tài chính kiểm tra số tiền đã trả, các lần hoàn trước và quyền lợi đã dùng. Phần ví và phần ngân hàng được đối chiếu riêng. Khoản nạp chỉ được hoàn trong phạm vi số dư đủ điều kiện; phần add-on được hoàn sẽ bị thu hồi.', 'Finance checks the payment, prior refunds and benefits already consumed. Wallet and bank portions are reconciled separately. Deposit refunds are limited to eligible funds and refunded add-on units are revoked.')),
    section('Theo dõi quyết định', 'Track the decision', text('Mở hồ sơ trong Ví hoặc Gói & thanh toán để xem số yêu cầu, số được duyệt và lý do từ chối nếu có. Khi hoàn qua ngân hàng, bước xác nhận chi được ghi riêng sau khi duyệt. Liên hệ hỗ trợ với mã hồ sơ để yêu cầu xem lại.', 'Open the case in Wallet or Plans & billing to see requested and approved amounts and any reason for rejection. Bank payout is confirmed separately after approval. Contact support with the case code for review.')),
  ],
  '/policies/wallet': [
    section('Số dư', 'Balances', text('Ví theo dõi riêng số khả dụng, tiền đang giữ, khoản đang hoàn và số có thể rút. Đối chiếu mã giao dịch trong lịch sử ví khi có chênh lệch.', 'The wallet distinguishes available funds, held funds, pending refunds and withdrawable funds. Refer to the transaction history when reporting a discrepancy.')),
    section('Yêu cầu rút', 'Withdrawals', text('Chọn tài khoản ngân hàng đã xác minh, kiểm tra phí, số thực nhận và giới hạn hiển thị trước khi gửi. Khoản yêu cầu được giữ trong ví trong khi chờ xét duyệt. Quản trị viên kiểm tra và thực hiện chuyển tiền sau khi duyệt.', 'Select a verified bank account and review the fee, net payout and limits before submitting. Funds are held during review. Finance operators arrange the transfer after approval.')),
    section('Hủy và đối soát', 'Cancellation and reconciliation', text('Bạn có thể hủy khi yêu cầu mới gửi hoặc đang được xem xét. Sau khi bắt đầu chuyển, theo dõi mã lệnh và trạng thái đối soát. Nếu có sai lệch, liên hệ hỗ trợ với mã yêu cầu.', 'You may cancel a submitted request or one under review. Once transfer begins, follow the instruction code and reconciliation status. Include the request code when reporting discrepancies.')),
  ],
};

export async function publicArticle(path: string, general: GeneralSettingsService, commerce: CommerceService) {
  const page = PUBLISHED_PUBLIC_PAGE_BY_PATH.get(path);
  if (!page) throw new ApiError('not_found', 'Page not found.', 404);
  const sections = [...(articles[path] ?? [])];
  const catalog = path === '/pricing' ? await commerce.getPublicPlans() : undefined;
  if (catalog) {
    for (const plan of catalog.plans) {
      const price = (value: number | null) => value === null ? null : new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(value);
      sections.push({ heading: plan.name, paragraphs: [plan.description, plan.contactSalesOnly
        ? text('Liên hệ để trao đổi nhu cầu và hạn mức hợp đồng.', 'Contact us to discuss requirements and contracted limits.')
        : text(`Tháng: ${price(plan.monthlyVnd)} · Năm: ${price(plan.yearlyVnd)}`, `Monthly: ${price(plan.monthlyVnd)} · Yearly: ${price(plan.yearlyVnd)}`),
        ...Object.entries(plan.quotas).map(([key,value]) => text(`${key}: ${value}`, `${key}: ${value}`))] });
    }
    for (const addon of catalog.addons) sections.push({ heading: addon.name, paragraphs: [text(
      `${addon.units} đơn vị · ${addon.priceVnd.toLocaleString('vi-VN')} ₫ · ${addon.durationKind === 'current_utc_month' ? 'đến cuối tháng UTC' : '30 ngày'}`,
      `${addon.units} units · ${addon.priceVnd.toLocaleString('en-US')} VND · ${addon.durationKind === 'current_utc_month' ? 'until the end of the UTC month' : '30 days'}`)] });
  }
  const contact = path === '/contact' || path.startsWith('/policies/') ? await general.getPublished() : null;
  const policyVersion = path.startsWith('/policies/') ? DEFAULT_POLICY_VERSION : null;
  return { page, sections, contact, policyVersion, ...(catalog ? { catalog } : {}) };
}

export function articleHtml(article: Awaited<ReturnType<typeof publicArticle>>, escape: (s: string) => string) {
  const { page, sections, contact, policyVersion } = article;
  const body = sections.map(s => '<section><h2>' + escape(s.heading.vi) + '</h2>' + s.paragraphs.map(p => '<p>' + escape(p.vi) + '</p>').join('') + '</section>').join('');
  const merchant = contact && [contact.business.legalName, contact.business.address, contact.business.taxId,
    contact.support.email, contact.support.phoneDisplay, contact.support.hours.vi, contact.support.timeZone].filter(Boolean).map(s => '<p>' + escape(s!) + '</p>').join('');
  const nav = [...PUBLISHED_PUBLIC_PAGE_BY_PATH.values()].filter(p => p.path !== page.path)
    .map(p => '<a href="' + escape(p.path) + '">' + escape(p.title.vi) + '</a>').join(' · ');
  return '<main><h1>' + escape(page.title.vi) + '</h1><p>' + escape(page.description.vi) + '</p>'
    + (policyVersion ? '<p>Phiên bản ' + escape(policyVersion) + '</p>' : '') + body + (merchant || '') + '<nav>' + nav + '</nav></main>';
}
