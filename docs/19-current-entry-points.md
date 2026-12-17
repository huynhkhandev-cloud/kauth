# Phụ lục kiểm kê các điểm vào K-SSO

Đối chiếu ngày 25/11/2026 với mã nguồn trong workspace. Bảng phục vụ việc tìm chính xác thành phần phải sửa khi thêm chức năng. Phạm vi quyền, điều kiện MFA và đầu vào nằm trong controller và service liên kết. Các đường dẫn trong bảng là mẫu route.

## API NestJS

Bảng sau ghi các điểm vào của nhóm chức năng danh tính. Các controller thanh toán, thông báo, cấu hình chung và trang công khai nằm trong các module tương ứng. Phần OIDC bên dưới được gắn qua Express riêng. [IdentityModule](../api/src/identity.module.ts)

### AiPublicController

[Mã nguồn](../api/src/ai/ai.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/ai/status` |
| POST | `/api/v1/ai/chat` |
| POST | `/api/v1/ai/chat/stream` |

### AiAdminController

[Mã nguồn](../api/src/ai/ai.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/ai/dashboard` |
| PUT | `/api/v1/internal/ai/config` |
| POST | `/api/v1/internal/ai/test` |
| POST | `/api/v1/internal/ai/models` |
| POST | `/api/v1/internal/ai/subjects/control` |

### ClientsController

[Mã nguồn](../api/src/clients/clients.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/clients` |
| GET | `/api/v1/internal/clients/:id` |
| GET | `/api/v1/internal/clients/:id/summary` |
| GET | `/api/v1/internal/clients/:id/users` |
| DELETE | `/api/v1/internal/clients/:id/users/:userId` |
| POST | `/api/v1/internal/clients/:id/revoke-all` |
| GET | `/api/v1/internal/clients/:id/activity` |
| POST | `/api/v1/internal/clients` |
| PUT | `/api/v1/internal/clients/:id` |
| PATCH | `/api/v1/internal/clients/:id/status` |
| POST | `/api/v1/internal/clients/:id/secret` |

### PersonalClientsController

[Mã nguồn](../api/src/clients/personal-clients.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/me/clients` |
| GET | `/api/v1/me/clients/:id` |
| GET | `/api/v1/me/clients/:id/summary` |
| GET | `/api/v1/me/clients/:id/users` |
| DELETE | `/api/v1/me/clients/:id/users/:userId` |
| POST | `/api/v1/me/clients/:id/revoke-all` |
| GET | `/api/v1/me/clients/:id/activity` |
| POST | `/api/v1/me/clients` |
| PUT | `/api/v1/me/clients/:id` |
| PATCH | `/api/v1/me/clients/:id/status` |
| POST | `/api/v1/me/clients/:id/secret` |

### WorkspacesController

[Mã nguồn](../api/src/clients/workspaces.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/me/workspaces` |
| POST | `/api/v1/me/workspaces` |

### OpenApiController

[Mã nguồn](../api/src/common/openapi.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/openapi.json` |

### PublicController

[Mã nguồn](../api/src/credentials/public.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/security/csrf` |
| POST | `/api/v1/invitations/accept` |
| POST | `/api/v1/password/forgot` |
| POST | `/api/v1/password/reset` |
| POST | `/api/v1/email/verify` |

### GoogleController

[Mã nguồn](../api/src/federation/google.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/auth/methods` |
| GET | `/api/v1/auth/google/callback` |
| GET | `/api/v1/me/identities` |
| POST | `/api/v1/me/identities/google` |
| DELETE | `/api/v1/me/identities/google` |

### HealthController

[Mã nguồn](../api/src/health/health.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/health/live` |
| GET | `/api/v1/health/ready` |
| GET | `/api/v1/internal/health` |
| GET | `/api/v1/internal/metrics` |

### InteractionsController

[Mã nguồn](../api/src/interactions/interactions.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| POST | `/interaction/:uid/google/start` |
| GET | `/interaction/:uid/google/complete` |
| GET | `/interaction/:uid/context` |
| POST | `/interaction/:uid/password` |
| POST | `/interaction/:uid/totp/enroll` |
| POST | `/interaction/:uid/totp/confirm` |
| POST | `/interaction/:uid/totp/verify` |
| POST | `/interaction/:uid/recovery` |
| POST | `/interaction/:uid/consent` |
| POST | `/interaction/:uid/abort` |
| POST | `/interaction/:uid/webauthn/options` |
| POST | `/interaction/:uid/webauthn/verify` |

### McpProtocolController

[Mã nguồn](../api/src/mcp/mcp.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/.well-known/oauth-protected-resource` |
| GET | `/.well-known/oauth-protected-resource/mcp` |
| GET | `/.well-known/oauth-authorization-server` |
| GET | `/.well-known/oauth-authorization-server/mcp/oauth` |
| GET | `/.well-known/openid-configuration/mcp/oauth` |
| GET | `/mcp/oauth/.well-known/oauth-authorization-server` |
| GET | `/mcp/oauth/.well-known/openid-configuration` |
| POST | `/mcp/oauth/register` |
| GET | `/mcp/oauth/authorize` |
| POST | `/mcp/oauth/token` |
| POST | `/mcp/oauth/revoke` |
| POST | `/mcp` |
| GET | `/mcp` |
| DELETE | `/mcp` |

### McpPersonalController

[Mã nguồn](../api/src/mcp/mcp.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/me/mcp/oauth/requests/:id` |
| POST | `/api/v1/me/mcp/oauth/decision` |
| GET | `/api/v1/me/mcp/info` |
| GET | `/api/v1/me/mcp/tokens` |
| POST | `/api/v1/me/mcp/tokens` |
| DELETE | `/api/v1/me/mcp/tokens/:id` |
| POST | `/api/v1/me/mcp/playground` |

### McpAdminController

[Mã nguồn](../api/src/mcp/mcp.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/mcp/info` |
| GET | `/api/v1/internal/mcp/tokens` |
| POST | `/api/v1/internal/mcp/tokens` |
| DELETE | `/api/v1/internal/mcp/tokens/:id` |
| POST | `/api/v1/internal/mcp/playground` |

### PortalController

[Mã nguồn](../api/src/portal/portal.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/portal/auth/start` |
| GET | `/api/v1/portal/auth/callback` |
| GET | `/api/v1/portal/session` |
| POST | `/api/v1/portal/logout` |

### TelegramWebhookController

[Mã nguồn](../api/src/telegram/telegram.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| POST | `/api/v1/telegram/webhook` |

### TelegramAdminController

[Mã nguồn](../api/src/telegram/telegram.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/telegram/config` |
| POST | `/api/v1/internal/telegram/verify-token` |
| PUT | `/api/v1/internal/telegram/config` |
| POST | `/api/v1/internal/telegram/test-message` |
| POST | `/api/v1/internal/telegram/rotate-secret` |

### AccountController

[Mã nguồn](../api/src/users/account.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/me` |
| GET | `/api/v1/me/applications` |
| PATCH | `/api/v1/me` |
| POST | `/api/v1/me/password` |
| POST | `/api/v1/me/email-change` |
| GET | `/api/v1/me/mfa` |
| POST | `/api/v1/me/mfa/totp/enroll` |
| POST | `/api/v1/me/mfa/totp/confirm` |
| DELETE | `/api/v1/me/mfa/totp` |
| POST | `/api/v1/me/recovery-codes` |
| GET | `/api/v1/me/sessions` |
| DELETE | `/api/v1/me/sessions` |
| DELETE | `/api/v1/me/sessions/:id` |
| POST | `/api/v1/me/mfa/webauthn/options` |
| POST | `/api/v1/me/mfa/webauthn/confirm` |
| DELETE | `/api/v1/me/mfa/webauthn/:id` |

### AdminController

[Mã nguồn](../api/src/users/admin.controller.ts)

| Phương thức | Đường dẫn |
| --- | --- |
| GET | `/api/v1/internal/overview` |
| GET | `/api/v1/internal/policies` |
| GET | `/api/v1/internal/super-admin/status` |
| POST | `/api/v1/internal/super-admin/bootstrap` |
| GET | `/api/v1/internal/users` |
| GET | `/api/v1/internal/users/:id` |
| DELETE | `/api/v1/internal/users/:id/sessions` |
| DELETE | `/api/v1/internal/users/:id/sessions/:sessionId` |
| DELETE | `/api/v1/internal/users/:id/applications/:clientId` |
| POST | `/api/v1/internal/users/:id/password-reset` |
| POST | `/api/v1/internal/users/invitations` |
| GET | `/api/v1/internal/invitations` |
| DELETE | `/api/v1/internal/invitations/:id` |
| POST | `/api/v1/internal/invitations/:id/resend` |
| GET | `/api/v1/internal/sessions` |
| DELETE | `/api/v1/internal/sessions/:id` |
| POST | `/api/v1/internal/users/:id/email-verification` |
| PATCH | `/api/v1/internal/users/:id/status` |
| PUT | `/api/v1/internal/roles/:userId/:role` |
| DELETE | `/api/v1/internal/roles/:userId/:role` |
| POST | `/api/v1/internal/users/:id/recovery` |
| GET | `/api/v1/internal/recoveries` |
| POST | `/api/v1/internal/recoveries/:id/approvals` |
| DELETE | `/api/v1/internal/recoveries/:id` |
| POST | `/api/v1/internal/recoveries/:id/complete` |
| POST | `/api/v1/internal/recoveries/:id/emergency-complete` |
| GET | `/api/v1/internal/audit` |
| GET | `/api/v1/internal/audit/export` |

## Các điểm vào ngoài bảng controller

| Thành phần | Điểm vào và công dụng |
| --- | --- |
| Provider tại `/oidc` | Discovery, JWKS, authorize, token, UserInfo, introspection, revocation và kết thúc phiên. Các bước tiếp tục interaction do thư viện provider quản lý. [Cấu hình provider](../api/src/oidc/provider.service.ts) |
| HTTP | Alias metadata OAuth `/.well-known/oauth-authorization-server/oidc`, mount provider, parser cho MCP và webhook, phân phối frontend khi cấu hình. [HTTP](../api/src/security/http.ts) |
| Worker thư | Nhận job SMTP từ outbox bằng lease, xử lý retry và job hết lượt thử. [Worker](../api/src/mail/mail-worker.service.ts) |
| Operator | Quản lý dữ liệu, tài khoản đầu tiên, portal, client, kiểm kê khóa, khôi phục và nhập danh tính. [Dispatcher](../api/src/operator/main.ts) |
| Khóa ngoại tuyến | Stage, kích hoạt và cho nghỉ khóa ký, keyring và cookie. [Khóa ký](../api/src/operator/signing-command.ts), [keyring](../api/src/operator/keyring-command.ts) |

### Lệnh operator khai báo trong dispatcher

`db:status`, `db:migrate`, `audit:export`, `admin:bootstrap`, `portal:provision`, `portal:status`, `portal:rotate`, `client:create`, `client:update`, `client:rotate`, `auth:restore-start`, `auth:restore-status`, `auth:invalidate-after-restore`, `auth:restore-complete`, `migration:plan`, `migration:check`, `migration:apply`, `migration:reconcile`, `migration:export`, `keys:references`, `keys:reencrypt`, `keys:retire-encryption`, `keys:retire-lookup`.

### Màn hình trình duyệt

Các đường dẫn cố định của portal và console nằm trong [router](../app/src/app/App.tsx) và [danh sách route](../app/src/app/routes.ts).

- `/`
- `/login`
- `/invite`
- `/forgot-password`
- `/reset-password`
- `/verify-email`
- `/signed-out`
- `/error`
- `/account`
- `/account/orgs`
- `/account/billing`
- `/account/wallet`
- `/account/notifications`
- `/account/applications`
- `/account/security`
- `/account/sessions`
- `/account/mcp`
- `/account/mcp/authorize`
- `/account/recovery`
- `/internal`
- `/internal/billing`
- `/internal/settings/general`
- `/internal/users`
- `/internal/invitations`
- `/internal/sessions`
- `/internal/clients`
- `/internal/recoveries`
- `/internal/policies`
- `/internal/mcp`
- `/internal/telegram`
- `/internal/ai`
- `/internal/audit`

Các màn hình có tham số gồm `/interaction/:uid`, `/account/orgs/:orgId`, `/account/applications/:clientId`, `/internal/clients/:clientId` và `/internal/users/:userId`. Widget AI xuất hiện trong giao diện tùy ngữ cảnh.

Các trang công khai còn có `/features`, `/pricing`, `/guides/oidc`, `/guides/quotas`, `/contact` và ba chính sách tại `/policies/purchase`, `/policies/refunds`, `/policies/wallet`. Sitemap và HTML do API phục vụ cùng lấy canonical từ [danh mục trang công khai](../api/src/seo/public-pages.ts).

Đọc [bản đánh giá chức năng](17-enterprise-capability-review.md) để đối chiếu các điểm vào này với nhu cầu của một khách hàng doanh nghiệp.
