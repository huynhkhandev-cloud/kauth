# Rút tiền từ ví qua admin xét duyệt và chuyển khoản

**Quy trình đề xuất.** Chủ ví gửi yêu cầu trong portal. Hệ thống giữ tiền ngay khi nhận yêu cầu. Admin tài chính kiểm tra và quyết định duyệt; admin phụ trách chi thực hiện chuyển khoản thủ công tại ngân hàng. Sổ ví chỉ ghi hoàn tất khi xác nhận được kết quả ngân hàng. SePay ở tài liệu 21 tiếp nhận thông tin giao dịch. Hệ thống không khởi tạo lệnh chuyển tiền tự động trong luồng này. [Ví và sổ cái](21-commerce-sepay-wallet.md) · [Chính sách mua và hoàn](22-purchase-refund-policy.md)

## Điều kiện hiển thị cho chủ ví

- Số tiền được yêu cầu là VND nguyên dương. Chỉ dùng tiền nạp đã đối soát hoặc phần hoàn về ví truy được đến nguồn tiền thật; trừ tiền đã tiêu, khoản đang giữ cho đơn mua, hồ sơ hoàn/rút khác và khoản đang tranh chấp. Credit tặng, coupon và quota không quy đổi thành tiền rút. UI phải hiển thị **số dư**, **đang giữ**, **đủ điều kiện rút**.
- Bên nhận là tài khoản ngân hàng đã xác minh cùng chủ thể. Với ví tổ chức, người có quyền đề nghị thay mặt tổ chức và tài khoản nhận thuộc tổ chức. Khi thay tài khoản thụ hưởng cần xác minh lại và thông báo cho chủ ví. Chụp bản thông tin thụ hưởng tại lúc gửi; chỉnh sửa sau đó không thay đích của hồ sơ đang xử lý.
- Mức thí điểm đề xuất: phí K-SSO 0 ₫, tối thiểu 50.000 ₫, tối đa 5.000.000 ₫/yêu cầu và 10.000.000 ₫/ngày theo múi giờ Việt Nam mỗi billing account. Khoản tiền còn lại dưới mức tối thiểu khi đóng ví có đường tra soát/hoàn về nguồn. Xem lại các mức này với ngân hàng, kế toán và pháp lý trước khi công bố. Cấu hình phiên bản phí/hạn mức có hiệu lực tại thời điểm xác nhận. Nếu phí đổi, hiển thị số tiền giữ, phí và số thực nhận trước khi khách chấp thuận.
- Xác nhận bằng phiên có MFA mới. Hồ sơ có mã tra cứu, timeline và lý do nếu bị từ chối. Mục tiêu pilot: phản hồi xét duyệt trong 2 ngày làm việc sau khi đủ hồ sơ; khởi tạo chi trong 3 ngày làm việc sau duyệt. Khi ngân hàng chưa xác nhận, hiển thị “Đang đối soát” và mốc cập nhật tiếp theo. Kênh hỗ trợ lấy từ [Cấu hình chung](26-general-settings.md).

## Trạng thái và tiền tương ứng

| Chuyển trạng thái | Người thực hiện | Ràng buộc và hiệu ứng |
| --- | --- | --- |
| Tạo → `submitted` | Chủ ví hoặc billing admin được ủy quyền | Kiểm tra chủ thể, thụ hưởng và hạn mức. Một transaction tạo hồ sơ, giữ số tiền, giữ hạn mức ngày, ghi audit và outbox. Cùng idempotency key + cùng dữ liệu trả lại hồ sơ. |
| `submitted → under_review` | Admin xét duyệt | Khóa phiên bản, thấy nguồn tiền và cảnh báo trùng hồ sơ. Ghi người nhận xử lý. |
| `submitted/under_review → cancelled/rejected` | Khách hủy trước duyệt hoặc admin từ chối | Người từ chối ghi lý do. Giải phóng khoản giữ và hạn mức đúng một lần, gửi thông báo. |
| `under_review → approved` | Admin có quyền duyệt, MFA mới | Kiểm lại nguồn tiền, thụ hưởng và quyền. Chuyển tiền đang giữ thành nghĩa vụ phải chi trong sổ cái. Tiền đã duyệt tiếp tục không khả dụng để mua/rút. |
| `approved → transferring` | Admin chi tiền | Phân quyền tách người duyệt và người chuyển cho mỗi hồ sơ. Giành quyền chi bằng cập nhật có điều kiện. Hiện duy nhất một mã lệnh để dùng khi chuyển khoản ở ngân hàng. |
| `transferring → reconciling` | Admin chi tiền hoặc worker theo dõi | Ghi mã tham chiếu, thời gian, ngân hàng, tiền thực chi và chứng từ ở kho hạn quyền. Khi timeout/không rõ kết quả thì giữ trạng thái này và tra cứu lệnh hiện có. |
| `reconciling → paid` | Admin đối soát trên bằng chứng ngân hàng | Đối chiếu đúng tài khoản chi, số tiền, thụ hưởng và tham chiếu duy nhất. Ghi journal quyết toán và thông báo thành công. Một movement chi chỉ quyết toán một lệnh. |
| `reconciling → failed` | Admin đối soát | Chỉ khi có bằng chứng ngân hàng xác nhận thất bại hoặc hoàn trả. Đảo nghĩa vụ về ví và giải phóng hạn mức tương ứng. Lệnh mới cần được yêu cầu, duyệt và tra cứu riêng. |

