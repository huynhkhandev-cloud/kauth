# Migration from Auth0 to K-SSO

## Migration principle

Replacing the issuer changes the identity authority. Preserve application account ownership deliberately, issue new client credentials, and require a new authentication event. Auth0 cookies, authorization codes, refresh tokens, and client secrets do not become K-SSO credentials.

The consuming application's source is not in this workspace. Therefore the callback path, custom claims, exact MFA logic, and Auth0 feature usage below are inventory items, not established facts.

## Compatibility inventory

Before implementation reaches cutover, record:

| Area | Evidence to collect |
| --- | --- |
| OIDC library | Exact client package/version, discovery behavior, accepted algorithms |
| Login | Callback URI, response mode, state/nonce/PKCE handling, prompt/max_age use |
| Client authentication | Basic or POST secret method; secret encoding |
| Tokens | ID Token usage, UserInfo use, access-token audience/format, refresh behavior |
| Claims | Required email/profile/roles/custom namespace claims and subject storage |
| MFA | Whether `OIDC_MFA_AMR_VALUES` matches any value; where AMR is read and freshness enforced |
| Logout | Auth0 `/v2/logout` use, RP local session clearing, return URL allowlist |
| Accounts | Database users, social/enterprise users, verified status, blocked users, linked identities |
| Provisioning | Invitations, account creation, organization membership, role assignment |
| Auth0 extensions | Actions, Rules, hooks, custom domains, management API dependencies |

K-SSO issues opaque access tokens for UserInfo. Its authorization and token endpoints reject both `audience` and `resource` with `invalid_target`. For a sign-in-only client, remove any Auth0 API target and verify that the application uses the ID Token to establish its session. If the product also sends a bearer token to an API, record that API's audience, scopes and validation requirements. That integration needs an approved access-token profile before cutover. Review any custom role claims per client. [OIDC client integration](02-oidc-and-client-integration.md)

