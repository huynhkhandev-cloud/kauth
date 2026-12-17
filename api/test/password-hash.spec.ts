import { ConfigService } from '@nestjs/config';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Environment } from '../src/config/environment.js';
import { Settings } from '../src/config/settings.js';
import { PasswordService } from '../src/credentials/password.service.js';

const { derive, now } = vi.hoisted(() => ({
  derive: vi.fn<typeof import('node:crypto').argon2>(),
  now: vi.fn<() => number>(),
}));
vi.mock('node:crypto', async (original) => ({ ...await original<typeof import('node:crypto')>(), argon2: derive }));
vi.mock('node:perf_hooks', async (original) => ({ ...await original<typeof import('node:perf_hooks')>(), performance: { now } }));

const salt = 'A'.repeat(22);
const tag = 'A'.repeat(43);
const mixedCost = `$argon2id$v=19$m=98304,t=2,p=2$${salt}$${tag}`;

function finish(index: number, error: Error | null = null) {
  const callback = derive.mock.calls[index][2];
  callback(error, Buffer.alloc(32));
}

describe('production password blocklist', () => {
  it('rejects missing or blank lists and preserves spaces in actual password entries', () => {
    const directory = mkdtempSync(join(tmpdir(), 'ksso-blocklist-'));
    const path = join(directory, 'fixture.txt');
    const load = (file: string) => new PasswordService(new Settings(new ConfigService<Environment, true>({
      NODE_ENV: 'production', KSSO_PASSWORD_BLOCKLIST_FILE: file,
      KSSO_PASSWORD_MIN_LENGTH: 15, KSSO_PASSWORD_MAX_LENGTH: 128,
    })));
    try {
      expect(() => load('')).toThrow(expect.objectContaining({ code: 'password_blocklist_required' }));
      expect(() => load(path)).toThrow(expect.objectContaining({ code: 'password_blocklist_unavailable' }));
      writeFileSync(path, ' \r\n\t\n');
      expect(() => load(path)).toThrow(expect.objectContaining({ code: 'password_blocklist_empty' }));
      writeFileSync(path, Buffer.from([0xc3, 0x28]));
      expect(() => load(path)).toThrow(expect.objectContaining({ code: 'password_blocklist_encoding' }));
      const entry = ' a synthetic blocked phrase ';
      const other = 'Another synthetic blocked phrase';
      writeFileSync(path, '\uFEFF' + entry + '\r' + other + '\r\n');
      const passwords = load(path);
      expect(() => passwords.validate(entry.toUpperCase())).toThrow(expect.objectContaining({ code: 'weak_password' }));
      expect(() => passwords.validate(other)).toThrow(expect.objectContaining({ code: 'weak_password' }));
      expect(() => passwords.validate(entry.trim())).not.toThrow();
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });
});

describe('password hash admission and stored parameters', () => {
  let passwords: PasswordService;
  beforeEach(() => {
    derive.mockReset();
    now.mockReturnValue(0);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    passwords = new PasswordService(new Settings(new ConfigService<Environment, true>({
      NODE_ENV: 'test', KSSO_PASSWORD_BLOCKLIST_FILE: '', KSSO_HASH_CONCURRENCY: 1,
      KSSO_PASSWORD_MIN_LENGTH: 24, KSSO_PASSWORD_MAX_LENGTH: 64,
      KSSO_HASH_QUEUE_LIMIT: 2, KSSO_HASH_QUEUE_TIMEOUT_SECONDS: 1,
    })));
  });
  afterEach(() => { vi.useRealTimers(); });

  it('enforces configured code-point limits for new passwords and still verifies an older credential', async () => {
    const character = '🔑';
    const oldPassword = character.repeat(23);
    expect(() => passwords.validate(oldPassword)).toThrow(expect.objectContaining({ code: 'weak_password' }));
    expect(() => passwords.validate(character.repeat(24))).not.toThrow();
    expect(() => passwords.validate(oldPassword + '\uD800')).toThrow(expect.objectContaining({ code: 'weak_password' }));
    expect(() => passwords.validate(oldPassword + '\uDC00')).toThrow(expect.objectContaining({ code: 'weak_password' }));
    expect(() => passwords.validate(oldPassword + '\uFFFD')).not.toThrow();
    expect(() => passwords.validate(character.repeat(64))).not.toThrow();
    expect(() => passwords.validate(character.repeat(65))).toThrow(expect.objectContaining({ code: 'weak_password' }));
    expect(derive).not.toHaveBeenCalled();
    const verified = passwords.verify(oldPassword, mixedCost);
    expect(derive.mock.calls[0][1].message).toBe(oldPassword);
    finish(0);
    await expect(verified).resolves.toBe(true);
  });

  it('requires a well-formed Unicode string for password verification', async () => {
    for (const invalid of ['\uD800', '\uDC00']) {
      await expect(passwords.verify(invalid, mixedCost)).resolves.toBe(false);
      await expect(passwords.verify(invalid)).resolves.toBe(false);
    }
    expect(derive).not.toHaveBeenCalled();
    const valid = passwords.verify('🔑\uFFFD', mixedCost);
    expect(derive.mock.calls[0][1].message).toBe('🔑\uFFFD');
    finish(0);
    await expect(valid).resolves.toBe(true);
  });

  it('caps running and queued work and hands off in order after a native error', async () => {
    const first = passwords.hash('first');
    const second = passwords.verify('second');
    const third = passwords.hash('third');
    await expect(passwords.hash('excess')).rejects.toMatchObject({ code: 'busy' });
    expect(passwords.capacity()).toEqual({
      active: 1, queued: 2, concurrency: 1, queueLimit: 2, queueFull: 1, queueTimeout: 0,
      completed: 0, nativeFailures: 0, executionSeconds: 0,
    });
    expect(derive).toHaveBeenCalledTimes(1);
    const failed = expect(first).rejects.toThrow('synthetic failure');
    now.mockReturnValue(100);
    finish(0, new Error('synthetic failure'));
    await failed;
    expect(derive.mock.calls.map(([, options]) => options.message)).toEqual(['first', 'second']);
    now.mockReturnValue(250);
    finish(1);
    await expect(second).resolves.toBe(false);
    expect(derive.mock.calls[2][1].message).toBe('third');
    now.mockReturnValue(500);
    finish(2);
    await third;
    expect(passwords.capacity()).toMatchObject({
      active: 0, queued: 0, queueFull: 1, queueTimeout: 0, completed: 3, nativeFailures: 1, executionSeconds: 0.5,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires a queued request without freeing the running slot', async () => {
    const running = passwords.hash('running');
    const timedOut = expect(passwords.hash('timed out')).rejects.toMatchObject({ code: 'busy' });
    now.mockReturnValue(1000);
    vi.advanceTimersByTime(1000);
    await timedOut;
    expect(passwords.capacity()).toMatchObject({ active: 1, queued: 0, queueFull: 0, queueTimeout: 1, completed: 0, nativeFailures: 0 });
    const later = passwords.hash('later');
    expect(derive).toHaveBeenCalledTimes(1);
    finish(0);
    await running;
    expect(derive.mock.calls[1][1].message).toBe('later');
    finish(1);
    await later;
  });

  it('skips an expired waiter at handoff even before its delayed timer fires', async () => {
    const running = passwords.hash('running');
    const expired = expect(passwords.hash('expired')).rejects.toMatchObject({ code: 'busy' });
    now.mockReturnValue(500);
    const live = passwords.hash('live');
    now.mockReturnValue(1000);
    finish(0);
    await Promise.all([expired, running]);
    expect(derive.mock.calls.map(([, options]) => options.message)).toEqual(['running', 'live']);
    finish(1);
    await live;
    expect(passwords.capacity()).toMatchObject({ active: 0, queued: 0, queueTimeout: 1 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    undefined, 42, {}, 'x'.repeat(513), mixedCost.replace('98304', '983040'),
    mixedCost.replace('98304', '098304'), mixedCost.replace('v=19', 'v=16'),
    mixedCost.replace(salt, 'A'.repeat(21) + 'B'), mixedCost.slice(0, -1) + 'B',
  ])('routes malformed or missing stored record %# through baseline dummy work', async (stored) => {
    // Documents read from MongoDB can violate the declared string type.
    expect(passwords.supportsHash(stored)).toBe(false);
    const result = passwords.verify('candidate', stored as string | undefined);
    expect(derive.mock.calls[0].slice(0, 2)).toEqual(['argon2id', expect.objectContaining({
      memory: 65536, passes: 3, parallelism: 1, tagLength: 32,
    })]);
    finish(0);
    await expect(result).resolves.toBe(false);
  });

  it.each([
    [mixedCost, 98304, 3, 2],
    [mixedCost.replace('98304,t=2', '19456,t=5'), 65536, 5, 2],
  ] as const)('upgrades only sub-baseline costs for record %#', async (stored, memory, passes, parallelism) => {
    expect(passwords.supportsHash(stored)).toBe(true);
    expect(passwords.needsRehash(stored)).toBe(true);
    const verified = passwords.verify('candidate', stored);
    finish(0);
    await expect(verified).resolves.toBe(true);
    const replacement = passwords.hash('candidate', stored);
    expect(derive.mock.calls[1][1]).toMatchObject({ memory, passes, parallelism });
    expect(derive.mock.calls[1][1].nonce).not.toEqual(derive.mock.calls[0][1].nonce);
    finish(1);
    const hash = await replacement;
    expect(hash.split('$')[3]).toBe(`m=${memory},t=${passes},p=${parallelism}`);
    expect(passwords.needsRehash(hash)).toBe(false);
  });
});
