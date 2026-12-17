export interface KnowledgeDoc {
  id: string;
  title: string;
  category: 'product' | 'public' | 'account' | 'admin' | 'protocol' | 'support';
  routes: string[];
  adminOnly?: boolean;
  keywords: string[];
  content: string;
}

export interface RouteSuggestion {
  vi: string[];
  en: string[];
}

export const ALLOWED_NAV_ROUTES: ReadonlyMap<string, { vi: string; en: string; adminOnly?: boolean }> = new Map([
  ['/', { vi: 'Trang chủ K-SSO', en: 'K-SSO Home' }],
  ['/login', { vi: 'Đăng nhập', en: 'Sign in' }],
  ['/forgot-password', { vi: 'Quên mật khẩu', en: 'Forgot password' }],
  ['/account', { vi: 'Tổng quan & hồ sơ', en: 'Overview & profile' }],
  ['/account/applications', { vi: 'Ứng dụng của tôi', en: 'My applications' }],
  ['/account/security', { vi: 'Mật khẩu & bảo mật', en: 'Password & security' }],
  ['/account/sessions', { vi: 'Thiết bị đang đăng nhập', en: 'Active devices' }],
  ['/account/mcp', { vi: 'MCP Server & AI (Cá nhân)', en: 'Personal MCP & AI' }],
  ['/internal', { vi: 'Trung tâm quản trị', en: 'Admin command center', adminOnly: true }],
  ['/internal/users', { vi: 'Quản lý thành viên', en: 'People directory', adminOnly: true }],
  ['/internal/invitations', { vi: 'Lời mời gia nhập', en: 'Member invitations', adminOnly: true }],
  ['/internal/sessions', { vi: 'Phiên toàn hệ thống', en: 'Global sessions', adminOnly: true }],
  ['/internal/clients', { vi: 'Ứng dụng OIDC tổ chức', en: 'Organization OIDC apps', adminOnly: true }],
  ['/internal/recoveries', { vi: 'Khôi phục tài khoản', en: '2FA recovery requests', adminOnly: true }],
  ['/internal/policies', { vi: 'Chính sách & hệ thống', en: 'Policies & system', adminOnly: true }],
  ['/internal/mcp', { vi: 'MCP Server tổ chức', en: 'Organization MCP Server', adminOnly: true }],
  ['/internal/telegram', { vi: 'Telegram Super Admin', en: 'Telegram Super Admin', adminOnly: true }],
  ['/internal/ai', { vi: 'Quản lý AI & Token', en: 'AI & Token Management', adminOnly: true }],
  ['/internal/audit', { vi: 'Nhật ký kiểm toán', en: 'Audit log & health', adminOnly: true }],
]);

