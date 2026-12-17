import { Injectable } from '@nestjs/common';
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Settings } from '../config/settings.js';
import type { Environment } from '../config/environment.js';
import { StartupError } from '../common/startup-error.js';
import { readProtectedFile } from './protected-file.js';
import { parseSigningDocument, publicSigningKey, type LoadedSigningKey } from './signing-keys.js';
import { cookieKeySchema, parseSymmetricKeys, type SymmetricKeyDocument } from './symmetric-keys.js';
export { readProtectedFile } from './protected-file.js';

type Keyring = { active: string; keys: Record<string, Buffer> };
export type Sealed = { v: 1; kid: string; iv: string; ciphertext: string; tag: string };

function readKeySetting<T>(settings: Settings, field: Extract<keyof Environment, `KSSO_${string}_FILE`>, parse: (contents: string) => T): T {
  try {
    return parse(readProtectedFile(settings.get(field)));
  } catch {
    throw new StartupError('protected_keys_invalid', `Check ${field}. It must point to a readable, owner-only file with valid contents.`);
  }
}

function parseRing(contents: string): Keyring {
  const parsed = parseSymmetricKeys(JSON.parse(contents));
  const keys: Record<string, Buffer> = Object.create(null) as Record<string, Buffer>;
  for (const [kid, value] of Object.entries(parsed.keys)) {
    keys[kid] = Buffer.from(value, 'base64url');
  }
  return { active: parsed.active, keys };
}

@Injectable()
export class KeyringService {
  private readonly encryption: Keyring;
  private readonly lookup: Keyring;
  readonly cookieKeys: string[];
  readonly signingJwks: { keys: Array<Record<string, unknown>> };
  readonly signingKeys: LoadedSigningKey[];
  readonly activeSigningKid: string;
  readonly signingSchedule: { activatedAtSeconds?: number; earliestRetireAfterSeconds?: number };
  readonly portalSecret: string;

  constructor(settings: Settings) {
    this.encryption = readKeySetting(settings, 'KSSO_ENCRYPTION_KEYS_FILE', parseRing);
    this.lookup = readKeySetting(settings, 'KSSO_LOOKUP_KEYS_FILE', parseRing);
    this.cookieKeys = readKeySetting(settings, 'KSSO_COOKIE_KEYS_FILE', (contents) => cookieKeySchema.parse(JSON.parse(contents)));

    const cookieKeys = new Set(this.cookieKeys);
    const encryptionKeys = new Set(Object.values(this.encryption.keys).map(key => key.toString('base64url')));
    const lookupKeys = Object.values(this.lookup.keys).map(key => key.toString('base64url'));
    if (lookupKeys.some(key => encryptionKeys.has(key) || cookieKeys.has(key)) || this.cookieKeys.some(key => encryptionKeys.has(key))) {
      throw new StartupError('protected_key_reuse', 'Encryption, lookup and cookie keys must be distinct across purposes, including retained versions.');
    }

    const signing = readKeySetting(settings, 'KSSO_SIGNING_JWKS_FILE', (contents) => parseSigningDocument(JSON.parse(contents)));
    this.activeSigningKid = signing.document.active;
    const schedule = signing.document.lifecycle;
    const activatedAt = schedule[this.activeSigningKid]?.activatedAt;
    const retirementDates = Object.entries(schedule).flatMap(([kid, entry]) =>
      kid !== this.activeSigningKid && entry.retireAfter ? [Date.parse(entry.retireAfter) / 1000] : []);
    this.signingSchedule = {
      activatedAtSeconds: activatedAt ? Date.parse(activatedAt) / 1000 : undefined,
      earliestRetireAfterSeconds: retirementDates.length ? Math.min(...retirementDates) : undefined,
    };
    this.signingKeys = signing.keys.map((key) => key.kid === this.activeSigningKid ? key : { kid: key.kid, publicKey: key.publicKey });
    this.signingJwks = { keys: signing.document.keys.map(publicSigningKey) };
    this.portalSecret = readKeySetting(settings, 'KSSO_PORTAL_CLIENT_SECRET_FILE', (contents) => {
      const secret = contents.trim();
      if (!/^[A-Za-z0-9_-]{43,128}$/.test(secret)) throw new Error();
      return secret;
    });
  }

  random(bytes = 32): string { return randomBytes(bytes).toString('base64url'); }
  get activeEncryptionKid(): string { return this.encryption.active; }
  get activeLookupKid(): string { return this.lookup.active; }

  /** Verify a parsed file still describes this process's complete loaded ring without exposing key material. */
  matchesSymmetricKeys(kind: 'encryption' | 'lookup', candidate: SymmetricKeyDocument): boolean {
    const loaded = kind === 'encryption' ? this.encryption : this.lookup;
    const ids = Object.keys(loaded.keys);
    return candidate.active === loaded.active && Object.keys(candidate.keys).length === ids.length
      && ids.every((kid) => Object.hasOwn(candidate.keys, kid) && this.equal(loaded.keys[kid].toString('base64url'), candidate.keys[kid]));
  }

  digest(purpose: string, value: string, kid = this.lookup.active): string {
    const key = this.lookup.keys[kid];
    if (!key) throw new Error('Unknown lookup key version.');
    return `${kid}.${createHmac('sha256', key).update(`${purpose}\0${value}`).digest('base64url')}`;
  }

  digests(purpose: string, value: string): string[] {
    // New records use the active key even when historical keys precede it in the file.
    const kids = [this.lookup.active, ...Object.keys(this.lookup.keys).filter((kid) => kid !== this.lookup.active)];
    return kids.map((kid) => this.digest(purpose, value, kid));
  }

  verifyDigest(purpose: string, value: string, expected: string): boolean {
    const kid = expected.split('.')[0];
    return Boolean(this.lookup.keys[kid]) && this.equal(this.digest(purpose, value, kid), expected);
  }

  equal(left: string, right: string): boolean {
    const a = Buffer.from(left); const b = Buffer.from(right);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  seal(value: unknown, context: string): Sealed {
    const iv = randomBytes(12);
    const kid = this.encryption.active;
    const cipher = createCipheriv('aes-256-gcm', this.encryption.keys[kid], iv);
    cipher.setAAD(Buffer.from(`k-sso:v1:${kid}:${context}`));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { v: 1, kid, iv: iv.toString('base64url'), ciphertext: ciphertext.toString('base64url'), tag: cipher.getAuthTag().toString('base64url') };
  }

  open<T>(sealed: Sealed, context: string): T {
    try {
      const key = this.encryption.keys[sealed.kid];
      if (sealed.v !== 1 || !key) throw new Error();
      const iv = Buffer.from(sealed.iv, 'base64url');
      const tag = Buffer.from(sealed.tag, 'base64url');
      if (iv.length !== 12 || tag.length !== 16) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(Buffer.from(`k-sso:v1:${sealed.kid}:${context}`));
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64url')), decipher.final()]);
      return JSON.parse(plain.toString('utf8')) as T;
    } catch {
      throw new Error('Protected data could not be authenticated.');
    }
  }
}
