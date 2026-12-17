# NestJS backend implementation

## Preserve the current project conventions

The project is NestJS 12 with Express, ESM, `.js` relative imports, Vitest, and Oxlint. Follow `api/AGENTS.md`. Check package compatibility against the existing lockfile before installing anything. Do not copy an old Nest wildcard controller example or assume a newer documentation feature exists in installed Nest 12.0.x.

First-party packages to evaluate are `@nestjs/config`, `@nestjs/mongoose`, `@nestjs/throttler`, `@nestjs/terminus`, `@nestjs/swagger`, `@nestjs/authentication`, `@nestjs/authorization`, and `@nestjs/mail`. Record exact versions in the implementation decision log. Do not add a second session framework merely because an example uses one.

The current authentication documentation covers sessions, password hashing, TOTP, and OIDC **client** login. Its built-in password hasher uses scrypt. These are useful building blocks, but the documented OIDC client integration does not establish an OIDC issuer implementation. Use the selected provider for issuer duties and decide explicitly which first-party primitives fit K-SSO. Argon2id is this design's deliberate password-storage choice. [Nest authentication](https://docs.nestjs.com/security/authentication.md)

## Module structure

```text
api/src/
  main.ts
  app.module.ts
  config/             environment parsing, validation, public origin
  database/           shared connection, migrations, transaction helper
  oidc/               provider factory, adapter, policy, accounts, event bridge
  interactions/       pre-authentication state machine and route handlers
  users/              identity/profile/status service and repository
  credentials/        password verification, enrollment, reset
  mfa/                TOTP, recovery codes, later WebAuthn
  portal/             internal OIDC client, callbacks, portal session
  clients/            client metadata, secrets, policy and invalidation
  authorization/      permission guards, fresh-auth requirements
  audit/              durable sanitized security events
  mail/               templates, outbox, worker transport
  security/           CSRF, browser binding, headers, shared rate limits
  health/             liveness and readiness
```

Controllers parse/validate input and call services. Repositories own database operations. Only OIDC services know provider model APIs. The credential service returns verified identity evidence, not protocol tokens. Business rules must be testable without an HTTP server.

## Provider integration sequence

1. Validate configuration and initialize MongoDB, key storage, and migrations readiness before accepting traffic.
2. Construct one provider instance through Nest dependency injection. Configure issuer, paths, adapter, public claims, persistent signing keys, scopes, client policy, MFA interaction rules, and features explicitly.
3. Keep raw request streams available for `/oidc/*`. Disable Nest's global body parsing if necessary and mount JSON/form parsers only on application and interaction routes. Verify both form-encoded token requests and provider logout forms.
4. Mount the provider callback through the underlying Express application at `/oidc`, before SPA fallback. Explicitly route the OAuth metadata alias if enabled. Apply protocol-specific limits, headers, and redacted logging there; Nest controller guards do not cover this middleware automatically.
5. Mount interaction subroutes and `/api/v1/*`, each with their appropriate validation and security guards. Serve the Vite document only at actual UI routes.
6. Configure trusted proxy addresses/hops and external origin; never enable unconditional trust in arbitrary forwarded headers. Gracefully stop accepting requests before closing shared database connections.

