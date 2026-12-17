import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigService } from '@nestjs/config';
import { parseEnvironment, type Environment } from '../../src/config/environment.js';
import { Settings } from '../../src/config/settings.js';
import { KeyringService } from '../../src/security/keyring.service.js';

export interface KeyFixtureOptions {
  trustProxy?: 'false' | 'loopback';
  webauthn?: boolean;
  google?: boolean;
  googleSignup?: boolean;
  mailWorker?: boolean;
  mailQueueMax?: number;
  passwordLengths?: { min: number; max: number };
  browserSite?: { origin: string; staticRoot: string };
}

/** Generate disposable keys only when a test explicitly creates the fixture. */
export function createKeyFixture(options: KeyFixtureOptions = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ksso-test-keys-'));
  chmodSync(directory, 0o700);
  const close = () => rmSync(directory, { recursive: true, force: true });
  const write = (name: string, value: unknown) => {
    const path = join(directory, name);
    writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    return path;
  };
  try {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const ring = () => ({ active: 'test-key', keys: { 'test-key': randomBytes(32).toString('base64url') } });
    const origin = options.browserSite?.origin ?? 'https://sso.example.test';
    const environment = parseEnvironment({
      NODE_ENV: 'test', MONGODB_URI: 'mongodb://127.0.0.1/ksso_test_unused', MONGODB_NAME: 'ksso_test_unused',
      KSSO_PUBLIC_ORIGIN: origin, KSSO_ISSUER: `${origin}/oidc`, KSSO_STATIC_ROOT: options.browserSite?.staticRoot ?? '',
      KSSO_TRUST_PROXY: options.trustProxy ?? 'false',
      KSSO_PASSWORD_MIN_LENGTH: options.passwordLengths?.min,
      KSSO_PASSWORD_MAX_LENGTH: options.passwordLengths?.max,
      KSSO_ENCRYPTION_KEYS_FILE: write('encryption.json', ring()),
      KSSO_LOOKUP_KEYS_FILE: write('lookup.json', ring()),
      KSSO_COOKIE_KEYS_FILE: write('cookies.json', [randomBytes(32).toString('base64url')]),
      KSSO_SIGNING_JWKS_FILE: write('signing.json', { active: 'test-signing', keys: [{ ...privateKey.export({ format: 'jwk' }), kid: 'test-signing', alg: 'RS256', use: 'sig' }] }),
      KSSO_PORTAL_CLIENT_SECRET_FILE: write('portal.txt', randomBytes(32).toString('base64url')),
      KSSO_SMTP_HOST: '127.0.0.1', KSSO_SMTP_TLS_MODE: 'none', KSSO_MAIL_FROM: 'test@example.test',
      KSSO_MAIL_WORKER: options.mailWorker ? 'true' : 'false', KSSO_MAIL_QUEUE_MAX: String(options.mailQueueMax ?? 10000),
      KSSO_GOOGLE_ENABLED: options.google ? 'true' : 'false',
      KSSO_GOOGLE_CLIENT_ID: options.google ? 'isolated-fixture.apps.googleusercontent.com' : '',
      KSSO_GOOGLE_CLIENT_SECRET: options.google ? randomBytes(32).toString('base64url') : '',
      KSSO_GOOGLE_ALLOW_SIGNUP: options.google && options.googleSignup ? 'true' : 'false',
      KSSO_WEBAUTHN_ENABLED: options.webauthn ? 'true' : 'false',
    });
    // Every Settings key has an explicit parsed value; ConfigModule.forRoot is
    // never imported and neither api/.env nor existing protected files are read.
    const settings = new Settings(new ConfigService<Environment, true>(environment));
    return { settings, keys: new KeyringService(settings), environment, close };
  } catch (error) { close(); throw error; }
}

export type KeyFixture = ReturnType<typeof createKeyFixture>;
