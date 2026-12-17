import { isAbsolute, resolve } from 'node:path';
import { isIP } from 'node:net';
import { ConnectionString } from 'mongodb-connection-string-url';
import type { MongoClientOptions } from 'mongodb';
import { z } from 'zod';
import { StartupError } from '../common/startup-error.js';
import { idSchema } from '../common/validation.js';

// Both src/config and dist/config are two directories below the API root.
export const API_ROOT = resolve(import.meta.dirname, '../..');
export const ENV_FILE = resolve(API_ROOT, '.env');

export function mongoConnectionSource(uri: string) {
  const query = new ConnectionString(uri).searchParams;
  const files: Pick<MongoClientOptions, 'tlsCAFile' | 'tlsCertificateKeyFile' | 'tlsCRLFile'> = {};
  for (const name of ['tlsCAFile', 'tlsCertificateKeyFile', 'tlsCRLFile'] as const) {
    const path = query.get(name);
    if (path && !isAbsolute(path)) files[name] = resolve(API_ROOT, path);
  }
  // The driver gives explicit options precedence and still validates the original URI.
  return { uri, ...files };
}

const integer = (fallback: number, min = 1, max = 31_536_000) => z.coerce.number().int().min(min).max(max).default(fallback);
const file = z.string().min(1).refine(isAbsolute, 'An absolute protected file path is required.');
const publicUrl = z.string().regex(/^[^\s\u0000-\u001f\u007f]+$/).pipe(z.url());
// Both sockets take their port separately and expect IPv6 addresses without URL brackets.
const socketHost = z.string().min(1).regex(/^[^\s\u0000-\u001f\u007f/@?#\\]+$/u)
  .transform((host) => {
    const address = host.slice(1, -1);
    return host.startsWith('[') && host.endsWith(']') && isIP(address) === 6 ? address : host;
  })
  .refine((host) => isIP(host) === 6 || !/[:\[\]]/u.test(host));
const databaseSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\//),
  MONGODB_NAME: z.string().min(1).max(63).regex(/^[a-zA-Z0-9_-]+$/),
  MONGODB_MAX_POOL_SIZE: integer(20, 1, 200),
  MONGODB_USERNAME: z.string().default(''),
  MONGODB_PASSWORD: z.string().default(''),
});
const schema = databaseSchema.extend({
  PORT: integer(3000, 1, 65535),
  HOST: socketHost.default('127.0.0.1'),
  KSSO_PUBLIC_ORIGIN: publicUrl,
  KSSO_ISSUER: publicUrl,
  KSSO_TRUST_PROXY: z.string().default('false'),
  KSSO_REGISTRATION_MODE: z.literal('invite_only').default('invite_only'),
  KSSO_SIGNING_JWKS_FILE: file,
  KSSO_COOKIE_KEYS_FILE: file,
  KSSO_ENCRYPTION_KEYS_FILE: file,
  KSSO_LOOKUP_KEYS_FILE: file,
  KSSO_PORTAL_CLIENT_ID: idSchema.default('k-sso-portal'),
  KSSO_PORTAL_CLIENT_SECRET_FILE: file,
  KSSO_SMTP_HOST: socketHost,
  KSSO_SMTP_PORT: z.coerce.number().int().min(1).max(65535).optional(),
  KSSO_SMTP_TLS_MODE: z.enum(['none', 'starttls_required', 'implicit_tls']),
  KSSO_SMTP_USERNAME: z.string().default(''),
  KSSO_SMTP_PASSWORD: z.string().default(''),
  KSSO_MAIL_FROM: z.string().min(3).max(320).refine((value) => !/[\r\n]/.test(value)),
  KSSO_CODE_TTL_SECONDS: integer(60, 15, 300),
  KSSO_ACCESS_TOKEN_TTL_SECONDS: integer(300, 30, 900),
  KSSO_ID_TOKEN_TTL_SECONDS: integer(300, 30, 900),
  KSSO_INTERACTION_TTL_SECONDS: integer(600, 60, 900),
  KSSO_SESSION_IDLE_SECONDS: integer(1800, 60, 86400),
  KSSO_SESSION_ABSOLUTE_SECONDS: integer(28800, 300, 604800),
  KSSO_ADMIN_IDLE_SECONDS: integer(900, 60, 3600),
  KSSO_ADMIN_ABSOLUTE_SECONDS: integer(14400, 300, 86400),
  KSSO_REFRESH_IDLE_SECONDS: integer(604800, 300, 2592000),
  KSSO_REFRESH_ABSOLUTE_SECONDS: integer(2592000, 600, 7776000),
  KSSO_STEP_UP_MAX_AGE_SECONDS: integer(300, 30, 300),
  KSSO_HASH_CONCURRENCY: integer(2, 1, 16),
  KSSO_HASH_QUEUE_LIMIT: integer(16, 1, 256),
  KSSO_HASH_QUEUE_TIMEOUT_SECONDS: integer(5, 1, 30),
  KSSO_PASSWORD_MIN_LENGTH: integer(15, 15, 128),
  KSSO_PASSWORD_MAX_LENGTH: integer(128, 64, 128),
  KSSO_AUDIT_RETENTION_DAYS: integer(90, 30, 3650),
  KSSO_MAIL_RETENTION_DAYS: integer(7, 1, 30),
  KSSO_MAIL_QUEUE_MAX: integer(10000, 1, 1000000),
  KSSO_WEBAUTHN_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_PASSWORD_BLOCKLIST_FILE: z.string().default('').transform((path) => path ? resolve(API_ROOT, path) : ''),
  KSSO_STATIC_ROOT: z.union([z.literal(''), file]).default(''),
  KSSO_MAIL_WORKER: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_GOOGLE_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_GOOGLE_CLIENT_ID: z.string().default(''),
  KSSO_GOOGLE_CLIENT_SECRET: z.string().default(''),
  KSSO_GOOGLE_ALLOW_SIGNUP: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_GOOGLE_REQUIRE_AUTH_TIME: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_TELEGRAM_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_TELEGRAM_MODE: z.enum(['polling', 'webhook']).default('polling'),
  KSSO_TELEGRAM_BOT_TOKEN: z.string().default(''),
  KSSO_TELEGRAM_ALLOWED_CHAT_IDS: z.string().default(''),
  KSSO_TELEGRAM_SUPER_ADMIN_EMAIL: z.string().default(''),
  KSSO_TELEGRAM_WEBHOOK_SECRET: z.string().default(''),
  KSSO_TELEGRAM_ALERTS_ENABLED: z.enum(['true', 'false']).default('true').transform((value) => value === 'true'),
  KSSO_AI_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_AI_BASE_URL: z.string().default(''),
  KSSO_AI_API_KEY: z.string().default(''),
  KSSO_AI_MODEL: z.string().default('gpt-4o-mini'),
  KSSO_AI_TEMPERATURE: z.coerce.number().min(0).max(2).default(0.3),
  KSSO_AI_MAX_TOKENS: integer(1200, 128, 8192),
  KSSO_AI_TIMEOUT_MS: integer(45000, 5000, 120000),
  KSSO_AI_ANON_DAILY_TOKENS: integer(0, 0, 100_000_000),
  KSSO_AI_ANON_DAILY_REQUESTS: integer(0, 0, 100_000),
  KSSO_AI_USER_DAILY_TOKENS: integer(0, 0, 100_000_000),
  KSSO_AI_USER_DAILY_REQUESTS: integer(0, 0, 100_000),
  KSSO_AI_GLOBAL_DAILY_TOKENS: integer(0, 0, 1_000_000_000),
  KSSO_BILLING_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_BILLING_ENFORCEMENT_MODE: z.enum(['observe', 'enforce']).default('observe'),
  KSSO_WITHDRAWALS_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_SEPAY_ENABLED: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  KSSO_SEPAY_ENV: z.enum(['sandbox', 'pilot', 'production']).default('sandbox'),
  KSSO_SEPAY_MERCHANT_ID: z.string().default(''),
  KSSO_SEPAY_WEBHOOK_SECRET: z.string().default(''),
  KSSO_SEPAY_WEBHOOK_PREVIOUS_SECRET: z.string().default(''),
  KSSO_SEPAY_API_TOKEN: z.string().default(''),
  KSSO_SEPAY_API_BASE_URL: z.string().default('https://userapi.sepay.vn/v2'),
  KSSO_SEPAY_BANK_CODE: z.string().default(''),
  KSSO_SEPAY_BANK_ACCOUNT_ID: z.string().default(''),
  KSSO_SEPAY_ACCOUNT_NUMBER: z.string().default(''),
  KSSO_SEPAY_ACCOUNT_NAME: z.string().default(''),
  KSSO_SEPAY_PAYMENT_PREFIX: z.string().regex(/^[A-Z0-9]{2,12}$/).default('KSSO'),
}).transform((env) => ({
  ...env, KSSO_SMTP_PORT: env.KSSO_SMTP_PORT ?? (env.KSSO_SMTP_TLS_MODE === 'implicit_tls' ? 465 : 587),
}));

