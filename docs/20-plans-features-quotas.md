# Gói thuê bao, quyền sử dụng và hạn mức

Bản đề xuất ngày 25/11/2026 cho sản phẩm và kỹ thuật. **Toàn bộ chức năng hiện có được xếp vào Free với quyền truy cập hiện hành.** Doanh thu dự kiến đến từ dung lượng lớn hơn, quản trị theo tổ chức và tích hợp doanh nghiệp mới. Bảng bên dưới là giả thuyết giá bằng VND để tính thử. Chỉ mở bán một phiên bản gói sau khi đội sản phẩm duyệt giá, kế toán chốt cách thể hiện thuế và các chức năng được quảng cáo đã nghiệm thu.

## Cơ sở chia gói

| Tham khảo chính thức | Đơn vị hoặc cách đóng gói quan sát được | Áp dụng cho K-SSO |
| --- | --- | --- |
| [Auth0 Pricing](https://auth0.com/pricing) | Danh mục phân biệt B2C/B2B, người dùng hoạt động và các khả năng dành cho tổ chức. | Đưa xác thực nền vào Free. Bán chức năng cho đội IT theo nhu cầu quản trị thay vì tính tiền cho mỗi lần nhập MFA. |
| [WorkOS Pricing](https://workos.com/pricing) | User Management dùng số người hoạt động. Enterprise SSO và Directory Sync tính theo kết nối khách hàng. | Dùng MAU để theo dõi quy mô, đếm riêng kết nối SSO và nguồn SCIM. Một nhân viên đăng nhập hằng ngày vẫn chỉ góp một MAU trong kỳ đo. |
| [Stripe – Coupons and promotion codes](https://docs.stripe.com/billing/subscriptions/coupons) · [Customer credit balance](https://docs.stripe.com/billing/customer/balance) | Quy tắc giảm giá, mã khách nhập và lịch sử thay đổi số dư là các đối tượng riêng. | K-SSO dùng catalog có phiên bản, lưu giá đã chốt trên đơn và sổ cái ví. SePay là kênh nhận tiền chuyển khoản. |

Giá các nhà cung cấp thay đổi theo thị trường và hợp đồng. Các số bên dưới là đề xuất riêng cho K-SSO. Trước khi chốt, đo ít nhất một kỳ MAU, phân bố số app/workspace, chi phí DB, AI, email, hỗ trợ và đối soát. So số tiền thực thu sau giảm giá với chi phí phục vụ ở từng mức. Lấy ý kiến một nhóm phát triển cá nhân và một đội IT cần SSO/SCIM.

## Danh mục tính thử v1

| Gói | Chủ thể trả tiền và nhu cầu | Tháng | Năm trả trước | Bucket chức năng |
| --- | --- | ---: | ---: | --- |
| Free | Cá nhân bắt đầu tích hợp hoặc tài khoản đang sử dụng K-SSO | 0 | 0 | Chức năng hiện tại. Theo dõi usage, ví và lịch sử mua của chính chủ. |
| Pro | Cá nhân hoặc một tổ chức nhỏ có nhiều dự án | 199.000 | 1.990.000 | Free + dung lượng dự án, thành viên và ứng dụng thuộc tổ chức sau khi tính năng tổ chức phát hành. |
| Business | Một tổ chức có IT quản lý vòng đời nhân viên | 999.000 | 9.990.000 | Pro + quyền theo tổ chức, enterprise SSO, SCIM và audit cho SOC theo mức ghi dưới. |
| Enterprise | Một tổ chức có yêu cầu hợp đồng, quy mô hoặc vận hành riêng | Báo giá | Theo hợp đồng | Business + số lượng, thời gian lưu, hỗ trợ và SLA được ghi cụ thể trong phụ lục đã ký. |

Mỗi billing account có đúng một chủ thể cá nhân hoặc một tổ chức và một subscription hiệu lực. Các workspace/ứng dụng của cùng chủ thể dùng chung bucket. Một người là thành viên hai tổ chức có thể chuyển ngữ cảnh trên portal. Checkout, ví, coupon, usage và chứng từ luôn hiện tên bên thanh toán. Pro cá nhân hưởng các quota cá nhân; quyền cộng tác cần một tổ chức làm chủ. Chuyển ứng dụng giữa hai bên theo quy trình chuyển giao của tài liệu 18, kèm ngày hiệu lực phân bổ usage. [Đặc tả tổ chức](18-enterprise-delivery-plan.md)

### Chức năng hiện tại chuyển vào Free

| Nhóm hiện có | Hành vi sau chuyển đổi |
| --- | --- |
| Đăng nhập, mật khẩu, Google theo cấu hình, TOTP/WebAuthn, mã khôi phục, xác minh email, consent, phiên và đăng xuất | Tiếp tục áp chính sách bảo mật đang có. MAU vượt ngưỡng, phí chưa thanh toán hoặc billing tạm hỏng đều phải cho người dùng quản lý an toàn tài khoản. |
| OIDC, discovery, JWKS, code + PKCE, refresh theo policy, UserInfo, introspection, revocation, quản lý client/secret | Free vẫn tích hợp được app có thật, chỉnh callback, thay secret và thu hồi. |
| Workspace cá nhân, client cá nhân, thống kê, danh sách người dùng, hoạt động và thu hồi grant | Thuộc Free, có bucket dung lượng cho tài nguyên mới. Giữ nguyên quyền sở hữu tài nguyên cũ. |
| MCP cá nhân/nội bộ, trợ lý AI, Telegram, console nội bộ, audit/xuất audit, health, metrics, mail, import/restore và operator | Tiếp tục theo vai trò, cờ cấu hình và giới hạn an toàn hiện tại. Free không cấp quyền nội bộ cho người thường. Audit của một công ty phát sinh từ mô hình đa tổ chức là tính năng mới. |

Danh mục gốc có [kiểm kê chức năng](17-enterprise-capability-review.md) và [phụ lục điểm vào](19-current-entry-points.md). Khi duyệt catalog, mỗi route hiện hành cần được đánh dấu thuộc nhóm Free hoặc công cụ vận hành dùng chung.

### Bucket quota đề xuất

| Khóa đo lường | Free | Pro | Business | Enterprise | Cách thực thi |
| --- | ---: | ---: | ---: | --- | --- |
| `oidc.clients` | 5 | 25 | 100 | Theo hợp đồng | Số client đã đăng ký còn tồn tại. Client tắt vẫn chiếm chỗ. Loại portal hệ thống và đăng ký động riêng của MCP. |
| `personal.workspaces` | 3 | 20 | 100 | Theo hợp đồng | Chỉ áp cho chủ thể có workspace. Workspace hiện gắn với cá nhân. Áp dụng cho workspace tổ chức sau khi có mô hình tương ứng. |
| `identity.mau` | 1.000 | 10.000 | 50.000 | Theo hợp đồng | Chặn cấp quyền cho người mới được tính lần đầu trong bucket đã đầy. Người đã được tính trong tháng vẫn sử dụng app. Portal, MFA khôi phục và thu hồi phiên được duy trì. |
| `org.members` | 0 | 10 | 100 | Theo hợp đồng | Thành viên đang hoạt động và lời mời còn hạn đã giữ chỗ. Chấp nhận lời mời đổi chỗ giữ thành chỗ dùng. Người dùng cuối đăng nhập vào app được đo qua MAU. |
| `enterprise.sso_connections` | 0 | 0 | 1 | Số đã ký | Số kết nối IdP doanh nghiệp hoạt động. Google hiện tại thuộc Free. |
| `directory.scim_sources` | 0 | 0 | 1 | Số đã ký | Nguồn danh bạ đang hoạt động, phụ thuộc mô hình tổ chức và connector được nghiệm thu. |
| `audit.org_export` | Tắt | Tắt | Bật | Theo hợp đồng | Chỉ dữ liệu org được phép. Quyền audit của quản trị hệ thống theo RBAC hiện tại. |
| `audit.org_history_days` | 0 | 0 | 90 | Theo hợp đồng | Cửa sổ truy vấn audit doanh nghiệp. Phải cấu hình lưu trữ đủ trước khi bán. Retention toàn hệ thống hiện cấu hình độc lập. |
| `ai.daily_requests`, `ai.daily_tokens` | Chính sách hiện tại | Như Free | Như Free | Theo phụ lục đã duyệt | Giữ quota user/guest và trần ngân sách toàn hệ thống. Không hiển thị AI “không giới hạn” chỉ vì khách mua gói cao hơn. |

**Nguyên tắc đếm.** MAU là số `userId` phân biệt hoàn thành cấp quyền đăng nhập OIDC cho ít nhất một client của billing account trong tháng dương lịch UTC. Một người dùng hai app cùng chủ chỉ tính một lần; hai chủ khác nhau mỗi bên tính một lần. Loại refresh, service account, phiên portal nội bộ và lần hủy/thất bại. Hiển thị mốc reset theo giờ Việt Nam. Tăng gói giữa tháng giữ lượng đã dùng, cập nhật trần ngay lúc gói mới có hiệu lực. Tháng đo MAU độc lập với kỳ gia hạn. Số chỗ tài nguyên hiện có không reset hằng tháng.

**Khi đầy.** Notification Hub báo lúc đạt 80%, 95% và 100%. Khi không còn đủ đơn vị, dừng thao tác tiêu hao ở backend, hiển thị hạn mức, ngày reset nếu có, **Mua thêm quota** và **Nâng gói** cho người có quyền. Cho phép sửa, xoay secret, tắt kết nối, giảm tài nguyên và thu hồi truy cập. Dùng reservation/giao dịch cùng lần tạo để hai request đồng thời không chiếm chỗ cuối hai lần. Hợp đồng add-on và ca MAU/AI được quy định trong [Notification Hub và quota](24-notification-hub-quota-addons.md).

**Catalog và quyền.** Mỗi bản phát hành có `planVersion`, price book VND, kỳ, cờ feature, trần và ngày có hiệu lực. Mọi gói có feature catalog rõ kiểu boolean/limit/window. “Theo hợp đồng” phải biên dịch thành giá trị cụ thể khi kích hoạt, giá trị 0 trong bảng quota nghĩa là không có suất. Adapter AI hiện quy ước 0 có thể biểu thị không giới hạn nên cần ánh xạ tường minh. Quyết định cho phép xét thứ tự chủ thể → RBAC/sở hữu → trạng thái tính năng → entitlement → quota. Ledger, sửa chính sách và thao tác an toàn vẫn có quyền riêng. [AI hiện tại](../api/src/ai/ai-assistant.service.ts) · [Phân quyền hiện tại](../api/src/authorization/access.guard.ts)

## Chuyển người dùng hiện hữu sang Free

1. Chụp mốc dữ liệu gồm chủ sở hữu, client, workspace và usage có thể chứng minh. Tạo billing account và subscription Free bằng upsert có khóa duy nhất; tài khoản mới hoặc chưa backfill nhận Free ngay. Số dư đầu kỳ bằng 0. Ghi rõ usage lịch sử chưa đo khi thiếu dữ liệu.
2. Với Free cũ đang có 12 client, giữ cả 12, cho sửa/rotate/revoke, hiển thị “12 đang dùng, Free chuẩn 5”. Giữ trần tương thích 12 theo snapshot của bucket; để tạo client thứ 13, chủ tài khoản có thể mua thêm suất hoặc nâng gói. Giữ bằng chứng snapshot khi chạy lại migration. Với MAU cũ chưa có chuỗi sự kiện đáng tin cậy, đo trọn một tháng ở chế độ quan sát, thông báo trần tương thích và ngày áp dụng trước khi bắt đầu chặn. Không cưỡng ép chuyển ứng dụng của khách sang tổ chức.
3. Chạy chế độ so sánh quyền cũ/mới trước khi hạn chế tạo mới. Đối chiếu trên portal, REST, MCP và tác vụ nền. Khi hạ gói, cho xem tài nguyên vượt trần, xuất dữ liệu theo quyền đã thỏa thuận và xử lý thủ công việc nghỉ dùng SSO/SCIM. Cần lối đăng nhập phục hồi đã xác minh trước khi ngừng kết nối đăng nhập bắt buộc.
4. Hồi quy bắt buộc khi triển khai sau này gồm user thường không có quyền internal ở mọi gói, Free cũ vẫn đăng nhập và xoay secret, hai request tranh slot, MAU trùng trên hai ứng dụng, reset qua biên tháng và mất dịch vụ billing khi người dùng đăng nhập. Tắt enforcement thương mại nếu kết quả khác baseline. Giữ ledger của mọi giao dịch đã nhận.

Theo dõi tỷ lệ nâng gói do chạm quota, biên đóng góp sau chi phí biến đổi, tỷ lệ thanh toán/hoàn tiền, tỷ lệ chạm quota gây cản trở luồng bảo mật, và số tài khoản Free cũ cần hỗ trợ. Pricing công khai lấy đúng phiên bản đã duyệt trong catalog. [Checkout, ví và SePay](21-commerce-sepay-wallet.md)
