# Implemented key rotation workflows

These workflows prepare protected candidate files or execute bounded operator database changes. None was executed by the implementation agent; the owner prohibits build/run/test execution and Docker. Deployment, live rotation, and production key retirement require the operator's separately authorized workflow. Do not treat source implementation as a successful rotation rehearsal.

Use current compiled artifacts. `npm run keys` executes `dist/operator/keys.main.js` and `npm run keyring` executes `dist/operator/keyring.main.js`. Both utilities work offline with absolute paths and owner-only inputs. Use a protected output directory on a filesystem that supports hard links and directory sync. Each utility writes and syncs a private temporary file, links the complete file at the requested new path and syncs the directory before reporting success. An existing destination causes the command to fail. After an interruption or filesystem error, inspect any destination and private `.ksso-key-*.tmp` files before retrying. Store old versions according to the protected backup policy.

## Signing keys

The protected signing document has `active`, `keys`, and optional `lifecycle` fields. `keys` contains RSA/RS256 signing JWKs with unique IDs. The active key must have private components; historical verification keys can be public-only. An existing single-key legacy JWKS without `active` is accepted. A multi-key document without an explicit active ID is rejected.

When loading an active or staged private JWK, the API and offline rotation utility sign a local probe with RS256 and verify it against the public components of that JWK. A mismatch stops startup or candidate preparation. A historical public-only JWK requires no signing probe.

The loader derives canonical provider order from `active`. `ManagedSigningKey` exposes only the selected key's signing capability; inactive wrappers cannot sign even if the candidate file still holds staged private material. Public JWKS is projected from public key objects. This uses the pinned provider 9.15.0 external-signing extension with `experimental-01`; its selection/verification implementation was inspected, but live compatibility is not yet tested. Review this integration on every provider upgrade. [Pinned provider API](https://github.com/panva/node-oidc-provider/blob/v9.15.0/docs/README.md#jwks), [key selection implementation](https://github.com/panva/node-oidc-provider/blob/v9.15.0/lib/helpers/keystore.js).

### Stage and publish

```sh
npm run keys -- signing:stage --input /protected/signing.current.json --output /protected/signing.staged.json
```

The result retains the current active ID and adds a fresh RSA-3072 key. The console prints only key IDs and the operation name. Distribute this staged document through the operator's configuration process, then reload every API instance. Verify public JWKS contains both keys while new signatures still use the old active ID. Record the time every instance and relevant client can observe the staged public key; generating a file alone is not publication evidence.

### Activate

```sh
npm run keys -- signing:activate --input /protected/signing.staged.json --output /protected/signing.activated.json --kid NEW_KEY_ID --published-at 2026-11-17T01:00:00Z
```

Replace the example timestamp with actual confirmed publication. Activation requires a past UTC timestamp and an elapsed propagation window, default 300 seconds, configurable with `--propagation-seconds` but never below 60. Increase this to cover actual client/proxy caches. Signing and cookie commands accept exact `YYYY-MM-DDTHH:mm:ssZ` or `YYYY-MM-DDTHH:mm:ss.sssZ` timestamps. Nonexistent calendar dates, `24:00`, surrounding whitespace, other offsets and future times are rejected rather than normalized.

The candidate selects the new ID and retains only the public components of the previous signer. Its lifecycle entry records the retirement deadline and the selected duration in `overlapSeconds`. Upgrade every process that reads the signing file before distributing this format. Older strict readers reject the new field. Distribute the candidate, reload the replicas and inspect signed headers and old-token verification. The duration defaults to eight days and `--overlap-seconds` can extend it to one year. Allow for the longest accepted token or logout hint, clock skew and relevant client caches.

### Retire public verification material

```sh
npm run keys -- signing:retire --input /protected/signing.activated.json --output /protected/signing.retired.json --kid OLD_KEY_ID --last-issued-at 2026-11-17T02:00:00Z
```

Use the confirmed final old-key issuance time across **all** replicas. The command checks the recorded deadline and waits for the selected duration after final issuance. A larger `--overlap-seconds` at retirement extends that wait. For example, a 20-day window with final issuance three days after activation makes day 23 the earliest retirement date. Older schedules contain only `retireAfter`. For those entries supply the original reviewed duration with `--overlap-seconds`. Preserve keys needed by retained evidence and backups through protected archival storage. Deployment and emergency removal follow separate operational procedures.

## Encryption and lookup-HMAC rings

Both use `{ "active": "key-id", "keys": { "key-id": "base64url-key" } }`, with 32 random bytes per key and at most ten versions. Use independent material for encryption, lookup and cookie signing. At startup the loader compares every configured version, including staged and retained keys. Reusing key material across purposes produces `protected_key_reuse` even under different IDs. If a rollout introduces a collision, restore the last valid configuration and prepare a fresh candidate for the affected purpose. Follow the retirement steps below for keys already in use.