For staging, register the product's own callback URL in its K-SSO client and use that exact URL for authorization and code exchange. K-SSO's `/api/v1/auth/google/callback` receives Google's response when Google authenticates the user. The built-in portal uses `/api/v1/portal/auth/callback` for its own session. Completing either internal callback alone leaves the product's callback and local session unverified. [Local routing and Google registration](07-configuration-and-local-development.md#local-origin-and-routing)

## Account identity mapping

Create a migration manifest with `oldIssuer`, `oldSubject`, `newUserId`, `newSubject`, account status, and migration state. Store an immutable `(issuer, subject)` mapping in `external_identities`; update application account links transactionally with idempotency keys.

Do not automatically link by matching email. Emails may change, be unverified, collide after normalization, or belong to separate identity connections. Resolve collisions and linked identities before importing. For each batch, reconcile counts, duplicates, disabled users, role assignments, and failed rows. Dry-run first, then import into a test database, then rehearse application account lookup with exported test data.

A stable subject string alone does not make the new issuer the same identity. Applications that correctly key identities by issuer and subject still need migration. Applications that key only by `sub` need a collision and trust review.

The backend's [identity manifest workflow](13-operator-commands.md#identity-manifest-workflow) supports planning, snapshot review, transactional import, reconciliation and export for batches of up to 50 identities. Its unit and isolated-database/HTTP sources cover conflicts, explicit links, suspension preservation, retry, transaction rollback and historical export integrity, but remain unexecuted. They use synthetic ownership references and do not replace the source review, post-import enrollment or consuming-application reconciliation required here.

During the staging rehearsal, select a reviewed row from `migration:export`. Locate the existing product account by the row's `oldIssuer` and `oldSubject`. Complete a fresh sign-in through the product and compare the verified ID Token's `iss` with the export's top-level `newIssuer` and its `sub` with the row's `newSubject`. Confirm that the resulting product session belongs to the same product account ID. Record a mismatch for review before applying the link. The operator's reconciliation command reads the K-SSO database, so the product account check requires evidence from the application itself.

## Passwords and factors

Auth0's normal profile export does not establish access to password hashes. Current Auth0 support documentation describes a support-mediated password-hash export process; availability and permissions must be checked for the actual tenant. Do not assume a normal Management API user export contains usable password credentials. [Auth0 export guidance](https://support.auth0.com/center/s/article/Backup-Auth0-Data), [Password-hash export format](https://support.auth0.com/center/s/article/How-to-Use-the-Password-Hashes-Export-from-Auth0)

Use one of two migration tracks:

1. **Reset and enroll:** import approved account metadata/status/mapping, then use a verified invitation/reset process to set a new password and enroll factors. This is the default when export feasibility is unknown.
2. **Verified hash migration:** if an authorized export is available, validate algorithm and parameters, import into a narrowly scoped legacy verifier, and rehash to Argon2id after successful login. Do not pretend hashes can be converted without the password. Retire the legacy verifier after a defined migration window.

Social/enterprise-only accounts may have no local password. They need explicit enrollment and ownership proof or a separately approved federation feature; they cannot be treated as database-password users.

Plan to re-enroll TOTP, recovery codes, and passkeys. Factor transfer requires confirmed export format, verified account linkage, protected transport, and independent compatibility tests. A changed WebAuthn RP ID can make existing credentials unusable. Preserve MFA requirements through migration; never grant normal application access merely because the user is awaiting new factor enrollment.

## Staged cutover

1. Complete the local implementation and acceptance matrix, including a real test RP and the actual consuming application's staging integration.
2. Provision the chosen issuer hostname, certificates, persistent keys, database backup/restore, and delivery infrastructure in an approved environment. This plan does not itself authorize deployment.
3. Register separate K-SSO clients for staging and production with exact callback/logout URIs and policy. Deliver new secrets through the application's secret store.
4. Dry-run data import and account-link migration, then reconcile and freeze or journal identity changes during the migration window. Rehearse replaying the final delta.
5. Pilot with administrators and a small invited group. Test password/MFA, SSO across two applications, refresh reuse rejection, password reset, role restrictions, and logout.
6. Change the production application's issuer/client/secret together during the approved cutover. Keep its MFA allowlist only after claim compatibility tests pass. Invalidate old login transactions and establish new sessions under the new issuer.
7. Monitor login completion, callback errors, MFA completion, reset delivery, and account-link failures. Keep rollback material and the old issuer available for the agreed limited window.
8. After acceptance, revoke obsolete Auth0 credentials/tokens, remove runtime Auth0 dependencies, end access to exports, and retire old tenant integrations according to the owner's retention policy.

Proposed pilot gate: all security cases pass, no unresolved account-link mismatch, two days of observed successful pilot use, and successful recovery/rollback rehearsal. Adjust the observation period to traffic and business impact; do not substitute a low traffic percentage for test evidence.

## Rollback without identity confusion

Keep versioned pre-cutover client configuration, account-link mapping, and backups. Rollback restores the old issuer/client configuration and requires reauthentication. It must not accept new-issuer tokens under old-issuer validation or configure a permissive “accept either issuer” mode without a separate reviewed migration design.

Password/factor changes performed in K-SSO are not automatically synchronized back to Auth0. Users created after cutover may not exist there. The rollback plan must identify these users, provide a support/enrollment path, preserve revocations and security incidents, and reconcile changes before retrying cutover. Do not blindly restore an old user database and thereby re-enable a suspended account.

1. Record the cutover and rollback timestamps in UTC. Keep the reviewed manifests and their checksums with the protected cutover records. Run `migration:reconcile` for each applied batch and record every changed row and unexpected mapping. Compare the exported issuer/subject pairs with the actual product account links.
2. Export all pages of the retained K-SSO audit window with `audit:export`. Include previously archived events when the window extends beyond retention. Review invitation acceptances, Google registrations, administrator bootstrap and imported batches to identify new accounts. Review password and MFA changes, role and status changes, revocations and recovery completions against the affected accounts. The manifest comparison covers only the users in that batch. Investigate gaps in the archive before signing off the journal.
3. Preserve suspensions and role removals in the rollback decisions. Route affected credentials and new accounts through the reviewed support or enrollment process for the restored issuer. Require a fresh login and verify account ownership in the product before closing each discrepancy. [Operator commands](13-operator-commands.md)

## Final migration evidence

Archive redacted client metadata, discovery snapshots, claim examples from test accounts, mapping reconciliation counts, browser/integration results, backup restore evidence, cutover timestamps, and rollback drill results. Never archive raw production passwords, OTP secrets, tokens, client secrets, or full authorization URLs in the documentation repository.
