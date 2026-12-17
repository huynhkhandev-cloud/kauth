import { randomUUID } from 'node:crypto';
import { ObjectId } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { readAuditPage } from '../src/audit/audit-query.js';
import { assertRuntimeAvailable, readRestoreState, RESTORE_PHASES, RESTORE_STATE_ID } from '../src/database/restore-state.js';
import { MetricsService } from '../src/health/metrics.service.js';
import { RestoreService } from '../src/operator/restore.service.js';
import { SecurityContext } from '../src/security/security-context.js';
import { createDatabaseFixture, type DatabaseFixture } from './support/database-fixture.js';
import { createKeyFixture, type KeyFixture } from './support/key-fixture.js';
import { seedRestoreRecords, type RestoreFixtureRecord } from './support/restore-records.js';

describe('restore invalidation and reconciliation (isolated MongoDB)', () => {
  let fixture: DatabaseFixture;
  let keyFixture: KeyFixture;
  let audit: AuditService;
  let restore: RestoreService;

  beforeAll(async () => {
    fixture = await createDatabaseFixture();
    try { keyFixture = createKeyFixture(); }
    catch (error) { await fixture.close(); throw error; }
  });
  beforeEach(async () => {
    await fixture.reset();
    audit = new AuditService(fixture.database, keyFixture.settings, new SecurityContext(), new MetricsService());
    restore = new RestoreService(fixture.database, audit);
  });
  afterAll(async () => {
    try { await fixture?.close(); }
    finally { keyFixture?.close(); }
  });

  const db = () => fixture.connection.db!;
  const state = () => readRestoreState(db());
  const collection = (name: string) => db().collection<RestoreFixtureRecord>(name);
  const records = (name: string) => collection(name).find({}).sort({ _id: 1 }).toArray();
  const seed = () => seedRestoreRecords(db(), keyFixture.keys);
  const complete = (operationId: string) => restore.complete(operationId, true, true, true, 'SYNTHETIC-RESTORE-REVIEW');

  async function drain(operationId: string, size = '2') {
    // An explicit ceiling makes a stuck cursor fail the case instead of looping forever.
    for (let page = 0; page < 100; page++) {
      const result = await restore.batch(operationId, size, true);
      expect(result.processedThisBatch).toBeLessThanOrEqual(Number(size));
      expect(result.trafficBlocked).toBe(true);
      await expect(assertRuntimeAvailable(db())).rejects.toMatchObject({ code: 'restore_reconciliation_required' });
      if (result.status === 'reconciling') return result;
    }
    throw new Error('The bounded synthetic restore did not reach reconciliation.');
  }

  function failAuditAfterInsert(action: string) {
    const append = audit.append.bind(audit);
    return vi.spyOn(audit, 'append').mockImplementation(async (event, session) => {
      const id = await append(event, session);
      if (event.action === action) throw new Error('Synthetic restore audit failure');
      return id;
    });
  }

  it.each(['reenroll', 'preserve-verified'] as const)('invalidates restored authorization and preserves reconciliation data with %s', async (policy) => {
    const before = await seed();
    await expect(restore.status()).resolves.toEqual({ status: 'not_started', trafficBlocked: false });
    await expect(assertRuntimeAvailable(db())).resolves.toBeUndefined();
    const started = await restore.start(policy, true, policy === 'preserve-verified');
    const result = await drain(started.operationId);
    expect(result).toMatchObject({ status: 'reconciling', phase: null, completedPhases: RESTORE_PHASES.length, trafficBlocked: true });
    for (const phase of RESTORE_PHASES) {
      expect(result.processed[phase]).toBe(phase === 'webauthn_credentials' && policy === 'preserve-verified' ? 0 : before[phase].length);
    }

    for (const row of before.users) {
      expect(await collection('users').findOne({ _id: row._id })).toEqual({
        ...row, credentialVersion: 5, sessionVersion: 8, updatedAt: expect.any(Date),
        ...(policy === 'reenroll' ? { requireMfaEnrollment: true } : {}),
      });
    }
    expect(await records('client_policies')).toEqual([{ ...before.client_policies[0], version: 4, updatedAt: expect.any(Date) }]);
    for (const name of ['password_credentials', 'role_assignments', 'external_identities', 'identity_import_manifests']) {
      expect(await records(name)).toEqual(before[name]);
    }
    // These sealed values are synthetic payloads, not proof of restored passwords or enrolled factors.
    const policyRow = await fixture.database.collection('client_policies').findOne({ _id: 'restore-policy' });
    expect(keyFixture.keys.open(policyRow!.metadata, 'client:restore-policy')).toEqual({ synthetic: 'client:restore-policy' });
    for (const name of ['oidc_objects', 'portal_sessions', 'action_tokens', 'portal_login_transactions', 'webauthn_challenges']) {
      const changedAt = name === 'oidc_objects' ? 'destroyedAt' : name === 'portal_sessions' ? 'revokedAt' : 'consumedAt';
      for (const row of before[name]) expect(await collection(name).findOne({ _id: row._id })).toEqual({ ...row, [changedAt]: expect.any(Date) });
    }
    expect(await records('authentication_transactions')).toEqual([{ ...before.authentication_transactions[0], stage: 'aborted', version: 7 }]);
    expect(await records('google_login_transactions')).toEqual([{ ...before.google_login_transactions[0], status: 'consumed' }]);
    for (const row of before.invitations) {
      expect(await collection('invitations').findOne({ _id: row._id })).toEqual({ ...row, status: row.status === 'pending' ? 'revoked' : row.status });
    }
    for (const row of before.mail_outbox) {
      const expected = { ...row };
      if (row.status === 'pending' || row.status === 'processing') {
        expected.status = 'dead'; delete expected.leaseOwner; delete expected.leaseUntil;
      }
      expect(await collection('mail_outbox').findOne({ _id: row._id })).toEqual(expected);
    }
    for (const row of before.mfa_factors) {
      const expected = { ...row };
      if (row.status === 'pending' || (row.status === 'active' && policy === 'reenroll')) {
        expected.status = 'revoked'; expected.updatedAt = expect.any(Date);
        delete expected.secret; delete expected.enrollmentBinding; delete expected.expiresAt;
      }
      expect(await collection('mfa_factors').findOne({ _id: row._id })).toEqual(expected);
    }
    expect(await records('webauthn_credentials')).toEqual(policy === 'reenroll' ? [] : before.webauthn_credentials);
    expect(await records('recovery_codes')).toEqual([]); expect(await records('browser_bindings')).toEqual([]);
    for (const row of before.recovery_requests) {
      expect(await collection('recovery_requests').findOne({ _id: row._id })).toEqual({ ...row, status: ['pending', 'approved'].includes(String(row.status)) ? 'cancelled' : row.status });
    }

    const checkpoint = await state();
    const auditCount = await fixture.database.collection('audit_events').countDocuments({});
    await expect(restore.batch(started.operationId, '2', true)).resolves.toMatchObject({ status: 'reconciling', processedThisBatch: 0 });
    expect(await state()).toEqual(checkpoint);
    expect(await fixture.database.collection('audit_events').countDocuments({})).toBe(auditCount);
    await expect(complete(started.operationId)).resolves.toMatchObject({ status: 'complete', trafficBlocked: false, reviewReference: 'SYNTHETIC-RESTORE-REVIEW' });
    await expect(assertRuntimeAvailable(db())).resolves.toBeUndefined();
    const completedState = await state();
    await complete(started.operationId);
    await expect(restore.batch(started.operationId, '2', true)).resolves.toMatchObject({ status: 'complete', processedThisBatch: 0 });
    expect(await state()).toEqual(completedState);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.restore_reconciled' })).toBe(1);
    const events = await fixture.database.collection('audit_events').find({}).toArray();
    expect(events.every((event) => event.actor === 'operator:cli' && event.target === started.operationId && event.outcome === 'success')).toBe(true);
    const pages = events.filter((event) => event.action === 'operator.restore_batch');
    expect(pages.reduce((count, event) => count + Number(event.metadata.count), 0)).toBe(Object.values(result.processed).reduce((sum, count) => sum + count, 0));
  }, 60000);

  it('keeps original invalidation dates and timestamps new markers with the committed MongoDB checkpoint', async () => {
    const snapshot = await seed();
    const original = new Date('2025-01-02T03:04:05.678Z');
    const markers = [
      ['oidc_objects', 'destroyedAt'], ['portal_sessions', 'revokedAt'], ['action_tokens', 'consumedAt'],
      ['portal_login_transactions', 'consumedAt'], ['webauthn_challenges', 'consumedAt'],
    ] as const;
    for (const [name, field] of markers) {
      await collection(name).updateOne({ _id: snapshot[name][0]._id }, { $set: { [field]: original } });
    }
    const objects = collection('oidc_objects');
    await objects.updateOne({ _id: snapshot.oidc_objects[1]._id }, { $set: { destroyedAt: null } });
    const guard = () => fixture.database.collection('system_state').findOne({ _id: 'administration' });
    const started = await restore.start('reenroll', true, false);
    expect(started.startedAt).toEqual((await guard())?.updatedAt);
    const events = fixture.database.collection('audit_events');
    expect((await events.findOne({ target: started.operationId, action: 'operator.restore_started' }))?.at).toEqual(started.startedAt);
    for (const phase of RESTORE_PHASES) {
      const batch = await restore.batch(started.operationId, '500', true);
      expect(batch.updatedAt).toEqual((await guard())?.updatedAt);
      const event = await events.findOne({ target: started.operationId, action: 'operator.restore_batch', 'metadata.reason': phase });
      expect(event?.at).toEqual(batch.updatedAt);
      if (phase === 'oidc_objects') {
        expect(batch.processedThisBatch).toBe(snapshot.oidc_objects.length);
        for (const row of snapshot.oidc_objects.slice(1)) {
          expect((await objects.findOne({ _id: row._id }))?.destroyedAt).toEqual(batch.updatedAt);
        }
      }
    }
    const completed = await complete(started.operationId);
    expect(completed.completedAt).toEqual((await guard())?.updatedAt);
    for (const [name, field] of markers) {
      expect((await collection(name).findOne({ _id: snapshot[name][0]._id }))?.[field]).toEqual(original);
    }
  }, 60000);

  it('resumes a committed cursor in a new service instance and serializes overlapping pages without double increments', async () => {
    await seed();
    const { operationId } = await restore.start('reenroll', true, false);
    await restore.batch(operationId, '1', true);
    expect(await state()).toMatchObject({ phase: 0, afterId: 'restore-user-a', processed: { users: 1 } });
    restore = new RestoreService(fixture.database, audit);
    const peer = new RestoreService(fixture.database, audit);
    const pages = await Promise.all([restore.batch(operationId, '1', true), peer.batch(operationId, '1', true)]);
    expect(pages.map((page) => page.processedThisBatch)).toEqual([1, 1]);
    expect(await state()).toMatchObject({ phase: 0, afterId: 'restore-user-c', processed: { users: 3 } });
    await expect(restore.batch(operationId, '1', true)).resolves.toMatchObject({ phase: 'client_policies', processedThisBatch: 0 });
    expect((await state())?.afterId).toBeUndefined();
    for (const row of await records('users')) expect(row).toMatchObject({ credentialVersion: 5, sessionVersion: 8 });
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.restore_batch' })).toBe(4);
    await expect(restore.start('reenroll', true, false)).rejects.toMatchObject({ code: 'restore_in_progress' });
  });

  it('rolls back the start record and its audit together, leaving a retry available', async () => {
    const fault = failAuditAfterInsert('operator.restore_started');
    await expect(restore.start('reenroll', true, false)).rejects.toThrow('Synthetic restore audit failure');
    expect(await state()).toBeNull();
    expect(await records('system_state')).toEqual([]);
    expect(await fixture.database.collection('audit_events').countDocuments({})).toBe(0);
    fault.mockRestore();
    await expect(restore.start('reenroll', true, false)).resolves.toMatchObject({ status: 'invalidating', trafficBlocked: true });
  });

  it('rolls back a page, cursor and audit before retrying that same page once', async () => {
    const before = await seed();
    const { operationId } = await restore.start('reenroll', true, false);
    const checkpoint = await state();
    const fault = failAuditAfterInsert('operator.restore_batch');
    await expect(restore.batch(operationId, '2', true)).rejects.toThrow('Synthetic restore audit failure');
    expect(await records('users')).toEqual(before.users); expect(await state()).toEqual(checkpoint);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.restore_batch' })).toBe(0);
    fault.mockRestore();
    await restore.batch(operationId, '2', true);
    expect(await state()).toMatchObject({ afterId: 'restore-user-b', processed: { users: 2 } });
    expect(await collection('users').findOne({ _id: 'restore-user-a' })).toMatchObject({ credentialVersion: 5, sessionVersion: 8 });
    expect(await collection('users').findOne({ _id: 'restore-user-c' })).toEqual(before.users[2]);
  });

  it('keeps reconciliation closed when completion audit fails and permits a new operation only after completion', async () => {
    const { operationId } = await restore.start('reenroll', true, false);
    await drain(operationId);
    const checkpoint = await state();
    const fault = failAuditAfterInsert('operator.restore_reconciled');
    await expect(complete(operationId)).rejects.toThrow('Synthetic restore audit failure');
    expect(await state()).toEqual(checkpoint);
    await expect(assertRuntimeAvailable(db())).rejects.toMatchObject({ code: 'restore_reconciliation_required' });
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.restore_reconciled' })).toBe(0);
    fault.mockRestore();
    await complete(operationId);
    const previous = await state();
    const next = await restore.start('preserve-verified', true, true);
    expect(next.operationId).not.toBe(operationId);
    expect(await state()).toMatchObject({ status: 'invalidating', phase: 0, version: previous!.version + 1, processed: {} });
    await expect(restore.batch(operationId, '1', true)).rejects.toMatchObject({ code: 'restore_operation' });
  });

  it('requires explicit offline and factor-policy attestations before creating maintenance state', async () => {
    for (const policy of [undefined, 'preserve', '']) await expect(restore.start(policy, true, true)).rejects.toMatchObject({ code: 'restore_factor_policy' });
    await expect(restore.start('reenroll', false, true)).rejects.toMatchObject({ code: 'restore_offline_required' });
    await expect(restore.start('preserve-verified', true, false)).rejects.toMatchObject({ code: 'restore_factor_review' });
    expect(await state()).toBeNull(); expect(await fixture.database.collection('audit_events').countDocuments({})).toBe(0);
  });

  it('rejects wrong operation IDs, unbounded page sizes and premature or unreviewed completion without moving the checkpoint', async () => {
    const { operationId } = await restore.start('reenroll', true, false);
    const checkpoint = await state();
    for (const id of [undefined, 'not-a-uuid', randomUUID()]) await expect(restore.batch(id, '1', true)).rejects.toMatchObject({ code: 'restore_operation' });
    for (const size of ['', '0', '-1', '501', '1.5', 'NaN', 'Infinity']) await expect(restore.batch(operationId, size, true)).rejects.toMatchObject({ code: 'batch_size' });
    await expect(restore.batch(operationId, '1', false)).rejects.toMatchObject({ code: 'restore_offline_required' });
    await expect(restore.complete(operationId, false, true, true, 'SYNTHETIC-REVIEW')).rejects.toMatchObject({ code: 'restore_offline_required' });
    await expect(complete(operationId)).rejects.toMatchObject({ code: 'restore_incomplete' });
    expect(await state()).toEqual(checkpoint);
    await drain(operationId);
    const reconciling = await state();
    await expect(restore.complete(operationId, true, false, true, 'SYNTHETIC-REVIEW')).rejects.toMatchObject({ code: 'restore_review_required' });
    await expect(restore.complete(operationId, true, true, false, 'SYNTHETIC-REVIEW')).rejects.toMatchObject({ code: 'restore_review_required' });
    for (const reference of [undefined, 'short', ' '.repeat(12), 'x'.repeat(161), 'SYNTHETIC\nREVIEW', 'SYNTHETIC\tCASE', 'SYNTHETIC\u2028CASE', 'SYNTHETIC\uD800']) {
      await expect(restore.complete(operationId, true, true, true, reference)).rejects.toMatchObject({ code: 'restore_review_required' });
    }
    expect(await state()).toEqual(reconciling);
  }, 60000);

  it('retains the exact completed review in the audit history after a new restore starts', async () => {
    const { operationId } = await restore.start('reenroll', true, false);
    await drain(operationId);
    const prefix = 'SYNTHETIC-CASE-'.padEnd(158, 'X');
    const reference = prefix + '📁';
    const confirm = (id: string) => restore.complete(operationId, true, true, true, id);
    const completed = await confirm(reference);
    expect(completed.reviewReference).toBe(reference);
    await expect(confirm(reference)).resolves.toEqual(completed);
    await expect(confirm(prefix + 'AB')).rejects.toMatchObject({ code: 'restore_review_conflict' });
    expect(await restore.status()).toEqual(completed);
    await restore.start('reenroll', true, false);
    const action = 'operator.restore_reconciled';
    expect(await fixture.database.collection('audit_events').countDocuments({ target: operationId, action })).toBe(1);
    const instant = completed.completedAt!.toISOString();
    const page = await readAuditPage(fixture.database, { action, limit: 1, from: instant, to: instant });
    expect(page.items).toEqual([expect.objectContaining({ target: operationId, at: instant, metadata: { count: 0, reason: reference } })]);
  }, 60000);

  it('accepts an exact retry of a previously completed legacy review', async () => {
    const legacyReference = 'SYNTHETIC\tOLD-CASE';
    const operationId = randomUUID();
    const now = new Date();
    await collection('system_state').insertOne({
      _id: RESTORE_STATE_ID, format: 1, version: 20, operationId, status: 'complete',
      factorPolicy: 'reenroll', phase: RESTORE_PHASES.length,
      processed: Object.fromEntries(RESTORE_PHASES.map((phase) => [phase, 0])),
      startedAt: now, updatedAt: now, completedAt: now, reviewReference: legacyReference,
    });
    await expect(assertRuntimeAvailable(db())).resolves.toBeUndefined();
    await expect(restore.complete(operationId, true, true, true, legacyReference)).resolves.toMatchObject({
      status: 'complete', reviewReference: legacyReference,
    });
    expect(await fixture.database.collection('audit_events').countDocuments({ target: operationId })).toBe(0);
  });

  it.each(['empty', 'objectId'] as const)('rejects a %s identifier before writing invalid progress or mutating its page', async (kind) => {
    const id = kind === 'empty' ? '' : new ObjectId();
    const raw = db().collection<{ _id: string | ObjectId; subject: string; emailNormalized: string; credentialVersion: number; sessionVersion: number }>('users');
    const row = { _id: id, subject: 'synthetic-invalid-id', emailNormalized: 'invalid-id@example.test', credentialVersion: 4, sessionVersion: 7 };
    await raw.insertOne(row);
    const { operationId } = await restore.start('reenroll', true, false);
    const checkpoint = await state();
    await expect(restore.batch(operationId, '1', true)).rejects.toMatchObject({ code: 'restore_identifier' });
    expect(await raw.findOne({ _id: id })).toEqual(row); expect(await state()).toEqual(checkpoint);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.restore_batch' })).toBe(0);
    await expect(assertRuntimeAvailable(db())).rejects.toMatchObject({ code: 'restore_reconciliation_required' });
  });

  it('does not skip a non-string BSON identifier after the committed string cursor', async () => {
    await seed();
    const raw = db().collection<{ _id: ObjectId; subject: string; emailNormalized: string; credentialVersion: number; sessionVersion: number }>('users');
    const row = { _id: new ObjectId(), subject: 'synthetic-after-cursor', emailNormalized: 'after-cursor@example.test', credentialVersion: 4, sessionVersion: 7 };
    await raw.insertOne(row);
    const { operationId } = await restore.start('reenroll', true, false);
    await restore.batch(operationId, '3', true);
    const checkpoint = await state();
    expect(checkpoint).toMatchObject({ phase: 0, afterId: 'restore-user-c', processed: { users: 3 } });
    await expect(restore.batch(operationId, '3', true)).rejects.toMatchObject({ code: 'restore_identifier' });
    expect(await state()).toEqual(checkpoint); expect(await raw.findOne({ _id: row._id })).toEqual(row);
    for (const user of await fixture.database.collection('users').find({ _id: { $in: ['restore-user-a', 'restore-user-b', 'restore-user-c'] } }).toArray()) {
      expect(user).toMatchObject({ credentialVersion: 5, sessionVersion: 8 });
    }
  });

  it.each([
    { afterId: '' }, { phase: RESTORE_PHASES.length }, { format: 2 }, { status: 'complete' }, { unexpected: true },
    { phase: 1, processed: {} }, { phase: 1, processed: { users: 0, invitations: 1 } },
    { phase: 1, processed: { unknown: 1 } }, { phase: 1, processed: { users: 2, client_policies: 1 } },
    { afterId: 'restore-user-a', processed: { users: 0 } }, { completedAt: new Date() },
    { reviewReference: 'SYNTHETIC-EARLY-REVIEW' },
    { phase: RESTORE_PHASES.length, status: 'reconciling', processed: Object.fromEntries(RESTORE_PHASES.map(phase => [phase, 0])), afterId: 'leftover-cursor' },
    { phase: RESTORE_PHASES.length, status: 'reconciling', factorPolicy: 'preserve-verified', processed: Object.fromEntries(RESTORE_PHASES.map(phase => [phase, phase === 'webauthn_credentials' ? 1 : 0])) },
  ])('fails closed on malformed stored maintenance state: %j', async (patch) => {
    const { operationId } = await restore.start('reenroll', true, false);
    await collection('system_state').updateOne({ _id: RESTORE_STATE_ID }, { $set: patch });
    const broken = await records('system_state');
    await expect(restore.status()).rejects.toMatchObject({ code: 'restore_state_invalid' });
    await expect(assertRuntimeAvailable(db())).rejects.toMatchObject({ code: 'restore_state_invalid' });
    await expect(restore.batch(operationId, '2', true)).rejects.toMatchObject({ code: 'restore_state_invalid' });
    await expect(complete(operationId)).rejects.toMatchObject({ code: 'restore_state_invalid' });
    expect(await records('system_state')).toEqual(broken);
  });
});
