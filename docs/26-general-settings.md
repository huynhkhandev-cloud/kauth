# Cấu hình chung cho thông tin liên hệ của dự án

**Một thay đổi ở “Nội bộ → Cấu hình chung” phải cập nhật email và số điện thoại hỗ trợ trên mọi bề mặt công khai mà không cần sửa component hoặc phát hành lại app.** Đây là cấu hình cấp dự án. Email đăng nhập của admin, email người dùng, thông tin ngân hàng và credential SMTP là các dữ liệu có vòng đời và quyền truy cập riêng. Repo hiện có `KSSO_MAIL_FROM` cho người gửi kỹ thuật và một email minh họa viết trực tiếp trong placeholder của màn hình quản trị AI. Khi triển khai, thay ví dụ bằng mô tả trung tính hoặc dữ liệu đã xuất bản. [Cấu hình mail hiện tại](../api/src/config/environment.ts) · [Màn hình AI](../app/src/features/admin/pages/AdminAiPage.tsx)

## Các trường và người phụ trách

| Trường đề xuất | Phạm vi và kiểm tra | Xuất hiện ở đâu |
| --- | --- | --- |
| `support.email` | Bắt buộc để công bố liên hệ/thương mại; một địa chỉ hợp lệ, bỏ khoảng trắng ngoài, ngăn ký tự điều khiển, xác minh quyền nhận khi thay đổi. | Footer, liên hệ, chính sách, biên nhận, mẫu trả lời hỗ trợ và CTA cần trợ giúp. |
| `support.phoneE164` | Bắt buộc cho hồ sơ liên hệ thương mại; lưu chuẩn E.164, định dạng dễ đọc theo locale khi hiển thị. Xác minh bằng mã qua kênh điện thoại hoặc bằng quy trình gọi lại có bằng chứng của người có thẩm quyền. | Nút gọi, trang liên hệ, chính sách mua/hoàn/rút và dữ liệu có cấu trúc công khai. |
| `support.hours`, `support.timeZone` | Giờ tiếp nhận và múi giờ IANA, nhãn hiển thị Việt–Anh. | Khách biết khi nào có người trả lời và cách tính ngày làm việc. |
| `business.displayName, legalName, address, taxId` | Công bố tập trường pháp nhân được phép và được xác nhận. Thay đổi pháp nhân có bước duyệt của chủ thể chịu trách nhiệm. | Thông tin người bán, footer, giao dịch và bản chính sách. |
| `version, status, publishedAt, effectiveAt` | Bản nháp, đang xác minh, đã xuất bản, lưu trữ. Lưu người tạo/duyệt và lịch sử phiên bản trong API nội bộ. | Client public nhận version với dữ liệu published; quản trị xem được diff, người sửa và lịch sử. |

## Giao diện và hợp đồng dữ liệu

1. Admin có quyền `general_settings.read/write/publish` tương ứng vào `/internal/settings/general`, sửa bản nháp, xem trước footer, điện thoại trên di động, trang liên hệ, email giao dịch và mẫu chính sách. Khi công bố liên hệ mới, yêu cầu MFA mới và xác minh thông tin thay đổi. Người đang có quyền quản lý ứng dụng, banner hay quota không mặc nhiên được sửa địa chỉ hỗ trợ của dự án.
2. API đề xuất `GET /api/v1/public/settings/general` trả DTO allowlist gồm contact, hours, business công khai, locale/version; hỗ trợ ETag. `GET/PUT /api/v1/internal/settings/general/draft`, thao tác verify/publish/rollback dùng CSRF, quyền nội bộ và `If-Match` để tránh ghi đè. Lưu version bất biến và con trỏ published; đổi con trỏ, audit và invalidation event trong cùng transaction. Rollback tạo thay đổi có lưu vết.
3. Backend có một reader của bản published; app dùng một provider chung. Template dùng biến ngữ nghĩa `support.email`, `support.phoneE164` và tạo `mailto:`/`tel:` từ giá trị đã kiểm. Chỉ cho phép văn bản, không chèn HTML tùy ý. Nội dung i18n chỉ dịch nhãn. Worker gửi thư, trang prerender, metadata, trang mua/hoàn/rút, Hub và AI knowledge cùng lấy dữ liệu qua reader/API. Giữ riêng `From` SMTP đã xác thực; chỉ dùng contact đã xác minh làm `Reply-To` khi cấu hình mail cho phép.
4. Trang công khai/cache CDN nhận invalidation khi published; TTL dự phòng đề xuất 5 phút. Billing private không dùng cache chung. Khi API tạm lỗi, dùng last-known-good theo version đã công bố. Khi chưa có giá trị verified, ẩn thao tác liên hệ tương ứng, báo admin qua kênh nội bộ và chặn mở bán mới cần liên hệ; portal đăng nhập vẫn hoạt động. UI không điền số/email đoán trước hoặc hiện nút trống.
5. Biên nhận và bản chính sách đã chấp thuận giữ snapshot thông tin người bán/liên hệ và version tại thời điểm giao dịch. Màn hình đơn cũ có thêm “Liên hệ hỗ trợ hiện tại”, đọc cấu hình mới. Email mới tham chiếu cài đặt published khi soạn và giữ snapshot cho lần retry cùng thông báo.

## Nghiệm thu

- Thay đồng thời email và điện thoại trong draft; trước publish mọi trang vẫn hiện bản đã duyệt. Sau publish, kiểm sự nhất quán giữa footer, contact, nút gọi, policy, checkout, biên nhận mới, SEO Organization, hỗ trợ AI và Hub, kể cả sau đổi replica và hết cache. HTML đầu đã có giá trị thật trên trang cần lập chỉ mục.
- Mở đơn đã mua trước thay đổi, đối chiếu snapshot với chính sách cũ và liên hệ mới. Gửi thử quy trình hỗ trợ trên môi trường nghiệm thu bằng dữ liệu được phép.
- User thường đọc được đúng public DTO. Trường SMTP password, địa chỉ cá nhân quản trị, secret SePay và thông tin ngân hàng không xuất hiện trong DTO, HTML, analytics hoặc structured data. Hai admin sửa cùng version nhận conflict. Số điện thoại sai, email chứa xuống dòng, liên hệ chưa xác minh và rollback đều có kết quả kiểm chứng được.
- Kiểm kê chuỗi email/số liên lạc dự án trong frontend, i18n, nội dung mẫu AI, HTML, metadata, file public, mẫu mail và chính sách. Mỗi consumer phải đọc nguồn cấu hình hoặc snapshot nghiệp vụ; chuỗi minh họa của tài liệu kỹ thuật cần phân biệt rõ với thông tin hỗ trợ thật.
