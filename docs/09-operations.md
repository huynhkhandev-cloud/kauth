# Operations and production deployment plan

This is an implementation/runbook specification. No infrastructure was provisioned or deployed as part of the documentation task. Implemented operator workflows and their execution limits are tracked in [13](13-operator-commands.md) and [15](15-key-rotation-workflows.md).

## Runtime topology

Run at least two Nest API instances behind an HTTPS reverse proxy for production, a MongoDB replica set, protected shared key material, and a mail worker. Static Vite output is served on the same public origin. Shared MongoDB persistence must make sticky sessions unnecessary. An API process restart must not reset rate limits, provider keys, or login state.

Mail processing has a dedicated source entry point and is not started by the API. Worker startup, graceful shutdown, retry bounds, and queue monitoring are described in [16](16-mail-worker-operations.md). No worker process or delivery has been executed by the agent.

The proxy routes `/oidc/*`, interaction subroutes, and `/api/v1/*` before the SPA fallback. A provider or API 404 must not become HTML with status 200. Preserve the documented issuer prefix; strip it only at the provider's intended mount boundary. Forward scheme/host information only from trusted infrastructure, and restrict public Host values to the configured origin.

Terminate TLS at a controlled proxy, encrypt traffic to MongoDB, keep the database private, and restrict internal administration access. Serve no directory listings or private key files. Build the frontend once per environment or use a public runtime-config endpoint with an explicit field allowlist.

## Dependency and release management

Pin the tested dependency graph in lockfiles and record Node, Nest, Express, provider, MongoDB driver, and browser test versions. Review security advisories and provider release notes before upgrades. Re-run protocol, persistence, cookie, and concurrency tests after provider/HTTP/database dependency changes. No unverified floating `latest` image belongs in production.

Use separate identities for runtime, migrations, backup, and administration. Run database migrations as a controlled release step, not from every API replica simultaneously. Use backward-compatible schema changes for rolling releases. A release manifest records source revision, migration versions, key IDs, configuration version, and test evidence, without secrets.

### Release manifest

For each release candidate, record the following in the release record. Attach evidence for the same revision, configuration and target environment. Mark a check as pending until its result is available.