Sau khi duyệt và trước khi bắt đầu chuyển, việc hủy cần admin xác nhận chưa khởi tạo lệnh và ghi bút toán đảo. Nếu ngân hàng hoàn lại sau trạng thái paid, lập hồ sơ `payout_returned` liên kết movement trả lại và lệnh gốc, ghi có ví một lần sau khi nhận tiền. Quyết định không được dựa riêng vào ảnh chụp. Trong tình huống admin thao tác thủ công bên ngoài hệ thống, một khóa database không ngăn được chuyển lần hai tại ngân hàng; màn hình chi cần danh sách việc đã nhận, tra cứu mã trước thao tác và đối chiếu sao kê cuối ngày.

## Màn hình và hợp đồng đề xuất

| Thành phần | Thiết kế và nghiệm thu |
| --- | --- |
| Portal **Ví → Rút tiền** | Chọn ngân hàng đã xác minh, nhập số tiền, xem phí/số thực nhận và kỳ vọng thời gian. Form xác nhận bảo toàn số tiền khi quay lại MFA. Chủ ví chỉ xem được hồ sơ thuộc ví mình. |
| Console **Tài chính → Yêu cầu rút** | Bộ lọc đang chờ, đang chuyển, cần đối soát, quá hạn. Mỗi bước check quyền `withdrawals.review`, `withdrawals.pay`, `withdrawals.reconcile` phía server. Chặn admin duyệt/chi hồ sơ của chính mình. Thông tin ngân hàng đầy đủ chỉ mở cho người phụ trách chi theo nhu cầu. |
| API | `POST /api/v1/billing/accounts/:id/withdrawals`, xem danh sách/chi tiết, `POST .../:withdrawalId/cancel`. Nhánh finance nội bộ có các action review/approve/reject/begin-transfer/submit-reference/reconcile. Mọi mutation có idempotency, phiên bản, audit và kiểm tra trạng thái. |
| Dữ liệu | Hồ sơ có `withdrawalId, walletId, amount, fee, net, destinationSnapshotRef, holdId, status, version`, actor các bước, thời điểm và liên kết bút toán. Mã chi và movement unique; số tài khoản/chứng từ mã hóa và che trên list, email, log, Hub. Hạn lưu do tài chính/pháp lý chốt. |
| Thông báo | Khách nhận tiếp nhận, cần bổ sung, duyệt, chuyển, hoàn tất hoặc từ chối. Admin nhận hồ sơ mới và việc quá hạn. Hub chỉ đưa mã rút rút gọn, trạng thái và deep link. |

**Ví dụ kiểm số.** Ví có 400.000 ₫ tiền đủ điều kiện, đang giữ 100.000 ₫ cho đơn mua, còn rút được 300.000 ₫. Gửi rút 250.000 ₫ với phí 0 ₫ thì còn khả dụng 50.000 ₫. Một yêu cầu thứ hai rút 100.000 ₫ bị từ chối. Nếu admin từ chối hồ sơ đầu, số khả dụng trở lại 300.000 ₫. Nếu đã chuyển nhưng mất kết nối khi admin bấm xác nhận, số khả dụng vẫn 50.000 ₫ trong khi đối soát.

**Trước khi mở tiền thật.** Chọn pháp nhân đứng tên, xác nhận mô hình nạp/giữ/rút và hợp đồng đối tác phù hợp, phân công admin có ủy quyền, tài khoản chi và quy trình duyệt kép. Nghiệm thu tranh chấp giữ tiền giữa mua/rút/hoàn, hai admin cùng bắt đầu chi, sửa thụ hưởng sau gửi, ngân hàng timeout, chuyển bị trả lại và phục hồi database khi đã có lệnh chi. Khi ngừng mở yêu cầu mới, tiếp tục xử lý hồ sơ/tiền đang giữ và cung cấp tra soát cho khách.
