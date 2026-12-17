import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyringService } from '../src/security/keyring.service.js';
import type { HttpActor, HttpFixture } from './support/http-fixture.js';
import { createReplicaCluster } from './support/replica-cluster.js';
import { createPasswordIdentity, enrollExistingTotp, ProtocolBrowser } from './support/oidc-flow.js';
import { preparePortalCallback } from './support/portal-flow.js';

describe('administrative transactions across API replicas', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  beforeAll(async () => { cluster = await createReplicaCluster(); });
  beforeEach(async () => { await cluster.shared.reset(); });
  afterAll(async () => { await cluster?.close(); });

  function change(api: HttpFixture, actor: HttpActor, operation: 'suspend' | 'revoke', target = actor) {
    if (operation === 'suspend') {
      return api.request('patch', `/api/v1/internal/users/${target.user._id}/status`, actor).send({ status: 'suspended' });
    }
    return api.request('delete', `/api/v1/internal/roles/${target.user._id}/security_admin`, actor).send({});
  }

  it('keeps the current session when an operator submits the existing status and roles', async () => {
    const { shared, owner, peer } = cluster;
    const admin = await shared.createActor({ roles: ['security_admin'] });
    const target = await shared.createActor();
    const statusPath = `/api/v1/internal/users/${target.user._id}/status`;
    const rolePath = `/api/v1/internal/roles/${target.user._id}`;
    await peer.request('patch', statusPath, target).send({ status: 'active' }).expect(403);
    await peer.request('patch', statusPath, admin).send({ status: 'active' }).expect(204);
    await owner.request('put', `${rolePath}/user`, admin).send({}).expect(204);
    await peer.request('delete', `${rolePath}/support`, admin).send({}).expect(204);
    await owner.request('get', '/api/v1/portal/session', target).expect(200);
    const db = shared.database;
    expect((await db.collection('users').findOne({ _id: target.user._id }))?.sessionVersion).toBe(target.user.sessionVersion);
    expect(await db.collection('mail_outbox').countDocuments()).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ target: target.user._id, action: {
      $in: ['account.sessions_revoked', 'admin.account_active', 'admin.role_assigned', 'admin.role_revoked'],
    } })).toBe(0);
  });

  it('revokes sessions and queues one notice per committed role or status transition across replicas', async () => {
    const { shared, owner, peer } = cluster;
    const admin = await shared.createActor({ roles: ['security_admin'] });
    const target = await shared.createActor();
    const rolePath = `/api/v1/internal/roles/${target.user._id}/support`;
    const statusPath = `/api/v1/internal/users/${target.user._id}/status`;
    const changes = [
      { method: 'put', path: rolePath, body: {}, event: 'admin.role_assigned' },
      { method: 'delete', path: rolePath, body: {}, event: 'admin.role_revoked' },
      { method: 'patch', path: statusPath, body: { status: 'suspended' }, event: 'admin.account_suspended' },
      { method: 'patch', path: statusPath, body: { status: 'active' }, event: 'admin.account_active' },
    ] as const;
    const db = shared.database;
    for (const [index, operation] of changes.entries()) {
      await Promise.all([owner, peer].map((api) => api.request(operation.method, operation.path, admin).send(operation.body).expect(204)));
      const user = await db.collection('users').findOne({ _id: target.user._id });
      expect(user?.sessionVersion).toBe(target.user.sessionVersion + index + 1);
      expect(user?.status).toBe(operation.event === 'admin.account_suspended' ? 'suspended' : 'active');
      expect(await db.collection('role_assignments').countDocuments({ userId: target.user._id, role: 'support', scope: 'global' }))
        .toBe(operation.event === 'admin.role_assigned' ? 1 : 0);
      expect(await db.collection('audit_events').countDocuments({ action: operation.event, actor: admin.user._id, target: target.user._id })).toBe(1);
      expect(await db.collection('audit_events').countDocuments({ action: 'account.sessions_revoked', target: target.user._id })).toBe(index + 1);
      expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(index + 1);
    }
    await peer.request('get', '/api/v1/portal/session', target).expect(401);
  });

  it('preserves a sign-in completed between a role change and a retry', async () => {
    const { owner, peer } = cluster;
    const admin = await owner.createActor({ roles: ['security_admin'] });
    const identity = await createPasswordIdentity(peer);
    const secret = await enrollExistingTotp(peer, identity.user);
    const rolePath = `/api/v1/internal/roles/${identity.user._id}/support`;
    await owner.request('put', rolePath, admin).send({}).expect(204);

    const browser = new ProtocolBrowser(peer);
    const flow = await preparePortalCallback(peer, browser, identity, secret);
    await browser.request('get', flow.callback).expect(303);
    await peer.request('put', rolePath, admin).send({}).expect(204);
    const portalId = owner.settings.get('KSSO_PORTAL_CLIENT_ID');
    await owner.request('patch', `/api/v1/internal/clients/${portalId}/status`, admin).send({ status: 'active' }).expect(204);
    const profile = await browser.request('get', '/api/v1/portal/session').expect(200);
    expect(profile.body.roles).toContain('support');
    await browser.request('get', '/api/v1/internal/users').expect(200);
  });

  it.each(['suspend', 'revoke'] as const)('protects the remaining administrator when the other replica commits %s', async (operation) => {
    const { owner, peer, shared } = cluster;
    const first = await shared.createActor({ roles: ['security_admin'] });
    const second = await shared.createActor({ roles: ['security_admin'] });
    const db = shared.database;
    const guard = db.serializeAdministration.bind(db);
    let attempts = 0;
    // Give the owner a snapshot containing both administrators, then let the
    // independent peer commit its own removal before the owner takes the guard.
    const overlap = vi.spyOn(db, 'serializeAdministration').mockImplementation(async (session) => {
      if (++attempts === 1) {
        expect(await db.collection('system_state').findOne({ _id: 'administration' }, { session })).toBeNull();
        await change(peer, second, operation).expect(204);
      }
      await guard(session);
    });
    const remainingOperation = operation === 'suspend' ? 'revoke' : 'suspend';
    const denied = await change(owner, first, remainingOperation).expect(409);
    overlap.mockRestore();
    expect(denied.body.error.code).toBe('last_security_admin');
    expect(attempts).toBeGreaterThan(1);

    expect(await db.collection('system_state').findOne({ _id: 'administration' })).toMatchObject({ version: 1 });
    expect(await db.collection('users').findOne({ _id: first.user._id })).toMatchObject({ status: 'active', sessionVersion: first.user.sessionVersion });
    expect(await db.collection('role_assignments').countDocuments({ userId: first.user._id, role: 'security_admin', scope: 'global' })).toBe(1);
    expect(await db.collection('users').findOne({ _id: second.user._id })).toMatchObject({
      status: operation === 'suspend' ? 'suspended' : 'active', sessionVersion: second.user.sessionVersion + 1,
    });
    expect(await db.collection('role_assignments').countDocuments({ userId: second.user._id, role: 'security_admin' })).toBe(operation === 'suspend' ? 1 : 0);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    const actions = ['admin.account_suspended', 'admin.role_revoked'];
    const changes = await db.collection('audit_events').find({ action: { $in: actions } }).toArray();
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ actor: second.user._id, target: second.user._id, outcome: 'success' });
    const events = await db.collection('audit_events').find({ requestId: denied.headers['x-request-id'] }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'authorization.rejected', actor: first.user._id, outcome: 'failure', metadata: { reason: 'last_security_admin' } });
    for (const api of [owner, peer]) {
      await api.request('get', '/api/v1/internal/users', first).expect(200);
      await api.request('get', '/api/v1/internal/users', second).expect(401);
    }
  });

  it('rechecks an authenticated operator after another replica revokes the role', async () => {
    const { owner, peer, shared } = cluster;
    const operator = await shared.createActor({ roles: ['security_admin'] });
    const reviewer = await shared.createActor({ roles: ['security_admin'] });
    const target = await shared.createActor();
    const db = shared.database;
    const guard = db.serializeAdministration.bind(db);
    // The HTTP guard has accepted the operator. The service has yet to lock the account.
    vi.spyOn(db, 'serializeAdministration').mockImplementationOnce(async (session) => {
      await change(peer, reviewer, 'revoke', operator).expect(204);
      await guard(session);
    });
    const denied = await change(owner, operator, 'suspend', target).expect(401);
    expect(denied.body.error.code).toBe('unauthenticated');
    expect(await db.collection('users').findOne({ _id: target.user._id })).toEqual(target.user);
    expect(await db.collection('audit_events').countDocuments({ action: 'admin.account_suspended' })).toBe(0);
    expect(await db.collection('audit_events').findOne({ requestId: denied.headers['x-request-id'] })).toMatchObject({
      actor: operator.user._id, action: 'authorization.rejected', metadata: { reason: 'unauthenticated' },
    });
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    await owner.request('get', '/api/v1/me', target).expect(200);
    await peer.request('get', '/api/v1/internal/users', operator).expect(401);
  });

  it.each([
    { stage: 'approval', change: 'cancellation' },
    { stage: 'completion', change: 'cancellation' },
    { stage: 'approval', change: 'new recovery codes' },
    { stage: 'completion', change: 'new recovery codes' },
  ])('honors $change on a peer during recovery $stage', async ({ stage, change }) => {
    const { owner, peer, shared } = cluster;
    const db = shared.database;
    const requester = await shared.createActor({ roles: ['support'] });
    const first = await shared.createActor({ roles: ['security_admin'] });
    const second = await shared.createActor({ roles: ['security_admin'] });
    const target = await shared.createActor();
    const created = await peer.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, requester)
      .send({ evidenceReference: 'fixture-case/replica-cancellation' }).expect(201);
    const id: unknown = created.body.id;
    if (typeof id !== 'string') throw new Error('Expected a recovery request ID.');
    const path = `/api/v1/internal/recoveries/${id}`;
    await owner.request('post', `${path}/approvals`, first).send({}).expect(200);
    const requests = db.collection('recovery_requests');
    if (stage === 'completion') {
      await peer.request('post', `${path}/approvals`, second).send({}).expect(200);
      await requests.updateOne({ _id: id }, [{ $set: { notBefore: { $subtract: ['$$NOW', 1000] } } }]);
    }
    const before = await requests.findOne({ _id: id });
    expect(before?.status).toBe(stage === 'approval' ? 'pending' : 'approved');
    const account = await db.collection('users').findOne({ _id: target.user._id });
    const notifications = await db.collection('mail_outbox').countDocuments();
    const guard = db.serializeAdministration.bind(db);
    let newCodes: string[] = [];
    // Establish the owner's snapshot before the peer changes the review.
    const overlap = vi.spyOn(db, 'serializeAdministration').mockImplementationOnce(async (session) => {
      expect(await requests.findOne({ _id: id }, { session })).toEqual(before);
      if (change === 'cancellation') await peer.request('delete', path, requester).send({}).expect(204);
      else {
        const regenerated = await peer.request('post', '/api/v1/me/recovery-codes', target).send({}).expect(200);
        newCodes = regenerated.body.recoveryCodes;
        expect(newCodes).toHaveLength(10);
      }
      await guard(session);
    });
    try {
      if (stage === 'approval') await owner.request('post', `${path}/approvals`, second).send({}).expect(404);
      else await owner.request('post', `${path}/complete`, second).send({}).expect(409);
      expect(overlap).toHaveBeenCalled();
    } finally { overlap.mockRestore(); }
    expect(await requests.findOne({ _id: id })).toEqual({ ...before, status: 'cancelled' });
    expect(await db.collection('action_tokens').countDocuments({ userId: target.user._id })).toBe(0);
    const events = db.collection('audit_events');
    const current = await db.collection('users').findOne({ _id: target.user._id });
    if (change === 'cancellation') {
      expect(current).toEqual(account);
      expect(await db.collection('mail_outbox').countDocuments()).toBe(notifications);
      expect(await events.countDocuments({ target: target.user._id, action: 'recovery.cancelled' })).toBe(1);
    } else {
      expect(current).toMatchObject({ credentialVersion: target.user.credentialVersion, sessionVersion: target.user.sessionVersion });
      expect(current?.recoveryEnrollmentRequiresPassword).toBe(account?.recoveryEnrollmentRequiresPassword);
      const keys = shared.app.get(KeyringService);
      const stored = await db.collection('recovery_codes').find({ userId: target.user._id, usedAt: { $exists: false } }).toArray();
      expect(stored.map((record) => record.digest).sort()).toEqual(newCodes.map((code) => keys.digest('recovery', code)).sort());
      expect(await db.collection('mail_outbox').countDocuments()).toBe(notifications + 1);
      expect(await events.countDocuments({ target: target.user._id, action: 'recovery.invalidated', 'metadata.count': 1 })).toBe(1);
    }
    expect(await events.countDocuments({ target: target.user._id, action: 'recovery.reviewed' })).toBe(stage === 'approval' ? 1 : 2);
    expect(await events.countDocuments({ target: target.user._id, action: 'recovery.completed' })).toBe(0);
    await peer.request('get', '/api/v1/me', target).expect(200);
  });
});
