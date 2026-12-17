import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseEnv, promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { parseSigningDocument } from '../src/security/signing-keys.js';

const api = resolve(import.meta.dirname, '..');
const exec = promisify(execFile);
let root: string;
let env: string;
let script: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ksso-local-setup-'));
  mkdirSync(join(root, 'scripts'));
  mkdirSync(join(root, 'src/operator'), { recursive: true });
  mkdirSync(join(root, 'src/security'));
  script = join(root, 'scripts/provision-local-env.mjs');
  env = join(root, '.env');
  copyFileSync(join(api, 'scripts/provision-local-env.mjs'), script);
  copyFileSync(join(api, 'src/operator/key-candidate.ts'), join(root, 'src/operator/key-candidate.ts'));
  copyFileSync(join(api, 'src/security/protected-file.ts'), join(root, 'src/security/protected-file.ts'));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function provision(preload?: string) {
  const args = preload ? ['--import', preload, script] : [script];
  return exec(process.execPath, args, { cwd: root, env: {}, timeout: 30000 });
}

function secrets() {
  const directory = join(root, '.secrets');
  return readdirSync(directory).sort().map((name) => {
    const path = join(directory, name);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    return { name, checksum: createHash('sha256').update(readFileSync(path)).digest('hex') };
  });
}

it.each(['new', 'existing'])('preserves settings and keys across concurrent setup of a %s environment and a retry', async (kind) => {
  const original = kind === 'existing'
    ? 'export KSSO_PUBLIC_ORIGIN="http://localhost:5217"\r\nMONGODB_PASSWORD="fixture-value#only"\r\nNOTE="line one\nHOST=inside a multiline value"'
    : '';
  if (kind === 'existing') writeFileSync(env, original, { mode: 0o644 });
  const results = await Promise.allSettled([provision(), provision()]);
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    expect(result.value.stdout + result.value.stderr).not.toContain('fixture-value');
  }
  const installed = readFileSync(env, 'utf8');
  expect(installed.startsWith(original)).toBe(true);
  const origin = kind === 'existing' ? 'http://localhost:5217' : 'http://localhost:5173';
  expect(parseEnv(installed)).toMatchObject({ HOST: '127.0.0.1', KSSO_PUBLIC_ORIGIN: origin, KSSO_ISSUER: `${origin}/oidc` });
  expect(installed.match(/^KSSO_ISSUER=/gm)).toHaveLength(1);
  expect(statSync(env).mode & 0o777).toBe(0o600);
  const initialKeys = secrets();
  expect(initialKeys).toHaveLength(5);
  const signing = JSON.parse(readFileSync(join(root, '.secrets/signing.jwks.json'), 'utf8'));
  expect(parseSigningDocument(signing).keys[0].kid).toBe(signing.active);

  const retry = await provision();
  expect(retry.stdout).toContain('0 missing fields');
  expect(readFileSync(env, 'utf8')).toBe(installed);
  expect(secrets()).toEqual(initialKeys);
}, 45000);

it('uses the installed runtime parser when adding the missing origin for a configured issuer', async () => {
  symlinkSync(join(api, 'node_modules'), join(root, 'node_modules'), 'dir');
  const original = 'KSSO_ISSUER=`http://localhost:5201/oidc`\n';
  writeFileSync(env, original);
  await provision();
  const installed = readFileSync(env, 'utf8');
  expect(installed.startsWith(original)).toBe(true);
  expect(installed).toContain('KSSO_PUBLIC_ORIGIN="http://localhost:5201"');
  expect(installed.match(/^KSSO_ISSUER=/gm)).toHaveLength(1);
}, 45000);

