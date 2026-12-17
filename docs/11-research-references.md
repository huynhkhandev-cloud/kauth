# Research references and evidence

Research date: **2026-11-17**. Sources were searched and inspected through the available internet search/browser tools. Use official standards, maintainer documentation/source, and vendor documentation for technical claims. No community blog is required to justify the design.

These documents synthesize a K-SSO design. They do not reproduce the standards or assert that every proposed lifetime, rate limit, deployment topology, or UI choice is a standards requirement.

## Protocol standards

| Source | What it establishes | Applied in |
| --- | --- | --- |
| [OpenID Connect Core 1.0, errata set 2](https://openid.net/specs/openid-connect-core-1_0.html) | Authentication protocol, ID Tokens, claims, authentication requests and validation | 02, 04, 10 |
| [OpenID Connect Discovery 1.0](https://openid.net/specs/openid-connect-discovery-1_0.html) | Metadata fields, issuer discovery locations, issuer consistency | 02, 07 |
| [RFC 9700 — OAuth 2.0 Security BCP](https://www.rfc-editor.org/rfc/rfc9700.html) | Modern security guidance, redirect safety, code/refresh-token protections | 02, 03, 10 |
| [RFC 7636 — PKCE](https://www.rfc-editor.org/rfc/rfc7636.html) | Verifier/challenge binding and S256 | 02, 10 |
| [RFC 8176 — Authentication Method Reference Values](https://www.rfc-editor.org/rfc/rfc8176.html) | Meanings of authentication-method identifiers including `pwd`, `otp`, `mfa`, and `hwk` | 02, 04 |
| [RFC 6238 — TOTP](https://www.rfc-editor.org/rfc/rfc6238.html) | Time-based one-time password algorithm and test vectors | 04, 10 |
| [RFC 7009 — Token Revocation](https://www.rfc-editor.org/rfc/rfc7009.html) | Revocation endpoint semantics | 02, 09 |
| [RFC 7662 — Token Introspection](https://www.rfc-editor.org/rfc/rfc7662.html) | Protected query of token activity and metadata | 02, 03 |
| [RFC 8707 — Resource Indicators](https://www.rfc-editor.org/rfc/rfc8707.html) | Resource parameters and `invalid_target`; K-SSO currently rejects unregistered resource requests | 02 |
| [RFC 9068 — JWT Access Token Profile](https://www.rfc-editor.org/rfc/rfc9068.html) | A profile for JWT API access tokens, distinct from ID Tokens | 02 |
| [OpenID Connect RP-Initiated Logout](https://openid.net/specs/openid-connect-rpinitiated-1_0.html) | Logout request/return URI behavior | 02, 08, 09 |
| [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/) | Authentication verification, user verification, credential backup/counter concepts | 04, 10 |
| [CSP Level 3 — form-action](https://www.w3.org/TR/CSP3/#directive-form-action) | Form navigation restrictions relevant to provider-generated `form_post` responses; current document is a working draft | 02, 05 |

## Implementation and platform sources

| Source | Relevant evidence | Applied in |
| --- | --- | --- |
| [oidc-provider project](https://github.com/panva/node-oidc-provider) | Self-hosted Node provider, supported standards and integration approach | 01, 02 |
| [Provider API/configuration source](https://raw.githubusercontent.com/panva/node-oidc-provider/main/docs/README.md) | Accounts, interactions, adapter, framework mounts and options | 03, 05 |
| [Provider adapter template](https://raw.githubusercontent.com/panva/node-oidc-provider/main/example/my_adapter.js) | Storage operations and payload preservation | 03 |
| [Authorization-code grant source](https://raw.githubusercontent.com/panva/node-oidc-provider/main/lib/actions/grants/authorization_code.js) | Validation and consumption before token issuance in the inspected source | 03, 10 |
| [Refresh-token grant source](https://raw.githubusercontent.com/panva/node-oidc-provider/main/lib/actions/grants/refresh_token.js) | Consumption, reuse, and revocation paths in the inspected source | 03, 10 |
| [Nest documentation index](https://docs.nestjs.com/llms.txt) | Current first-party documentation locations | 05 |
| [Nest MongoDB integration](https://docs.nestjs.com/data/mongodb) | First-party Mongoose integration | 03, 05 |
| [Nest authentication](https://docs.nestjs.com/security/authentication.md) | First-party credential/session/factor primitives and OIDC client login | 05 |
| [Nest configuration](https://docs.nestjs.com/application/configuration.md) | Environment loading and configuration module | 07 |
| [Vite environment variables](https://vite.dev/guide/env-and-mode) | Client exposure of `VITE_*` variables and build-time substitution | 06, 07 |
| [MongoDB TTL indexes](https://www.mongodb.com/docs/manual/core/index-ttl/) | Asynchronous cleanup and TTL limitations | 03, 10 |
| [MongoDB atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) | Conditional single-document writes | 03 |
| [MongoDB transaction production considerations](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/) | Replica-set requirement, operational constraints, snapshot stale reads and document-changing write guards | 03, 07 |

The raw provider links point to a moving `main` branch. They establish the original reviewed interface/design direction, not a tested deployment. The original documentation snapshot had no provider dependency; the implementation now pins `oidc-provider` 9.15.0. Subsequent source review inspected its installed router, authorization validators/error handlers, raw-body parser, grant handlers, and form-post renderer. That evidence establishes the integration points used in source, but executing the relevant protocol and browser tests remains required and is currently prohibited by the owner.

Online Nest documentation includes newer minor-version features. The inspected project declares Nest `^12.0.1`; do not assume a newer API exists just because the current website describes it. In particular, validation and authentication integrations need installed-version checks.

## Security and migration sources

| Source | Relevant evidence | Applied in |
| --- | --- | --- |
| [OWASP Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html) | Memory-hard password hashing guidance | 04 |
| [OWASP Forgot Password Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html) | Non-enumerating reset responses and single-use reset design | 04 |
| [OWASP CSRF Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) | Token/origin controls and layered cookie defense | 04 |
| [NIST SP 800-63B-4](https://pages.nist.gov/800-63-4/sp800-63b.html) | Password and authenticator guidance | 04 |
| [Auth0 backup/export guidance](https://support.auth0.com/center/s/article/Backup-Auth0-Data) | Tenant/profile export and password-hash export considerations | 08 |
| [Auth0 password-hash export usage](https://support.auth0.com/center/s/article/How-to-Use-the-Password-Hashes-Export-from-Auth0) | Export format and migration handling; actual tenant entitlement still needs verification | 08 |
| [OpenID certification program](https://openid.net/certification/) | Conformance/certification context; upstream certification is not deployment evidence | 10 |

## Local evidence and limitations

Reviewed local sources: `api/AGENTS.md`, `api/package.json`, `api/src/main.ts`, `api/src/app.module.ts`, `app/package.json`, `app/vite.config.ts`, source-file inventories, and the variable names in `api/.env`. No environment secret value is included in these documents.

Not established during documentation research: MongoDB connectivity or topology; actual consumer callback/library/AMR implementation; production hostname; SMTP account; Auth0 export access; library-version integration; working runtime authentication; throughput; key-rotation behavior; OpenID conformance; production readiness.

Those are implementation/migration gates, not missing evidence for claims of already running software: this documentation makes no such claim. Revisit sources and record exact versions when implementation starts, since maintainer APIs and supported runtimes can change.
