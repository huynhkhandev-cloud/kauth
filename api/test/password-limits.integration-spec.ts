import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { KeyringService } from '../src/security/keyring.service.js';
import { RateLimitService } from '../src/security/rate-limit.service.js';
import { parseSymmetricKeys } from '../src/security/symmetric-keys.js';
import { createDatabaseFixture, type DatabaseFixture } from './support/database-fixture.js';
import { createKeyFixture, type KeyFixture } from './support/key-fixture.js';

describe('shared password reservations across lookup-key versions', () => {
  const email = 'person@example.test';
  const ip = '192.0.2.15';
  const pair = email + '\0' + ip;
  let fixture: DatabaseFixture;
  let keyFixture: KeyFixture;
  let rotated: KeyringService;
  let oldLimiter: RateLimitService;
  let newLimiter: RateLimitService;
  let time: number;

  beforeAll(async () => {
    fixture = await createDatabaseFixture();
    try {
      keyFixture = createKeyFixture();
      const path = keyFixture.settings.get('KSSO_LOOKUP_KEYS_FILE');
      const original = parseSymmetricKeys(JSON.parse(readFileSync(path, 'utf8')));
      writeFileSync(path, JSON.stringify({
        active: 'next', keys: { ...original.keys, next: randomBytes(32).toString('base64url') },
      }));
      rotated = new KeyringService(keyFixture.settings);
    } catch (error) { keyFixture?.close(); await fixture.close(); throw error; }
  });
  beforeEach(async () => {
    await fixture.reset();
    oldLimiter = new RateLimitService(fixture.database, keyFixture.keys);
    newLimiter = new RateLimitService(fixture.database, rotated);
    // Use a future window so the TTL monitor cannot remove synthetic rows.
    time = (Math.floor(Date.now() / 900000) + 2) * 900000;
    vi.spyOn(fixture.database, 'primaryTime').mockImplementation(async () => new Date(time));
  });
  afterAll(async () => { try { await fixture?.close(); } finally { keyFixture?.close(); } });

  async function count(keys: KeyringService, scope = 'login-pair', identity = pair, at = time, seconds = 900) {
    const tracker = keys.digest('rate:' + scope, identity);
    return (await fixture.database.collection('rate_limit_buckets').findOne({
      tracker, window: Math.floor(at / (seconds * 1000)),
    }))?.count ?? 0;
  }

  it('admits five in-flight attempts across old and new service instances', async () => {
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, index) =>
      (index % 2 === 0 ? oldLimiter : newLimiter).password(email, ip)));
    const admitted = results.filter((r) => r.status === 'fulfilled');
    expect(admitted).toHaveLength(5);
    for (const result of results) {
      if (result.status === 'rejected') expect(result.reason).toMatchObject({ code: 'rate_limited' });
    }
    expect(await count(keyFixture.keys)).toBe(5);
    const [first] = admitted;
    await Promise.all([first.value(), first.value()]);
    expect(await count(keyFixture.keys)).toBe(4);
    await newLimiter.password(email, ip);
    await expect(oldLimiter.password(email, ip)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await count(keyFixture.keys)).toBe(5);
    expect(await count(keyFixture.keys, 'login-global', 'global', time, 60)).toBe(10);
    expect(await count(keyFixture.keys, 'login-account', email, time, 3600)).toBe(10);
    expect(await count(keyFixture.keys, 'login-ip', ip)).toBe(10);
  });

  it('rolls back the new tracker when the historical tracker denies admission', async () => {
    for (let i = 0; i < 4; i++) await oldLimiter.password(email, ip);
    const release = await newLimiter.password(email, ip);
    await expect(newLimiter.password(email, ip)).rejects.toMatchObject({ code: 'rate_limited' });
    expect(await count(rotated)).toBe(1);
    expect(await count(keyFixture.keys)).toBe(5);
    await release();
    expect(await count(rotated)).toBe(0);
    expect(await count(keyFixture.keys)).toBe(4);
  });

  it('charges every retained tracker for a denied public request during a key cutover', async () => {
    await newLimiter.take('reset-ip', ip, 1, 3600);
    await expect(newLimiter.take('reset-ip', ip, 1, 3600)).rejects.toMatchObject({ code: 'rate_limited' });
    for (const keys of [keyFixture.keys, rotated]) {
      expect(await count(keys, 'reset-ip', ip, time, 3600)).toBe(2);
    }
    await expect(oldLimiter.take('reset-ip', ip, 1, 3600)).rejects.toMatchObject({ code: 'rate_limited' });
  });

  it('refunds the captured window after rollover and tolerates prior TTL cleanup', async () => {
    const previous = time;
    const release = await newLimiter.password(email, ip);
    time += 900000;
    await newLimiter.password(email, ip);
    await fixture.database.collection('rate_limit_buckets').deleteOne({
      tracker: rotated.digest('rate:login-pair', pair), window: previous / 900000,
    });
    await release();
    expect(await count(keyFixture.keys, 'login-pair', pair, previous)).toBe(0);
    expect(await count(keyFixture.keys)).toBe(1);
    expect(await count(rotated)).toBe(1);
  });

  it('retries a duplicate on first reservation without repeating the wider charges', async () => {
    const transact = vi.spyOn(fixture.database, 'transaction').mockRejectedValueOnce({ code: 11000 });
    await newLimiter.password(email, ip);
    expect(transact).toHaveBeenCalledTimes(2);
    expect(await count(rotated)).toBe(1);
    expect(await count(keyFixture.keys)).toBe(1);
    expect(await count(keyFixture.keys, 'login-ip', ip)).toBe(1);
  });

  it('retains all charges on refund failure and admits requests in the next window', async () => {
    for (let i = 0; i < 4; i++) await newLimiter.password(email, ip);
    const release = await newLimiter.password(email, ip);
    const transact = fixture.database.transaction.bind(fixture.database);
    vi.spyOn(fixture.database, 'transaction').mockImplementationOnce((work) => transact(async (session) => {
      await work(session);
      throw new Error('Synthetic refund failure before commit');
    }));
    await expect(release()).rejects.toMatchObject({ code: 'unavailable' });
    expect(await count(keyFixture.keys)).toBe(5);
    expect(await count(rotated)).toBe(5);
    await expect(newLimiter.password(email, ip)).rejects.toMatchObject({ code: 'rate_limited' });
    time += 900000;
    await newLimiter.password(email, ip);
    expect(await count(keyFixture.keys)).toBe(1);
  });

  it('uses primary time for public budgets and pair reservations on hosts with opposite clock offsets', async () => {
    vi.mocked(fixture.database.primaryTime).mockRestore();
    const db = fixture.connection.db!;
    const before: Date = (await db.command({ hello: 1 })).localTime;
    const localClock = vi.spyOn(Date, 'now');
    try {
      for (const [index, limiter] of [oldLimiter, newLimiter].entries()) {
        localClock.mockReturnValue(before.getTime() + (index === 0 ? -86400000 : 86400000));
        await limiter.take('reset-ip', ip, 20, 3600);
        await limiter.password(email, ip);
      }
    } finally { localClock.mockRestore(); }
    const after: Date = (await db.command({ hello: 1 })).localTime;
    for (const [scope, identity, seconds] of [
      ['reset-ip', ip, 3600], ['login-global', 'global', 60], ['login-account', email, 3600],
      ['login-ip', ip, 900], ['login-pair', pair, 900],
    ] as const) {
      const tracker = keyFixture.keys.digest('rate:' + scope, identity);
      const buckets = await fixture.database.collection('rate_limit_buckets').find({ tracker }).toArray();
      expect(buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(2);
      for (const bucket of buckets) {
        const duration = seconds * 1000;
        expect(bucket.window).toBeGreaterThanOrEqual(Math.floor(before.getTime() / duration));
        expect(bucket.window).toBeLessThanOrEqual(Math.floor(after.getTime() / duration));
        expect(bucket.expiresAt.getTime()).toBe((bucket.window + 1) * duration);
        expect(bucket.purgeAt.getTime()).toBe(bucket.expiresAt.getTime() + 60000);
      }
    }
  });

  it('stops admissions when the primary clock read is unavailable', async () => {
    vi.mocked(fixture.database.primaryTime).mockRestore();
    const lookup = vi.spyOn(fixture.database, 'collection').mockImplementation(() => {
      throw new Error('Synthetic clock lookup failure');
    });
    await expect(oldLimiter.take('reset-ip', ip, 20, 3600)).rejects.toMatchObject({ code: 'unavailable' });
    await expect(oldLimiter.password(email, ip)).rejects.toMatchObject({ code: 'unavailable' });
    expect(lookup.mock.calls).toEqual([['migrations'], ['migrations']]);
    lookup.mockRestore();
    expect(await fixture.database.collection('rate_limit_buckets').countDocuments({})).toBe(0);
  });
});