export type Environment = z.infer<typeof schema>;
export type DatabaseEnvironment = z.infer<typeof databaseSchema>;

function reject(message: string): never {
  throw new StartupError('invalid_configuration', `Invalid configuration: ${message}`);
}

function validateMongoConnection(env: DatabaseEnvironment): void {
  let uri: ConnectionString;
  try { uri = new ConnectionString(env.MONGODB_URI); }
  catch { reject('MONGODB_URI must be a valid MongoDB connection URI.'); }
  if (Boolean(env.MONGODB_USERNAME) !== Boolean(env.MONGODB_PASSWORD)) reject('Supply both MongoDB authentication fields or neither.');
  if (uri.username && env.MONGODB_USERNAME) reject('Use URI credentials or separate MongoDB authentication fields, not both.');

  // SRV enables TLS by default. Both URI schemes accept explicit TLS options.
  let tls = uri.isSRV;
  for (const [name, value] of uri.searchParams) {
    const option = name.toLowerCase();
    if (option === 'minpoolsize' && (!/^\d+$/.test(value) || Number(value) > env.MONGODB_MAX_POOL_SIZE)) {
      reject('MONGODB_URI minPoolSize must be a nonnegative integer no greater than MONGODB_MAX_POOL_SIZE.');
    }
    if (option === 'readpreference' && value !== 'primary') reject('MongoDB readPreference must be primary for current account and revocation state.');
    // A direct connection can continue serving reads after the member steps down.
    if (option === 'directconnection' && value !== 'false') reject('MongoDB directConnection must be false to discover the replica-set primary.');
    if (env.NODE_ENV !== 'production') continue;
    switch (option) {
      case 'tls':
      case 'ssl':
        if (value !== 'true') reject('Production MongoDB requires TLS.');
        tls = true;
        break;
      case 'tlsallowinvalidcertificates':
      case 'tlsallowinvalidhostnames':
      case 'tlsinsecure':
        if (value !== 'false') reject('MongoDB TLS verification cannot be disabled.');
        break;
      case 'rejectunauthorized':
        if (value !== 'true') reject('MongoDB TLS verification cannot be disabled.');
        break;
      case 'checkserveridentity':
        reject('Use the default MongoDB TLS hostname verification.');
    }
  }
  if (env.NODE_ENV === 'production' && !tls) reject('Production MongoDB requires TLS.');
}

