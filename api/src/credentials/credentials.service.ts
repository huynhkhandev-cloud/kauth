import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { UsersService } from '../users/users.service.js';
import { hasAccountMailbox, hasVerifiedEmail, hasVerifiedMailbox } from '../users/email-verification.js';
import { PasswordService } from './password.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { ApiError, expiredAction, invalidCredentials, isDuplicate, RateLimitError } from '../common/errors.js';
import { mailboxSchema, normalizeEmail } from '../common/validation.js';
import type { ActionToken, Role, User } from '../database/entities.js';
import { AccountService } from '../users/account.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { ActionTokensService } from './action-tokens.service.js';

const emailChangePayload = z.object({ email: mailboxSchema, emailNormalized: mailboxSchema }).strict()
  .refine((value) => value.emailNormalized === value.email.toLowerCase());

@Injectable()
export class CredentialsService {
  constructor(private readonly db: Database, private readonly users: UsersService, private readonly passwords: PasswordService, private readonly keys: KeyringService, private readonly audit: AuditService, private readonly outbox: OutboxService, private readonly revocations: RevocationService, private readonly limits: RateLimitService, private readonly account: AccountService, private readonly authorization: AuthorizationService, private readonly actions: ActionTokensService) {}

  verify(email: string, password: string, ip: string) {
    return this.verifyPassword(email, password, ip);
  }

  private async verifyPassword(identity: string | User, password: string, ip: string) {
    const normalized = typeof identity === 'string' ? normalizeEmail(identity) : identity.emailNormalized;
    const release = await this.limits.password(normalized, ip);
    let failed = false;
    try {
      // A signed-in password change verifies the credential of its bound account.
      const user = typeof identity === 'string' ? await this.users.findByEmail(normalized) : identity;
      const credential = user ? await this.db.collection('password_credentials').findOne({ userId: user._id }) : null;
      const valid = await this.passwords.verify(password, credential?.hash);
      if (!valid || !user || user.status !== 'active' || !hasVerifiedEmail(user)) {
        failed = true;
        await this.audit.record({ action: 'authentication.password_failed', outcome: 'failure' });
        throw invalidCredentials();
      }
      const verifiedAt = await this.db.primaryTime();
      if (typeof identity === 'string' && credential && this.passwords.needsRehash(credential.hash)) {
        const hash = await this.passwords.hash(password, credential.hash);
        await this.db.collection('password_credentials').updateOne({ _id: credential._id, hash: credential.hash }, { $set: { hash } });
      }
      return { user, verifiedAt };
    } finally {
      // A valid password or infrastructure/hash-capacity failure is not a failed
      // credential. Broader request budgets stay charged for every attempt.
      if (!failed) await release();
    }
  }

  async invitation(input: { email: string; name: string; roles: Role[] }, principal: Principal): Promise<void> {
    const raw = this.keys.random(); const emailNormalized = normalizeEmail(input.email);
    await this.db.transaction(async (session) => {
      // Reviewed imports check pending invitations under this same lock. Keep the
      // email check and invitation write in that serialized transaction as well.
      const now = await this.db.lockState('administration', session);
      const locked = await this.authorization.lock(principal, session, { permission: 'users:invite', fresh: true, mfa: true });
      const { user: inviter } = locked;
      if (input.roles.includes('super_admin') && !locked.roles.includes('super_admin')) {
        throw new ApiError('forbidden', 'Only a super administrator can invite another super administrator.', 403);
      }
      if (await this.db.collection('users').findOne({ emailNormalized }, { session })) throw new ApiError('account_exists', 'An account already uses this email.', 409);
      await this.db.collection('invitations').updateMany({ emailNormalized, status: 'pending' }, { $set: { status: 'revoked' } }, { session });
      const { insertedId } = await this.db.collection('invitations').insertOne({
        _id: randomUUID(), digest: this.keys.digest('invitation', raw),
        email: input.email.trim(), emailNormalized, name: input.name, roles: [...new Set(input.roles)],
        invitedBy: inviter._id, status: 'pending', createdAt: now,
        expiresAt: new Date(now.getTime() + 86400000), purgeAt: new Date(now.getTime() + 604800000),
      }, { session });
      await this.outbox.action('invitation', input.email, '/invite', raw, session);
      await this.audit.record({ actor: inviter._id, target: insertedId, action: 'account.invited' }, session);
      return true;
    });
  }

