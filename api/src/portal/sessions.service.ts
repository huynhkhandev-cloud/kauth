import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import type { ClientSession, Filter } from 'mongodb';
import { findLiveGrant } from '../oidc/stored-grant.js';
import { isAuthenticationTime } from '../oidc/authentication-age.js';
import { unexpired } from '../database/deadline.js';
import { Database } from '../database/database.service.js';
import { UsersService } from '../users/users.service.js';
import { verifiedEmailFilter } from '../users/email-verification.js';
import { BrowserService, type BrowserBindingProof } from '../security/browser.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { ApiError } from '../common/errors.js';
import type { Assurance, PortalSession, Role, User } from '../database/entities.js';

export const RECOVERY_AMR = 'urn:k-sso:amr:recovery';

export interface Principal { session: PortalSession; user: User; roles: Role[]; binding: BrowserBindingProof }
interface IssuedSession { raw: string; session: PortalSession; cookieDeadline: number }

@Injectable()
export class SessionsService {
  constructor(private readonly db: Database, private readonly users: UsersService, private readonly browser: BrowserService, private readonly keys: KeyringService, private readonly settings: Settings) {}

  private lifetimes(roles: Role[], kind: PortalSession['kind']) {
    if (kind === 'recovery') return { idle: 600, absolute: 600 };
    const admin = roles.some((role) => role !== 'user');
    return {
      idle: this.settings.get(admin ? 'KSSO_ADMIN_IDLE_SECONDS' : 'KSSO_SESSION_IDLE_SECONDS'),
      absolute: this.settings.get(admin ? 'KSSO_ADMIN_ABSOLUTE_SECONDS' : 'KSSO_SESSION_ABSOLUTE_SECONDS'),
    };
  }

  absoluteExpiry(session: Pick<PortalSession, 'kind' | 'createdAt' | 'expiresAt'>, roles: Role[]): Date {
    const lifetime = this.lifetimes(roles, session.kind).absolute * 1000;
    return new Date(Math.min(session.expiresAt.getTime(), session.createdAt.getTime() + lifetime));
  }

  idleExpiry(session: Pick<PortalSession, 'kind' | 'lastSeenAt'>, roles: Role[]): Date {
    return new Date(session.lastSeenAt.getTime() + this.lifetimes(roles, session.kind).idle * 1000);
  }

  live(roles: Role[], kind: PortalSession['kind'], deadline?: Date): Filter<PortalSession> {
    const { idle, absolute } = this.lifetimes(roles, kind);
    return {
      kind, revokedAt: { $exists: false },
      ...(kind === 'full' ? { amr: { $type: 'array', $ne: RECOVERY_AMR } } : {}),
      createdAt: { $type: 'date' }, lastSeenAt: { $type: 'date' }, expiresAt: { $type: 'date' },
      $expr: { $and: [
        { $gt: ['$expiresAt', '$$NOW'] },
        { $gt: ['$createdAt', { $subtract: ['$$NOW', absolute * 1000] }] },
        { $gt: ['$lastSeenAt', { $subtract: ['$$NOW', idle * 1000] }] },
        ...(deadline ? [{ $gt: [deadline, '$$NOW'] }] : []),
      ] },
    };
  }

  async create(user: User, assurance: Assurance, browserDigest: string, userAgent: string, transaction: ClientSession, options: { kind?: 'full' | 'recovery'; tokens?: unknown; sid?: string; grantIds?: string[] } = {}): Promise<IssuedSession> {
    const raw = this.keys.random(); const id = randomUUID(); const kind = options.kind ?? 'full';
    const roles = await this.users.roles(user._id, transaction);
    // Discount the database round trip and the remaining transaction time from cookie Max-Age.
    const requestedAt = performance.now();
    const owner = await this.db.collection('users').findOne<{ issuedAt: Date }>({
      _id: user._id, status: 'active', ...verifiedEmailFilter, credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { session: transaction, projection: { _id: 0, issuedAt: '$$NOW' } });
    if (!owner) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    const now = owner.issuedAt;
    const lifetime = this.lifetimes(roles, kind).absolute * 1000;
    const expiresAt = new Date(now.getTime() + lifetime);
    const session: PortalSession = {
      _id: id, digest: this.keys.digest('portal', raw), userId: user._id, ...assurance,
      browserDigest, csrfDigest: '', kind, sid: options.sid,
      grantIds: options.grantIds ?? [], ...(options.tokens ? { tokens: this.keys.seal(options.tokens, `portal:${id}`) } : {}),
      credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
      createdAt: now, lastSeenAt: now, expiresAt, purgeAt: expiresAt, userAgent: userAgent.slice(0, 200),
    };
    const deadline = await this.authorityDeadline(session, user, roles, transaction);
    session.expiresAt = deadline;
    session.purgeAt = deadline;
    await this.db.collection('portal_sessions').insertOne(session, { session: transaction });
    return { raw, session, cookieDeadline: requestedAt + (deadline.getTime() - now.getTime()) };
  }

  issueCookie(res: Response, issued: IssuedSession): void {
    const remaining = Math.max(0, Math.floor((issued.cookieDeadline - performance.now()) / 1000));
    this.browser.setCookie(res, 'portal', issued.raw, remaining);
  }

  async authorityDeadline(portal: PortalSession, user: User, roles: Role[], transaction?: ClientSession): Promise<Date> {
    let deadline = this.absoluteExpiry(portal, roles);
    if (portal.kind !== 'recovery') {
      const grantDeadline = await this.grantDeadline(portal, user, transaction);
      if (grantDeadline < deadline) deadline = grantDeadline;
    }
    if (transaction) {
      // Logout and credential changes can retire their own session. Recheck the
      // observed deadline against primary time without requiring the row to survive.
      this.db.checkCommitTime(transaction, (now) => {
        if (!(deadline > now)) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
      });
    }
    return deadline;
  }

  private async grantDeadline(portal: PortalSession, user: User, transaction?: ClientSession): Promise<Date> {
    const denied = () => new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    if (!Array.isArray(portal.amr) || portal.amr.includes(RECOVERY_AMR) || portal.grantIds.length !== 1) throw denied();
    const clientId = this.settings.get('KSSO_PORTAL_CLIENT_ID');
    const policy = await this.db.collection('client_policies').findOne({ clientId, status: 'active' }, { session: transaction });
    if (!policy || (policy.requireMfa && (!portal.amr.includes('mfa') || portal.acr !== 'urn:k-sso:acr:mfa'))) throw denied();
    const [grantId] = portal.grantIds;
    const revoked = await this.db.collection('revoked_grants').findOne({ grantIdDigest: { $in: this.keys.digests('grant', grantId) } }, { session: transaction });
    if (revoked) throw denied();
    const binding = { accountId: user._id, accountVersion: user.sessionVersion, clientId, clientVersion: policy.version };
    const grant = await findLiveGrant(this.db, this.keys, grantId, transaction, binding);
    if (!grant) throw denied();
    if (transaction) {
      // Conflict with a concurrent revoke, including a logout that races callback creation.
      const grantLock = await this.db.collection('oidc_objects').updateOne({
        _id: grant._id, destroyedAt: { $exists: false }, ...unexpired(grant.expiresAt),
      }, { $inc: { writeVersion: 1 }, $currentDate: { lastSeenAt: true } }, { session: transaction });
      if (grantLock.modifiedCount !== 1) throw denied();
      const locked = await this.db.collection('client_policies').updateOne({ _id: policy._id, status: 'active', version: policy.version }, { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } }, { session: transaction });
      if (locked.modifiedCount !== 1) throw denied();
    }
    return grant.expiresAt;
  }

