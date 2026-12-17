# Notification Hub, dừng khi hết quota và mua thêm

**Trải nghiệm đích.** Một nhóm có 25 suất ứng dụng. Khi tạo app thứ 20, chủ tài khoản nhận cảnh báo còn 5 suất. App thứ 25 vẫn tạo thành công và làm xuất hiện thông báo “Đã dùng hết 25/25”. Yêu cầu tạo app thứ 26 được backend từ chối. Chủ tài khoản chọn **Mua thêm 5 suất** hoặc **Nâng gói** ngay trong thông báo. Khi thanh toán hoàn tất, giới hạn mới xuất hiện trên màn hình đang mở. Người dùng bấm tạo lại với dữ liệu form đã nhập. Tác vụ bị chặn không tự chạy sau thanh toán.

## Một hộp thông báo cho mỗi người dùng

Nút chuông trong portal mở hộp thư có số chưa đọc, bộ lọc theo cá nhân/tổ chức và loại sự kiện, trạng thái đã đọc cùng liên kết đến tài nguyên. Hộp thư lưu bền vững để người ngoại tuyến đọc khi quay lại. In-app là kênh bắt buộc cho biến động tiền và quota đã hết. Email dành cho thông báo tài chính và phương án dự phòng theo lựa chọn, Telegram chỉ dùng cho kênh vận hành đã cấu hình. Tách lựa chọn nhận tiếp thị khỏi thông báo dịch vụ.

| Sự kiện | Người nhận và nội dung | Thao tác đích |
| --- | --- | --- |
| `quota.warning`, `quota.exhausted` | Chủ cá nhân hoặc billing admin/org owner và người phụ trách tài nguyên có quyền. Tên account, bucket, đã dùng/trần, phần còn lại, thời gian reset. Thành viên bị chặn thấy hướng dẫn liên hệ quản trị. | Xem usage, nâng gói, mua quota hoặc yêu cầu chủ account xử lý. |
| `quota.restored`, `addon.activated` | Nhóm đã được cảnh báo, sau khi trần tăng hoặc tài nguyên được giải phóng. | Xem trần mới và trở lại thao tác. |
| `subscription.renewal_due`, `subscription.past_due`, `order.paid`, `payment.needs_review` | Người quản lý thanh toán của đúng account. Có mã đơn rút gọn, trạng thái và hạn xử lý. | Mở trang đơn/thuê bao hoặc hồ sơ tra soát. |
| `refund.status_changed`, `withdrawal.status_changed` | Người yêu cầu và người có quyền tài chính trên account. Admin tài chính nhận sự kiện chờ duyệt ở inbox nội bộ. | Xem timeline. Chỉ bản chi tiết phân quyền mới trả về chứng từ. |
| Thông báo bảo mật và bảo trì | Đối tượng bị ảnh hưởng, dựa trên quyền và ngữ cảnh hiện tại. | Mở trang bảo mật hoặc thông báo dịch vụ. Banner marketing có lịch xuất hiện riêng. |

**Hợp đồng đề xuất.** Ghi domain event vào outbox trong cùng giao dịch với thay đổi số dư, usage hay trạng thái. Worker tạo `notifications` và `notification_recipients`; khóa duy nhất trên `(eventId,recipientId,channel)`. Mỗi người nhận có sequence tăng theo thứ tự công bố và trạng thái `readAt`. API dự kiến gồm `GET /api/v1/me/notifications` có cursor, `GET .../unread-count`, `POST .../:id/read`, `POST .../read-through` theo sequence và `GET .../stream`. Khi người dùng đánh dấu đọc đến mốc N, thông báo mới N+1 vẫn chưa đọc. Kiểm tra membership mỗi lần đọc, kể cả deep link, thu hồi quyền nhận khi người dùng rời org. Lưu inbox kinh doanh 90 ngày theo đề xuất; chứng từ và audit có chính sách riêng.

