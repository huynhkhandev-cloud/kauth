import { Injectable } from '@nestjs/common';
import { argon2, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { Settings } from '../config/settings.js';
import { ApiError } from '../common/errors.js';
import { StartupError } from '../common/startup-error.js';

const COMMON = new Set(['passwordpassword', 'password123456789', '123456789012345', '1234567890123456', 'qwertyuiopasdfgh', 'letmeinletmeinletmein', 'administrator123', 'changemechangeme', 'correcthorsebatterystaple']);
const OPTIONS = { memory: 65536, passes: 3, parallelism: 1, tagLength: 32 };
// A lone surrogate cannot be encoded in UTF-8 without changing the password.
const unpairedSurrogate = /[\uD800-\uDFFF]/u;
interface StoredHash { memory: number; passes: number; parallelism: number; salt: Buffer; expected: Buffer }

function phcBase64(bytes: Buffer): string {
  return bytes.toString('base64').replace(/=+$/, '');
}

@Injectable()
export class PasswordService {
  private active = 0;
  private readonly waiters: Array<() => boolean> = [];
  private queueFull = 0;
  private queueTimeout = 0;
  private completed = 0;
  private nativeFailures = 0;
  private executionSeconds = 0;
  private readonly blocklist: Set<string>;
  private readonly dummySalt = randomBytes(16);

  constructor(private readonly settings: Settings) {
    const path = settings.get('KSSO_PASSWORD_BLOCKLIST_FILE');
    const production = settings.get('NODE_ENV') === 'production';
    this.blocklist = new Set(COMMON);
    if (!path && production) throw new StartupError('password_blocklist_required', 'Set KSSO_PASSWORD_BLOCKLIST_FILE to a readable local common-password list.');
    if (path) {
      let bytes: Buffer;
      try { bytes = readFileSync(path); }
      catch { throw new StartupError('password_blocklist_unavailable', 'Could not read KSSO_PASSWORD_BLOCKLIST_FILE. Check its path and permissions.'); }
      let contents: string;
      try { contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { throw new StartupError('password_blocklist_encoding', 'KSSO_PASSWORD_BLOCKLIST_FILE must be a UTF-8 text file.'); }
      if (production && !/\S/.test(contents)) throw new StartupError('password_blocklist_empty', 'KSSO_PASSWORD_BLOCKLIST_FILE must contain common-password entries.');
      for (const line of contents.split(/\r\n|[\r\n]/)) if (line) this.blocklist.add(line.toLowerCase());
    }
  }

  validate(password: string, email?: string): void {
    if (unpairedSurrogate.test(password)) {
      throw new ApiError('weak_password', 'Choose a password containing valid Unicode characters.');
    }
    const length = Array.from(password).length; // Unicode code points, including whitespace
    const minimum = this.settings.get('KSSO_PASSWORD_MIN_LENGTH');
    const maximum = this.settings.get('KSSO_PASSWORD_MAX_LENGTH');
    const lower = password.toLowerCase();
    if (length < minimum || length > maximum || Buffer.byteLength(password) > 512 || this.blocklist.has(lower) || (email && lower.includes(email.toLowerCase()))) {
      throw new ApiError('weak_password', `Choose a less common password between ${minimum} and ${maximum} characters.`);
    }
  }

  capacity() {
    return {
      active: this.active, queued: this.waiters.length, concurrency: this.settings.get('KSSO_HASH_CONCURRENCY'),
      queueLimit: this.settings.get('KSSO_HASH_QUEUE_LIMIT'), queueFull: this.queueFull, queueTimeout: this.queueTimeout,
      completed: this.completed, nativeFailures: this.nativeFailures, executionSeconds: this.executionSeconds,
    };
  }

  private async derive(password: string, salt: Buffer, memory = OPTIONS.memory, passes = OPTIONS.passes, parallelism = OPTIONS.parallelism): Promise<Buffer> {
    if (this.active >= this.settings.get('KSSO_HASH_CONCURRENCY')) {
      if (this.waiters.length >= this.settings.get('KSSO_HASH_QUEUE_LIMIT')) {
        this.queueFull++;
        throw new ApiError('busy', 'The service is busy. Try again shortly.', 503);
      }
      await new Promise<void>((resolve, reject) => {
        const timeout = this.settings.get('KSSO_HASH_QUEUE_TIMEOUT_SECONDS') * 1000;
        const deadline = performance.now() + timeout;
        const expire = () => {
          this.queueTimeout++;
          reject(new ApiError('busy', 'The service is busy. Try again shortly.', 503));
        };
        const start = () => {
          clearTimeout(timer);
          // A delayed timer must not let an expired waiter acquire a hash slot.
          if (performance.now() >= deadline) {
            expire();
            return false;
          }
          resolve();
          return true;
        };
        const timer = setTimeout(() => {
          const index = this.waiters.indexOf(start);
          if (index < 0) return;
          this.waiters.splice(index, 1);
          expire();
        }, timeout);
        this.waiters.push(start);
      });
    } else this.active++;
    const started = performance.now();
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        argon2('argon2id', { message: password, nonce: salt, memory, passes, parallelism, tagLength: OPTIONS.tagLength }, (error, hash) => error ? reject(error) : resolve(hash));
      });
    } catch (error) {
      this.nativeFailures++;
      throw error;
    } finally {
      this.executionSeconds += (performance.now() - started) / 1000;
      this.completed++;
      let next = this.waiters.shift();
      while (next && !next()) next = this.waiters.shift();
      if (!next) this.active--;
    }
  }

  private parse(stored: unknown): StoredHash | undefined {
    if (typeof stored !== 'string' || stored.length > 512) return undefined;
    const match = stored.match(/^\$argon2id\$v=19\$m=([1-9]\d*),t=([1-9]\d*),p=([1-9]\d*)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/);
    if (!match) return undefined;
    const [, m, t, p, saltText, hashText] = match;
    const memory = Number(m); const passes = Number(t); const parallelism = Number(p);
    const salt = Buffer.from(saltText, 'base64'); const expected = Buffer.from(hashText, 'base64');
    if (memory < 19456 || memory > 262144 || passes < 2 || passes > 10 || parallelism < 1 || parallelism > 4 || salt.length < 16 || salt.length > 64 || expected.length !== 32) return undefined;
    if (phcBase64(salt) !== saltText || phcBase64(expected) !== hashText) return undefined;
    return { memory, passes, parallelism, salt, expected };
  }

  async hash(password: string, previousHash?: string): Promise<string> {
    const previous = this.parse(previousHash);
    // Upgrading one cost parameter must not lower another stored parameter.
    const memory = Math.max(OPTIONS.memory, previous?.memory ?? OPTIONS.memory);
    const passes = Math.max(OPTIONS.passes, previous?.passes ?? OPTIONS.passes);
    const parallelism = previous?.parallelism ?? OPTIONS.parallelism;
    const salt = randomBytes(16); const hash = await this.derive(password, salt, memory, passes, parallelism);
    return `$argon2id$v=19$m=${memory},t=${passes},p=${parallelism}$${phcBase64(salt)}$${phcBase64(hash)}`;
  }

  async verify(password: string, stored?: string): Promise<boolean> {
    if (unpairedSurrogate.test(password)) return false;
    const parsed = this.parse(stored);
    if (!parsed) { await this.derive(password, this.dummySalt); return false; }
    const actual = await this.derive(password, parsed.salt, parsed.memory, parsed.passes, parsed.parallelism);
    return timingSafeEqual(actual, parsed.expected);
  }

  supportsHash(stored: unknown): boolean {
    return this.parse(stored) !== undefined;
  }

  needsRehash(hash: string): boolean {
    const parsed = this.parse(hash);
    return !parsed || parsed.memory < OPTIONS.memory || parsed.passes < OPTIONS.passes;
  }
}