it('keeps the original environment after a partial staging write and reuses the keys on retry', async () => {
  const original = 'MONGODB_NAME=ksso_fixture\n';
  writeFileSync(env, original, { mode: 0o600 });
  const fault = join(root, 'incomplete-write.mjs');
  writeFileSync(fault, `
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, data, ...options) => {
      if (typeof file === 'number' && Buffer.isBuffer(data)) {
        fs.writeSync(file, data.subarray(0, 4));
        throw new Error('Synthetic incomplete environment write');
      }
      return write(file, data, ...options);
    };
    syncBuiltinESMExports();
  `);
  await expect(provision(fault)).rejects.toThrow('Synthetic incomplete environment write');
  expect(readFileSync(env, 'utf8')).toBe(original);
  expect(readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  const keysBeforeRetry = secrets();
  await provision();
  expect(secrets()).toEqual(keysBeforeRetry);
  expect(readFileSync(env, 'utf8').startsWith(original)).toBe(true);
}, 45000);

it('refuses a dangling environment symlink before creating keys or the link target', async () => {
  const target = join(root, 'absent');
  symlinkSync(target, env);
  await expect(provision()).rejects.toThrow();
  expect(existsSync(target)).toBe(false);
  expect(existsSync(join(root, '.secrets'))).toBe(false);
});

it('requires each missing configured local key to be restored and then reuses the restored files', async () => {
  await provision();
  const installed = readFileSync(env, 'utf8');
  const paths = Object.entries(parseEnv(installed)).filter(([field]) => field.endsWith('_FILE'));
  expect(paths).toHaveLength(5);
  const initialKeys = secrets();
  for (const [field, path] of paths) {
    if (!path) throw new Error(`Missing fixture key path for ${field}.`);
    const backup = join(root, 'backup-key');
    renameSync(path, backup);
    await expect(provision()).rejects.toThrow(field);
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(env, 'utf8')).toBe(installed);
    renameSync(backup, path);
  }
  await provision();
  expect(secrets()).toEqual(initialKeys);
}, 45000);

it('preserves external key settings without generating unused local substitutes', async () => {
  const external = join(root, 'operator-managed.jwks');
  const original = `KSSO_SIGNING_JWKS_FILE=${external}\n`;
  writeFileSync(env, original);
  await provision();
  expect(readFileSync(env, 'utf8').startsWith(original)).toBe(true);
  expect(existsSync(external)).toBe(false);
  expect(secrets().map(({ name }) => name)).toEqual([
    'cookie-keys.json', 'encryption-keys.json', 'lookup-keys.json', 'portal-client-secret.txt',
  ]);
});

it('rejects an oversized managed key before adding settings or provisioning its siblings', async () => {
  const directory = join(root, '.secrets');
  mkdirSync(directory, { mode: 0o700 });
  const path = join(directory, 'cookie-keys.json');
  writeFileSync(path, Buffer.alloc(1048577, 65), { mode: 0o600 });
  const original = `KSSO_COOKIE_KEYS_FILE=${path}\n`;
  writeFileSync(env, original, { mode: 0o600 });
  await expect(provision()).rejects.toThrow('KSSO_COOKIE_KEYS_FILE');
  expect(statSync(path).size).toBe(1048577);
  expect(readdirSync(directory)).toEqual(['cookie-keys.json']);
  expect(readFileSync(env, 'utf8')).toBe(original);
});

it('protects a managed filename that was configured for a different purpose', async () => {
  const directory = join(root, '.secrets');
  const path = join(directory, 'encryption-keys.json');
  const original = `KSSO_LOOKUP_KEYS_FILE=${path}\n`;
  writeFileSync(env, original);
  await expect(provision()).rejects.toThrow('KSSO_LOOKUP_KEYS_FILE');
  expect(readdirSync(directory)).toEqual([]);
  writeFileSync(path, 'fixture lookup key', { mode: 0o600 });
  await expect(provision()).rejects.toThrow('Choose a separate key path for KSSO_ENCRYPTION_KEYS_FILE');
  expect(readdirSync(directory)).toEqual(['encryption-keys.json']);
  expect(readFileSync(path, 'utf8')).toBe('fixture lookup key');
  expect(readFileSync(env, 'utf8')).toBe(original);
}, 45000);