**Đẩy realtime.** Dùng SSE cùng origin với cookie phiên và `text/event-stream`. Gửi ID/sequence, loại và mã thông báo tối thiểu. Trình duyệt lấy chi tiết qua API phân quyền. Stream có heartbeat, tắt buffer/cache ở proxy, giới hạn kết nối và kiểm tra lại phiên/quyền trong khi mở. Khi kết nối lại dùng `Last-Event-ID`, dedupe phía UI và backoff có jitter. Cursor quá hạn yêu cầu tải lại danh sách và số chưa đọc. Khi SSE mất, polling có giới hạn vẫn đọc được cùng inbox. Nhiều replica dùng outbox/inbox chung, cơ chế đánh thức liên tiến trình hoặc tail theo sequence; listener trong RAM hiện tại chỉ hữu ích cho cập nhật cục bộ sau commit. Đo độ trễ commit → inbox → client. Mục tiêu thí điểm p95 dưới 5 giây khi tab đang kết nối. [Audit listener hiện tại](../api/src/audit/audit.service.ts) · [Chuẩn SSE và Last-Event-ID](https://html.spec.whatwg.org/multipage/server-sent-events.html)

## Quyết định tại backend khi quota gần hết hoặc đã hết

1. Xác định account từ chủ tài nguyên, meter, cửa sổ và quyền caller. Tính `capacity = max(base, legacyFloor) + activeAddons` và `available = max(0, capacity − consumed − reserved)`. Override theo hợp đồng cần giá trị và ngày hiệu lực rõ. Quyền sở hữu và bảo mật vẫn được xét khi capacity còn dương.
2. Với một yêu cầu tăng N đơn vị, cho phép khi đồng thời giữ được ít nhất N. Thao tác thành công chuyển giữ chỗ thành đã dùng; thao tác hủy giải phóng. Unique key theo tác vụ và bucket, counter/version nguyên tử, TTL reservation có job đối soát với trạng thái thật. Không dọn reservation còn có nghiệp vụ chưa rõ kết quả. Với capacity bằng 0 vì tính năng chưa mua, trả `feature_not_in_plan`; người dùng không nhận thông báo “đã hết” mỗi lần mở trang.
3. Theo dõi ngưỡng `ceil(80% × capacity)`, `ceil(95% × capacity)` và `capacity`. Khi một thay đổi vượt nhiều ngưỡng, gửi một thông báo mức cao nhất. Nếu reservation tạm giữ hết phần khả dụng thì request khác bị chặn ngay; Hub chỉ chốt exhausted khi tiêu thụ hoặc giữ chỗ nghiệp vụ đã xác nhận đầy. Lưu trạng thái theo account/bucket/kỳ hoặc phiên ngưỡng của tài nguyên không reset. Một lần hết tạo một cảnh báo; việc gọi API lại không tạo thêm. Khi có quota trở lại, phát `restored`. Ngưỡng cảnh báo được tái kích hoạt khi reset kỳ hoặc thay đổi capacity; dùng hysteresis/cooldown khi tài nguyên dao động.
4. Với API nghiệp vụ, đề xuất HTTP 409, code `quota_exceeded`, `bucket, needed, available, resetAt, accountId, offers, requestId` (chỉ gửi trường caller được đọc). Hiển thị rõ mức tiêu hao, giá và thời hạn add-on. Với OIDC, khi cần thêm MAU mới thì từ chối trước khi cấp grant/code, dùng lỗi giao thức thích hợp tại redirect URI đã kiểm tra. Người dùng cuối chỉ thấy thông báo ứng dụng chưa thể cấp quyền, còn tên gói và số liệu thương mại chỉ gửi chủ app. Giới hạn tần suất bảo mật dùng phản hồi riêng.
5. Với MAU, unique `(accountId,monthUTC,userId)` trên mọi app của chủ đó; reservation trước cấp quyền và chỉ tính một lần khi thành công. Khi hết, cấm admission mới trong bucket; token đã phát, người đã được tính, quản lý tài khoản, hỗ trợ và thu hồi vẫn hoạt động theo chính sách riêng. Tại đầu kỳ mới, xác định lại MAU khi phát sinh sự kiện theo hợp đồng tài liệu 20.
6. AI xét cả lượt gọi, token cá nhân và trần ngân sách chung. Giữ ngân sách trước khi gọi model, đặt giới hạn sinh phù hợp phần còn, đối soát usage trả về, giải phóng phần dư cả khi stream bị ngắt. Chặn trước gọi upstream khi không đủ. Khi giới hạn là ngân sách chống lạm dụng/toàn hệ thống, hiển thị lý do và thời điểm thử lại; mua thêm không gỡ được giới hạn này.

## Danh mục mua thêm đề xuất

| Add-on | Ai mua | Đơn vị và giá đề xuất | Hiệu lực/hết hạn |
| --- | --- | --- | --- |
| Thêm suất client OIDC | Free, Pro, Business; Enterprise theo hợp đồng | +5 suất, 49.000 ₫ | 30 ngày liên tiếp từ settlement. Khi hết hạn, tài nguyên còn hoạt động; thao tác tăng vượt trần bị chặn. |
| MAU bổ sung | Các gói có meter MAU | +1.000 MAU, 39.000 ₫ | Chỉ tháng UTC hiện tại. Hiển thị giờ hết hạn và cần xác nhận nếu còn dưới 48 giờ. |
| Thêm suất thành viên | Chủ thể tổ chức có feature thành viên | +10 suất, 99.000 ₫ | 30 ngày từ settlement. Khi hết, giữ membership cũ; ngừng mời thêm khi vượt trần. |
| Workspace bổ sung | Chủ thể có loại workspace tương ứng | +5 suất, 29.000 ₫ | 30 ngày từ settlement. |
| Nguồn SCIM/kết nối SSO | Business và Enterprise sau khi feature phát hành | Báo giá theo kết nối và thời hạn | Owner xác nhận phụ lục. Chỉ mở checkout khi catalog có giá và ngày hiệu lực đã duyệt. |

Thông báo trình bày ít nhất hai phương án khi cả hai khả dụng. Nếu thiếu feature nền, giải thích gói thấp nhất có feature; nếu gói cao nhất theo hợp đồng, hiện “Liên hệ để tăng hạn mức”. Meter AI pilot sử dụng chính sách hiện tại; chỉ hiện lựa chọn mua sau khi có SKU, giá vốn, trần token và quy tắc settlement đã duyệt. Người không có quyền chi nhận **Yêu cầu mua thêm**; tạo đề nghị cho billing admin cùng account. Đề nghị chưa giữ tiền.

**Mua thêm** dùng order riêng `kind=quota_addon`, đơn vị dương, SKU/version, bucket đích, kỳ/expiry, tổng VND và quote có hạn. Ví và SePay dùng chung quy trình tài liệu 21. Đơn paid, journal, add-on grant duy nhất theo order line, capacity version và outbox cùng commit. Giỏ đã hết cửa sổ MAU khi tiền đến phải đối soát/đổi đơn có xác nhận hoặc hoàn. Không cộng vào tháng mới theo phỏng đoán. Add-on cùng bucket được dùng theo ngày hết hạn gần nhất sau dung lượng gói cơ sở; phân bổ theo grant để tính phần còn hoàn được. Khi hạ gói, vẫn giữ phần add-on tương thích đến hết hạn; nếu feature gốc sắp mất, hiển thị phương án chuyển đổi/hoàn phần chưa dùng trước khi xác nhận thay đổi.

**Mua hay nâng gói?** Free cần thêm 3 client cho một chiến dịch 20 ngày: mua một gói 5 suất giá đề xuất 49.000 ₫ đủ cho nhu cầu. Nếu cần 20 client tổng cộng dài hạn và muốn quản lý thành viên, portal so giá Pro, quota chung và chi phí lặp lại trước khi xác nhận. Hệ thống chỉ thu theo lựa chọn khách xác nhận, không tự mua khi usage chạm trần.

## Ca nghiệm thu bắt buộc cho đợt triển khai

| Tình huống | Kết quả cần chứng minh |
| --- | --- |
| 19 → 20 → 24 → 25 trên trần 25, rồi 2 request cùng tạo | Cảnh báo 80%, 95%, hết. Chỉ một request có thể giành chỗ cuối khi còn 1. Request sau nhận lỗi đúng meter. |
| Hai app cùng chủ và cùng user tại chỗ MAU cuối | Tính một MAU, cho người đó vào cả hai; người mới tiếp theo bị chặn. User có thể vào portal để rút/tra soát tiền. |
| Đóng tab, đổi replica, worker gửi lại, bật lại trình duyệt | Có một thông báo hiển thị, đúng badge và trạng thái đọc; sự kiện mới đến sau mốc đánh dấu đọc vẫn hiện. |
| User đã rời org, stream cũ còn mở | Ngừng gửi nội dung org, đọc lại mục cũ và deep link không tiết lộ dữ liệu. |
| Mua thêm, nâng gói, reset kỳ hoặc add-on hết hạn | Cộng quota một lần sau settlement, cập nhật UI đang mở, không tự submit thao tác trước đó; chặn đúng lúc hạn mức mới đầy. |
| Thanh toán trùng, coupon hết lượt, hoàn một phần add-on | Thu/cộng quota một lần, chỉ thu hồi phần đã duyệt chưa tiêu thụ; truy được order, journal, grant và event theo cùng correlation ID. |
