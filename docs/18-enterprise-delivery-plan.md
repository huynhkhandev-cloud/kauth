# Đặc tả mở rộng K-SSO cho doanh nghiệp

**Trạng thái ngày 25/11/2026** — thiết kế đề xuất để đội sản phẩm, backend, frontend và vận hành bàn giao từng đợt. Tên collection, route, role và event dưới đây là hợp đồng dự kiến. Các điểm vào đã có nằm trong [phụ lục hiện trạng](19-current-entry-points.md). Cơ sở xếp thứ tự nằm trong [bản rà soát](17-enterprise-capability-review.md).

**Mốc thí điểm** là một công ty đăng nhập bằng IdP của họ, IT tự cấp quyền cho nhân viên, một nhân viên nghỉ việc bị mất quyền của công ty đó và SOC truy được sự kiện. Một công ty thứ hai và một người thuộc cả hai là dữ liệu đối chứng xuyên suốt. Giữ issuer và định danh `sub` hiện tại cho application đang dùng. Thời gian thực hiện phụ thuộc vào IdP, khả năng cấp môi trường thử và người nghiệm thu của khách hàng.

## Đợt 1 · Tổ chức, thành viên và ứng dụng thuộc công ty

**Kết quả sử dụng.** Người dùng tiếp tục tạo dự án cá nhân. Tại khu vực tổ chức, chủ sở hữu mời đồng nghiệp, cấp quyền quản lý ứng dụng và có thể rời công ty sau khi chuyển giao. Quản trị viên K-SSO vận hành nền tảng thông qua các quyền hiện tại.

| Đối tượng | Hợp đồng dữ liệu đề xuất |
| --- | --- |
| Tổ chức | `organizations` có ID bất biến, slug chuẩn hóa duy nhất, tên, trạng thái và phiên bản. URL giao diện có thể dùng slug. Backend phân quyền bằng ID. |
| Thành viên | `org_memberships` có khóa duy nhất `(orgId, userId)`, trạng thái, vai trò và phiên bản. Một tài khoản có nhiều membership. Vai trò nội bộ toàn cục tiếp tục dùng cơ chế hiện tại. |
| Lời mời | `org_invitations` lưu tổ chức, email chuẩn hóa, vai trò đề nghị, người mời, digest token, hạn và trạng thái. Chấp nhận một lần bằng đúng email đã xác minh. Một lời mời gửi lại làm token cũ hết hiệu lực. |
| Ứng dụng | Client tổ chức có chủ sở hữu kiểu tổ chức. Client cá nhân hiện hữu tiếp tục có `ownerId`. Ràng buộc dữ liệu ngăn việc có hai kiểu chủ sở hữu đồng thời. `clientId` tiếp tục duy nhất ở cấp issuer. |
| Dấu vết | Sự kiện quản lý tổ chức có `orgId`, actor, target, outcome, thời điểm, correlation ID và version. Event cũ không xác định được tổ chức chỉ xuất hiện trong phạm vi vận hành thích hợp. |

| Vai trò tổ chức đề xuất | Có thể | Giới hạn |
| --- | --- | --- |
| Owner | Quản lý owner, chính sách, kết nối IdP, ứng dụng và chuyển giao. | Luôn còn ít nhất một owner hoạt động. Dùng khóa cạnh tranh trên bản ghi tổ chức khi thay owner. |
| Member admin | Mời, đình chỉ membership, quản lý nhóm và gán thành viên. | Chỉ gán các vai trò được ủy quyền. Việc cấp owner do owner thực hiện. |
| App admin | Quản lý client được giao, redirect URI và vòng đời credential. | Mỗi client phải thuộc đúng tổ chức và nằm trong tập được phân công. |
| Auditor | Xem sự kiện và cấu hình được phép đọc. | Xuất dữ liệu và đọc trường nhạy cảm là quyền riêng. |
| Member | Xem tư cách thành viên và các ứng dụng được gán. | Quyền tạo ứng dụng cá nhân tiếp tục hoạt động trong khu vực cá nhân. |

