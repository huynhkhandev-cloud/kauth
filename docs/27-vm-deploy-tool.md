# Hướng dẫn dùng Tool Deploy K-SSO lên VM từ A-Z

Tool `./deploy.sh` ở thư mục gốc cho phép tự build, kiểm thử, đóng gói, backup, swap nguyên tử, kiểm tra sức khỏe và tự động rollback trên VM production (`https://auth.kwork.io.vn`) chỉ bằng 1 câu lệnh.

## 1. Thiết lập lần đầu (1 lần duy nhất)

1. Kiểm tra file cấu hình `.deploy.env` (đã tạo sẵn từ `.deploy.env.example` và đã được `.gitignore` bỏ qua, không chứa mật khẩu).
2. Cài khóa SSH Ed25519 lên VM để các lần sau deploy không cần nhập mật khẩu:

```bash
./deploy.sh setup-ssh
# hoặc
npm run deploy:setup-ssh
```

## 2. Các lệnh sử dụng hằng ngày

| Mục đích | Lệnh trực tiếp | Lệnh qua npm |
| --- | --- | --- |
| Deploy **chỉ Frontend** (hotfix UI, zero-downtime, không restart API) | `./deploy.sh web` | `npm run deploy:web` |
| Deploy **chỉ Backend** (build + test + swap `api/dist` + restart service) | `./deploy.sh api` | `npm run deploy:api` |
| Deploy **toàn bộ** (Backend + Frontend) | `./deploy.sh all` | `npm run deploy` |
| Deploy kèm chạy **DB migration** mới | `./deploy.sh all --migrate` | `npm run deploy -- --migrate` |
| Chạy thử kiểm tra build & test (**không động VM**) | `./deploy.sh all --dry-run` | `npm run deploy -- --dry-run` |
| Xem trạng thái dịch vụ, RAM/Disk, DB migration & bản backup | `./deploy.sh status` | `npm run deploy:status` |
| Xem log trực tiếp (`api`, `mail`, hoặc `all`) | `./deploy.sh logs api 100` | `npm run deploy:logs -- api 100` |
| Chạy riêng DB migration an toàn | `./deploy.sh migrate` | `npm run deploy:migrate` |
| **Rollback** tức thì về bản trước đó | `./deploy.sh rollback latest` | `npm run deploy:rollback -- latest` |
| Mở SSH nhanh vào `/opt/apps/k-sso` trên VM | `./deploy.sh ssh` | — |

## 3. Tùy chọn bổ sung (Flags)

- `--dry-run`: chạy đủ bước kiểm tra, build, đóng gói rồi dừng trước khi kết nối VM.
- `--migrate`: tự chạy `db:migrate --confirm-database <MONGODB_NAME>` nếu phát hiện có migration `pending`. Nếu có migration `pending` mà không truyền `--migrate`, tool sẽ tự động hủy & rollback `api/dist` về bản cũ để bảo vệ production.
- `--install-deps`: ép chạy `npm ci --omit=dev` trên VM (mặc định tool tự so SHA-256 của `api/package-lock.json` và tự cài khi có thay đổi).
- `--skip-tests` / `--skip-lint`: bỏ qua test/lint khi cần hotfix khẩn cấp.
- `-y` / `--yes`: bỏ qua câu hỏi xác nhận `y/N`.

## 4. Cơ chế an toàn tích hợp sẵn

- **Không bao giờ ghi đè `.env` hay secrets trên VM**: chỉ đóng gói `api/dist`, `app/dist` (và `package.json`/`package-lock.json` khi cần cài deps).
- **Backup tự động trước mỗi lần swap**: lưu bản cũ tại `/opt/apps/k-sso/.releases/<YYYYMMDD-HHMMSS>/` và giữ 5 bản gần nhất.
- **Tự động Rollback khi lỗi**: nếu migration lỗi, service không khởi động được hoặc `/api/v1/health/ready` không sẵn sàng trong `45s`, tool tự khôi phục bản cũ, khởi động lại service và in 40 dòng log gần nhất của `ksso-api.service`.



# 1) Deploy riêng Frontend (hotfix UI cực nhanh, zero-downtime, không restart API)
./deploy.sh web

# 2) Deploy riêng Backend (build + lint + Vitest UTC + swap api/dist + restart service)
./deploy.sh api

# 3) Deploy trọn bộ Backend + Frontend
./deploy.sh all

# 4) Deploy kèm chạy MongoDB migration mới (khi có migration pending)
./deploy.sh all --migrate

# 5) Chạy thử toàn bộ kiểm tra & build trước khi đẩy thật (KHÔNG động VM)
./deploy.sh all --dry-run

# 6) Xem sức khỏe production, RAM/Disk, DB migration, và danh sách backup
./deploy.sh status

# 7) Xem log trực tiếp từ systemd trên VM (api | mail | all)
./deploy.sh logs api 100

# 8) Rollback tức thì về bản trước đó
./deploy.sh rollback latest