export const KNOWLEDGE_DOCS: readonly KnowledgeDoc[] = [
  {
    id: 'overview-and-architecture',
    title: 'Tổng quan Tài khoản KWork (K-SSO) & Kiến trúc Bảo mật',
    category: 'product',
    routes: ['/'],
    keywords: [
      'kwork', 'ksso', 'k-sso', 'sso', 'la gi', 'gioi thieu', 'san pham', 'tinh nang',
      'bao mat', 'kien truc', 'argon2', 'aes', 'jwks', 'cookie', 'csrf', 'zero trust',
      'single sign on', 'overview', 'product', 'security', 'architecture', 'auth0',
    ],
    content: `# Tài khoản KWork (K-SSO) — Tổng quan sản phẩm & Bảo mật
- **K-SSO (Tài khoản KWork)** là nền tảng Đăng nhập Một lần (Single Sign-On / SSO) và Quản trị Danh tính Tập trung (IAM) tự chủ (self-hosted), tuân thủ chuẩn **OpenID Connect 1.0** và **OAuth 2.1 (PKCE S256)**.
- **Giá trị cốt lõi**: Một tài khoản duy nhất mở toàn bộ ứng dụng làm việc; bảo vệ hai lớp (Passkey/WebAuthn + TOTP 6 số + 10 mã dự phòng); kiểm soát thiết bị đăng nhập từ xa; tích hợp **MCP Server OAuth 2.1** cho AI Agent và **Telegram Super Admin Bot**.
- **Nền tảng kỹ thuật & Bảo mật thực tế**:
  - **Một nguồn gốc duy nhất (Single-Origin BFF)**: Trình duyệt không lưu ID Token, Access Token hay Client Secret trong localStorage/sessionStorage. Phiên dùng cookie \`__Host-k_sso_portal\` (HTTPS, HttpOnly, SameSite=Lax) kết hợp chống CSRF (\`X-CSRF-Token\` gắn chặt cookie trình duyệt) và kiểm tra \`Origin\`.
  - **Mật khẩu Argon2id**: Tối thiểu **15 ký tự** (tối đa 128 ký tự, 512 byte UTF-8), dùng Argon2id (64 MiB, 3 vòng), kiểm tra danh sách mật khẩu phổ biến (blocklist), không lưu mật khẩu dạng mã hóa hai chiều.
  - **Mã hóa & Chữ ký**: Dữ liệu bí mật (TOTP secret, Client Secret, API Key, Bot Token, Outbox) mã hóa **AES-256-GCM** bằng bộ khóa tách biệt; tra cứu bằng **HMAC-SHA256**; ID Token ký **RS256** công bố qua \`/oidc/jwks\`.
  - **Không tự ý gộp tài khoản (No Silent Account Merge)**: Định danh tài khoản bằng UUID \`sub\` bất biến, không gộp ngầm tài khoản Google trùng email với tài khoản cục bộ.
  - **Fail-Closed & Nhật ký kiểm toán**: Mọi thao tác nhạy cảm yêu cầu xác minh lại danh tính gần đây (Step-up trong 5 phút) và ghi nhận nhật ký kiểm toán đầy đủ (lưu 90 ngày, xuất JSON).
- **Giới hạn hiện tại (trung thực với khách hàng)**:
  - Access Token dạng **opaque** (dùng cho \`/oidc/me\` UserInfo), chưa bật JWT API access token RFC 9068; không nhận tham số \`resource\`/\`audience\` ở OIDC.
  - Đăng ký mật khẩu cục bộ theo chế độ **chỉ qua lời mời (invite-only)**; đăng nhập Google công khai tạo tài khoản \`user\` thường (nếu quản trị viên bật).
  - Passkey/WebAuthn dùng làm **yếu tố thứ hai (2FA)** sau mật khẩu hoặc Google (chưa hỗ trợ đăng nhập không mật khẩu chỉ bằng Passkey).
  - Chưa hỗ trợ SAML, SCIM, Back-channel Logout, M2M \`client_credentials\` hoặc Device Flow.`,
  },
  {
    id: 'public-and-login-flows',
    title: 'Trang chủ, Đăng nhập, Nhận lời mời, Quên mật khẩu & Luồng xác thực OIDC',
    category: 'public',
    routes: ['/', '/login', '/invite', '/forgot-password', '/reset-password', '/verify-email', '/signed-out', '/error', '/interaction'],
    keywords: [
      'dang nhap', 'login', 'trang chu', 'home', 'loi moi', 'invite', 'kich hoat',
      'quen mat khau', 'forgot', 'reset', 'dat lai mat khau', 'xac minh email', 'verify',
      'dang xuat', 'signed out', 'google', 'consent', 'cap quyen', 'interaction', '2fa',
      'nhap ma', 'otp', 'ma du phong', 'recovery code', 'khong dang nhap duoc',
    ],
    content: `# Luồng công khai & Màn hình xác thực (/ , /login, /invite, /forgot-password, /interaction/:uid)
- **Trang chủ (\`/\`)**: Giới thiệu K-SSO gồm thanh điều hướng (Tổng quan \`#overview\`, Tiêu chuẩn \`#standards\`, Cách hoạt động \`#how-it-works\`, Hỏi đáp \`#faq\`), nút **Đăng nhập** (hoặc **Tài khoản của tôi** / **Trang quản trị** nếu đã đăng nhập), danh mục lối tắt cho Thành viên và Quản trị viên, cùng nút chuyển giao diện Sáng/Tối và ngôn ngữ **VI / EN**.
- **Trang Đăng nhập (\`/login\`)**: Hiển thị các phương thức đang bật (Email & mật khẩu, Google nếu được bật). Bấm **Tiếp tục đăng nhập** để bắt đầu phiên OIDC an toàn.
- **Nhận lời mời gia nhập (\`/invite?token=...\`)**: Thành viên mới bấm link trong email (hiệu lực 24h) → đặt **Mật khẩu mới** và **Nhập lại mật khẩu** (tối thiểu 15 ký tự) → bấm **Kích hoạt tài khoản** → đăng nhập và cài đặt 2FA lần đầu.
- **Quên & Đặt lại mật khẩu (\`/forgot-password\` → \`/reset-password\`)**: Nhập **Địa chỉ email** → bấm **Gửi liên kết đặt lại** (liên kết dùng 1 lần, hiệu lực 15 phút; giới hạn 3 lần/giờ/email). Khi mở link, nhập mật khẩu mới (15–128 ký tự) → bấm **Cập nhật mật khẩu**. Toàn bộ thiết bị cũ bị đăng xuất nhưng 2FA vẫn giữ nguyên (truy cập email không thể tự tắt 2FA).
- **Xác minh / Đổi email (\`/verify-email\`)**: Yêu cầu người dùng bấm nút **Xác nhận email mới** / **Xác nhận địa chỉ email** (chống bot quét link email tự tiêu thụ token). Đổi email sẽ kết thúc các phiên cũ.
- **Luồng đăng nhập OIDC (\`/interaction/:uid\`) gồm tối đa 4 bước**:
  1. **Bước 1 — Mật khẩu / Google**: Nhập Email & Mật khẩu rồi bấm **Tiếp tục**, hoặc bấm **Tiếp tục với Google** (nếu bật). Có link **Quên mật khẩu?** ngay cạnh ô mật khẩu.
  2. **Bước 2 — Xác thực hai lớp (MFA)** với 3 tab lựa chọn:
     - **Ứng dụng mã (Authenticator / TOTP)**: Nhập mã 6 số thay đổi mỗi 30 giây → **Xác nhận**.
     - **Khóa bảo mật (Security key / Passkey)**: Bấm **Xác nhận bằng khóa bảo mật** để dùng Touch ID, Face ID, Windows Hello hoặc khóa USB FIDO2.
     - **Mã dự phòng (Recovery code)**: Nhập 1 trong 10 mã dự phòng (yêu cầu đăng nhập bằng mật khẩu ở bước 1) → mở **Phiên khôi phục giới hạn 10 phút** tại \`/account/recovery\`.
     *(Tối đa 5 lần thử sai mỗi lượt đăng nhập).*
  3. **Bước 3 — Cài đặt 2FA lần đầu** (khi tài khoản/ứng dụng yêu cầu): Quét mã QR (hoặc bấm **Nhập khóa thiết lập thủ công** để chép mã) bằng Google Authenticator/1Password/Authy → nhập mã 6 số → bấm **Bật xác thực hai lớp** → hệ thống hiển thị **10 mã dự phòng 1 lần duy nhất** (có nút **Sao chép tất cả**, **Tải tệp .txt**, **In mã**). Bắt buộc tích ô xác nhận đã lưu mới bấm tiếp tục.
  4. **Bước 4 — Màn hình cấp quyền (Consent)**: Liệt kê rõ tên ứng dụng, địa chỉ quay về và quyền truy cập (\`openid\`, \`profile\`, \`email\`, \`offline_access\`). Bấm **Cho phép** hoặc **Hủy**.`,
  },
  {
    id: 'tab-account-overview',
    title: 'Tab Tổng quan & hồ sơ (/account)',
    category: 'account',
    routes: ['/account'],
    keywords: [
      'tong quan', 'ho so', 'profile', 'ten hien thi', 'doi ten', 'doi email', 'email',
      'xac minh email', 'ung dung dang ket noi', 'tai khoan', 'account overview', 'sidebar', 'cmd k', 'tim nhanh',
    ],
    content: `# Tab "Tổng quan & hồ sơ" (\`/account\`)
- **Đường dẫn**: Thanh bên trái → nhóm **Tài khoản** → **Tổng quan & hồ sơ** (hoặc nhấn \`⌘K\` / \`Ctrl+K\` mở hộp **Tìm nhanh...**).
- **Thành phần trên màn hình**:
  - **4 thẻ KPI**: Trạng thái **Xác thực hai lớp**, **Xác minh email** (có nút Sao chép), số **Ứng dụng kết nối**, số **Thiết bị hoạt động**.
  - **Thẻ Thông tin cá nhân**: Sửa **Tên hiển thị** (1–100 ký tự) → bấm **Lưu thay đổi** (hoặc **Hoàn tác** nếu muốn hủy chỉnh sửa).
  - **Thẻ Địa chỉ email**: Xem **Email hiện tại** (khóa chỉ đọc), nhập **Đổi sang email mới** → bấm **Gửi liên kết xác nhận**.
    - *Lưu ý*: Thao tác nhạy cảm nên có thể yêu cầu **Xác minh ngay** (Step-up trong 5 phút). K-SSO gửi link xác nhận tới email mới (hạn 15 phút) và thông báo về email cũ; sau khi xác nhận, các phiên cũ sẽ đăng xuất.
  - **Thẻ Ứng dụng đang kết nối**: Hiển thị danh sách ứng dụng bạn đã cấp quyền SSO (nhấn **Quản lý ứng dụng** để mở \`/account/applications\`).
- **Tiện ích chung ở thanh bên (PortalLayout)**:
  - Nút **Cá nhân / Quản trị** ở đầu thanh bên (nếu bạn có quyền quản trị) để chuyển nhanh giữa \`/account\` và \`/internal\`.
  - Phím tắt \`⌘K\` / \`Ctrl+K\` để nhảy nhanh tới mọi trang, đổi chế độ **Sáng/Tối** hoặc đổi ngôn ngữ **VI / EN**.
  - Nút **Đăng xuất** ở chân thanh bên trái.`,
  },
  {
    id: 'tab-account-applications',
    title: 'Tab Ứng dụng của tôi (/account/applications & Chi tiết ứng dụng OIDC)',
    category: 'account',
    routes: ['/account/applications', '/account/applications/:clientId'],
    keywords: [
      'ung dung cua toi', 'my applications', 'workspace', 'tao ung dung', 'dang ky ung dung',
      'client id', 'client secret', 'doi ma bi mat', 'rotate secret', 'redirect uri', 'callback',
      'post logout', 'scope', 'offline_access', 'consent', 'basic', 'post', 'quickstart', 'code mau',
      'thu hoi nguoi dung', 'tat ung dung', 'oidc app', 'personal client',
    ],
    content: `# Tab "Ứng dụng của tôi" (\`/account/applications\` & \`/account/applications/:clientId\`)
Cho phép **mọi thành viên đã đăng nhập** tự tạo Workspace cá nhân và đăng ký ứng dụng OIDC riêng để tích hợp SSO K-SSO.

## 1. Màn hình danh sách (\`/account/applications\`)
- **Thanh Issuer**: Sao chép nhanh URL Issuer (\`<origin>/oidc\`).
- **Khối Workspace**: Nhóm ứng dụng theo dự án/môi trường. Bấm **Tạo workspace** → nhập **Tên workspace** (1–100 ký tự) → **Tạo workspace**. Lọc nhanh bằng dropdown hoặc các thẻ pill.
- **Tạo ứng dụng mới**: Bấm nút **Đăng ký ứng dụng** và điền:
  1. **Tên hiển thị** (1–100 ký tự).
  2. **Mã định danh ứng dụng (Client ID)**: 1–128 ký tự \`[A-Za-z0-9_.:-]\`, duy nhất toàn hệ thống, không thể sửa sau khi tạo.
  3. **Địa chỉ quay lại sau đăng nhập (Redirect URIs)**: 1–20 URL, mỗi dòng 1 URL. Hỗ trợ **cả \`http://\` và \`https://\`** (chính xác từng ký tự, không chứa \`*\`, \`#\`, khoảng trắng hay userinfo \`@\`).
  4. **Địa chỉ quay lại sau đăng xuất (tùy chọn)**: 0–20 URL.
  5. **Thông tin được phép truy cập (Scopes)**: \`openid\` (bắt buộc), \`profile\`, \`email\`, \`offline_access\` (giữ phiên dài hạn).
  6. **Màn hình hỏi quyền (Consent)**: Ứng dụng cá nhân luôn ở chế độ **Hỏi ý kiến người dùng (\`explicit\`)**.
  7. **Cách gửi mã bí mật**: **Tiêu đề HTTP Basic** (\`client_secret_basic\`, khuyên dùng) hoặc **Nội dung biểu mẫu** (\`client_secret_post\` — hợp với \`openid-client\` v6 mặc định).
  8. **Bắt buộc xác thực hai lớp (2FA)**: Bật/tắt yêu cầu 2FA khi người dùng đăng nhập vào app.
  → Bấm **Tạo ứng dụng** (nếu cần xác minh lại Step-up, hệ thống tự giữ nháp form và lưu ngay khi xác minh xong!) → Lưu ngay **Client Secret** vì chỉ hiển thị **1 lần duy nhất**.
- **Thao tác nhanh trên từng ứng dụng**: Chuyển chế độ **Xem dạng thẻ** / **Xem dạng bảng**, tìm kiếm, lọc trạng thái, bấm **Quản lý** (vào trang chi tiết), **Sửa**, **Đổi mã**, **Tắt / Bật lại** (nếu bị Admin tắt sẽ hiện khóa không tự bật lại được).

## 2. Trang chi tiết ứng dụng (\`/account/applications/:clientId\`) — 5 tab con:
1. **Người dùng SSO**: Xem danh sách người dùng đang có quyền SSO vào ứng dụng, tìm theo tên/email/sub, bấm **Thu hồi** từng người hoặc **Thu hồi tất cả**.
2. **Tích hợp & Endpoints**: Xem đủ 8 OIDC Endpoint có nút sao chép (Issuer, Discovery, Authorization, Token, UserInfo, JWKS, End Session, Revocation) + **4 tab mã mẫu tự điền sẵn Client ID**: \`.env\`, \`Node.js / Next.js\`, \`Browser PKCE\`, \`cURL\`.
3. **Cấu hình OIDC**: Chỉnh sửa trực tiếp tên, thêm/xóa từng dòng Redirect URI & Post-logout URI, scopes, auth method, 2FA → bấm **Lưu thay đổi** (tăng phiên bản cấu hình \`v{N}\`, buộc người dùng đăng nhập lại).
4. **Nhật ký đăng nhập**: Lọc sự kiện đăng nhập (Tất cả / Thành công / Thất bại) kèm mã hành động và metadata.
5. **Bảo mật & Vùng nguy hiểm**: Sao chép Client ID, bấm **Tạo lại mã bí mật** (Rotate — vô hiệu hóa ngay mã cũ và grant cũ, không có giai đoạn chạy song song 2 mã), **Thu hồi tất cả** người dùng SSO, hoặc **Tắt / Bật lại ứng dụng**.`,
  },
  {
    id: 'tab-account-security',
    title: 'Tab Mật khẩu & bảo mật (/account/security)',
    category: 'account',
    routes: ['/account/security'],
    keywords: [
      'bao mat', 'security', 'mat khau', 'doi mat khau', 'password', '2fa', 'totp',
      'ung dung xac thuc', 'authenticator', 'qr', 'passkey', 'webauthn', 'khoa bao mat',
      'touch id', 'face id', 'windows hello', 'yubikey', 'fido2', 'ma du phong', 'recovery codes',
      'lien ket google', 'ngat google', 'connect google', 'step up', 'xac minh danh tinh',
    ],
    content: `# Tab "Mật khẩu & bảo mật" (\`/account/security\`)
Trung tâm quản lý toàn bộ yếu tố đăng nhập và bảo mật hai lớp (điểm bảo vệ 0–4/4):
- **4 thẻ tổng quan**: Trạng thái Ứng dụng xác thực (TOTP), số Passkey/khóa bảo mật (\`N/10\`), số Mã dự phòng còn lại (cảnh báo khi \`<= 3\`), trạng thái liên kết Google.
- **1. Đổi mật khẩu đăng nhập**:
  - Nhập **Mật khẩu hiện tại**, **Mật khẩu mới** (15–128 ký tự, có thanh đo độ mạnh trực tiếp và danh sách kiểm tra), **Nhập lại mật khẩu mới** → bấm **Đổi mật khẩu**.
  - Nếu tài khoản tạo từ Google chưa có mật khẩu cục bộ: bấm **Tạo mật khẩu riêng** (dẫn tới \`/forgot-password\` để đặt mật khẩu qua email đã xác minh).
  - Sau khi đổi mật khẩu thành công, các phiên khác sẽ đăng xuất và bạn đăng nhập lại.
- **2. Ứng dụng xác thực (TOTP 6 số)**:
  - Bấm **Thiết lập** (hoặc **Đổi ứng dụng** nếu đã bật) → quét mã QR (hoặc mở **Nhập khóa thiết lập thủ công** để copy) → nhập mã 6 số → bấm **Lưu ứng dụng xác thực**.
  - Hệ thống cấp **10 mã dự phòng mới** hiển thị 1 lần duy nhất (Copy / Tải \`.txt\` / In) rồi yêu cầu đăng nhập lại.
  - Có thể bấm **Gỡ bỏ** (yêu cầu xác nhận mật khẩu + 2FA gần đây; quản trị viên không được gỡ phương thức 2FA cuối cùng đang hoạt động).
- **3. Passkey & Khóa bảo mật (WebAuthn / FIDO2)**:
  - Hỗ trợ tối đa **10 khóa** (Touch ID, Face ID, Windows Hello, YubiKey USB).
  - Cách thêm: bấm **Thêm khóa** → nhập **Tên gợi nhớ cho khóa** (VD: \`Touch ID MacBook\`) → bấm **Tiếp tục với trình duyệt** → xác thực sinh trắc học/chạm khóa trên thiết bị → đăng nhập lại.
  - Cách xóa: bấm **Gỡ** ở dòng khóa tương ứng rồi xác nhận. *(Lưu ý: chưa có nút đổi tên trực tiếp; muốn đổi tên cần thêm khóa mới hoặc gỡ rồi thêm lại).*
- **4. Mã dự phòng khôi phục (10 mã dùng 1 lần)**:
  - Bấm **Tạo bộ mã mới** để phát hành 10 mã mới (vô hiệu hóa bộ mã cũ và hủy các yêu cầu khôi phục 2FA đang mở nếu có).
- **5. Tài khoản liên kết ngoài (Google)**:
  - Bấm **Liên kết Google** để gắn tài khoản Google cho đăng nhập nhanh.
  - Bấm **Ngắt liên kết** để gỡ Google *(bị khóa nếu tài khoản chưa có mật khẩu cục bộ — cần đặt mật khẩu trước)*.
- **Lưu ý Step-up**: Nhiều thao tác bảo mật yêu cầu phiên vừa xác thực trong vòng **5 phút**; nếu xuất hiện hộp **Xác nhận đúng là bạn**, bấm **Xác minh ngay** để xác nhận lại rồi thao tác tiếp.`,
  },
  {
    id: 'tab-account-sessions',
    title: 'Tab Thiết bị đang đăng nhập (/account/sessions)',
    category: 'account',
    routes: ['/account/sessions'],
    keywords: [
      'thiet bi', 'sessions', 'phien dang nhap', 'dang xuat tu xa', 'dang xuat moi thiet bi',
      'sign out everywhere', 'trinh duyet', 'thiet bi la', 'user agent', 'het han phien',
    ],
    content: `# Tab "Thiết bị đang đăng nhập" (\`/account/sessions\`)
Giúp bạn nhìn rõ mọi trình duyệt/thiết bị đang mở tài khoản và đăng xuất từ xa ngay lập tức:
- **3 thẻ KPI**: Tổng số phiên hoạt động, Trình duyệt này (tên trình duyệt/hệ điều hành & thời gian còn lại), Phân loại thiết bị (Máy tính / Di động / Khôi phục).
- **Thẻ Thiết bị hiện tại**: Hiển thị nhãn **Thiết bị này**, trạng thái **2FA**, thời điểm đăng nhập / hoạt động gần nhất / thời hạn phiên, phần mở rộng xem **User-Agent & mã phiên**, và nút **Đăng xuất phiên này**.
- **Thẻ Thiết bị khác đang đăng nhập**:
  - Tìm kiếm theo trình duyệt, hệ điều hành hoặc mã phiên; lọc theo **Tất cả / Máy tính / Di động / Khôi phục**.
  - Bấm **Đăng xuất** ở từng thiết bị để ngắt ngay, hoặc bấm **Đăng xuất N thiết bị khác**.
- **Đăng xuất toàn bộ**: Bấm nút đỏ **Đăng xuất mọi thiết bị** trên thanh tiêu đề để ngắt toàn bộ phiên trình duyệt và thu hồi luôn cả quyền giữ phiên dài hạn (\`offline_access\`).
- **Thời hạn phiên mặc định**: Thành viên thường 30 phút không hoạt động / tối đa 8 giờ; Quản trị viên 15 phút không hoạt động / tối đa 4 giờ; Phiên khôi phục 10 phút.`,
  },
  {
    id: 'tab-account-recovery',
    title: 'Khôi phục tài khoản khi mất 2FA / điện thoại (/account/recovery & Quy trình 2 Admin)',
    category: 'account',
    routes: ['/account/recovery'],
    keywords: [
      'khoi phuc', 'recovery', 'mat dien thoai', 'mat 2fa', 'mat ma du phong', 'mat totp',
      'phien khoi phuc', '24 gio', '2 admin', 'duyet khan cap', 'lost phone', 'lost 2fa',
    ],
    content: `# Khôi phục tài khoản & 2FA (/account/recovery & Quy trình quản trị)
Có **2 trường hợp** khi bạn mất điện thoại / ứng dụng tạo mã 2FA:

## Trường hợp 1: Còn lưu ít nhất 1 trong 10 Mã dự phòng (tự khôi phục nhanh)
1. Đăng nhập bằng **Email & Mật khẩu** (bắt buộc mật khẩu cục bộ).
2. Ở màn hình **Xác thực hai lớp**, chọn tab **Mã dự phòng** → nhập 1 mã chưa dùng → bấm **Tiếp tục khôi phục**.
3. Bạn vào **Phiên khôi phục giới hạn (10 phút)** tại \`/account/recovery\` (không thể mở app khác lúc này).
4. Quét mã QR cài ứng dụng xác thực mới → nhập mã 6 số → bấm **Thay ứng dụng xác thực** (gỡ toàn bộ TOTP/Passkey/phiên cũ).
5. Lưu **10 mã dự phòng mới** → bấm **Tiếp tục đăng nhập lại**.

## Trường hợp 2: Mất cả điện thoại lẫn toàn bộ mã dự phòng
- Email đơn lẻ **không thể** tự tắt 2FA để chống chiếm đoạt tài khoản.
- Hãy liên hệ Quản trị viên hỗ trợ hoặc Quản trị bảo mật tổ chức để mở yêu cầu tại \`/internal/recoveries\`:
  1. Nhân sự \`support\` / \`security_admin\` / \`super_admin\` xác minh danh tính ngoài luồng và mở hồ sơ khôi phục (kèm mã ticket đối chứng).
  2. **2 Quản trị bảo mật độc lập** (khác người tạo và khác chủ tài khoản) cùng phê duyệt.
  3. Hệ thống áp dụng **thời gian chờ an toàn 24 giờ** và gửi email cảnh báo cho chủ tài khoản.
  4. Sau 24 giờ, quản trị viên bấm **Hoàn tất khôi phục** → hệ thống xóa mật khẩu & 2FA cũ, ngắt mọi phiên và gửi email đặt lại mật khẩu. Bạn đặt mật khẩu mới, đăng nhập và cài 2FA mới.
  *(Riêng **Quản trị tối cao (Super Admin)** có nút **Duyệt khẩn cấp** trong trường hợp đặc biệt, bỏ qua chờ 24h nhưng không thể tự duyệt cho chính mình).*`,
  },
  {
    id: 'tab-mcp-personal-and-org',
    title: 'MCP Server & AI Agents (/account/mcp, /account/mcp/authorize, /internal/mcp)',
    category: 'account',
    routes: ['/account/mcp', '/account/mcp/authorize', '/internal/mcp'],
    keywords: [
      'mcp', 'model context protocol', 'ai agent', 'codex', 'claude code', 'claude desktop',
      'cursor', 'vs code', 'vscode', 'antigravity', 'mcp token', 'pat', 'playground', 'rfc 9728',
      'rfc 8414', 'rfc 7591', 'dcr', 'oauth 2.1', 'tools', 'scope mcp', 'ket noi ai',
    ],
    content: `# MCP Server & AI Agents (\`/account/mcp\`, \`/account/mcp/authorize\`, \`/internal/mcp\`)
K-SSO tích hợp sẵn **MCP Server** theo chuẩn **Streamable HTTP (2025-06-18)**, hỗ trợ cả **OAuth 2.1 + PKCE S256 + Dynamic Client Registration (RFC 7591)** lẫn **Personal MCP Access Token** (\`ksso_mcp_...\`).
- **Điểm cuối chính**:
  - MCP Endpoint: \`<origin>/mcp\` (JSON-RPC 2.0 POST stateless)
  - RFC 9728 Protected Resource Metadata: \`<origin>/.well-known/oauth-protected-resource\`
  - RFC 8414 OAuth Server Metadata: \`<origin>/.well-known/oauth-authorization-server/mcp/oauth\`
  - RFC 7591 Dynamic Client Registration: \`POST <origin>/mcp/oauth/register\` (hỗ trợ HTTPS, HTTP localhost/loopback, và custom schemes \`cursor:\`, \`vscode:\`, \`vscode-insiders:\`, \`antigravity:\`, \`windsurf:\`, \`claude:\`).
- **Phân tách Cá nhân (\`/account/mcp\`) vs Tổ chức (\`/internal/mcp\`)**:
  - **MCP Cá nhân (\`/account/mcp\`)**: Dành cho **mọi thành viên**, chỉ truy cập đúng hồ sơ, thiết bị và ứng dụng cá nhân của bạn với **5 quyền cá nhân** (\`mcp:me:profile:read\`, \`mcp:me:sessions:read\`, \`mcp:me:sessions:write\`, \`mcp:me:apps:read\`, \`mcp:me:apps:write\`) và **8 tools** (\`ksso_me_profile\`, \`ksso_me_sessions\`, \`ksso_me_revoke_session\`, \`ksso_me_workspaces\`, \`ksso_me_clients\`, \`ksso_me_client_summary\`, \`ksso_me_client_users\`, \`ksso_me_revoke_client_user\`).
  - **MCP Tổ chức (\`/internal/mcp\`)**: Dành cho **Quản trị viên**, tự động giới hạn theo quyền RBAC sống của admin với **8 quyền tổ chức** (\`mcp:overview:read\`, \`mcp:users:read\`, \`mcp:sessions:read\`, \`mcp:sessions:write\`, \`mcp:clients:read\`, \`mcp:clients:write\`, \`mcp:policies:read\`, \`mcp:audit:read\`) và **14 tools quản trị** (\`ksso_get_overview\`, \`ksso_list_users\`, \`ksso_get_user_360\`, \`ksso_list_invitations\`, \`ksso_list_sessions\`, \`ksso_list_clients\`, \`ksso_get_client_summary\`, \`ksso_list_client_users\`, \`ksso_list_recoveries\`, \`ksso_list_audit_events\`, \`ksso_get_policies\`, \`ksso_get_health\`, \`ksso_revoke_session\`, \`ksso_revoke_client_user\`). Tổng cộng **22 MCP Tools**, 6 Resources, 5 Prompts.
- **4 tab bên trong trang MCP**:
  1. **MCP Access Tokens**: Xem danh sách token (tối đa **25 token đang hoạt động/người**), bấm **Tạo MCP Token** (chọn tên, hạn 7/30/90/365 ngày, preset **Chỉ đọc** hoặc chọn từng scope → nhận token 1 lần duy nhất), hoặc thu hồi ngay.
  2. **Tools & Live Playground**: Tìm kiếm tool, chỉnh JSON \`arguments\`, bấm **Chạy thử tools/call** trực tiếp cho các tool chỉ đọc (tool ghi/xóa yêu cầu gọi bằng Bearer token ngoài).
  3. **Kết nối Client AI**: Sẵn 7 tab hướng dẫn copy-paste cho **Codex CLI**, **Claude Code**, **Cursor**, **VS Code**, **Antigravity**, **Claude Desktop**, và **cURL**.
  4. **Nhật ký MCP**: Xem lịch sử cấp/thu hồi token và gọi tool.
- **Màn hình ủy quyền OAuth 2.1 (\`/account/mcp/authorize\`)**: Khi kết nối từ Codex CLI / Claude Code / IDE qua OAuth, trình duyệt mở màn hình chọn phạm vi quyền cá nhân (và tổ chức nếu là admin) rồi bấm **Cho phép kết nối**.`,
  },
  {
    id: 'oidc-oauth21-integration-guide',
    title: 'Hướng dẫn lập trình tích hợp OpenID Connect 1.0 & OAuth 2.1',
    category: 'protocol',
    routes: ['/account/applications', '/internal/clients', '/internal/policies'],
    keywords: [
      'tich hop', 'oidc', 'oauth', 'oauth 2.1', 'pkce', 's256', 'jwks', 'rs256', 'issuer',
      'discovery', 'well-known', 'id token', 'access token', 'refresh token', 'userinfo',
      'claims', 'amr', 'acr', 'auth_time', 'logout', 'end_session', 'openid-client', 'nextjs',
      'react', 'nestjs', 'code', 'api', 'integration', 'developer',
    ],
    content: `# Hướng dẫn tích hợp OpenID Connect 1.0 & OAuth 2.1 cho nhà phát triển
- **Issuer chuẩn**: \`https://auth.kwork.io.vn/oidc\` (local: \`http://localhost:5173/oidc\`, không có dấu \`/\` cuối).
- **Endpoints chính**:
  - Discovery: \`/oidc/.well-known/openid-configuration\` (alias \`/.well-known/oauth-authorization-server/oidc\`)
  - JWKS công khai (RS256): \`/oidc/jwks\`
  - Authorization: \`GET /oidc/auth\`
  - Token: \`POST /oidc/token\`
  - UserInfo: \`GET /oidc/me\` (Bearer Access Token opaque)
  - Revocation (RFC 7009): \`POST /oidc/token/revocation\`
  - Introspection (RFC 7662): \`POST /oidc/token/introspection\`
  - RP-Initiated Logout: \`GET /oidc/session/end\` (xác nhận qua \`POST /oidc/session/end/confirm\`)
- **Yêu cầu bắt buộc (OAuth 2.1 / RFC 9700)**:
  - Chỉ dùng \`response_type=code\` (Authorization Code).
  - **PKCE \`S256\` bắt buộc** cho mọi ứng dụng (kể cả backend bí mật).
  - Bắt buộc có \`state\`, \`nonce\`, và \`redirect_uri\` khớp chính xác từng byte với danh sách đã đăng ký.
  - Không gửi tham số \`resource\` hoặc \`audience\` kiểu Auth0 cũ (sẽ trả lỗi \`invalid_target\`).
  - Phương thức xác thực tại \`/oidc/token\` phải khớp đúng lựa chọn đã đăng ký: \`client_secret_basic\` hoặc \`client_secret_post\` (nếu lệch sẽ báo \`401 invalid_client\`).
- **Claims & Scopes**:
  - \`openid\`: \`sub\` (UUID bất biến), \`amr\`, \`acr\`, \`auth_time\`.
  - \`profile\`: \`name\`. \`email\`: \`email\`, \`email_verified\`. (K-SSO trả các claim này trong cả ID Token lẫn \`/oidc/me\`).
  - \`offline_access\`: cấp Refresh Token xoay vòng 1 lần dùng (idle 7 ngày / tối đa 30 ngày, phát hiện dùng lại token cũ sẽ thu hồi cả họ grant). Cần bật scope \`offline_access\`, chọn consent \`explicit\`, và gửi \`prompt=consent\`.
- **Biến môi trường gợi ý cho app kết nối**: \`OIDC_ISSUER\`, \`OIDC_CLIENT_ID\`, \`OIDC_CLIENT_SECRET\`. Xem mã mẫu tự điền sẵn tại tab **Tích hợp & Endpoints** trong trang chi tiết ứng dụng.`,
  },
  {
    id: 'tab-admin-overview-and-users',
    title: 'Quản trị: Tổng quan (/internal), Thành viên (/internal/users), Lời mời (/internal/invitations), Phiên (/internal/sessions)',
    category: 'admin',
    adminOnly: true,
    routes: ['/internal', '/internal/users', '/internal/users/:userId', '/internal/invitations', '/internal/sessions'],
    keywords: [
      'quan tri', 'admin', 'internal', 'trung tam quan tri', 'thanh vien', 'people', 'users',
      'ho so 360', 'moi thanh vien', 'invite', 'loi moi', 'invitations', 'tam khoa', 'suspend',
      'mo khoa', 'phan vai tro', 'role', 'phien toan he thong', 'global sessions', 'ngat phien',
    ],
    content: `# Quản trị Danh bạ & Phiên (\`/internal\`, \`/internal/users\`, \`/internal/invitations\`, \`/internal/sessions\`)
Chuyển sang không gian quản trị bằng nút **Quản trị** ở đầu thanh bên trái (dành cho \`support\`, \`client_admin\`, \`security_admin\`, \`super_admin\`).
- **Tổng quan hệ thống (\`/internal\`)**: Theo dõi 4 KPI (Thành viên, Tỷ lệ bật 2FA, Phiên đang mở, Ứng dụng OIDC), hàng đợi lời mời & khôi phục 2FA, hoạt động bảo mật 24h gần nhất, và khóa ký JWT đang hoạt động.
- **Thành viên (\`/internal/users\`, cần quyền \`users:read\`)**:
  - Tìm kiếm theo tên/email, lọc trạng thái (**Hoạt động / Đã mời / Tạm khóa**).
  - Bấm **Mời thành viên** (quyền \`users:invite\`): nhập Tên hiển thị, Email, Vai trò ban đầu → gửi email mời hạn 24h.
  - Menu thao tác từng thành viên: **Chi tiết** (mở Hồ sơ 360°), **Phân vai trò** (\`roles:write\`, không thể gỡ vai trò cơ sở \`user\` hay gỡ admin bảo mật/tối cao cuối cùng), **Gửi xác minh email**, **Mở khôi phục 2FA**, **Tạm khóa / Mở khóa tài khoản** (\`users:suspend\`, tự động ngắt mọi phiên).
- **Hồ sơ 360° (\`/internal/users/:userId\`)**: 5 tab chi tiết về 1 thành viên: **Xác thực & Hồ sơ**, **Phiên đang mở** (ngắt từng phiên hoặc đăng xuất mọi thiết bị), **Ứng dụng SSO** (thu hồi quyền từng app), **Vai trò RBAC**, **Nhật ký hoạt động** (25 sự kiện gần nhất), cùng nút nhanh **Đặt lại mật khẩu**, **Xác minh email**, **Khôi phục 2FA**, **Tạm khóa**.
- **Lời mời gia nhập (\`/internal/invitations\`)**: Theo dõi trạng thái (**Đang chờ / Đã gia nhập / Hết hạn / Đã thu hồi**), bấm **Gửi lại lời mời mới (24h)** hoặc **Thu hồi lời mời**.
- **Phiên toàn hệ thống (\`/internal/sessions\`)**: Giám sát mọi phiên trình duyệt đang hoạt động toàn tổ chức, lọc **Phiên đầy đủ / Khôi phục**, bấm **Ngắt phiên** cưỡng bức ngay lập tức.`,
  },
  {
    id: 'tab-admin-clients-and-recoveries',
    title: 'Quản trị: Ứng dụng OIDC tổ chức (/internal/clients) & Khôi phục 2FA (/internal/recoveries)',
    category: 'admin',
    adminOnly: true,
    routes: ['/internal/clients', '/internal/clients/:clientId', '/internal/recoveries'],
    keywords: [
      'ung dung oidc', 'internal clients', 'trusted', 'noi bo tin cay', 'client_admin',
      'khoi phuc tai khoan', 'recoveries', 'phe duyet', 'approve', '24h', 'duyet khan cap',
      'emergency', 'huy khoi phuc', 'evidence',
    ],
    content: `# Quản trị Ứng dụng OIDC (\`/internal/clients\`) & Khôi phục 2FA (\`/internal/recoveries\`)
- **Ứng dụng OIDC tổ chức (\`/internal/clients\`, quyền \`clients:write\`)**:
  - Giao diện & 5 tab chi tiết tương tự \`/account/applications\`, nhưng áp dụng toàn tổ chức và **cho phép chọn chế độ hỏi quyền "Nội bộ tin cậy (bỏ qua)" (\`trusted\`)** (khi không dùng \`offline_access\`).
  - Quản trị viên có thể tắt bất kỳ ứng dụng cá nhân nào (gắn cờ \`disabledByAdmin\` khiến chủ sở hữu không tự bật lại được).
  - Không thể chỉnh/tắt ứng dụng cổng nội bộ \`k-sso-portal\` từ giao diện web (chỉ qua CLI vận hành).
- **Khôi phục tài khoản (\`/internal/recoveries\`, quyền \`recovery:request\` / \`recovery:approve\`)**:
  - Hiển thị thanh tiến trình 4 bước: **1. Mở hồ sơ** → **2. Duyệt (N/2)** → **3. Chờ an toàn 24h** → **4. Đặt lại 2FA**.
  - **Phê duyệt**: Cần 2 quản trị viên bảo mật/tối cao độc lập (khác chủ tài khoản, khác người mở hồ sơ, khác nhau).
  - **Hoàn tất khôi phục**: Khả dụng sau khi hết thời gian chờ 24h (và trước hạn 7 ngày); xóa toàn bộ mật khẩu/2FA cũ, ngắt mọi phiên và gửi link đặt lại mật khẩu.
  - **Duyệt khẩn cấp (Super Admin)**: Chỉ dành cho \`super_admin\`, bỏ qua 2 lượt duyệt và chờ 24h (không thể tự duyệt cho chính mình).
  - **Hủy**: Bất kỳ nhân sự có quyền \`recovery:request\` đều có thể hủy yêu cầu đang mở mà không ảnh hưởng 2FA hiện tại của người dùng.`,
  },
  {
    id: 'tab-admin-policies-and-audit',
    title: 'Quản trị: Chính sách, Ma trận RBAC (/internal/policies) & Nhật ký kiểm toán (/internal/audit)',
    category: 'admin',
    adminOnly: true,
    routes: ['/internal/policies', '/internal/audit'],
    keywords: [
      'chinh sach', 'policies', 'rbac', 'phan quyen', 'vai tro', 'super_admin', 'security_admin',
      'client_admin', 'support', 'user', 'ttl', 'jwks', 'nhat ky', 'audit', 'xuat json', 'health',
      'suc khoe he thong', 'mail outbox',
    ],
    content: `# Chính sách, Ma trận RBAC (\`/internal/policies\`) & Nhật ký kiểm toán (\`/internal/audit\`)
## 1. Chính sách & Hệ thống (\`/internal/policies\`)
- Hiển thị cấu hình thực tế đang chạy: Chế độ đăng ký, Chính sách mật khẩu Argon2id (15–128 ký tự), Google Federation, Passkeys/WebAuthn, Cửa sổ Step-up (5 phút), Vòng đời Token/Phiên/Lưu trữ, 8 OIDC Discovery Endpoints, và Khóa ký JWT đang hoạt động (Active KID & danh sách JWKS).
- **Ma trận 5 vai trò RBAC (10 quyền)**:
  - \`user\` (**Thành viên**): \`profile\` (tài khoản cá nhân, ứng dụng cá nhân, MCP cá nhân).
  - \`support\` (**Hỗ trợ**): \`profile\`, \`users:read\`, \`recovery:request\` (xem danh bạ/phiên/lời mời, mở & hủy khôi phục 2FA).
  - \`client_admin\` (**Quản trị ứng dụng**): \`profile\`, \`clients:write\` (quản lý toàn bộ ứng dụng OIDC tổ chức).
  - \`security_admin\` (**Quản trị bảo mật**): toàn quyền IAM (\`users:read/invite/suspend\`, \`recovery:request/approve\`, \`clients:write\`, \`roles:write\`, \`audit:read\`), quản lý AI & Token, có thể kích hoạt Super Admin đầu tiên nếu chưa có ai.
  - \`super_admin\` (**Quản trị tối cao**): toàn bộ quyền \`security_admin\` + \`system:super_admin\` (quản lý các Super Admin khác, duyệt khẩn cấp khôi phục 2FA, vận hành Telegram Super Admin Bot).

## 2. Nhật ký kiểm toán & Sức khỏe (\`/internal/audit\`, quyền \`audit:read\`)
- **4 thẻ sức khỏe live**: Dịch vụ OIDC & MongoDB, Hàng đợi gửi thư (Mail Outbox: pending/dead/retry), Nhật ký thu hồi Grant, Khóa ký JWT chính.
- **Tra cứu & Xuất JSON**: Lọc theo Mã sự kiện (\`action\`), Actor ID (UUID), khoảng thời gian UTC (\`From\`/\`To\` chuẩn ISO \`...Z\`), và bấm **Xuất JSON** để tải file lưu trữ.`,
  },
  {
    id: 'tab-admin-telegram',
    title: 'Quản trị: Telegram Super Admin Bot (/internal/telegram)',
    category: 'admin',
    adminOnly: true,
    routes: ['/internal/telegram'],
    keywords: [
      'telegram', 'bot', 'botfather', 'super admin', 'chat id', 'polling', 'webhook',
      'canh bao', 'alerts', 'lenh telegram', 'whitelist', 'bootstrap super admin',
    ],
    content: `# Telegram Super Admin Bot (\`/internal/telegram\`)
Khu vực dành riêng cho **Quản trị tối cao (\`super_admin\`)**. Nếu hệ thống chưa có Super Admin nào, \`security_admin\` sẽ thấy nút **Kích hoạt quyền Super Admin tối cao cho tôi** (Bootstrap 1 lần).
- **3 tab con**:
  1. **Cấu hình Bot & Cảnh báo**: Bật/tắt Bot, nhập **Bot Token** từ \`@BotFather\` (bấm **Kiểm tra** để xác thực trước khi lưu; token lưu mã hóa AES-256-GCM), chọn chế độ **Long Polling** (khuyên dùng, chạy cả localhost) hoặc **Webhook HTTPS** (có nút **Xoay secret**), chọn tài khoản Super Admin gắn kết, nhập **Whitelist Chat ID** (tối đa 20 ID dạng số), bật/tắt 5 nhóm cảnh báo realtime (đăng nhập/2FA lỗi, khôi phục 2FA, thay đổi quản trị/OIDC/AI, sự kiện MCP), và bấm **Gửi thử** để kiểm tra.
  2. **Lệnh Super Admin**: Đầy đủ các lệnh điều hành trực tiếp từ Telegram: \`/start\`, \`/overview\`, \`/health\`, \`/users\`, \`/user\`, \`/invite\`, \`/suspend\`, \`/unsuspend\`, \`/role\`, \`/sessions\`, \`/revoke_session\`, \`/clients\`, \`/recoveries\`, \`/approve\`, \`/mcp\`, \`/audit\`, \`/whoami\`, cùng bộ lệnh quản lý AI & Token (\`/ai\`, \`/ai_stats\`, \`/ai_on\`, \`/ai_off\`, \`/ai_url\`, \`/ai_model\`, \`/ai_key\`, \`/ai_quota\`, \`/ai_test\`, \`/ai_reset\`, \`/ai_block\`, \`/ai_unblock\`).
  3. **Nhật ký Bot**: Theo dõi lịch sử lệnh đã chạy, cấu hình và các nỗ lực truy cập trái phép từ Chat ID lạ.`,
  },
  {
    id: 'tab-admin-ai',
    title: 'Quản trị: AI Chatbot & Quản lý Token Used (/internal/ai)',
    category: 'admin',
    adminOnly: true,
    routes: ['/internal/ai'],
    keywords: [
      'ai', 'chatbot', 'tro ly ai', 'token', 'token used', 'quota', 'han muc', 'api key',
      'model', 'base url', 'endpoint', 'openai', 'khach an danh', 'anonymous', 'chan ai',
      'reset quota', 'internal ai', 'kho tri thuc', 'prompt',
    ],
    content: `# Tab "AI & Token" (\`/internal/ai\`)
Quản trị toàn diện Trợ lý AI K-SSO (tương thích OpenAI HTTP/HTTPS \`/v1\`) và kiểm soát chi phí Token cho cả **Khách ẩn danh** lẫn **User hệ thống**.
- **Quyền truy cập**: Quản trị viên đã xác thực 2FA xem được báo cáo; \`security_admin\` và \`super_admin\` có quyền sửa cấu hình, đổi API Key/URL/Model, chỉnh hạn mức và chặn/reset quota.
- **Các khu vực chính trên \`/internal/ai\`**:
  1. **Thống kê Token Used (KPI & Biểu đồ 14 ngày)**: Chọn kỳ xem (**Hôm nay / 7 ngày / 30 ngày / Toàn thời gian**), hiển thị Tổng Token (Input + Output), tách riêng **Khách ẩn danh** vs **User hệ thống**, tổng lượt hỏi, latency trung bình và số lượt bị chặn quota.
  2. **Cấu hình kết nối AI (OpenAI HTTP/HTTPS \`/v1\`)**:
     - Bật/tắt AI Chatbot toàn trang.
     - Sửa **Endpoint Base URL** (hỗ trợ cả \`http://.../v1\` và \`https://.../v1\`).
     - Sửa/xóa **API Key (Bearer Token)** (lưu mã hóa AES-256-GCM trong MongoDB, giao diện chỉ hiện dạng ẩn).
     - Đổi **Model** (nhập tự do hoặc bấm **Tải danh sách model** từ \`GET /models\`).
     - Chỉnh **Temperature**, **Max Tokens**, **Timeout**, và **Quy tắc bổ sung (Custom Instructions)**.
     - Bấm **Kiểm tra kết nối** để test live endpoint trước/sau khi lưu.
  3. **Quản lý Hạn mức (Quotas)**: Thiết lập Token/ngày và Lượt hỏi/ngày riêng cho **Khách ẩn danh**, **User hệ thống**, **Ngân sách tổng/ngày toàn hệ thống**, và tùy chọn **Miễn hạn mức cá nhân cho Admin**.
  4. **Quản lý Token theo Đối tượng (Khách ẩn danh & User hệ thống)**:
     - Bảng **User hệ thống**: Xem email, token hôm nay/tổng, số lượt hỏi, đặt hạn mức riêng, **Đặt lại hạn mức hôm nay** (không xóa lịch sử tổng token), hoặc **Chặn / Bỏ chặn**.
     - Bảng **Khách ẩn danh**: Xem mã khách ẩn danh (\`guest_...\`), token hôm nay/tổng, đặt lại hạn mức hoặc chặn nếu lạm dụng.
     - Tab **Nhật ký gọi AI** & **Kho tri thức đã nạp**: Xem từng câu hỏi gần nhất (tab đang đứng, model, prompt/completion tokens, latency, trạng thái) và danh sách các module tri thức.
- **Điều khiển từ Telegram Super Admin Bot**: Dùng \`/ai\`, \`/ai_stats\`, \`/ai_on\`, \`/ai_off\`, \`/ai_url <url>\`, \`/ai_model <model>\`, \`/ai_key <key>\`, \`/ai_quota <anon> <user> [global]\`, \`/ai_test\`, \`/ai_reset <email|guest>\`, \`/ai_block\` / \`/ai_unblock\`.`,
  },
  {
    id: 'troubleshooting-and-faq',
    title: 'Xử lý lỗi thường gặp & Câu hỏi nhanh (FAQ)',
    category: 'support',
    routes: ['/error', '/login', '/account/security', '/account/applications'],
    keywords: [
      'loi', 'error', 'fix', 'sua', 'khong duoc', 'bi chan', 'invalid_redirect_uri',
      'invalid_client', 'invalid_target', 'google_link_required', 'step_up_required',
      'rate_limited', 'quota', 'het han', 'expired', 'webauthn', 'passkey loi', 'dang xuat',
      'identity_response_invalid', 'troubleshoot', 'help',
    ],
    content: `# Xử lý lỗi thường gặp trên Tài khoản KWork (K-SSO)
- **\`google_link_required\`**: Đã có tài khoản cục bộ dùng cùng email. K-SSO không tự gộp để bảo mật → hãy đăng nhập bằng **Email & Mật khẩu**, sau đó vào **Mật khẩu & bảo mật** (\`/account/security\`) bấm **Liên kết Google**.
- **\`step_up_required\` hoặc \`password_step_up_required\`**: Thao tác nhạy cảm yêu cầu vừa xác thực trong vòng **5 phút** (một số thao tác quản trị cần mật khẩu cục bộ + 2FA). Bấm **Xác minh ngay** trên thông báo để xác nhận lại rồi thực hiện tiếp.
- **\`invalid_redirect_uri\` khi tích hợp app OIDC**: Địa chỉ quay lại phải khớp chính xác 100% (giao thức \`http\`/\`https\`, cổng, chữ hoa/thường, không có dấu \`#\`). Vào chi tiết ứng dụng → tab **Cấu hình OIDC** kiểm tra lại danh sách **Redirect URIs**.
- **\`invalid_client\` / \`IDENTITY_RESPONSE_INVALID\` khi đổi code lấy token**: Kiểm tra **Cách gửi mã bí mật** (\`client_secret_basic\` vs \`client_secret_post\`) trong **Cấu hình OIDC** có khớp thư viện phía app hay không, và kiểm tra Client Secret có vừa bị xoay mới hay không.
- **\`invalid_target\`**: Ứng dụng đang gửi tham số \`resource\` hoặc \`audience\` (thường sót từ cấu hình Auth0 cũ). Hãy bỏ tham số đó khỏi yêu cầu OIDC.
- **\`webauthn_disabled\` (Passkey báo chưa bật)**: Quản trị viên máy chủ cần bật \`KSSO_WEBAUTHN_ENABLED=true\`.
- **\`invalid_action\` / \`410\` (Liên kết hết hạn)**: Link mời có hạn 24h, link đặt lại mật khẩu / xác minh email có hạn 15 phút và chỉ dùng 1 lần. Hãy yêu cầu gửi lại liên kết mới.
- **\`rate_limited\` / \`ai_quota_exceeded\` (429)**: Đã chạm ngưỡng an toàn tạm thời hoặc hạn mức token AI trong ngày. Chờ hết thời gian hiển thị, đăng nhập để có hạn mức User hệ thống cao hơn Khách ẩn danh, hoặc liên hệ quản trị viên điều chỉnh tại \`/internal/ai\`.`,
  },
];