| Field | Value to record |
| --- | --- |
| Source and artifact | Source revision, API and worker artifact digests, target environment and release time in UTC when known. |
| Dependency versions | Lockfile revision and the Node, Nest, Express, OIDC provider, MongoDB driver and browser versions used for the acceptance run. |
| Database migrations | Target database identifier, migration IDs and states, catalog readiness and the timestamp of the `db:status` observation. [Operator commands](13-operator-commands.md) |
| Keys and configuration | Deployment configuration version, active signing `kid` and published IDs reported by each API replica, and protected-store version identifiers for the loaded cookie, encryption, lookup and client secrets. Record identifiers only. |
| Acceptance | Per-case result, suite version, environment and evidence reference for the [acceptance matrix and release gates](10-implementation-and-acceptance.md#release-evidence-checklist). Record outstanding checks and any reviewed exclusions. |
| Operator decision | Decision, owner, UTC timestamp and references to the release approval and rollback procedure. |

## Signing key rotation

Proposed routine interval: ninety days, with immediate incident-driven rotation when needed.

1. Generate a new private signing key and unique `kid` in protected operator-controlled storage.
2. Make the new public key available in JWKS before using it, while retaining old public keys.
3. Confirm every API replica and relevant client can see the intended key set.
4. Switch new signatures to the new key using the pinned provider's tested key-selection/reload mechanism. Do not assume array order alone determines the active signer.
5. Retain old public keys for at least the longest signed-token lifetime plus clock tolerance and client/JWKS cache lifetime. If logout hints use older ID Tokens, include the intended logout validation window in that calculation.
6. Remove retired signing capability once issuance has stopped; remove public verification keys only after the overlap criteria are met.

Public JWKS must never contain private RSA parameters or symmetric keys. Cache public metadata/JWKS for a bounded period; credential and token responses remain `no-store`. An unknown `kid` can cause a controlled refresh, not unbounded remote fetching on every attacker-supplied token.

Emergency key removal may deliberately invalidate outstanding signed tokens. Communicate the scope to relying-party operators and force reauthentication as needed. Clearing keys alone does not revoke independent application sessions.

## Other key and secret rotation

Cookie signing keys use a tested overlap window so old cookies can be validated while new cookies use the new key. Retire old keys only after the maximum session lifetime or deliberately sign users out.

Encryption keyrings have an active write key and readable historical keys. Re-encrypt TOTP/client/BFF-token records in batches with audit, version checks, and backup recovery verification. Do not destroy a key still needed by live data or retained backups. Lookup-HMAC keys need dual lookup or a controlled digest migration; an unplanned change invalidates identifiers.

Client-secret rotation is a client-specific cutover. Do not promise simultaneous old/new secrets unless the selected provider supports it and tests demonstrate behavior. The initial fallback is a maintenance cutover or a temporary separately registered client with explicitly controlled identity/grant consequences. Invalidate all replicas' client caches and verify the old secret stops working.

## Sessions, revocation, and availability

The portal's “sign out everywhere” action invalidates the account's K-SSO sessions and grants across devices. A provider logout form applies to the current browser's SSO session and its associated applications. Each relying party controls its own local session and should check revocation/current account policy as agreed or enforce a documented maximum local-session lifetime. The current provider configuration disables back-channel logout. [Portal API](05-nestjs-backend.md#public-account-actions-and-portal-bff) and [RP integration](02-oidc-and-client-integration.md#tokens-consent-and-logout)

Opaque access tokens are checked online where required, so database and provider availability affect authorization availability. During a MongoDB outage, fail closed for new sign-ins, refresh, account actions, and portal authorization. Existing independently validated RP sessions follow their documented policy. Never switch to an in-memory token store or bypass MFA to restore availability.

Use graceful shutdown, bounded request timeouts, and backpressure. Retry only operations whose semantics permit it. An interrupted single-use credential exchange can require a new login; automatically accepting the same consumed code is not an availability mechanism.

When shutdown begins, the Nest HTTP adapter returns 503 with `Connection: close` for new requests, including readiness probes. This transport response precedes the protocol and application handlers. Requests already in progress can finish before Nest closes the MongoDB connection.

A public readiness probe shares any check already in progress on that API replica. Every check asks MongoDB to identify its writable replica-set primary with `hello` and reads the restore state from that primary, including during the five-second dependency cache window. On a cold cache, it also validates migration history, each required collection and index, signing keys, provider initialization and the configured portal client. It reads the restore state again before reporting success. All its database reads share a ten-second cancellation deadline. A failed check returns 503 and the next probe retries. Liveness remains independent of MongoDB.

## Backups and recovery

Initial targets to validate with the operator: recovery point objective fifteen minutes and recovery time objective four hours. These are proposed targets, not demonstrated guarantees. Back up MongoDB, versioned configuration, and key material through separately protected channels. Set retention and access policy for identity data and exports.

Quarterly, restore into an isolated environment and verify user lookup, password validation using test users, TOTP decryption, client-secret decryption, provider storage, and administrative access. Prevent the restored environment from delivering real email or accepting production issuer traffic.

The isolated archive drill saves the fixture database and matching keys, then resets an administrator's password through the API. The fixture retains the updated credential separately while simulating loss of the database credential, enrolled factor and a unique index. After restoring the dump, it checks the catalog, invalidates authorization state and reconciles the password change before releasing maintenance. A replacement API checks the old password, the consumed reset link, the pending invitation and their queued messages. It then exercises sign-in with the updated password and MFA under each factor policy. The drill uses MongoDB Database Tools with a private URI configuration file and a gzip archive. Execution against the fixture and a rehearsal with the deployment's backup media are pending. [MongoDB dump options](https://www.mongodb.com/docs/database-tools/mongodump/) and [MongoDB restore options](https://www.mongodb.com/docs/database-tools/mongorestore/).

A database restore can resurrect old sessions or consumed tokens. Treat authentication state as unsafe after restore: invalidate restored provider/portal sessions, action tokens, and refresh families; preserve/reconcile account suspensions and credential changes since the backup. Re-enroll factors if their key/state integrity cannot be proven. Recovery completion requires evidence, not just a successful database restore command.

The source operator now separates `auth:restore-start`, bounded `auth:invalidate-after-restore` pages, and `auth:restore-complete`. The maintenance record blocks runtime until the pages and external reconciliation are complete. Follow the [operator restore procedure](13-operator-commands.md#restore-invalidation); no restore rehearsal or successful production recovery is established by this implementation.

## Reviewed factor recovery

Use this workflow when the owner cannot recover with a password and recovery code. Verify identity through the organization's approved process before initiating it; an email reply alone is insufficient. Store sensitive evidence in the restricted case system and send only its reference to K-SSO.

1. A support operator or security administrator with fresh password and MFA submits `POST /api/v1/internal/users/:id/recovery` with `{ "evidenceReference": "restricted-case-reference" }`. The requester must differ from the account owner. Record the returned request ID; only one unexpired pending/approved request is permitted for the account. The owner notification is queued transactionally.
2. Two distinct active security administrators independently review the evidence and each submit an empty JSON object to `POST /api/v1/internal/recoveries/:id/approvals`. Neither reviewer may be the requester or the account owner. A repeated approval cannot count twice; support permission alone cannot approve. The second approval queues a notification and sets a new 24-hour waiting period.
3. Wait until the `notBefore` returned by the second approval. MongoDB sets that timestamp to 24 hours after the approval write. The request expires seven days after creation, even if the delay would finish later. During that time an authorized support/security operator can cancel with `DELETE /api/v1/internal/recoveries/:id` and an empty JSON body. Cancellation preserves the owner's existing factors and sessions. Never backdate operational records or copy approvals to bypass the delay.
4. After the delay, a security administrator other than the account owner submits an empty JSON object to `POST /api/v1/internal/recoveries/:id/complete`. Fresh password/MFA, both reviewers' current active security-admin status, the target's original credential/session versions, expiry and delay are rechecked. One of the reviewers may perform completion. Completion removes the old password credential, revokes factors, recovery codes, sessions and grants, and queues the reset link and owner notification in one transaction.
5. The owner uses the separately delivered single-use reset link, signs in with the new password, and enrolls/proves a new authenticator before completing sign-in. A linked Google identity becomes available for sign-in again once the owner confirms the replacement authenticator. If the link expires, the owner can request a fresh one from the password reset page. Confirm delivery through the authorized mail-worker procedure; an accepted recovery API response alone does not prove that email reached the owner.

The reset link belongs to the account ID in the approved request and uses its post-recovery credential and session versions. The `account.password_reset_requested` event records the completing administrator as the actor and the recovered account as the target. A public forgot-password request records an anonymous actor.

Pending/approved requests are tied to the target's credential and session versions. A `recovery_changed` response requires cancelling the request and restarting independent review; legacy requests without versions follow the same rule. Recovery-code regeneration, including initial TOTP enrollment, instead cancels such requests transactionally and emits `recovery.invalidated`. Do not backfill old request versions. If completion rejects an inactive reviewer or a reviewer who lost the required role, cancel and arrange a new independent review. `GET /api/v1/internal/recoveries` is a permission-protected, paginated work list, not proof that the human evidence review occurred.

The API checks the stored case reference, requester, target and approval list again before each approval and completion. If a stored review is incomplete or its participants overlap, approval returns `409 review_expired` and completion returns `409 recovery_unavailable`. Cancel the affected request and open a new case using the usual independent review process.

The local manual-recovery HTTP source exercises these route boundaries using synthetic operator sessions and evidence references. It simulates eligible waiting periods only in its isolated test database. It has not been executed and does not establish a real identity review, elapsed-day rehearsal, email delivery or production recovery.

## Monitoring and audit

Collect request rate/error/latency, authorization completion rate, token errors, MFA failures, recovery use, refresh reuse, account/client changes, DB pool pressure, replication health, clock skew, mail queue age/failure, hash-worker saturation, and signing-key expiry/rotation status.

`GET /api/v1/internal/metrics` serves Prometheus text to portal sessions with `audit:read`. Each API process maintains its own HTTP, password-hash, pool and security counters. Use per-process rates before aggregating across replicas. A transactional security event increments its counter after the driver confirms commit. A process exit between commit and observation can lose a metric increment. The audit collection supplies the durable history.

| Measurement | Interpretation |
| --- | --- |
| `ksso_oidc_authorization_requests_total`, `ksso_oidc_authorization_completions_total` | The first counts initial GET and HEAD requests reaching the provider’s authorization endpoint, including rejected requests. Resuming an interaction does not increment it again. The second counts finished HTTP callbacks carrying an authorization code, including silent SSO and form POST. A HEAD response can return a code through a redirect header. To estimate the completion fraction, divide the sum of completion rates across API replicas by the sum of initial request rates over a window longer than a typical login. The callback and the initial request can occur on different replicas or in different windows. |
| `ksso_oidc_token_responses_total{outcome="success"}`, `ksso_oidc_token_responses_total{outcome="failure"}` | Finished responses to POST requests reaching the provider’s token endpoint. A 2xx response counts as success. The failure fraction uses failed responses divided by all token responses. Introspection and revocation use separate endpoints. |
| `ksso_password_hash_active`, `ksso_password_hash_queued`, their concurrency and queue limits | Compare current native hash work and waiting requests with the configured per-process limits. The rejection counter distinguishes a full queue from an expired waiter. |
| `ksso_password_hash_operations_total`, `ksso_password_hash_execution_seconds_total`, `ksso_password_hash_failures_total` | Divide the rate of execution seconds by the rate of completed operations for mean time per admitted derivation. The interval includes Node worker scheduling and ends on completion. Hashing, verification and dummy verification all contribute. A password mismatch completes a derivation successfully. Native errors increment the failure count. Queue rejections never acquire a slot. |
| `ksso_process_resident_memory_bytes`, `ksso_process_peak_resident_memory_bytes` | Current RSS at scrape time and the highest RSS recorded over the API process lifetime, in bytes. Both include the full process. Inspect each replica against its own memory budget. |
| `ksso_mongodb_pool_checkouts_total`, `ksso_mongodb_pool_checkout_wait_seconds_total`, `ksso_mongodb_pool_checkout_timeouts_total` | Checkout attempts include successes and failures. Divide the rate of accumulated wait seconds by the rate of completed checkout attempts for the mean checkout time. |
| `ksso_mongodb_primary_probe_success`, `ksso_mongodb_primary_clock_offset_seconds`, `ksso_mongodb_primary_round_trip_seconds` | An authenticated scrape requests a replica-set primary hello. The signed offset estimates database time minus API time at the midpoint of the request. Interpret it alongside round-trip time. Monitor host clock synchronization independently. |
| `ksso_mongodb_majority_commit_gap_seconds` | When the primary reports both write dates, their difference measures the time between its latest majority-committed write and its latest write. Monitor individual replica lag and election history at the database. |
| `ksso_mail_jobs_pending`, `ksso_mail_jobs_dead`, `ksso_mail_oldest_pending_age_seconds`, pending grant audit count and age | These gauges describe shared, retained queue records. Pending mail includes leased jobs. Use a single replica's sample or a maximum across replicas. |
| `ksso_mail_jobs_awaiting_retry`, `ksso_mail_jobs_expired_leases` | The first counts pending mail after an attempt. The second counts processing jobs whose leases have expired on the database clock. Both are subsets of pending mail. [Worker operations](16-mail-worker-operations.md#shutdown-and-observation) |
| `ksso_refresh_reuse_revocations_total` | Counts published revocation audit events attributed to refresh reuse. Repeated rejections of the same revoked family can share one event. |
| Published signing key count, activation timestamp and earliest retirement timestamp | Optional timestamps come from the loaded keyring. The retirement timestamp is the earliest scheduled review point for an inactive key. Final issuance and overlap checks still apply. |

On a successful HTTP scrape, `ksso_queue_probe_success` is 1 when both queue reads succeed. If one read fails, its gauges are absent and the scrape still includes the other queue's measurements. A zero pending count means the corresponding queue was read successfully. The protected JSON health endpoint requires both queues and returns HTTP 503 when either read fails.

Overlapping metrics and internal health requests on one API replica share the two queue reads and their two-second deadline. The next request after completion samples both queues again. The primary probe has its own 1.5-second deadline and reports `ksso_mongodb_primary_probe_success`. Track HTTP scrape failures alongside these signals because an authorization or database outage can prevent the scrape itself. The application connection allows five seconds to check out a socket from its pool.

Do not use raw emails, subjects, client secrets, authorization codes, URLs containing tokens, or arbitrary error text as metric labels. Audit records can reference internal IDs under restricted access. Redact headers, cookies, request bodies, and query parameters at proxy and application layers.

Protected-route denials use `authorization.rejected` with a bounded reason code and controller/handler target. They are written outside the aborted mutation transaction and awaited before the error response. An unavailable audit store changes the response to a sanitized 503; the only accompanying application log is a fixed persistence-failure message. Public and protocol audit paths remain separate. Monitoring should distinguish these operational failures from ordinary permission denials; a 503 does not establish that a denial event was durably stored.

When the Google token endpoint rejects the application's client authentication, the browser receives HTTP 503 with `google_unavailable`. The protected `authentication.google_failed` event records `metadata.reason` as `google_client_authentication`. Check that `KSSO_GOOGLE_CLIENT_ID` and `KSSO_GOOGLE_CLIENT_SECRET` belong to the same enabled Google Web application, including after a secret rotation. After correcting the configuration on the API, start a fresh Google sign-in.

After Google verifies an identity, a local account or signup policy can still deny sign-in. The callback records `authentication.google_failed` after the account transaction rolls back. The event uses an anonymous actor and includes the method `login` and the local reason code, such as `google_link_required` for an email collision. When concurrent signups collide, the callback reads the committed account mapping before deciding whether to record a denial.

For an explicit link, use the callback's request ID to find `authentication.google_failed` with `metadata.method` set to `link`. The actor is the local account whose portal session matched the linking request. A conflict with an existing mapping records `google_link_conflict`. If the session, proof or callback expires during linking, the event carries the corresponding local denial code. The event identifies the attempt without including the Google subject, address or another account's ID.

Proposed alerts: sustained login failure increase over baseline, any refresh reuse spike, critical administrative change, readiness failure, mail queue age over five minutes, clock drift over five seconds, or backup/restore validation failure. Tune noisy alerts based on measured traffic without disabling security-event capture.

### Password capacity measurement

The OPS-05 fixture uses two independent loopback API processes and one disposable MongoDB replica set database. The shared-limit check charges the same synthetic account across both processes and verifies that both deny a correct password after the fifth failure in one window. The timed workload uses eight independent accounts and eight concurrent request streams. Each stream submits eight prepared password interactions to its assigned API. Timing starts at password submission and ends when the HTTP response arrives. Consent, token issuance and interaction preparation fall outside this interval.

The dedicated `npm run test:capacity` entry point uses the [test database configuration](../api/test/README.md). Record the following deployment targets before an authorized measurement. The harness reads them from its environment.

| Variable | Acceptance threshold |
| --- | --- |
| `KSSO_TEST_CAPACITY_MAX_P95_MS` | Maximum 95th percentile latency in milliseconds over all 64 attempts, including errors. |
| `KSSO_TEST_CAPACITY_MAX_ERROR_FRACTION` | Maximum fraction of attempts that time out, fail in transit or fail to reach consent. Zero requires every attempt to succeed. |
| `KSSO_TEST_CAPACITY_MIN_SUCCESS_RPS` | Minimum successful password responses per second across both processes. |
| `KSSO_TEST_CAPACITY_MAX_PEAK_MIB` | Maximum process-lifetime peak RSS in MiB for each replica, including startup and its source loader. |

The runner emits one JSON measurement with the thresholds, Node version, concurrency, p95, throughput, error fraction and per-process hash and memory measurements. Retain the output with the CPU and memory limits, database topology and runtime configuration used. This bounded workload establishes a reproducible sample for that environment. Sustained traffic and production infrastructure require separate measurements.

Inspect `grantRevocationAudit.pending` and `oldestAgeSeconds` on `GET /api/v1/internal/health` if protocol revocations report an audit delivery failure. A committed denial remains effective during delivery retries. Each API replica polls every 30 seconds and claims up to 50 events for publication per batch. The queue and the published event share the original retention deadline. If the oldest pending age keeps increasing, check API and MongoDB availability and the fixed audit delivery error in API logs. Delivery resumes from the durable queue when storage recovers.

The API calculates each audit event's retention deadline from MongoDB time and the configured retention period. The pending revocation queue, its health gauge, the internal audit API and the operator export use the same database-time cutoff. Delayed publication preserves the event ID, timestamp and original deadline.

During API shutdown, the revocation audit poll cancels its queue and restore-state reads. If publication has already started, shutdown waits for that transaction to finish. Other pending events stay in MongoDB for a serving replica to publish.

The operator can archive retained events with the same bounded field projection as the internal audit API. Complete every page of the selected window, save the cursor only after a successful write, and reconcile the window again after delayed publication. See the [audit archive procedure](13-operator-commands.md#audit-archive).

Proposed initial audit retention is ninety days searchable, with a separately approved archive period. Keep audit access restricted and export through an append-only sink. MongoDB records alone are not proof against a database administrator rewriting history. Never claim tamper-proof logs without an implemented integrity mechanism.

## Incident response

| Incident | Immediate action | Recovery evidence |
| --- | --- | --- |
| Stolen refresh token | Revoke family, invalidate affected sessions, investigate reuse | Old and concurrent child tokens rejected |
| Password compromise | Suspend or reset credentials, revoke sessions/grants, preserve audit | Fresh authentication and owner notification |
| TOTP encryption key compromise | Restrict access, rotate key, assess affected factors and re-enroll | No unreviewed trust in old factors |
| Signing key compromise | Stop signing with key, publish replacement, coordinate rejection and reauthentication | All replicas/clients use intended trusted keys |
| Client secret compromise | Disable/rotate client, revoke relevant grants, invalidate caches | Old secret rejected on every replica |
| Database compromise/restore | Isolate, recover trusted state, revoke restored authentication state | Suspension/revocation reconciliation and restore drill |

Document contact ownership for infrastructure, identity service, and each relying application before launch. Keep operational access separate from ordinary browser login, with MFA and audited break-glass procedures. An outage runbook must never require knowing a user's password or OTP.
