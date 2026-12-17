<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/hero-dark.svg">
  <img src="docs/readme/hero-light.svg" width="100%" alt="KAuth, also called K-SSO, by Kworks. One account, every app, signed in safely. Self-hosted single sign-on with passkeys, TOTP and a full audit trail.">
</picture>

<p align="center">
  <a href="https://auth.kwork.io.vn"><b>Open KAuth</b></a>
  &nbsp;/&nbsp; <a href="#how-a-sign-in-goes">Sign-in</a>
  &nbsp;/&nbsp; <a href="#features">Features</a>
  &nbsp;/&nbsp; <a href="#architecture">Architecture</a>
  &nbsp;/&nbsp; <a href="docs/README.md">Docs</a>
  &nbsp;/&nbsp; <a href="https://www.kwork.io.vn/kauth">Kworks</a>
</p>

KAuth, developed as K-SSO, is a self-hosted single sign-on and identity provider. An application redirects people to KAuth, and KAuth signs them in, asks for a second factor, shows what the application wants and sends them back with a short-lived code. It also holds accounts, organizations, devices, plans and the audit trail around them.

## How a sign-in goes

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/signin-dark.svg">
  <img src="docs/readme/signin-light.svg" width="100%" alt="Sign-in in four steps. Your app sends you to KAuth. You prove who you are with a password or Google, then a passkey or TOTP code. You approve what the app asks for. The app gets a code and swaps it for tokens.">
</picture>

| Step | What happens |
|---|---|
| **Your app** | Redirects to KAuth with an OpenID Connect request that uses PKCE. |
| **You prove it** | A password or Google, then a passkey or a TOTP code. Recovery codes cover a lost device. |
| **You approve** | KAuth lists the scopes the app requests before anything is shared. |
| **App gets a code** | The app swaps the code for tokens. ID tokens are signed with RS256 and verified against `/oidc/jwks`. |

The screens that make up each flow are drawn in the [portal guide](app/docs/README.md), for example the [sign-in flow](app/docs/assets/flows/sign-in.svg).

## Features

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/features-dark.svg">
  <img src="docs/readme/features-light.svg" width="100%" alt="Standards-based SSO, two-factor, devices and sessions, organizations, plans and wallet, MCP and AI assistant.">
</picture>

<details>
<summary><b>The full list</b></summary>

| Area | Includes | Read more |
|---|---|---|
| Protocols | OpenID Connect, OAuth 2.1 with PKCE (S256), RS256 ID tokens, public JWKS | [OIDC and clients](docs/02-oidc-and-client-integration.md) |
| Sign-in | Password, Google, invitations, password reset, email verification | [Authentication and security](docs/04-authentication-mfa-and-security.md) |
| Second factor | Passkeys (WebAuthn), TOTP, recovery codes | [Authentication and security](docs/04-authentication-mfa-and-security.md) |
| Sessions | Signed-in devices, remote sign-out, step-up for sensitive actions | [Authentication and security](docs/04-authentication-mfa-and-security.md) |
| Organizations | Members, roles, invitations, app assignments, client registrations | [Enterprise review](docs/17-enterprise-capability-review.md) |
| Commerce | Plans and quotas, SePay checkout, wallet, withdrawals, quota add-ons | [Plans](docs/20-plans-features-quotas.md), [Commerce](docs/21-commerce-sepay-wallet.md) |
| Notifications | Realtime inbox, quota warnings, transactional mail through a worker | [Notification hub](docs/24-notification-hub-quota-addons.md), [Mail worker](docs/16-mail-worker-operations.md) |
| AI and MCP | MCP authorization with per-scope consent, an assistant that answers sign-in questions | [Operator commands](docs/13-operator-commands.md) |
| Operations | Audit log and export, key rotation, database migrations | [Operations](docs/09-operations.md), [Key rotation](docs/15-key-rotation-workflows.md) |
| Public pages | Landing, pricing, policies, sitemap and SEO | [SEO](docs/23-public-seo-and-sitemap.md) |

</details>

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/architecture-dark.svg">
  <img src="docs/readme/architecture-light.svg" width="100%" alt="The portal, your apps and AI clients call the NestJS API, which uses MongoDB, a mail worker and SePay.">
</picture>

| Part | Stack |
|---|---|
| [`app/`](app/README.md) | The portal: React 19, TypeScript, Vite. Served by the API on the same origin, so the browser never holds tokens or client secrets. |
| [`api/`](api/README.md) | NestJS with an embedded OpenID Connect provider, MongoDB through Mongoose and the Node.js driver, Argon2id for passwords. |
| Mail worker | A separate process that sends queued mail over SMTP. |
| Data | MongoDB replica set. Secrets stored in it are sealed with AES-256-GCM. |
| [`deploy/`](deploy/docker-compose.yml) | One Docker image that runs the API and the mail worker. |

Read more: [requirements and architecture](docs/01-requirements-and-architecture.md), [NestJS backend](docs/05-nestjs-backend.md), [Vite frontend](docs/06-vite-frontend.md).

## Security

- Passwords are 15 to 128 characters, hashed with Argon2id, and checked against a common-password list.
- Cookies use `__Host-` names, `HttpOnly` and CSRF protection. The browser keeps no ID token, access token or client secret.
- Sensitive actions ask for a recent second factor, and each one is written to the audit log.
- Google accounts are never silently merged into an existing local account.
- Keys, the database URI and mail credentials come from files and environment variables. Never commit `.env` files or `api/.secrets/`.

## Getting started

Setup, running the services, checks and deployment are in [docs/development.md](docs/development.md).

The animations on this page are generated by [`docs/readme/build.py`](docs/readme/build.py).

## License and contact

No license file has been published yet, so all rights are reserved. KAuth is built by [Kworks](https://www.kwork.io.vn/).

<a href="https://auth.kwork.io.vn">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/readme/manifesto-dark.svg">
    <img src="docs/readme/manifesto-light.svg" width="100%" alt="Your users, keys and sign-in history stay on your own server. Every application trusts one issuer, and you can see every sign-in it made.">
  </picture>
</a>