function validatedFields<T>(parsed: z.ZodSafeParseResult<T>): T {
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map((issue) => issue.path.join('.')))];
    throw new StartupError('invalid_configuration', `Invalid configuration fields: ${names.join(', ')}.`);
  }
  return parsed.data;
}

export function parseDatabaseEnvironment(input: Record<string, unknown>): DatabaseEnvironment {
  const env = validatedFields(databaseSchema.safeParse(input));
  validateMongoConnection(env);
  return env;
}

export function parseEnvironment(input: Record<string, unknown>): Environment {
  const env = validatedFields(schema.safeParse(input));
  const origin = new URL(env.KSSO_PUBLIC_ORIGIN);
  if (origin.origin !== env.KSSO_PUBLIC_ORIGIN || origin.username || origin.password) reject('KSSO_PUBLIC_ORIGIN must be an origin without a trailing slash.');
  if (env.KSSO_ISSUER !== `${env.KSSO_PUBLIC_ORIGIN}/oidc`) reject('KSSO_ISSUER must equal the public origin plus /oidc.');
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
  if (origin.protocol !== 'https:' && !(env.NODE_ENV !== 'production' && local && origin.protocol === 'http:')) reject('HTTPS is required except for explicit local development.');
  validateMongoConnection(env);
  if (env.NODE_ENV === 'production' && env.KSSO_SMTP_TLS_MODE === 'none') reject('Production SMTP requires verified TLS.');
  if (env.KSSO_PASSWORD_MIN_LENGTH > env.KSSO_PASSWORD_MAX_LENGTH) reject('KSSO_PASSWORD_MIN_LENGTH cannot exceed KSSO_PASSWORD_MAX_LENGTH.');
  if (Boolean(env.KSSO_SMTP_USERNAME) !== Boolean(env.KSSO_SMTP_PASSWORD)) reject('Supply both SMTP authentication fields (KSSO_SMTP_USERNAME and KSSO_SMTP_PASSWORD) or neither.');
  if (env.KSSO_MAIL_WORKER && /[\u0000-\u001f]/u.test(env.KSSO_SMTP_USERNAME)) {
    reject('KSSO_SMTP_USERNAME contains a control character.');
  }
  if (env.KSSO_MAIL_WORKER && /^smtp\.gmail\.com\.?$/i.test(env.KSSO_SMTP_HOST)) {
    if (env.KSSO_SMTP_TLS_MODE === 'none') reject('Gmail SMTP requires starttls_required or implicit_tls.');
    const username = env.KSSO_SMTP_USERNAME;
    if (!username || /\s/u.test(username) || username.toLowerCase() === 'your-gmail@gmail.com') {
      reject('Configure the Gmail address in KSSO_SMTP_USERNAME before enabling the mail worker.');
    }
    if (!env.KSSO_SMTP_PASSWORD.trim()) reject('Configure the Gmail App Password in KSSO_SMTP_PASSWORD before enabling the mail worker.');
    const sender = env.KSSO_MAIL_FROM.trim().toLowerCase();
    const exampleSender = sender === 'your-gmail@gmail.com' || /<\s*your-gmail@gmail\.com\s*>$/.test(sender);
    if (exampleSender) reject('Configure the Gmail address or sender alias in KSSO_MAIL_FROM before enabling the mail worker.');
  }
  if (env.KSSO_MAIL_WORKER && env.KSSO_SMTP_USERNAME && env.KSSO_SMTP_TLS_MODE === 'none') {
    const host = env.KSSO_SMTP_HOST.toLowerCase();
    const loopback = host === 'localhost' || host.endsWith('.localhost') || host === '::1'
      || (isIP(host) === 4 && host.startsWith('127.'));
    if (!loopback) reject('Remote SMTP authentication requires KSSO_SMTP_TLS_MODE=starttls_required or implicit_tls.');
  }
  if (Boolean(env.KSSO_GOOGLE_CLIENT_ID) !== Boolean(env.KSSO_GOOGLE_CLIENT_SECRET)) reject('Supply both KSSO_GOOGLE_CLIENT_ID and KSSO_GOOGLE_CLIENT_SECRET when configuring Google sign-in.');
  if (env.KSSO_GOOGLE_ENABLED) {
    const clientId = env.KSSO_GOOGLE_CLIENT_ID;
    const suffix = '.apps.googleusercontent.com';
    if (clientId.length <= suffix.length || !clientId.endsWith(suffix) || /[\s\u0000-\u001f\u007f]/u.test(clientId)) {
      reject('KSSO_GOOGLE_CLIENT_ID must contain the client ID from the Google Web application.');
    }
    const secret = env.KSSO_GOOGLE_CLIENT_SECRET;
    if (secret.length < 16 || secret.trim() !== secret || /[\u0000-\u001f\u007f]/u.test(secret)) {
      reject('KSSO_GOOGLE_CLIENT_SECRET must contain the client secret from the Google Web application.');
    }
  }
  const pairs: Array<[keyof Environment, keyof Environment]> = [
    ['KSSO_SESSION_IDLE_SECONDS', 'KSSO_SESSION_ABSOLUTE_SECONDS'],
    ['KSSO_ADMIN_IDLE_SECONDS', 'KSSO_ADMIN_ABSOLUTE_SECONDS'],
    ['KSSO_REFRESH_IDLE_SECONDS', 'KSSO_REFRESH_ABSOLUTE_SECONDS'],
  ];
  for (const [idle, absolute] of pairs) if (Number(env[idle]) > Number(env[absolute])) reject(`${idle} cannot exceed ${absolute}.`);
  parseProxyPolicy(env.KSSO_TRUST_PROXY);
  return env;
}

export function parseProxyPolicy(value: string): false | string[] {
  if (value === 'false') return false;
  const entries = value.split(',').map((item) => item.trim());
  if (!entries.length || entries.some((item) => {
    if (item === 'loopback') return false;
    const [address, prefix, extra] = item.split('/');
    const family = isIP(address);
    if (!family || extra !== undefined) return true;
    if (prefix === undefined) return false;
    const length = Number(prefix);
    return !/^\d+$/.test(prefix) || length < 1 || length > (family === 4 ? 32 : 128);
  })) reject('KSSO_TRUST_PROXY must contain explicit IP addresses, CIDRs, loopback, or false.');
  return entries;
}

export function validateClientEnvironment(input: Record<string, string | undefined>, required = false): boolean {
  const fields = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'];
  const count = fields.filter((key) => Boolean(input[key]?.trim())).length;
  if ((count > 0 && count < 3) || (required && count === 0)) throw new Error('The complete OIDC issuer/client/secret configuration is required.');
  return count === 3;
}
