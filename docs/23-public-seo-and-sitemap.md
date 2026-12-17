# SEO cho trang công khai K-SSO

**Trong workspace ngày 25/11/2026, registry của API, sitemap XML và router cùng khai báo 10 trang công khai.** Khi Nest phục vụ frontend, HTML ban đầu có nội dung trang, canonical tự tham chiếu và dữ liệu có cấu trúc. React cập nhật metadata khi đổi trang hoặc ngôn ngữ. Portal tài khoản và console nội bộ dùng `noindex`. Số URL Google đã thu thập hoặc lập chỉ mục cần đối chiếu riêng trong Search Console sau khi phát hành. [Registry](../api/src/seo/public-pages.ts) · [XML](../app/public/sitemap.xml) · [HTTP](../api/src/security/http.ts) · [RouteSeo](../app/src/platform/seo/RouteSeo.tsx)

## Các trang đáng được tìm thấy

Đề xuất dùng đường dẫn tiếng Việt ổn định, trước mắt giữ origin đang công bố. Các đường dẫn bên dưới chỉ vào sitemap khi nội dung đã duyệt, có bản HTML và có liên kết trong điều hướng công khai.

| URL | Câu hỏi trang phải trả lời | Chủ nội dung và điểm liên kết |
| --- | --- | --- |
| `/`, `/login` | K-SSO dành cho ai? Đăng nhập ở đâu? | Sản phẩm; trang chủ dẫn tới tính năng, bảng giá và hướng dẫn. |
| `/features` | K-SSO hỗ trợ OIDC/MFA nào, theo điều kiện nào? | Kỹ thuật và sản phẩm; dẫn đến hướng dẫn OIDC và bảng giá. |
| `/pricing` | Free bao gồm gì, từng gói tốn bao nhiêu, quota nào có thể mua thêm? | Sản phẩm; lấy bản catalog published, liên kết chính sách và liên hệ. |
| `/guides/oidc` | Nhà phát triển lấy issuer, cấu hình callback và hoàn tất đăng nhập mẫu thế nào? | Developer relations; ví dụ dùng dữ liệu công khai, dẫn tới discovery và hướng dẫn xử lý lỗi. |
| `/guides/quotas` | MAU/chỗ tài nguyên được đếm thế nào, ai nhận thông báo, mua thêm khi nào? | Sản phẩm; dẫn từ pricing và từ thông báo chạm quota. |
| `/policies/purchase`, `/policies/refunds` | Khi nào gói có hiệu lực, gia hạn ra sao, khách yêu cầu và theo dõi hoàn tiền thế nào? | Tài chính, pháp lý; truy cập được qua footer, checkout và biên nhận. |
| `/policies/wallet` | Tiền nào có thể rút, ai xét duyệt, phí và thời gian xử lý? | Tài chính; tóm tắt phần khách hàng của quy trình rút đã duyệt. |
| `/contact` | Liên hệ ai khi gặp lỗi mua, hoàn hoặc sử dụng dịch vụ, vào thời gian nào? | Hỗ trợ; hiển thị từ [Cấu hình chung](26-general-settings.md). |

