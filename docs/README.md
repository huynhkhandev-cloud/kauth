# K-SSO implementation blueprint

Blueprint drafted on **2026-11-17**. The **2026-11-25** capability review covers the current backend, frontend and operator surfaces. The project owner reports that K-SSO is running in production. The review identifies the operational evidence needed to evaluate that deployment.

## Rà soát và mở rộng cho doanh nghiệp

- [17 — Hiện trạng và khoảng trống](17-enterprise-capability-review.md) đối chiếu chức năng đang có với Keycloak, ZITADEL và authentik, kèm căn cứ xếp ưu tiên.
- [18 — Đặc tả và lộ trình](18-enterprise-delivery-plan.md) mô tả tổ chức, SSO doanh nghiệp, SCIM, audit/SIEM và danh tính máy, cùng điều kiện nghiệm thu và quay lui.
- [19 — Kiểm kê điểm vào](19-current-entry-points.md) liệt kê các route HTTP, màn hình, worker, OIDC và công cụ operator đã tìm thấy trong mã.

## Gói dịch vụ, thanh toán và các trang công khai

Các mục 20–26 là đặc tả đề xuất, chưa phải bảng giá hay chính sách đã có hiệu lực.

| Tài liệu | Dùng để quyết định |
| --- | --- |
| [20 — Gói, feature và bucket quota](20-plans-features-quotas.md) | Phần giữ trong Free, giá và hạn mức từng gói, nguyên tắc đo MAU và chuyển dữ liệu cũ. |
| [21 — Subscription, SePay, ví và khuyến mãi](21-commerce-sepay-wallet.md) | Luồng tiền và cấp quyền qua checkout, gia hạn, QR, ví, sổ cái, coupon và banner. |
| [22 — Chính sách mua hàng và hoàn tiền](22-purchase-refund-policy.md) | Nội dung cho khách hàng, điều kiện xét hoàn, thời hạn xử lý và căn cứ cần rà soát trước khi mở bán. |
| [23 — SEO và sitemap](23-public-seo-and-sitemap.md) | Vì sao sitemap có hai URL, những trang công khai cần thêm và cách đo kết quả trên Search Console. |
| [24 — Notification Hub và mua thêm quota](24-notification-hub-quota-addons.md) | Hộp thư realtime, cảnh báo sắp hết, ngắt đúng thao tác đã hết quota và phục hồi sau khi nâng gói hoặc mua thêm. |
| [25 — Rút tiền, duyệt và chuyển khoản thủ công](25-wallet-withdrawal.md) | Số dư được rút, chặn chi trùng, trách nhiệm admin và xử lý khi chưa biết kết quả ngân hàng. |
| [26 — Cấu hình chung](26-general-settings.md) | Quản lý email, số điện thoại và thông tin người bán dùng chung cho giao diện, SEO, chính sách và thư giao dịch. |

**Thứ tự triển khai đề xuất.** Công bố cấu hình liên hệ và dựng catalog Free trước. Đo quota ở chế độ quan sát trong khi chuẩn bị Hub và trang công khai. Sau khi duyệt chính sách và đối soát xong luồng tiền ở môi trường thí điểm, mở checkout, ví, hoàn tiền và yêu cầu rút theo từng cờ tính năng. Chỉ bật chặn quota thương mại khi người dùng đã được thông báo, có đường nâng gói/mua thêm phù hợp và có thể liên hệ hỗ trợ.

## Original implementation blueprint

K-SSO will be a self-hosted OpenID Connect identity provider. Applications that currently sign in through Auth0 will redirect to K-SSO instead. The backend belongs in `../api/` and uses NestJS with the MongoDB connection configured in `api/.env`. The frontend belongs in `../app/` and uses Vite, React, and TypeScript.

This directory started as an English implementation blueprint. The owner subsequently requested backend implementation and Google sign-in/signup. Documents 12–16 track the implementation and its remaining gaps. No deployment, live identity migration, or production authentication change is authorized by this source work.

## Start here

