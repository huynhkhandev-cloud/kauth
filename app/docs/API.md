# Browser and API contracts

Use this guide when connecting a screen to K-SSO. The paths below use the browser origin. JSON paths in the tables are relative to `/api/v1` unless the section gives another base. The complete server-side endpoint inventory documents access conditions and effects for each controller. [Backend feature reference](https://github.com/kwork-vn/k-sso-api/blob/develop/docs/features.md) · [Screen guide](README.md)

## Request conventions

- Pass a relative path such as `/me` to `apiRequest`. It applies the public API prefix, uses same-origin credentials and disables caching. Interaction calls set `rawPath: true` to preserve their UID-scoped path. [HTTP client](../src/platform/http/api-client.ts)
- Every mutation sends JSON, including `{}` for empty actions, and an `X-CSRF-Token`. Use the token from the interaction context for that UID. Portal requests use a cached session token or acquire one from `GET /security/csrf`. Mutations that belong to a known signed-in user can also send `X-KSSO-Expected-User`. [CSRF helper](../src/platform/http/csrf.ts)
- A 204 resolves without a body. Cursor pages contain `items` and `nextCursor`. Carry the cursor and the same filters into the next request. Reset pagination when filters change. Display TOTP as six digits and preserve leading zeroes. [Shared HTTP types](../src/platform/http/types.ts)
- Errors include an application code, message and, when available, a request ID. A 401 on a password submission can mean incorrect credentials. A 401 from session lookup means sign-in is needed. For a 403, distinguish denied permission, restricted recovery and a request for fresh authentication. A 409 calls for checking the current account or record version. For an expired action, request a fresh link or interaction. On rate or service errors, surface the retry delay when provided. [Error handling](../src/platform/http/api-error.ts)
- One-time actions such as OTP verification, token consumption and secret rotation run once per submission. If the response is lost, read current state where available before presenting another action. [Submission guard](../src/platform/security/single-flight.ts)

## Public actions and portal session

| Request | Input | Browser result |
| --- | --- | --- |
| `GET /auth/methods` | Current browser | Returns password/Google availability and Google signup policy for the login screen. |
| `POST /invitations/accept` | Token and password | Accept the invitation, then offer sign-in. |
| `POST /password/forgot` | Email | Show the same confirmation for known and unknown addresses. |
| `POST /password/reset` | Token and new password | Consume the link and offer a new sign-in. |
| `POST /email/verify` | Token and purpose (`email_verify` or `email_change`) | Complete the intended email action. |
| `GET /portal/auth/start` | Destination, step-up flag and optional draft or MCP request ID | Navigate the whole browser into OIDC. The helper can also request a fresh login prompt. |
| `GET /portal/auth/callback` | Issuer response | The backend establishes the portal session and redirects to its destination. |
| `GET /auth/google/callback` | Google response | The backend resumes the original sign-in or account-linking flow. |
| `GET /portal/session` | Portal cookie | Returns user, roles, permissions, assurance, session kind, expiry and CSRF. The guard handles `full` and `recovery` separately. |
| `POST /portal/logout` | Scope `portal` or `all` | End the chosen session scope. The default is the current portal. |

Use the registered callback for the browser origin, e.g. `http://localhost:5173/api/v1/auth/google/callback` for the default local setup. The Google sign-in entry belongs to the issuer interaction. Google linking starts from an authenticated account. [Public action client](../src/features/public-actions/api/public-actions.api.ts) · [Session client and destinations](../src/platform/session/session.api.ts)

## Interaction requests

The browser opens the React document at `/interaction/:uid`. The following paths append to that document path and go to the backend. The context supplies the client, stage, scopes, available methods, expiry and CSRF. Validate a returned destination before resuming the browser flow. [Interaction client](../src/features/interactions/api/interactions.api.ts) · [Navigation checks](../src/platform/security/safe-navigation.ts)

| Method and suffix | Input and effect |
| --- | --- |
| `GET /context` | Load the stage (`password`, `mfa`, `enroll` or `consent`) and requesting application. |
| `POST /password` | Submit email and password. Render the next stage or follow the continuation. |
| `POST /google/start` | Request upstream sign-in and navigate to the returned URL. The backend handles `GET /google/complete`. |
| `POST /enterprise/start` | Supply a connection ID or work email and follow the enterprise redirect. The backend handles `GET /enterprise/complete`. |
| `POST /totp/enroll`, `POST /totp/confirm` | Obtain the factor ID, secret and URI, then send the factor ID and a code. Hold newly issued recovery codes on screen until acknowledged. |
| `POST /totp/verify` | Send the code from the enrolled authenticator. |
| `POST /webauthn/options`, `POST /webauthn/verify` | Obtain a challenge, call `navigator.credentials.get` and submit the assertion with its challenge token. |
| `POST /recovery` | Submit a saved code after password verification. Open restricted account recovery. |
| `POST /consent`, `POST /abort` | Submit approval/denial, or cancel. Continue to the provider’s resume URL. |

## Account and device security

| Request | Payload or result |
| --- | --- |
| `GET /me`, `PATCH /me` | Read the current profile or update its display name. |
| `GET /me/applications` | Page through applications the user has authorized. |
| `POST /me/password`, `POST /me/email-change` | Submit current and new password as appropriate, or request confirmation at the new email address. |
| `GET /me/identities` | Return Google linkage and whether a password is available. |
| `POST /me/identities/google`, `DELETE /me/identities/google` | Start the linking redirect or remove the link when another usable login method is available. |
| `GET /me/mfa` | Return TOTP state, security keys and the remaining recovery-code count. |
| `POST /me/mfa/totp/enroll`, `POST /me/mfa/totp/confirm` | Issue setup material, then confirm the factor and show replacement codes. These operations also serve restricted recovery. |
| `DELETE /me/mfa/totp`, `POST /me/recovery-codes` | Remove TOTP or replace the existing recovery-code set when policy permits. |
| `POST /me/mfa/webauthn/options`, `POST /me/mfa/webauthn/confirm` | Register a named security key using `navigator.credentials.create`, the challenge token and the browser response. |
| `DELETE /me/mfa/webauthn/:id` | Remove the selected registered key by its record ID. |
| `GET /me/sessions`, `DELETE /me/sessions/:id`, `DELETE /me/sessions` | Page through sessions, revoke one, or revoke account-wide sessions and grants. |

The server derives the account from the session cookie. Browser-side WebAuthn conversion and local QR generation keep the form aligned with the typed API payload. [Account API](../src/features/account/api/account.api.ts) · [WebAuthn adapter](../src/platform/security/webauthn.ts) · [QR encoder](../src/shared/utils/qr-encoder.ts)

## Registered clients and grants

`GET /me/workspaces` lists personal workspaces. `POST /me/workspaces` creates one from a name. For registrations, choose the base `/me/clients` for owned clients or `/internal/clients` for administration. The methods below append to that base. [Typed client adapter](../src/features/applications/clients.api.ts)

| Request | Input or result |
| --- | --- |
| `GET` base, `GET /:clientId` | List registrations or read the current configuration. Personal lists accept a workspace filter. |
| `GET /:clientId/summary` | Load activity and grant counts for the client detail screen. |
| `POST` base | Submit ID, name, callback and logout URIs, scopes, MFA, consent and token authentication method. Personal creation can include a workspace ID. Returns the registration and a one-time secret. |
| `PUT /:clientId` | Submit edited fields and the version read from the server. Reload on version conflict. |
| `PATCH /:clientId/status`, `POST /:clientId/secret` | Activate/disable or rotate the secret. A user can re-enable an app they disabled. Administrative disablement requires administrative action. |
| `GET /:clientId/users`, `DELETE /:clientId/users/:userId` | List users with grants or revoke the selected person’s grants. |
| `POST /:clientId/revoke-all`, `GET /:clientId/activity` | Revoke all grants for the client or paginate its activity, optionally filtered by outcome. |

Register the exact redirect URIs for the integrating application. Accepted scopes include `openid`, `profile`, `email` and `offline_access`. Offline access requires explicit consent. Supported client authentication choices include `client_secret_basic` and `client_secret_post`. Configuration updates use the version returned for that registration.

For create/edit, `X-KSSO-Expected-User` binds the save to the account that opened the form. If step-up is required, the frontend stores the validated configuration and its version in tab-scoped storage for up to 15 minutes. A matching `#client-save=` completion can claim the draft and submit it once. The server’s one-time secret stays out of that draft. [Draft implementation](../src/features/applications/client-save-draft.ts)

## Staff requests

The internal screen permissions and server checks both matter. For example, a support user with `users:read` can inspect sessions. Revoking a session has a separate permission. Use per-action flags to render the available controls and handle step-up on the actual request. [Admin API adapter](../src/features/admin/api/admin.api.ts) · [Server access reference](https://github.com/kwork-vn/k-sso-api/blob/develop/docs/features.md#administration-and-audit)

| Request | Purpose |
| --- | --- |
| `GET /internal/users`, `GET /internal/users/:id` | Search by email/status, paginate, then open the selected user’s detail. |
| `POST /internal/users/invitations`, `POST /internal/users/:id/email-verification` | Invite a user with roles or send a verification email under `users:invite`. |
| `PATCH /internal/users/:id/status` | Suspend or reactivate with `users:suspend`. |
| `PUT /internal/roles/:userId/:role`, `DELETE /internal/roles/:userId/:role` | Assign or remove the chosen role under `roles:write`. |
| `POST /internal/users/:id/recovery`, `GET /internal/recoveries` | Submit the evidence reference and inspect case status, requester, approvals, hold and expiry. |
| `POST /internal/recoveries/:id/approvals`, `DELETE /internal/recoveries/:id`, `POST /internal/recoveries/:id/complete` | Approve, cancel or complete an eligible case according to permissions and current state. |
| `GET /internal/audit`, `GET /internal/audit/export` | List/export a filtered page. Continue with `nextCursor` for subsequent pages. |
| `GET /internal/health`, `GET /internal/metrics`, `GET /internal/openapi.json` | Authorized readers can inspect diagnostics, Prometheus text and the generated HTTP contract. Public `GET /health/live` and `GET /health/ready` expose basic health. |

## Contracts for the other workspaces

| Feature | Frontend integration |
| --- | --- |
| Organization directory | Organization screens use the selected `/orgs/:orgId` for member, invitation, client, domain, IdP, SCIM and audit operations. The connector URL intended for the external provisioning client is rooted at `/scim/v2/:orgId`. [Organization screens](../src/features/organizations) |
| Commerce | Select a billing account from `/me/billing/accounts` and send quotes/orders to that account. On confirmation, send the quote ID, idempotency key, expected subscription version and accepted policy version. [Checkout](../src/features/billing/Checkout.tsx) |
| Notifications | `/me/notifications` serves the inbox and read state. The hub opens its `/stream` with the last received sequence, handles resync and reloads unread counts on reconnect. [Notification hub](../src/features/notifications/NotificationHub.tsx) |
| MCP | Personal and internal token inventories and playgrounds use `/me/mcp` and `/internal/mcp`. Browser OAuth consent reads `/me/mcp/oauth/requests/:requestId` and posts the decision to `/me/mcp/oauth/decision`. [MCP client](../src/features/admin/api/mcp.api.ts) |
| AI and Telegram | The widget reads `/ai/status` and handles streamed chat. Staff configuration and subject controls belong to the internal AI API. Telegram credentials, delivery checks and webhook rotation belong to its staff API. [AI client](../src/features/ai/ai.api.ts) · [Telegram client](../src/features/admin/api/telegram.api.ts) |
| Public settings and articles | Draft, verify, publish and rollback use `/internal/settings/general` subpaths. Public pages read published data. Articles use `/public/seo/page?path=…`. [Settings editor](../src/features/settings/GeneralSettingsPage.tsx) · [Public article view](../src/features/public-info/PublicArticlePage.tsx) |