The upstream supports Express mounting, but the exact configuration and middleware lifecycle must be proven against the installed versions. Keep a recorded compatibility test rather than copying a framework sample verbatim. [Provider integration documentation](https://raw.githubusercontent.com/panva/node-oidc-provider/main/docs/README.md#mounting-oidc-provider)

`oidc/protocol-http.ts` now owns protocol limits, response headers, bounded fallback errors, and awaited failure audit. Authorization validation uses the provider's `extraParams` validator on the existing `nonce` parameter; it runs even when nonce is absent and stays inside the provider's error/redirect boundary. Token checks use the provider-parsed body without an upstream body parser. Limits cover authorization/resume and a shared budget for token, revocation, and introspection requests.

Provider error event handlers collect event names synchronously. The enclosing middleware persists those events before releasing the response, rather than discarding rejected asynchronous listeners. An audit write failure replaces the response with a bounded 503, removes redirect headers, and logs only a fixed operational message. Unexpected middleware errors receive bounded HTML for authorization or OAuth-shaped JSON for protocol APIs. Error responses are not publicly cached. The runtime maintenance gate and protocol limit selection match ASCII case variants accepted by Express/the provider, without rewriting interaction IDs or query values. Runtime verification remains outstanding.

## Application API conventions

Prefix application APIs with `/api/v1`. Provider endpoints retain the paths in [02](02-oidc-and-client-integration.md). Interaction subroutes intentionally live under `/interaction/:uid/` to match the cookie path.

Accept JSON on application/interaction mutations, reject unknown fields, and cap bodies at 16 KiB except separately justified endpoints. Validation should use APIs supported by the installed Nest minor version. Errors use `{ "error": { "code": "...", "message": "...", "requestId": "..." } }`, with no stack traces. OAuth errors retain the provider's standard response shape and must not be wrapped by this envelope.

Status conventions: 400 invalid input, 401 missing/expired authentication, 403 insufficient permission/assurance/CSRF, 404 inaccessible resource, 409 state conflict, 410 expired action/interaction, 429 throttled, 503 required dependency unavailable. Avoid revealing account existence through status differences on public credential/recovery routes.

The portal callback returns HTTP 503 with `Retry-After: 5` if the code exchange, signing-key fetch or UserInfo request encounters a temporary outage. The callback has already consumed the login state. After the delay, the browser must start a new sign-in.

If the token endpoint rejects the portal's client credentials, the browser also receives HTTP 503. The `portal.callback_failed` audit event records `portal_client_authentication`. After a secret rotation, use `portal:status` to check the configured secret on the affected replica. Once the replica loads the matching secret, the user can start a fresh sign-in.

During restore maintenance, token, revocation, introspection, discovery and JWKS requests receive HTTP 503 with the OAuth error `temporarily_unavailable` and `Retry-After: 5`. Authorization and resume requests receive a local HTML error page. The same response formats apply if the provider has yet to initialize. A rejected host or scheme yields HTTP 400 with `invalid_request` on protocol routes. Each response includes the request ID in its header.

MongoDB primary step-down, topology and pool closures, and recognized operation or write acknowledgement timeouts can surface as HTTP 503 on application and protocol routes. The HTTP layer classifies the driver error after any eligible driver retries. It also recognizes the driver's `UnknownTransactionCommitResult` and `TransientTransactionError` labels. After losing a write acknowledgement, check the outcome of the original mutation. For example, a password reset can already have committed the new password, consumed the link and revoked the old sessions when the caller receives 503.

## Interaction endpoints

| Method and route | Input/result | Security |
| --- | --- | --- |
| GET `/interaction/:uid/context` | Sanitized client name, prompt, requested scopes, CSRF token, allowed next step | Provider interaction cookie and UID binding; no arbitrary UID lookup |
| POST `/interaction/:uid/password` | Email/password; next step or provider resume URL | CSRF, shared limits, dummy hash, transaction state |
| POST `/interaction/:uid/totp/enroll` | Pending factor provisioning data | Enrollment stage after password or Google sign-in. Reviewed recovery requires the reset password. |
| POST `/interaction/:uid/totp/confirm` | First code; activated factor and next step | Pending factor binding; atomic acceptance |
| POST `/interaction/:uid/totp/verify` | Code and next step | MFA stage after password or Google sign-in, with replay protection |
| POST `/interaction/:uid/webauthn/options` | Challenge and allowed credentials | MFA stage, enabled WebAuthn verifier and a registered credential for the account |
| POST `/interaction/:uid/webauthn/verify` | Signed assertion and next step | Verifies the account's credential and the single-use challenge bound to this interaction |
| POST `/interaction/:uid/recovery` | Recovery code; restricted recovery path | Password-complete stage; never return a normal MFA login result |
| POST `/interaction/:uid/consent` | Approval/denial for displayed request | Exact pending grant/scopes; CSRF; server consent policy |
| POST `/interaction/:uid/abort` | Provider-controlled access-denied result | Browser binding and CSRF |

The provider interaction records its client's policy version when authorization starts. A policy change or secret rotation requires a fresh authorization. Older pending interactions can continue if their recorded grant version or live K-SSO transaction establishes the matching client version. An older interaction without that evidence requires a new request.

Before accepting a decision, K-SSO checks the stored resume URL against the configured issuer and the provider route for that interaction ID. Approval, denial and cancellation all check the URL returned after the provider saves the decision. A mismatch returns HTTP 410 without a navigation destination. If the decision already committed, the user starts a fresh sign-in.

Use `provider.interactionDetails(req, res)` to resolve context and `interactionResult` or `interactionFinished` to complete it. Choose one response pattern consistently. For the JSON UI, return the provider-generated resume URL and perform a top-level browser navigation; do not follow it as an AJAX request into a relying-party callback. Never accept a final redirect supplied by the browser. The provider is still responsible for generating the code and final callback. [Interaction APIs](https://raw.githubusercontent.com/panva/node-oidc-provider/main/docs/README.md#user-flows)

The current completion handler binds `Grant.find/save` to the application's MongoDB transaction through `MongoAdapterService.withGrantTransaction`. Grant scope/claim changes, completion audit and the interaction transition commit together; account and client-policy guards are part of the same transaction. Cancellation/denial also records its audit atomically with its transition. `interactionResult` is called only after commit and outside the scoped adapter transaction, so provider resume and cookie side effects are not repeated by MongoDB retries. A failure after commit requires a new sign-in. This is not a transaction around the complete OAuth flow or a runtime validation result.

## Public account actions and portal BFF

The protected OpenAPI document describes browser redirects as HTTP 303 with a `Location` header. The portal start and callback endpoints, Google callback and interaction completion use this response. Starting Google sign-in or linking from a JSON mutation returns HTTP 200 with a `redirectTo` URL. Navigate the same browser to that URL.

Portal-authenticated endpoints require both the portal cookie and its matching browser cookie. The first interaction context request can establish a browser binding using the provider's signed interaction cookie. Later requests need the matching binding. The interaction cookie and its signature are scoped to the interaction path. Public credential mutations also require the browser binding and its CSRF token.

Account and administrative mutations lock the browser binding when they recheck the portal session inside the database transaction. If the binding disappears or its observed deadline passes before the final database time check, the API returns HTTP 401. The transaction rolls back the mutation and its success audit. A later renewal in another tab applies to subsequent requests.

A visit to `GET /api/v1/security/csrf` renews a live binding for 24 hours using MongoDB time. It reissues the same cookie and returns the same CSRF token, so a form opened in another tab remains usable. An expired binding gets a fresh cookie and token. Each new portal login and provider interaction keeps the browser deadline observed at its start, even if another tab later renews the cookie. The portal and Google callbacks recheck the binding in the transaction that creates the portal session, registers the account or links the Google identity.

| Route | Behavior |
| --- | --- |
| GET `/api/v1/security/csrf` | Create/refresh anonymous browser binding and return CSRF token |
| GET `/api/v1/auth/methods` | Return the booleans `password`, `google` and `googleSignupAllowed` |
| POST `/api/v1/invitations/accept` | Consume invitation, create password, require factor enrollment as policy dictates |
| POST `/api/v1/password/forgot` | Generic 202; durable throttled reset delivery when applicable |
| POST `/api/v1/password/reset` | Consume reset token and invalidate old authentication state |
| POST `/api/v1/email/verify` | Submit the `token` and `purpose` from the emailed `/verify-email` link. The server checks the stored purpose before confirming the current address (`email_verify`) or a pending address change (`email_change`). |
| GET `/api/v1/portal/auth/start` | Create state/nonce/PKCE transaction, redirect to K-SSO provider |
| GET `/api/v1/portal/auth/callback` | Verify transaction and ID Token; create opaque portal session |
| GET `/api/v1/portal/session` | Sanitized user, permissions, assurance, CSRF, expiry; no tokens |
| POST `/api/v1/portal/logout` | Accept `{}` or a JSON `scope` of `portal` or `all`. Clear the portal cookie and return HTTP 204 after the revocation and audit commit. |

Anonymous POST routes still require browser binding, CSRF, and limits. Login-start only initiates OIDC; a callback is authorized by the bound state/nonce/verifier transaction, not by a static CSRF field. Whitelist return paths by server-side route keys such as `account` and `internal`; never forward an arbitrary absolute `returnTo`.

The callback checks its stored return path before exchanging the code. An in-flight login that recorded `/admin` before the route rename finishes at `/internal`. An unrecognized stored path requires a new login.

Each API process reuses one portal OIDC client configuration. The pinned verifier caches issuer public keys for up to five minutes and can refresh them on a key miss once the cache is at least one minute old. A new process starts with an empty cache. Each callback still exchanges its own code, verifies the ID Token signature and nonce, and checks the UserInfo subject. A failed JWKS fetch prevents session creation and the next login can retry.

Portal logout requires the session cookie, same origin and CSRF token. The default scope is `portal`. It revokes the current portal session and its grant, including sessions sharing that grant. A full session may request `all` to revoke K-SSO sessions and authorizations for that account across devices. A restricted recovery session can sign out of its own portal session. The caller chooses its local completion screen after a successful response.

For portal step-up, start a bound OIDC transaction with fresh-auth requirements. The callback requires the portal session cookie used to start the transaction. If the cookie is missing or belongs to another session, the callback consumes the state and returns HTTP 410 before exchanging the code. The portal rechecks the session and authentication strength before replacing the cookie. The internal client secret and token set stay in Nest and encrypted persistence.

The portal callback claims state before exchanging the code. It creates the session and records the success audit in one transaction. For step-up, the transaction verifies the predecessor's browser binding, account versions and grant. When retiring the predecessor, it captures the last activity time from that same write. The callback marks the login complete while the login transaction, browser binding and signed ID Token are still valid. Before commit, it rechecks those deadlines against the MongoDB primary's clock. Step-up also requires a fresh MFA proof and a predecessor within its idle, absolute and grant deadlines. Reaching the predecessor's idle deadline returns HTTP 410 with `invalid_action`. Expiry of the MFA proof alone returns HTTP 403 with `step_up_required`. A failed check rolls back the new session, success audit and predecessor revocation together. The initial claim stays consumed, so another attempt starts a new login. The portal issues its cookie after commit. Runtime and browser verification remain pending.

## Authenticated account and admin endpoints

Profile updates, invitations, client registrations and security-key registrations accept Unicode display names. The API trims surrounding whitespace and rejects an unpaired UTF-16 surrogate with HTTP 400 before saving the name. Accented letters and emoji survive a profile update and subsequent readback.

MongoDB supplies the issuance and activity timestamps for portal sessions. Authenticated requests, transactional permission checks and step-up replacement enforce the stored expiry, the current role's absolute lifetime from creation and the idle interval since the last activity. Recovery sessions use ten minutes for both limits. New full sessions cap their stored expiry and browser cookie lifetime at the earlier of the grant deadline and the session's absolute limit.

For an existing full session, the API checks the grant deadline again when updating activity. The portal session endpoint reports the earliest of the effective session deadline, the grant deadline and the observed browser binding expiry. Transactions that create a session or authorize a mutation compare the observed absolute session and grant deadlines with primary time after their writes. Expiry at that point rolls back the transaction, including its success audit.

The device list checks the stored session expiry, current role deadlines, account versions and the matching browser binding before pagination. Each entry's expiry is capped by its browser binding. Renewing the binding can extend that displayed deadline within the session's stored lifetime. Reading the list records activity only for the requesting session.

A user can send `DELETE /api/v1/me/sessions/:id` to revoke a listed portal session and its associated grants. The response is 204 on success and 404 for an unknown, previously revoked or other user's session. Sending `DELETE /api/v1/me/sessions` revokes all sessions and OIDC authorizations for the signed-in account, including offline access. Both endpoints accept an empty JSON object and require the portal CSRF token. Account-wide revocation preserves the original revocation time on previously retired sessions and provider objects.

The `account.sessions_revoked` audit event identifies the affected account in `target`. When a status change, role change or reviewed recovery triggers revocation, `actor` identifies the administrator who performed that operation. When a user revokes their own sessions, both fields identify that user.

Account status and role endpoints return 204 when an authorized administrator submits the state already in effect. The transaction checks permission, freshness and the remaining security administrator on each request. A committed change advances the account session version, revokes its sessions, records the change and queues one notification. Repeating the request preserves sessions created after the change.

| Route group | Operations | Required control |
| --- | --- | --- |
| `/api/v1/me` | Read/update safe profile fields | Active portal session; allowlisted fields |
| GET `/api/v1/me/applications` | List linked applications for the account page | Full portal session, account from the session |
| `/api/v1/me/password` | Change password | Fresh password and required MFA; revoke other sessions |
| `/api/v1/me/email-change` | Request/confirm new email | Fresh MFA when enrolled; dual notification |
| `/api/v1/me/mfa/totp` | Enroll, confirm, replace, revoke | Recent authentication; old factor or restricted recovery |
| `/api/v1/me/recovery-codes` | Generate replacement set | Fresh MFA; show once |
| `/api/v1/me/sessions` | List, revoke one, revoke all | Owner check; CSRF on mutations |
| `/api/v1/internal/users` | Invite, list, suspend, recover | Explicit permission; fresh MFA on mutations |
| POST `/api/v1/internal/users/:id/email-verification` | Queue a verification link for the account's current mailbox | `users:invite`, fresh administrator password and MFA, browser CSRF |
| `/api/v1/internal/clients` | Create, update metadata, disable, rotate secret | Client-admin permission; fresh MFA; audit |
| `/api/v1/internal/roles` | Assign/revoke approved roles | Security-admin permission; last-admin protection |
| GET `/api/v1/internal/audit` | Read a page of sanitized events | Portal session with MFA and `audit:read` |
| GET `/api/v1/internal/audit/export` | Download one page as `ksso-audit.json` | Same filters, field projection, retention and access checks as the history |
| `/api/v1/health/live`, `/api/v1/health/ready` | Liveness/readiness | Minimal public result; detailed dependencies internal only |

To request email verification, send an empty JSON object to the user's `email-verification` endpoint. HTTP 202 acknowledges the queued message. Use this operation for an existing active account whose current address still needs verification. The API returns 404 for an unknown account and 409 for an ineligible account or inconsistent mailbox. A repeat request replaces the previous link. Invitation acceptance already verifies the invited mailbox.

Both audit routes return `{ items, nextCursor }`. Exact actor and action filters can be combined with inclusive `from` and `to` UTC timestamps. Audit events have millisecond precision. A window from `10:32:00.0005Z` to `10:32:00.0015Z` on the same date includes only events at `10:32:00.001Z`. A window between two consecutive milliseconds can return an empty page. The API rejects reversed bounds at the precision supplied by the caller.

The default page size is 25 and the maximum is 100. The database cursor has a five-second execution budget. New pages sort by event time and then record ID, newest first. Pass the returned cursor with the same filters. A bare UUID cursor from an older client continues in the original ascending ID order. Each page reads majority-committed records within their retention deadline. A new traversal picks up events published since an earlier page was read.

The account application list returns one `{ clientId, name }` entry per external client with a live OIDC grant for the signed-in user. It checks grant expiry, revocation and the current account and client versions. Items are ordered by ascending client ID. Pass `nextCursor` as `cursor` to read the next page. The default `limit` is 25 and the maximum is 100.

Use explicit HTTP methods per operation when generating OpenAPI; avoid a generic “action” endpoint with unconstrained commands. Lists use bounded cursor pagination, safe sort keys, and field projection. Never expose credential hashes, encrypted factor secrets, or raw provider payloads through admin APIs.

The user, client and recovery directories return `{ items, nextCursor }`. The default page contains up to 25 items and the maximum is 100. Pass `nextCursor` as `cursor` with the same filters to continue. A null cursor marks the final page. Users and recoveries sort by record ID, and clients sort by their registered `clientId`, all in ascending order. The user directory accepts exact normalized email and account status filters. Each user page reads the profiles and their global roles from one MongoDB snapshot. An account with no global assignments has an empty roles array. The protected OpenAPI document lists these query parameters.

The recovery directory exposes the request and account IDs, requester, reviewers, case reference, status and dates. Older records can also include `approvedBy`. The client directory and detail endpoint expose the registered application settings, including exact callback URIs, grants, scopes and token authentication method. The API selects the supported public fields from the decrypted registration before serializing it.

`AccessGuard` attaches server-owned operation metadata to protected requests through `AccessAuditService`. `ApiExceptionFilter` persists allowlisted `authorization.rejected` events after rejected service transactions unwind, before writing the error response. This includes the last-admin and stale-recovery guards. It identifies the actor only after portal validation and never records raw request content. Failure to persist the event yields the usual sanitized 503 envelope with `Retry-After: 5`; the filter catches that failure itself because Nest does not route a rejected asynchronous filter through another filter. Public controllers and provider middleware have separate audit boundaries.

## Client changes and operational details

The client status endpoint advances the policy version and records its audit event only when the status changes. Repeating the active status preserves outstanding authorizations for that policy version. An unknown client returns 404.

Client metadata in the provider store and `client_policies` form one versioned change. Commit together, then invalidate client caches on every instance using the pinned provider's supported mechanism. Do not assume a MongoDB update refreshes an in-memory provider client object. Disabled clients must fail new authorization, exchange, and refresh promptly; test this across replicas.

A provider-triggered revocation commits the denial and one pending `oidc.grant_revoked` event together. The API then publishes the event. A publication failure can return HTTP 503 after revocation has already committed. The audit event retains its original request ID, event time, reason, and internal grant record ID when available. A portal-initiated revocation writes its audit in the same transaction as the user action. Historical denial markers without an event ID remain effective.

Audit credential/factor changes, sign-in failures, MFA success/failure, client secret changes, consent, grant revocation, admin changes, and recovery. Keep protocol values out of logs. Readiness checks database access, required key availability, migrations, and initialized provider; it must not issue a real user token or send mail.

Use Swagger for application APIs, with secret examples redacted. Do not generate replacement OIDC routes through Swagger controllers. Any sample requests in the implementation must use test-only users and clients, never values copied from the existing environment.
