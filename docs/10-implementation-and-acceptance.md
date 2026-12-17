# Implementation roadmap and acceptance gates

The milestones below are planned work, not completed features. Implement in order; later UI work must not conceal an unresolved protocol or persistence defect.

## Ordered milestones

| Milestone | Deliverables | Exit evidence |
| --- | --- | --- |
| M0 — Compatibility spike | Runtime/dependency matrix, Nest/Express provider mount, same-origin dev proxy, minimal test client, canonical discovery | Exact issuer and routes; form token body reaches provider; cookies/redirects work in a real browser; production adapters still required |
| M1 — Durable foundation | Config validation, MongoDB replica-set setup for tests, migrations/indexes, keys, adapter, shared limits, audit/outbox | Persistence after restart; two-process single-use races; backup/key restore exercise |
| M2 — Identity and credentials | Invitations, admin bootstrap, users/passwords, verification/reset, restricted recovery | Atomic reset/invite behavior, generic errors, suspension/revocation checks |
| M3 — Provider and MFA | Password/TOTP interactions, consent, claims, client registration, rotation/revocation, logout | Independent RP and required protocol/MFA tests pass |
| M4 — Portal and administration | Portal confidential client/BFF, Vite account/admin screens, permissions, CSRF and fresh-auth flows | Real-browser user/admin workflows; no browser tokens/secrets; negative permission tests |
| M5 — Consumer migration rehearsal | Actual client inventory, identity mapping/import dry run, staging Auth0 replacement, rollback plan | Existing application's login/MFA/logout/refresh tests and reconciliation pass |
| M6 — Production readiness | Load testing, operational monitoring, key rotation, restore drill, conformance review, release checklist | All release gates signed off with attached evidence; production launch only when explicitly authorized |
| M7 — WebAuthn extension | Verified second-factor enrollment/authentication, replay/counter policy, AMR classification | Separate security/browser tests; no automatic hardware claim for synchronized credentials |

M0 may use disposable development state to test mounting, but M1 must replace it before any release acceptance. No in-memory adapter or default development interaction screens are acceptable in M3 and later test environments that claim production behavior.

## Test environments and commands

Use Vitest for API unit/integration tests, the current `test:e2e` entry point for HTTP integration, and an added browser suite for Vite/RP workflows. Test MongoDB transactions and races against a real isolated replica set, not a mock or standalone-only substitute. Use two API processes behind a local test proxy for concurrency/cache tests.

`oidc-replicas.e2e-spec.ts` covers OIDC-04, OIDC-09, TOK-02 and TOK-03 in source. A loopback proxy routes requests to the test worker's Nest API and an independent Node child running the same application modules. The tests pause one API at consumption or final token insertion so the other API can commit first. They check the resulting credentials on both processes and exercise client-policy changes after both providers have loaded the client. These cases await execution.

Never run destructive tests against `api/.env`'s existing database by default. Require an explicit isolated test database name/URI, assert a test-name prefix, and seed only synthetic users. Use a local mail sink and test signing keys. Keep secrets out of test snapshots and CI artifacts.

Initial unit, MongoDB integration and Nest HTTP sources now exist; their exact scope and required `KSSO_TEST_*` opt-in are in [the test guide](../api/test/README.md). Database setup refuses a nonempty target and cleanup requires a matching ownership marker. The HTTP fixture injects isolated configuration/database services and uses production middleware, guards, controllers and provider. Internal-route cases seed synthetic sessions; protocol cases exercise password/TOTP, consent, code exchange and refresh with a local RP harness. Portal cases exercise the production BFF client against the local provider, including invalid ID Tokens/UserInfo, state binding, callback deadlines and audit/step-up rollback. Outbound fetch is constrained to the owned loopback listener, and faults are injected. These sources have not been executed. Complete authentication/protocol, deployed-RP, browser and two-process acceptance remain outstanding.

Credential-action HTTP cases cover one-time invitations and resets, normalized-address collisions, server-selected roles, anonymous CSRF, deferred reset eligibility, retained factors and email-change validation. They inspect the isolated encrypted outbox, seed portal sessions and call the reset-request processor directly. The two-process credential suite overlaps invitation acceptance, password reset and replacement email confirmation across a shared replica set. Single-process cases inject audit failure and expiry during notification enqueue. Both suites await execution.

MFA-recovery HTTP sources add password-bound one-use codes, restricted permissions, competing submissions, attempt exhaustion, transaction failure audit, interaction expiry/deletion, session-bound TOTP replacement and fresh full authentication afterward. They also cover rollback of seeded pending/approved manual-review invalidation during replacement. Existing factors/codes and manual reviews are setup state; the full reviewer/delay workflow is not exercised. Failures and deadlines are injected, competing requests share one process, and all cases remain unexecuted. WebAuthn, real-browser and separate-process recovery evidence is still required.