| Document | Purpose |
| --- | --- |
| [01 — Requirements and architecture](01-requirements-and-architecture.md) | Scope, design decisions, trust boundaries, and ownership |
| [02 — OIDC and client integration](02-oidc-and-client-integration.md) | Issuer, endpoints, client registration, claims, tokens, and existing environment variables |
| [03 — MongoDB and provider adapter](03-mongodb-and-provider-adapter.md) | Collections, indexes, persistence, concurrency, and revocation |
| [04 — Authentication, MFA, and security](04-authentication-mfa-and-security.md) | Passwords, registration, recovery, TOTP, passkeys, and abuse controls |
| [05 — NestJS backend](05-nestjs-backend.md) | Modules, framework integration, REST contracts, and authorization |
| [06 — Vite frontend](06-vite-frontend.md) | Login interactions, account portal, admin screens, and browser security |
| [07 — Configuration and local development](07-configuration-and-local-development.md) | MongoDB environment mapping, secrets, origin routing, and future startup workflow |
| [08 — Auth0 migration](08-auth0-migration.md) | Compatibility inventory, account mapping, credential migration, cutover, and rollback |
| [09 — Operations](09-operations.md) | Hosting topology, key rotation, backups, monitoring, and incident response |
| [10 — Implementation and acceptance](10-implementation-and-acceptance.md) | Ordered milestones, concrete test cases, and release gates |
| [11 — Research references](11-research-references.md) | Official sources, evidence, and version limitations |
| [12 — Backend implementation status](12-backend-implementation-status.md) | Implemented source, evidence limits, and outstanding work |
| [13 — Operator commands](13-operator-commands.md) | Available commands and their exact operational scope |
| [14 — Backend acceptance traceability](14-backend-acceptance-traceability.md) | Source locations and missing proof for the acceptance matrix |
| [15 — Key rotation workflows](15-key-rotation-workflows.md) | Protected key candidates, signing overlap, re-encryption and retirement limits |
| [16 — Mail worker operations](16-mail-worker-operations.md) | Dedicated worker startup, queue behavior, shutdown, and delivery evidence limits |

## Workspace evidence recorded for the original blueprint

The following facts were read from the local workspace, rather than inferred from a generic NestJS project:

- `api/package.json` declares NestJS `^12.0.1`, Express, ESM, Vitest, and Oxlint, with Node 24.x at or above 24.15.0. `AppModule` wires validated configuration, MongoDB, security, and identity modules. `main.ts` mounts the provider and generates protected OpenAPI metadata.
- `api/AGENTS.md` requires checking first-party Nest packages, preserving ESM `.js` relative imports, and using Vitest conventions. Current online documentation may describe a newer minor version than the local project.
- `app/` uses React, Vite, and TypeScript with a local authentication proxy. The [frontend guide](06-vite-frontend.md) covers public pages, account and organization portals, billing, notifications and internal administration.
- `api/.env` contains the names `MONGODB_URI`, `MONGODB_NAME`, `MONGODB_MAX_POOL_SIZE`, `MONGODB_USERNAME`, and `MONGODB_PASSWORD`. Secret values are deliberately not reproduced. Presence of these variables does not establish database reachability, permissions, or replica-set support.
- The consuming application's callback handler, session code, and MFA checks are not present in this workspace. Compatibility and live migration remain unverified dependencies.

Package ranges above are observations, not recommendations to upgrade or a claim about registry availability. Preserve existing lockfiles and record exact compatible versions during implementation.

## Target outcome

An existing confidential application should eventually be configured with:

```dotenv
OIDC_ISSUER=https://sso.example.com/oidc
OIDC_CLIENT_ID=kwork-web
OIDC_CLIENT_SECRET=<new-secret-issued-by-k-sso>
OIDC_MFA_AMR_VALUES=mfa,otp,hwk
```

`sso.example.com` is an illustrative domain, not an assigned production hostname. The issuer must match discovery and token claims exactly. The secret belongs to the consuming application's backend, never to a Vite bundle. These variables belong to the **client**; K-SSO has its own server configuration, described in [07](07-configuration-and-local-development.md).

This is a target integration contract, not a promise that replacing four environment values is sufficient. Auth0-specific audience parameters, custom claims, user identifiers, MFA interpretation, logout URLs, and provisioning may require changes in the consuming application.

## Design baseline

Use a maintained OIDC protocol implementation inside NestJS, with K-SSO owning the users, authentication policies, interaction UI, MongoDB adapter, and operations. The selected protocol engine is `oidc-provider`, subject to a version-specific integration gate. Its upstream supports persistent adapters and custom interactions; using that library does not require sending authentication requests to Auth0. [Upstream project](https://github.com/panva/node-oidc-provider)

Initial scope is one organization, multiple explicitly registered first-party applications, password plus TOTP MFA, an account portal, and an administrator portal. Password registration remains invitation-only. The owner subsequently authorized Google sign-in and signup for verified new Google identities, without automatic email linking or administrator roles. A separate WebAuthn milestone avoids falsely labelling every passkey as hardware-backed MFA.

Current implementation references: [API setup](../api/README.md), [source status](12-backend-implementation-status.md), and [operator commands](13-operator-commands.md). Source implementation does not establish runtime acceptance; the owner currently prohibits agent build/run/test execution and Docker.

All lifetimes, rate limits, retention periods, module boundaries, and rollout thresholds in these documents are **proposed K-SSO policy**, not values mandated by a standard. Implement and test them before enabling real users. The [acceptance matrix](10-implementation-and-acceptance.md) is the definition of a releasable authentication service.

## Documentation verification

The original documentation review covered links, fences, JSON examples, tables, identifiers, environment names and secret disclosure. The work ledger records the owner's November 17 startup logs and a separately authorized November 22 database migration. On that date, `db:status` reported all five migration checksums applied and the required catalog ready on `sso`. Application startup, authentication flows and release acceptance for the current revision still require execution evidence. [Backend work ledger](12-backend-implementation-status.md#work-ledger)