**Điểm tích hợp.** Đề xuất `GET /api/v1/me/organizations`, `GET /api/v1/orgs/:orgId/members`, `POST /api/v1/orgs/:orgId/invitations`, `PATCH /api/v1/orgs/:orgId/members/:memberId` và `/api/v1/orgs/:orgId/clients`. Bổ sung kiểm tra membership/quyền vào giao dịch ghi đã có, kèm điều kiện phiên bản cho sửa đổi. Web dùng bộ chọn “Cá nhân / Tổ chức”, hiển thị tổ chức hiện tại cạnh thao tác mời, chuyển giao, xoay khóa. Mọi truy vấn danh sách, chi tiết, số đếm và phân trang mang cùng phạm vi. [AuthorizationService hiện tại](../api/src/authorization/authorization.service.ts) · [Quản lý client](../api/src/clients/clients.service.ts)

**Dữ liệu cũ.** Client của cá nhân tiếp tục gắn với chủ cũ, client hệ thống và portal giữ chính sách hiện tại. Tạo client tổ chức mới cho đợt thí điểm. Chuyển một client đang phục vụ người dùng sang tổ chức là thao tác riêng, cần xác nhận bên giao/bên nhận, kế hoạch cho grant còn hiệu lực và lịch sử cả hai phía. Chỉ backfill quan hệ có bằng chứng sở hữu.

**Nghiệm thu.** Tạo công ty A và B, cho Lan là owner A và member B. Lan quản lý được client A, đọc được tài nguyên B theo quyền member. Đọc chi tiết, xuất, tìm kiếm, đếm và dùng cursor từ A tại B đều phải giữ kín dữ liệu A. Hai thao tác đồng thời rời vai trò owner không thể làm tổ chức mất owner cuối cùng. Lời mời hết hạn, đã nhận hoặc sai email phải có kết quả rõ ràng. Ứng dụng cá nhân đã tạo trước nâng cấp vẫn đăng nhập và sửa cấu hình bằng đường dẫn cũ.

## Đợt 2 · Đăng nhập bằng IdP của khách hàng