export const KNOWLEDGE_BASE_CATALOG = KNOWLEDGE_DOCS.map((doc) => ({
  id: doc.id,
  title: doc.title,
  category: doc.category,
  routes: doc.routes,
  adminOnly: Boolean(doc.adminOnly),
  charCount: doc.content.length,
}));

export const ROUTE_SUGGESTIONS: Record<string, RouteSuggestion> = {
  '/': {
    vi: [
      'K-SSO là gì và có những tính năng bảo mật nào?',
      'Hướng dẫn tôi cách tích hợp ứng dụng với K-SSO (OIDC)',
      'K-SSO hỗ trợ kết nối MCP cho AI Agent thế nào?',
      'Cách bật Passkey và bảo mật 2 lớp (2FA) ra sao?',
    ],
    en: [
      'What is KWork Account (K-SSO) and its key security features?',
      'How do I integrate my app using OIDC / OAuth 2.1?',
      'How does K-SSO MCP Server work with Cursor & Claude Code?',
      'How do Passkeys, 2FA TOTP, and recovery work?',
    ],
  },
  '/login': {
    vi: [
      'Tôi có thể đăng nhập bằng những cách nào?',
      'Quên mật khẩu hoặc mất mã 2FA thì làm sao?',
      'Tại sao đăng nhập Google báo cần liên kết tài khoản?',
    ],
    en: [
      'Which sign-in methods are supported?',
      'What if I forgot my password or lost 2FA?',
      'Why does Google sign-in say linking is required?',
    ],
  },
  '/account': {
    vi: [
      'Hướng dẫn đổi tên hiển thị hoặc đổi email tài khoản',
      'Các tab trong Tài khoản của tôi dùng để làm gì?',
      'Làm sao kiểm tra ứng dụng đang kết nối?',
    ],
    en: [
      'How do I update my display name or email?',
      'Explain all tabs in my Account workspace',
      'How do I review my connected SSO apps?',
    ],
  },
  '/account/applications': {
    vi: [
      'Hướng dẫn từng bước tạo ứng dụng OIDC mới',
      'Nên chọn client_secret_basic hay client_secret_post?',
      'Quy tắc nhập Redirect URI (HTTP / HTTPS) là gì?',
      'Cách xoay Client Secret và thu hồi người dùng SSO',
    ],
    en: [
      'Step-by-step guide to register a new OIDC app',
      'Should I choose client_secret_basic or client_secret_post?',
      'What are the Redirect URI rules (HTTP / HTTPS)?',
      'How do I rotate a Client Secret safely?',
    ],
  },
  '/account/security': {
    vi: [
      'Hướng dẫn thêm Passkey / Touch ID / khóa bảo mật',
      'Cách cài hoặc đổi ứng dụng xác thực 2FA (TOTP)',
      'Mã dự phòng dùng khi nào và tạo lại ra sao?',
      'Cách liên kết hoặc ngắt tài khoản Google',
    ],
    en: [
      'How do I add a Passkey or security key?',
      'How do I set up or replace my 2FA authenticator?',
      'When do I use recovery codes and how to regenerate?',
      'How do I link or unlink my Google account?',
    ],
  },
  '/account/sessions': {
    vi: [
      'Làm sao đăng xuất một thiết bị lạ từ xa?',
      'Đăng xuất mọi thiết bị có hủy phiên dài hạn không?',
      'Phiên đăng nhập hết hạn sau bao lâu?',
    ],
    en: [
      'How do I sign out an unrecognized device remotely?',
      'Does Sign out everywhere revoke offline grants too?',
      'What are the session idle and absolute timeouts?',
    ],
  },
  '/account/mcp': {
    vi: [
      'Cách kết nối K-SSO MCP với Cursor, Claude Code hoặc Codex',
      'Nên dùng OAuth 2.1 hay Personal MCP Token?',
      'MCP cá nhân có những tool và phạm vi quyền nào?',
    ],
    en: [
      'How to connect K-SSO MCP to Cursor, Claude Code, or Codex?',
      'OAuth 2.1 vs Personal MCP Token — which should I use?',
      'Which tools and scopes are available in Personal MCP?',
    ],
  },
  '/internal': {
    vi: [
      'Tóm tắt các tab trong Trung tâm quản trị IAM',
      'So sánh quyền của 5 vai trò RBAC trên K-SSO',
      'Cách kiểm tra tình trạng bảo mật 2FA toàn tổ chức',
    ],
    en: [
      'Summarize all tabs in the IAM Admin Console',
      'Compare permissions across the 5 RBAC roles',
      'How do I monitor org-wide 2FA adoption?',
    ],
  },
  '/internal/users': {
    vi: [
      'Cách mời thành viên mới và gán vai trò RBAC',
      'Tạm khóa tài khoản có ngắt toàn bộ phiên không?',
      'Cách mở Hồ sơ 360° và hỗ trợ khôi phục 2FA',
    ],
    en: [
      'How do I invite a new member and assign RBAC roles?',
      'Does suspending a user revoke all active sessions?',
      'How do I inspect Identity 360° and start 2FA recovery?',
    ],
  },
  '/internal/clients': {
    vi: [
      'Khác nhau giữa ứng dụng tổ chức và ứng dụng cá nhân?',
      'Khi nào dùng chế độ Nội bộ tin cậy (Trusted)?',
      'Cách thu hồi toàn bộ người dùng SSO của một ứng dụng',
    ],
    en: [
      'Difference between org OIDC clients and personal apps?',
      'When can I enable Trusted (skip consent) mode?',
      'How do I revoke all SSO users for an app?',
    ],
  },
  '/internal/recoveries': {
    vi: [
      'Quy trình 4 bước khôi phục 2FA (2 Admin + chờ 24h)',
      'Khi nào Super Admin dùng Duyệt khẩn cấp?',
      'Vì sao yêu cầu khôi phục báo không hợp lệ hoặc bị hủy?',
    ],
    en: [
      'Explain the 4-step 2FA recovery workflow (2 admins + 24h)',
      'When can a Super Admin use Emergency Override?',
      'Why might a recovery request be invalidated?',
    ],
  },
  '/internal/telegram': {
    vi: [
      'Cách cấu hình Telegram Super Admin Bot với @BotFather',
      'Nên chọn Long Polling hay Webhook HTTPS?',
      'Danh sách lệnh điều khiển AI & IAM trên Telegram',
    ],
    en: [
      'How do I configure the Telegram Super Admin Bot?',
      'Long Polling vs HTTPS Webhook — which to choose?',
      'List available Telegram Super Admin & AI commands',
    ],
  },
  '/internal/ai': {
    vi: [
      'Cách cấu hình Endpoint HTTP /v1, API Key và đổi Model',
      'Cơ chế quản lý Token Khách ẩn danh vs User hệ thống',
      'Các lệnh Telegram điều khiển AI & hạn mức Token',
    ],
    en: [
      'How to configure HTTP /v1 endpoint, API key & model',
      'How Anonymous vs System User token quotas work',
      'Telegram commands to manage AI config & token quotas',
    ],
  },
  '/internal/policies': {
    vi: [
      'Giải thích chi tiết ma trận 5 vai trò RBAC',
      'Vòng đời Access Token, Refresh Token và Session',
      'Cách xem khóa ký JWT (JWKS) đang hoạt động',
    ],
    en: [
      'Explain the 5-role RBAC permission matrix',
      'Explain token, refresh, and session lifetimes',
      'How do I check the active JWT signing key (JWKS)?',
    ],
  },
  '/internal/audit': {
    vi: [
      'Cách lọc nhật ký kiểm toán và xuất file JSON',
      'Các chỉ số sức khỏe hệ thống (Mail & Grant Outbox) nghĩa là gì?',
    ],
    en: [
      'How to filter audit logs and export JSON?',
      'What do the Mail & Grant Outbox health metrics mean?',
    ],
  },
};

