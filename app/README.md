# K-SSO Portal

K-SSO is KWork’s single sign-on portal. This React application is where a person signs in to a connected application, reviews the permissions it requests and manages their account afterward. Organization owners use the same portal to provision members and connect an identity provider. Support and finance staff have a separate internal console.

![Map of the personal, organization and internal workspaces available from a full portal session](docs/assets/flows/portal-map.svg)

[Explore the screens](docs/README.md) · [Set up a development environment](docs/STRUCTURE.md) · [Understand browser requests](docs/API.md) · [Backend repository](https://github.com/kwork-vn/k-sso-api/tree/develop)

## Follow a workflow

| If you want to… | Start here | Illustrated guide |
| --- | --- | --- |
| Sign in to an application | Open the application or visit `/login`. K-SSO shows the steps its issuer requests. | [Sign-in, MFA and consent](docs/README.md#sign-in-and-consent) |
| Recover access | Use the email reset link for a lost password or a saved recovery code for a lost second factor. | [Password and factor recovery](docs/README.md#recovering-access) |
| Add SSO to your project | Open **My Applications**, register the callback and copy the one-time secret to the project’s server. | [OIDC client registration](docs/README.md#registering-an-oidc-application) |
| Connect a company directory | Choose the organization. Configure SSO for authentication and a SCIM connector for provisioning. | [Enterprise identity](docs/README.md#enterprise-sign-in-and-provisioning) |
| Buy a plan or add capacity | Pick the billing account, request a quote and follow the order status. | [Checkout, wallet and payouts](docs/README.md#checkout-wallet-and-payouts) |
| Connect an AI client | Start the connection in the client, then review its requested MCP scopes in the browser. | [MCP authorization](docs/README.md#mcp-and-the-assistant) |
| Update public contact details | Save a versioned draft, verify its contact channels and confirm publication. | [Publishing support details](docs/README.md#publishing-support-details) |

## What each workspace contains

| Workspace | Screens and actions |
| --- | --- |
| Public | Landing page, feature and pricing pages, integration guides, purchase policies, contact information, sign-in, invitations, email verification and password reset. |
| Personal | Profile, connected applications, passwords and MFA, devices and sessions, app registrations and workspaces, billing and wallet, notification inbox and personal MCP access. |
| Organization | Organization directory and invitations, member roles and app assignments, client registrations, domain verification, enterprise SSO, SCIM, audit, billing, wallet and settings. |
| Internal | Operations overview, user directory, invitations, global sessions, recovery reviews, client management, access policies, audit export, finance, promotions, Telegram, AI, MCP and publication of business details. |

## Technology

| Part | Implementation |
| --- | --- |
| UI and delivery | React 19 and React DOM, TypeScript 7, Vite 8, lazy route modules and Oxlint. React and React DOM are the only direct production dependencies. [Package manifest](package.json) |
| Navigation and access | History API router, route guards and a cookie-backed portal session. The API owns OIDC redirects, token exchange and authorization. [Route composition](src/app/App.tsx) · [Session client](src/platform/session/session.api.ts) |
| Browser integrations | Fetch with CSRF, WebAuthn through the browser Credentials API, locally generated TOTP QR codes, EventSource for notifications and streamed assistant replies. [HTTP client](src/platform/http/api-client.ts) · [WebAuthn adapter](src/platform/security/webauthn.ts) |
| Presentation | Local CSS tokens, light and dark themes, Vietnamese and English UI copy, shared forms, dialogs and keyboard navigation. [Shared UI](src/shared/ui) · [Locale provider](src/platform/i18n) |

## Developer quickstart

For full-stack development, use Node.js 24.15+ within 24.x and clone the frontend and backend into sibling directories named `app` and `api`. The backend guide covers MongoDB replica-set setup requirements, local keys, migrations and registration of the portal client. [Backend development guide](https://github.com/kwork-vn/k-sso-api/blob/develop/README.md#developer-guide)

```sh
git clone --branch develop https://github.com/kwork-vn/k-sso-app.git app
git clone --branch develop https://github.com/kwork-vn/k-sso-api.git api
cd app
npm ci
npm run dev
```

Open `http://localhost:5173`. With the API running, `curl -fsS http://localhost:5173/api/v1/health/ready` should return `{"status":"ready"}` through Vite. Sign-in, pricing and protected screens use the backend. Run `npm run lint` and `npm run build` from `app/` before submitting a change.

The [developer guide](docs/STRUCTURE.md) explains proxy configuration, routing, how to change a feature and where the cross-browser acceptance suites run. The [screen guide](docs/README.md) maps individual URLs, actions and outcomes to their implementations.
