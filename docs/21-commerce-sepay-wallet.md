# Subscription, ví trả trước, SePay và khuyến mãi

Đặc tả triển khai dự kiến ngày 25/11/2026. Một **billing account** đứng tên cá nhân hoặc tổ chức sở hữu ví, đơn mua và subscription. Khách có thể nạp VND trước, thanh toán đơn bằng QR SePay, dùng số dư để mua gói hoặc quota và yêu cầu rút phần tiền đủ điều kiện. Admin xét duyệt và chuyển khoản ngân hàng thủ công. Hoàn tiền theo đơn và rút tiền theo số dư có hai mã hồ sơ riêng. Phạm vi pháp lý và thỏa thuận với đối tác cần được xác nhận trước khi mở luồng tiền thật. [Danh mục](20-plans-features-quotas.md) · [Chính sách](22-purchase-refund-policy.md) · [Rút tiền thủ công](25-wallet-withdrawal.md)

## Khách mua và gia hạn như thế nào?

1. Từ bảng giá công khai, khách chọn gói, kỳ và chủ thể trả tiền. Backend lập báo giá 15 phút gồm phiên bản gói, tiền hàng, mức giảm, thành phần thuế theo cấu hình kế toán, tổng VND phải trả, số dư khả dụng, phần cần chuyển và mốc hết hạn. Cho sửa lựa chọn trước xác nhận. Lưu bản chính sách đã chấp thuận. Báo giá hết hạn phải tính và hiển thị lại.
2. Có hai phương thức mua. **Dùng ví** trừ đủ tổng tiền trong một giao dịch. **QR** dùng phần số dư khách chủ động chọn, giữ phần đó trong thời hạn đơn và tạo một mã chuyển khoản cho phần còn thiếu. Khách có thể nạp ví độc lập bằng intent có mã khác. Callback trình duyệt chỉ đưa về màn hình trạng thái.
3. Đơn có một trong các trạng thái `awaiting_payment → paid`, `expired` hoặc `cancelled`; khoản nhận cần tra soát có hồ sơ riêng. Chỉ commit trạng thái paid khi tổng các nguồn đã phân bổ bằng số phải trả. Trong cùng commit, ghi sổ, tiêu thụ coupon, kéo dài hoặc đổi subscription đúng một lần và ghi outbox gửi biên nhận. Chưa gửi được email vẫn có thể xem lại đơn đã trả.
4. Đối với tháng/năm, lưu anchor UTC từ ngày kích hoạt với khoảng nửa mở `[start,end)`. Cộng tháng/năm theo lịch, dùng ngày cuối tháng khi thiếu ngày tương ứng, rồi lấy lại ngày anchor cho kỳ kế tiếp. Portal hiện cả ngày giờ hết hạn theo giờ Việt Nam. Ví dụ gói tháng bắt đầu 31/01 sẽ đến hạn ngày cuối tháng 2, rồi đến 31/03.
5. Gia hạn thủ công là mặc định. Khách có thể bật/tắt tự gia hạn từ **số dư ví** sau khi thấy kỳ, giá và ngày trừ tiền. Gửi nhắc trước hạn 7 ngày và 1 ngày. Mỗi subscription/kỳ chỉ có một đơn gia hạn hiệu lực. Khách đã trả kỳ tiếp theo thủ công thì worker bỏ qua. Nếu tăng giá so với mức được chấp thuận, yêu cầu chấp nhận lại trước khi tự trừ. Chuyển khoản ngân hàng luôn do khách khởi tạo.