**Kịch bản đầu tiên.** Công ty A dùng Entra ID qua OIDC. IT xác minh domain, tạo kết nối ở trạng thái nháp, hoàn tất một lượt thử, xem kết quả ánh xạ rồi mới bật cho thành viên. Giao diện có lối khôi phục cho người vận hành được ủy quyền khi cấu hình sai. Keycloak đã có mô hình tổ chức kết hợp identity broker cho trường hợp này. [Hướng dẫn Keycloak](https://www.keycloak.org/docs/26.3.5/server_admin/)

- Lưu `org_domains` với tên miền chuẩn hóa, challenge có hạn và bằng chứng xác minh DNS. Xác minh domain dùng để định tuyến. Quyền thành viên đến từ lời mời đã nhận, SCIM hoặc chính sách JIT được owner bật rõ ràng. Xử lý yêu cầu trùng domain qua quy trình giải quyết quyền quản lý.
- Lưu `org_identity_connections` với org, giao thức, issuer chính xác, tham chiếu secret/cert, trạng thái và phiên bản. Tách cấu hình nháp và cấu hình hoạt động để thử bản mới trước khi áp dụng. Đề xuất `/api/v1/orgs/:orgId/idp-connections`, cùng thao tác `verify` và `activate`.
- Cố định org/client/connection/version vào giao dịch đăng nhập phía máy chủ. Hoàn tất callback chỉ khi state, nonce, chữ ký, issuer, audience, thời hạn và ràng buộc trình duyệt hợp lệ. Chỉ lấy metadata qua HTTPS từ điểm đến được phép, có giới hạn thời gian, dung lượng và redirect. Khóa công khai xoay được có thời gian chồng lấp. [Giao dịch Google hiện tại](../api/src/federation/google.service.ts) · [OIDC client](../api/src/oidc/client.ts)
- Định danh liên kết bằng connection và subject ổn định của IdP. Nếu email trùng tài khoản có sẵn, cần chứng minh quyền với tài khoản đó hoặc dùng liên kết đã cấp phát trước. Chỉ gửi claim thuộc tính đã phê duyệt cho ứng dụng yêu cầu. Với client hiện tại giữ nguyên hợp đồng claim.
- Khi bắt buộc SAML cho pilot, K-SSO đóng vai **SP nhận assertion**. Bổ sung entity ID, ACS, metadata/cert của IdP, đối chiếu chữ ký, audience, recipient, thời hạn, yêu cầu gốc và chống dùng lại assertion. Diễn tập đổi chứng thư. Vai trò IdP SAML phát assertion cho ứng dụng legacy là yêu cầu khác và cần khách hàng tiêu thụ riêng.

**Nghiệm thu.** Thành viên A dùng tài khoản doanh nghiệp vào đúng app A. Một người có cùng chuỗi email từ issuer khác chỉ có thể đi tiếp qua luồng liên kết thích hợp. Thay issuer, hủy flow, IdP ngừng phản hồi và đổi chứng thư đều cho kết quả có thể chẩn đoán. Tắt kết nối lỗi chỉ tác động A. Ghi lại một phiên đăng nhập Liên kết OIDC thành công với tenant pilot và một lần trở về cấu hình hoạt động trước.

## Đợt 3 · Danh bạ SCIM, nhóm và vòng đời quyền

**Chiều đồng bộ đề xuất** là Entra ID hoặc Okta gửi thay đổi đến K-SSO. Hệ thống của khách hàng là nguồn chính cho các trường được ánh xạ của membership đó. Profile cá nhân toàn hệ thống có chủ dữ liệu riêng. Tham khảo tích hợp đi vào authentik và giao thức chuẩn. [authentik với Entra ID](https://docs.goauthentik.io/users-sources/sources/social-logins/entra-id/scim/) · [RFC 7643](https://datatracker.ietf.org/doc/html/rfc7643) · [RFC 7644](https://datatracker.ietf.org/doc/html/rfc7644)

| Phần việc | Hợp đồng đề xuất |
| --- | --- |
| Credential và khám phá | Một connector gắn một org và bộ quyền provisioning riêng. Cấp credential hiển thị một lần, lưu digest, có hạn, có xoay và thu hồi. Base URL dự kiến `/scim/v2/:orgId`. Công bố `ServiceProviderConfig`, `Schemas`, `ResourceTypes` với đúng tập khả năng triển khai. |
| Danh bạ người dùng | `/Users` hỗ trợ đọc danh sách/chi tiết, tạo, cập nhật, lọc và phân trang theo profile tích hợp đã công bố. Trả media type SCIM, `ListResponse` và lỗi SCIM. Dùng `id` ổn định và bảng liên kết `(orgId, connectorId, externalId)`. `userName` có ràng buộc duy nhất trong directory. |
| Nhóm và quyền truy cập app | `/Groups` ánh xạ nhóm nguồn đến nhóm tổ chức. Thành viên nhóm phải thuộc cùng org. Gán nhóm vào ứng dụng và vai trò của ứng dụng đó. Thay đổi nhóm cập nhật phiên bản quyền. Quyền vận hành K-SSO chỉ đi qua quy trình quản trị toàn cục. |
| Cạnh tranh và thử lại | Hai lần tạo với cùng định danh nguồn không thể tạo hai người. Khi POST trùng, trả lỗi uniqueness thích hợp để connector tìm lại resource hiện hữu. PATCH áp dụng nguyên tử cho một resource. Công bố ETag/`If-Match` nếu có hỗ trợ, và kết quả khi gửi phiên bản cũ. |
| Nhân viên nghỉ việc | `active=false` hoặc DELETE theo profile sẽ vô hiệu membership của org và thu hồi quyền/grant tương ứng. Tại cấp mới, refresh và đổi code, kiểm tra membership đang hoạt động. Phiên riêng của RP và access token ngoại tuyến còn phụ thuộc cơ chế tích hợp và TTL đã thỏa thuận. |

**Nghiệm thu.** Từ connector của khách hàng, tạo Lan, đổi tên, thêm và xóa Lan khỏi nhóm, ngắt quyền rồi gửi lại cùng thay đổi. Kiểm tra cả danh bạ, kết quả đăng nhập và việc phát token mới. Ghi thời gian từ thay đổi ở nguồn, đến K-SSO tiếp nhận, đến lúc ứng dụng đích từ chối quyền. Lần đồng bộ sau hội tụ về cùng kết quả. Lan vẫn dùng được ứng dụng cá nhân và quyền hợp lệ ở B. Đối chiếu log phía nguồn với event K-SSO theo mã tham chiếu đã loại thông tin nhạy cảm.

## Đợt 4 · Nhật ký khách hàng và tích hợp SIEM

**Hợp đồng đọc.** Bắt đầu với API pull `GET /api/v1/orgs/:orgId/audit/events` và quyền máy `audit.events.read`. Mỗi bản ghi có ID bất biến, org, loại actor, mã hành động, target, outcome, timestamp, request ID và phiên bản schema. Dùng danh sách trường cho phép. Nhận diện actor dịch vụ và người dùng riêng để người điều tra xác định ai đã thu hồi quyền. [Audit hiện tại](../api/src/audit/audit.service.ts) · [Xuất và lọc hiện tại](../api/src/audit/audit-query.ts) · [ZITADEL Event API và SIEM](https://zitadel.com/docs/concepts/features/audit-trail)

**Tiếp tục sau gián đoạn.** Định nghĩa checkpoint dựa trên thứ tự công bố bền vững theo org, có thể đọc lại từ điểm đã xác nhận. Gắn cursor với org và bộ lọc. Thiết kế phải xử lý hai giao dịch commit khác thứ tự timestamp và trường hợp nhiều sự kiện cùng mili giây. Consumer lưu checkpoint sau khi ghi thành công, loại trùng bằng event ID. Khi checkpoint cũ hơn retention, trả tín hiệu khoảng trống rõ ràng cùng mốc sớm nhất còn đọc được. Ghi retention, quyền export và cách xử lý dữ liệu nhận dạng vào thỏa thuận pilot.

**Nếu khách hàng cần push**, bổ sung hàng đợi giao nhận, ký từng thông điệp, retry có giới hạn, trạng thái lỗi và replay theo đích. Worker giao nhận tách khỏi giao dịch đăng nhập. Telegram có thể tiếp tục báo động cho đội trực. Một cảnh báo qua bot không xác nhận SOC đã lưu sự kiện.

**Nghiệm thu.** SOC đọc được việc mời, cấp vai trò, đổi kết nối, thu hồi quyền và từ chối đăng nhập có ngữ cảnh org. Kiểm tra đọc đồng thời lúc có giao dịch chậm, consumer khởi động lại, cursor hết hạn và xử lý bản ghi giao hai lần. Đối soát event ID nguồn–đích cho một khoảng thời gian, kiểm tra sự kiện toàn cục và của B không xuất hiện trong luồng A.

## Đợt 5 · Danh tính máy và API được bảo vệ

Credential hẹp cho SCIM và audit có thể cấp ngay trong các đợt tương ứng. Khi backend của khách hàng cần gọi một API nghiệp vụ, đăng ký **resource server**, định nghĩa audience, scopes, service account thuộc org và owner chịu trách nhiệm. Cân nhắc `client_credentials` và xác thực client bằng khóa bất đối xứng cho pilot. Provider hiện tắt grant này và từ chối tham số resource/audience. Phải cập nhật việc đăng ký, kiểm tra tại token endpoint, cách API đích xác minh token, vòng đời khóa và hợp đồng với RP cùng một đợt. [Provider K-SSO](../api/src/oidc/provider.service.ts) · [Kiểm tra giao thức](../api/src/oidc/protocol-http.ts) · [Danh tính máy tại ZITADEL](https://zitadel.com/docs/guides/integrate/service-accounts/authenticate-service-accounts)

**Nghiệm thu.** Service A chỉ gọi được đúng API và scope đã cấp. Thu hồi khóa sẽ chặn lần cấp token kế tiếp. Thỏa thuận và đo cửa sổ hiệu lực còn lại của token đã cấp. Đội vận hành xoay khóa qua hai phiên bản, xác định actor máy trong audit và khóa được service khi ứng dụng ngừng dùng. Một token MCP hoặc token của người dùng không thể tự trở thành credential của service này.

## Đưa vào hệ thống đang phục vụ

| Thời điểm | Công việc của đợt thực hiện sau này | Bằng chứng để chuyển bước |
| --- | --- | --- |
| Trước thay đổi | Chốt phiên bản phát hành, baseline tải/độ trễ/lỗi đăng nhập, danh sách client cũ, người trực và đầu mối IT khách hàng. Thống nhất giới hạn offboarding và retention. | Biên bản pilot có hai bên xác nhận. Cửa sổ đo, tập client và mục tiêu có đơn vị rõ ràng. |
| Mở rộng schema | Migration bổ sung collection/index, xử lý tương thích khi replica cũ/mới cùng phục vụ. Đo thời gian xây index trên dữ liệu đại diện. | Bản cũ đọc được dữ liệu cũ, bản mới xử lý được bản ghi thiếu trường tùy chọn, khôi phục được bản sao độc lập. |
| Chạy thử biệt lập | Dùng hai org mẫu, một user chung, một ứng dụng cá nhân cũ và một RP độc lập. Kiểm tra cả portal, REST, MCP, export và kênh quản trị có thể đọc đối tượng mới. | Ma trận quyền có ví dụ cho cả cho phép/từ chối. Mọi đường dẫn có chủ thể chịu trách nhiệm; không cấp quyền tenant qua công cụ toàn cục. |
| Mở theo từng khách hàng | Bật riêng từng capability cho org pilot. Ghi lại tỷ lệ hoàn tất login, lỗi linkage, thời gian cấp/thu hồi, độ trễ audit, backlog, tải DB, chất lượng email. | So với baseline và ngưỡng hai bên đã chốt. Mỗi sai lệch có người quyết định tiếp tục hay dừng mở rộng. |
| Quay lui | Dừng cấp mới qua capability lỗi, khôi phục cấu hình trước, bảo toàn audit. Khi dừng SCIM phải có danh sách thay đổi đang chờ và đường offboarding thủ công. | Diễn tập ngừng từng connector trong lúc org B vẫn đăng nhập. Quyền từng bị thu hồi tiếp tục bị từ chối sau rollback. |
| Bàn giao vận hành | Quickstart RP mẫu, hướng dẫn IT onboarding, quy trình mất IdP/khóa, lịch luân chuyển credential, cách xuất chứng cứ và diễn tập phục hồi. | Một kỹ sư ngoài nhóm tích hợp được bằng tài liệu. Kèm kết quả đo RTO/RPO và bằng chứng xử lý ca nghỉ việc từ nguồn tới RP. |

### Những quyết định cần chốt với khách hàng đầu tiên

1. Chọn một RP và một IdP thật. Ghi rõ phía nào phát danh tính, giao thức được phép và ai có quyền thay chứng thư hoặc secret.
2. Xác định nguồn chính cho membership, nhóm và tên hiển thị ở cấp doanh nghiệp. Chốt chính sách JIT và xử lý khi một người làm việc cho hai công ty.
3. Thống nhất điều kiện “thu hồi hoàn tất” ở từng tầng K-SSO, token còn hiệu lực và phiên của ứng dụng đích. Cần đầu mối của RP nếu cam kết bao gồm phiên riêng tại RP.
4. Chốt kênh nhận audit, retention, trường nhận dạng được phép xuất, người có quyền đọc và cách bàn giao dữ liệu khi kết thúc hợp đồng.

Đội triển khai có thể chia issue theo từng đợt. Một issue hoàn thành khi có luồng sử dụng từ giao diện hoặc connector đến dữ liệu đã lưu, kiểm tra quyền, audit và bằng chứng nghiệm thu tương ứng. Các ca và bước phát hành trong tài liệu này là công việc cho đợt triển khai được ủy quyền sau.
