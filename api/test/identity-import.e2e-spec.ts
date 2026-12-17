import { randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { ResetRequestsService } from '../src/credentials/reset-requests.service.js';
import type { MailPayload } from '../src/mail/mail.service.js';
import { MFA_ACR } from '../src/oidc/provider.service.js';
import { IdentityImportService } from '../src/operator/identity-import.service.js';
import { manifestChecksum, type IdentityManifest } from '../src/operator/identity-manifest.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { readProtectedFile } from '../src/security/protected-file.js';
import { actionMail } from './support/action-mail.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { configureOperatorFixture, invokeOperator, restoreOperatorEnvironment } from './support/operator-cli.js';
import { withKeyReplica } from './support/replica-cluster.js';
import { ProtocolBrowser, authorization, authorizationCode, beginInteraction, createProtocolClient, exchangeCode, submitConsent, submitPassword, totpCode, verifiedIdentityToken } from './support/oidc-flow.js';

describe('reviewed identity import with isolated MongoDB and invitation HTTP', () => {
  let fixture: HttpFixture;
  let importer: IdentityImportService;
  let keys: KeyringService;
  let audit: AuditService;
  const oldIssuer = 'https://old-issuer.example.test/';
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    keys = fixture.app.get(KeyringService); audit = fixture.app.get(AuditService);
    importer = new IdentityImportService(fixture.database, keys, fixture.settings, audit);
  });
  afterAll(async () => { await fixture?.close(); });

  function inputFile(value: unknown) {
    const path = join(dirname(fixture.settings.get('KSSO_PORTAL_CLIENT_SECRET_FILE')), `identity-fixture-${randomUUID()}.json`);
    writeFileSync(path, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    return path;
  }
  function sourceRow(patch: Record<string, unknown> = {}) {
    return { action: 'create', oldSubject: `auth0|${randomUUID()}`, email: `${randomUUID()}@example.test`, emailVerified: true,
      name: 'Synthetic imported person', status: 'active', roles: ['user'], ...patch };
  }
  function plan(rows: unknown[], source = oldIssuer) {
    return importer.plan(inputFile({ oldIssuer: source, reviewReference: 'SYNTHETIC-IMPORT-REVIEW', identities: rows }));
  }
  const prepared = (manifest: IdentityManifest) => ({ path: inputFile(manifest), checksum: manifestChecksum(manifest) });
  const events = () => fixture.database.collection('audit_events').find({ action: 'operator.identity_manifest_applied' }).toArray();
  async function snapshot() {
    const names = ['users', 'role_assignments', 'password_credentials', 'mfa_factors', 'external_identities', 'identity_import_manifests',
      'audit_events', 'mail_outbox', 'invitations', 'action_tokens', 'portal_sessions', 'oidc_objects'];
    return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await fixture.database.connection.db!.collection<{ _id: string }>(name).find({}).sort({ _id: 1 }).toArray()])));
  }

  it('creates reset/enrollment-only identities, retains suspension and explicitly links without altering existing credentials or roles', async () => {
    const existing = await fixture.createActor({ roles: ['support'] });
    const now = new Date();
    await fixture.database.collection('users').updateOne({ _id: existing.user._id }, { $set: { status: 'suspended' } });
    // Preservation fixtures, not valid password/TOTP authentication evidence.
    await fixture.database.collection('password_credentials').insertOne({ _id: randomUUID(), userId: existing.user._id, hash: 'synthetic-preserved-hash', changedAt: now });
    await fixture.database.collection('mfa_factors').insertOne({ _id: randomUUID(), userId: existing.user._id, type: 'totp', status: 'active',
      secret: keys.seal('synthetic-preserved-secret', 'synthetic-preservation-only'), lastAcceptedStep: 42, createdAt: now, updatedAt: now });
    const manifest = plan([
      sourceRow(), sourceRow({ status: 'suspended', roles: ['support'] }),
      sourceRow({ action: 'link_existing', newUserId: existing.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP', email: existing.user.email,
        status: 'suspended', roles: ['support'], name: 'Source name must not overwrite the target' }),
    ]);
    const batch = prepared(manifest); const before = await snapshot();
    const review = await importer.check(batch.path);
    expect(review).toMatchObject({ ready: true, state: 'reviewed', rowCount: 3, checksum: batch.checksum });
    expect(await snapshot()).toEqual(before);
    await expect(importer.apply(batch.path, review.checksum)).resolves.toEqual({ manifestId: manifest.manifestId, checksum: batch.checksum, applied: true, rowCount: 3 });
    for (const row of manifest.rows.filter((entry) => entry.action === 'create')) {
      const user = await fixture.database.collection('users').findOne({ _id: row.newUserId });
      expect(user).toMatchObject({ subject: row.newSubject, email: row.email, emailNormalized: row.email.toLowerCase(), status: row.status,
        emailVerifiedAt: expect.any(Date), requireMfaEnrollment: true, credentialVersion: 1, sessionVersion: 1 });
      expect(await fixture.database.collection('password_credentials').countDocuments({ userId: row.newUserId })).toBe(0);
      expect(await fixture.database.collection('mfa_factors').countDocuments({ userId: row.newUserId })).toBe(0);
      const roles = await fixture.database.collection('role_assignments').find({ userId: row.newUserId }).toArray();
      expect(roles.map((role) => role.role).sort()).toEqual(row.roles);
      expect(roles.every((role) => role.scope === 'global' && role.assignedBy === 'operator:identity-import')).toBe(true);
    }
    const after = await snapshot();
    for (const name of ['password_credentials', 'mfa_factors', 'mail_outbox', 'invitations', 'action_tokens', 'portal_sessions', 'oidc_objects']) expect(after[name]).toEqual(before[name]);
    const original = await fixture.database.collection('users').findOne({ _id: existing.user._id });
    expect(original).toEqual({ ...existing.user, status: 'suspended', writeVersion: (existing.user.writeVersion ?? 0) + 1, updatedAt: expect.any(Date) });
    expect((await fixture.database.collection('role_assignments').find({ userId: existing.user._id }).toArray()).map((role) => role.role).sort()).toEqual(['support', 'user']);
    const mappings = await fixture.database.collection('external_identities').find({ manifestId: manifest.manifestId }).toArray();
    expect(mappings).toHaveLength(3);
    for (const row of manifest.rows) expect(mappings).toContainEqual(expect.objectContaining({ issuer: oldIssuer, subject: row.oldSubject, userId: row.newUserId }));
    const stored = await fixture.database.collection('identity_import_manifests').findOne({ _id: manifest.manifestId });
    expect(keys.open(stored!.payload, `identity-import:${manifest.manifestId}`)).toEqual({
      manifest, newIssuer: fixture.settings.issuer, appliedAt: stored!.appliedAt.toISOString(),
    });
    for (const row of manifest.rows) expect(JSON.stringify(stored)).not.toContain(row.email);
    const importedEvents = await events(); expect(importedEvents).toHaveLength(1);
    expect(importedEvents[0]).toMatchObject({ actor: 'operator:cli', target: manifest.manifestId, metadata: { manifestId: manifest.manifestId, count: 3 } });
    for (const row of manifest.rows) expect(JSON.stringify({ review, importedEvents })).not.toContain(row.email);
  });

  it('replays an applied manifest without overwriting later account changes and exports historical status', async () => {
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const manifest = plan([sourceRow({ roles: ['user', 'support'] })]); const batch = prepared(manifest); const row = manifest.rows[0];
    await importer.apply(batch.path, batch.checksum);
    await fixture.request('delete', `/api/v1/internal/roles/${row.newUserId}/support`, admin).send({}).expect(204);
    await fixture.request('patch', `/api/v1/internal/users/${row.newUserId}/status`, admin).send({ status: 'suspended' }).expect(204);
    await fixture.database.collection('users').updateOne({ _id: row.newUserId }, { $set: { name: 'Later account change', credentialVersion: 7 } });
    const mapping = await importer.export(manifest.manifestId);
    const journal = await fixture.request('get', '/api/v1/internal/audit/export', admin)
      .query({ actor: admin.user._id, from: mapping.appliedAt.toISOString() }).expect(200);
    expect(journal.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ target: row.newUserId, action: 'admin.role_revoked', metadata: { role: 'support' } }),
      expect.objectContaining({ target: row.newUserId, action: 'admin.account_suspended' }),
    ]));
    const before = await snapshot();
    await expect(importer.check(batch.path)).resolves.toMatchObject({ state: 'already_applied', ready: true, rows: [] });
    await expect(importer.apply(batch.path, batch.checksum)).resolves.toMatchObject({ applied: false, rowCount: 1 });
    expect(await snapshot()).toEqual(before);
    await expect(importer.reconcile(batch.path)).resolves.toMatchObject({ matchesImport: false,
      differences: [{ index: 0, issues: ['status_changed', 'roles_changed'] }] });
    await expect(importer.export(manifest.manifestId)).resolves.toEqual(mapping);
    expect(mapping).toEqual({ format: 'ksso-identity-mapping-v1', manifestId: manifest.manifestId, checksum: batch.checksum,
      appliedAt: expect.any(Date), newIssuer: fixture.settings.issuer,
      mappings: [{ oldIssuer, oldSubject: row.oldSubject, newUserId: row.newUserId, newSubject: row.newSubject, statusAtImport: 'active', migrationState: 'reset_and_enroll' }] });
    expect(JSON.stringify(mapping)).not.toContain(row.email);
    const edited = { ...manifest, reviewReference: 'SYNTHETIC-DIFFERENT-REVIEW' }; const changed = prepared(edited);
    await expect(importer.apply(changed.path, changed.checksum)).rejects.toMatchObject({ code: 'manifest_conflict' });
    await expect(importer.reconcile(changed.path)).rejects.toMatchObject({ code: 'manifest_conflict' });
    expect(await snapshot()).toEqual(before);
  });

  it.each([-600000, 600000])('finds an import in the audit window from its exported receipt with a %i ms operator clock offset', async (offset) => {
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const manifest = plan([sourceRow()]);
    const batch = prepared(manifest);
    const before = await fixture.database.primaryTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(before.getTime() + offset);
      await importer.apply(batch.path, batch.checksum);
    } finally { vi.useRealTimers(); }

    const after = await fixture.database.primaryTime();
    const { appliedAt } = await importer.export(manifest.manifestId);
    expect(appliedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    expect(appliedAt.getTime()).toBeLessThanOrEqual(after.getTime());
    const at = appliedAt.toISOString();
    const page = await fixture.request('get', '/api/v1/internal/audit', admin)
      .query({ from: at, to: at, action: 'operator.identity_manifest_applied' }).expect(200);
    expect(page.body.items).toMatchObject([{ at, target: manifest.manifestId, metadata: { manifestId: manifest.manifestId, count: 1 } }]);
    const account = await fixture.database.collection('users').findOne({ _id: manifest.rows[0].newUserId });
    expect(account).toMatchObject({ createdAt: appliedAt, emailVerifiedAt: appliedAt });
    expect(await fixture.database.collection('external_identities').findOne({ manifestId: manifest.manifestId }))
      .toMatchObject({ createdAt: appliedAt });
  });

  it('reconciles a reviewed batch through the CLI and reports live differences even when the mapping count is unchanged', async () => {
    const manifest = plan([sourceRow(), sourceRow({ roles: ['user', 'support'] }), sourceRow(), sourceRow({ status: 'suspended' })]);
    const batch = prepared(manifest);
    await expect(importer.reconcile(batch.path)).rejects.toMatchObject({ code: 'not_found' });
    await importer.apply(batch.path, batch.checksum);
    const args = ['migration:reconcile', '--input', batch.path];
    configureOperatorFixture(fixture);
    try {
      const clean = await invokeOperator(...args);
      expect(clean).toMatchObject({ code: 0, error: '' });
      expect(JSON.parse(clean.output)).toEqual({
        manifestId: manifest.manifestId, checksum: batch.checksum, checkedAt: expect.any(String), matchesImport: true,
        rowCount: 4, matchingRows: 4, suspendedAtImport: 1, suspendedNow: 1,
        storedMappingCount: 4, unexpectedMappingCount: 0, differences: [],
      });

      const links = fixture.database.collection('external_identities');
      const [first, second, removed] = manifest.rows;
      await links.insertOne({ _id: randomUUID(), issuer: oldIssuer, subject: randomUUID(), userId: first.newUserId, manifestId: manifest.manifestId, createdAt: new Date() });
      await expect(importer.reconcile(batch.path)).resolves.toMatchObject({
        matchesImport: false, matchingRows: 4, storedMappingCount: 5, unexpectedMappingCount: 1, differences: [],
      });
      await links.updateOne({ issuer: oldIssuer, subject: first.oldSubject }, { $set: { userId: second.newUserId } });
      await links.updateOne({ issuer: oldIssuer, subject: second.oldSubject }, { $set: { manifestId: randomUUID() } });
      const newEmail = 'changed@example.test';
      await fixture.database.collection('users').updateOne({ _id: second.newUserId }, {
        $set: { status: 'suspended', email: newEmail }, $unset: { emailVerifiedAt: '' },
      });
      await fixture.database.collection('role_assignments').deleteOne({ userId: second.newUserId, role: 'support' });
      await links.deleteOne({ issuer: oldIssuer, subject: removed.oldSubject });
      await fixture.database.collection('users').deleteOne({ _id: removed.newUserId });
      await links.insertOne({ _id: randomUUID(), issuer: 'https://another.example.test/', subject: removed.oldSubject, userId: first.newUserId, manifestId: manifest.manifestId, createdAt: new Date() });

      const before = await snapshot();
      const report = await invokeOperator(...args);
      expect(report).toMatchObject({ code: 2, error: '' });
      expect(JSON.parse(report.output)).toEqual({
        manifestId: manifest.manifestId, checksum: batch.checksum, checkedAt: expect.any(String), matchesImport: false,
        rowCount: 4, matchingRows: 1, suspendedAtImport: 1, suspendedNow: 2, storedMappingCount: 4, unexpectedMappingCount: 2,
        differences: [
          { index: 0, issues: ['mapping_target_changed'] },
          { index: 1, issues: ['mapping_batch_changed', 'email_changed', 'email_unverified', 'status_changed', 'roles_changed'] },
          { index: 2, issues: ['mapping_missing', 'account_missing'] },
        ],
      });
      expect(await snapshot()).toEqual(before);
    } finally { restoreOperatorEnvironment(); }
  });

  it('exports the original issuer after reconfiguration and refuses to report the batch as applied under the replacement issuer', async () => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest);
    await importer.apply(batch.path, batch.checksum);
    const original = await importer.export(manifest.manifestId);
    const replacement = 'https://replacement.example.test/oidc';
    const changed = vi.spyOn(fixture.settings, 'issuer', 'get').mockReturnValue(replacement);
    try {
      await expect(importer.export(manifest.manifestId)).resolves.toEqual(original);
      await expect(importer.export(manifest.manifestId, replacement)).rejects.toMatchObject({ code: 'manifest_issuer_conflict' });
      await expect(importer.check(batch.path)).rejects.toMatchObject({ code: 'manifest_issuer_conflict' });
      await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_issuer_conflict' });
      await expect(importer.reconcile(batch.path)).rejects.toMatchObject({ code: 'manifest_issuer_conflict' });
    } finally { changed.mockRestore(); }
    expect(await events()).toHaveLength(1);
  });

  it('rejects an unapplied batch with a repaired URL and preserves that exact key in older receipts', async () => {
    const manifest = { ...plan([sourceRow()]), oldIssuer: 'https:/old-issuer.example.test/' };
    const batch = prepared(manifest);
    const before = await snapshot();
    await expect(importer.check(batch.path)).rejects.toMatchObject({ code: 'migration_source' });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'migration_source' });
    expect(await snapshot()).toEqual(before);

    // Model the v1 receipt on disk before the stricter import check existed.
    const appliedAt = new Date();
    const receipt = { manifest, newIssuer: fixture.settings.issuer, appliedAt: appliedAt.toISOString() };
    await fixture.database.collection('identity_import_manifests').insertOne({
      _id: manifest.manifestId, oldIssuer: manifest.oldIssuer, checksum: batch.checksum, rowCount: 1, appliedAt,
      payload: keys.seal(receipt, `identity-import:${manifest.manifestId}`),
    });
    const recorded = await snapshot();
    await expect(importer.check(batch.path)).resolves.toMatchObject({ state: 'already_applied', checksum: batch.checksum });
    await expect(importer.apply(batch.path, batch.checksum)).resolves.toMatchObject({ applied: false });
    await expect(importer.export(manifest.manifestId)).resolves.toMatchObject({
      checksum: batch.checksum, mappings: [{ oldIssuer: manifest.oldIssuer, oldSubject: manifest.rows[0].oldSubject }],
    });
    await expect(importer.reconcile(batch.path)).resolves.toMatchObject({
      matchesImport: false, differences: [{ index: 0, issues: ['mapping_missing', 'account_missing'] }],
    });
    expect(await snapshot()).toEqual(recorded);
  });

  it('preserves distinct Unicode subjects through import, export and reconciliation', async () => {
    const subjects = ['auth0|é🪷', 'auth0|e\u0301🪷', 'auth0|\uFFFD'];
    const manifest = plan(subjects.map((oldSubject) => sourceRow({ oldSubject })));
    const batch = prepared(manifest);
    await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: true });
    await importer.apply(batch.path, batch.checksum);
    const { mappings } = await importer.export(manifest.manifestId);
    expect(mappings.map((row) => row.oldSubject)).toEqual(subjects);
    await expect(importer.reconcile(batch.path)).resolves.toMatchObject({
      matchesImport: true, matchingRows: 3, storedMappingCount: 3,
    });
  });

  it('retains a historical subject in its receipt and reports a lossy stored mapping', async () => {
    const manifest = plan([sourceRow({ oldSubject: 'auth0|\uFFFD' })]);
    const imported = prepared(manifest);
    await importer.apply(imported.path, imported.checksum);
    // A pre-validation importer sealed the original JSON but stored the BSON replacement character.
    manifest.rows[0].oldSubject = 'auth0|\uD800';
    const original = prepared(manifest);
    const { appliedAt } = await importer.export(manifest.manifestId);
    const receipt = { manifest, newIssuer: fixture.settings.issuer, appliedAt: appliedAt.toISOString() };
    await fixture.database.collection('identity_import_manifests').updateOne({ _id: manifest.manifestId }, {
      $set: { checksum: original.checksum, payload: keys.seal(receipt, `identity-import:${manifest.manifestId}`) },
    });
    const before = await snapshot();
    await expect(importer.apply(original.path, original.checksum)).resolves.toMatchObject({ applied: false });
    await expect(importer.export(manifest.manifestId)).resolves.toMatchObject({ mappings: [{ oldSubject: 'auth0|\uD800' }] });
    await expect(importer.reconcile(original.path)).resolves.toMatchObject({
      matchesImport: false, unexpectedMappingCount: 1, differences: [{ index: 0, issues: ['mapping_missing'] }],
    });
    expect(await snapshot()).toEqual(before);
  });

  it('reads legacy sealed manifests and requires a historical issuer to export them', async () => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest);
    await importer.apply(batch.path, batch.checksum);
    const history = fixture.database.collection('identity_import_manifests');
    await history.updateOne({ _id: manifest.manifestId }, { $set: { payload: keys.seal(manifest, `identity-import:${manifest.manifestId}`) } });
    await expect(importer.check(batch.path)).resolves.toMatchObject({ state: 'already_applied' });
    await expect(importer.apply(batch.path, batch.checksum)).resolves.toMatchObject({ applied: false });
    for (const invalid of [undefined, 'http://remote.example.test/oidc', oldIssuer + 'oidc', 'https://sso.example.test/oidc?']) {
      await expect(importer.export(manifest.manifestId, invalid)).rejects.toMatchObject({ code: 'manifest_issuer_required' });
      await expect(importer.reconcile(batch.path, invalid)).rejects.toMatchObject({ code: 'manifest_issuer_required' });
    }
    await expect(importer.reconcile(batch.path, fixture.settings.issuer)).resolves.toMatchObject({ matchesImport: true });
    const { directory } = configureOperatorFixture(fixture);
    const output = join(directory, `export-${randomUUID()}.json`);
    const args = ['migration:export', '--manifest-id', manifest.manifestId, '--output', output];
    try {
      expect((await invokeOperator(...args)).error).toContain('[manifest_issuer_required]');
      expect(existsSync(output)).toBe(false);
      const previous = 'http://localhost:5173/oidc';
      const exported = await invokeOperator(...args, '--legacy-issuer', previous);
      expect(exported).toMatchObject({ code: 0, error: '' });
      expect(exported.output).not.toContain(manifest.rows[0].oldSubject);
      expect(JSON.parse(readProtectedFile(output))).toMatchObject({ newIssuer: previous, checksum: batch.checksum, manifestId: manifest.manifestId });
    } finally { restoreOperatorEnvironment(); }
  });

  it('binds a first password and proven MFA after import to the subject in the exported mapping', async () => {
    const manifest = plan([sourceRow()]);
    const batch = prepared(manifest);
    await importer.apply(batch.path, batch.checksum);
    const { mappings: [mapping] } = await importer.export(manifest.manifestId);
    const user = await fixture.database.collection('users').findOne({ _id: mapping.newUserId });
    if (!user) throw new Error('The imported identity is missing.');
    expect(mapping.oldSubject).toBe(manifest.rows[0].oldSubject);
    expect(user.subject).toBe(mapping.newSubject);
    const client = await createProtocolClient(fixture, { requireMfa: false });
    const browser = new ProtocolBrowser(fixture);
    const auth = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, auth);
    const password = randomBytes(32).toString('base64url');
    await submitPassword(browser, uid, { user, password }).expect(401);
    await browser.request('post', '/api/v1/password/forgot', { email: user.email }).expect(202);
    const job = await fixture.database.collection('mail_outbox').findOne({ type: 'password_reset_request' });
    if (!job) throw new Error('The password reset request was not queued.');
    const recipient = keys.open<MailPayload>(job.payload, `mail:${job._id}`).to;
    expect(recipient).toBe(user.emailNormalized);
    await fixture.database.transaction(async (session) => {
      await fixture.app.get(ResetRequestsService).process(recipient, session);
      return true;
    });
    const mail = await actionMail(fixture, 'password_reset', '/reset-password');
    expect(mail.payload.to).toBe(user.email);
    await browser.request('post', '/api/v1/password/reset', { token: mail.token, password }).expect(204);
    await browser.request('get', '/api/v1/portal/session').expect(401);
    const login = await submitPassword(browser, uid, { user, password }).expect(200);
    expect(login.body.stage).toBe('enroll');
    await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(409);
    const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
    const confirmed = await browser.request('post', `/interaction/${uid}/totp/confirm`, { factorId: enrollment.body.factorId, code: totpCode(enrollment.body.secret) }).expect(200);
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    const code = authorizationCode(await submitConsent(browser, uid), auth);
    const tokens = await exchangeCode(fixture, auth, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, auth);
    expect(claims).toMatchObject({ sub: mapping.newSubject, acr: MFA_ACR, amr: ['pwd', 'otp', 'mfa'] });
  });

  it('rejects invalid or unknown export IDs without changing identity history', async () => {
    const before = await snapshot();
    for (const id of [undefined, '', '-'.repeat(36), 'a'.repeat(36)]) {
      await expect(importer.export(id)).rejects.toMatchObject({ code: 'manifest_id' });
    }
    await expect(importer.export(randomUUID())).rejects.toMatchObject({ code: 'not_found', status: 404 });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['checksum', 'issuer', 'row-count', 'manifest-id', 'schema', 'context', 'tag', 'timestamp', 'changed-date'] as const)('rejects stored %s corruption during export, check and apply', async (kind) => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest);
    await importer.apply(batch.path, batch.checksum);
    const history = fixture.database.collection('identity_import_manifests');
    const stored = await history.findOne({ _id: manifest.manifestId });
    const context = `identity-import:${manifest.manifestId}`;
    if (kind === 'checksum') await history.updateOne({ _id: manifest.manifestId }, { $set: { checksum: '0'.repeat(64) } });
    if (kind === 'issuer') await history.updateOne({ _id: manifest.manifestId }, { $set: { oldIssuer: 'https://another-issuer.example.test/' } });
    if (kind === 'row-count') await history.updateOne({ _id: manifest.manifestId }, { $set: { rowCount: 2 } });
    if (kind === 'changed-date') await history.updateOne({ _id: manifest.manifestId }, { $set: { appliedAt: new Date(0) } });
    if (kind === 'manifest-id') {
      const changed = { ...manifest, manifestId: randomUUID() };
      await history.updateOne({ _id: manifest.manifestId }, { $set: { payload: keys.seal(changed, context), checksum: manifestChecksum(changed) } });
    }
    if (kind === 'schema') await history.updateOne({ _id: manifest.manifestId }, {
      $set: { payload: keys.seal({ ...manifest, rows: [{ ...manifest.rows[0], status: 'private-synthetic-corrupt-status' }] }, context) },
    });
    if (kind === 'context') await history.updateOne({ _id: manifest.manifestId }, { $set: { payload: keys.seal(manifest, 'identity-import:different-record') } });
    if (kind === 'tag') await history.updateOne({ _id: manifest.manifestId }, { $set: { payload: { ...stored!.payload, tag: '' } } });
    // Raw collection access intentionally violates the entity type only in this owned fixture.
    if (kind === 'timestamp') await fixture.database.connection.db!.collection<{ _id: string }>('identity_import_manifests')
      .updateOne({ _id: manifest.manifestId }, { $set: { appliedAt: 'invalid-synthetic-timestamp' } });
    const before = await snapshot();
    await expect(importer.check(batch.path)).rejects.toMatchObject({ code: 'manifest_integrity' });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_integrity' });
    await expect(importer.reconcile(batch.path)).rejects.toMatchObject({ code: 'manifest_integrity' });
    try { await importer.export(manifest.manifestId); throw new Error('The corrupted history was exported.'); }
    catch (error) {
      expect(error).toMatchObject({ code: 'manifest_integrity', message: 'The stored manifest failed its integrity check.' });
      expect(JSON.stringify(error)).not.toContain(manifest.rows[0].email);
      expect(JSON.stringify(error)).not.toContain('private-synthetic-corrupt-status');
    }
    expect(await snapshot()).toEqual(before);
  });

  it.each(['source', 'target', 'normalized-email'] as const)('flags both owners of a duplicate %s and preserves the independent row', async (duplicate) => {
    const manifest = plan([sourceRow({ oldSubject: 'auth0|Example' }), sourceRow({ oldSubject: 'auth0|example' }), sourceRow()]);
    const [first, , last] = manifest.rows;
    if (duplicate === 'source') last.oldSubject = first.oldSubject;
    if (duplicate === 'target') { last.newUserId = first.newUserId; last.newSubject = first.newSubject; }
    if (duplicate === 'normalized-email') last.email = first.email.toUpperCase();
    const batch = prepared(manifest); const before = await snapshot();
    const conflict = { state: 'conflict', reason: 'duplicate_source_target_or_email_in_batch' };
    await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: false, rows: [
      { index: 0, ...conflict }, { index: 1, state: 'ready' }, { index: 2, ...conflict },
    ] });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_conflicts' });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['identity mappings', 'import audit event'] as const)('refuses to reuse a batch ID when only its %s survives the loss of its receipt', async (survivingRecord) => {
    const source = sourceRow();
    const input = inputFile({ oldIssuer, reviewReference: 'SYNTHETIC-IMPORT-REVIEW', identities: [source] });
    const { directory, databaseName } = configureOperatorFixture(fixture);
    const path = join(directory, `manifest-${randomUUID()}.json`);
    try {
      const planned = await invokeOperator('migration:plan', '--input', input, '--output', path);
      expect(planned).toMatchObject({ code: 0, error: '' });
      expect(planned.output).not.toContain(source.oldSubject);
      const manifest: IdentityManifest = JSON.parse(readProtectedFile(path));
      const review = await invokeOperator('migration:check', '--input', path);
      expect(review).toMatchObject({ code: 0, error: '' });
      const checksum = manifestChecksum(manifest);
      expect(JSON.parse(review.output)).toMatchObject({ ready: true, checksum });
      const apply = (file: string, digest: string) => invokeOperator('migration:apply', '--confirm-database', databaseName,
        '--input', file, '--manifest-sha256', digest);
      const applied = await apply(path, checksum);
      expect(applied).toMatchObject({ code: 0, error: '' });
      expect(JSON.parse(applied.output)).toMatchObject({ applied: true, checksum });

      const db = fixture.database;
      const receipts = db.collection('identity_import_manifests');
      expect((await receipts.deleteOne({ _id: manifest.manifestId })).deletedCount).toBe(1);
      if (survivingRecord === 'import audit event') {
        expect((await db.collection('external_identities').deleteMany({ manifestId: manifest.manifestId })).deletedCount).toBe(1);
      } else {
        expect((await db.collection('audit_events').deleteOne({ target: manifest.manifestId, action: 'operator.identity_manifest_applied' })).deletedCount).toBe(1);
      }
      // Every identity in the replacement batch is different. Only the batch ID collides.
      const replacement = prepared({ ...plan([sourceRow()]), manifestId: manifest.manifestId });
      const before = await snapshot();
      const reconciliation = await invokeOperator('migration:reconcile', '--input', path);
      const output = join(directory, `mapping-${randomUUID()}.json`);
      const mapping = await invokeOperator('migration:export', '--manifest-id', manifest.manifestId, '--output', output);
      const check = await invokeOperator('migration:check', '--input', replacement.path);
      const retry = await apply(replacement.path, replacement.checksum);
      for (const result of [reconciliation, mapping, check, retry]) {
        expect(result.code).toBe(1);
        expect(result.error).toContain('[manifest_integrity]');
        expect(result.error).not.toContain(source.oldSubject);
      }
      expect(existsSync(output)).toBe(false);
      expect(await snapshot()).toEqual(before);
    } finally { restoreOperatorEnvironment(); }
  });

  it.each(['unverified', 'invalid-mailbox', 'unpaired-subject', 'unpaired-name', 'mapped-source', 'existing-target', 'email-collision', 'pending-invitation'] as const)('rejects %s and rolls back the whole batch', async (kind) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const manifest = plan([sourceRow(), sourceRow()]); const row = manifest.rows[1];
    let reason: string;
    if (kind === 'unverified') { row.emailVerified = false; reason = 'email_verification_required'; }
    else if (kind === 'invalid-mailbox') { row.email = 'a'.repeat(65) + '@example.test'; reason = 'invalid_email_address'; }
    else if (kind === 'unpaired-subject') { row.oldSubject += '\uD800'; reason = 'invalid_identity_text'; }
    else if (kind === 'unpaired-name') { row.name += '\uDFFF'; reason = 'invalid_identity_text'; }
    else if (kind === 'mapped-source') {
      await fixture.database.collection('external_identities').insertOne({ _id: randomUUID(), issuer: oldIssuer, subject: row.oldSubject, userId: actor.user._id, manifestId: randomUUID(), createdAt: new Date() });
      reason = 'source_identity_already_mapped';
    } else if (kind === 'existing-target') { row.newUserId = actor.user._id; row.newSubject = actor.user.subject; reason = 'target_identity_exists'; }
    else if (kind === 'email-collision') { row.email = actor.user.email.toUpperCase(); reason = 'email_collision_requires_explicit_review'; }
    else {
      await fixture.request('post', '/api/v1/internal/users/invitations', actor).send({ email: row.email, name: row.name, roles: ['user'] }).expect(202);
      reason = 'pending_invitation_conflict';
    }
    const batch = prepared(manifest); const before = await snapshot();
    await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: false, rows: [{ index: 0, state: 'ready' }, { index: 1, state: 'conflict', reason }] });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_conflicts' });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['email', 'verification', 'status', 'roles', 'scope', 'deleted'] as const)('rechecks a linked target after its reviewed %s changes', async (change) => {
    const actor = await fixture.createActor({ roles: ['support'] });
    const manifest = plan([sourceRow(), sourceRow({ action: 'link_existing', newUserId: actor.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP', email: actor.user.email, roles: ['support'] })]);
    const batch = prepared(manifest); await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: true });
    if (change === 'email') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { email: 'changed@example.test', emailNormalized: 'changed@example.test' } });
    if (change === 'verification') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $unset: { emailVerifiedAt: '' } });
    if (change === 'status') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { status: 'suspended' } });
    if (change === 'roles') await fixture.database.collection('role_assignments').deleteOne({ userId: actor.user._id, role: 'support' });
    if (change === 'scope') {
      await fixture.database.collection('role_assignments').updateOne({ userId: actor.user._id, role: 'support' }, { $unset: { scope: '' } });
      const checked = await importer.check(batch.path);
      expect(checked.rows[1]).toMatchObject({ state: 'conflict', reason: 'reviewed_target_roles_changed' });
    }
    if (change === 'deleted') await fixture.database.collection('users').deleteOne({ _id: actor.user._id });
    const before = await snapshot();
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_conflicts' });
    expect(await snapshot()).toEqual(before);
  });

  it('uses one snapshot for the dry run when ownership and roles change during review', async () => {
    const db = fixture.database;
    const actor = await fixture.createActor({ roles: ['support'] });
    const manifest = plan([sourceRow(), sourceRow({
      action: 'link_existing', newUserId: actor.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP',
      email: actor.user.email, roles: ['support'],
    })]);
    const batch = prepared(manifest);
    const transaction = db.transaction.bind(db);
    const pinned = vi.spyOn(db, 'transaction').mockImplementationOnce((work) => transaction(async (session) => {
      await db.primaryTime(session);
      await transaction(async (writer) => {
        await db.collection('external_identities').insertOne({
          _id: randomUUID(), issuer: oldIssuer, subject: manifest.rows[0].oldSubject,
          userId: actor.user._id, manifestId: randomUUID(), createdAt: new Date(),
        }, { session: writer });
        await db.collection('role_assignments').deleteOne({ userId: actor.user._id, role: 'support' }, { session: writer });
        return true;
      });
      return work(session);
    }));
    try {
      await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: true, rows: [{ state: 'ready' }, { state: 'ready' }] });
      expect(pinned).toHaveBeenCalledOnce();
    } finally { pinned.mockRestore(); }
    await expect(importer.check(batch.path)).resolves.toMatchObject({
      ready: false, rows: [{ reason: 'source_identity_already_mapped' }, { reason: 'reviewed_target_roles_changed' }],
    });
    expect(await events()).toHaveLength(0);
  });

  it('rechecks the linked account after a conflicting write during apply and rolls back the other rows', async () => {
    const db = fixture.database;
    const actor = await fixture.createActor({ roles: ['user'] });
    const manifest = plan([sourceRow(), sourceRow({
      action: 'link_existing', newUserId: actor.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP', email: actor.user.email,
    })]);
    const batch = prepared(manifest);
    await expect(importer.check(batch.path)).resolves.toMatchObject({ ready: true });
    const lock = db.serializeAdministration.bind(db);
    const changed = vi.spyOn(db, 'serializeAdministration').mockImplementationOnce(async (session) => {
      await lock(session);
      const email = `${randomUUID()}@example.test`;
      await db.collection('users').updateOne({ _id: actor.user._id }, { $set: { email, emailNormalized: email } });
    });
    try {
      await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_conflicts' });
      expect(changed.mock.calls.length).toBeGreaterThan(1);
    } finally { changed.mockRestore(); }
    const createdId = manifest.rows[0].newUserId;
    expect(await db.collection('users').countDocuments({ _id: createdId })).toBe(0);
    expect(await db.collection('role_assignments').countDocuments({ userId: createdId })).toBe(0);
    expect(await db.collection('external_identities').countDocuments({ manifestId: manifest.manifestId })).toBe(0);
    expect(await db.collection('identity_import_manifests').findOne({ _id: manifest.manifestId })).toBeNull();
    expect(await events()).toHaveLength(0);
  });

  it('applies and reconciles the maximum mixed batch and preserves its receipt on retry', async () => {
    const actor = await fixture.createActor({ roles: ['support'] });
    const manifest = plan([
      ...Array.from({ length: 49 }, (_, index) => sourceRow({ status: index % 2 ? 'active' : 'suspended', roles: ['support'] })),
      sourceRow({ action: 'link_existing', newUserId: actor.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP', email: actor.user.email, roles: ['support'] }),
    ]);
    const batch = prepared(manifest);
    const review = await importer.check(batch.path);
    expect(review.ready).toBe(true);
    expect(review.rows).toHaveLength(50);
    await expect(importer.apply(batch.path, review.checksum)).resolves.toMatchObject({ applied: true, rowCount: 50 });
    await expect(importer.apply(batch.path, review.checksum)).resolves.toMatchObject({ applied: false, rowCount: 50 });
    await expect(importer.reconcile(batch.path)).resolves.toMatchObject({
      matchesImport: true, matchingRows: 50, storedMappingCount: 50, suspendedNow: 25, differences: [],
    });
    expect(await events()).toHaveLength(1);
  });

  it('rolls back created users, explicit links, write guards, encrypted manifest and audit together', async () => {
    const actor = await fixture.createActor({ roles: ['user'] });
    const manifest = plan([sourceRow(), sourceRow({ action: 'link_existing', newUserId: actor.user._id, ownershipReference: 'SYNTHETIC-OWNERSHIP', email: actor.user.email })]);
    const batch = prepared(manifest); const before = await snapshot(); const append = audit.append.bind(audit);
    const fault = vi.spyOn(audit, 'append').mockImplementation(async (event, session) => {
      const id = await append(event, session);
      if (event.action === 'operator.identity_manifest_applied') throw new Error('Synthetic identity import audit failure');
      return id;
    });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toThrow('Synthetic identity import audit failure');
    expect(await snapshot()).toEqual(before);
    fault.mockRestore();
    await expect(importer.apply(batch.path, batch.checksum)).resolves.toMatchObject({ applied: true, rowCount: 2 });
    expect(await events()).toHaveLength(1);
  });

  it('serializes same-manifest retries from the first administration write', async () => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest);
    const peer = new IdentityImportService(fixture.database, keys, fixture.settings, audit);
    const result = await Promise.all([importer.apply(batch.path, batch.checksum), peer.apply(batch.path, batch.checksum)]);
    expect(result.filter(entry => entry.applied)).toHaveLength(1);
    expect(await fixture.database.collection('users').countDocuments({ _id: manifest.rows[0].newUserId })).toBe(1);
    expect(await events()).toHaveLength(1);
  });

  it.each(['invitation', 'import'] as const)('preserves the winning %s when an independent API invites a reviewed address', async (winner) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const manifest = plan([sourceRow(), sourceRow()]);
    const batch = prepared(manifest);
    const row = manifest.rows[1];
    const db = fixture.database;
    const lock = db.serializeAdministration.bind(db);
    await withKeyReplica(fixture, {}, async (peer) => {
      const invite = () => peer.request('post', '/api/v1/internal/users/invitations', actor)
        .send({ email: row.email.toUpperCase(), name: row.name, roles: ['support'] });
      if (winner === 'invitation') {
        const overlap = vi.spyOn(db, 'serializeAdministration').mockImplementationOnce(async (session) => {
          await db.primaryTime(session);
          await invite().expect(202);
          await lock(session);
        });
        try {
          await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_conflicts' });
          expect(overlap.mock.calls.length).toBeGreaterThan(1);
        } finally { overlap.mockRestore(); }
      } else {
        // Start the peer request only once the importer holds the shared administration lock.
        let notifyHeld!: () => void;
        const held = new Promise<void>((resolve) => { notifyHeld = resolve; });
        const overlap = vi.spyOn(db, 'serializeAdministration').mockImplementationOnce(async (session) => {
          await lock(session);
          notifyHeld();
        });
        try {
          const [, denied] = await Promise.all([
            importer.apply(batch.path, batch.checksum), held.then(() => invite().expect(409)),
          ]);
          expect(denied.body.error.code).toBe('account_exists');
        } finally { overlap.mockRestore(); }
      }
    });
    const imported = winner === 'import';
    const targetIds = manifest.rows.map((entry) => entry.newUserId);
    expect(await db.collection('users').countDocuments({ _id: { $in: targetIds } })).toBe(imported ? 2 : 0);
    expect(await db.collection('role_assignments').countDocuments({ userId: { $in: targetIds } })).toBe(imported ? 2 : 0);
    expect(await db.collection('external_identities').countDocuments({ manifestId: manifest.manifestId })).toBe(imported ? 2 : 0);
    expect(await db.collection('identity_import_manifests').countDocuments({ _id: manifest.manifestId })).toBe(imported ? 1 : 0);
    expect(await events()).toHaveLength(imported ? 1 : 0);
    expect(await db.collection('invitations').countDocuments({ emailNormalized: row.email.toLowerCase(), status: 'pending' })).toBe(imported ? 0 : 1);
    expect(await db.collection('mail_outbox').countDocuments({})).toBe(imported ? 0 : 1);
  });

  it('requires the checksum of the exact projected manifest and rejects edits after review', async () => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest); const before = await snapshot();
    for (const checksum of [undefined, '', 'A'.repeat(64), '0'.repeat(64)]) await expect(importer.apply(batch.path, checksum)).rejects.toMatchObject({ code: 'manifest_confirmation' });
    manifest.rows[0].status = 'suspended'; writeFileSync(batch.path, JSON.stringify(manifest));
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'manifest_confirmation' });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['self', 'google'] as const)('refuses the %s issuer instead of bypassing its ownership flow', async (kind) => {
    const manifest = plan([sourceRow()], kind === 'self' ? `${fixture.settings.origin}/different-path` : 'https://accounts.google.com');
    const batch = prepared(manifest); const before = await snapshot();
    await expect(importer.check(batch.path)).rejects.toMatchObject({ code: 'migration_source' });
    await expect(importer.apply(batch.path, batch.checksum)).rejects.toMatchObject({ code: 'migration_source' });
    expect(await snapshot()).toEqual(before);
  });

  it.each(['relative', 'symlink', 'shared-permissions', 'malformed-json', 'malformed-utf8'] as const)('rejects %s input with a bounded error and no import', async (kind) => {
    const manifest = plan([sourceRow()]); const batch = prepared(manifest); let path = batch.path;
    if (kind === 'relative') path = relative(process.cwd(), path);
    if (kind === 'symlink') { path = `${batch.path}.link`; symlinkSync(batch.path, path); }
    if (kind === 'shared-permissions') chmodSync(path, 0o644);
    if (kind === 'malformed-json') writeFileSync(path, '{"privateSyntheticValue":"do-not-echo"');
    if (kind === 'malformed-utf8') {
      const bytes = Buffer.from(JSON.stringify(manifest));
      bytes[bytes.indexOf(manifest.rows[0].oldSubject)] = 0xff;
      writeFileSync(path, bytes);
    }
    const before = await snapshot();
    await expect(importer.check(path)).rejects.toMatchObject({ code: 'operator_input' });
    try { await importer.apply(path, batch.checksum); throw new Error('The malformed input was accepted.'); }
    catch (error) {
      expect(error).toMatchObject({ code: 'operator_input' });
      expect(JSON.stringify(error)).not.toMatch(/do-not-echo|privateSyntheticValue/);
    }
    expect(await snapshot()).toEqual(before);
  });
});