A separate manual-recovery HTTP suite now covers request/approval/cancellation/completion, two independent reviewers, support versus security-admin permissions, fresh password/MFA, delay/expiry, stale or legacy target versions, reviewer suspension/role removal and malformed approval lists. It includes competing requests, final-write expiry/deletion and audit/outbox rollback, plus a completion-to-reset-to-required-enrollment path. Both recovery suites include seeded security-key retirement and its rollback even with WebAuthn disabled. Operator sessions and original target state are seeded; eligibility after the 24-hour wait is simulated by changing only the fixture record. These cases remain unexecuted and do not prove real identity review, elapsed-time operations, SMTP, independent-process or browser behavior.

WebAuthn HTTP sources add synthetic none-attestation registration and ES256 assertions through the actual verifier, with origin/RP/challenge/type/UP/UV/account checks, cross-origin rejection, counter and backup semantics, interaction binding and password-first MFA claims. A continuity case logs in with its HTTP-registered key; other cases cover the ten-key limit, duplicate ownership, removal authorization and rollback. Post-verification faults change challenge deadlines/existence, account/credential state or the authorizing portal session. Disabled-feature cases check retained-challenge rejection, continued enrolled MFA requirements, an existing TOTP alternative, weaker SSO rejection and final-consent policy changes. Portal sessions and most existing credentials are seeded; faults are injected. Every case remains unexecuted; physical/synchronized authenticator, browser, deployment changes and separate-process evidence remain outstanding.

The commands that exist today are:

```sh
cd /Users/hvckdtnh/Desktop/k-sso/api
npm run build
npm run lint
npm test
npm run test:integration
npm run test:e2e
npm run test:browser
```

```sh
cd /Users/hvckdtnh/Desktop/k-sso/app
npm run build
npm run lint
```

