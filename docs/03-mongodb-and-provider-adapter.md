# MongoDB persistence and provider adapter

## Connection and ownership

Load MongoDB configuration from the existing `api/.env` names; see [07](07-configuration-and-local-development.md). Use `@nestjs/mongoose` for domain schemas and reuse its connection for provider collections. Never create a connection per request or per adapter model. First-party Nest integration supports schema registration and injectable connections. [Nest MongoDB integration](https://docs.nestjs.com/data/mongodb)

Use a dedicated database and least-privilege runtime account. A separate migration identity creates indexes and applies schema migrations. Require a replica set for the multi-document transactions used by reset, invitations, revocation, and audit/outbox writes. Standalone MongoDB does not support these transactions. [Transaction deployment requirements](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/)

The API, mail worker and operator discover the replica-set primary and use it for reads, including checks outside transactions. Their connection URIs must omit `readPreference` or set it to `primary`. Omit `directConnection` or set it to `false` so the driver can select the new primary after an election.

Dates below are BSON dates; token `iat`, `exp`, `auth_time`, and provider `consumed` timestamps use their documented numeric format. `expiresAt` is a semantic deadline; `purgeAt` is a cleanup deadline that can be later to preserve replay evidence. Treat missing deadlines according to the model, never as an implicit authorization grant.

## Domain collections

| Collection | Important fields | Indexes and invariants |
| --- | --- | --- |
| `users` | `_id`, `subject`, `emailNormalized`, original email, `emailVerifiedAt`, `status`, `credentialVersion`, `sessionVersion`, `requireMfaEnrollment`, `recoveryEnrollmentRequiresPassword`, timestamps | Unique `subject` and `emailNormalized`; status is invited/active/suspended/deleted; no TTL |
| `password_credentials` | `userId`, algorithm/hash, hash parameters, `changedAt` | Unique `userId`; only password service can read hashes |
| `mfa_factors` | `userId`, type, pending/active/revoked status, encrypted TOTP secret/key version, `lastAcceptedStep`, timestamps | User/status index; at most one active TOTP factor; pending-only TTL on `expiresAt`, revoked-only TTL 24 hours after `updatedAt`; no TTL for active factors |
| `recovery_codes` | `userId`, `setId`, code digest, `usedAt`, `createdAt` | Unique code digest; atomic unused-to-used transition |
| `recovery_requests` | Target user and credential/session versions, requester, independent reviewers, evidence reference, status, waiting period and expiry | Account-version guards at creation/review/completion; expiry repeated on the final review/completion write; old requests without versions require cancellation and restart |
| `action_tokens` | digest, purpose, user, credential version, `expiresAt`, `consumedAt`, `purgeAt` | Unique digest; TTL on `purgeAt`; purpose and expiry required on lookup |
| `invitations` | token digest, normalized email, assigned initial roles, inviter, expiry, acceptance status | Unique digest; one pending invitation per normalized address; roles never accepted from browser |
| `portal_login_transactions` | opaque ID digest, state/nonce/verifier encrypted as needed, browser binding, return-path key, expiry, claim/completion timestamps | Unique ID; TTL; claim before exchange, then mark unexpired completion atomically with session creation |
| `portal_sessions` | ID digest, user, provider `sid`, grant links, encrypted server tokens, CSRF binding, assurance, versions, last activity, absolute expiry | Unique digest, user/status, provider sid and grant-link indexes, plus TTL cleanup |
| `authentication_transactions` | Interaction UID digest, provider object ID, browser binding, proposed user, completed factors, context hash, attempts, version, deadline | Unique UID digest, TTL and versioned state changes. The provider interaction records the local transaction ID on first open. |
| `client_policies` | client ID, display name, status, approved scopes/resources, MFA/consent policy, policy version | Unique client ID; no TTL; no separate contradictory copy of provider metadata |
| `role_assignments` | user ID, role, scope, assigned by, timestamps | Unique user/role/scope; administrator permissions enforced on server |
| `audit_events` | event ID, time, actor, target, action, outcome, request ID, bounded network metadata | Time and actor/time indexes; no credentials or request bodies |
| `grant_revocation_outbox` | Prepared grant revocation audit event, original event time, request ID and retention deadline | Primary key is the audit event ID. Ordered delivery index on `at, _id` and TTL on `purgeAt`. |
| `mail_outbox` | event ID, type, recipient reference, encrypted payload, attempt count, next attempt, lease, status, `purgeAt` | Unique event ID; status/next-attempt index; TTL after retention |
| `rate_limit_buckets` | HMAC tracker, window start, counter, `expiresAt`, `purgeAt` | Unique tracker/window; atomic request increments; password-pair reservations/refunds transactional across retained keys; TTL for cleanup only |
| `external_identities` | old issuer, old subject, new user ID, source and review evidence | Unique issuer/subject; no automatic email-only linking |
| `revoked_grants` | grant ID digest, reason, time, optional audit event ID, `purgeAt` | Unique grant digest; retain through all child-token deadlines |

Normalize login addresses consistently at enrollment and sign-in. Proposed policy trims surrounding whitespace and treats addresses case-insensitively, without stripping dots or plus suffixes. Preserve the original display form. Detect normalization collisions during import instead of merging accounts.

## Provider storage

Store provider models in `oidc_objects`. A document contains `kind`, `idDigest`, encrypted versioned payload, searchable references (`grantIdDigest`, `accountId`, session UID digest where needed), numeric consumed time, `expiresAt`, and `purgeAt`. Encryption must preserve the provider payload exactly on round-trip; it is not a schema to prune to only known token fields.

Use a keyed digest for lookup identifiers and never store browser bearer values in logs. A model-qualified identifier prevents collisions between `Session`, `Client`, and token objects. Separate index metadata from encrypted payload. On reads, overlay authoritative consumed/revoked state so an old payload cannot resurrect an unused token.

The provider changes a session's cookie ID while retaining its UID during certain authorization and logout flows. The adapter retires the old ID and releases its unique UID index entry in one write. Only a request that retires the live ID can continue the provider's rotation. Repeating an ordinary destroy is safe. Saving the replacement is a subsequent provider operation. If it fails, the browser may need to sign in again. The old ID stays unusable. An optional boolean on the Session row records when the provider itself created an account-switch return, keeping its encrypted protocol payload intact.

Time-limited provider objects require a future `expiresAt` on lookup and update. A stale save cannot extend a retained row whose deadline has passed or is missing. The adapter handles persistent client metadata in the client policy collection.

An interaction stores its client ID and policy version alongside its sealed provider payload. After approval, its grant lookup index references the grant selected in the consent result. This matters when a new login selects another account for the same RP. The original login context can contain the preceding account's grant. A resume requires a live approved grant for the selected account and client. The adapter also checks the sealed result for older completed interactions that lack a grant lookup index.

Required indexes:

| Index | Options |
| --- | --- |
| `{ kind: 1, idDigest: 1 }` | Unique |
| `{ grantIdDigest: 1, kind: 1 }` | Revocation lookup |
| `{ accountId: 1, kind: 1 }` | Account-wide revocation |
| `{ kind: 1, uidDigest: 1 }` | Partial unique index for records with a session UID digest |
| `{ kind: 1, userCodeDigest: 1 }` | Partial unique if device flow is later enabled |
| `{ purgeAt: 1 }` | Single-field TTL with `expireAfterSeconds: 0` |

Persistent `Client` records have no TTL. Retention for consumed refresh objects lasts through the family's maximum lifetime so replay detection survives rotation. MongoDB TTL deletion is asynchronous, so all authorization reads must check expiration explicitly. [TTL behavior](https://www.mongodb.com/docs/manual/core/index-ttl/)

## Adapter contract

For a refresh token, `expiresAt` limits use and `purgeAt` records the family's outer deadline. The initial window starts no later than issuance on the primary. Rotation reads the consumed predecessor in the replacement's transaction. An older record missing `purgeAt` supplies its known `expiresAt` as a conservative ceiling. The final grant write checks database time again so delay after sampling the clock can roll back an expired credential insert or consumption.

When saving a Grant, the adapter uses the earliest of the provider's absolute `exp`, its remaining lifetime measured from database time, and the original grant deadline. Earlier versions could store a later database deadline than the expiry inside the encrypted grant. Grant reads, linked-application lists, full portal sessions and credentials issued under the grant honor the earlier date. A consent update preserves that date. If the payload has no `exp`, the stored database deadline governs. Issuance and consumption recheck the effective deadline in the final grant write.

Implement the exact interface of the pinned provider version. The following operation names are from the upstream adapter template; re-check them when selecting a release. [Adapter template](https://raw.githubusercontent.com/panva/node-oidc-provider/main/example/my_adapter.js)

| Operation | K-SSO behavior |
| --- | --- |
| `upsert(id, payload, expiresIn)` | Persist complete payload and deadlines; preserve concurrent consumption and revocation metadata; never reset consumed state on an ordinary update |
| `find(id)` | Return reconstructed payload or no result; enforce model expiry and grant/account revocation; retain consumed state when returning a retained record |
| `findByUid(uid)` | Resolve a live session through indexed UID |
| `findByUserCode(code)` | Resolve only if the corresponding feature is enabled; do not enable a flow just because this method exists |
| `consume(id)` | Atomically claim an unconsumed live record; reject on failure, not a false return value |
| `destroy(id)` | Idempotently invalidate/remove the object, preserving replay evidence separately when required |
| `revokeByGrantId(grantId)` | Invalidate all applicable records; combine with a grant tombstone so concurrent writes cannot restore validity |

`ReplayDetection` inserts must reject a duplicate still-live key; a generic overwrite-style upsert is incorrect. `consume` must reject its promise on a lost race because a false return value is not a veto. [Provider adapter guidance](https://raw.githubusercontent.com/panva/node-oidc-provider/main/docs/README.md#adapter)

Replay registration takes a write lock on one of 256 rows in `system_state` before reading the marker under every retained HMAC key. The identifier selects the same lock on every replica during a key cutover. The lock contains a bucket number, version and update time. The marker in `oidc_objects` holds the keyed identifier and encrypted payload. A live marker or one with a missing deadline blocks registration. Once all matching markers have expired, the same transaction writes one marker under the active key and removes any expired duplicates. TTL cleanup can run later.

The lock records MongoDB's current time for comparing existing marker deadlines. A new marker uses the provider payload's absolute `exp` for both `expiresAt` and `purgeAt`. When an adapter caller supplies only a relative lifetime, the API calculates the deadline once from the primary's clock and retains it through transaction retries. The final read checks that the marker is still live before the transaction returns.

## Concurrency and failure semantics

A single-document conditional write is the primitive for one-time operations. Filter on the expected current state, not only `_id`. [MongoDB atomicity](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/)

A snapshot read alone is insufficient when a transaction must serialize against a concurrent revocation. The guard must actually modify the relevant document; writing an unchanged value is not a substitute. MongoDB documents acquiring a write lock through an update that changes the document. [Transaction stale reads and write locks](https://www.mongodb.com/docs/manual/core/transactions-production-consideration/#in-progress-transactions-and-stale-reads)

K-SSO's transactional account, portal-session, grant, and client-policy guards increment an internal `writeVersion` and require exactly one modified document. Timestamp maintenance remains separate from this counter. Portal authorization also repeats absolute and idle expiry predicates at the guarded write. Google callbacks and reviewed identity-import links use the same counter rule; their identity/status/version predicates remain required. The optional field initializes on the first guard write, so this change requires no new index or backfill and leaves credential, session, and client-policy versions unchanged. Equal-timestamp, stale-snapshot, concurrent-revocation, and rollback behavior still require execution against separate processes sharing MongoDB.

For a token consumption, the predicate includes model, digest, unconsumed state, and a live deadline. Exactly one writer can set `consumedAt`; zero modified records becomes the provider's appropriate rejection. A lost refresh race also triggers family revocation according to policy. Returning success from the adapter after a failed update would allow duplicate issuance.

A consumed timestamp alone is insufficient for complete family revocation:

1. Write a durable grant tombstone and invalidate its grant record.
2. Reject reads/introspection and new uses of any token associated with that tombstone.
3. Make token persistence and lookup honor the tombstone even if another request was already issuing a child token.
4. Clean up child records asynchronously; cleanup is not the enforcement mechanism.

The adapter checks denial markers across retained lookup keys. A code, access token or refresh token must match its live parent grant on account ID, client ID and both authorization versions. The account and client on a saved grant are immutable. A legacy grant missing either version requires a new authorization.

Issuance and consumption update the credential, the active client policy at that version, and the parent grant in one transaction. Grant revocation conflicts on the parent. Secret rotation, policy edits and disabling the client conflict on the policy record. The final grant write checks the credential and grant deadlines against database time. Child records retain their individual TTLs so refresh replay evidence survives through its retention deadline.

A request may have received a token just before a family was revoked. An opaque access-token check must reject it afterward. An already issued signed ID Token and an independent RP cookie cannot be erased from a remote client; their handling is part of the relying-party session policy.

Provider hooks and error mapping must be verified against the pinned release. Avoid replacing the protocol engine's grant handler with an unreviewed custom flow. Run parallel code exchange and refresh tests against **two API processes sharing MongoDB**, including late writes and process failure between consume and response. Failure after consumption can require a fresh login; it must never permit reuse to recover availability.

## Transactions and security events

Password reset atomically consumes the action token, changes credentials/version, invalidates portal authorization state, and appends audit/outbox records. User suspension changes account status and revocation version before returning success. Every fresh token issuance, refresh, interaction completion, and portal authorization checks current account status/version. Cache these only with an explicit invalidation strategy and tested maximum delay.

Interaction consent completion now uses one transaction for the provider grant's scopes/claims, `authentication.completed` audit, and the final interaction transition. The adapter's scoped `withGrantTransaction` bridge passes that transaction to the provider's existing `Grant.find/save` persistence calls, including dependent account/client/tombstone reads. It requires an active transaction, rejects nested scopes and non-Grant operations, and does not wrap token consumption or revocation. Account and client-policy write guards serialize approval against policy/revocation changes. A transaction retry creates or reloads the provider Grant object again; it does not reuse a mutated object from an aborted attempt. Provider resume/cookie work occurs after commit. This boundary and its rollback/concurrency behavior still need execution evidence.

Transactions retry transient conflicts with bounded retries. Do not send email inside a transaction that may retry. Commit an outbox entry, then send it with an idempotency key. Store reset links encrypted in the outbox because the worker needs to deliver their raw token, even though `action_tokens` stores only a digest.

The application checks a 20-second monotonic deadline at the start and end of each transaction callback, including driver retries. A late callback aborts before commit. An in-flight operation can finish after that deadline. Once commit begins, the driver resolves an uncertain commit result under its retry policy. Only the confirmed attempt publishes process metrics.

## Secret storage decisions

- Passwords: salted Argon2id hashes; no reversible encryption.
- Reset/invite/session/recovery secrets: digest where verification only requires equality, with adequate random entropy.
- TOTP secrets and BFF refresh tokens: authenticated encryption with a key version; they must be recoverable by the server.
- OIDC client secrets: encrypted at rest and decrypted only for the provider's client authentication boundary. Do not replace `client_secret` with a password hash unless the selected provider explicitly supports that representation and tests prove it.
- Signing private keys and encryption master keys: protected files or operator-controlled secret storage outside the user database and source control.

Use separate keys for encryption, cookie signing, identifier HMACs, and JWT signing. For authenticated encryption, use a standard library, unique nonces, and associated data binding the record kind, ID, and key version. Document both encryption-key and lookup-digest-key rotation; changing the latter blindly would make all stored sessions and tokens unfindable.

## Migration and backup policy

Version database migrations; validate existing data before adding unique indexes. Use expand/backfill/contract migrations for live changes, and never automatically drop collections or rebuild indexes at API startup. Restore tests must include the matching encryption key versions, not only MongoDB documents. Backups are not usable if their TOTP/client/token ciphertext cannot be decrypted.
