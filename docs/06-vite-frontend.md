# Vite and React frontend

## Frontend responsibilities

Build the authentication UI in the existing `app/` Vite/React/TypeScript project. It serves three related experiences: provider interactions, the user's account portal, and administrative screens. The UI owns rendering and navigation; Nest owns identity, policy, session validity, and every security decision.

Use one origin in both development and production. Proxy provider, interaction API, and application API traffic to Nest. Keep the base interaction document at `/interaction/:uid`, with its backend requests under the same path. The exact routing table is in [07](07-configuration-and-local-development.md).

The provider interaction UI is not a standalone OAuth public client. It collects authentication factors for the provider through protected same-origin routes. The account/admin portal uses the separate confidential `k-sso-portal` BFF client described in [05](05-nestjs-backend.md).

## Routes and screens

| Browser route | Screen and required states |
| --- | --- |
| `/` | Session-aware entry: account view or sign-in action |
| `/interaction/:uid` | Password, required enrollment, TOTP, consent, denied, expired, and retry states driven by server context |
| `/invite` | Invitation validation, password setup, policy-required factor enrollment, completion |
| `/forgot-password` | Email entry and uniform confirmation regardless of account existence |
| `/reset-password` | Explicit password form, expired/consumed link, success without automatic sign-in |
| `/verify-email` | Explicit confirmation and expired/used link handling |
| `/account` | Profile, verified email status, and linked application display |
| `/account/security` | Password change, factors, recovery codes, fresh-auth prompts |
| `/account/sessions` | Device/session list, revoke one/all, effect explanation |
| `/account/recovery` | Restricted recovery UI; only server-authorized recovery operations |
| `/account/orgs`, `/account/orgs/:orgId` | Organizations, members, invitations, organization applications and identity integrations |
| `/account/billing` | Quota usage, add-ons, plan changes, checkout and order receipts for the selected billing account |
| `/account/wallet` | Wallet balances, holds, ledger entries, bank beneficiaries, withdrawals and refunds |
| `/account/notifications` | Realtime inbox, read status, filters by category or organization, links to the affected billing account |
| `/internal/billing` | Finance queues, withdrawal and refund decisions, reconciliation, SePay redelivery evidence and promotions |
| `/internal/settings/general` | Edit contact information, verify contact details and publish the approved version |
| `/internal/users` | Search, invitations, suspension, and controlled recovery workflow |
| `/internal/clients` | Registered applications, exact redirects, MFA policy, one-time secret display |
| `/internal/audit` | Filtered sanitized event history |
| `/error` | Safe error and request ID; no raw provider error objects |

Protected routes first load `/api/v1/portal/session`. A 401 offers login; a 403 explains insufficient permission or required step-up. Hiding a menu is not access control. Deep links must work after reloading the browser.

The pricing page carries the selected plan, billing cycle or add-on into checkout. The customer selects their personal or organization billing account before requesting a quote. The confirmation shows the purchase, wallet balance, wallet contribution, remaining transfer amount, policy version and expiry. A prepaid renewal links to its receipt. The order page offers bank details and a same-origin VietQR image while the transfer is pending. A quota offer opens checkout for the account whose quota was reached.

If saving an organization OIDC application needs a new sign-in, the editor keeps its non-secret draft in the current tab for up to 15 minutes. On return, it checks the signed-in user, organization, client and version before allowing the user to submit. Client secrets appear only in the page that issued them.

## Interaction flow

1. Read UID from the route and fetch `/interaction/:uid/context` with same-origin credentials and no cache.
2. Render only server-declared next steps and server-approved client display data. Never render client-provided HTML, arbitrary logos, or untrusted links.
3. Submit the current action with the bound CSRF token. Do not send claimed assurance, account IDs, or final callback URLs.
4. Follow a returned next-step state, or use `window.location.assign` for the server-generated provider resume URL. Verify its expected same-origin provider path before navigating; do not treat arbitrary URLs from errors as navigation targets.
5. For expiration, display “Start sign-in again” and use a safe initiation route. Do not reconstruct an authorization request from untrusted query parameters.

Disable duplicate submission while a request is pending, but server idempotency and atomic consumption remain mandatory. A cancelled request may already have completed server-side; refresh context instead of assuming a mutation did not happen. Never automatically repeat a token/reset/OTP consumption request without interpreting the result.

When a user declines Google authorization, the backend returns the browser to the original interaction for another login method or to `/account/security` for a linking request. When the user cancels the portal's own OIDC interaction, an initial sign-in returns to `/login` and a step-up returns to its original local destination. A later attempt starts with fresh OAuth state.

## Suggested module boundaries

```text
app/src/
  main.tsx
  App.tsx
  routes/                 routing and protected-route loaders
  api/                    typed fetch, error mapping, CSRF handling
  features/interactions/  login, MFA, enrollment, consent state rendering
  features/account/       profile, sessions, credentials, recovery
  features/admin/         clients, users, audit
  components/             fields, notices, dialogs, buttons, loading states
  styles/                 tokens, layout, accessibility, responsive rules
```

Use one small typed request layer. Keep credential fields in component memory only and clear them after completion/unmount. Do not persist passwords or factor values in a global store, query cache, telemetry, devtools snapshots, or URL.

## Browser security contract

The browser stores no ID/access/refresh token or client secret in localStorage, sessionStorage, IndexedDB, or persisted application state. The portal cookie is HttpOnly; JavaScript receives a minimal session description and CSRF token. Only public configuration such as `VITE_API_BASE_PATH=/api/v1` can be exposed. Vite bundles `VITE_*` values into client code. [Vite environment documentation](https://vite.dev/guide/env-and-mode)

Do not register a service worker that caches authentication responses. Provider, interaction, portal-session, reset, recovery, and secret-display responses use `no-store`. Avoid third-party analytics, external fonts, error-reporting body capture, and script widgets on the login origin.

Invitation/reset/verification links may carry short-lived action tokens. On page load, move the token into component memory and remove it from the visible URL with `history.replaceState`; exclude it from browser analytics, Referer, proxy logs, and error reports. Do not consume on GET. Reloading after removal requires reopening the email link, an acceptable tradeoff for minimizing leakage.

## Usability and accessibility

Use clear field labels, keyboard operation, visible focus, error announcements, appropriate autocomplete (`username`, `current-password`, `new-password`, `one-time-code`), and a single paste-friendly OTP field. Do not prevent password-manager use. Show the application requesting sign-in, and explain why an extra factor is needed.

Display recovery codes once with an explicit acknowledgement that the user saved them. Do not transmit them to a third-party PDF/download service. Mask secrets by default, permit copy after a deliberate action, and clear them on navigation. Admin secret rotation must show the affected application and explain the cutover requirement before submission.

Support mobile widths, zoom, long emails, slow connections, expired interactions, suspended accounts, unavailable mail delivery, and multiple browser tabs. Use concise layouts focused on authentication; visual effects must not obscure form states or delay interaction.

## Browser acceptance

Use Playwright or an equivalent real browser runner during implementation. Cover full code flow through a test RP, cross-application SSO, password/TOTP failures, recovery restrictions, logout, refresh, deep links, CSRF rejection, and hostile return URLs. Check actual browser cookies, navigation, and network responses; mocked component tests do not prove OIDC integration. Include Chromium, Firefox, and WebKit checks for cookie behavior before production.
