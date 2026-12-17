import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import type { Database } from '../src/database/database.service.js';
import { MetricsService } from '../src/health/metrics.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { RevocationService } from '../src/oidc/revocation.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { SecurityContext } from '../src/security/security-context.js';
import { parseSymmetricKeys } from '../src/security/symmetric-keys.js';
import { attachDatabaseReplica, createDatabaseFixture, type DatabaseFixture } from './support/database-fixture.js';
import { createKeyFixture, type KeyFixture } from './support/key-fixture.js';

describe('OIDC replay marker registration across a lookup-key cutover', () => {
  const kind = 'ReplayDetection';
  let fixture: DatabaseFixture;
  let peer: Awaited<ReturnType<typeof attachDatabaseReplica>>;
  let keyFixture: KeyFixture;
  let staged: KeyringService;
  let activated: KeyringService;

  beforeAll(async () => {
    fixture = await createDatabaseFixture();
    peer = await attachDatabaseReplica(fixture.runId);
    keyFixture = createKeyFixture();
    const file = keyFixture.settings.get('KSSO_LOOKUP_KEYS_FILE');
    const ring = parseSymmetricKeys(JSON.parse(readFileSync(file, 'utf8')));
    const keys = { ...ring.keys, next: randomBytes(32).toString('base64url') };
    writeFileSync(file, JSON.stringify({ active: ring.active, keys }));
    staged = new KeyringService(keyFixture.settings);
    writeFileSync(file, JSON.stringify({ active: 'next', keys }));
    activated = new KeyringService(keyFixture.settings);
  });
  beforeEach(() => fixture.reset());
  afterAll(async () => {
    try { await peer?.close(); }
    finally { try { await fixture?.close(); } finally { keyFixture?.close(); } }
  });

  function adapter(db: Database, keys: KeyringService) {
    const context = new SecurityContext();
    const settings = keyFixture.settings;
    const audit = new AuditService(db, settings, context, new MetricsService());
    const service = new MongoAdapterService(db, keys, settings, new RevocationService(db, keys, settings, audit), context);
    const Adapter = service.factory();
    return new Adapter(kind);
  }

  async function seed(keys: KeyringService, id: string, expiresAt?: Date) {
    const _id = randomUUID();
    const row = {
      _id, kind, idDigest: keys.digest('oidc:ReplayDetection', id),
      payload: keys.seal({ kind, jti: id }, `oidc:ReplayDetection:${_id}`),
      createdAt: new Date(), ...(expiresAt ? { expiresAt } : {}), purgeAt: new Date(Date.now() + 3600000),
    };
    await fixture.database.collection('oidc_objects').insertOne(row);
    return row;
  }

  it('accepts exactly one registration and returns its complete payload to both key versions', async () => {
    const id = randomUUID();
    const writers = [adapter(fixture.database, staged), adapter(peer.database, activated)];
    const payloads = writers.map((_, i) => ({ kind, jti: id, iss: 'fixture', extra: { attempt: i } }));
    const results = await Promise.allSettled(writers.map((writer, i) => writer.upsert(id, payloads[i], 300)));
    const successes = results.flatMap((result, i) => result.status === 'fulfilled' ? [i] : []);
    expect(successes).toHaveLength(1);
    const winner = successes[0];
    expect(results[1 - winner]).toMatchObject({ status: 'rejected', reason: { error: 'invalid_grant' } });
    for (const writer of writers) expect(await writer.find(id)).toEqual(payloads[winner]);
    const rows = await fixture.database.collection('oidc_objects').find({ kind }).toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0].idDigest).toBe([staged, activated][winner].digest('oidc:ReplayDetection', id));
    expect(JSON.stringify(rows)).not.toContain(id);
  });

  it('finds a live historical marker when another key has an expired row and holds the claim through destroy', async () => {
    const id = randomUUID();
    await seed(activated, id, new Date(0));
    await seed(staged, id, new Date(Date.now() + 300000));
    const writer = adapter(peer.database, activated);
    expect(await writer.find(id)).toEqual({ kind, jti: id });
    await expect(writer.upsert(id, { kind, jti: id }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    await writer.destroy(id);
    expect(await writer.find(id)).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind, destroyedAt: { $exists: true } })).toBe(2);
    await expect(writer.upsert(id, { kind, jti: id }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
  });

  it('rolls back replacement and cleanup together, then reclaims expired markers without waiting for TTL', async () => {
    const id = randomUUID();
    const previous = await seed(staged, id, new Date(0));
    const active = await seed(activated, id, new Date(0));
    const writer = adapter(fixture.database, activated);
    const rows = fixture.database.collection('oidc_objects');
    const payload = { kind, jti: id, iss: 'fixture' };
    const transact = fixture.database.transaction.bind(fixture.database);
    vi.spyOn(fixture.database, 'transaction').mockImplementationOnce((work) => transact(async (session) => {
      await work(session);
      throw new Error('Synthetic rollback');
    }));
    await expect(writer.upsert(id, payload, 300)).rejects.toThrow('Synthetic rollback');
    expect(await rows.findOne({ _id: previous._id })).toEqual(previous);
    expect(await rows.findOne({ _id: active._id })).toEqual(active);
    expect(await writer.find(id)).toBeUndefined();
    await writer.upsert(id, payload, 300);
    expect(await writer.find(id)).toEqual(payload);
    expect(await rows.countDocuments({ kind })).toBe(1);
    expect(await rows.findOne({ _id: active._id })).toMatchObject({ idDigest: active.idDigest });
  });

  it('requires a deadline before reusing a retained identifier', async () => {
    const id = randomUUID();
    const original = await seed(staged, id);
    const writer = adapter(peer.database, activated);
    expect(await writer.find(id)).toBeUndefined();
    await expect(writer.upsert(id, { kind, jti: id }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await fixture.database.collection('oidc_objects').findOne({ kind })).toEqual(original);
  });

  it.each(['absolute expiry', 'relative TTL'] as const)('stores the %s against database time', async (source) => {
    const id = randomUUID();
    const db = fixture.database;
    const start = await db.primaryTime();
    const exp = Math.floor(start.getTime() / 1000) + 600;
    const payload = { kind, jti: id, ...(source === 'absolute expiry' && { exp }) };
    const writer = adapter(db, staged);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start.getTime() + 120000);
      await writer.upsert(id, payload, 300);
    } finally { vi.useRealTimers(); }
    const end = await db.primaryTime();
    const row = await db.collection('oidc_objects').findOne({ kind, idDigest: staged.digest('oidc:ReplayDetection', id) });
    if (!row?.expiresAt) throw new Error('Missing fixture replay marker.');
    expect(row.createdAt.getTime()).toBeGreaterThanOrEqual(start.getTime());
    expect(row.createdAt.getTime()).toBeLessThanOrEqual(end.getTime());
    expect(row.purgeAt).toEqual(row.expiresAt);
    if (source === 'absolute expiry') expect(row.expiresAt.getTime()).toBe(exp * 1000);
    else {
      expect(row.expiresAt.getTime()).toBeGreaterThanOrEqual(start.getTime() + 300000);
      expect(row.expiresAt.getTime()).toBeLessThanOrEqual(end.getTime() + 300000);
    }
    expect(await adapter(peer.database, activated).find(id)).toEqual(payload);
  });

  it('rejects an elapsed provider deadline even when a relative lifetime is supplied', async () => {
    const db = fixture.database;
    const id = randomUUID();
    const exp = Math.floor((await db.primaryTime()).getTime() / 1000) - 1;
    await expect(adapter(db, staged).upsert(id, { kind, jti: id, exp }, 300)).rejects.toMatchObject({ error: 'invalid_grant' });
    expect(await db.collection('oidc_objects').countDocuments({ kind })).toBe(0);
  });

  it('retries an initial unique-key conflict and moves an expired historical claim to the active key', async () => {
    const id = randomUUID();
    const previous = await seed(staged, id, new Date(0));
    const writer = adapter(peer.database, activated);
    const transact = vi.spyOn(peer.database, 'transaction').mockRejectedValueOnce({ code: 11000 });
    const payload = { kind, jti: id, iss: 'fixture' };
    await writer.upsert(id, payload, 300);
    expect(transact).toHaveBeenCalledTimes(2);
    expect(await fixture.database.collection('oidc_objects').findOne({ _id: previous._id })).toMatchObject({
      idDigest: activated.digest('oidc:ReplayDetection', id),
    });
    expect(await adapter(fixture.database, staged).find(id)).toEqual(payload);
  });
});