Tập trên có **10 canonical**, gồm hai URL hiện tại và tám URL mới. Đây là độ phủ đề xuất của sitemap khi đủ điều kiện phát hành. Chỉ số thành công là khách tìm thấy câu trả lời phù hợp và tiếp tục được sang đăng ký/tích hợp/hỗ trợ. Google quyết định crawl và index độc lập. [Google Search Central – Crawling and indexing FAQ](https://developers.google.com/search/help/crawling-index-faq)

## Hợp đồng giữa nội dung, router và crawler

1. Tạo một danh mục trang công khai có `path, locale, title, description, canonicalPath, publishedAt, contentUpdatedAt, indexable`. Dùng cùng danh mục cho router app, allowlist phục vụ HTML và header ở backend hoặc edge, sitemap, nav/footer và metadata. Tại nơi sinh HTML, origin lấy từ origin công khai tin cậy của môi trường. Staging chỉ phục vụ người được phép và có chính sách loại khỏi tìm kiếm.
2. Dựng trước HTML hoặc render phía server cho mỗi trang công khai: title/H1/description, nội dung chính, canonical tự tham chiếu và liên kết HTML thực đều có ngay ở phản hồi đầu. RouteSeo giữ chúng nhất quán sau chuyển trang. URL chuẩn trả 200; đường dẫn lỗi trả 404 và bản cũ có đích thay thế dùng redirect vĩnh viễn. Tham số theo dõi không tạo một trang riêng trong sitemap. [Google – JavaScript SEO](https://developers.google.com/search/docs/crawling-indexing/javascript/javascript-seo-basics)
3. Với một URL đổi ngôn ngữ trong trình duyệt, dùng một canonical và `lang` đúng ngôn ngữ HTML đầu. Chỉ xuất `hreflang` cho phiên bản dịch có URL riêng, có liên kết đối ứng. Lấy `lastmod` từ thay đổi nội dung có ý nghĩa; bỏ trường nếu thiếu ngày đáng tin. Không tăng số URL bằng bản sao mỏng theo gói, mã giảm giá hay banner. [Google – Xây dựng sitemap](https://developers.google.com/search/docs/crawling-indexing/sitemaps/build-sitemap)
4. Bảo vệ portal, admin, ví, billing, đơn, hóa đơn, thông báo, QR, callback, interaction, reset token và API bằng quyền truy cập thích hợp và cache riêng/`no-store` cho dữ liệu cá nhân. Loại các URL này khỏi sitemap, liên kết quảng bá và dữ liệu có cấu trúc. Áp dụng `noindex` cho trang tiện ích phù hợp. `robots.txt` điều khiển crawl; muốn Google đọc chỉ thị `noindex` trên một trang công khai thì phải cho crawler truy cập chỉ thị đó. [Robots hiện tại](../app/public/robots.txt) · [Google – Block indexing](https://developers.google.com/search/docs/crawling-indexing/block-indexing)
5. Banner chỉ liên kết đến landing đã xuất bản, bỏ mã tracking/coupon khỏi canonical. Nội dung giá, quyền lợi và chính sách dẫn ra từ catalog cùng phiên bản đang bán. Tên pháp nhân, email, điện thoại trong footer, trang liên hệ và dữ liệu Organization lấy từ cấu hình published. Cập nhật nội dung nguồn phải làm mới cache HTML và sitemap chịu ảnh hưởng.

## Đo kết quả sau lần phát hành được duyệt

| Kiểm tra | Bằng chứng nghiệm thu |
| --- | --- |
| Trước khi gửi sitemap | Với mỗi canonical, kiểm HTTP cuối, robots header, canonical, HTML khi tắt JS, nội dung riêng, link đến/đi, bản di động và sitemap chứa đúng một `loc`. Kiểm tra một URL sai trả 404 thật. |
| Loại dữ liệu riêng | Kiểm tra XML, HTML đầu, structured data và cache công khai đều không có ID giao dịch, số dư, bank account, email cá nhân hoặc mã xác thực. |
| Search Console | Chủ property gửi sitemap sau phát hành. Ghi thời điểm “Last read”, số URL phát hiện, Page indexing, canonical Google chọn và URL Inspection ở trang giá, một bài hướng dẫn và chính sách. So baseline tại ngày 0, 7 và 28. |
| Chẩn đoán | Nếu phát hiện nhưng chưa index, phân loại theo noindex/robots, soft 404, duplicate canonical, chất lượng/khác biệt nội dung hoặc crawl chưa tới. Đối chiếu log HTTP và báo cáo; mỗi loại có người phụ trách và ngày xem lại. |

Trong lần lập tài liệu này đã đọc sitemap công khai và đối chiếu mã nguồn. Phát hành HTML, gửi sitemap và số liệu Search Console là các bước nghiệm thu sau.