export function normalizeRouteKey(rawPath?: string): string {
  const clean = (rawPath ?? '/').trim().split('?')[0].split('#')[0] || '/';
  const trimmed = clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
  if (trimmed.startsWith('/account/applications/')) return '/account/applications';
  if (trimmed.startsWith('/internal/clients/')) return '/internal/clients';
  if (trimmed.startsWith('/internal/users/')) return '/internal/users';
  if (trimmed.startsWith('/interaction/')) return '/interaction';
  return trimmed;
}

export function getSuggestionsForRoute(rawPath: string | undefined, locale: 'vi' | 'en'): string[] {
  const key = normalizeRouteKey(rawPath);
  const entry = ROUTE_SUGGESTIONS[key] ?? ROUTE_SUGGESTIONS['/'];
  return entry[locale];
}

function stripDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase();
}

const RETRIEVAL_STOPWORDS = new Set([
  'la', 'gi', 'va', 'cua', 'cho', 'voi', 'trong', 'tren', 'qua', 'tu', 'den', 'tai',
  'lam', 'sao', 'nhu', 'the', 'nao', 'cach', 'huong', 'dan', 'toi', 'ban', 'minh',
  'co', 'khong', 'duoc', 'bi', 've', 'mot', 'cac', 'nay', 'kia', 'doi', 'moi',
  'how', 'what', 'why', 'where', 'when', 'can', 'the', 'and', 'for', 'with', 'from',
  'this', 'that', 'use', 'using', 'get', 'set',
]);

