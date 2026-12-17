import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { parse, serialize } from 'cookie';
import type { Request, Response } from 'express';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { Settings } from '../config/settings.js';
import { KeyringService } from './keyring.service.js';
import { ApiError, expiredAction } from '../common/errors.js';
import type { BrowserBinding } from '../database/entities.js';

export type BoundBrowser = { binding: BrowserBinding; csrf: string };
export type PreparedBrowser = BoundBrowser & { issueCookie?: (res: Response) => void };
type BindingMode = 'existing' | 'create' | 'refresh';
export type BrowserBindingProof = Pick<BrowserBinding, '_id' | 'digest' | 'expiresAt'>;
const bindingLifetimeMs = 24 * 60 * 60 * 1000;

export function assertBrowserOrigin(headers: IncomingHttpHeaders, expected: string): void {
  const source = headers.origin ?? (headers.referer && URL.parse(headers.referer)?.origin);
  if (source !== expected || headers['sec-fetch-site'] === 'cross-site') {
    throw new ApiError('invalid_origin', 'This request is not allowed.', 403);
  }
}

@Injectable()
export class BrowserService {
  constructor(private readonly db: Database, private readonly settings: Settings, private readonly keys: KeyringService) {}

  cookie(req: Request, name: string): string | undefined {
    try { return parse(req.headers.cookie ?? '')[this.settings.cookie(name)]; } catch { return undefined; }
  }

  setCookie(res: Response, name: string, value: string, maxAge: number): void {
    res.append('Set-Cookie', serialize(this.settings.cookie(name), value, { httpOnly: true, secure: this.settings.secure, sameSite: 'lax', path: '/', maxAge }));
  }

  clearCookie(res: Response, name: string): void { this.setCookie(res, name, '', 0); }

  async get(req: Request, res?: Response, mode: BindingMode = 'existing'): Promise<BoundBrowser> {
    const { binding, csrf, issueCookie } = await this.prepare(req, res ? mode : 'existing');
    if (res) issueCookie?.(res);
    return { binding, csrf };
  }

  private withCookie(binding: BrowserBinding, csrf: string, token: string, requestedAt: number): PreparedBrowser {
    return { binding, csrf, issueCookie: (res) => {
      const remaining = Math.max(0, Math.floor((requestedAt + bindingLifetimeMs - performance.now()) / 1000));
      this.setCookie(res, 'browser', token, remaining);
    } };
  }

  async prepare(req: Request, mode: BindingMode): Promise<PreparedBrowser> {
    const raw = this.cookie(req, 'browser');
    const bindings = this.db.collection('browser_bindings');
    if (raw && raw.length <= 128) {
      const match = { digest: { $in: this.keys.digests('browser', raw) }, ...unexpired() };
      const requestedAt = performance.now();
      const existing = mode === 'refresh'
        ? await bindings.findOneAndUpdate(match, [
          { $set: { expiresAt: { $max: ['$expiresAt', { $add: ['$$NOW', bindingLifetimeMs] }] } } },
          { $set: { purgeAt: '$expiresAt' } },
        ], { returnDocument: 'after' })
        : await bindings.findOne(match);
      if (existing) {
        const csrf = this.keys.open<string>(existing.csrf, `browser:${existing._id}`);
        return mode === 'refresh' ? this.withCookie(existing, csrf, raw, requestedAt) : { binding: existing, csrf };
      }
    }
    if (mode === 'existing') throw new ApiError('invalid_browser', 'Start this action again in the same browser.', 401);
    const token = this.keys.random(); const csrf = this.keys.random(); const id = randomUUID();
    const requestedAt = performance.now();
    const createdAt = await this.db.primaryTime();
    const expiresAt = new Date(createdAt.getTime() + bindingLifetimeMs);
    const binding: BrowserBinding = { _id: id, digest: this.keys.digest('browser', token), csrf: this.keys.seal(csrf, `browser:${id}`), createdAt, expiresAt, purgeAt: expiresAt };
    await bindings.insertOne(binding);
    return this.withCookie(binding, csrf, token, requestedAt);
  }

  async lockBinding(binding: BrowserBindingProof, session: ClientSession): Promise<Date | undefined> {
    const current = await this.db.collection('browser_bindings').findOneAndUpdate({
      _id: binding._id, digest: binding.digest, ...unexpired(binding.expiresAt),
    }, { $inc: { writeVersion: 1 } }, { session, returnDocument: 'after', projection: { expiresAt: 1 } });
    if (current) return new Date(Math.min(binding.expiresAt.getTime(), current.expiresAt.getTime()));
  }

  async callbackDeadline(binding: BrowserBinding, actionDeadline: Date, session: ClientSession): Promise<Date> {
    const expiresAt = await this.lockBinding(binding, session);
    if (!expiresAt) throw expiredAction();
    return new Date(Math.min(expiresAt.getTime(), actionDeadline.getTime()));
  }

  async assertMutation(req: Request): Promise<BoundBrowser> {
    assertBrowserOrigin(req.headers, this.settings.origin);
    if (!req.is('application/json')) throw new ApiError('invalid_content_type', 'Use an application/json request.', 400);
    const bound = await this.get(req);
    const csrf = req.get('x-csrf-token') ?? '';
    if (!csrf || !this.keys.equal(csrf, bound.csrf)) throw new ApiError('invalid_csrf', 'Refresh the page and try again.', 403);
    return bound;
  }
}