| Tình huống | Hành vi thương mại đề xuất |
| --- | --- |
| Free → gói trả phí | Mở kỳ mới từ lúc đơn đã trả. Tổng bằng 0 sau ưu đãi vẫn cần chủ thể xác nhận đơn. Đi thẳng tới ghi nhận và cấp quyền, bỏ bước chuyển tiền. |
| Nâng giữa kỳ, cùng chu kỳ giá | Có hiệu lực khi trả phần chênh của thời gian còn lại. V1 dùng giá catalog cùng chu kỳ đã chốt cho hai gói, tính `floor((giá mới − giá cũ) × giây còn lại / tổng giây kỳ)` trên cùng cơ sở giá cuối cùng đã gồm phần thuế áp dụng. Ưu đãi lần đầu đã dùng giữ nguyên trên đơn gốc. Cho thấy báo giá chênh lệch trước khi trả. |
| Hạ gói, đổi tháng ↔ năm hoặc hủy | Lên lịch ở cuối kỳ đã thanh toán. Tắt tự gia hạn ngay khi khách hủy. Cho bỏ lịch hạ trước ngày hiệu lực. Có bước chuyển giao cho SSO bắt buộc và SCIM như tài liệu 18/20. |
| Thiếu số dư khi đến hạn | Đánh dấu `past_due`, thông báo và cho 3 ngày gia hạn sử dụng theo đề xuất. Chỉ thử lại cùng đơn trong khoảng này khi quyền tự gia hạn còn hiệu lực. Nếu trả đúng hạn ân hạn thì kỳ nối từ anchor cũ; hết ân hạn đóng đơn, về Free và lần mua sau mở kỳ mới. |
| Hai tab đổi gói hoặc mua sát lúc gia hạn | Mỗi lệnh mang idempotency key, phiên bản subscription và kỳ mục tiêu. Xung đột trả lại trạng thái mới, phần tiền đến cho đơn hết hiệu lực đi vào quy trình đối soát. |

## SePay nhận tiền và phục hồi khi mất webhook

