# Authentication, MFA, and security policy

This chapter defines proposed K-SSO policy. It is not a claim of compliance certification or already implemented behavior.

## Passwords and enrollment

Use Argon2id for new passwords. Start with memory 64 MiB, three iterations, and parallelism one, then benchmark on the actual runtime and limit concurrent hashing. Never fall below the reviewed OWASP baseline without a security decision. Store parameters with the hash and rehash after successful login when policy increases. [OWASP password storage](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html)

The implementation upgrades a verified hash only when its memory or pass count is below the current baseline. The replacement takes the greater of each accepted stored cost and the baseline, preserves accepted parallelism, and uses a fresh salt. It does not rewrite higher-cost hashes down to the default profile. A bounded PHC parser is shared by verification and upgrade decisions; malformed/out-of-bounds records use dummy verification and cannot authenticate.

New passwords default to 15–128 Unicode code points with a 512-byte UTF-8 cap. Operators can configure the length range for new passwords. Login and current-password verification continue to accept credentials created under an earlier policy. Allow password managers and paste, preserve whitespace, and check new passwords against a local common-password blocklist. Avoid forced composition rules and routine expiry without evidence of compromise. [Password configuration](07-configuration-and-local-development.md) and [NIST authentication guidance](https://pages.nist.gov/800-63-4/sp800-63b.html).

Password creation and verification require well-formed Unicode. A sign-in or current-password proof containing an unpaired UTF-16 surrogate receives the usual invalid-credentials response. Supplementary characters and a literal Unicode replacement character are valid password text.

Invitation acceptance proves control of the invited address using a random single-use token before activating the account. The invitation fixes allowed roles on the server. Unverified accounts cannot obtain ordinary application grants. An email change is pending until the new address is verified; notify the old address, require fresh authentication, and preserve the immutable subject.

For new invitations, the `account.invited` event records the authorized inviter as actor and the invitation ID as target. On acceptance, `account.invitation_accepted` records the new account as actor and target, with the accepted invitation ID in `metadata.invitationId`. This identifies the invitation used even if an administrator sent a replacement to the same address.

For invitation acceptance, Google signup and administrator bootstrap, the MongoDB primary supplies one timestamp for account creation, local email verification and the initial roles. An initial password credential or Google identity created in the same operation uses that timestamp. Later password resets and changes record the database write time.

Before hashing the proposed password, the API checks that the invitation's delivery address matches its stored sign-in address and that the address is still available. A stale link returns HTTP 410. If another registration claims the address during hashing, the unique email index prevents a second account. An invited administrator enrolls an authenticator at first password sign-in even when the requesting client permits password-only login.

For a signed-in password change, the API checks session freshness and required MFA before verifying the current password against the session owner's account ID. It hashes the replacement outside the write transaction. Inside that transaction it rechecks the session, account versions and authentication requirements before replacing the credential, revoking sessions and queuing the notification. An email-change request checks the same authorization before looking up the proposed address and issuing its verification link.

Email-change completion requires a sealed payload containing only a valid `email` and its matching normalized address. Missing/malformed payloads and extra fields are rejected; the sealed object cannot supply arbitrary account fields. Token consumption, the email update, session revocation, audit and notification remain in one transaction, so rejection or a normalized-address collision leaves the previous identity/session state intact. The authored credential-action HTTP cases cover these checks but have not been executed.

Bootstrap the first administrator using a local operator CLI with an interactive secret prompt or protected input file. It must be idempotent, audited, and unable to overwrite an existing account silently. Never expose “create first admin” as an unauthenticated HTTP route. Require TOTP enrollment before administrative access becomes active.

## Login state machine

```text
interaction created
  -> validated client/request and browser binding
  -> password verified
  -> required factor verified, or factor enrollment if policy requires it
  -> required consent resolved
  -> server completes provider interaction
  -> provider authorization code
```

Keep intermediate state in `authentication_transactions`, with a ten-minute absolute deadline and short-lived browser binding. Password success does not create a fully authenticated portal session or complete an MFA-required provider interaction. Bind the transaction to the provider interaction, account, client policy, redirect/request context, and completed-factor timestamps.

During MFA enrollment or verification, the interaction's `assurance.authTime` holds the time of the password match or Google sign-in. When the second factor succeeds, the same transition retains that value in `firstFactorAuthTime` and sets `assurance.authTime` to the time MongoDB accepted the TOTP or completed the WebAuthn challenge. The provider uses this latter time in the ID Token. A restricted recovery session takes its time from the recovery code's single-use write. These timestamps use whole seconds. A pending interaction from an earlier release carries its first proof forward from the existing assurance.

Each transition uses versioned conditional writes. Retrying a request cannot skip a state or change accounts mid-flow. Re-check suspension and client policy immediately before completion. A browser body containing `accountId`, `amr`, `acr`, `verified`, or extra scopes must not be trusted as evidence.

On first open, one MongoDB transaction binds the provider interaction to the local transaction ID. Concurrent tabs with the same browser binding resume the same interaction across a lookup-key change. If two first requests propose different browser cookies, only the successful request sets its cookie. Deleting an already-bound local transaction requires a fresh authorization request. An existing live transaction from an older release records the association when it resumes.

MongoDB time governs local interaction deadlines, browser bindings and Google state. Each transition checks the stored deadline and the deadline observed before the proof or other work began. Password and MFA success writes follow the account and client checks and audit insert. A Google proof also has to remain live at the local identity transition. Portal step-up checks and sensitive actions use primary time to measure the age of the completed proof.

For Google callbacks, the signed ID Token expiry bounds account registration, linking and the Google step in the browser. After staging the writes, each transaction checks the applicable deadline against the MongoDB primary's clock before requesting commit. Linking also checks the deadline returned by the final Google state write in case it was shortened during exchange. Expiry rolls back the account or link changes, notifications and success audit for that transaction. If the browser has already claimed a completion, that claim stays consumed and the user must start a new sign-in. A user who has completed the Google step continues under the local session and MFA rules.

Before exchanging a Google login code, the API checks that the original provider interaction is live and belongs to the local login transaction. The signup transaction checks that association again and writes to the provider record so cancellation and account creation have a defined commit order. If cancellation commits first, the callback rejects the login and rolls back account creation and welcome mail. The completion deadline cannot exceed the earlier provider deadline observed before or after exchange.

Consent approval, denial and cancellation check the provider interaction and the browser binding in the transaction that records the decision. Before commit, the API compares the MongoDB clock with their deadlines and the local interaction deadline. Approval also observes the relying party's authentication age limit. An expired decision rolls back its audit event and any grant changes.

Password, Google, TOTP and WebAuthn sign-in commit the next interaction stage with its success audit. The transaction checks the account versions, the client policy, the original provider interaction and the browser binding. MongoDB supplies the final clock reading before commit. A failed check rolls back the stage and its success audit. The earlier attempt reservation and single-use proof consumption still count.

Issuing a TOTP enrollment secret and confirming it during sign-in also require the original browser binding and provider interaction through the final clock check. If issuing a replacement fails, the earlier enrollment retains its pending status and deadline. Confirmation commits the factor activation, recovery codes, owner notification and success audit together. The HTTP regression cases for these deadlines await execution.

The final consent transition commits approved grant scopes/claims and its completion audit together. It rechecks account/client versions and MFA policy in that transaction, requires both the MFA method and expected ACR where applicable, and repeats the interaction deadline at the final write. Missing or revoked pre-existing grants require a new sign-in instead of silently creating a replacement. Audit failure, cancellation, expiry, or a lost transition race rolls back scope additions even on an existing grant. Cancellation and consent denial similarly commit their state transition with `authentication.cancelled` and a server-selected reason. Provider resume runs after commit; failure there requires restarting sign-in, and does not undo committed consent or authorize replay of a terminal interaction.

## TOTP

Use a maintained implementation with RFC test vectors. Proposed authenticator interoperability settings are HMAC-SHA-1, six digits, thirty-second steps, and at most one adjacent step on either side. Generate each secret with cryptographic randomness; encrypt it at rest. [TOTP specification](https://www.rfc-editor.org/rfc/rfc6238.html)

Enrollment requires an authenticated password stage or a recent authenticated portal action. Keep a new factor pending until a valid code proves enrollment. Display the provisioning URI and QR only during enrollment; send `Cache-Control: no-store`. Do not log the QR payload or render it through an external image service.

Persist `lastAcceptedStep` and atomically advance it only if the accepted step is greater than the stored value. This blocks reuse across parallel requests and across adjacent accepted time windows. Store the matched step, including a future step accepted for skew. Limit challenge attempts; five failures invalidate the challenge and require restarting authentication. Rate limits also apply across challenges and API replicas.

Replacing or disabling a factor requires fresh password plus the existing factor or the explicitly restricted recovery process. It is not enough to possess a long-lived portal cookie. Activate the replacement and revoke the old factor atomically; notify the account owner and invalidate affected sessions.

The portal checks local password proof for every account when starting or confirming a TOTP replacement and when removing a TOTP factor or security key. A Google user can enroll a first TOTP factor under the normal enrollment policy. If that user later needs a local password, the verified-email reset flow establishes one. A restricted recovery session continues to use its password and recovery-code proof for TOTP replacement.

The account API reports `hasPassword` when the stored credential uses an Argon2id format and parameters supported by password login. Disconnecting Google checks the same condition inside the transaction. If the credential is missing or unreadable, the account keeps its Google link and can set a password through the verified-email reset flow. Supported older credentials remain eligible for rehash on the next password login.

During initial sign-in, issuing a pending TOTP secret also advances the interaction version. Concurrent requests using the same version can commit one enrollment. Opening enrollment again from the current version supersedes the earlier pending secret. Both issuance and confirmation check the active account and the requesting client's policy version inside their transactions. Confirmation advances the interaction to consent in its final write. Expiry or cancellation rolls back activation, recovery codes, the notification and success audit together.

Pending enrollments expire after ten minutes. During replacement, MongoDB checks the OTP time window when it writes the active factor. The secret is encrypted against the active record ID. After staging this write and its audit event, the transaction consumes the pending enrollment only if its binding and secret still match and both the original and stored deadlines are in the future. Expiry at this point returns HTTP 410 and rolls back the replacement. Verification matches the encrypted secret and the last accepted step so a verification already in progress cannot advance a replacement factor's counter.

Immediately before committing a confirmed enrollment, the service checks the pending factor's deadline against primary time. This also covers time spent replacing recovery codes, retiring security keys during recovery and queuing the notification. If the deadline has passed, the previous factors, codes and sessions remain usable under their existing policies.

Revocation removes the encrypted secret, enrollment binding and pending expiry. Migration 0004 schedules the revoked metadata for cleanup after 24 hours. Factor audit events use their separate retention period. Initial enrollment, factor changes, recovery-code replacement and recovery-code use enqueue security notifications transactionally. Runtime verification remains pending.

The portal counts incorrect confirmation codes on the pending TOTP factor. The fifth incorrect code retires that enrollment and removes its secret in the same transaction. A correct fifth attempt can finish enrollment. Replicas running the updated verifier share this count across rate-limit windows. Older API processes still use their original windowed limiter during a rolling update. For a pending enrollment issued by an older API, the portal imports retained per-enrollment counts. If the earliest bucket could already have been purged or the budget was spent, the portal returns `410 invalid_enrollment` and the user can request a new QR. During lookup-key overlap it conservatively counts all retained charges. Existing active authenticators keep working. The sign-in interaction maintains its own five-attempt budget.

## Recovery

Generate ten recovery codes with at least 128 random bits each, display once, store digests, and consume one atomically. Regeneration revokes the previous set. Recovery requires the account password and a recovery code; it creates a restricted recovery session, not an ordinary `mfa`-authenticated application session.

The restricted session can replace the lost factor and sign out, but cannot rotate client secrets, change roles, or access business applications. After enrolling and proving a new factor, require a fresh full authentication. If both password and factors are unavailable, use a documented manual process with identity evidence, dual administrator review, delay, and notification. Email access alone must not disable MFA.

Recovery-code consumption, its success audit, owner notification and restricted-session creation share one transaction. It checks the active account and client policy at the versions recorded on the interaction. It also locks the browser binding and the matching provider interaction so that a concurrent renewal or cancellation has a defined commit order. The final transition requires the reserved version and a live local interaction. Immediately before commit, the service checks the earliest applicable browser, provider and local deadline against primary time. A failed check rolls back the session, code consumption, notification and success audit. The reserved attempt remains charged.

After rollback, `authentication.recovery_failed` records the bound actor and failure outcome. Failures before the transaction, including an invalid interaction or an exhausted limiter, follow their existing rejection paths. Failure to persist the audit follows the sanitized exception path. The server issues the cookie only after a successful commit.

Manual recovery captures the target's credential and session versions. Creation, review and completion lock the account and require both versions to be positive safe integers. Approval and completion compare them with the versions recorded when the request was opened. Password or factor changes, email changes, account-wide session revocation and administrative role or status changes require a new review. Regenerating recovery codes cancels pending and approved requests in the same transaction and records `recovery.invalidated`. This covers first TOTP enrollment, which retains the current sign-in's credential version.

Both reviewers must differ from the requester and the account owner. Each must still be an active security administrator at completion. Approval checks the request's expiry on the final write and against the MongoDB primary clock immediately before submitting the transaction for commit. Completion also requires the waiting period to have elapsed at both checks. If a check fails, MongoDB rolls back the factor changes, reset link, notifications and success audit together. Runtime verification is pending.

Completing a reviewed recovery deletes the local password credential and sets the account field `recoveryEnrollmentRequiresPassword`. The reset link establishes a local password. Confirming the replacement TOTP factor with local password proof clears the field in the factor transaction and enables linked Google sign-in again. Ordinary password resets preserve enrolled factors.

Recovery request, approval and completion each check that the account's verified address is a valid SMTP mailbox and normalizes to its sign-in address. If either check fails, the operator receives HTTP 409 before the service changes any credentials or factors.

Password reset requests always return the same public response for existing and nonexistent addresses. Generate a random single-use token, bind it to purpose/account/current credential version, and expire it after fifteen minutes. Build links from configured origin, not the request Host header. GET renders a confirmation form; only an explicit POST consumes the token, so email link scanners cannot reset credentials. Reset revokes sessions/refresh grants and does not automatically sign the user in or bypass MFA. [OWASP reset guidance](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)

MongoDB supplies the issue time for invitations and action links. After recording account changes, revocations, the audit event and the notification, the transaction consumes the link only if its stored expiry still matches and lies in the future. Before asking MongoDB to commit, the API reads the primary clock once more. Reaching the deadline at that check rolls back the redemption and its effects. Reset also checks eligibility before password hashing and again inside the transaction. The credential suites cover expiry during notification and before commit, retained expired records and competing requests through two API processes. Runtime verification is pending.

## WebAuthn milestone

After the TOTP release, support WebAuthn as an additional second factor. Validate challenge, expected origin, RP ID, credential type, signature, ownership, and required user verification on the server. Store credential ID/public key, transports, counter, backup state, and enrollment evidence. Challenges are random, purpose-bound, browser-bound, expiring, and single-use.

New credentials record the origin, matched RP ID, user-verification result and attestation format returned by the registration verifier. The account API exposes the key's display and usage fields. Existing credentials keep their original records and go through the same signature and user-verification checks at sign-in.

MongoDB supplies the clock for the five-minute WebAuthn challenge lifetime. A sign-in challenge can expire earlier at the deadline of the browser binding, provider interaction or local MFA step. Issuance checks all three in the transaction that stores the challenge. A browser can request another challenge while an earlier one is pending. Registration options use the same transaction as sensitive-action authorization.

The API claims the challenge once before signature verification. It compares both the deadline at claim time and the current stored deadline at the final write and again before requesting commit. Expiry rolls back the credential insertion or counter update, session revocations, audit events and queued notification. The original claim stays consumed. Authentication also checks the account versions, public key and stored counter and preserves the verifier's zero-counter behavior. The subsequent interaction stage and its success audit commit together. Runtime verification is pending.

The application also compares the outer registration credential ID with the attested ID and, when present, the assertion `userHandle` with the registered account's encoded subject. Same-origin ceremonies accept omitted or false `crossOrigin`; cross-origin frames, malformed values and unexpected `topOrigin` are rejected. Backup eligibility is fixed at enrollment and included in the final credential update predicate; the backed-up state may change. The installed verifier alone does not enforce these application bindings. Synthetic HTTP cases now cover these guards and the real ES256 verifier, but remain unexecuted.

`KSSO_WEBAUTHN_ENABLED=false` disables registration and assertion verification, not the MFA requirement of an account with an enrolled key. Fresh password/Google login still enters the MFA stage. The provider's common MFA-policy check also considers active TOTP and registered security keys for SSO and final consent, regardless of the client's minimum assurance. A weaker existing SSO session cannot bypass that policy. An affected account must use an existing available factor or the restricted/manual recovery workflow; feature disablement does not authorize new-factor enrollment from a password-only interaction. Existing valid MFA assurance is not automatically revoked by this availability flag. The disabled-feature and key-lifecycle HTTP cases remain unexecuted.

Privileged users need a usable second factor after removing a factor. When WebAuthn is enabled, another registered key can serve as the replacement. When it is disabled, removing a security key requires an active TOTP factor, and the API refuses to remove the last usable TOTP. A rejected removal returns HTTP 409 (`factor_required`) and preserves the factors, recovery codes and current session.

Do not equate a synchronized passkey with a non-exportable hardware key. Do not blindly reject every zero signature counter; implement the selected library's counter semantics and explicit risk policy. `hwk` requires justified hardware-protection evidence, not merely successful WebAuthn. [WebAuthn Level 3](https://www.w3.org/TR/webauthn-3/)

Prefer a maintained verifier such as `@simplewebauthn/server` after checking its supported runtime and APIs. Passwordless login, attestation allowlists, and assurance classification for synchronized authenticators need separate decisions before enabling them.

## Cookies and CSRF

Production session cookies are Secure, HttpOnly, host-only, and SameSite=Lax for top-level code-flow redirects. The portal uses `__Host-k_sso_portal` with Path=/ and no Domain. Provider interaction/resume cookies may have narrower provider-managed paths; do not attach the `__Host-` prefix unless Path=/ is actually guaranteed. Test all cookie attributes and path behavior in the pinned library.

Apply synchronizer CSRF tokens to every cookie-authenticated mutation, including password entry, factor enrollment, recovery, consent, and administrative actions. Bind anonymous CSRF tokens to the pre-authentication browser transaction. Validate Origin against configured origin; if absent, apply a defined same-origin Referer fallback, otherwise reject browser mutation requests. Fetch Metadata can add defense in depth. SameSite is not the only defense. [OWASP CSRF guidance](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html)

OAuth token/revocation/introspection endpoints use their protocol authentication and content type, not a portal CSRF requirement. Keep this exemption limited to protocol endpoints. Do not use broad CORS or browser-cookie exemptions to make an integration test pass.

The provider also checks the source of the POST to `/oidc/session/end/confirm` before processing its session-bound form token. The logout and account-switch documents that submit this form use `Referrer-Policy: strict-origin` so the browser can identify the issuer without sending the page path or query. The confirmation redirect uses `no-referrer`. [Fetch Standard origin header](https://fetch.spec.whatwg.org/#append-a-request-origin-header)

## Abuse controls and authorization

Password reset requires an active account with a verified mailbox. Before queuing a link, the worker checks that the stored delivery address normalizes to the account's sign-in address. On submission, the API checks the same mailbox, the token's purpose and expiry, account versions and password policy before requesting an Argon2 slot. The password-change transaction repeats the token and account checks after hashing.

The account's `emailVerifiedAt` field must contain a single BSON date representable by JavaScript. Password login, OIDC grants, portal sessions and reviewed recovery apply this rule. A valid `email_verify` link can establish verification for an active account that still needs it.

A security administrator can request that link for an existing account after fresh password and MFA authentication. The API takes the recipient from the account, queues the email and records the administrator and target account in one transaction. New verification tokens carry the normalized address in their encrypted payload. Confirmation checks it against the current mailbox and records verification using MongoDB time. Older links retain their original account and version checks until expiry.

Invitations, new accounts and changes of email address require an ASCII mailbox accepted by the mail transport's address parser. The local part can contain up to 64 bytes. Each domain label can contain up to 63 bytes and must end in a letter or digit. Password login still recognizes previously stored identifiers. For an identifier that passes the older email format but cannot receive mail, the public password-reset endpoint counts the IP attempt and returns its usual HTTP 202 response without queuing a job. The import review flags a new account with an unusable mailbox as `invalid_email_address`.

Initial limits, to tune with load evidence: password login five failures per account/IP pair per fifteen minutes plus wider account/IP/global budgets; TOTP five attempts per challenge; reset requests three per account per hour and twenty per IP per hour. Use HMAC-derived tracker keys to avoid storing raw emails in counters. Avoid permanent account lockout that an attacker can trigger. Return generic errors and bounded retry hints.

All API processes choose fixed windows using the MongoDB primary's clock. A rate-limited response includes a `Retry-After` header with the seconds remaining in the exhausted window at admission, rounded up. If the API cannot obtain the time, it returns 503.

Password requests charge the global, IP and account budgets using one timestamp. The pair reservation reads the time again inside its transaction and charges one of five slots across all retained lookup-key versions. The pair count includes failures and in-flight attempts. Correct credentials return their own slot. Infrastructure or hash-queue errors before a credential rejection also attempt to return it. Refunds use the original bucket IDs. A process crash or unavailable refund leaves a charge until the window ends. The wider budgets count all attempts. Existing and unknown accounts follow the same reservation path before password verification.

Enforce limits before expensive hashing and across all API instances using shared MongoDB state. Cap request size, concurrent hashes, pending mail, and interaction creation. Fail closed for security-sensitive mutations when shared limiter storage is unavailable. Reserve separate operational access for diagnosis.

Hash concurrency and queue length remain bounded. `KSSO_HASH_QUEUE_TIMEOUT_SECONDS` additionally limits waiting for a hash slot (default five seconds, configurable from one to thirty). Timed-out waiters are removed and return 503 with a bounded retry hint. Slot handoff rechecks a monotonic deadline, skips expired waiters even if their timer was delayed, and releases the slot when none remain. A hash already running retains its slot until the native callback finishes; the queue timeout does not detach or cancel native work. Queue, failure-reservation, and rehash behavior have been reviewed in source only; capacity, timing, and concurrency evidence remain outstanding.

Roles are `user`, `support`, `client_admin`, and `security_admin`, with explicit permissions. Support can inspect sanitized status and initiate a recovery workflow; it cannot view secrets or bypass factors. Client administrators can manage approved clients, not assign security administrators. Removing the last active security administrator is prohibited. Critical role, factor-recovery, and key changes require fresh MFA and durable audit evidence.

Internal permissions come from global role assignments. After a status or role write, the same MongoDB transaction checks for a global security administrator whose account is active and has a verification timestamp. It queries the assignments and accounts together and stops at the first qualifying account. Concurrent administrative writes update a common record. A collision on the first insert of that record retries the entire transaction, including the permission and remaining-administrator checks. A rejected removal rolls back revocation and notification along with the role or status change.

Protected Nest routes record allowlisted authorization and sensitive-policy denials as `authorization.rejected`, including last-admin removal, missing permission/fresh MFA, invalid CSRF, and stale recovery review. The outer exception filter waits for this write after any service transaction has aborted, so rollback does not erase the rejection event. Actor attribution requires a successfully validated portal principal; otherwise the actor is anonymous. The target is the server-defined controller/handler name, and metadata contains only the fixed reason code. Request URLs, parameters, bodies, credentials, and arbitrary error messages are excluded. Audit failure returns a bounded 503 and a fixed operational log message. Public/protocol handlers retain their separate audit paths; this hook does not log every validation or infrastructure error. Explicit `mfa: true` access metadata is enforced in both the HTTP guard and transaction-bound authorization.

For portal mutations that require recent authentication, the API checks the proof against the MongoDB primary's clock when authorizing the action and again after staging the writes, immediately before returning the transaction callback to the driver. If the proof expires during the operation, the transaction rolls back the mutation, success audit and any queued notice. Each driver retry checks the proof for that attempt. The restricted recovery flow uses its own session deadline.

## Threat and control matrix

| Threat | Required defense | Test |
| --- | --- | --- |
| Credential stuffing/enumeration | Shared limits, generic responses, dummy password verification | Unknown/existing user failures have equivalent public behavior |
| Login CSRF or interaction theft | Browser binding, CSRF, interaction context integrity | Another browser cannot complete copied interaction URL |
| Redirect injection | Registered exact URI, no arbitrary next URL | Lookalike host, fragment, and unregistered port rejected |
| Factor bypass | Server state machine and client policy | Password-only result cannot complete MFA-required login |
| Token replay | Atomic consumption, family revocation, explicit expiration | Parallel requests produce at most one successful exchange |
| Database disclosure | Password hashing, selective encryption, external keys | Database dump lacks directly usable factor/client/session secrets |
| Privilege escalation | Permission guards and current account state | User/support cannot access admin operations |
| XSS on login origin | CSP, no third-party scripts, output escaping | Untrusted display names render as text; no secret browser storage |
| Recovery takeover | One-time secrets, restricted session, notifications | Email reset alone cannot reset MFA |

Set a restrictive production CSP, frame-ancestors 'none', no-referrer on credential/action pages, nosniff, and appropriate TLS/HSTS policy. Do not include analytics, chat widgets, or external scripts on authentication pages. Log only redacted event metadata, never authorization headers, cookies, passwords, authorization codes, OTPs, or full reset URLs.
