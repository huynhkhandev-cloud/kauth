# Chính sách mua hàng, hoàn tiền và tiếp nhận tra soát

Bản thảo cho hai trang công khai `/policies/purchase` và `/policies/refunds`. Phần từ “Chính sách mua hàng” đến “Theo dõi yêu cầu” là nội dung dành cho khách hàng sau khi được duyệt. Các thời hạn, điều kiện và giá trị ví dụ là chính sách thương mại **đề xuất**. Trước khi xuất bản cần gắn đơn vị kinh doanh, ngày hiệu lực, phiên bản, email và số điện thoại đã xác minh từ [Cấu hình chung](26-general-settings.md).

## Chính sách mua hàng

Bạn có thể dùng gói Free, mua thuê bao theo tháng/năm hoặc mua thêm dung lượng cho một tài khoản thanh toán cụ thể. Trên trang xác nhận, bạn sẽ thấy bên đứng tên, quyền sử dụng, quota, kỳ hạn, ngày hết hạn, giá VND, khoản giảm, thuế áp dụng, tổng phải trả và điều kiện gia hạn. Với gói mua thêm, trang xác nhận ghi rõ đơn vị được cộng, bucket được dùng và ngày hết hiệu lực. Bạn có thể sửa hoặc hủy lựa chọn trước khi xác nhận.

Bạn có thể dùng số dư ví đã có hoặc chuyển khoản qua QR SePay. Hãy kiểm tra tên người thụ hưởng, số tiền, mã thanh toán và thời hạn hiển thị trên đơn. Sau khi nhận đủ tiền và khớp đơn, K-SSO kích hoạt dịch vụ và cung cấp biên nhận tại **Thanh toán → Đơn hàng**. Nếu đã chuyển nhưng đơn còn chờ, chọn **Yêu cầu tra soát** trên chính đơn đó và giữ lại mã giao dịch ngân hàng. Bộ phận hỗ trợ sẽ xác nhận khoản tiền đã nhận trước khi hướng dẫn bước tiếp theo.

Gói Free không phát sinh phí định kỳ. Gia hạn tự động chỉ dùng số dư ví sau khi bạn chủ động bật. Bạn có thể tắt trong **Thanh toán → Thuê bao**. K-SSO gửi nhắc trước ngày thu, hiển thị kỳ và tổng tiền, yêu cầu bạn chấp thuận lại khi giá tự gia hạn tăng. Nếu đến hạn mà số dư thiếu, có 3 ngày ân hạn theo phương án này. Khi thời hạn kết thúc, tài khoản trở về Free theo điều kiện đã công bố. Bạn vẫn vào được portal để quản lý bảo mật, số dư, chứng từ và yêu cầu hỗ trợ.

Khi hủy gia hạn hoặc chọn gói thấp hơn, bạn tiếp tục dùng quyền đã trả đến cuối kỳ. Nâng gói giữa kỳ hiển thị riêng phần chênh lệch trước khi xác nhận. Mã giảm giá áp dụng theo điều kiện công bố của chiến dịch. Mức thu cuối cùng nằm trên đơn đã xác nhận. Nếu đơn hết hạn và mức giảm thay đổi, bạn được xem tổng tiền mới trước khi mua.

Số dư nạp đã đối soát có thể dùng cho gói và quota. Bạn có thể yêu cầu rút phần tiền khả dụng đủ điều kiện về tài khoản ngân hàng đã xác minh cùng chủ thể. Trước khi gửi, màn hình hiển thị số tiền giữ, phí và số tiền thực nhận. Admin xét duyệt và chuyển khoản thủ công; bạn theo dõi tiến độ tại **Ví → Yêu cầu rút**. [Quy trình rút tiền](25-wallet-withdrawal.md)

## Chính sách hoàn tiền

