import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Collection } from 'mongodb';
import Provider, { type AdapterPayload } from 'oidc-provider';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { GrantAuditRecoveryService } from '../src/audit/grant-audit-recovery.service.js';
import type { AuditEvent } from '../src/database/entities.js';
import type { Environment } from '../src/config/environment.js';
import { Settings } from '../src/config/settings.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { parseSymmetricKeys } from '../src/security/symmetric-keys.js';
import { AccessAuditService } from '../src/authorization/access-audit.service.js';
import { ApiError } from '../src/common/errors.js';
import { MetricsService } from '../src/health/metrics.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { RevocationService } from '../src/oidc/revocation.service.js';
import { ManagedSigningKey } from '../src/oidc/signing-key.js';
import { SecurityContext } from '../src/security/security-context.js';
import { attachDatabaseReplica, createDatabaseFixture, type DatabaseFixture } from './support/database-fixture.js';
import { createKeyFixture, type KeyFixture } from './support/key-fixture.js';

describe('grant persistence and audit transaction boundaries (real MongoDB)', () => {
  let fixture: DatabaseFixture;
  let keyFixture: KeyFixture;
  let security: SecurityContext;
  let audit: AuditService;
  let revocations: RevocationService;
  let adapter: MongoAdapterService;
  let provider: Provider;
  let userId: string;
  const clientId = 'synthetic-client';

  beforeAll(async () => {
    fixture = await createDatabaseFixture();
    try { keyFixture = createKeyFixture(); }
    catch (error) { await fixture.close(); throw error; }
  });

  afterAll(async () => {
    try { await fixture?.close(); }
    finally { keyFixture?.close(); }
  });

  beforeEach(async () => {
    await fixture.reset();
    const { database } = fixture;
    const { settings, keys } = keyFixture;
    security = new SecurityContext();
    audit = new AuditService(database, settings, security, new MetricsService());
    revocations = new RevocationService(database, keys, settings, audit);
    adapter = new MongoAdapterService(database, keys, settings, revocations, security);
    provider = new Provider(settings.issuer, {
      adapter: adapter.factory(), responseTypes: ['code'], ttl: { Grant: 300 },
      cookies: { keys: keys.cookieKeys },
      jwks: { keys: keys.signingKeys.map((key) => new ManagedSigningKey(key, keys.activeSigningKid)) },
      features: { devInteractions: { enabled: false }, externalSigningSupport: { enabled: true, ack: 'experimental-01' } },
    });
    userId = randomUUID();
    const now = new Date();
    await database.collection('users').insertOne({ _id: userId, subject: userId, email: 'synthetic@example.test', emailNormalized: 'synthetic@example.test', emailVerifiedAt: now, name: 'Synthetic account', status: 'active', credentialVersion: 1, sessionVersion: 1, createdAt: now, updatedAt: now });
    const policyId = randomUUID();
    await database.collection('client_policies').insertOne({
      _id: policyId, clientId, name: 'Synthetic client', status: 'active', scopes: ['openid', 'email', 'offline_access'], requireMfa: false, consent: 'explicit', version: 1,
      metadata: keys.seal({ client_id: clientId, client_secret: keys.random(), redirect_uris: ['https://rp.example.test/callback'], response_types: ['code'], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'client_secret_basic', scope: 'openid email offline_access' }, `client:${policyId}`),
      createdAt: now, updatedAt: now,
    });
  });

  async function createGrant(scope = 'openid'): Promise<string> {
    return security.run(async () => {
      const grant = new provider.Grant({ accountId: userId, clientId });
      grant.addOIDCScope(scope);
      return grant.save();
    });
  }

  async function scopes(id: string): Promise<string[] | undefined> {
    return security.run(async () => (await provider.Grant.find(id))?.getOIDCScope().split(' ').sort());
  }

  it('records an issuer-bound marker through the provider ReplayDetection model', async () => {
    const id = randomUUID();
    const exp = Math.floor(Date.now() / 1000) + 300;
    expect(await provider.ReplayDetection.unique('first-fixture', id, exp)).toBe(true);
    expect(await provider.ReplayDetection.unique('first-fixture', id, exp)).toBe(false);
    expect(await provider.ReplayDetection.unique('second-fixture', id, exp)).toBe(true);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'ReplayDetection' })).toBe(2);
  });

  it('allows one replacement for a session ID and resolves its stable UID to that replacement', async () => {
    const original = new provider.Session();
    original.loginAccount({ accountId: userId });
    const oldId = await original.save(300);
    const copies = await Promise.all([provider.Session.find(oldId), provider.Session.find(oldId)]);
    const attempts = copies.map((copy) => {
      if (!copy) throw new Error('Expected the saved session.');
      copy.resetIdentifier();
      return copy.save(300);
    });
    const outcomes = await Promise.allSettled(attempts);
    const winners = outcomes.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
    expect(winners).toHaveLength(1);
    expect(winners[0]).not.toBe(oldId);
    expect((await provider.Session.findByUid(original.uid))?.jti).toBe(winners[0]);
    expect(await provider.Session.find(oldId)).toBeUndefined();
    await expect(original.save(300)).rejects.toMatchObject({ error: 'invalid_grant' });
    const rows = fixture.database.collection('oidc_objects');
    expect(await rows.countDocuments({ kind: 'Session', accountId: userId, destroyedAt: { $exists: false } })).toBe(1);
    const retired = await rows.findOne({ kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', oldId) });
    expect(retired?.destroyedAt).toBeInstanceOf(Date);
    expect(retired?.uidDigest).toBeUndefined();
    await adapter.destroy('Session', oldId);
    await adapter.destroy('Session', randomUUID());
    expect((await rows.findOne({ _id: retired!._id }))?.destroyedAt).toEqual(retired!.destroyedAt);
  });

  it.each(['accountId', 'accountVersion'] as const)('rejects an authenticated session missing its stored %s', async (field) => {
    const original = new provider.Session();
    original.loginAccount({ accountId: userId });
    const id = await original.save(300);
    const rows = fixture.database.collection('oidc_objects');
    const match = { kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', id) };
    await rows.updateOne(match, { $unset: { [field]: '' } });
    const before = await rows.findOne(match);
    expect(await provider.Session.find(id)).toBeUndefined();
    expect(await provider.Session.findByUid(original.uid)).toBeUndefined();
    await expect(original.save(300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await rows.findOne(match)).toEqual(before);
  });

  it('rejects a session indexed under another active account with the same session version', async () => {
    const users = fixture.database.collection('users');
    const owner = await users.findOne({ _id: userId });
    if (!owner) throw new Error('The fixture owner is missing.');
    const otherId = randomUUID();
    const email = 'other@example.test';
    await users.insertOne({ ...owner, _id: otherId, subject: otherId, email, emailNormalized: email });
    const original = new provider.Session();
    original.loginAccount({ accountId: userId });
    const id = await original.save(300);
    const rows = fixture.database.collection('oidc_objects');
    const match = { kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', id) };
    await rows.updateOne(match, { $set: { accountId: otherId } });
    expect(await provider.Session.find(id)).toBeUndefined();
    expect(await provider.Session.findByUid(original.uid)).toBeUndefined();
    original.loginAccount({ accountId: otherId });
    await expect(original.save(300)).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('preserves the first login on a session when an anonymous save overlaps it', async () => {
    const original = new provider.Session();
    const id = await original.save(300);
    const authenticated = await provider.Session.find(id);
    if (!authenticated) throw new Error('Expected an anonymous session.');
    authenticated.loginAccount({ accountId: userId });

    // The anonymous writer has read the original row. Commit the login before its update.
    const db = fixture.database;
    const primaryTime = db.primaryTime.bind(db);
    const overlap = vi.spyOn(db, 'primaryTime').mockImplementationOnce(async () => {
      await authenticated.save(300);
      return primaryTime();
    });
    try {
      await expect(original.save(300)).rejects.toMatchObject({ error: 'invalid_grant' });
    } finally { overlap.mockRestore(); }
    expect((await provider.Session.find(id))?.accountId).toBe(userId);
    expect((await provider.Session.findByUid(original.uid))?.accountId).toBe(userId);
  });

  it.each(['user', 'support'] as const)('caps session saves and ID rotation at the original %s login deadline', async (role) => {
    if (role === 'support') await fixture.database.collection('role_assignments').insertOne({
      _id: randomUUID(), userId, role, scope: 'global', assignedBy: 'operator:fixture', createdAt: new Date(),
    });
    const seconds = keyFixture.settings.get(role === 'support' ? 'KSSO_ADMIN_ABSOLUTE_SECONDS' : 'KSSO_SESSION_ABSOLUTE_SECONDS');
    const loginTs = Math.floor(Date.now() / 1000) - seconds + 120;
    const deadline = new Date((loginTs + seconds) * 1000);
    const original = new provider.Session();
    original.loginAccount({ accountId: userId, loginTs });
    const id = await original.save(seconds);
    const objects = fixture.database.collection('oidc_objects');
    const current = { kind: 'Session', accountId: userId, destroyedAt: { $exists: false } };
    expect(await objects.findOne(current)).toMatchObject({ expiresAt: deadline, purgeAt: deadline });
    const loaded = await provider.Session.find(id);
    if (!loaded) throw new Error('Expected an active session.');
    loaded.resetIdentifier();
    const replacement = await loaded.save(seconds);
    expect(replacement).not.toBe(id);
    expect(await objects.findOne(current)).toMatchObject({ expiresAt: deadline, purgeAt: deadline });
    expect((await provider.Session.findByUid(original.uid))?.authTime()).toBe(loginTs);
  });

  it('uses primary time for session activity on APIs with opposite clock offsets', async () => {
    const db = fixture.database;
    const start = await db.primaryTime();
    const original = new provider.Session();
    original.loginAccount({ accountId: userId, loginTs: Math.floor(start.getTime() / 1000) });
    const id = await original.save(600);
    const filter = { kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', id) };
    const sessions = db.collection('oidc_objects');
    const SessionAdapter = adapter.factory();
    const sessionAdapter = new SessionAdapter('Session');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start.getTime() - 3_600_000);
      expect(await sessionAdapter.findByUid(original.uid)).toMatchObject({ jti: id });
      vi.setSystemTime(start.getTime() + 3_600_000);
      expect(await adapter.find('Session', id)).toMatchObject({ jti: id });
      const touched = await sessions.findOne(filter);
      expect(touched?.lastSeenAt?.getTime()).toBeGreaterThanOrEqual(start.getTime());
      expect(touched?.lastSeenAt?.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime());
    } finally { vi.useRealTimers(); }
  });

  it.each([false, true])('enforces idle time on session reads and saves with a legacy activity field: %s', async (legacy) => {
    const original = new provider.Session();
    original.loginAccount({ accountId: userId });
    const id = await original.save(600);
    const objects = fixture.database.collection('oidc_objects');
    const filter = { kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', id) };
    const stale = new Date(Date.now() - (keyFixture.settings.get('KSSO_SESSION_IDLE_SECONDS') + 60) * 1000);
    await objects.updateOne(filter, legacy
      ? { $unset: { lastSeenAt: '' }, $set: { createdAt: stale } }
      : { $set: { lastSeenAt: stale } });
    const retained = await objects.findOne(filter);
    expect(await provider.Session.findByUid(original.uid)).toBeUndefined();
    expect(await provider.Session.find(id)).toBeUndefined();
    await expect(original.save(600)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await objects.findOne(filter)).toEqual(retained);
  });

  it('preserves a legacy session creation time across rotation without asserting an authentication time', async () => {
    const lifetime = keyFixture.settings.get('KSSO_SESSION_ABSOLUTE_SECONDS');
    const original = new provider.Session();
    original.loginAccount({ accountId: userId });
    const id = await original.save(lifetime);
    const objects = fixture.database.collection('oidc_objects');
    const match = { kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', id) };
    const stored = await objects.findOne(match);
    if (!stored) throw new Error('Missing fixture session.');
    const purpose = `oidc:Session:${stored._id}`;
    const payload = keyFixture.keys.open<AdapterPayload>(stored.payload, purpose);
    delete payload.loginTs;
    delete payload.iat;
    const issued = Math.floor(Date.now() / 1000) - 90;
    await objects.updateOne(match, {
      $set: { createdAt: new Date(issued * 1000), payload: keyFixture.keys.seal(payload, purpose) },
      $unset: { lastSeenAt: '' },
    });
    const loaded = await provider.Session.find(id);
    if (!loaded) throw new Error('Missing legacy session.');
    expect(loaded.authTime()).toBeUndefined();
    loaded.resetIdentifier();
    const replacement = await loaded.save(lifetime);
    const rotated = await objects.findOne({ kind: 'Session', idDigest: keyFixture.keys.digest('oidc:Session', replacement) });
    expect(rotated?.expiresAt).toEqual(new Date((issued + lifetime) * 1000));
    expect((await provider.Session.findByUid(original.uid))?.jti).toBe(replacement);
  });

  it.each(['expired', 'missing'] as const)('rejects reads and stale saves when a retained grant deadline is %s', async (deadline) => {
    const id = await createGrant();
    const grant = await provider.Grant.find(id);
    if (!grant) throw new Error('Expected the live grant before changing its deadline.');
    const objects = fixture.database.collection('oidc_objects');
    const filter = { kind: 'Grant', idDigest: keyFixture.keys.digest('oidc:Grant', id) };
    const change = deadline === 'expired' ? { $set: { expiresAt: new Date(Date.now() - 1000) } } : { $unset: { expiresAt: '' as const } };
    const retained = await objects.findOneAndUpdate(filter, change, { returnDocument: 'after' });
    expect(retained).toBeTruthy();
    expect(await provider.Grant.find(id)).toBeUndefined();
    grant.addOIDCScope('email');
    await expect(grant.save()).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await objects.findOne(filter)).toEqual(retained);
  });

  it('keeps the earlier provider or database deadline when consent is saved again', async () => {
    const db = fixture.database;
    const now = await db.primaryTime();
    const exp = Math.floor(now.getTime() / 1000) + 120;
    const id = randomUUID();
    const payload = { jti: id, accountId: userId, clientId, exp };
    const filter = { kind: 'Grant', idDigest: keyFixture.keys.digest('oidc:Grant', id) };
    const grants = db.collection('oidc_objects');
    await adapter.upsert('Grant', id, payload, 300);
    expect((await grants.findOne(filter))?.expiresAt).toEqual(new Date(exp * 1000));

    const earlier = new Date(now.getTime() + 60_000);
    await grants.updateOne(filter, { $set: { expiresAt: earlier } });
    const grant = await provider.Grant.find(id);
    if (!grant) throw new Error('Missing consent fixture grant.');
    grant.addOIDCScope('email');
    await grant.save();
    expect(await grants.findOne(filter)).toMatchObject({ expiresAt: earlier, purgeAt: earlier });
    expect(await scopes(id)).toEqual(['email']);
  });

  it('applies a legacy grant’s encrypted expiry to the grant and its credentials', async () => {
    const db = fixture.database;
    const rows = db.collection('oidc_objects');
    const keys = keyFixture.keys;
    const grantId = await createGrant('openid offline_access');
    const grant = await rows.findOne({ kind: 'Grant', idDigest: keys.digest('oidc:Grant', grantId) });
    if (!grant?.expiresAt) throw new Error('Missing fixture grant.');
    const context = `oidc:Grant:${grant._id}`;
    const original = keys.open<AdapterPayload>(grant.payload, context);
    const issued = Math.floor((await db.primaryTime()).getTime() / 1000);
    const children = [];
    for (const kind of ['AuthorizationCode', 'AccessToken', 'RefreshToken'] as const) {
      const id = randomUUID();
      const payload = { accountId: userId, clientId, grantId, jti: id, iiat: issued };
      await adapter.upsert(kind, id, payload, 300);
      children.push({ kind, id, payload });
    }

    // Some old records only carry a database deadline.
    const withoutExpiry = { ...original };
    delete withoutExpiry.exp;
    await rows.updateOne({ _id: grant._id }, { $set: { payload: keys.seal(withoutExpiry, context) } });
    expect(await adapter.find('Grant', grantId)).toEqual(withoutExpiry);
    for (const child of children) expect(await adapter.find(child.kind, child.id)).toMatchObject({ grantId });

    const expired = { ...original, exp: issued - 10 };
    const retained = await rows.findOneAndUpdate({ _id: grant._id }, { $set: { payload: keys.seal(expired, context) } }, { returnDocument: 'after' });
    expect(retained?.expiresAt).toEqual(grant.expiresAt);
    expect(await adapter.find('Grant', grantId)).toBeUndefined();
    await expect(adapter.upsert('Grant', grantId, original, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    for (const { kind, id, payload } of children) {
      expect(await adapter.find(kind, id)).toBeUndefined();
      const replacement = randomUUID();
      await expect(adapter.upsert(kind, replacement, { ...payload, jti: replacement }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
      expect(await rows.countDocuments({ kind, idDigest: keys.digest(`oidc:${kind}`, replacement) })).toBe(0);
      if (kind !== 'AccessToken') {
        await expect(adapter.consume(kind, id)).rejects.toMatchObject({ error: 'invalid_grant' });
        expect((await rows.findOne({ kind, idDigest: keys.digest(`oidc:${kind}`, id) }))?.consumedAt).toBeUndefined();
      }
    }
    expect(await rows.findOne({ _id: grant._id })).toEqual(retained);
  });

  it('commits a new grant and its audit event together', async () => {
    const id = await security.run(() => fixture.database.transaction((session) => adapter.withGrantTransaction(session, async () => {
      const grant = new provider.Grant({ accountId: userId, clientId });
      grant.addOIDCScope('openid email');
      const id = await grant.save();
      await audit.record({ actor: userId, target: clientId, action: 'authentication.completed' }, session);
      return id;
    })));
    expect(await scopes(id)).toEqual(['email', 'openid']);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(1);
  });

  it('does not leave a newly saved grant behind when audit fails', async () => {
    const failure = new Error('Injected audit persistence failure');
    vi.spyOn(audit, 'record').mockRejectedValueOnce(failure);
    let id = '';
    await expect(security.run(() => fixture.database.transaction((session) => adapter.withGrantTransaction(session, async () => {
      const grant = new provider.Grant({ accountId: userId, clientId });
      grant.addOIDCScope('openid');
      id = await grant.save();
      await audit.record({ actor: userId, action: 'authentication.completed' }, session);
      return id;
    })))).rejects.toBe(failure);
    expect(id).not.toBe('');
    expect(await scopes(id)).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments()).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments()).toBe(0);
  });

  it('retains only previously approved scopes when an extension audit fails', async () => {
    const id = await createGrant();
    const failure = new Error('Injected audit persistence failure');
    vi.spyOn(audit, 'record').mockRejectedValueOnce(failure);
    await expect(security.run(() => fixture.database.transaction((session) => adapter.withGrantTransaction(session, async () => {
      const grant = await provider.Grant.find(id);
      expect(grant).toBeDefined();
      grant!.addOIDCScope('email');
      await grant!.save();
      await audit.record({ actor: userId, action: 'authentication.completed' }, session);
      return true;
    })))).rejects.toBe(failure);
    expect(await scopes(id)).toEqual(['openid']);
    expect(await fixture.database.collection('audit_events').countDocuments()).toBe(0);
  });

  it('rolls back a persisted audit and grant extension on a later transaction failure', async () => {
    const id = await createGrant();
    const failure = new ApiError('interaction_conflict', 'Injected lost transition.', 409);
    await expect(security.run(() => fixture.database.transaction((session) => adapter.withGrantTransaction(session, async () => {
      const grant = await provider.Grant.find(id);
      grant!.addOIDCScope('email');
      await grant!.save();
      await audit.record({ actor: userId, action: 'authentication.completed' }, session);
      throw failure;
    })))).rejects.toBe(failure);
    expect(await scopes(id)).toEqual(['openid']);
    expect(await fixture.database.collection('audit_events').countDocuments()).toBe(0);
  });

  it('keeps an unrelated concurrent request outside the scoped transaction', async () => {
    let ready!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((done) => { ready = done; });
    const gate = new Promise<void>((done) => { release = done; });
    const failure = new Error('Injected scoped rollback');
    let abortedId = '';
    const outcome = security.run(() => fixture.database.transaction((session) => adapter.withGrantTransaction(session, async () => {
      const grant = new provider.Grant({ accountId: userId, clientId });
      grant.addOIDCScope('openid');
      abortedId = await grant.save();
      ready();
      await gate;
      throw failure;
    }))).then(() => undefined, (error: unknown) => error);
    let outsideId = '';
    let result: unknown;
    try {
      await Promise.race([entered, outcome.then((error) => { throw error ?? new Error('Transaction ended before the synchronization point.'); })]);
      outsideId = await createGrant();
    } finally { release(); result = await outcome; }
    expect(result).toBe(failure);
    expect(await scopes(abortedId)).toBeUndefined();
    expect(await scopes(outsideId)).toEqual(['openid']);
  });

  it('excludes revocation from the grant transaction and restores the outer context', async () => {
    const id = await createGrant();
    await expect(fixture.database.transaction((session) => adapter.withGrantTransaction(session, () => adapter.destroy('Grant', id)))).rejects.toThrow('must not run in a grant transaction');
    expect(await scopes(id)).toEqual(['openid']);
    await adapter.destroy('Grant', id);
    expect(await scopes(id)).toBeUndefined();
    expect(await fixture.database.collection('revoked_grants').countDocuments()).toBe(1);
  });

  it('shares one revocation event across competing adapters and an overlapping lookup key', async () => {
    const id = await createGrant();
    const { database } = fixture;
    const { environment, settings, keys } = keyFixture;
    const source = settings.get('KSSO_LOOKUP_KEYS_FILE');
    const ring = parseSymmetricKeys(JSON.parse(readFileSync(source, 'utf8')));
    const candidate = join(dirname(source), randomUUID());
    writeFileSync(candidate, JSON.stringify({
      active: 'next', keys: { ...ring.keys, next: randomBytes(32).toString('base64url') },
    }), { mode: 0o600, flag: 'wx' });
    const updated = new Settings(new ConfigService<Environment, true>({ ...environment, KSSO_LOOKUP_KEYS_FILE: candidate }));
    const rotated = new KeyringService(updated);
    const next = new RevocationService(database, rotated, updated, audit);
    const grant = await database.collection('oidc_objects').findOne({ kind: 'Grant', idDigest: keys.digest('oidc:Grant', id) });
    const requestId = randomUUID();
    await security.run(() => Promise.all([
      adapter.destroy('Grant', id), next.grant(id, 'provider_revocation'), revocations.grant(id, 'provider_revocation'),
    ]), requestId);
    const markers = await database.collection('revoked_grants').find({}).toArray();
    expect(markers.map((marker) => marker.grantIdDigest).sort()).toEqual(rotated.digests('grant', id).sort());
    const events = await database.collection('audit_events').find({ action: 'oidc.grant_revoked' }).toArray();
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(markers.every((marker) => marker.auditEventId === event.eventId)).toBe(true);
    expect(event).toMatchObject({ actor: 'system:oidc', requestId, target: grant!._id, outcome: 'success', metadata: { clientId } });
    expect(['grant_destroyed', 'provider_revocation']).toContain(event.metadata.reason);
    expect(JSON.stringify(event)).not.toContain(id);
    expect(await database.collection('grant_revocation_outbox').countDocuments()).toBe(0);
    expect(await scopes(id)).toBeUndefined();
  });

  it('keeps a grant revoked through audit failure and publishes its original event exactly once on recovery', async () => {
    const id = await createGrant();
    const { database } = fixture;
    const requestId = randomUUID();
    const unavailable = vi.spyOn(audit, 'append').mockRejectedValue(new Error('Synthetic unavailable audit sink'));
    try {
      await expect(security.run(() => revocations.grant(id, 'refresh_reuse'), requestId)).rejects.toMatchObject({ code: 'unavailable' });
      await expect(revocations.grant(id, 'grant_destroyed')).rejects.toMatchObject({ code: 'unavailable' });
    } finally { unavailable.mockRestore(); }
    expect(await scopes(id)).toBeUndefined();
    expect(await database.collection('audit_events').countDocuments()).toBe(0);
    const queued = await database.collection('grant_revocation_outbox').find({}).toArray();
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ requestId, action: 'oidc.grant_revoked', metadata: { clientId, reason: 'refresh_reuse' } });
    const recovered = new AuditService(database, keyFixture.settings, new SecurityContext(), new MetricsService());
    const recovery = new GrantAuditRecoveryService(database, recovered);
    await Promise.all([recovery.drainBatch(), new GrantAuditRecoveryService(database, audit).drainBatch(), revocations.grant(id, 'provider_revocation')]);
    expect(await database.collection('audit_events').find({}).toArray()).toEqual(queued);
    expect(await database.collection('grant_revocation_outbox').countDocuments()).toBe(0);
    expect(await scopes(id)).toBeUndefined();
  });

  it.each(['grant_revocation_outbox', 'system_state'])('cancels a scheduled recovery read on %s during shutdown', async (collection) => {
    const db = fixture.database;
    const pending = db.collection('grant_revocation_outbox');
    const event = audit.prepare({ action: 'oidc.grant_revoked' }, await db.primaryTime());
    await pending.insertOne(event);
    const recovery = new GrantAuditRecoveryService(db, audit);
    const publish = vi.spyOn(audit, 'publishGrantRevocation');
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const prototype = Object.getPrototypeOf(pending) as Collection<AuditEvent>;
    const find = prototype.find;
    let signal: AbortSignal | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const scan = vi.spyOn(prototype, 'find').mockImplementation(function (this: Collection<AuditEvent>, filter, options) {
      const cursor = find.call(this, filter, options);
      if (this.collectionName === collection) {
        vi.spyOn(cursor, collection === 'system_state' ? 'next' : 'toArray').mockImplementationOnce(async () => {
          signal = options?.signal;
          await held;
          signal?.throwIfAborted();
          throw new Error('Expected cancellation before publication.');
        });
      }
      return cursor;
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      recovery.onApplicationBootstrap();
      vi.advanceTimersByTime(30000);
      await vi.waitFor(() => expect(signal).toBeDefined());
      const closing = recovery.onModuleDestroy();
      expect(signal?.aborted).toBe(true);
      release();
      await closing;
      expect(publish).not.toHaveBeenCalled();
      expect(log).not.toHaveBeenCalled();
    } finally {
      release();
      await recovery.onModuleDestroy();
      vi.useRealTimers();
      scan.mockRestore();
    }
    expect(await pending.findOne({ _id: event._id })).toEqual(event);
    await new GrantAuditRecoveryService(db, audit).drainBatch();
    expect(await db.collection('audit_events').findOne({ _id: event._id })).toEqual(event);
    expect(await pending.findOne({ _id: event._id })).toBeNull();
  });

  it('finishes a submitted audit publication and leaves subsequent events for another replica', async () => {
    const db = fixture.database;
    const now = await db.primaryTime();
    const input = { action: 'oidc.grant_revoked' };
    const first = audit.prepare(input, new Date(now.getTime() - 1000));
    const next = audit.prepare(input, now);
    const pending = db.collection('grant_revocation_outbox');
    await pending.insertMany([first, next]);
    const recovery = new GrantAuditRecoveryService(db, audit);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const append = audit.append.bind(audit);
    const writing = vi.spyOn(audit, 'append').mockImplementationOnce(async (event, session) => {
      await held;
      return append(event, session);
    });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      recovery.onApplicationBootstrap();
      vi.advanceTimersByTime(30000);
      await vi.waitFor(() => expect(writing).toHaveBeenCalledOnce());
      let stopped = false;
      const closing = recovery.onModuleDestroy().then(() => { stopped = true; });
      expect(await pending.countDocuments()).toBe(2);
      expect(stopped).toBe(false);
      release();
      await closing;
    } finally {
      release();
      await recovery.onModuleDestroy();
      vi.useRealTimers();
    }
    const published = db.collection('audit_events');
    expect(await published.find({}).toArray()).toEqual([first]);
    expect(await pending.find({}).toArray()).toEqual([next]);
    await new GrantAuditRecoveryService(db, audit).drainBatch();
    expect(await published.countDocuments()).toBe(2);
    expect(await pending.countDocuments()).toBe(0);
  });

  it('publishes queued events within their original retention window despite API clock offsets', async () => {
    const db = fixture.database;
    const now = await db.primaryTime();
    const input = { action: 'oidc.grant_revoked', actor: 'system:oidc' };
    const live = { ...audit.prepare(input, now), purgeAt: new Date(now.getTime() + 60_000) };
    const elapsed = { ...audit.prepare(input, now), purgeAt: new Date(now.getTime() - 1000) };
    await db.collection('grant_revocation_outbox').insertMany([live, elapsed]);
    const append = vi.spyOn(audit, 'append');
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now.getTime() - 120_000);
      await audit.publishGrantRevocation(elapsed.eventId);
      expect(append).not.toHaveBeenCalled();
      vi.setSystemTime(now.getTime() + 120_000);
      const recovery = new GrantAuditRecoveryService(db, audit);
      await recovery.drainBatch();
      await recovery.drainBatch();
      expect(append).toHaveBeenCalledTimes(1);
      expect(await db.collection('audit_events').findOne({ _id: live.eventId })).toEqual(live);
      expect(await db.collection('grant_revocation_outbox').findOne({ _id: live.eventId })).toBeNull();
    } finally { vi.useRealTimers(); append.mockRestore(); }
  });

  it('rolls back a user revocation together with its failed audit', async () => {
    const id = await createGrant();
    const revoke = () => fixture.database.transaction(async (session) => {
      await revocations.grant(id, 'user_session_revocation', session, userId);
      return true;
    });
    const failure = vi.spyOn(audit, 'append').mockRejectedValueOnce(new Error('Synthetic audit failure'));
    try { await expect(revoke()).rejects.toThrow('Synthetic audit failure'); }
    finally { failure.mockRestore(); }
    expect(await scopes(id)).toEqual(['openid']);
    expect(await fixture.database.collection('revoked_grants').countDocuments()).toBe(0);
    expect(await fixture.database.collection('grant_revocation_outbox').countDocuments()).toBe(0);
    await revoke();
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: userId, action: 'oidc.grant_revoked' })).toBe(1);
  });

  it('honors a legacy tombstone without assigning a new revocation to the caller', async () => {
    const id = await createGrant();
    const digest = keyFixture.keys.digest('grant', id);
    await fixture.database.collection('revoked_grants').insertOne({
      _id: digest, grantIdDigest: digest, reason: 'provider_revocation', createdAt: new Date(), purgeAt: new Date(Date.now() + 60000),
    });
    await revocations.grant(id, 'portal_logout');
    expect(await scopes(id)).toBeUndefined();
    expect(await fixture.database.collection('audit_events').countDocuments()).toBe(0);
    expect(await fixture.database.collection('grant_revocation_outbox').countDocuments()).toBe(0);
  });

  it.each(['AuthorizationCode', 'RefreshToken'])('preserves %s consumption across a concurrent save and a stale later save', async (kind) => {
    const grantId = await createGrant('openid offline_access');
    const id = randomUUID();
    const payload = { jti: id, accountId: userId, clientId, grantId, iiat: Math.floor(Date.now() / 1000) };
    await adapter.upsert(kind, id, payload, 300);
    await Promise.all([adapter.upsert(kind, id, payload, 300), adapter.consume(kind, id)]);
    const spent = await adapter.find(kind, id);
    expect(typeof spent?.consumed).toBe('number');
    await adapter.upsert(kind, id, payload, 300);
    expect((await adapter.find(kind, id))?.consumed).toBe(spent!.consumed);
    await expect(adapter.consume(kind, id)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await scopes(grantId)).toBeUndefined();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'oidc.grant_revoked' })).toBe(1);
  });

  it('requires current offline consent when persisting and consuming refresh tokens', async () => {
    const grantId = await createGrant();
    const grant = await provider.Grant.find(grantId);
    if (!grant) throw new Error('Missing fixture grant.');
    const id = randomUUID();
    const payload = { jti: id, accountId: userId, clientId, grantId, scope: 'openid offline_access', iiat: Math.floor(Date.now() / 1000) };
    const rows = fixture.database.collection('oidc_objects');
    const filter = { kind: 'RefreshToken', accountId: userId };
    await expect(adapter.upsert('RefreshToken', id, payload, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await rows.countDocuments(filter)).toBe(0);

    grant.addOIDCScope('offline_access');
    await grant.save();
    await adapter.upsert('RefreshToken', id, payload, 300);
    expect(await adapter.find('RefreshToken', id)).toMatchObject({ grantId });
    grant.rejectOIDCScope('offline_access');
    await grant.save();
    expect(await adapter.find('RefreshToken', id)).toBeUndefined();
    await expect(adapter.consume('RefreshToken', id)).rejects.toMatchObject({ error: 'invalid_grant' });
    const next = randomUUID();
    await expect(adapter.upsert('RefreshToken', next, { ...payload, jti: next }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await rows.countDocuments(filter)).toBe(1);
    expect((await rows.findOne(filter))?.consumedAt).toBeUndefined();
  });

  it('bounds refresh rotation and consumption by the database clock when API clocks disagree', async () => {
    const grantId = await createGrant('openid offline_access');
    const db = fixture.database;
    const rows = db.collection('oidc_objects');
    const start = await db.primaryTime();
    const seconds = Math.floor(start.getTime() / 1000);
    const absolute = keyFixture.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS');
    const familyDeadline = new Date((seconds + 90) * 1000);
    const id = randomUUID();
    const payload = { jti: id, grantId, accountId: userId, clientId, iiat: seconds - absolute + 90 };
    const filter = { kind: 'RefreshToken', idDigest: keyFixture.keys.digest('oidc:RefreshToken', id) };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start.getTime() + 600_000);
      await adapter.upsert('RefreshToken', id, payload, 300);
      expect(await rows.findOne(filter)).toMatchObject({ expiresAt: familyDeadline, purgeAt: familyDeadline });
      await adapter.consume('RefreshToken', id);
      const spent = await adapter.find('RefreshToken', id);
      expect(spent?.consumed).toBeGreaterThanOrEqual(seconds);
      expect(spent?.consumed).toBeLessThanOrEqual(Math.floor((await db.primaryTime()).getTime() / 1000));

      vi.setSystemTime(start.getTime() - 600_000);
      const next = randomUUID();
      await adapter.upsert('RefreshToken', next, { ...payload, jti: next }, 300);
      const child = { kind: 'RefreshToken', idDigest: keyFixture.keys.digest('oidc:RefreshToken', next) };
      await rows.updateOne(child, { $set: { expiresAt: new Date(start.getTime() - 1000) } });
      expect(await adapter.find('RefreshToken', next)).toBeUndefined();
      await expect(adapter.consume('RefreshToken', next)).rejects.toMatchObject({ error: 'invalid_grant' });
      expect((await rows.findOne(child))?.consumedAt).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('caps a fast issuer’s initial refresh window at issuance on the primary', async () => {
    const grantId = await createGrant('openid offline_access');
    const db = fixture.database;
    const before = Math.floor((await db.primaryTime()).getTime() / 1000);
    const absolute = keyFixture.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS');
    const id = randomUUID();
    await adapter.upsert('RefreshToken', id, { jti: id, grantId, accountId: userId, clientId, iiat: before + 600 }, 300);
    const after = Math.floor((await db.primaryTime()).getTime() / 1000);
    const row = await db.collection('oidc_objects').findOne({ kind: 'RefreshToken', idDigest: keyFixture.keys.digest('oidc:RefreshToken', id) });
    expect(row?.purgeAt?.getTime()).toBeGreaterThanOrEqual((before + absolute) * 1000);
    expect(row?.purgeAt?.getTime()).toBeLessThanOrEqual((after + absolute) * 1000);
  });

  it('rolls back a refresh insert when its family expires between the clock sample and the grant write', async () => {
    const grantId = await createGrant('openid offline_access');
    const db = fixture.database;
    const rows = db.collection('oidc_objects');
    const now = await db.primaryTime();
    const absolute = keyFixture.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS');
    const iiat = Math.floor(now.getTime() / 1000) - absolute - 1;
    const id = randomUUID();
    // Model a delay after sampling the primary. The actual write still compares against MongoDB time.
    const sample = vi.spyOn(db, 'primaryTime').mockResolvedValue(new Date(now.getTime() - 120_000));
    try {
      await expect(adapter.upsert('RefreshToken', id, { jti: id, grantId, accountId: userId, clientId, iiat }, 300))
        .rejects.toMatchObject({ error: 'invalid_grant' });
    } finally { sample.mockRestore(); }
    expect(await rows.findOne({ kind: 'RefreshToken', idDigest: keyFixture.keys.digest('oidc:RefreshToken', id) })).toBeNull();
    expect(await scopes(grantId)).toEqual(['offline_access', 'openid']);
  });

  it('keeps the original grant owner when two active accounts have the same session version', async () => {
    const db = fixture.database;
    const owner = await db.collection('users').findOne({ _id: userId });
    if (!owner) throw new Error('Missing fixture account.');
    const otherId = randomUUID();
    const email = 'other-owner@example.test';
    await db.collection('users').insertOne({ ...owner, _id: otherId, subject: otherId, email, emailNormalized: email });
    const id = await createGrant();
    const grant = await adapter.find('Grant', id);
    if (!grant) throw new Error('Missing fixture grant.');
    await expect(adapter.upsert('Grant', id, { ...grant, accountId: otherId }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await adapter.find('Grant', id)).toEqual(grant);
  });

  it.each(['accountVersion', 'clientVersion'] as const)('requires new consent when an existing grant lacks its original %s', async (field) => {
    const id = await createGrant();
    const grant = await adapter.find('Grant', id);
    if (!grant) throw new Error('Missing fixture grant.');
    const rows = fixture.database.collection('oidc_objects');
    const filter = { kind: 'Grant', idDigest: keyFixture.keys.digest('oidc:Grant', id) };
    const legacy = await rows.findOneAndUpdate(filter, { $unset: { [field]: '' } }, { returnDocument: 'after' });
    expect(legacy).toBeTruthy();
    expect(await adapter.find('Grant', id)).toBeUndefined();
    await expect(adapter.upsert('Grant', id, grant, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await rows.findOne(filter)).toEqual(legacy);
    expect(await scopes(await createGrant())).toEqual(['openid']);
  });

  it.each([
    { field: 'accountId', value: 'other-fixture-account' },
    { field: 'clientId', value: 'other-fixture-client' },
    { field: 'accountVersion', value: 2 },
    { field: 'clientVersion', value: 2 },
  ] as const)('requires the grant and its credentials to agree on $field', async ({ field, value }) => {
    const grantId = await createGrant('openid offline_access');
    const rows = fixture.database.collection('oidc_objects');
    const kinds = ['AuthorizationCode', 'AccessToken', 'RefreshToken'] as const;
    const credentials = [];
    for (const kind of kinds) {
      const id = randomUUID();
      const payload = { jti: id, accountId: userId, clientId, grantId, iiat: Math.floor(Date.now() / 1000) };
      await adapter.upsert(kind, id, payload, 300);
      expect(await adapter.find(kind, id)).toMatchObject({ jti: id });
      credentials.push({ kind, id, payload });
    }
    const parent = await rows.updateOne({
      kind: 'Grant', idDigest: keyFixture.keys.digest('oidc:Grant', grantId),
    }, { $set: { [field]: value } });
    expect(parent.modifiedCount).toBe(1);
    for (const { kind, id, payload } of credentials) {
      expect(await adapter.find(kind, id)).toBeUndefined();
      await expect(adapter.upsert(kind, id, payload, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
      if (kind !== 'AccessToken') await expect(adapter.consume(kind, id)).rejects.toMatchObject({ error: 'invalid_grant' });
      const stored = await rows.findOne({ kind, idDigest: keyFixture.keys.digest(`oidc:${kind}`, id) });
      expect(stored).toMatchObject({ accountId: userId, accountVersion: 1, clientId, clientVersion: 1 });
      expect(stored?.consumedAt).toBeUndefined();
    }
  });

  it.each(['AuthorizationCode', 'RefreshToken', 'AccessToken'])('denies a retained %s before TTL cleanup', async (kind) => {
    const grantId = await createGrant('openid offline_access');
    const id = randomUUID();
    const payload = { jti: id, accountId: userId, clientId, grantId, iiat: Math.floor(Date.now() / 1000) };
    await adapter.upsert(kind, id, payload, 300);
    expect(await adapter.find(kind, id)).toMatchObject({ jti: id, grantId });
    const rows = fixture.database.collection('oidc_objects');
    const filter = { kind, idDigest: keyFixture.keys.digest(`oidc:${kind}`, id) };
    const before = await rows.findOne(filter);
    if (!before) throw new Error('Expected a persisted grant credential.');
    await revocations.grant(grantId, 'provider_revocation');
    expect(await rows.findOne(filter)).toEqual(before);
    expect(await adapter.find(kind, id)).toBeUndefined();
    await expect(adapter.upsert(kind, id, payload, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    const independent = await createGrant();
    await expect(adapter.upsert(kind, id, { ...payload, grantId: independent }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await scopes(independent)).toEqual(['openid']);
    if (kind !== 'AccessToken') await expect(adapter.consume(kind, id)).rejects.toMatchObject({ error: 'invalid_grant' });
    // Model staggered TTL removal without relying on the server sweep interval.
    await rows.deleteOne({ kind: 'Grant', idDigest: keyFixture.keys.digest('oidc:Grant', grantId) });
    await fixture.database.collection('revoked_grants').deleteMany({ grantIdDigest: keyFixture.keys.digest('grant', grantId) });
    expect(await adapter.find(kind, id)).toBeUndefined();
    await expect(adapter.upsert(kind, id, payload, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    if (kind !== 'AccessToken') await expect(adapter.consume(kind, id)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await rows.findOne(filter)).toEqual(before);
  });

  it('retains the denial event after the protected mutation and success audit roll back', async () => {
    const access = new AccessAuditService(audit);
    const request = { body: { password: 'synthetic-secret' }, url: '/api/v1/internal/users/forged-target' };
    access.begin(request, 'AdminController.status');
    access.identify(request, userId);
    const denied = new ApiError('last_security_admin', 'Denied.', 409);
    await expect(fixture.database.transaction(async (session) => {
      await fixture.database.collection('users').updateOne({ _id: userId }, { $set: { status: 'suspended' } }, { session });
      await audit.record({ actor: userId, action: 'admin.account_suspended' }, session);
      throw denied;
    })).rejects.toBe(denied);
    await access.rejected(request, denied);
    await access.rejected(request, denied);
    expect((await fixture.database.collection('users').findOne({ _id: userId }))?.status).toBe('active');
    const events = await fixture.database.collection('audit_events').find({}).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: userId, target: 'AdminController.status', action: 'authorization.rejected', outcome: 'failure', metadata: { reason: 'last_security_admin' } });
    expect(JSON.stringify(events)).not.toMatch(/synthetic-secret|forged-target/);
  });

  it('refuses a second fixture without deleting the already claimed database', async () => {
    await expect(createDatabaseFixture()).rejects.toThrow('Isolated database setup failed');
    await expect(attachDatabaseReplica(randomUUID())).rejects.toThrow('could not attach');
    expect(await fixture.database.collection('users').countDocuments({ _id: userId })).toBe(1);
    expect(await fixture.connection.db!.collection('_ksso_test_owner').countDocuments()).toBe(1);
  });
});
