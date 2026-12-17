import { generateKeyPairSync } from 'node:crypto';
import { existsSync, fsyncSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { writeKeyCandidate } from '../src/operator/key-candidate.js';
import { signingCommand } from '../src/operator/signing-command.js';
import { parseSigningDocument } from '../src/security/signing-keys.js';

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return { ...fs, fsyncSync: vi.fn(fs.fsyncSync) };
});

it('never publishes a partial key file and reports failure to sync its directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksso-candidate-sync-'));
  const output = join(dir, 'candidate');
  const sync = vi.mocked(fsyncSync);
  const fail = () => { throw new Error('Injected sync failure'); };
  try {
    sync.mockImplementationOnce(fail);
    expect(() => writeKeyCandidate(output, 'complete fixture')).toThrow('Injected sync failure');
    expect(readdirSync(dir)).toEqual([]);
    const syncFile = sync.getMockImplementation();
    if (!syncFile) throw new Error('Missing real file sync for the directory failure case.');
    sync.mockImplementationOnce(syncFile).mockImplementationOnce(fail);
    expect(() => writeKeyCandidate(output, 'complete fixture')).toThrow('Injected sync failure');
    expect(readdirSync(dir)).toEqual(['candidate']);
    expect(readFileSync(output, 'utf8')).toBe('complete fixture');
    expect(() => writeKeyCandidate(output, 'replacement')).toThrow();
    expect(readFileSync(output, 'utf8')).toBe('complete fixture');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('retains the selected signing window from final issuance and publishes complete private candidates', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksso-signing-command-'));
  const path = (name: string) => join(dir, name);
  const load = (name: string) => parseSigningDocument(JSON.parse(readFileSync(path(name), 'utf8'))).document;
  const day = 86400;
  const activatedAt = Date.UTC(2026, 0, 15);
  const lastIssuedAt = activatedAt + 3 * day * 1000;
  const overlap = 20 * day;
  const retiredAt = lastIssuedAt + overlap * 1000;
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    writeFileSync(path('original'), JSON.stringify({ keys: [{ ...privateKey.export({ format: 'jwk' }), alg: 'RS256', use: 'sig', kid: 'original' }] }), { flag: 'wx', mode: 0o600 });
    const staged = signingCommand(['signing:stage', '--input', path('original'), '--output', path('staged')]);
    if (typeof staged === 'string') throw new Error('Expected a staged signing key.');
    expect(Object.keys(staged).sort()).toEqual(['activeSigningKid', 'deploymentRequired', 'keyId', 'operation']);
    const activate = ['signing:activate', '--input', path('staged'), '--output', path('active'), '--kid', staged.keyId,
      '--published-at', new Date(activatedAt - 300000).toISOString(), '--overlap-seconds', String(overlap)];
    expect(() => signingCommand(activate, new Date(activatedAt - 1))).toThrow('propagation window');
    expect(existsSync(path('active'))).toBe(false);
    signingCommand(activate, new Date(activatedAt));
    const active = load('active');
    expect(active.active).toBe(staged.keyId);
    expect(active.keys.find((key) => key.kid === 'original')?.d).toBeUndefined();
    expect(active.lifecycle.original).toMatchObject({ overlapSeconds: overlap, retireAfter: new Date(activatedAt + overlap * 1000).toISOString() });
    const retire = ['signing:retire', '--kid', 'original', '--last-issued-at', new Date(lastIssuedAt).toISOString()];
    const retireUsing = (file: string, out: string, now: number, ...extra: string[]) =>
      signingCommand([...retire, '--input', path(file), '--output', path(out), ...extra], new Date(now));
    for (const extra of [[], ['--overlap-seconds', String(8 * day)]]) {
      expect(() => retireUsing('active', 'retired', retiredAt - 1, ...extra)).toThrow('overlap window');
      expect(existsSync(path('retired'))).toBe(false);
    }
    expect(() => retireUsing('active', 'retired', retiredAt, '--overlap-seconds', String(21 * day))).toThrow('overlap window');
    retireUsing('active', 'retired', retiredAt);
    expect(load('retired').keys.map((key) => key.kid)).toEqual([staged.keyId]);
    const bytes = readFileSync(path('retired'));
    expect(() => retireUsing('active', 'retired', retiredAt)).toThrow();
    expect(readFileSync(path('retired')).equals(bytes)).toBe(true);
    expect(statSync(path('retired')).mode & 0o777).toBe(0o600);

    delete active.lifecycle.original.overlapSeconds;
    writeFileSync(path('legacy'), JSON.stringify(active), { flag: 'wx', mode: 0o600 });
    expect(() => retireUsing('legacy', 'reviewed', retiredAt)).toThrow('legacy schedule');
    expect(() => retireUsing('legacy', 'reviewed', retiredAt - 1, '--overlap-seconds', String(overlap))).toThrow('overlap window');
    retireUsing('legacy', 'reviewed', retiredAt, '--overlap-seconds', String(overlap));
    expect(load('reviewed').active).toBe(staged.keyId);
    expect(readdirSync(dir).sort()).toEqual(['active', 'legacy', 'original', 'retired', 'reviewed', 'staged']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 30000);