  async require(req: Request, recoveryAllowed = false, options: { touch?: boolean } = {}): Promise<Principal> {
    const touch = options.touch ?? true;
    const raw = this.browser.cookie(req, 'portal');
    if (!raw || raw.length > 128) throw new ApiError('unauthenticated', 'Sign in to continue.', 401);
    const sessions = this.db.collection('portal_sessions');
    const session = await sessions.findOne({
      digest: { $in: this.keys.digests('portal', raw) }, kind: { $in: ['full', 'recovery'] },
      revokedAt: { $exists: false }, expiresAt: { $type: 'date' }, $expr: { $gt: ['$expiresAt', '$$NOW'] },
    });
    if (!session) throw new ApiError('unauthenticated', 'Sign in to continue.', 401);
    const bound = await this.browser.get(req);
    if (!this.keys.equal(bound.binding.digest, session.browserDigest)) throw new ApiError('unauthenticated', 'Sign in to continue.', 401);
    const user = await this.users.active(session.userId);
    if (user.sessionVersion !== session.sessionVersion || user.credentialVersion !== session.credentialVersion) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    const roles = await this.users.roles(user._id);
    const deadline = await this.authorityDeadline(session, user, roles);
    if (session.kind === 'recovery' && !recoveryAllowed) throw new ApiError('recovery_restricted', 'Complete account recovery before continuing.', 403);
    const { _id, digest, expiresAt } = bound.binding;
    const requestDeadline = new Date(Math.min(deadline.getTime(), expiresAt.getTime()));
    const liveQuery = { _id: session._id, browserDigest: digest, ...this.live(roles, session.kind, requestDeadline) };
    if (touch) {
      const touched = await sessions.updateOne(liveQuery, { $currentDate: { lastSeenAt: true } });
      if (!touched.matchedCount) throw new ApiError('unauthenticated', 'Your session expired. Sign in again.', 401);
    } else {
      // Passive checks (e.g., SSE background polling) must enforce idle/revocation limits without extending lastSeenAt!
      const stillLive = await sessions.findOne(liveQuery, { projection: { _id: 1 } });
      if (!stillLive) throw new ApiError('unauthenticated', 'Your session expired. Sign in again.', 401);
    }
    return { session: { ...session, expiresAt: requestDeadline }, user, roles, binding: { _id, digest, expiresAt } };
  }

  async assertFresh(principal: Principal, { mfa = true, password = false }: { mfa?: boolean; password?: boolean } = {}, transaction?: ClientSession): Promise<void> {
    const { session } = principal;
    if ((password || principal.roles.some((role) => role !== 'user')) && !session.amr.includes('pwd')) {
      throw new ApiError('password_step_up_required', 'Use email/password and MFA to continue.', 403);
    }
    const denied = () => new ApiError('step_up_required', 'Complete a fresh authentication before this action.', 403);
    if (session.kind !== 'full' || (mfa && (!session.amr.includes('mfa') || session.acr !== 'urn:k-sso:acr:mfa'))) throw denied();
    const { authTime } = session;
    if (!isAuthenticationTime(authTime)) throw denied();
    const maxAge = this.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS');
    const checkAge = (time: Date) => {
      const now = Math.floor(time.getTime() / 1000);
      if (authTime > now + 30 || authTime < now - maxAge) throw denied();
    };
    checkAge(await this.db.primaryTime(transaction));
    if (transaction) this.db.checkCommitTime(transaction, checkAge);
  }
}
