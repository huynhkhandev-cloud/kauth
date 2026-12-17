# Backend operations

Use these procedures for a local or operator-managed K-SSO API installation. Integration fixtures and acceptance criteria are documented in the [test guide](../test/README.md).

## Runtime and configuration

Use **Node 24.x, version 24.15.0 or later**. The pinned Nest CLI dependencies set this minimum and password hashing uses Node's built-in Argon2 API. With nvm, run `nvm install 24` in the terminal you use for the API. An existing watch process picks up the selected Node version on restart.

```sh
nvm install 24
nvm use 24
```

Configuration is loaded from `api/.env` regardless of the working directory; process environment values take precedence. Keep MongoDB credentials either inside `MONGODB_URI` or in the `MONGODB_USERNAME`/`MONGODB_PASSWORD` pair, never both. `MONGODB_NAME` selects the application database independently of the URI's authentication database. MongoDB must be a replica set.

Use replica-set discovery and primary reads for current account, grant and session data. The defaults are `readPreference=primary` and `directConnection=false`. Hosts advertised by the replica set must be reachable from the backend.

Use [.env.example](../.env.example) as a field reference. For a new local setup, put reviewed MongoDB fields in `.env` first, then run the file-only provisioning utility:

```sh
node scripts/provision-local-env.mjs
```

The utility adds missing settings after the existing bytes in `.env`. If you supply a public origin or issuer, it uses that origin for the missing companion setting. For example, `KSSO_PUBLIC_ORIGIN=http://localhost:5217` yields `KSSO_ISSUER=http://localhost:5217/oidc`. Existing values take precedence, including example paths that still need replacement.

The utility writes and syncs each new key in a private temporary file before installing it under `.secrets/`. It also stages the complete `.env` before replacing the existing file. If a configured local key goes missing, setup reports the field that needs attention. Restore the original file from its backup, then repeat setup. Keys at custom external paths are managed by the operator. The utility requires the project's Node runtime and operates entirely on local files.

## Database preparation

Startup checks migration records and indexes. Restarting on `database_migrations_required` does not apply migrations. The operator entry point is `dist/operator/main.js`; `npm run operator` uses existing compiled artifacts without building. Use artifacts corresponding to the current source.

From the backend repository root, use the migration identity to inspect the connected database and migration history. The commands `db:status`, `db:migrate`, `auth:restore-status` and `audit:export` accept database-only configuration. Supply `MONGODB_URI`, `MONGODB_NAME`, and the appropriate `NODE_ENV`. The full operator configuration, including protected keys, is required for the later `portal:provision` step.

```sh
npm run operator -- db:status
```

Check that the returned `databaseName` identifies the intended environment. The `migrations` array shows which steps have a matching history entry. The separate `catalog.ready` field reports whether the expected collections and indexes exist with compatible definitions. If false, read `catalog.code` and `catalog.message` for the first problem. Use the exact reviewed database name for `YOUR_DATABASE_NAME` below.

```sh
npm run operator -- db:migrate --confirm-database YOUR_DATABASE_NAME
npm run operator -- portal:provision --confirm-database YOUR_DATABASE_NAME
```

Migration creates missing collections/indexes and records checksums. It does not reset users or drop collections. Conflicting definitions require review. The [migration registry](../src/database/migrations.ts) defines the release order and checksums, including the personal application and enterprise commerce schemas. Migration 0004 adds TTL cleanup for expired pending TOTP enrollments and revoked factor records older than 24 hours; existing eligible records can be removed after it is applied. Active factors are excluded. Migration 0005 creates the pending grant-audit collection with ordering and retention indexes, and indexes portal sessions by grant ID. Portal provisioning registers the internal client with its protected secret and exact callback; repeating identical configuration preserves the existing client. The [operator CLI](../src/operator/main.ts) exposes the `admin:bootstrap` command for first-admin setup.

