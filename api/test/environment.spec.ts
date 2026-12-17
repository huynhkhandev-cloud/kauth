import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoClient } from 'mongodb';
import { describe, expect, it } from 'vitest';
import { StartupError, startupDiagnostic } from '../src/common/startup-error.js';
import { API_ROOT, ENV_FILE, mongoConnectionSource, parseDatabaseEnvironment, parseEnvironment, validateClientEnvironment } from '../src/config/environment.js';

// Only the supplied values are parsed. This suite never loads dotenv or connects a driver.
const local = {
  MONGODB_URI: 'mongodb://127.0.0.1:27017/uri_database?replicaSet=rs0&authSource=admin',
  MONGODB_NAME: 'configured_database',
  KSSO_PUBLIC_ORIGIN: 'http://localhost:5173',
  KSSO_ISSUER: 'http://localhost:5173/oidc',
  KSSO_SIGNING_JWKS_FILE: '/fixture/signing',
  KSSO_COOKIE_KEYS_FILE: '/fixture/cookies',
  KSSO_ENCRYPTION_KEYS_FILE: '/fixture/encryption',
  KSSO_LOOKUP_KEYS_FILE: '/fixture/lookup',
  KSSO_PORTAL_CLIENT_SECRET_FILE: '/fixture/portal',
  KSSO_SMTP_HOST: 'smtp.example.test',
  KSSO_SMTP_TLS_MODE: 'starttls_required',
  KSSO_MAIL_FROM: 'mail@example.test',
};
const production = {
  ...local, NODE_ENV: 'production', KSSO_PUBLIC_ORIGIN: 'https://sso.example.test', KSSO_ISSUER: 'https://sso.example.test/oidc',
};

function diagnostic(changes: Record<string, unknown>): string {
  try { parseEnvironment({ ...local, ...changes }); }
  catch (error) {
    expect(error).toBeInstanceOf(StartupError);
    return startupDiagnostic(error, 'configuration');
  }
  throw new Error('Expected configuration validation to reject the input.');
}