  async acceptInvitation(token: string, password: string): Promise<void> {
    const invitations = this.db.collection('invitations');
    const digests = this.keys.digests('invitation', token);
    const candidate = await invitations.findOne({
      digest: { $in: digests }, status: 'pending', expiresAt: { $type: 'date' }, $expr: { $gt: ['$expiresAt', '$$NOW'] },
    }, {
      projection: { _id: 1, email: 1, emailNormalized: 1, digest: 1, expiresAt: 1 },
    });
    if (!candidate || !hasAccountMailbox(candidate)) throw expiredAction();
    // A different registration may have claimed the address since this invitation was sent.
    // The unique user index also checks ownership if a registration races the password hash.
    const emailNormalized = candidate.emailNormalized;
    if (await this.db.collection('users').findOne({ emailNormalized }, { projection: { _id: 1 } })) throw expiredAction();
    this.passwords.validate(password, candidate.email);
    const hash = await this.passwords.hash(password);
    try {
      await this.db.transaction(async (session) => {
        const pending = {
          _id: candidate._id, digest: candidate.digest, email: candidate.email, emailNormalized, status: 'pending' as const,
          expiresAt: candidate.expiresAt, $expr: { $gt: ['$expiresAt', '$$NOW'] },
        };
        const invitation = await invitations.findOne(pending, { session });
        if (!invitation) throw expiredAction();
        const user = await this.users.create({ email: invitation.email, name: invitation.name, roles: invitation.roles, actor: invitation.invitedBy }, session);
        await this.db.collection('password_credentials').insertOne({ _id: randomUUID(), userId: user._id, hash, changedAt: user.createdAt }, { session });
        await this.audit.record({
          actor: user._id, target: user._id, action: 'account.invitation_accepted',
          metadata: { invitationId: invitation._id },
        }, session);
        await this.outbox.notify(user.email, 'Your K-SSO account is ready', 'Your account was created. Sign in and complete any required authenticator enrollment.', session);
        const accepted = await invitations.updateOne(pending, { $set: { status: 'accepted' } }, { session });
        if (accepted.modifiedCount !== 1) throw expiredAction();
        this.db.checkCommitTime(session, (now) => {
          if (now >= invitation.expiresAt) throw expiredAction();
        });
        return true;
      });
    } catch (error) { if (isDuplicate(error)) throw expiredAction(); throw error; }
  }

  private async actionAccount(action: ActionToken, session?: ClientSession): Promise<User> {
    const user = await this.users.findById(action.userId, session);
    if (!user || user.status !== 'active' || user.credentialVersion !== action.credentialVersion || user.sessionVersion !== action.sessionVersion) throw expiredAction();
    if (action.purpose === 'password_reset' && !hasVerifiedMailbox(user)) throw expiredAction();
    if (action.purpose === 'email_change' && !hasVerifiedEmail(user)) throw expiredAction();
    return user;
  }

  async forgot(email: string, ip: string): Promise<void> {
    const normalized = normalizeEmail(email);
    await this.limits.take('reset-ip', ip, 20, 3600);
    // Keep the same public reply for older account identifiers that SMTP cannot accept.
    if (!mailboxSchema.safeParse(normalized).success) return;
    try {
      await this.db.transaction(async (session) => {
        await this.limits.take('reset-account', normalized, 3, 3600, session);
        await this.outbox.enqueue('password_reset_request', { to: normalized, subject: '', text: '' }, session);
        return true;
      });
    } catch (error) {
      if (!(error instanceof RateLimitError)) throw error;
    }
  }

  async reset(token: string, password: string): Promise<void> {
    this.passwords.validate(password);
    // Reject unusable tokens before spending an Argon2 slot. Recheck on consumption
    // because the account or token can change while hashing.
    const candidate = await this.actions.find(token, 'password_reset');
    const owner = await this.actionAccount(candidate);
    this.passwords.validate(password, owner.email);
    const hash = await this.passwords.hash(password);
    await this.db.transaction(async (session) => {
      await this.actions.assertPending(candidate, session);
      const user = await this.actionAccount(candidate, session);
      this.passwords.validate(password, user.email);
      await this.writePassword(user, hash, 'password_reset', session);
      await this.audit.record({ actor: user._id, target: user._id, action: 'account.password_reset' }, session);
      await this.outbox.notify(user.email, 'Your K-SSO password changed', 'Your password was reset and your sessions were revoked. Contact your administrator immediately if you did not make this change.', session);
      await this.actions.consume(candidate, session);
      return true;
    });
  }

