// Local file provisioning only. The shared file writer uses Node built-ins.
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync,
  mkdirSync, openSync, readFileSync, renameSync,
} from 'node:fs';
import { resolve, dirname, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { publishPrivateFile, writeKeyCandidate } from '../src/operator/key-candidate.ts';
import { readProtectedFile } from '../src/security/protected-file.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const secrets = resolve(root, '.secrets');
const envPath = resolve(root, '.env');
function readEnvironment() {
  let fd;
  try { fd = openSync(envPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW); }
  catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('The environment path must be a regular file.');
    if ((stat.mode & 0o777) !== 0o600) fchmodSync(fd, 0o600);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

const original = readEnvironment();
// Use the runtime's dotenv syntax when Nest is installed. A fresh checkout can
// still provision a standard Node .env before dependencies have been installed.
function environmentParser() {
  const require = createRequire(import.meta.url);
  let configPath;
  try { configPath = require.resolve('@nestjs/config/package.json'); }
  catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return parseEnv;
    throw error;
  }
  return createRequire(configPath)('dotenv').parse;
}
const fields = environmentParser()(original?.toString('utf8') ?? '');
mkdirSync(secrets, { recursive: true, mode: 0o700 });
const directory = openSync(secrets, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
try { fchmodSync(directory, 0o700); } finally { closeSync(directory); }

function assertPrivateKey(path, field) {
  try {
    if (readProtectedFile(path).length) return;
  } catch {
    // Report the setting, keeping the underlying path and key contents private.
  }
  throw new Error(`Check ${field} and restore the original nonempty owner-only key file (maximum 1 MiB) before retrying local setup.`);
}

function provision(path, generate, field) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    try { writeKeyCandidate(path, generate()); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      // Another provisioner may have installed the complete key first.
    }
  }
  assertPrivateKey(path, field);
  return path;
}
const random = () => randomBytes(32).toString('base64url');
const ring = () => { const kid = randomUUID(); return JSON.stringify({ active: kid, keys: { [kid]: random() } }, null, 2) + '\n'; };
function signingDocument() {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
  const kid = randomUUID();
  return JSON.stringify({ active: kid, keys: [{ ...privateKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] }, null, 2) + '\n';
}
const managedKeys = [
  { field: 'KSSO_SIGNING_JWKS_FILE', name: 'signing.jwks.json', generate: signingDocument },
  { field: 'KSSO_COOKIE_KEYS_FILE', name: 'cookie-keys.json', generate: () => JSON.stringify([random()]) + '\n' },
  { field: 'KSSO_ENCRYPTION_KEYS_FILE', name: 'encryption-keys.json', generate: ring },
  { field: 'KSSO_LOOKUP_KEYS_FILE', name: 'lookup-keys.json', generate: ring },
  { field: 'KSSO_PORTAL_CLIENT_SECRET_FILE', name: 'portal-client-secret.txt', generate: () => random() + '\n' },
];
// Check all configured local keys before generating any missing settings. An
// existing reference may protect persisted data even if its file is gone.
const localKeyPaths = new Set(managedKeys.map(({ name }) => resolve(secrets, name)));
const referencedPaths = new Set();
for (const { field } of managedKeys) {
  const configured = fields[field];
  if (configured && isAbsolute(configured) && localKeyPaths.has(resolve(configured))) {
    assertPrivateKey(configured, field);
    referencedPaths.add(resolve(configured));
  }
}
const keyPaths = {};
const missing = managedKeys.filter(({ field }) => !Object.hasOwn(fields, field));
for (const { field, name } of missing) {
  if (referencedPaths.has(resolve(secrets, name))) throw new Error(`Choose a separate key path for ${field}. Its default file is configured for another key.`);
}
for (const { field, name, generate } of missing) {
  keyPaths[field] = provision(resolve(secrets, name), generate, field);
}
// This also flushes a previous run's installed keys if that run was interrupted.
const secretDirectory = openSync(secrets, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
try { fsyncSync(secretDirectory); } finally { closeSync(secretDirectory); }
const configuredUrl = URL.parse(fields.KSSO_PUBLIC_ORIGIN ?? fields.KSSO_ISSUER ?? '');
const origin = configuredUrl && ['https:', 'http:'].includes(configuredUrl.protocol) ? configuredUrl.origin : 'http://localhost:5173';
const defaults = {
  NODE_ENV: 'development', HOST: '127.0.0.1', PORT: '3000',
  KSSO_PUBLIC_ORIGIN: origin, KSSO_ISSUER: `${origin}/oidc`,
  KSSO_TRUST_PROXY: 'loopback', KSSO_REGISTRATION_MODE: 'invite_only',
  ...keyPaths,
  KSSO_PORTAL_CLIENT_ID: 'k-sso-portal',
  KSSO_SMTP_HOST: 'smtp.gmail.com', KSSO_SMTP_TLS_MODE: 'starttls_required',
  KSSO_SMTP_USERNAME: '', KSSO_SMTP_PASSWORD: '', KSSO_MAIL_FROM: 'K-SSO <your-gmail@gmail.com>', KSSO_MAIL_WORKER: 'false',
  KSSO_GOOGLE_ENABLED: 'false', KSSO_GOOGLE_CLIENT_ID: '', KSSO_GOOGLE_CLIENT_SECRET: '', KSSO_GOOGLE_ALLOW_SIGNUP: 'true',
  KSSO_WEBAUTHN_ENABLED: 'false', KSSO_STATIC_ROOT: '',
};
const additions = Object.entries(defaults).filter(([key]) => !Object.hasOwn(fields, key)).map(([key, value]) => `${key}=${JSON.stringify(value)}`);
if (additions.length) {
  const suffix = Buffer.from('\n# Local K-SSO configuration\n' + additions.join('\n') + '\n');
  const contents = original ? Buffer.concat([original, suffix]) : suffix;
  publishPrivateFile(envPath, contents, (staging) => {
    const current = readEnvironment();
    if (current?.equals(contents)) return;
    if (original && current?.equals(original)) {
      renameSync(staging, envPath);
      return;
    }
    if (!original && !current) {
      try { linkSync(staging, envPath); return; }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      if (readEnvironment()?.equals(contents)) return;
    }
    throw new Error('The environment file changed during provisioning. Review its current contents before retrying.');
  });
} else {
  // A retry after a directory sync failure still has to confirm the installed entries.
  const parent = openSync(root, constants.O_RDONLY | constants.O_DIRECTORY);
  try { fsyncSync(parent); } finally { closeSync(parent); }
}
console.info(`Provisioned local configuration (${additions.length} missing fields added). Existing values and keys preserved. No external services contacted.`);
