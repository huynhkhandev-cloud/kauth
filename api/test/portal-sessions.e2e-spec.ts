import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Response } from 'supertest';
import type { AdapterPayload } from 'oidc-provider';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PortalSession, Role } from '../src/database/entities.js';
import { AuditService } from '../src/audit/audit.service.js';
import { SessionsService } from '../src/portal/sessions.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { createReplicaCluster } from './support/replica-cluster.js';

describe('portal session expiry and revocation across API processes', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  beforeAll(async () => { cluster = await createReplicaCluster(); });
  beforeEach(async () => { await cluster.shared.reset(); });
  afterAll(async () => { await cluster?.close(); });

  async function primaryTime(): Promise<number> {
    const hello = await cluster.shared.database.connection.db!.command({ hello: 1 });
    return hello.localTime.getTime();
  }

  it('declines a stored full session carrying recovery evidence before recording activity', async () => {
    const { shared, peer } = cluster;
    const actor = await shared.createActor();
    const sessions = shared.database.collection('portal_sessions');
    await sessions.updateOne({ _id: actor.session._id }, { $set: { amr: ['pwd', 'urn:k-sso:amr:recovery'] } });
    const response = await peer.request('get', '/api/v1/portal/session', actor).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    expect((await sessions.findOne({ _id: actor.session._id }))?.lastSeenAt).toEqual(actor.session.lastSeenAt);
  });

  it('stops using a portal session when the legacy grant expires before its stored deadline', async () => {
    const { shared, peer } = cluster;
    const actor = await shared.createActor();
    const keys = shared.app.get(KeyringService);
    const grants = shared.database.collection('oidc_objects');
    const sessions = shared.database.collection('portal_sessions');
    const grant = await grants.findOne({ kind: 'Grant', idDigest: keys.digest('oidc:Grant', actor.grantId) });
    if (!grant) throw new Error('Missing portal fixture grant.');
    const context = `oidc:Grant:${grant._id}`;
    const payload = keys.open<AdapterPayload>(grant.payload, context);
    delete payload.exp;
    await grants.updateOne({ _id: grant._id }, { $set: { payload: keys.seal(payload, context) } });
    await peer.request('get', '/api/v1/portal/session', actor).expect(200);
    const active = await sessions.findOne({ _id: actor.session._id });
    payload.exp = Math.floor(await primaryTime() / 1000) - 1;
    await grants.updateOne({ _id: grant._id }, { $set: { payload: keys.seal(payload, context) } });
    const response = await peer.request('get', '/api/v1/portal/session', actor).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    expect((await sessions.findOne({ _id: actor.session._id }))?.lastSeenAt).toEqual(active?.lastSeenAt);
  });

  it('leaves activity unchanged if the grant expires between verification and the activity write', async () => {
    const { shared, owner } = cluster;
    const actor = await shared.createActor();
    const service = shared.app.get(SessionsService);
    const authorityDeadline = service.authorityDeadline.bind(service);
    const idDigest = shared.app.get(KeyringService).digest('oidc:Grant', actor.grantId);
    let verified = false;
    const hook = vi.spyOn(service, 'authorityDeadline').mockImplementationOnce(async (...args) => {
      const deadline = new Date(await primaryTime() + 2000);
      await shared.database.collection('oidc_objects').updateOne({ kind: 'Grant', idDigest }, { $set: { expiresAt: deadline } });
      const observed = await authorityDeadline(...args);
      expect(observed).toEqual(deadline);
      verified = true;
      await delay(Math.max(0, observed.getTime() - await primaryTime()) + 30);
      return observed;
    });
    try {
      await owner.request('get', '/api/v1/portal/session', actor).expect(401);
      expect(verified).toBe(true);
      const retained = await shared.database.collection('portal_sessions').findOne({ _id: actor.session._id });
      expect(retained?.lastSeenAt).toEqual(actor.session.lastSeenAt);
    } finally { hook.mockRestore(); }
  });

  it('rolls back a profile edit when the session reaches its absolute expiry after audit', async () => {
    const { shared, owner } = cluster;
    const actor = await shared.createActor();
    const db = shared.database;
    const audit = shared.app.get(AuditService);
    const record = audit.record.bind(audit);
    const clock = db.primaryTime.bind(db);
    let recorded = false;
    vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const eventId = await record(event, session);
      if (event.action === 'account.profile_updated') recorded = true;
      return eventId;
    });
    vi.spyOn(db, 'primaryTime').mockImplementation((session) =>
      recorded && session ? Promise.resolve(actor.session.expiresAt) : clock(session));
    await owner.request('patch', '/api/v1/me', actor).send({ name: 'Updated display name' }).expect(401);
    expect(recorded).toBe(true);
    expect((await db.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.profile_updated' })).toBe(0);
  });

  it.each(['ordinary', 'privileged', 'recovery'] as const)('enforces the %s absolute limit with a later stored expiry', async (policy) => {
    const { shared, peer } = cluster;
    const role: Role = policy === 'privileged' ? 'support' : 'user';
    const kind = policy === 'recovery' ? 'recovery' : 'full';
    const actor = await shared.createActor({ roles: [role], kind });
    const absolute = policy === 'recovery' ? 600
      : shared.settings.get(policy === 'privileged' ? 'KSSO_ADMIN_ABSOLUTE_SECONDS' : 'KSSO_SESSION_ABSOLUTE_SECONDS');
    const time = await primaryTime();
    const sessions = shared.database.collection('portal_sessions');
    const lastSeenAt = new Date(time);
    const createdAt = new Date(time - absolute * 1000 + 120_000);
    await sessions.updateOne({ _id: actor.session._id }, { $set: { createdAt, expiresAt: new Date(time + 3600_000) } });
    const active = await peer.request('get', '/api/v1/portal/session', actor).expect(200);
    expect(active.body.expiresAt).toBe(new Date(time + 120_000).toISOString());
    await sessions.updateOne({ _id: actor.session._id }, { $set: {
      createdAt: new Date(time - absolute * 1000), lastSeenAt, expiresAt: new Date(time + 3600_000),
    } });
    const response = await peer.request('get', '/api/v1/portal/session', actor).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    expect((await sessions.findOne({ _id: actor.session._id }))?.lastSeenAt).toEqual(lastSeenAt);
  });

  it('uses primary time for activity on a fast API and rejects an idle session on a slow API', async () => {
    const { shared, owner, peer } = cluster;
    const actor = await shared.createActor({ roles: ['support'] });
    const sessions = shared.database.collection('portal_sessions');
    const start = await primaryTime();
    const idle = shared.settings.get('KSSO_ADMIN_IDLE_SECONDS') * 1000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start + idle + 60_000);
      await owner.request('patch', '/api/v1/me', actor).send({ name: 'Active portal session' }).expect(200);
      const afterActivity = await primaryTime();
      const stored = await sessions.findOne({ _id: actor.session._id });
      expect(stored!.lastSeenAt.getTime()).toBeGreaterThanOrEqual(start);
      expect(stored!.lastSeenAt.getTime()).toBeLessThanOrEqual(afterActivity);
      await peer.request('get', '/api/v1/portal/session', actor).expect(200);

      const expired = new Date(afterActivity - idle - 1);
      await sessions.updateOne({ _id: actor.session._id }, { $set: { lastSeenAt: expired } });
      vi.setSystemTime(start - idle - 60_000);
      await owner.request('get', '/api/v1/portal/session', actor).expect(401);
      expect((await sessions.findOne({ _id: actor.session._id }))?.lastSeenAt).toEqual(expired);
    } finally { vi.useRealTimers(); }
  });

  it('paginates live full and recovery sessions with current account versions', async () => {
    const { shared, owner } = cluster;
    const actor = await shared.createActor({ roles: ['support'] });
    const other = await shared.createActor();
    const time = await primaryTime();
    const sessions = shared.database.collection('portal_sessions');
    const bindings = shared.database.collection('browser_bindings');
    const browserDeadline = new Date(time + 720_000);
    await bindings.updateOne({ digest: actor.session.browserDigest }, { $set: { expiresAt: browserDeadline } });
    await bindings.updateOne({ digest: other.session.browserDigest }, { $set: { expiresAt: new Date(time) } });
    function device(fields: Partial<PortalSession> = {}): PortalSession {
      return { ...actor.session, _id: randomUUID(), digest: randomUUID(), ...fields };
    }
    const active = device();
    const recovery = device({ kind: 'recovery', grantIds: [], amr: ['pwd', 'urn:k-sso:amr:recovery'], createdAt: new Date(time) });
    const adminIdle = shared.settings.get('KSSO_ADMIN_IDLE_SECONDS') * 1000;
    await sessions.insertMany([
      active, recovery, device({ userId: other.user._id }), device({ revokedAt: new Date(time) }),
      device({ kind: 'full', amr: recovery.amr }),
      device({ expiresAt: new Date(time) }), device({ lastSeenAt: new Date(time - adminIdle) }),
      device({ kind: 'recovery', lastSeenAt: new Date(time - 600_000) }),
      device({ sessionVersion: actor.user.sessionVersion - 1 }), device({ credentialVersion: actor.user.credentialVersion - 1 }),
      device({ _id: '0000-expired-browser', browserDigest: other.session.browserDigest }),
      device({ _id: 'zzzz-missing-browser', browserDigest: randomUUID() }),
    ]);
    const expected = [active._id, recovery._id, actor.session._id].sort();
    let cursor: string | null = null;
    for (const [index, id] of expected.entries()) {
      const page: Response = await owner.request('get', '/api/v1/me/sessions', actor).query({ limit: 1, ...(cursor ? { cursor } : {}) }).expect(200);
      expect(page.body.items).toHaveLength(1);
      expect(page.body.items[0]).toMatchObject({ id, current: id === actor.session._id });
      if (id === recovery._id) expect(page.body.items[0].expiresAt).toBe(new Date(time + 600_000).toISOString());
      else expect(page.body.items[0].expiresAt).toBe(browserDeadline.toISOString());
      expect(Object.keys(page.body.items[0]).sort()).toEqual(['createdAt', 'current', 'expiresAt', 'id', 'kind', 'lastSeenAt', 'userAgent']);
      cursor = page.body.nextCursor;
      expect(cursor).toBe(index < expected.length - 1 ? id : null);
    }
    const current = await owner.request('get', '/api/v1/portal/session', actor).expect(200);
    expect(current.body.expiresAt).toBe(browserDeadline.toISOString());
    await owner.request('get', '/api/v1/security/csrf', actor).expect(200);
    const renewed = await owner.request('get', '/api/v1/portal/session', actor).expect(200);
    expect(renewed.body.expiresAt).toBe(actor.session.expiresAt.toISOString());
    expect((await sessions.findOne({ _id: active._id }))?.lastSeenAt).toEqual(active.lastSeenAt);
  });

  it.each(['read', 'mutation'] as const)('rejects an in-flight %s when peer logout wins', async (operation) => {
    const { shared, owner, peer } = cluster;
    const actor = await shared.createActor();
    const service = shared.app.get(SessionsService);
    const authorityDeadline = service.authorityDeadline.bind(service);
    let signedOut = false;
    const hook = vi.spyOn(service, 'authorityDeadline').mockImplementation(async (portal, user, roles, transaction) => {
      const observed = operation === 'read' ? await authorityDeadline(portal, user, roles, transaction) : undefined;
      // For a read, interleave after grant verification. For a mutation, interleave
      // after reading its transactional snapshot and before acquiring grant write locks.
      if (!signedOut && (operation === 'read' || transaction)) {
        await peer.request('post', '/api/v1/portal/logout', actor).send({ scope: 'portal' }).expect(204);
        signedOut = true;
      }
      return observed ?? authorityDeadline(portal, user, roles, transaction);
    });
    try {
      const request = operation === 'read' ? owner.request('get', '/api/v1/portal/session', actor)
        : owner.request('patch', '/api/v1/me', actor).send({ name: 'Pending profile change' });
      const denied = await request.expect(401);
      expect(denied.body.error.code).toBe('unauthenticated');
      expect(signedOut).toBe(true);
    } finally { hook.mockRestore(); }
    const db = shared.database;
    expect((await db.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeInstanceOf(Date);
    expect((await db.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    expect(await db.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'portal.signed_out' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.profile_updated' })).toBe(0);
  });
});