Before making changes, the migration command checks recorded checksums, existing named index definitions and the data covered by missing unique indexes. A conflict identifies the collection and index for review. MongoDB enforces uniqueness during index creation as well. After resolving the reported conflict, the operator can repeat the migration on the reviewed database.

The [operator CLI](../src/operator/main.ts) handles reviewed identity imports. The [signing-key commands](../src/operator/signing-command.ts) and [keyring commands](../src/operator/keyring-command.ts) manage rotation. Build the current source before running these operations.

## Gmail and Google login

Gmail SMTP uses `smtp.gmail.com`, port `587`, and `starttls_required`. Configure the sender address and an eligible App Password. Keep SMTP credentials separate from the Google OAuth client secret. [Gmail settings](https://support.google.com/mail/answer/7104828), [App Passwords](https://support.google.com/accounts/answer/185833).

The API only enqueues mail. A separate worker processes reset requests and sends messages; enabling `KSSO_MAIL_WORKER` in the API process does not start it. After reviewing SMTP configuration and queued messages, an authorized operator can start the worker from the backend repository root using current compiled artifacts:

```sh
KSSO_MAIL_WORKER=true npm run worker:mail
```

Keep the worker disabled in restored or isolated environments. See the [worker entry point](../src/mail/worker.main.ts) and [delivery service](../src/mail/mail-worker.service.ts) for startup, shutdown and retry behavior.

For a Google OAuth **Web application** client, register this exact local redirect URI:

```text
http://localhost:5173/api/v1/auth/google/callback
```

The portal's own OIDC callback is separately `/api/v1/portal/auth/callback`. If a JavaScript origin is needed, use `http://localhost:5173`. Code exchange runs on the backend. Supply both Google client fields, then set `KSSO_GOOGLE_ENABLED=true`. [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect).

For an RP that requests a fresh Google login with `prompt=login` or `max_age`, enable **Session age claims** in Google Auth Platform under **Settings → Advanced Settings**. Google requires a published, verified app for this feature. K-SSO returns `google_reauthentication_required` if Google omits the signed time or the authentication is too old. Ordinary Google signup and sign-in can proceed with the default client settings. [Google Security Bundle setup](https://developers.google.com/identity/siwg/security-bundle#setup).

With `KSSO_GOOGLE_ALLOW_SIGNUP=true`, a new verified Google identity may create an ordinary `user`. An email collision never links accounts automatically. Linking requires authentication to the existing account. Password registration remains invitation-only; Google users may establish a local password through the verified-email reset flow. Google alone does not claim `pwd` or MFA; configured MFA still applies.

The Google callback resolves accounts by issuer and subject. When two first sign-ins overlap, each can use the one committed account for that subject. A normalized email shared by different subjects requires explicit linking. If a previously observed link changes owner during a callback, start a new sign-in. The callback checks the local interaction and Google deadlines when committing signup or link changes. Public and interaction endpoints advertise Google signup only when both Google and signup are enabled.

## Routing and readiness

The local browser origin is `http://localhost:5173`; Nest binds to `127.0.0.1:3000`. Vite proxies `/oidc`, `/api/v1`, the metadata alias, and interaction subroutes. The base `/interaction/:uid` path is a frontend document. The [portal frontend](https://github.com/kwork-vn/k-sso-app) implements these screens. The API can also serve an existing frontend build from the absolute directory configured in `KSSO_STATIC_ROOT`.

Liveness is `/api/v1/health/live`. Readiness at `/api/v1/health/ready` checks MongoDB restore state on every probe. Each replica shares concurrent checks and caches a successful verification of migrations, indexes, signing keys, the provider and the portal client for five seconds. The database reads for a probe share a ten-second cancellation deadline. Internal management APIs use `/api/v1/internal`; OpenAPI JSON at `/api/v1/internal/openapi.json` requires an authorized portal session. The management UI route is `/internal`; start its portal login with `/api/v1/portal/auth/start?destination=internal`.

The protected `/api/v1/internal/metrics` endpoint exposes hash capacity, MongoDB pool wait and primary measurements, retained queue age, refresh-reuse revocations and signing-key rotation timestamps. The [metrics service](../src/health/metrics.service.ts) defines the per-replica counters and shared queue gauges.

## Troubleshooting

| Message | Action |
| --- | --- |
| Unsupported runtime | Select Node 24.x at or above 24.15.0 in the terminal starting the process, then restart that process. |
| `port_in_use` | Check which process is listening on the configured API port. |
| `listen_host_unknown` / `listen_address_unavailable` | Set `HOST` to an address assigned to this machine, or to a hostname that resolves to one. The local default is `127.0.0.1`. |
| `listen_permission_denied` | Check the listening process's permission to bind the configured address and port. |
| `database_migrations_required` | Apply the operator migration command to the reviewed database. |
| `mongodb_authentication_failed` | Check the MongoDB login, its authentication database (`authSource`) and the selected authentication mechanism. |
| `invalid_configuration` mentioning MongoDB connection settings | Check for unknown options, missing values such as `appName=`, or conflicting TLS options. A URI `minPoolSize` must fit within `MONGODB_MAX_POOL_SIZE`. |
| `mongodb_replica_set_required` | Configure a MongoDB replica set; a URI edit alone does not convert a standalone server. |
| `migration_checksum_mismatch` | Restore the applied source or add a new migration; do not rewrite recorded checksums. |
| `database_index_mismatch` | Review index definitions and migration history before repairing. |
| `database_retention_mismatch` | Inspect TTL indexes on the named collection and compare them with the retention definitions in the migrations. |
| `database_collection_missing` / `database_collection_mismatch` | Compare the listed collection to the reviewed migration and backup. K-SSO requires ordinary, uncapped collections with simple collation. Retention is defined by the individual migration indexes. |
| `migration_unique_conflict` | Review the affected index fields and its partial filter. Reconcile duplicate or array-valued keys on the intended database before retrying. |
| `migration_permission_denied` | Check the migration identity's permission for the reported operation on the selected database. Reading the catalog and creating indexes require different permissions. |
| `migration_authentication_failed` | Review the migration identity's credentials and authentication database. |
| `migration_command_failed` | Use the reported operation and numeric server code, when present, to locate the corresponding MongoDB diagnostic. Inspect progress with `db:status` before retrying. |
| `protected_keys_invalid` | Check the path, file format and owner-only permissions for the setting named in the message. |
| `protected_key_reuse` | Review active, staged and retained encryption, lookup and cookie keys for shared material. Use the [keyring commands](../src/operator/keyring-command.ts) and review existing key references before replacing a key used by data or sessions. |
| `portal_conflict` | Review differences between stored client metadata and local configuration. |
| `portal_configuration_required` | Review `portal:status`, provision the internal client, or finish distributing the reviewed secret/policy to every replica. |
| `restore_reconciliation_required` | Keep traffic/workers stopped; resume the recorded restore operation and complete reviewed reconciliation. |
| `restore_state_invalid` | Keep maintenance active and review the protected restore checkpoint; do not delete it to bypass the gate. |

SMTP delivery is at least once: a crash after SMTP acceptance but before acknowledgement may duplicate an email. Action tokens remain single-use. Queue admission defaults to 10,000 pending/processing jobs across replicas; operations requiring notifications fail with a temporary error when the queue is full.

Password login reserves a shared account/IP slot before hashing; failures retain it, while successful credentials return their own slot. Global/IP/account request limits still count every attempt. Hashing defaults to two concurrent jobs, sixteen waiting jobs, and at most five seconds waiting for a slot (`KSSO_HASH_QUEUE_TIMEOUT_SECONDS`, range 1–30). Queue timeout/saturation returns 503 with `Retry-After: 5`. A running native hash keeps its slot until completion. Login rehash preserves accepted higher memory/pass costs.

Client policy edits, disable/re-enable, and secret rotation advance a version. Older grants/tokens stop being accepted by K-SSO. Objects issued before version binding was introduced require new login. Independent relying-party sessions retain their own expiry/logout rules.
