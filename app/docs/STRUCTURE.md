# Frontend developer guide

The portal is a React single-page application served on the same browser origin as the K-SSO API. Vite serves the UI during development and forwards protocol and API requests to Nest. For an authentication change, run both repositories together.

## Start a local workspace

1. Clone the two `develop` branches as siblings named `app/` and `api/`. See the [quickstart](../README.md#developer-quickstart).
2. Use Node.js 24.15+ within 24.x when working with the backend. From `api/`, follow the backend guide to install dependencies, configure a local MongoDB replica set, provision keys, migrate your development database and provision the portal client. Run `npm run start:dev` there. [Backend setup](https://github.com/kwork-vn/k-sso-api/blob/develop/README.md#developer-guide)
3. In a second terminal in `app/`, install the locked dependencies and start Vite.

```sh
npm ci
npm run dev
```

4. Visit `http://localhost:5173/login`. Check `http://localhost:5173/api/v1/health/ready` through Vite and expect `{"status":"ready"}`. Choose **Sign in** to exercise a real portal interaction. A normal personal session can reach `/account`. Organization and staff screens require appropriate membership or permissions.

### Configuration and routing

| Setting or path | Behavior |
| --- | --- |
| `VITE_API_BASE_PATH` | Public same-origin API prefix. Defaults to `/api/v1`. The checkout works without a frontend `.env`. For an override, place the public value in `app/.env` and align the proxy rules. [Example](../.env.example) |
| `KSSO_API_PROXY_TARGET` | Set this on the Vite process to use a different backend. Otherwise Vite reads `HOST` and `PORT` from the sibling API’s `.env` and falls back to `http://127.0.0.1:3000`. |
| Browser origin | Vite uses `localhost:5173` with a strict port. Use this origin consistently for cookies, portal callbacks and provider registration. A change of browser origin also requires matching backend issuer/public-origin settings and callback registrations. |
| SPA documents | Direct visits to `/account/security`, `/orgs/:orgId/apps` or `/interaction/:uid` must serve the frontend entry document. The router selects the screen after startup. |
| Backend traffic | `/api/v1`, `/oidc`, `/mcp`, `/scim`, `/.well-known`, `/sitemap.xml`, `/robots.txt` and the action or context subpaths under `/interaction/:uid/` go to the API. |

For example, from `app/` use `KSSO_API_PROXY_TARGET=http://127.0.0.1:3100 npm run dev` when Nest listens on port 3100. Vite exposes `VITE_*` settings in the browser bundle. Keep client secrets, signing material and provider credentials in the backend. [Vite configuration](../vite.config.ts) · [Public environment parsing](../src/platform/config/env.ts)

## Find the owner of a change

| Concern | First file or directory | Next thing to inspect |
| --- | --- | --- |
| App startup | [main.tsx](../src/main.tsx), [App.tsx](../src/app/App.tsx) | Providers wrap the router and session. The dashboard guard runs before its layout. Standalone interactions and MCP authorization have their own screens. |
| Routes and navigation | [Route definitions](../src/app/routes.ts), [path matchers](../src/platform/router/router-context.ts) | Register the screen in App, connect its sidebar or public link, and review [module preloading](../src/app/route-preload.ts) and [route metadata](../src/platform/seo/RouteSeo.tsx). |
| Access and redirects | [ProtectedRoute](../src/app/guards/ProtectedRoute.tsx), [session provider](../src/platform/session/SessionProvider.tsx) | Check session kind, destination and permission. Inspect the [return-view allowlist](../src/platform/session/return-view.ts) for resumable dashboard links. |
| Public screens and sign-in | [Public actions](../src/features/public-actions), [public articles](../src/features/public-info), [interactions](../src/features/interactions) | Use SPA navigation for UI links. Protocol start, provider and resume links need a full browser navigation. |
| Account and applications | [Account](../src/features/account), [applications](../src/features/applications) | Personal and internal registrations share typed clients. Preserve account binding, one-time secret handling and the client version on edits. |
| Organization and commerce | [Organizations](../src/features/organizations), [billing](../src/features/billing) | Confirm the active organization, billing account and capability before showing a mutation. Inspect the URL state used to restore checkout or the selected record. |
| Operations and integrations | [Staff screens](../src/features/admin/pages), [settings](../src/features/settings), [notifications](../src/features/notifications), [assistant](../src/features/ai) | Action permissions, live streams and versioned drafts each have separate failure states. |
| Forms and presentation | [Shared components](../src/shared/ui), [hooks](../src/shared/hooks), [CSS](../src/shared/styles), [messages](../src/platform/i18n/messages.ts) | Maintain both locales and theme variants. Reuse the OTP, secret-reveal, dialog and recovery-code components for sensitive forms. |

### Change what an inbox filter displays

1. Locate `/account/notifications` in the router, then open the inbox page. Its query is built from scope, organization, category, unread state and a pagination cursor. Changing the filter must reset its page cursor. [Inbox page](../src/features/notifications/InboxPage.tsx)
2. Check query values against the backend contract before changing a label or adding a selectable category. A UI display label can change independently of the serialized value. [Backend notification reference](https://github.com/kwork-vn/k-sso-api/blob/develop/docs/features.md#inbox-unread-state-and-streaming)
3. Check the empty, pending and error states in both languages. Open a notification detail from the bell and return to the list. Mark it read and verify that the shared unread count updates. [Bell popover](../src/features/notifications/NotificationBellPopover.tsx) · [Notification hub](../src/features/notifications/NotificationHub.tsx)

For an interaction change, preserve field IDs, accessible labels and focus handling used by browser tests. The client and server must agree on the current `stage`. Use the interaction’s CSRF token for its mutation. After a network error on a one-time operation, reload readable state before offering another submission. [Browser request conventions](API.md)

## Build and verify

| From | Command | Result |
| --- | --- | --- |
| `app/` | `npm run lint` | Runs Oxlint with the repository rules. |
| `app/` | `npm run build` | Runs the TypeScript project build and emits the production HTML, CSS and chunks into `dist/`. |
| `app/` | `npm run preview` | Serves the built artifact for local inspection. Use the configured API/proxy environment for a full sign-in test. |
| `api/` | `npm run test:browser` | Runs the Vitest/Playwright browser suites against the built sibling frontend. |

The browser suite needs a freshly built `app/dist/`, OpenSSL, IPv4/IPv6 loopback, matching Playwright Chromium/Firefox/WebKit binaries and a dedicated disposable MongoDB replica-set database. In the API test shell set `NODE_ENV=test`, `KSSO_TEST_MONGODB_URI`, `KSSO_TEST_MONGODB_NAME` and `KSSO_TEST_CONFIRM_DATABASE`. The URI’s database path and both names must identify the same eligible `ksso_test_…` database. See the backend fixture guide for provisioning and ownership rules. [Browser fixture guide](https://github.com/kwork-vn/k-sso-api/blob/develop/test/README.md) · [SSO suite](https://github.com/kwork-vn/k-sso-api/blob/develop/test/oidc-sso.browser-spec.ts) · [Google suite](https://github.com/kwork-vn/k-sso-api/blob/develop/test/google-signup.browser-spec.ts)

### Diagnose local behavior

| Symptom | What to check |
| --- | --- |
| Vite starts but sign-in or pricing fails | Request the readiness endpoint through port 5173, then check the Nest process, target port, migrations and portal registration. A rendered landing page alone only proves that Vite served the UI. |
| Interaction context returns HTML | Inspect routing for `/interaction/:uid/context`. The bare interaction path is a React document. Its context and action subpaths are backend requests. |
| A sensitive action requests authentication again | Follow the step-up action in the same browser tab and account. For a client save, verify the draft is still current. For a version conflict, reload the resource before reviewing the edit. |
| An emailed action stops working after refresh | Reopen the original email link. The first visit removes the token from the address bar and keeps it in memory. |
| Browser tests cannot find the frontend | Build this checkout and confirm its path is `../app/dist/index.html` relative to the API repository running the suite. |
