# Configuration and local development

## Current versus planned configuration

The backend implements validated MongoDB and `KSSO_*` settings in `api/src/config/environment.ts`. No private values are copied here. The current [environment template](../api/.env.example), [API setup guide](../api/README.md), and [operator commands](13-operator-commands.md) describe the available source. Runtime acceptance remains pending; the owner prohibits agent build/run/test execution and Docker.

The API, operator and mail worker use `@nestjs/config` to validate settings at startup and load `.env` from the API root. With compiled code in `dist/config`, place the optional `.env` beside `dist/`. The source layout resolves to the same root from `src/config`. Relative password blocklist paths also start there. Runtime environment values take precedence. Never log the parsed configuration object. [Nest configuration](https://docs.nestjs.com/application/configuration.md)

## Existing MongoDB variable mapping

| Existing name | Proposed use | Validation |
| --- | --- | --- |
| `MONGODB_URI` | Connection URI, passed without string concatenation | Required; `mongodb://` or `mongodb+srv://`; no value in logs |
| `MONGODB_NAME` | Explicit driver/Mongoose `dbName` | Required nonempty database; takes precedence over URI path database |
| `MONGODB_MAX_POOL_SIZE` | Numeric `maxPoolSize` | Positive integer, proposed range 1–200 |
| `MONGODB_USERNAME` | Optional `auth.username` | Both username and password supplied or both absent |
| `MONGODB_PASSWORD` | Optional `auth.password` | Secret; never normalize/trim credential contents |

Support either credentials in the URI or a separate username/password pair, not conflicting simultaneous sources. Preserve `authSource`, replica-set, and TLS options from the reviewed connection configuration. If existing values use both forms, flag the conflict and choose one deliberately during setup. Do not silently combine them. Distinguish database selection from authentication database selection.

Production requires certificate verification, least-privilege access, a replica set, and an agreed pool budget across all API/worker replicas. Startup should verify database topology and required indexes before readiness. Do not connect to the configured database for destructive tests; use an isolated test URI and database.

The API, mail worker and database operator pass `MONGODB_MAX_POOL_SIZE` as the driver’s maximum, including when the URI contains its own `maxPoolSize`. An optional URI `minPoolSize` must be a decimal integer between zero and that effective maximum. All three entry points check the minimum before connecting.

Production accepts verified TLS through the SRV default or an explicit `tls=true` or `ssl=true` option. The password service requires a readable, nonempty local common-password list in production. Relative `KSSO_PASSWORD_BLOCKLIST_FILE` paths resolve from `api/`.

Save the blocklist as UTF-8 with one password per line. A leading UTF-8 byte order mark is optional. The loader accepts LF, CRLF and CR line endings and preserves spaces within each entry. Invalid UTF-8 produces the startup error `password_blocklist_encoding`.

Relative `tlsCAFile`, `tlsCertificateKeyFile` and `tlsCRLFile` paths in the MongoDB URI also resolve from `api/`. For example, `tlsCAFile=certs%2Fteam%20ca.pem` selects `api/certs/team ca.pem` when the API, mail worker or migration command starts from either working directory. Absolute paths refer to the configured filesystem location.

## Server environment

The following is an illustrative subset, not a working secret file. The full current field reference, including Google sign-in and mail-worker settings, is `api/.env.example`. Preserve reviewed private MongoDB values during setup.

```dotenv
NODE_ENV=development
PORT=3000

# Existing MongoDB connection variables: retain configured values privately.
MONGODB_URI=<existing-private-uri>
MONGODB_NAME=<existing-database-name>
MONGODB_MAX_POOL_SIZE=20
MONGODB_USERNAME=
MONGODB_PASSWORD=

# All externally visible URLs use the browser-facing origin.
KSSO_PUBLIC_ORIGIN=http://localhost:5173
KSSO_ISSUER=http://localhost:5173/oidc
KSSO_TRUST_PROXY=loopback
KSSO_REGISTRATION_MODE=invite_only

# Paths to protected local files; provision before starting the implementation.
KSSO_SIGNING_JWKS_FILE=<absolute-path-to-private-jwks>
KSSO_COOKIE_KEYS_FILE=<absolute-path-to-cookie-signing-keyring>
KSSO_ENCRYPTION_KEYS_FILE=<absolute-path-to-versioned-encryption-keyring>
KSSO_LOOKUP_KEYS_FILE=<absolute-path-to-versioned-lookup-keyring>

# Internal confidential portal client, registered in the provider store.
KSSO_PORTAL_CLIENT_ID=k-sso-portal
KSSO_PORTAL_CLIENT_SECRET_FILE=<absolute-path-to-portal-client-secret>

KSSO_SMTP_HOST=127.0.0.1
KSSO_SMTP_PORT=1025
KSSO_SMTP_TLS_MODE=none
KSSO_SMTP_USERNAME=
KSSO_SMTP_PASSWORD=
KSSO_MAIL_FROM=K-SSO <no-reply@example.test>

KSSO_CODE_TTL_SECONDS=60
KSSO_ACCESS_TOKEN_TTL_SECONDS=300
KSSO_ID_TOKEN_TTL_SECONDS=300
KSSO_INTERACTION_TTL_SECONDS=600
KSSO_SESSION_IDLE_SECONDS=1800
KSSO_SESSION_ABSOLUTE_SECONDS=28800
KSSO_ADMIN_IDLE_SECONDS=900
KSSO_ADMIN_ABSOLUTE_SECONDS=14400
KSSO_REFRESH_IDLE_SECONDS=604800
KSSO_REFRESH_ABSOLUTE_SECONDS=2592000
KSSO_STEP_UP_MAX_AGE_SECONDS=300
KSSO_HASH_CONCURRENCY=2
KSSO_HASH_QUEUE_LIMIT=16
KSSO_HASH_QUEUE_TIMEOUT_SECONDS=5
KSSO_PASSWORD_MIN_LENGTH=15
KSSO_PASSWORD_MAX_LENGTH=128
```

`KSSO_PORTAL_CLIENT_ID` defaults to `k-sso-portal`. For a custom ID, use 1–128 ASCII letters, digits, periods, hyphens, underscores or colons. The API and `portal:provision` use the same case-sensitive identifier.

Set `KSSO_TRUST_PROXY` to `false` or a comma-separated list of trusted proxy IP addresses, CIDR ranges or `loopback`. IPv4 prefixes range from 1 to 32 and IPv6 prefixes from 1 to 128. Use `loopback` when the local proxy connects from loopback.

Production SMTP requires `starttls_required` or `implicit_tls` with certificate validation. The two SMTP credential fields are both present or both absent according to the mail service's policy.

`KSSO_HASH_QUEUE_TIMEOUT_SECONDS` accepts one to thirty seconds and bounds waiting for an available hashing slot. It does not release a running native hash early. Queue saturation or timeout returns 503; sizing concurrency and queue capacity still requires load evidence. Omitting the new variable selects the five-second default; the owner's private `.env` was not changed.

Set `KSSO_PASSWORD_MIN_LENGTH` (15–128) and `KSSO_PASSWORD_MAX_LENGTH` (64–128) consistently on the API replicas and operator. The minimum must fit within the maximum. The API counts Unicode code points and accepts at most 512 UTF-8 bytes. The configured range applies when setting a password through an invitation, reset, account password change or first administrator bootstrap. Existing credentials remain usable after a range change.

`KSSO_MAIL_WORKER` defaults to `false`. The API queues mail without opening SMTP or starting the worker. A dedicated process with this flag explicitly enabled runs `npm run worker:mail` from current compiled artifacts; setting the flag in an API process alone does not send mail. Follow [16 — Mail worker operations](16-mail-worker-operations.md) before enabling delivery.

When `KSSO_SMTP_PORT` is omitted, the worker uses 465 for `implicit_tls` and 587 for `starttls_required` or `none`. An explicit port takes precedence, including port 1025 for a local mail sink.

Key files contain generated high-entropy material with restrictive filesystem permissions. The signing JWKS includes private RSA keys for RS256, while `/oidc/jwks` exposes only public components. Files must be stable across restarts and consistent across replicas. Never generate replacement signing/cookie/encryption keys automatically at every boot.

The API, worker and operator accept protected input files up to 1 MiB. The reader checks the opened file descriptor and reads one byte beyond its reported size to detect growth. A shorter or longer read fails. Local setup uses the same reader for keys in its managed directory and reports the affected setting when a key needs restoration.

The local setup utility syncs each complete key before publishing it with an exclusive hard link. It stages additions to `.env` in an owner-only file in the same directory, preserves the original bytes and installs the complete result. Repeating setup reuses existing keys. If a configured key at a managed local path is missing, restore that file from its backup before repeating setup. An external key path remains the operator's responsibility. When an origin or issuer is already present, the utility derives the missing setting from that origin. The Vite proxy and registered redirect URIs must use the same public origin.

Validate that issuer origin equals `KSSO_PUBLIC_ORIGIN`, issuer path is `/oidc`, and there are no query/fragment/userinfo components. Require HTTPS outside explicit localhost development. Reject example/default secrets and missing key files. Validate idle deadlines do not exceed absolute deadlines. Keys, password hashes, and client registration must exist before production readiness.

Set `KSSO_STEP_UP_MAX_AGE_SECONDS` between 30 and 300 seconds. The default is 300 seconds. A deployment configured above 300 must lower this value before restarting the API, worker or operator with the updated configuration.

## Frontend environment

```dotenv
VITE_API_BASE_PATH=/api/v1
```

Keep interaction URLs relative to `/interaction/:uid`. The frontend does not need the provider client secret, MongoDB URI, encryption keys, or signing keys. Limit Vite's environment directory to `app/`; do not point it at `api/` or spread `process.env` into `define`.

## Local origin and routing

Browser origin is `http://localhost:5173`; Nest listens on `http://127.0.0.1:3000`. The public issuer is `http://localhost:5173/oidc`, not the internal API address. Use `localhost` consistently in browser flows; switching to `127.0.0.1` changes origin and cookie behavior.

Routing rules implemented in `app/vite.config.ts`, still requiring browser verification:

| Incoming path | Destination |
| --- | --- |
| `/oidc` and descendants | Nest, preserve prefix for Express mount |
| `/.well-known/oauth-authorization-server/oidc` | Nest metadata alias |
| `/api/v1` and descendants | Nest |
| `^/interaction/[^/]+/.+` | Nest interaction subroutes |
| `/interaction/:uid` with no subroute | Vite document fallback |

Bind Vite to localhost and enable strict port 5173; silently selecting another port would invalidate issuer/callback configuration. The proxy must preserve the external host/protocol semantics expected by the provider. Verify `Set-Cookie` and redirect headers in a real browser, including signed companion cookies. Local HTTP cookies use explicit development-only settings; do not copy that exception into production.

Register the internal portal callback as `http://localhost:5173/api/v1/portal/auth/callback`. A separate test relying party should run at a distinct port, for example `http://localhost:4000/callback`. These are development-only registrations; production clients have separate secrets and HTTPS callbacks.

For the local Google OAuth **Web application** client, use these values in Google Console.

| Field | Local value |
| --- | --- |
| Authorized JavaScript origins | `http://localhost:5173` |
| Authorized redirect URIs | `http://localhost:5173/api/v1/auth/google/callback` |

Copy the Web application's client ID and secret into the backend settings `KSSO_GOOGLE_CLIENT_ID` and `KSSO_GOOGLE_CLIENT_SECRET`. Preserve the values exactly when copying them. With Google sign-in enabled, startup identifies a malformed client ID, a short secret or stray surrounding whitespace by setting name. Google verifies the credential pair during code exchange. Set `KSSO_GOOGLE_ENABLED=true` to enable login and `KSSO_GOOGLE_ALLOW_SIGNUP=true` to allow a new verified Google identity to create an ordinary user account.

The browser authorization endpoint discovered by the backend must use the origin `https://accounts.google.com`. If discovery supplies a different origin, the start request returns `google_unavailable` before storing login state. A later start retries discovery. Google's token, signing-key and UserInfo endpoints can use their own HTTPS origins.

## Implementation startup sequence

1. Record installed Node/npm, Nest/Express, provider, Mongoose, Vite, React, TypeScript, and test versions. Choose a supported Node LTS version compatible with all pinned packages; the local `@types/node` version is not evidence of the actual runtime.
2. Implement environment validation and the version-specific provider/Express integration spike. Use a dedicated local MongoDB replica set and local mail sink for testing, or an explicitly designated development database.
3. Review the versioned migrations, local file provisioning utility, and operator CLI. Inspect the connected database name with `db:status` before confirming a migration. See the [operator guide](13-operator-commands.md).
4. Install from reviewed lockfiles, apply migrations to the designated development database, provision local keys/admin and the two test clients, and configure the proxy.
5. Run the existing development commands in separate terminals:

```sh
cd /Users/hvckdtnh/Desktop/k-sso/api
npm run start:dev
```

```sh
cd /Users/hvckdtnh/Desktop/k-sso/app
npm run dev -- --host localhost --port 5173 --strictPort
```

The API now contains the backend implementation. Frontend authentication screens remain a separate milestone. These commands are for an authorized operator; the implementation agent does not execute them under the owner's current constraints.

6. After implementation, inspect discovery without supplying any secret:

```sh
curl --fail --silent --show-error http://localhost:5173/oidc/.well-known/openid-configuration
```

Confirm exact issuer and external endpoint URLs, then perform code flow through the separate test RP. Restart the API and verify that sessions and keys persist. Run cross-process replay, CSRF, MFA, and recovery tests before connecting a real application.

## Commands already present

The API has `build`, `lint`, `test`, `test:e2e`, and `operator`; the frontend has `build` and `lint`. Execution is currently prohibited for the implementation agent. Acceptance suites and evidence remain required before a completion claim; successful starter checks are not proof of OIDC conformance.