The [browser suite prerequisites and scope](../api/test/README.md#browser-sso-acceptance) cover the frontend artifact, the three browser engines and the isolated database. Runtime acceptance requires recorded results from the applicable suites.

## Acceptance matrix

| ID | Scenario | Required result |
| --- | --- | --- |
| CFG-01 | Partial issuer/client/secret trio in consuming app | Startup fails; no accidental auth bypass |
| CFG-02 | Missing MongoDB pair, malformed TTL, missing key file, insecure production issuer | Deterministic redacted startup failure |
| CFG-03 | URI credentials and explicit credentials conflict | Clear failure without printing credentials |
| CFG-04 | Start from root versus `api/` | Same intended config source; no frontend exposure |
| OIDC-01 | Discovery/JWKS through public proxy | Exact issuer, working endpoint URLs, public keys only |
| OIDC-02 | Complete code flow with independent RP | Valid ID Token and UserInfo; correct subject mapping |
| OIDC-03 | Missing/wrong verifier or plain PKCE | Request rejected under K-SSO S256 policy |
| OIDC-04 | Replay the same authorization code concurrently on two replicas | At most one success; loser fails; replay policy applied |
| OIDC-05 | Wildcard, lookalike host, wrong port, fragment, or mismatched redirect | Rejected before redirect/code issuance |
| OIDC-06 | Forged signature, wrong algorithm/issuer/audience/nonce, expired ID Token | RP rejects and creates no session |
| OIDC-07 | `prompt=none` without sufficient session; `prompt=login`; stale `max_age` | Correct interaction/error; no silent freshness upgrade |
| OIDC-08 | UserInfo subject does not match ID Token | RP rejects login/profile binding |
| OIDC-09 | Unknown/disabled client and wrong client authentication method | Rejected consistently across replicas |
| OIDC-10 | Unsupported grants and unapproved scopes/resources | Rejected; discovery does not advertise them |
| TOK-01 | Refresh successfully twice sequentially | Each old token consumed; new token works; deadlines preserved |
| TOK-02 | Concurrent refresh and subsequent reuse | At most one issuance success; family revoked; any resulting child rejected afterward |
| TOK-03 | Late token write after grant revocation | Grant tombstone prevents future use |
| TOK-04 | Refresh without approved offline access or after absolute deadline | No issuance; new login required |
| TOK-05 | Revocation/introspection from unauthorized client | No cross-client information or unauthorized action |
| TOK-06 | ID Token supplied as API bearer credential | Rejected by resource server |
| TOK-07 | Refresh after old MFA authentication | `auth_time` is not reset; fresh-action requirement still enforced |
| MFA-01 | Password-only flow | No `mfa`, `otp`, or `hwk`; cannot satisfy MFA-required client |
| MFA-02 | Password plus correct TOTP | `amr` includes `pwd`, `otp`, `mfa`; expected `acr` and timestamp |
| MFA-03 | Wrong/expired/replayed TOTP, including parallel requests | Rejected; accepted time step advances once |
| MFA-04 | Forged account/AMR/ACR/body step | Ignored/rejected; server evidence governs completion |
| MFA-05 | Recovery code used twice | One consumption; restricted session only; no ordinary MFA grant |
| MFA-06 | Reset password while MFA is enabled | Reset does not disable/bypass factor or auto-login |
| MFA-07 | Client's existing AMR allowlist evaluates all supported flows | Only intended completed MFA flows accepted |
| MFA-08 | Factor replacement with stale session or email access only | Rejected or routed to restricted reviewed recovery |
| ID-01 | Invitation acceptance races and expired token | One activation at most; role assignment remains server-defined |
| ID-02 | Duplicate/normalized email collision | No silent merge or duplicate active account |
| ID-03 | Reset token replay, wrong purpose/account/version | Rejected; password mutation and consumption atomic |
| ID-04 | Existing/unknown user forgot-password request | Same public response; rate limits and mail behavior protected |
| ID-05 | Suspended user has old SSO/portal/refresh state | Fresh issuance/refresh/portal authorization denied |
| UI-01 | Full login to two distinct clients | SSO reuse works when policy/freshness permits |
| UI-02 | Copy interaction URL to another browser | No access or completion without correct binding |
| UI-03 | Cross-origin POST, missing/wrong CSRF, hostile Origin | All cookie-authenticated mutations rejected |
| UI-04 | Login/reset/admin errors and bundles/storage inspection | No credentials, tokens, private keys, or MongoDB values exposed |
| UI-05 | Expired interaction, multiple tabs, cancelled request, direct route reload | Safe recoverable UX; no repeated unsafe transition |
| UI-06 | Keyboard, password manager, OTP paste, mobile/zoom | Main flows usable without pointer-only actions |
| UI-07 | Chromium/Firefox/WebKit through proxy | Cookie paths/Secure/SameSite and resume navigation verified |
| ADM-01 | User/support invokes client/role/admin endpoint directly | Permission denied despite any frontend state |
| ADM-02 | Last security admin removed; sensitive mutation without fresh MFA | Rejected and audited |
| ADM-03 | Client disabled/secret changed while cached on other replica | Old permissions/secret stop working within tested invalidation bound |
| DB-01 | Expired record still physically exists before TTL cleanup | Authentication read rejects it |
| DB-02 | API restart/replacement | Durable sessions, keys, counters, and provider objects retained |
| DB-03 | Consume/upsert race | Upsert cannot erase consumed/revoked state |
| DB-04 | MongoDB outage or primary change during credential action | No bypass or partial successful security mutation |
| DB-05 | Duplicate replay-detection key | Atomic insert rejects live duplicate |
| OPS-01 | Signing rotation during live clients | New signatures validate; required old tokens still validate during overlap |
| OPS-02 | Restore database with matching key material | Recovery works; old restored sessions/tokens invalidated |
| OPS-03 | SMTP outage and retry | Durable outbox; no duplicated account action; generic public response |
| OPS-04 | Provider logout and local RP logout | Exact registered destination; documented session scope; no open redirect |
| OPS-05 | Load with hashing and shared limits across two replicas | Meets recorded latency/error/capacity targets; no limiter bypass |
| MIG-01 | Real consumer switches to K-SSO in staging | Login, claims, MFA, refresh, and logout pass with new credentials |
| MIG-02 | Imported identities with colliding or unverified emails | Manifest-based linking only; conflicts isolated for review |
| MIG-03 | Rollback after K-SSO password/factor/account changes | Reauthentication and explicit reconciliation; no trust confusion |

For WebAuthn M7, additionally test wrong challenge/origin/RP ID, wrong credential owner, missing required user verification, cloned-counter risk behavior, backed-up credentials, unsupported browser states, and AMR classification. Passkey-only authentication remains disabled until its assurance contract is separately approved.

## Conformance and security review

Run the relevant OpenID Foundation conformance tests for the implemented provider profile, with the enabled discovery/claims/features. Certification of an upstream library does not cover custom MongoDB logic, interaction policies, or this deployment. Record suite version, selected plan, results, and any justified exclusions. Do not claim OpenID certification unless the formal certification process is completed. [OpenID certification](https://openid.net/certification/)

Review threats across client registration, browser interaction, admin privilege, email recovery, key storage, and database concurrency. Before real-user launch, obtain an independent security review appropriate to the service's impact and fix high-severity findings. A successful happy-path login is not sufficient release evidence.

## Release evidence checklist

- All applicable acceptance rows have recorded results, versions, and reproducible test references.
- No default development interactions, memory persistence, hardcoded production secrets, permissive redirects, or unsupported advertised grants remain.
- Real consuming-app behavior is verified; unresolved callback/claim/audience/MFA dependencies are closed.
- Two-application SSO, account suspension, revocation semantics, and recovery are demonstrated in a browser.
- Key rotation, database restore, mail failure, and rollback have been rehearsed.
- Production domain, infrastructure owner, recovery policy, retention, and incident contacts are recorded.
- The owner explicitly authorizes any deployment or production migration. Documentation completion does not grant that authorization.

## Documentation acceptance for this task

Verify that all files are English Markdown in `docs/`, every relative document link resolves, code fences and JSON examples are valid, MongoDB names match local environment keys without exposing values, architecture and routes agree, sources are official and relevant, and existing starter code/environment files remain unchanged. Report only checks actually run. Runtime/system acceptance remains pending until implementation exists.
