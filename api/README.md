# ![K-SSO API · KWork](docs/assets/identity-api.svg)

K-SSO is KWork’s single sign-on service. A web application redirects its users to K-SSO to sign in. K-SSO can reuse an existing session, request a second factor when the application requires one, and return an authorization code to the registered callback.

This repository contains the OpenID Connect issuer, account and organization APIs, billing services, mail worker and operator tools. The login screens, consent forms and administration dashboards live in the [portal frontend](https://github.com/kwork-vn/k-sso-app/tree/develop).

[Sign-in flow](#sign-in-flow) · [Features](#features) · [Technology](#technology) · [Developer guide](#developer-guide) · [Testing](#testing) · [Operations](docs/operations.md)

<a name="sign-in-flow"></a>
## How sign-in works

In the authorization code flow, the browser carries the code back to the application. The application’s backend exchanges it for tokens using the PKCE verifier. K-SSO signs ID tokens with RS256 and publishes verification keys through its JWKS endpoint. The KWork portal is itself a confidential OIDC client, registered as `k-sso-portal`. [Provider configuration](src/oidc/provider.service.ts) · [Portal service](src/portal/portal.service.ts)

```mermaid
sequenceDiagram
    participant B as Browser
    participant A as Web application
    participant K as K-SSO
    B->>A: Sign in
    A-->>B: Redirect with S256 code challenge
    B->>K: Request authorization
    opt Sign-in, MFA or consent required
        K-->>B: Show the next step
        B->>K: Complete the interaction
    end
    K-->>B: Redirect to callback with code
    B->>A: Open the registered callback
    A->>K: Exchange code and verifier
    K-->>A: ID token and access token
```

<a name="features"></a>
## Features

| Area | What you can do |
| --- | --- |
| Identity and access | Sign in with a password, Google or enterprise OIDC. Enroll a second factor, recover access, review sessions and manage consent. [Identity and accounts](docs/features.md#identity-and-accounts) |
| Applications and organizations | Register clients, rotate secrets, manage workspaces and memberships, verify organization domains and provision users and groups through SCIM. [Applications and directories](docs/features.md#applications-and-directories) |
| Administration | Invite or suspend users, assign roles, revoke sessions and grants, review account recovery and export audit records. [Administration and audit](docs/features.md#administration-and-audit) |
| Commerce | Quote a purchase, apply a coupon, settle a SePay transfer, track quotas and wallet entries, and review refund and withdrawal requests. [Billing and finance](docs/features.md#billing-and-finance) |
| Communications and integrations | Read the notification inbox, stream changes, send transactional email, manage Telegram alerts, use AI chat and authorize MCP tools. [Messaging and integrations](docs/features.md#messaging-and-integrations) |
| Public information and operations | Publish verified support contacts, serve search metadata, inspect readiness, run migrations, rotate keys and reconcile restored identity data. [Public information and operations](docs/features.md#public-information-and-operations) |

The **[feature reference](docs/features.md)** describes each HTTP operation, its access requirements and its effect. It also covers the OIDC protocol endpoints, background jobs and command-line operations.

<a name="technology"></a>
## Technology

| Layer | Implementation |
| --- | --- |
| Runtime and HTTP | Node.js 24, TypeScript ESM, NestJS 12 and Express 5 |
| Identity protocols | `oidc-provider` issues tokens, `openid-client` handles client flows, and `jose` handles JOSE operations |
| Authentication | Node.js Argon2id for passwords, OTPAuth for TOTP and SimpleWebAuthn for security keys |
| Persistence | MongoDB replica set, Mongoose and the MongoDB Node.js driver for transactional changes |
| Contracts and verification | Zod, OpenAPI 3.1, Vitest, Supertest, Playwright and type-aware Oxlint |

<a name="developer-guide"></a>
## Developer guide

### 1. Set up the workspace

Use **Node.js 24.15.0 or later within 24.x** and a running **MongoDB replica set**. The example uses `rs0` on port 27017. To work on the full sign-in flow, clone the repositories as siblings. The browser test fixture expects the frontend build in `../app/dist/`.

```sh
git clone --branch develop https://github.com/kwork-vn/k-sso-api.git api
git clone --branch develop https://github.com/kwork-vn/k-sso-app.git app
cd api
nvm install 24
nvm use 24
npm ci
```

Create a local `.env` in the API repository with the database you intend to develop against. Adjust these two values for your replica set.

```dotenv
MONGODB_URI=mongodb://127.0.0.1:27017/?replicaSet=rs0
MONGODB_NAME=ksso_development
```

Provision local keys, compile the operator CLI and inspect the database target. The provisioning script fills missing settings and creates private key files in `.secrets/`. It preserves existing settings, including any placeholder paths copied from the example. [Configuration fields](.env.example)

```sh
node scripts/provision-local-env.mjs
npm run build
npm run operator -- db:status
```

### 2. Start the backend and frontend

Read `databaseName` in the status output. If it matches the development database above, apply the migrations, register the portal client and start the Nest watcher.

```sh
npm run operator -- db:migrate --confirm-database ksso_development
npm run operator -- portal:provision --confirm-database ksso_development
npm run start:dev
```

In a second terminal, starting in the API repository, check readiness and start the frontend.

```sh
curl -fsS http://127.0.0.1:3000/api/v1/health/ready
# {"status":"ready"}
cd ../app
npm ci
npm run dev
```

Open `http://localhost:5173/login`. Vite proxies API and OIDC requests to Nest at `127.0.0.1:3000` by default. For a different backend address, set `KSSO_API_PROXY_TARGET` when starting Vite. A different browser origin also needs matching API `KSSO_PUBLIC_ORIGIN`, `KSSO_ISSUER` and registered callbacks. To create the first local administrator, the operator supports `admin:bootstrap` with a protected input file. [Operator CLI](src/operator/main.ts) · [Bootstrap input](src/operator/operator.service.ts) · [Operations guide](docs/operations.md)

### 3. Trace a change from request to test

A published support field is a small change that crosses the HTTP, storage and test layers. Follow `GET /api/v1/public/settings/general` through the code.

1. Start at the [settings controller](src/settings/general-settings.controller.ts). The public handler returns an allowlisted response and honors conditional requests. The internal handlers manage drafts, verification and publication.
2. Follow the call into the [settings service](src/settings/general-settings.service.ts). Update the input schema, persisted draft and published response wherever the field belongs. If storage or indexes change, review the [database records](src/database/entities.ts) and [migration registry](src/database/migrations.ts).
3. Update the [settings and commerce tests](test/enterprise-commerce-hub.spec.ts) for the public response and the relevant state transition. Run that file during development with `npm test -- test/enterprise-commerce-hub.spec.ts`.
4. For a new controller or injectable service, follow its registration in [IdentityModule](src/identity.module.ts). For a protected endpoint, check the permission and session requirements against the [access guard](src/authorization/access.guard.ts). Use `.js` extensions in relative TypeScript imports to match the project’s ESM configuration.

Use `npm run start:debug` for Nest watch mode with the Node inspector, or `npm run test:watch` for fast feedback on a service. Rebuild before using the operator or worker after a source change. Both run compiled files from `dist/`.

### Useful endpoints

| Path | Purpose |
| --- | --- |
| `/oidc/.well-known/openid-configuration` | Discover the issuer, endpoints and JWKS URI |
| `/oidc/jwks` | Retrieve public token verification keys |
| `/api/v1/health/live` and `/api/v1/health/ready` | Distinguish a running process from an API ready to accept traffic |
| `/api/v1/internal/openapi.json` | Read the application API contract with an MFA-authenticated portal session holding `audit:read` |

<a name="testing"></a>
## Testing

From the API repository, run `npm test` for the unit suite, `npm run lint` for type-aware linting and `npm run build` for the production build. On macOS, `TMPDIR=/private/tmp npm test` gives the key-provisioning fixtures a canonical temporary path.

| Change | Verification |
| --- | --- |
| Pure validation or service logic | `npm test -- test/environment.spec.ts` shows how to select a single unit file. |
| MongoDB transactions or indexes | `npm run test:integration` exercises isolated database fixtures. |
| Cookies, HTTP routes or portal callbacks | `npm run test:e2e` exercises Nest and protocol routes. |
| Sign-in across browser redirects | Build the sibling frontend with `npm run build` in `../app`. The browser suite uses OpenSSL, loopback networking and the matching Chromium, Firefox and WebKit binaries. Run `npm run test:browser` from the API repository. |
| Password hashing capacity | `npm run test:capacity` exercises the hashing queue under load. |

The database-backed suites require a dedicated disposable database. Set `NODE_ENV=test`, `KSSO_TEST_MONGODB_URI`, `KSSO_TEST_MONGODB_NAME` and `KSSO_TEST_CONFIRM_DATABASE` in the test shell. The URI must explicitly name the same `ksso_test_…` database as both name variables. See the test guide for ownership rules and fixture-specific prerequisites. [Test guide](test/README.md) · [Database target validation](test/support/database-target.ts) · [npm scripts](package.json)