  private async writePassword(user: User, hash: string, reason: 'password_reset' | 'password_change', session: ClientSession): Promise<void> {
    // Serialize on the existing account even when this is its first password.
    const updated = await this.db.collection('users').updateOne({
      _id: user._id, status: 'active', credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { $inc: { credentialVersion: 1 }, $currentDate: { updatedAt: true } }, { session });
    if (!updated.modifiedCount) throw expiredAction();
    await this.db.collection('password_credentials').updateOne({ userId: user._id }, {
      $set: { hash }, $currentDate: { changedAt: true }, $setOnInsert: { _id: randomUUID() },
    }, { upsert: true, session });
    await this.revocations.account(user._id, reason, session);
  }

  async changePassword(principal: Principal, currentPassword: string, nextPassword: string, ip: string): Promise<void> {
    const user = principal.user;
    await this.account.assertFreshForAccount(principal);
    await this.verifyPassword(user, currentPassword, ip);
    this.passwords.validate(nextPassword, user.email); const hash = await this.passwords.hash(nextPassword);
    await this.db.transaction(async (session) => {
      const { user: current } = await this.account.sensitive(principal, session);
      await this.writePassword(current, hash, 'password_change', session);
      await this.audit.record({ actor: user._id, target: user._id, action: 'account.password_changed' }, session);
      await this.outbox.notify(user.email, 'Your K-SSO password changed', 'Your password was changed and previous sessions were revoked.', session);
      return true;
    });
  }

  async requestEmailVerification(principal: Principal, userId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      const { user: actor } = await this.authorization.lock(principal, session, { permission: 'users:invite', fresh: true, mfa: true });
      const user = await this.users.findById(userId, session);
      if (!user) throw new ApiError('not_found', 'Account not found.', 404);
      if (user.status !== 'active' || hasVerifiedEmail(user) || !hasAccountMailbox(user)) {
        throw new ApiError('verification_unavailable', 'Verification requires an active account with an unverified delivery address matching its sign-in address.', 409);
      }
      const token = await this.actions.issue(user, 'email_verify', session);
      await this.outbox.action('email_verify', user.email, '/verify-email', token, session);
      await this.audit.record({ actor: actor._id, target: user._id, action: 'account.email_verification_requested' }, session);
      return true;
    });
  }

  async requestEmailChange(principal: Principal, email: string): Promise<void> {
    const normalized = normalizeEmail(email);
    await this.db.transaction(async (session) => {
      const { user: current } = await this.account.sensitive(principal, session);
      if (await this.db.collection('users').findOne({ emailNormalized: normalized }, { session, projection: { _id: 1 } })) throw new ApiError('email_unavailable', 'This email address is unavailable.', 409);
      const token = await this.actions.issue(current, 'email_change', session, { email: email.trim(), emailNormalized: normalized });
      await this.outbox.action('email_change', email, '/verify-email', token, session);
      await this.outbox.notify(current.email, 'K-SSO email change requested', 'A change to your sign-in email was requested. Contact your administrator if this was not you.', session);
      await this.audit.record({ actor: current._id, target: current._id, action: 'account.email_change_requested' }, session);
      return true;
    });
  }

  async verifyEmail(token: string, purpose: 'email_verify' | 'email_change'): Promise<void> {
    try {
      await this.db.transaction(async (session) => {
        const action = await this.actions.find(token, purpose, session);
        const user = await this.actionAccount(action, session);
        let change: z.infer<typeof emailChangePayload> | undefined;
        if (purpose === 'email_change') {
          if (!action.payload) throw expiredAction();
          const parsed = emailChangePayload.safeParse(this.keys.open<unknown>(action.payload, `action:${action._id}`));
          if (!parsed.success) throw expiredAction();
          change = parsed.data;
        } else {
          if (!hasAccountMailbox(user)) throw expiredAction();
          // Older tokens carry only the original account and version bindings.
          if (action.payload !== undefined && this.keys.open<unknown>(action.payload, `action:${action._id}`) !== user.emailNormalized) throw expiredAction();
        }
        await this.db.collection('users').updateOne({ _id: user._id }, {
          ...(change && { $set: change }), $currentDate: { emailVerifiedAt: true, updatedAt: true },
        }, { session });
        if (purpose === 'email_change') await this.revocations.account(user._id, 'email_change', session);
        await this.audit.record({ actor: user._id, target: user._id, action: `account.${purpose}` }, session);
        await this.outbox.notify(user.email, 'K-SSO email verification completed', 'Your email verification or email change has completed. Contact your administrator if this was not you.', session);
        await this.actions.consume(action, session);
        return true;
      });
    } catch (error) { if (isDuplicate(error)) throw expiredAction(); throw error; }
  }
}