If an older deployment already shares its encryption and lookup key, complete the rotation on that release before upgrading. Keep the lookup key available, stage and activate a fresh encryption key, then re-encrypt stored envelopes and check references before retiring the shared version from the encryption ring. For a shared cookie key, complete the cookie rotation and its verification window on that release as well. Retain the keys required for backups in protected archival storage.

```sh
npm run keyring -- ring:stage --input /protected/encryption.current.json --output /protected/encryption.staged.json
npm run keyring -- ring:activate --input /protected/encryption.staged.json --output /protected/encryption.activated.json --kid NEW_KEY_ID
```

The same commands apply to the lookup ring. Deploy the staged ring to every reader first. Only after every process can read the new key may the activated ring be deployed to writers. Both stages preserve old keys. These commands only prepare files and cannot verify that rollout actually occurred.

The active encryption key seals new records; retained keys decrypt historical records. The active lookup key produces new digests; reads try all retained versions. Rate-limit requests charge every retained version so changing the active lookup key does not reset a live counter. Keep all versions through rolling changes and the longest limiter window.

During lookup-key activation, both replicas reserve and refund password slots in the same order across retained keys. The two-process lookup rotation case sends concurrent requests through the staged and activated configurations and compares their per-window counters. Execution is pending.

Deploy the replay-registration adapter to all API writers before switching the active lookup key. Replicas with the staged keyring can read markers written under either key. Writers take a common database lock for the same replay identifier, then check every retained version before accepting a claim. The adapter uses the existing `system_state` and `oidc_objects` collections.

### Re-encrypt stored envelopes

After activating the new encryption key on every writer, process bounded batches:

```sh
npm run operator -- keys:reencrypt --confirm-database YOUR_DATABASE_NAME --batch-size 50
npm run operator -- keys:references --kid OLD_KEY_ID
```

An optional `--collection NAME` limits the batch to one supported encrypted collection. Maximum batch size is 100. The catalog includes factors, client metadata, BFF tokens, browser CSRF, portal/Google login state, action payloads, WebAuthn challenges, provider objects, mail jobs, and imported identity manifests.

Each record is authenticated/decrypted with its original context, resealed with the active key, conditionally updated, and audited in one transaction. Concurrent edits force a retry/re-read; an old plaintext snapshot cannot overwrite a newer envelope. Committed records survive interruption and are skipped next time. If a command fails midway, earlier records may already be committed; repeat after resolving the reported problem. Continue until `inspected` is zero and old-key reference counts are zero. No plaintext is written to the command output.

Lookup digests cannot be re-encrypted because their original opaque secrets are intentionally not stored. Old recovery codes, unexpired tokens, and persisted bindings may require retaining the lookup key, expiry cleanup, or a separately reviewed invalidation/regeneration process. A zero count for one collection is not sufficient.

### Prepare retirement

```sh
npm run operator -- keys:retire-encryption --confirm-database YOUR_DATABASE_NAME --kid OLD_KEY_ID --backups-reviewed --replicas-stopped --output /protected/encryption.retired.json
```

Use `keys:retire-lookup` for lookup keys. The flags attest that the operator reviewed retained backup needs and stopped every writer; the command cannot independently inspect external processes or backup storage. It refuses active keys and any remaining catalogued database references. It writes an audited candidate file, never modifies the configured key file. Reference counts include stored expired records until actual cleanup. Zero live references does not make old backups decryptable without their archived keys.

The configured ring must still match the process's complete loaded ring: active ID, key IDs and key bytes. Replaced material under the same ID, added/removed versions, a different active ID, or an unreadable/malformed file returns a bounded `keyring_changed` error. Reload and review the complete ring before retrying; changing a file alone does not update the keys already loaded in a running process. This comparison concerns the file read for candidate preparation and does not verify replica state or backup availability.

## Cookie signing keys

Cookie files are ordered arrays. The provider signs with the first key and accepts signatures from every retained key. For a rolling deployment, first append a new verification key.

```sh
npm run keyring -- cookie:stage --input /protected/cookies.current.json --output /protected/cookies.staged.json
```

Distribute the staged file and reload every replica. Each replica continues issuing with the existing first key during this step. Once all serving replicas have the staged set, select the `keyId` reported by `cookie:stage`. It is the SHA-256 fingerprint of the encoded key.

```sh
npm run keyring -- cookie:activate --input /protected/cookies.staged.json --output /protected/cookies.rotated.json --kid STAGED_KEY_ID
```