| Trường hợp | Phương án xử lý đề xuất cho khách hàng |
| --- | --- |
| Bị ghi nợ hai lần cho cùng đơn | Kiểm tra cả hai giao dịch và hoàn toàn bộ phần thu trùng. Một giao dịch xuất hiện nhiều lần trên màn hình được đối soát bằng tham chiếu ngân hàng. |
| Đã thu đủ tiền nhưng dịch vụ chưa được cấp | Bạn có thể chọn kích hoạt dịch vụ hoặc nhận lại toàn bộ phần chưa được cung cấp. Thu hồi quyền cấp nhầm nếu cần xử lý đồng thời. |
| Mua nhầm hoặc gia hạn ngoài ý muốn | Tiếp nhận đề nghị trong 7 ngày lịch từ lúc thanh toán. Đề xuất hoàn toàn bộ khi chưa dùng quyền trả phí trong kỳ này. Nếu đã dùng, bộ phận hỗ trợ giải thích phần đã cung cấp, xem xét lỗi hệ thống, quy định áp dụng và hợp đồng. |
| Đã dùng dịch vụ và chủ động hủy | Việc hủy dừng kỳ kế tiếp. Quyền sử dụng còn hiệu lực đến cuối kỳ. Xét hoàn phần chưa cung cấp khi có lỗi dịch vụ, quyền theo luật hoặc thỏa thuận riêng. |
| Add-on sai số lượng, chưa cấp hoặc chưa dùng | Kiểm tra số đơn vị đã cấp/đã tiêu thụ/đang giữ. Với lỗi cấp phát, khách chọn sửa lượng hoặc hoàn phần chưa cung cấp. Với mua nhầm, áp dụng cửa sổ 7 ngày trên. Đơn vị được hoàn bị thu hồi đồng thời, giữ các tài nguyên hoặc quyền đã có trước lần mua đó. |
| Chuyển sai mã, thiếu, thừa hoặc chuyển sau khi đơn hết hạn | Mở hồ sơ tra soát. Sau xác minh, khách chọn phương án phù hợp là khớp với đơn hợp lệ có xác nhận, ghi phần đủ điều kiện vào ví hoặc hoàn phần chưa phân bổ về nguồn. |
| Khách muốn lấy lại số dư ví chưa chi | Dùng **Yêu cầu rút**. Nếu có khoản nạp nhầm/thu trùng, hỗ trợ có thể mở hồ sơ hoàn khoản nạp. Đơn mua, khoản nạp và yêu cầu rút tham chiếu cùng nguồn tiền để ngăn chi hai lần. |

**Số tiền được hoàn.** Số tiền cao nhất là số thực trả sau mã giảm, trừ các lần hoàn đã hoàn tất hoặc đang được giữ để xử lý. Phần đã chi từ ví được trả về cùng ví. Phần chuyển khoản được trả về nguồn thanh toán đã xác minh. Với hoàn một phần cho đơn dùng nhiều nguồn, phân bổ theo tỷ trọng thực trả ban đầu, làm tròn xuống đồng cho phần ví, phần lẻ về phía ngân hàng trong giới hạn còn hoàn của từng nguồn. Ưu đãi giảm trên giá không có giá trị rút tiền. Nếu K-SSO có lỗi hoặc thu trùng, phương án đề xuất là K-SSO chịu phí hoàn.

**Ví dụ.** Đơn đã giảm còn 179.100 ₫, trong đó ví chi 50.000 ₫ và ngân hàng chi 129.100 ₫. Nếu duyệt hoàn 50%, tổng là 89.550 ₫: 25.000 ₫ về ví và 64.550 ₫ về nguồn ngân hàng. Bạn sẽ thấy cả hai khoản và trạng thái tương ứng.

### Theo dõi yêu cầu

