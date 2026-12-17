# Requirements and architecture

## Objective and scope

Build an authentication service operated by the application owner, replacing the hosted Auth0 issuer `https://kwork.us.auth0.com/`. Keep OIDC as the integration boundary so each product does not need its own password or MFA implementation.

“Self-hosted” means ownership of the issuer, account database, credential policy, signing keys, sessions, and runtime. Open-source dependencies are allowed. No hosted identity provider is required in the steady-state login path. Email delivery can use an operator-owned SMTP service; it is infrastructure, not an external login authority.

| ID | Requirement | Completion evidence |
| --- | --- | --- |
| R1 | Provide a standards-based replacement OIDC issuer | Discovery, code exchange, ID Token validation, and UserInfo work with an independent client |
| R2 | Keep the existing client environment contract | Existing application's login, MFA, and logout tests pass with new issuer/client credentials |
| R3 | Implement the backend in `api/` with NestJS | Real modules run in the current ESM/Express project |
| R4 | Use the MongoDB environment already in `api/.env` | Configuration mapping, connection checks, migrations, restart, and concurrency tests pass |
| R5 | Implement the frontend in `app/` with Vite | Browser tests cover login, recovery, MFA, account, and admin screens |
| R6 | Own identity and credentials | Successful sign-in after Auth0 is unavailable; no runtime Auth0 dependency |
| R7 | Support MFA evidence compatible with the client | Verified `amr`, `acr`, and freshness tests; no false MFA acceptance |
| R8 | Provide English implementation documents based on internet research | This directory, local link/content checks, and official source references |

R8 is this documentation deliverable. R1–R7 describe the system to implement using it; they are not already completed by writing the documents.

## Release scope

The initial production release includes invitation acceptance, verified email, password authentication, password reset, mandatory TOTP for administrators, per-client MFA policy, recovery codes, SSO sessions, consent policy, client management, user suspension, session revocation, audit events, operational health, and a rehearsed Auth0 migration.

SSO must work across at least two registered applications. Each application owns its own local session and business permissions; K-SSO owns authentication and the central account status.

The owner subsequently authorized Google sign-in and public signup for new verified Google identities. This is an explicit extension of the original invitation-only release scope. Google signup assigns only the ordinary `user` role; email collisions never auto-link accounts. Local password registration remains invitation-only. Google is an optional external login authority; local email/password authentication remains independent of Google availability.

Deferred capabilities are public password registration, third-party client onboarding, other social/enterprise federation, SAML, SCIM, device authorization, machine-to-machine grants, multi-tenant administration, dynamic client registration, and passkey-only login. WebAuthn as a second factor has a separately specified milestone.

## Architecture decisions

| Decision | Selected approach | Reason and consequence |
| --- | --- | --- |
| Protocol engine | `oidc-provider` hosted by NestJS | Keep token and protocol processing in a dedicated implementation; product policy remains K-SSO code |
| HTTP adapter | Existing Express adapter | Avoid changing the framework substrate while introducing provider middleware |
| Persistent storage | MongoDB through `@nestjs/mongoose`, shared connection | Match the requested stack and current environment; use native collection operations where atomic adapter behavior is needed |
| Runtime organization | Modular monolith with separately runnable mail worker | Simple initial operation; worker uses the same MongoDB-backed outbox |
| Browser topology | One public origin for Vite assets, interactions, API, and provider | Avoid cross-site authentication cookies and unnecessary CORS |
| Portal authentication | Confidential backend-for-frontend (BFF) client | Browser gets an opaque session cookie; portal tokens remain on the server |
| Token profile | Signed RS256 ID Tokens; opaque access/refresh tokens initially | Interoperable identity plus explicit server-side revocation; JWT API access tokens require a separate resource-server decision |
| Subject identifier | Random immutable public subject per account | Never use email as identity; single organization and first-party clients justify a public subject baseline |
| Registration | Password invitations; optional verified Google signup; no public bootstrap endpoint | Google signup is owner-authorized and grants no administrative role |

The provider supports OIDC and the required extension points, but its upstream certification does not certify a particular K-SSO deployment. Its configuration, persistence, and interactions still need testing. [Provider capabilities](https://github.com/panva/node-oidc-provider)

## Request routing

```text
Browser / relying-party backend
                 |
        https://sso.example.com
                 |
      reverse proxy with TLS
                 |
  +--------------+-------------------------------------+
  | /oidc/*                -> Nest-hosted OIDC provider |
  | /.well-known/oauth-authorization-server/oidc        |
  |                        -> provider metadata alias  |
  | /interaction/:uid      -> Vite HTML                 |
  | /interaction/:uid/*    -> Nest interaction endpoints|
  | /api/v1/*              -> Nest application API      |
  | other UI/asset paths   -> Vite production files     |
  +----------------------------------------------------+
                 |
       MongoDB replica set
       private key material / SMTP
```

The base interaction URL is a frontend document; its `/context`, `/password`, and other subroutes are backend routes. This keeps the provider's interaction cookie on the same path family. Do not place the interaction API at an unrelated path and assume a path-scoped cookie will arrive there.

## Trust boundaries and responsibilities

- **OIDC provider:** validates registered clients, redirect URIs, grants, PKCE, consent state, protocol sessions, and issued tokens. Routes mounted outside Nest controllers do not inherit Nest guards or interceptors.
- **Authentication domain:** validates credentials and factors, enforces account/client policy, and supplies a server-derived authentication result to the provider.
- **Interaction UI:** displays the required action. It cannot choose an account ID, claim MFA success, approve arbitrary scopes, or choose the final relying-party redirect.
- **Portal BFF:** registers as client `k-sso-portal`, completes code flow, then creates a separate local portal session. No browser token storage is required.
- **Resource applications:** validate tokens or authenticate through their backend and enforce their own permissions. A valid identity is not permission to administer every application.
- **MongoDB:** persists shared state. Authentication fails closed when required reads, atomic writes, or durable audit writes fail.

Keep pre-authentication interaction state, provider SSO sessions, and portal sessions separate. Link them through internal account/grant/session identifiers for revocation, not by accepting one cookie wherever another is expected.

## Core user journeys

1. A registered application sends the browser to the authorization endpoint with code flow, S256 PKCE, state, and nonce.
2. The provider validates the request and redirects to the K-SSO interaction page if login, fresh authentication, MFA, or consent is needed.
3. Nest verifies credentials and required factors, then completes the interaction. The provider creates the authorization code and redirects to the exact registered callback.
4. The application backend exchanges the code, validates the ID Token, and creates its own session.
5. A second application can reuse the provider's session if its assurance and freshness requirements are satisfied.
6. Account recovery, suspension, or administrator revocation invalidates the relevant server-side sessions and grants. Independent application cookies need an explicit invalidation strategy.

## Product assumptions to confirm before production

Use one organization and first-party confidential applications initially. Decide the real domain, callback URLs, administrator roster, SMTP operator, expected load, audit retention, and recovery support process before release. Inventory the consuming application's actual OIDC behavior before asserting drop-in compatibility.

These unknowns do not prevent implementation of the local design. They do prevent substituting example hostnames, invented callback paths, or an untested MFA claim mapping into production.