Chọn **SePay Webhooks cho chuyển khoản ngân hàng/VietQR** làm phương án v1. Backend tạo intent một lần, mã thanh toán duy nhất phù hợp tiền tố đã đăng ký, tài khoản nhận hoặc VA, số tiền nguyên VND và thời hạn 15 phút. QR, thông tin nhập tay và màn hình kiểm tra phải thống nhất. Dùng riêng thông tin merchant giữa sandbox/thí điểm/production. [SePay – Tạo QR thanh toán](https://developer.sepay.vn/vi/sepay-webhooks/tao-qr-va-form-thanh-toan)

**Thử nạp ví ở localhost bằng SePay Sandbox**

1. Với webhook sandbox nhận qua CLI, đăng nhập bằng `sepay login`. Khi K-SSO dùng origin local mặc định, giữ lệnh `sepay webhook listen --env sandbox --forward http://localhost:5173/api/v1/payments/sepay/webhook` mở trong lúc mô phỏng. Cổng 5173 chuyển tiếp request tới API. [Hướng dẫn SePay CLI](https://developer.sepay.vn/vi/agents/cli/webhook-listen)
2. Mở đơn nạp ví còn hạn. Chọn **Mở mô phỏng giao dịch SePay**, bật **Test mode** và chọn **Tiền vào**. Chọn tài khoản sandbox khớp với đơn, chép đúng số tiền và nội dung chuyển khoản rồi xác nhận mô phỏng. Nếu đơn hết hạn, tạo đơn mới và dùng mã nội dung mới. Giao dịch này dùng số dư giả lập. [Hướng dẫn mô phỏng giao dịch](https://developer.sepay.vn/vi/tien-ich-khac/test-mode/mo-phong-giao-dich)
3. Sau khi webhook về máy và worker xử lý, bấm **Cập nhật trạng thái**. Đơn nạp khớp sẽ hiện **Đã thanh toán** và có một khoản ghi có tương ứng trong ví. Nếu đơn vẫn đang chờ, kiểm tra kết quả chuyển tiếp của CLI trước khi mô phỏng thêm.

| Khi nhận | Xử lý phía K-SSO |
| --- | --- |
| Request webhook | Đăng ký endpoint HTTPS riêng. Bắt raw body trước JSON parser hiện tại, kiểm HMAC-SHA256 theo timestamp và bytes gốc, kiểm độ mới timestamp, dùng so sánh hằng thời gian. Giới hạn kích thước, xoay secret có thời gian chuyển tiếp. Tuyến webhook dùng xác thực merchant riêng; các API ví phía người dùng tiếp tục theo xác thực portal và CSRF. [SePay – Xác thực](https://developer.sepay.vn/vi/sepay-webhooks/xac-thuc) · [HTTP hiện tại](../api/src/security/http.ts) |
| Webhook hợp lệ | Lưu inbox bền vững với merchant, môi trường, ID nguồn và digest, rồi trả `201 {"success":true}` trong giới hạn thời gian theo tài liệu SePay. Replay cùng bản ghi đã lưu cũng nhận ACK. Worker xử lý sau commit. Khi chưa thể lưu, trả lỗi tạm thời để nhận lại. Payload sai chữ ký không tạo nghiệp vụ tài chính. [SePay – Payload và phản hồi](https://developer.sepay.vn/vi/sepay-webhooks/tich-hop-webhook) |
| Tiền đến | Đối chiếu merchant, tài khoản/VA nhận, chiều `in`, amount, mã và trạng thái intent. Chỉ khớp hoàn toàn và còn hạn mới tự động xử lý. Trong một transaction giành quyền phân bổ movement, giữ khóa phiên bản ví/đơn, rồi ghi sổ. |
| Thiếu, thừa, chuyển hai lần, sai mã/tài khoản hoặc đến muộn | Đưa tiền đã nhận xác thực được vào tài khoản chờ phân bổ; lập hồ sơ có số tiền, mã tham chiếu và lý do. Tách giao dịch ngân hàng thứ hai thật với webhook gửi lại cho giao dịch thứ nhất. Sau xác minh nguồn, phân bổ có phê duyệt hoặc hoàn đúng nguồn. Chỉ giữ thông tin tối thiểu để người mua tra soát. |
| Webhook và API đối soát khác định dạng ID | Webhook tài liệu hóa `id` số; Transactions API v2 dùng UUID. Lưu alias theo nguồn cho một movement nội bộ. Đối chiếu qua tham chiếu ngân hàng ổn định, merchant và tài khoản đã chuẩn hóa, kiểm thêm chiều, số tiền và ngày. Khi tham chiếu thiếu, không duy nhất hoặc dữ liệu mâu thuẫn, giữ chờ xử lý. Chứng minh ánh xạ bằng cặp payload thật đã che dữ liệu trước khi cho tự động ghi tiền. [SePay – Đối soát](https://developer.sepay.vn/vi/sepay-webhooks/doi-soat-giao-dich) |
| Mất hoặc gián đoạn callback | Job đề xuất mỗi 15 phút dùng API chỉ đọc, phân trang trọn cửa sổ và quét chồng lấp, lấy lại sau checkpoint; cuối ngày đối chiếu sao kê. Đi qua cùng bước nhận diện và phân bổ movement. Cảnh báo checkpoint đứng, chênh tổng, movement thiếu alias, hoặc khoản treo quá một ngày làm việc. [SePay – Transactions API v2](https://developer.sepay.vn/vi/sepay-api/v2/giao-dich/danh-sach) |

## Ví và sổ cái

Theo dõi số dư khả dụng, số đang giữ và số chờ hoàn. Tiền nạp và giá trị khuyến mại có nguồn riêng; v1 dùng coupon giảm giá đơn, chưa phát hành tiền thưởng nạp ví. Mỗi bút toán dùng số nguyên VND, tổng Nợ bằng tổng Có và có mã nguồn duy nhất. Ví có thể được dựng lại từ journal. Thay đổi số dư do điều chỉnh hoặc hoàn dùng bút toán bù trừ liên kết bản gốc. Tên tài khoản dưới đây dành cho sổ vận hành; kế toán ánh xạ doanh thu thực hiện, thuế và chứng từ theo nghiệp vụ được duyệt.

| Nghiệp vụ | Nợ | Có |
| --- | --- | --- |
| Nhận chuyển khoản, đã xác định movement | Tiền ngân hàng chờ đối soát | Tiền nhận chờ phân bổ |
| Nạp ví khớp intent | Tiền nhận chờ phân bổ | Nghĩa vụ số dư của billing account |
| Mua bằng ví | Nghĩa vụ số dư của billing account | Đối ứng đơn dịch vụ |
| Mua bằng QR trực tiếp | Tiền nhận chờ phân bổ | Đối ứng đơn dịch vụ |
| Duyệt hoàn phần dịch vụ qua ngân hàng | Đối ứng điều chỉnh đơn dịch vụ | Tiền phải hoàn |
| Duyệt hoàn phần đã chi bằng ví về ví | Đối ứng điều chỉnh đơn dịch vụ | Nghĩa vụ số dư của billing account |
| Duyệt trả khoản nạp ví chưa sử dụng về nguồn | Nghĩa vụ số dư của billing account | Tiền phải hoàn |
| Duyệt rút số dư đang giữ | Nghĩa vụ số dư của billing account | Tiền phải trả theo lệnh rút |
| Đối soát xác nhận chi rút | Tiền phải trả theo lệnh rút | Tiền ngân hàng chờ đối soát |
| Xác nhận chuyển hoàn ngân hàng | Tiền phải hoàn | Tiền ngân hàng chờ đối soát |

Khoản giữ ví giảm khả dụng ngay nhưng chưa ghi nhận chi; giải phóng khi đơn hết hạn/hủy. Sổ và bản chiếu số dư cùng cập nhật trong transaction, điều kiện `available >= debit`. Job so theo từng ví, từng loại nguồn và tổng tài khoản kiểm soát. Tạm dừng ghi tài chính của tài khoản bị lệch, báo bộ phận vận hành, giữ dịch vụ đăng nhập.

**Ví dụ tính xuyên suốt.** Pro tháng có tổng hiển thị 199.000 ₫. Coupon 10% giảm 19.900 ₫, khách trả 179.100 ₫. Khách chọn dùng 50.000 ₫ trong ví, QR yêu cầu 129.100 ₫. Một webhook được giao ba lần tạo một khoản nhận, một lần trừ ví, một redemption và một kỳ Pro. Nếu được hoàn toàn bộ dịch vụ, trả lại 50.000 ₫ vào cùng ví và chuyển hoàn 129.100 ₫ về nguồn thanh toán. Coupon là phần giảm trên giá, tổng hoàn tối đa 179.100 ₫. [Ma trận chính sách hoàn](22-purchase-refund-policy.md)

## Mã giảm giá và banner

Đơn mua thêm quota dùng chung báo giá, ví, QR và journal; dòng hàng chứa bucket, số đơn vị, phạm vi, thời hạn, cách cấp ngay sau settlement. Subscription giữ nguyên. Điều kiện bán và cách thông báo áp dụng theo [hợp đồng add-on](24-notification-hub-quota-addons.md).

- Coupon quy định loại giảm (phần trăm theo điểm cơ bản hoặc số VND cố định), gói/kỳ áp dụng, ngưỡng đơn, trần VND, tổng số lần và số lần cho mỗi billing account, thời gian bắt đầu/kết thúc. Một coupon có nhiều mã phân phối. V1 dùng một mã cho đơn mua lần đầu; đơn nạp, nâng chênh lệch và gia hạn không áp mã. Chuẩn hóa mã, tính thời gian trên server bằng UTC. Giảm bằng phần nhỏ nhất của giá đủ điều kiện, mức trần và số tính theo quy tắc. Phần trăm làm tròn xuống đồng.
- Giữ một suất coupon cùng đơn trong 15 phút bằng thao tác nguyên tử. Tính cả suất đang giữ và suất đã dùng khi xét trần. Khi paid chuyển thành redemption; hủy/hết hạn trả suất một lần. Hoàn đơn giữ lịch sử đã dùng. Hết lượt giữa xem giá và chốt đơn phải yêu cầu khách xác nhận lại tổng mới. Khách có thể bỏ mã rồi tiếp tục.
- Banner có vị trí (trang chủ, bảng giá, dashboard), tiêu đề/nội dung Việt–Anh, CTA là đường dẫn được duyệt, audience gói/ngôn ngữ, thời gian, độ ưu tiên, giới hạn tần suất và phiên bản. Quản trị có nháp, xem trước ở từng kích thước, lên lịch, tắt và nhật ký duyệt. Chỉ cho phép nội dung văn bản và ảnh đã duyệt. Ưu tiên cao nhất thắng nếu trùng vị trí, hòa thì dùng ID ổn định. Lưu lựa chọn đóng theo tài khoản/phiên và phiên bản chiến dịch.
- Banner gắn coupon qua ID. Checkout xác minh lại mọi điều kiện; ẩn banner khi mã hết lượt, chiến dịch hết hạn hoặc gói chưa mở bán. Màn hình MFA, khôi phục, consent và trạng thái chuyển tiền dành cho thao tác tương ứng. Thứ tự thông báo trên trang billing là lỗi giao dịch, thông báo dịch vụ rồi mới tới khuyến mãi. Theo dõi lượt thấy/nhấp/đơn đã trả bằng mã chiến dịch, tránh đưa mã giao dịch và số dư vào analytics công khai.

## Hợp đồng cho đội triển khai

| Lớp | Điểm vào hoặc dữ liệu đề xuất | Điều kiện |
| --- | --- | --- |
| Catalog công khai | `GET /api/v1/public/plans`, `GET /api/v1/public/banners` | Chỉ phiên bản published đủ điều kiện bán/hiển thị. Cache riêng theo locale, phiên bản và đợt phát hành. |
| Tài khoản thanh toán | `/api/v1/billing/accounts/:id` với `subscription`, `usage`, `wallet`, `wallet/entries`, `orders`, `refunds` | Chủ cá nhân hoặc vai trò billing theo org. Backend xác định ownership cho cả chi tiết, danh sách, cursor, export. |
| Thao tác người mua | `POST .../quotes`, `.../orders`, `.../topups`, `.../refunds`; đổi `renewal-preference` và lịch hủy | CSRF, idempotency, phiên bản và xác nhận giao dịch. MFA mới cho đổi chủ thể, thay thông tin nhận hoàn hoặc điều chỉnh tài chính nhạy cảm. |
| Merchant và tài chính nội bộ | `POST /api/v1/payments/sepay/webhook`; console `/internal/billing` có đối soát, điều chỉnh, hoàn và duyệt | Tách người đề nghị/người duyệt hoàn ngân hàng. Người sửa banner hay catalog không thể duyệt chi. Cho tra cứu bằng reference đã che dữ liệu. |
| Dữ liệu và chỉ mục | Phiên bản catalog, billing accounts, subscriptions, quotes, orders, payment intents, provider events, bank movements/aliases, journals/postings, holds, redemptions, refund cases, banner campaigns, usage buckets/outbox | Unique trên owner, đơn gia hạn theo kỳ, idempotency theo account + operation, alias theo merchant/môi trường, journal theo nguồn, settlement theo order, entitlement theo kỳ. Giữ lịch sử tài chính theo chính sách lưu giữ đã duyệt. |

Tác vụ tài chính có dấu vết actor hoặc service, request ID, trạng thái trước/sau và liên kết đơn. Webhook chỉ chứa dữ liệu ngân hàng tối thiểu trong kho hạn quyền. Thiết lập đối chiếu ba phía giữa sao kê/SePay, journal và đơn được cấp gói. Trước khi mở bán, nghiệm thu webhook trùng và mất ACK, hai lần chi ví đồng thời, coupon cuối cùng ở hai tab, hủy đúng lúc worker gia hạn, trả thiếu/thừa, refund bị timeout, restore rồi chạy job lại và mất dịch vụ billing trong khi xác thực OIDC. Rollback theo cờ ngừng nhận đơn mới, vẫn nhận thông báo tiền đến, chạy đối soát, phục vụ giao dịch đã cam kết và tiếp nhận yêu cầu hoàn.