1. Mở đơn và chọn **Yêu cầu hoàn/tra soát**. Cung cấp mã đơn, ngày, số tiền và lý do. Bạn có thể dùng trang **Liên hệ** hoặc email/điện thoại hỗ trợ hiển thị trên trang chính sách nếu không đăng nhập được. Chỉ cung cấp mã tham chiếu và chứng từ đã che dữ liệu dư thừa; giữ bí mật OTP, mật khẩu và mã khôi phục.
2. Bạn nhận mã hồ sơ và thông báo trong Hub. Mục tiêu xử lý đề xuất là xác nhận tiếp nhận trong 1 ngày làm việc và trả quyết định trong 5 ngày làm việc kể từ khi đủ hồ sơ. Nếu cần đối chiếu thêm từ ngân hàng, hỗ trợ thông báo nguyên nhân và mốc cập nhật kế tiếp.
3. Sau khi duyệt, K-SSO ghi có ví hoặc khởi tạo chuyển hoàn ngân hàng trong 3 ngày làm việc. Thời điểm ngân hàng người nhận ghi có phụ thuộc hệ thống ngân hàng. Trạng thái “đã hoàn” kèm ngày, số tiền và tham chiếu đã che dữ liệu. Bạn có thể yêu cầu xem lại kết quả qua cùng mã hồ sơ.
4. Cửa sổ 7 ngày áp dụng cho ưu đãi đổi ý đã nêu. Khi có khoản thu sai, tranh chấp hoặc quyền theo pháp luật, hỗ trợ tiếp nhận theo căn cứ tương ứng. Quyền lợi bắt buộc theo luật được ưu tiên áp dụng.

## Bàn giao cho vận hành trước khi công bố

- Lưu phiên bản chính sách, ngày hiệu lực, price snapshot, tổng sau thuế, consent tự gia hạn và chủ thể theo từng đơn. Trang công khai dẫn đến phiên bản hiệu lực và lịch sử thay đổi. Kế toán chốt thời điểm phát hành hóa đơn điện tử, cách điều chỉnh khi hoàn một phần, cách xử lý giao dịch dịch vụ với tổ chức, và phí thực tế. Biên nhận trong portal và hóa đơn theo quy định có định danh riêng.
- Hồ sơ hoàn đi qua tiếp nhận → xác minh → duyệt/từ chối có lý do → chuẩn bị chi → đã hoàn hoặc cần đối soát. Giữ đủ hạn mức hoàn và đơn vị add-on ngay khi duyệt; duyệt đồng thời hai yêu cầu không thể vượt số thực trả hoặc số đơn vị còn hoàn. Bảo toàn bút toán gốc, bổ sung bút toán đảo có tham chiếu. Phân quyền tra soát, duyệt và chuyển tách biệt, gửi thay đổi trạng thái qua Hub.
- Phụ trách pháp lý rà soát quy định giao dịch từ xa, gia hạn, thông tin người bán, khiếu nại, quyền người tiêu dùng và quy định hiện hành với mô hình nhận tiền–giữ số dư–rút. Đối chiếu hợp đồng SePay và ngân hàng về thu hộ, đối soát và chi trả. Việc đặt tên sản phẩm là “ví” hay chuyển tiền thủ công không quyết định phân loại pháp lý. [Luật Thương mại điện tử](https://congbao.chinhphu.vn/van-ban/luat-so-122-2025-qh15-468683.htm) · [Luật Bảo vệ quyền lợi người tiêu dùng](https://congbao.chinhphu.vn/van-ban/luat-so-19-2023-qh15-39843.htm) · [Nghị định 52/2024/NĐ-CP](https://congbao.chinhphu.vn/tai-ve-van-ban-so-52-2024-nd-cp-41938-50259?format=pdf)
- Điều kiện phát hành gồm danh tính đơn vị bán, liên hệ hỗ trợ thực sự tiếp nhận được, thời gian làm việc và ngày hiệu lực đã duyệt. Kiểm tra bản đang hiển thị từ trang giá, trước khi thanh toán, trong biên nhận, Hub và trang chính sách. [Nguồn thông tin chung](26-general-settings.md)