export function retrieveKnowledgeContext(options: {
  routePath?: string;
  query: string;
  recentUserTurns?: string[];
  isAdmin: boolean;
}): { activeRouteKey: string; docs: KnowledgeDoc[] } {
  const activeRouteKey = normalizeRouteKey(options.routePath);
  const haystack = stripDiacritics([options.query, ...(options.recentUserTurns ?? [])].join(' '));
  const tokens = haystack
    .split(/[^a-z0-9_/:.-]+/)
    .filter((w) => w.length >= 2 && !RETRIEVAL_STOPWORDS.has(w));
  const tokenSet = new Set(tokens);

  const selected = new Map<string, KnowledgeDoc>();

  // 1. Always include product overview so brand, architecture & honesty boundaries are always anchored.
  const overview = KNOWLEDGE_DOCS.find((d) => d.id === 'overview-and-architecture');
  if (overview) selected.set(overview.id, overview);

  // 2. Always include the exact guide matching the user's current route/tab.
  for (const doc of KNOWLEDGE_DOCS) {
    if (
      doc.routes.some(
        (r) => r === activeRouteKey || (r !== '/' && activeRouteKey.startsWith(`${r}/`)),
      )
    ) {
      selected.set(doc.id, doc);
    }
  }

  // 3. Score remaining docs by exact phrase, whole-word, and long-token keyword matches.
  const scored = KNOWLEDGE_DOCS.filter((d) => !selected.has(d.id))
    .map((doc) => {
      let score = 0;
      for (const kw of doc.keywords) {
        const normKw = stripDiacritics(kw);
        if (normKw.includes(' ')) {
          if (haystack.includes(normKw)) score += 10;
        } else if (tokenSet.has(normKw)) {
          score += 8;
        } else if (normKw.length >= 4 && haystack.includes(normKw)) {
          score += 5;
        } else if (tokens.some((t) => t.length >= 4 && normKw.includes(t))) {
          score += 1;
        }
      }
      if (doc.adminOnly && !options.isAdmin && score < 8) {
        score = Math.max(0, score - 2);
      }
      return { doc, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score);

  const MAX_DOCS = 6;
  for (const entry of scored) {
    if (selected.size >= MAX_DOCS) break;
    selected.set(entry.doc.id, entry.doc);
  }

  // Ensure troubleshooting or public flows are present if nothing matched beyond overview (e.g., generic "hướng dẫn sử dụng web")
  if (selected.size <= 2) {
    for (const fallbackId of ['public-and-login-flows', 'tab-account-overview', 'tab-account-security', 'tab-account-applications']) {
      if (selected.size >= MAX_DOCS) break;
      const doc = KNOWLEDGE_DOCS.find((d) => d.id === fallbackId);
      if (doc) selected.set(doc.id, doc);
    }
  }

  return { activeRouteKey, docs: [...selected.values()] };
}
