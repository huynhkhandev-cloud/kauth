import { randomBytes } from 'node:crypto';
import { appendFileSync, chmodSync, fstatSync, readFileSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startupDiagnostic } from '../src/common/startup-error.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { readProtectedFile } from '../src/security/protected-file.js';
import { createKeyFixture, type KeyFixture } from './support/key-fixture.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fstatSync: vi.fn(fs.fstatSync) };
});

describe('protected keys at startup', () => {
  let fixture: KeyFixture;
  beforeEach(() => { fixture = createKeyFixture(); });
  afterEach(() => { fixture?.close(); });

  function diagnostic(): string {
    try { new KeyringService(fixture.settings); }
    catch (error) { return startupDiagnostic(error, 'dependency_initialization'); }
    throw new Error('Expected key loading to fail.');
  }

  it.each([
    ['encryption', 'lookup'], ['encryption', 'cookie'], ['lookup', 'cookie'],
  ] as const)('rejects shared material across %s and %s, including retained versions with different IDs', (first, second) => {
    const fresh = () => randomBytes(32).toString('base64url');
    const retained = { encryption: fresh(), lookup: fresh(), cookie: fresh() };
    retained[second] = retained[first];
    const encryption = { active: 'current', keys: { current: fresh(), archived: retained.encryption } };
    const lookup = { active: 'current', keys: { current: fresh(), previous: retained.lookup } };
    const cookies = [fresh(), retained.cookie];
    writeFileSync(fixture.environment.KSSO_ENCRYPTION_KEYS_FILE, JSON.stringify(encryption));
    writeFileSync(fixture.environment.KSSO_LOOKUP_KEYS_FILE, JSON.stringify(lookup));
    writeFileSync(fixture.environment.KSSO_COOKIE_KEYS_FILE, JSON.stringify(cookies));
    const result = diagnostic();
    expect(result).toContain('[protected_key_reuse]');
    expect(result).not.toContain(retained[first]);
  });

  it('accepts matching key IDs across purposes when the material differs', () => {
    expect(fixture.keys.activeEncryptionKid).toBe(fixture.keys.activeLookupKid);
    const sealed = fixture.keys.seal('sample', 'example');
    expect(fixture.keys.open(sealed, 'example')).toBe('sample');
  });

  it('accepts exactly one MiB and rejects the next byte', () => {
    const path = fixture.environment.KSSO_PORTAL_CLIENT_SECRET_FILE;
    const contents = 'é'.repeat(524288);
    writeFileSync(path, contents);
    expect(readProtectedFile(path) === contents).toBe(true);
    appendFileSync(path, 'x');
    expect(() => readProtectedFile(path)).toThrow('bounded');
  });

  it.each(['grows', 'shrinks'])('rejects an input whose size %s after inspecting the descriptor', (change) => {
    const path = fixture.environment.KSSO_PORTAL_CLIENT_SECRET_FILE;
    const original = statSync(path);
    if (change === 'grows') appendFileSync(path, 'x');
    else truncateSync(path, original.size - 1);
    vi.mocked(fstatSync).mockReturnValueOnce(original);
    expect(() => readProtectedFile(path)).toThrow('changed size');
  });

  it('identifies a mismatched signing key without reporting its contents', () => {
    const path = fixture.environment.KSSO_SIGNING_JWKS_FILE;
    const input = JSON.parse(readFileSync(path, 'utf8'));
    // An odd exponent different from the one used to generate this fixture key.
    input.keys[0].e = 'Aw';
    writeFileSync(path, JSON.stringify(input));
    const result = diagnostic();
    expect(result).toContain('KSSO_SIGNING_JWKS_FILE');
    expect(result).not.toContain(input.keys[0].d);
    expect(result).not.toContain(path);
  });

  it.each(['missing', 'malformed', 'readable by group'] as const)('names the setting and redacts its path and contents when the signing file is %s', (condition) => {
    const path = fixture.environment.KSSO_SIGNING_JWKS_FILE;
    const marker = 'synthetic-private-parser-input';
    if (condition === 'missing') unlinkSync(path);
    if (condition === 'malformed') writeFileSync(path, marker);
    if (condition === 'readable by group') chmodSync(path, 0o640);
    const result = diagnostic();
    expect(result).toContain('[protected_keys_invalid]');
    expect(result).toContain('KSSO_SIGNING_JWKS_FILE');
    expect(result).not.toContain(path);
    expect(result).not.toContain(marker);
  });
});