describe('startup configuration', () => {
  it('validates proxy prefixes before Express initializes', () => {
    for (const value of ['false', 'loopback', '::1', '127.0.0.1', '10.0.0.0/8, 2001:db8::1/128', '192.0.2.1/32']) {
      expect(parseEnvironment({ ...local, KSSO_TRUST_PROXY: value }).KSSO_TRUST_PROXY).toBe(value);
    }
    for (const value of ['0.0.0.0/0', '::/0', 'loopback,192.0.2.1/00', '192.0.2.1/33', '2001:db8::1/129']) {
      const message = diagnostic({ KSSO_TRUST_PROXY: value });
      expect(message).toContain('[invalid_configuration]');
      expect(message).toContain('KSSO_TRUST_PROXY');
      expect(message).not.toContain(value);
    }
  });

  it('identifies the invalid Google setting without disclosing credentials', () => {
    const clientId = 'fixture-client.apps.googleusercontent.com';
    const secret = 'synthetic-test-only-secret';
    const google = { KSSO_GOOGLE_ENABLED: 'true', KSSO_GOOGLE_CLIENT_ID: clientId, KSSO_GOOGLE_CLIENT_SECRET: secret };
    expect(parseEnvironment({ ...local, ...google })).toMatchObject({ KSSO_GOOGLE_CLIENT_ID: clientId, KSSO_GOOGLE_CLIENT_SECRET: secret });
    for (const id of ['.apps.googleusercontent.com', 'fixture client.apps.googleusercontent.com', 'fixture-client.example.test']) {
      const message = diagnostic({ ...google, KSSO_GOOGLE_CLIENT_ID: id });
      expect(message).toContain('KSSO_GOOGLE_CLIENT_ID');
      expect(message).not.toContain(id);
      expect(message).not.toContain(secret);
    }
    for (const value of [' '.repeat(16), 'short', secret + ' ', '\n' + secret, secret + '\x00suffix']) {
      const message = diagnostic({ ...google, KSSO_GOOGLE_CLIENT_SECRET: value });
      expect(message).toContain('KSSO_GOOGLE_CLIENT_SECRET');
      expect(message).not.toContain(secret);
      expect(message).not.toContain(clientId);
    }
    expect(parseEnvironment(local).KSSO_GOOGLE_ENABLED).toBe(false);
  });

  it('preserves registerable portal client IDs and names the setting for invalid ones', () => {
    expect(parseEnvironment(local).KSSO_PORTAL_CLIENT_ID).toBe('k-sso-portal');
    for (const id of ['Portal_A.v1:local-2', 'a'.repeat(128)]) {
      expect(parseEnvironment({ ...local, KSSO_PORTAL_CLIENT_ID: id }).KSSO_PORTAL_CLIENT_ID).toBe(id);
    }
    for (const id of ['', ' portal', 'portal/local', 'a'.repeat(129)]) {
      expect(diagnostic({ KSSO_PORTAL_CLIENT_ID: id })).toBe('[invalid_configuration] Invalid configuration fields: KSSO_PORTAL_CLIENT_ID.');
    }
  });

  it('defaults the API listener to loopback and requires an explicit bind address when HOST is set', () => {
    expect(parseEnvironment(local).HOST).toBe('127.0.0.1');
    for (const host of ['localhost', '127.0.0.1', '0.0.0.0', '::', '::1']) {
      expect(parseEnvironment({ ...local, HOST: host }).HOST).toBe(host);
    }
    expect(parseEnvironment({ ...local, HOST: '[::1]' }).HOST).toBe('::1');
    for (const host of ['', ' ', 'http://localhost', 'localhost:3000', '[::1]:3000']) {
      expect(diagnostic({ HOST: host })).toBe('[invalid_configuration] Invalid configuration fields: HOST.');
    }
  });

  it('defaults and validates the character range for new passwords', () => {
    expect(parseEnvironment(local)).toMatchObject({ KSSO_PASSWORD_MIN_LENGTH: 15, KSSO_PASSWORD_MAX_LENGTH: 128 });
    expect(parseEnvironment({ ...local, KSSO_PASSWORD_MIN_LENGTH: '24', KSSO_PASSWORD_MAX_LENGTH: '64' }))
      .toMatchObject({ KSSO_PASSWORD_MIN_LENGTH: 24, KSSO_PASSWORD_MAX_LENGTH: 64 });
    expect(diagnostic({ KSSO_PASSWORD_MIN_LENGTH: '14' })).toContain('KSSO_PASSWORD_MIN_LENGTH');
    expect(diagnostic({ KSSO_PASSWORD_MAX_LENGTH: '63' })).toContain('KSSO_PASSWORD_MAX_LENGTH');
    expect(diagnostic({ KSSO_PASSWORD_MAX_LENGTH: '129' })).toContain('KSSO_PASSWORD_MAX_LENGTH');
    expect(diagnostic({ KSSO_PASSWORD_MIN_LENGTH: '65', KSSO_PASSWORD_MAX_LENGTH: '64' }))
      .toContain('KSSO_PASSWORD_MIN_LENGTH cannot exceed KSSO_PASSWORD_MAX_LENGTH');
  });

  it.each(['smtp.gmail.com', 'SMTP.GMAIL.COM.'])('checks Gmail delivery settings before claiming mail for %s', (host) => {
    const worker = { KSSO_MAIL_WORKER: 'true', KSSO_SMTP_HOST: host, KSSO_SMTP_USERNAME: 'sender@example.test', KSSO_SMTP_PASSWORD: 'fixture-only' };
    expect(diagnostic({ ...worker, KSSO_SMTP_TLS_MODE: 'none' })).toContain('Gmail SMTP requires');
    expect(diagnostic({ ...worker, KSSO_SMTP_USERNAME: '', KSSO_SMTP_PASSWORD: '' })).toContain('Configure the Gmail address');
    for (const username of ['YOUR-GMAIL@gmail.com', ' sender@example.test', 'sender@example.test ', '   ']) {
      const message = diagnostic({ ...worker, KSSO_SMTP_USERNAME: username });
      expect(message).toContain('KSSO_SMTP_USERNAME');
      expect(message).not.toContain(username);
      expect(message).not.toContain(worker.KSSO_SMTP_PASSWORD);
    }
    expect(diagnostic({ ...worker, KSSO_SMTP_PASSWORD: '   ' })).toContain('KSSO_SMTP_PASSWORD');
    for (const sender of ['YOUR-GMAIL@gmail.com', 'K-SSO < your-gmail@gmail.com >']) {
      expect(diagnostic({ ...worker, KSSO_MAIL_FROM: sender })).toContain('Configure the Gmail address');
    }
    for (const sender of ['team-your-gmail@gmail.com', '"your-gmail@gmail.com" <sender@example.test>']) {
      expect(parseEnvironment({ ...local, ...worker, KSSO_MAIL_FROM: sender }).KSSO_MAIL_FROM).toBe(sender);
    }
    const configured = { ...local, ...worker, KSSO_SMTP_USERNAME: 'Sender@example.test', KSSO_SMTP_PASSWORD: 'fixture secret' };
    expect(parseEnvironment(configured)).toMatchObject({ KSSO_SMTP_USERNAME: 'Sender@example.test', KSSO_SMTP_PASSWORD: 'fixture secret' });
    for (const [mode, port] of [['starttls_required', 587], ['implicit_tls', 465]] as const) {
      const fields = { ...local, ...worker, KSSO_SMTP_TLS_MODE: mode };
      expect(parseEnvironment(fields)).toMatchObject({ KSSO_SMTP_TLS_MODE: mode, KSSO_SMTP_PORT: port });
      expect(parseEnvironment({ ...fields, KSSO_SMTP_PORT: '2525' }).KSSO_SMTP_PORT).toBe(2525);
    }
  });

  it('identifies a control character in an SMTP login before initializing the transport', () => {
    const credentials = { KSSO_SMTP_USERNAME: 'fixture\nlogin', KSSO_SMTP_PASSWORD: 'fixture-password' };
    const message = diagnostic({ ...credentials, KSSO_MAIL_WORKER: 'true' });
    expect(message).toContain('KSSO_SMTP_USERNAME');
    expect(message).not.toContain(credentials.KSSO_SMTP_USERNAME);
    expect(message).not.toContain(credentials.KSSO_SMTP_PASSWORD);
    expect(parseEnvironment({ ...local, ...credentials, KSSO_MAIL_WORKER: 'false' }).KSSO_MAIL_WORKER).toBe(false);
  });

  it('validates remote plaintext authentication before the mail worker starts', () => {
    const worker = { ...local, KSSO_MAIL_WORKER: 'true', KSSO_SMTP_TLS_MODE: 'none' };
    const authenticated = { ...worker, KSSO_SMTP_USERNAME: 'private-user', KSSO_SMTP_PASSWORD: 'private-password' };
    const message = diagnostic(authenticated);
    expect(message).toContain('Remote SMTP authentication requires KSSO_SMTP_TLS_MODE');
    expect(message).not.toMatch(/smtp\.example\.test|private-user|private-password/);
    expect(parseEnvironment(worker).KSSO_MAIL_WORKER).toBe(true);
    expect(parseEnvironment({ ...authenticated, KSSO_MAIL_WORKER: 'false' }).KSSO_MAIL_WORKER).toBe(false);
    for (const host of ['LOCALHOST', 'sink.localhost', '127.0.0.2', '::1', '[::1]']) {
      expect(parseEnvironment({ ...authenticated, KSSO_SMTP_HOST: host }).KSSO_SMTP_TLS_MODE).toBe('none');
    }
    for (const host of ['localhost.example.test', '127.0.0.1.example.test']) {
      expect(diagnostic({ ...authenticated, KSSO_SMTP_HOST: host })).toContain('Remote SMTP authentication');
    }
    for (const mode of ['starttls_required', 'implicit_tls']) {
      expect(parseEnvironment({ ...authenticated, KSSO_SMTP_TLS_MODE: mode }).KSSO_SMTP_TLS_MODE).toBe(mode);
    }
  });

  it('passes bare IPv6 addresses to the SMTP socket and applies TLS policy to the normalized host', () => {
    for (const address of ['::1', '2001:db8::25']) {
      for (const host of [address, `[${address}]`]) {
        expect(parseEnvironment({ ...local, KSSO_SMTP_HOST: host }).KSSO_SMTP_HOST).toBe(address);
      }
    }
    expect(diagnostic({
      KSSO_MAIL_WORKER: 'true', KSSO_SMTP_HOST: '[2001:db8::25]', KSSO_SMTP_TLS_MODE: 'none',
      KSSO_SMTP_USERNAME: 'fixture-user', KSSO_SMTP_PASSWORD: 'fixture-password',
    })).toContain('Remote SMTP authentication requires');
  });

  it.each([
    ' smtp.gmail.com', 'smtp.gmail.com ', 'smtp.gmail.com:587', 'smtp://fixture-user:fixture-password@smtp.gmail.com',
    'smtp.gmail.com/path', 'smtp.gmail.com?port=587', 'fixture-user@smtp.gmail.com', 'mail\r\nrelay',
    '[::1]:587', '[::1', '[smtp.gmail.com]', '[127.0.0.1]',
  ])('identifies a malformed SMTP host without echoing its value', (host) => {
    const message = diagnostic({ KSSO_SMTP_HOST: host });
    expect(message).toContain('KSSO_SMTP_HOST');
    expect(message).not.toContain(host);
    expect(message).not.toContain('fixture-password');
  });

  it('accepts a migration identity with only database settings', () => {
    const fields = { MONGODB_URI: local.MONGODB_URI, MONGODB_NAME: local.MONGODB_NAME };
    expect(parseDatabaseEnvironment(fields)).toEqual({
      ...fields, NODE_ENV: 'development', MONGODB_MAX_POOL_SIZE: 20, MONGODB_USERNAME: '', MONGODB_PASSWORD: '',
    });
    expect(() => parseEnvironment(fields)).toThrow('KSSO_SIGNING_JWKS_FILE');
  });

  it('applies the same MongoDB policy to the catalog commands and the application', () => {
    for (const parse of [parseDatabaseEnvironment, parseEnvironment]) {
      expect(() => parse({ ...production, MONGODB_URI: 'mongodb://db.example.test/sso' })).toThrow('Production MongoDB requires TLS');
      expect(() => parse({ ...local, MONGODB_URI: local.MONGODB_URI + '&readPreference=secondary' })).toThrow('readPreference must be primary');
      expect(() => parse({ ...local, MONGODB_URI: 'mongodb://user:password@db.example.test', MONGODB_USERNAME: 'user', MONGODB_PASSWORD: 'password' })).toThrow('Use URI credentials or separate MongoDB authentication fields');
    }
  });

  it('anchors the dotenv and relative blocklist paths to the API root', () => {
    expect(ENV_FILE).toBe(fileURLToPath(new URL('../.env', import.meta.url)));
    const env = parseEnvironment({ ...local, KSSO_PASSWORD_BLOCKLIST_FILE: 'lists/passwords.txt' });
    expect(env.KSSO_PASSWORD_BLOCKLIST_FILE).toBe(join(API_ROOT, 'lists/passwords.txt'));
    expect(parseEnvironment(local).KSSO_PASSWORD_BLOCKLIST_FILE).toBe('');
  });

  it('checks the URI pool minimum against the configured application limit', () => {
    // Mongoose receives maxPoolSize as a separate option, ahead of the URI maximum.
    const uri = 'mongodb://fixture:user-secret@db.example.test/data?maxPoolSize=100&MinPoolSize=';
    const env = { ...local, MONGODB_MAX_POOL_SIZE: '2' };
    for (const parse of [parseDatabaseEnvironment, parseEnvironment]) {
      for (const minimum of ['0', '1', '2']) {
        expect(parse({ ...env, MONGODB_URI: uri + minimum }).MONGODB_URI).toBe(uri + minimum);
      }
      for (const minimum of ['3', '-1', '1.5', '1extra', '']) {
        expect(() => parse({ ...env, MONGODB_URI: uri + minimum })).toThrow(
          new StartupError('invalid_configuration', 'Invalid configuration: MONGODB_URI minPoolSize must be a nonnegative integer no greater than MONGODB_MAX_POOL_SIZE.'),
        );
      }
    }
  });

  it.each([
    [local.MONGODB_URI, 'login', ' a@:/b '],
    ['mongodb://one:27017,two:27017/uri_database?replicaSet=rs0', '', ''],
    ['mongodb+srv://login:a%40b@cluster.example.test/uri_database?authSource=admin', '', ''],
  ])('preserves the URI, explicit database and credential bytes (case %#)', (uri, username, password) => {
    const env = parseEnvironment({ ...local, MONGODB_URI: uri, MONGODB_USERNAME: username, MONGODB_PASSWORD: password });
    expect(env).toMatchObject({ MONGODB_URI: uri, MONGODB_NAME: 'configured_database', MONGODB_USERNAME: username, MONGODB_PASSWORD: password });
  });

  it('rejects mixed or incomplete credential sources with a bounded diagnostic', () => {
    const mixed = diagnostic({ MONGODB_URI: 'mongodb://sensitive-name:synthetic-secret@private.example.test/data', MONGODB_USERNAME: 'other-name', MONGODB_PASSWORD: 'second-secret' });
    expect(mixed).toContain('Use URI credentials or separate MongoDB authentication fields');
    expect(mixed).not.toMatch(/sensitive-name|synthetic-secret|private\.example|other-name|second-secret/);
    expect(diagnostic({ MONGODB_PASSWORD: 'second-secret' })).toContain('Supply both MongoDB authentication fields');
    expect(diagnostic({ MONGODB_USERNAME: 'other-name' })).toContain('Supply both MongoDB authentication fields');
  });

  it('redacts credentials and hosts when the SRV URI is malformed', () => {
    const result = diagnostic({ MONGODB_URI: 'mongodb+srv://synthetic:private@one.example.test,two.example.test/' });
    expect(result).toContain('MONGODB_URI');
    expect(result).not.toMatch(/synthetic|private|example\.test/);
  });

  it('requires replica-set primary reads for application and operator state', () => {
    const uri = 'mongodb://one.example.test/data?replicaSet=rs0&tls=true';
    for (const env of [local, production]) {
      expect(diagnostic({ ...env, MONGODB_URI: uri + '&ReadPreference=secondaryPreferred' })).toContain('readPreference must be primary');
      expect(diagnostic({ ...env, MONGODB_URI: uri + '&directConnection=true' })).toContain('directConnection must be false');
      const reviewed = uri + '&ReadPreference=primary&directConnection=false';
      expect(parseEnvironment({ ...env, MONGODB_URI: reviewed }).MONGODB_URI).toBe(reviewed);
    }
  });

  it.each([
    'mongodb+srv://cluster.example.test/db',
    'mongodb://one:27017,two:27017/db?TLS=true&replicaSet=rs0',
    'mongodb://one.example.test/db?ssl=true&tlsCAFile=%2Ffixture%2Fca.pem',
  ])('accepts verified production TLS (case %#)', (uri) => {
    expect(parseEnvironment({ ...production, MONGODB_URI: uri }).MONGODB_URI).toBe(uri);
  });

  it('anchors relative MongoDB TLS files while preserving the driver URI and other options', () => {
    const input = 'mongodb://reader:p%40ss@one.example.test/db?tls=true&authSource=admin&replicaSet=rs0'
      + '&TLSCAFile=trust%2Froot%20ca.pem&tlsCertificateKeyFile=keys%2Fclient%23a.pem&tlsCRLFile=trust%2Frevoked.pem';
    const { uri, ...overrides } = mongoConnectionSource(input);
    expect(uri).toBe(input);
    // Constructing the client parses the same option precedence used by Mongoose.
    const { options } = new MongoClient(uri, overrides);
    expect(options).toMatchObject({
      tls: true, replicaSet: 'rs0', credentials: { username: 'reader', password: 'p@ss', source: 'admin' },
      tlsCAFile: join(API_ROOT, 'trust', 'root ca.pem'),
      tlsCertificateKeyFile: join(API_ROOT, 'keys', 'client#a.pem'), tlsCRLFile: join(API_ROOT, 'trust', 'revoked.pem'),
    });
  });

  it('keeps absolute MongoDB TLS paths and URIs without TLS files intact', () => {
    for (const uri of [local.MONGODB_URI, 'mongodb+srv://one.example.test/db?tlsCAFile=%2Ffixture%2Fca.pem']) {
      expect(mongoConnectionSource(uri)).toEqual({ uri });
    }
  });

  it.each([
    'mongodb://one.example.test/db',
    'mongodb+srv://cluster.example.test/db?ssl=false',
    'mongodb+srv://cluster.example.test/db?tls=false',
    'mongodb://one.example.test/db?TLS=true&ssl=false',
    'mongodb://one.example.test/db?tls=true&tlsAllowInvalidCertificates=true',
    'mongodb+srv://cluster.example.test/db?tlsAllowInvalidHostnames=true',
  ])('requires TLS and certificate verification for each production URI (case %#)', (uri) => {
    expect(diagnostic({ ...production, MONGODB_URI: uri })).toContain('TLS');
  });

  it.each(['/oidc?', '/oidc#', '/other/../oidc', '/oidc/', '/oidc\n'])('requires the literal issuer path (case %#)', (path) => {
    expect(diagnostic({ KSSO_ISSUER: local.KSSO_PUBLIC_ORIGIN + path })).toContain('KSSO_ISSUER');
  });

  it('requires HTTPS in production and enforces configured deadlines', () => {
    expect(diagnostic({ NODE_ENV: 'production' })).toContain('HTTPS');
    expect(diagnostic({ KSSO_CODE_TTL_SECONDS: 'not-numeric' })).toContain('KSSO_CODE_TTL_SECONDS');
    expect(diagnostic({ KSSO_SESSION_ABSOLUTE_SECONDS: '300', KSSO_SESSION_IDLE_SECONDS: '301' })).toContain('KSSO_SESSION_IDLE_SECONDS');
    expect(diagnostic({ KSSO_SIGNING_JWKS_FILE: 'relative.json' })).toContain('KSSO_SIGNING_JWKS_FILE');
  });

  it('allows shorter step-up windows and caps them at five minutes', () => {
    expect(parseEnvironment(local).KSSO_STEP_UP_MAX_AGE_SECONDS).toBe(300);
    for (const seconds of [30, 120, 300]) {
      expect(parseEnvironment({ ...local, KSSO_STEP_UP_MAX_AGE_SECONDS: String(seconds) }).KSSO_STEP_UP_MAX_AGE_SECONDS).toBe(seconds);
    }
    for (const seconds of [29, 301, 600]) {
      expect(diagnostic({ KSSO_STEP_UP_MAX_AGE_SECONDS: String(seconds) })).toContain('KSSO_STEP_UP_MAX_AGE_SECONDS');
    }
  });

  it('prints a fixed diagnostic for a dependency error resembling an application validation error', () => {
    const result = startupDiagnostic(new Error('Invalid configuration: confidential value.'), 'dependency_initialization');
    expect(result).toContain('[dependency_initialization]');
    expect(result).not.toContain('confidential value');
  });

  it.each([
    ['EADDRINUSE', 'port_in_use'], ['ENOTFOUND', 'listen_host_unknown'],
    ['EADDRNOTAVAIL', 'listen_address_unavailable'], ['EACCES', 'listen_permission_denied'],
  ])('reports %s as a listener failure only while binding the API socket', (code, expected) => {
    const error = Object.assign(new Error('private socket detail'), { code });
    const listener = startupDiagnostic(error, 'http_listen');
    expect(listener).toContain(`[${expected}]`);
    expect(listener).not.toContain(error.message);
    for (const stage of ['dependency_initialization', 'operator_database_initialization', 'mail_worker_initialization']) {
      const message = startupDiagnostic(error, stage);
      expect(message).toContain(`[${stage}]`);
      expect(message).not.toContain(error.message);
    }
  });

  it.each([false, true])('validates every relying-party credential combination (required=%s)', (required) => {
    const complete = { OIDC_ISSUER: 'https://sso.example.test/oidc', OIDC_CLIENT_ID: 'client', OIDC_CLIENT_SECRET: 'synthetic' };
    expect(validateClientEnvironment(complete, required)).toBe(true);
    for (const [key, value] of Object.entries(complete)) {
      expect(() => validateClientEnvironment({ [key]: value }, required)).toThrow();
      expect(() => validateClientEnvironment({ ...complete, [key]: '  ' }, required)).toThrow();
    }
    for (const empty of [{}, { OIDC_ISSUER: '', OIDC_CLIENT_ID: '  ', OIDC_CLIENT_SECRET: '\t' }]) {
      if (required) expect(() => validateClientEnvironment(empty, required)).toThrow();
      else expect(validateClientEnvironment(empty, required)).toBe(false);
    }
  });
});
