import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { UsersService } from '../users/users.service.js';
import { SessionsService, type Principal } from '../portal/sessions.service.js';
import { effectivePermissions, type AccessOptions } from './access.guard.js';
import { ApiError } from '../common/errors.js';
import { BrowserService } from '../security/browser.service.js';

@Injectable()
export class AuthorizationService {
  constructor(private readonly db: Database, private readonly users: UsersService, private readonly sessions: SessionsService, private readonly browser: BrowserService) {}

  /** Re-authorize within the same transaction as the mutation and serialize against revocation. */
  async lock(principal: Principal, transaction: ClientSession, options: AccessOptions = {}): Promise<Principal> {
    const user = await this.users.active(principal.user._id, transaction);
    const roles = await this.users.roles(user._id, transaction);
    const activeSession = { _id: principal.session._id, userId: user._id, browserDigest: principal.binding.digest, ...this.sessions.live(roles, principal.session.kind) };
    const stored = await this.db.collection('portal_sessions').findOne(activeSession, { session: transaction });
    if (!stored || user.sessionVersion !== stored.sessionVersion || user.credentialVersion !== stored.credentialVersion || user.sessionVersion !== principal.user.sessionVersion || user.credentialVersion !== principal.user.credentialVersion) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    const bindingDeadline = await this.browser.lockBinding(principal.binding, transaction);
    const invalidBrowser = () => new ApiError('invalid_browser', 'Start this action again in the same browser.', 401);
    if (!bindingDeadline) throw invalidBrowser();
    this.db.checkCommitTime(transaction, (now) => { if (bindingDeadline <= now) throw invalidBrowser(); });
    await this.sessions.authorityDeadline(stored, user, roles, transaction);
    if (stored.kind === 'recovery' && !options.recovery) throw new ApiError('recovery_restricted', 'Complete account recovery before continuing.', 403);
    const current: Principal = { user, session: stored, roles, binding: principal.binding };
    if (options.permission && !effectivePermissions(roles).includes(options.permission)) throw new ApiError('forbidden', 'You do not have permission to perform this action.', 403);
    if ((options.mfa || (options.permission && options.permission !== 'profile')) && (!stored.amr.includes('mfa') || stored.acr !== 'urn:k-sso:acr:mfa')) throw new ApiError('step_up_required', 'Complete multi-factor authentication.', 403);
    if (options.fresh) await this.sessions.assertFresh(current, options, transaction);
    // A timestamp alone can be unchanged within one millisecond. Require a real
    // write so concurrent revocation cannot commit against this snapshot.
    const account = await this.db.collection('users').updateOne({ _id: user._id, status: 'active', sessionVersion: user.sessionVersion, credentialVersion: user.credentialVersion }, { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } }, { session: transaction });
    if (account.modifiedCount !== 1) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    const portal = await this.db.collection('portal_sessions').updateOne(activeSession, { $inc: { writeVersion: 1 }, $currentDate: { lastSeenAt: true } }, { session: transaction });
    if (portal.modifiedCount !== 1) throw new ApiError('unauthenticated', 'Sign in again to continue.', 401);
    return current;
  }
}