Roll out the activated file. Staged replicas can verify newly issued signatures and activated replicas can verify earlier ones. The existing single-step `cookie:rotate` command supports a coordinated cutover where every serving replica switches together. After confirming the final issuance time for every key to be removed, wait at least eight days and prepare a trimmed array.

```sh
npm run keyring -- cookie:retire --input /protected/cookies.rotated.json --output /protected/cookies.retired.json --keep 1 --last-issued-at 2026-11-17T02:00:00Z
```

The operator supplies the actual final issuance time. Retirement preserves the first `keep` keys; no active key can be removed. Test signed companion-cookie behavior and rolling overlap before relying on this in production.

## Internal portal client secret

Use a maintenance cutover; the provider does not accept old and new secrets simultaneously. First create a new protected plain-text secret without modifying the configured file:

```sh
npm run keyring -- portal:generate --output /protected/portal.next.txt
npm run operator -- portal:status
```

The generator uses 32 random bytes, exclusive file creation with mode `0600`, and fsync. It requires no input file or database. Save the reviewed client version from the status response; the response does not contain either secret.

Stop and drain every API replica and worker. With the existing configured secret still present, apply the candidate using that exact reviewed version:

```sh
npm run operator -- portal:rotate --confirm-database YOUR_DATABASE_NAME --input /protected/portal.next.txt --expected-version CURRENT_VERSION --replicas-stopped
```

The candidate input must use an absolute path to a regular owner-only file; relative paths, symlink inputs, shared permissions and invalid secret content are rejected. The transaction checks the current portal policy, configured old secret, and version; seals the candidate into client metadata; increments the policy version; records the rotation version; and audits the change. Older portal grants/tokens then fail their version checks. No secret is written to stdout. If the CLI response is lost, retry with the same candidate and original version; the rotation marker, resulting version, and secret must all match for an idempotent response. A later client change instead requires renewed review.

Distribute the same candidate as `KSSO_PORTAL_CLIENT_SECRET_FILE` to every replica through the protected configuration process, preserving owner-only permissions. The command does not edit local configuration or deploy files. Start only replicas with the new file. Startup/readiness validate the internal client's secret, callbacks, grant/response types, scopes, MFA, and consent policy. A running process can retain a healthy readiness result for up to five seconds; this cache is not a substitute for stopping/draining replicas and validating their fresh startup. Use `portal:status` with the new configured file to confirm the local match, then verify readiness and old-secret rejection on every replica before reopening traffic.

If deployment fails after the database commit, keep maintenance active and finish distributing the retained candidate. Replacing a file with the old secret alone does not roll back the database or restore old grants. A later rollback is another reviewed, versioned cutover. The `--replicas-stopped` flag is an operator attestation; it does not inspect external processes.

## Outstanding evidence and workflow

`api/test/signing-keys.spec.ts` authors strict loader, active-ordering, public-projection and inactive-signature cases, plus direct ID Token issue/verification through the pinned provider model. The model probes use generated in-memory keys, static clients and no listener or database. During a synthetic switch, the old public key verifies old tokens, the new active key signs new tokens, and removal rejects the old signature; an existing provider object retains its original signer. The installed provider rejects `key_ops` even on external keys, so this integration retains canonical active-first ordering and the wrapper's explicit signing guard. These unexecuted cases do not prove public JWKS delivery, file deployment or restarted replicas. `rotation-time.spec.ts` separately authors exact-calendar and clock checks; it does not attest actual publication or elapsed overlap.

`api/test/reencryption.integration-spec.ts` authors producer-context rewrapping, unchanged plaintext/metadata/digests, bounded per-record progress, audit rollback/resume, injected changes before transactional re-read, lookup reference counting and reviewed retirement. Complete-ring drift cases cover both encryption and lookup keys. The suite uses generated files and synthetic context-focused records in the owned database, directly calls services and retains all processes in one runtime. These cases remain unexecuted; they do not prove real credential usability after rotation, write conflicts during commit, CLI output durability, file distribution, independent replicas, signing/cookie overlap or matching-key backup recovery.

`api/test/portal-rotation.e2e-spec.ts` authors cutover, retry-marker, competing-call, audit-rollback, absolute/protected-input and stale-configuration cases. It uses owned fixture files and synthetic sessions, directly invokes the operator service, and probes client authentication with nonexistent authorization codes. New keyring/service instances and competing calls share one process. These cases remain unexecuted; they do not prove CLI confirmation, secret distribution, actual restart/draining, or cross-replica behavior.

Signing, cookie, HMAC, encryption, portal-secret cutover, and backup recovery behavior require an isolated execution rehearsal with multiple processes. Non-portal `client:rotate` remains a separate workflow. Never equate generating candidate files with rotating a running service or deleting archived key material.
