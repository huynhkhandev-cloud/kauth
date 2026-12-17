# Implemented operator commands

Run commands from `api/` using current compiled artifacts at `dist/operator/main.js`. The operator opens a MongoDB application context. The two `db:` commands, `auth:restore-status` and `audit:export` use database-only configuration. Other commands load the API configuration and protected keys. [Operator entry point](../api/src/operator/main.ts)

Use the commands below for authorized operations on the selected database. The [backend work ledger](12-backend-implementation-status.md#work-ledger) records the verified migration on 2026-11-22.

## Command inventory

| Command after `npm run operator --` | Required additional arguments | Effect |
| --- | --- | --- |
| `db:status` | None | Reports the connected `databaseName`, ordered migration history and the result of inspecting required collections and indexes in `catalog`. |
| `audit:export` | `--output /absolute/private-archive`, optional `--input /absolute/filters.json` and `--cursor CURSOR` | Adds a bounded page of sanitized audit events to the archive. Returns counts and a continuation cursor. |
| `db:migrate` | `--confirm-database NAME` | Checks history, existing named indexes and candidate unique keys, creates missing collections and indexes, and records checksums. |
| `portal:provision` | `--confirm-database NAME` | Registers the internal portal using the configured protected secret. Refuses conflicting existing metadata. |
| `portal:status` | None | Reports the internal client's version/status and whether its secret matches the configured file; never prints the secret. |
| `portal:rotate` | `--confirm-database NAME --input /absolute/new-secret.txt --expected-version N --replicas-stopped` | Applies the reviewed portal secret during a maintenance cutover; increments its policy version. |
| `admin:bootstrap` | `--confirm-database NAME --input /absolute/admin.json` | Creates the first security administrator with password and required MFA enrollment. |
| `client:create` | `--confirm-database NAME --input /absolute/client.json --output /absolute/new-result.json` | Creates an approved confidential client and writes its secret to a new protected result file. |
| `client:update` | `--confirm-database NAME --input /absolute/client-update.json` | Replaces allowed client metadata using the supplied current version; preserves the secret. |
| `client:rotate` | `--confirm-database NAME --client-id ID --output /absolute/new-result.json` | Replaces a non-portal client secret; writes the new secret to a protected file. |
| `auth:restore-start` | `--confirm-database NAME --replicas-stopped --factor-policy reenroll` | Creates an operation/checkpoint and blocks runtime traffic until reviewed completion. |
| `auth:restore-status` | None | Reads the restore checkpoint using database-only configuration. Reports the operation ID, phase, processed counts and reconciliation state, including when the application catalog needs repair. |
| `auth:invalidate-after-restore` | `--confirm-database NAME --replicas-stopped --operation-id UUID` | Processes one bounded page in the current restore phase; default 100, maximum 500 records. |
| `auth:restore-complete` | `--confirm-database NAME --replicas-stopped --operation-id UUID --reconciliation-reviewed --factors-reviewed --review-reference ID` | Releases restore maintenance only after every phase and explicit reconciliation. |
| `migration:plan` | `--input /absolute/source.json --output /absolute/new-manifest.json` | Prepares explicit target IDs for an identity manifest; no account mutation. |
| `migration:check` | `--input /absolute/manifest.json` | Reports conflicts by row index; exit code 2 when conflicts remain. |
| `migration:apply` | `--confirm-database NAME --input /absolute/manifest.json --manifest-sha256 CHECKSUM` | Rechecks and imports one reviewed batch transactionally. |
| `migration:reconcile` | `--input /absolute/manifest.json`, plus `--legacy-issuer ORIGINAL_KSSO_ISSUER` for older histories | Compares an applied batch with current K-SSO mappings, accounts and roles in one read-only snapshot. |
| `migration:export` | `--manifest-id ID --output /absolute/new-mapping.json` | Exports an applied issuer/subject mapping to protected storage. |
| `keys:references` | `--kid ID` | Counts encryption and lookup references; does not authorize deletion of backups. |
| `keys:reencrypt` | `--confirm-database NAME`, optional `--batch-size N --collection NAME` | Rewraps up to 100 stored envelopes with the active encryption key, with conditional updates and audit. |
| `keys:retire-encryption`, `keys:retire-lookup` | `--confirm-database NAME --kid ID --backups-reviewed --replicas-stopped --output /absolute/new-ring.json` | Prepares retirement only for an inactive key with zero catalogued references. |

`NAME` must exactly match `MONGODB_NAME` and the connected database. Review `databaseName` from `db:status` and the connection environment before a mutation. Shell variables can override `.env`. Use absolute paths for protected files. Input files must be regular files with owner-only permissions, such as `0600`. The reader rejects symbolic links. Choose a new output name in a directory controlled by the operator. The CLI writes a private temporary file, syncs it, links it exclusively to the destination, removes its temporary name and syncs the directory.

For `client:create` and `client:rotate`, MongoDB commits the client change and its audit record after file publication succeeds. An occupied destination or a file-sync error aborts the transaction. If MongoDB retries the transaction body, the CLI reuses the same credential and verifies the published file byte for byte before allowing the commit.

Wait for the command to report success before distributing the secret. An interruption, directory-sync error or lost commit acknowledgment can leave a complete candidate at the destination. After an interrupted run, keep the file private, check the client's current version and audit history, and verify the candidate through the client's registered authentication method. A confirmed rollback leaves the previous credential active for a rotation. Use a new destination for an explicitly chosen retry.

## Initial database and portal

Use the migration identity for `db:status` and `db:migrate`. These commands require `MONGODB_URI` and `MONGODB_NAME`, accept the same optional authentication and pool settings as the API, and enforce production TLS when `NODE_ENV=production`. A migration host can supply those variables through its environment or a database-only `api/.env`. Application keys, the portal secret, password blocklist, SMTP settings and Google credentials are unnecessary for these two commands. Use the full operator configuration for portal provisioning.

`db:status` reads history and inspects the catalog. The top-level `checkedAt` records the operator host's UTC time at the end of the inspection for the release record. Check that each required history entry is `applied` and that `catalog.ready` is `true`. A pending entry can coexist with indexes created before an interruption. An applied entry can survive removal of an index. A successful inspection exits with code zero in either case. If the catalog needs attention, its `code` and `message` identify the first issue encountered. A failure to read the catalog causes the command to fail.

The runtime identity and the status command need permission to list collections and indexes. Applying migrations also requires reading candidate unique keys, creating the reviewed collections and indexes, and recording migration history. The migration command rereads history and checks the full catalog before it reports success.

When every checksum and index already matches, a repeat migration only reads the database. If a managed index was removed, the command creates the missing index and preserves the original migration timestamp. If a collection appears after the initial inspection, the operator checks its options, indexes and candidate unique keys before building its indexes. API, worker and operator initialization require the selected replica-set member to confirm that it is the writable primary.

An extra TTL index on a managed collection can expire records before the scheduled retention deadline. A `database_retention_mismatch` diagnostic identifies the collection. Inspect its TTL definitions against the migrations and review affected data. Additional ordinary query indexes are supported. When introducing a future TTL index on an existing collection, coordinate the migration with replicas that enforce the previous retention catalog.

```sh
npm run operator -- db:status
npm run operator -- db:migrate --confirm-database YOUR_DATABASE_NAME
npm run operator -- portal:provision --confirm-database YOUR_DATABASE_NAME
```

The database migrations currently include `0001_identity_foundation`, `0002_google_federation`, `0003_identity_import_manifests`, `0004_mfa_factor_lifecycle`, and `0005_grant_revocation_audit`. The third adds the protected identity-import history and an identity mapping lookup index. The fourth adds partial TTL indexes to remove pending TOTP enrollments after their ten-minute deadline and revoked factor records 24 hours after `updatedAt`; active factors are excluded. Existing eligible records can be removed after index creation, so review pending/revoked retention before applying 0004. Audit events have separate retention. Migration 0005 adds the ordered grant-revocation audit outbox, its retention index, and the portal session grant index. Review index creation on the existing portal session collection before rollout. API and mail-worker startup require all five. Do not edit applied definitions/checksums; add a new migration. Startup checks required indexes independently of the history report.

Use `portal:provision` to register `KSSO_PORTAL_CLIENT_ID` with the secret from `KSSO_PORTAL_CLIENT_SECRET_FILE`. It registers the callback at `/api/v1/portal/auth/callback` on the configured public origin, scopes `openid profile email`, trusted consent, `client_secret_basic`, and mandatory MFA. The command checks an existing registration against the configured secret and portal policy, including when another operator registers it concurrently. A versioned `client:update` can change the portal display name. The same policy check runs before the CLI commits an edit and when the API starts.

## Audit archive

Use a read-only MongoDB identity on the archive host. The export reads migration history, inspects the managed collection and index definitions, and reads retained events from `audit_events`. It checks the catalog before publishing a page. The archive host needs its MongoDB connection settings and filesystem access to the archive directory.

Choose an existing private directory owned by the operator (mode `0700`) under a trusted parent. The filesystem must support hard links and file and directory sync. On each call the operator queries one page from MongoDB and installs a complete, owner-read-only JSON file per event, named by its UUID. An existing file counts as already archived only when its bytes match the serialized event exactly. A difference stops the page for investigation and preserves the existing file.

An optional owner-only filter file accepts the audit API’s `actor`, `action`, `from`, `to` and `limit` fields. For example, `{"action":"oidc.grant_revoked","limit":100}` selects up to 100 grant revocations. Omit the action to archive all kinds of events.

```sh
npm run operator -- audit:export --output /protected/audit --input /protected/filters.json
npm run operator -- audit:export --output /protected/audit --input /protected/filters.json --cursor 'RETURNED_CURSOR'
```

Advance the saved cursor after a successful command. The summary includes the database name, row count, added count, already-archived count and `nextCursor`. A null cursor ends that traversal. After interruption, repeat the same page. A crash can leave a private `.pending-*` file that was never published as an event. Reconcile overlapping time windows before MongoDB retention expires, including after a grant audit backlog drains. Deferred events retain their original event time and can appear in a previously visited interval.

This command implements append-only writes by the exporting application. Production archive retention, access controls and independent immutable storage are deployment responsibilities.

## First administrator

Create a private JSON input file with the fields below. Choose a password within the configured length range (15–128 Unicode code points by default) and the 512-byte UTF-8 limit. When creating an administrator, the bootstrap also checks the common-password list and rejects passwords containing the full account email address.

```json
{
  "email": "administrator@example.test",
  "name": "Initial administrator",
  "password": "REPLACE WITH A UNIQUE PRIVATE PASSPHRASE"
}
```

```sh
npm run operator -- admin:bootstrap --confirm-database YOUR_DATABASE_NAME --input /absolute/admin.json
```

The operator attests account ownership for this bootstrap; there is no public bootstrap endpoint. The command refuses to take over an existing ordinary account or add another bootstrap administrator once one is assigned. Repeating the same active administrator returns its existing ID without changing its password/roles. First login requires MFA enrollment before administration. Remove the temporary password input according to the operator's secure-file policy.

An idempotent bootstrap requires an active account with a verified email and a global security-administrator assignment. The address on the account and its lookup field must both match the normalized address from the input file. If another registration claims that address during bootstrap, the operator reads the committed account and its roles again. An eligible administrator yields `created: false`. An ordinary account or inconsistent address yields `bootstrap_unavailable`. A retained assignment for an unavailable account still prevents creation of another bootstrap administrator.

If the operator reports `operator_commit_unknown` during bootstrap, MongoDB could have committed the account before the reply was lost. Run the command again with the same database confirmation and the original protected input file. A result with `created: true` means this attempt created the account. A result with `created: false` identifies the existing administrator. It preserves the credential already on that account. For `operator_database_unavailable`, check database availability before retrying.

## Application registration

```json
{
  "clientId": "example-staging",
  "name": "Example staging application",
  "redirectUris": ["https://app.example.test/auth/callback"],
  "postLogoutRedirectUris": ["https://app.example.test/"],
  "scopes": ["openid", "profile", "email"],
  "requireMfa": true,
  "consent": "explicit",
  "tokenEndpointAuthMethod": "client_secret_basic"
}
```

Use the real application's exact registered callbacks. Add `offline_access` only when refresh is needed and explicit consent is retained. HTTP callbacks are restricted to local development addresses. For updates, include the currently stored integer `version` in the same input schema. API client management and operator updates share validation and version checks.

A client configuration change or secret rotation invalidates older K-SSO grants/tokens through version binding. There is no simultaneous old/new secret acceptance. Coordinate cutover with that relying party. The internal portal secret is excluded from `client:rotate`; use the coordinated `portal:rotate` workflow in [15](15-key-rotation-workflows.md).

## Restore invalidation

Isolate the restored database. Stop and drain every API replica, worker, operator mutation, and other writer before beginning. `--replicas-stopped` is an operator attestation, not a process-discovery check. Do not resume an old API binary against the restored database. The runtime gate cannot cancel a request or SMTP delivery already in flight.

Choose a factor policy explicitly. `reenroll` revokes active/pending TOTP factors, deletes WebAuthn credentials, and requires MFA enrollment. `preserve-verified` retains active factors only when `--factors-reviewed` is also supplied after checking key, enrollment, revocation, and counter integrity against trusted post-backup evidence. Both policies revoke pending enrollments and delete recovery codes.

```sh
npm run operator -- auth:restore-start --confirm-database YOUR_DATABASE_NAME --replicas-stopped --factor-policy reenroll
npm run operator -- auth:restore-status
npm run operator -- auth:invalidate-after-restore --confirm-database YOUR_DATABASE_NAME --replicas-stopped --operation-id RETURNED_OPERATION_UUID --batch-size 100
```

Keep the returned operation ID. Repeat the last command until status becomes `reconciling`; one invocation handles at most one page of one phase. Empty/completed phases advance on a subsequent page when necessary. `processed` counts records inspected, including records already invalidated; it is not a count of changed records. Pagination uses the existing `_id` index and rejects empty or non-string identifiers before mutating their page or saving a checkpoint. Keep maintenance active and review the imported records if that happens. No unbounded collection-wide read or mutation is issued.

Each page commits its mutations, cursor, phase progress, and audit together. Retrying after interruption reads the committed checkpoint, so it does not increment versions again for the same page. An operation cannot be restarted while active; recover its ID with the status command. Concurrent batch invocations serialize, but a single operator process at a time is the intended workflow. The state format and phase order must not be changed during an operation without an explicit upgrade procedure.

The phases increment user credential/session and client-policy versions; invalidate provider/portal sessions; abort interactions; consume action/login/challenge state; revoke pending invitations; mark pending/processing mail dead; apply the selected factor policy; remove recovery codes/browser bindings; and cancel pending/approved manual recovery requests. Accounts, password hashes, roles, client configuration, and identity links are preserved for reconciliation. Old RP sessions remain the relying party's responsibility.

MongoDB timestamps each checkpoint and the records invalidated in its page. Previously destroyed OIDC objects, revoked portal sessions and consumed action tokens, portal logins and WebAuthn challenges retain their original BSON dates. Missing or malformed date markers receive the page timestamp. The page count includes records with an existing date.

The start, batch and completion audit events use the timestamp of their corresponding checkpoint. To find the final event, filter audit history by `operator.restore_reconciled` and the checkpoint's `completedAt`. The event's target identifies the operation if several events share a millisecond.

The existing `system_state` collection holds the restore checkpoint. Startup, dynamic HTTP routes, readiness, mail dispatch and the restore commands all validate it. Every finished phase must have a count, including zero for an empty or skipped phase. A cursor belongs to the current phase and requires a positive count. Only a completed operation carries a completion time and a review reference. If the counts, cursor or review fields disagree with the phase, the reader reports `restore_state_invalid`. Inspect the checkpoint against committed batch audit events before attempting recovery.

Until completion, new authentication and API traffic return unavailable and new process startup fails closed. The liveness endpoint and static assets can remain available in an existing process. Other operator mutations are refused during `invalidating`. Authorized reconciliation commands become available in `reconciling` while runtime remains blocked.

Use `auth:restore-status` to recover the operation ID and inspect progress before application keys are available. It reads the majority-committed checkpoint from the primary. A malformed checkpoint produces `restore_state_invalid`. The `trafficBlocked` field reports the restore gate. Use `db:status` for migration history and index readiness, and the API readiness endpoint for application readiness.

Reconcile post-backup suspensions/deletions, passwords, roles, client changes, identity links, and factor integrity from trusted records. Record the evidence in the operator's incident/recovery system; the CLI stores only its reference. A restored old password is not made safe merely by increasing credential versions. After reconciliation, use:

```sh
npm run operator -- auth:restore-complete --confirm-database YOUR_DATABASE_NAME --replicas-stopped --operation-id RETURNED_OPERATION_UUID --reconciliation-reviewed --factors-reviewed --review-reference REVIEW_RECORD_ID
```

Use a single-line case reference of 8–160 UTF-16 code units with at least one non-whitespace character. New references must contain valid Unicode and exclude control characters. The checkpoint and completion audit retain the full reference. Older audit exporters limit the reference to 128 units, so update the exporter before archiving completions with longer references. Historical events retain the reference recorded at the time.

After a lost acknowledgement, repeat completion with the same operation ID and case reference. A match returns the recorded result. A different reference returns `restore_review_conflict`. Consult `auth:restore-status` for the recorded case. Keep restored mail delivery disabled until its separate release review, check readiness with the intended keys and configuration, then restore traffic.

## Identity manifest workflow

The implemented track is **reset and enroll**; legacy password hashes and factors are not imported. A source JSON file contains at most 50 reviewed identities:

```json
{
  "oldIssuer": "https://old-issuer.example.test/",
  "reviewReference": "MIGRATION-REVIEW-2026-001",
  "identities": [
    {
      "action": "create",
      "oldSubject": "auth0|reviewed-source-user",
      "email": "person@example.test",
      "emailVerified": true,
      "name": "Example person",
      "status": "active",
      "roles": ["user"]
    }
  ]
}
```

Only declare `emailVerified: true` when the reviewed source evidence supports it. Unverified rows, duplicate source/target/email entries, existing target IDs, email collisions, existing mappings, and pending invitations are reported as conflicts. No email match chooses a link target. For deliberate linking, use `action: "link_existing"`, an explicit `newUserId`, and an `ownershipReference`; the account's subject, verified email, current status, and roles must still match the reviewed row at import time. Source Google identities use the existing Google ownership-proof flow and cannot be inserted through this importer.

```sh
npm run operator -- migration:plan --input /protected/source.json --output /protected/manifest.json
npm run operator -- migration:check --input /protected/manifest.json
npm run operator -- migration:apply --confirm-database YOUR_DATABASE_NAME --input /protected/manifest.json --manifest-sha256 REVIEWED_CHECKSUM
npm run operator -- migration:reconcile --input /protected/manifest.json
npm run operator -- migration:export --manifest-id APPLIED_MANIFEST_ID --output /protected/application-mapping.json
```

Copy the exact HTTPS issuer from the source provider's metadata, including its path and trailing slash when present. Planning a batch, checking a pending batch and applying it require a literal `https://` authority and forward slashes. Whitespace, control characters, URL credentials, queries and fragments are invalid. Check and apply also reject the current K-SSO origin and Google's federation issuer. Export and reconciliation use the original issuer string from an authenticated historical receipt, including for batches imported by an older release.

Each dry run reads the import receipt, existing source mappings, accounts, roles and pending invitations in one read-only MongoDB snapshot. The reported row indices follow manifest order. Changes committed after that snapshot become visible to a subsequent check or apply.

Supply UTF-8 JSON for migration inputs. Malformed bytes produce `operator_input`. The planner also rejects unpaired Unicode surrogates in the source issuer, source subject or account name. In an edited manifest for a new batch, an unpaired surrogate in an otherwise valid issuer path produces `migration_source`. An affected subject or name produces the row conflict `invalid_identity_text`. Valid Unicode subjects retain their exact spelling, including combining characters.

When rows share a source subject, target account ID or normalized email, the check marks every participating row with `duplicate_source_target_or_email_in_batch`, including the first occurrence. Source subjects are case-sensitive. Review ownership for each flagged row. One conflict prevents the entire batch from being applied.

If the import receipt is missing, `migration:check`, `migration:apply`, `migration:reconcile` and `migration:export` look for identity mappings and a retained successful `operator.identity_manifest_applied` event for that batch ID in the same snapshot. Either record makes the command exit with code 1 and report `manifest_integrity`. If the receipt, mappings and retained audit event are all absent, reconciliation and export report `not_found`. Compare the original manifest, audit archive and restored database before resuming the import.

Use the exact checksum returned by the check. It hashes the complete strict-schema projection, including targets, statuses and review references. JSON formatting and object-key order do not affect it; surrounding whitespace in fields that explicitly trim, such as names and review references, is normalized before hashing. Issuers are never trimmed. Planning generates immutable target UUIDs; review and keep that same manifest for retries. Do not regenerate plans merely to retry a failed apply. Application import rechecks inside one transaction, including administrative serialization, so a conflicting batch imports no rows. Repeating the same applied ID/checksum does not alter accounts, passwords, roles, or factors; reusing an ID with changed projected content is rejected.

Invitation creation uses the same administration lock and checks for an existing account within its transaction. An import and an invitation for the same normalized email cannot both pass these checks against the serialized state. This does not establish synchronization for every other account-creation path; unique email/identity indexes and transaction guards still apply, and separate-process races require execution evidence.

New active accounts have no password and require MFA enrollment. Use the existing verified-email reset flow to establish a password, then enroll MFA before normal access. Suspended source accounts remain suspended. Linking an existing account preserves its credentials/status/roles. The importer does not send email, start sessions, or trust source cookies/tokens.

The import transaction seals the reviewed manifest, target K-SSO issuer and import time together. For new batches, MongoDB supplies the same UTC timestamp for the exported `appliedAt` and the `operator.identity_manifest_applied` audit event. Set the audit window's `from` and `to` to that timestamp and match the manifest ID to locate the event. For older imports, use the manifest ID within the cutover window because the operator clock supplied the original receipt time.

Export reads a majority-committed receipt and uses the recorded issuer even after a hostname or environment change. Check, apply and export authenticate the stored history and verify the manifest ID, source issuer, checksum and row count. Changed history produces `manifest_integrity`. Repeating check or apply under a different issuer produces `manifest_issuer_conflict` for a batch with a recorded target. The mapping file retains its v1 format, including the status and migration state at import.

Older histories contain the manifest alone. For those exports, recover the exact original K-SSO issuer from the cutover records and pass it as `--legacy-issuer` alongside `--manifest-id` and `--output`. Omitting it returns `manifest_issuer_required`. A supplied value cannot replace a recorded issuer. Upgrade the operator used for exports before applying new batches because earlier versions only read the older history format.

Run `migration:reconcile` with the same protected manifest used for import. The operator authenticates the stored receipt, verifies the checksum and configured target issuer, then compares each original issuer/subject link, manifest ID, local account ID and subject, normalized address, verification status, account status and global roles. It also counts extra mappings attributed to the batch. All comparisons use one MongoDB snapshot.

Exit code 0 means the reviewed fields match. Exit code 2 returns the zero-based manifest row indices and issue codes for differences, plus the count of unexpected mappings. The JSON report includes the database check time, checksum, row counts and suspended-account counts. A missing batch, unreadable receipt, issuer mismatch or failed query exits with code 1. Investigate differences against the change journal. A later suspension or role removal may be intentional and must survive rollback.

Compare the exported issuer/subject mappings separately with account links in the consuming application's datastore. Review post-import password and factor changes using the cutover audit archive. Rehearse both steps in an isolated staging environment before an approved cutover.

## Key workflows and remaining work

The [key rotation guide](15-key-rotation-workflows.md) describes candidate-file generation, publication/activation/retirement rules, re-encryption, and portal-secret cutover. The [operations specification](09-operations.md) and [Auth0 migration specification](08-auth0-migration.md) still require actual rehearsal and consuming-app integration evidence, including interrupted restore batches and old-secret rejection on every replica.
