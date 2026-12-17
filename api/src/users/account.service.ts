import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import type { PortalSession } from '../database/entities.js';
import { UsersService } from './users.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { RECOVERY_AMR, SessionsService, type Principal } from '../portal/sessions.service.js';
import { TotpService } from '../mfa/totp.service.js';
import { RecoveryCodesService } from '../mfa/recovery-codes.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { ApiError, invalidCredentials } from '../common/errors.js';
import { totpRevocationUpdate } from '../mfa/totp-lifecycle.js';

@Injectable()
export class AccountService {
  constructor(private readonly db: Database, private readonly users: UsersService, private readonly authorization: AuthorizationService, private readonly sessions: SessionsService, private readonly totp: TotpService, private readonly codes: RecoveryCodesService, private readonly revocations: RevocationService, private readonly limits: RateLimitService, private readonly audit: AuditService, private readonly outbox: OutboxService, private readonly settings: Settings) {}

  async sensitive(principal: Principal, session: ClientSession, operation?: 'enroll-totp' | 'remove-factor'): Promise<Principal> {
    const current = await this.authorization.lock(principal, session, { recovery: operation === 'enroll-totp' });
    if (current.session.kind === 'recovery') {
      if (!current.session.amr.includes('pwd') || !current.session.amr.includes(RECOVERY_AMR)) throw new ApiError('forbidden', 'A recovery session is required.', 403);
      return current;
    }
    await this.assertFreshForAccount(current, session, operation);
    return current;
  }

  async assertFreshForAccount(current: Principal, session?: ClientSession, operation?: 'enroll-totp' | 'remove-factor'): Promise<void> {
    const activeTotp = await this.totp.active(current.user._id, session);
    const password = operation === 'remove-factor' || (operation === 'enroll-totp' && Boolean(activeTotp));
    const mfa = password || Boolean(activeTotp) || current.roles.some((role) => role !== 'user')
      || Boolean(await this.db.collection('webauthn_credentials').findOne({ userId: current.user._id }, { session }));
    await this.sessions.assertFresh(current, { password: password || (operation === 'enroll-totp' && current.user.recoveryEnrollmentRequiresPassword === true), mfa }, session);
  }

  async updateProfile(principal: Principal, name: string) {
    return this.db.transaction(async (session) => {
      const current = await this.authorization.lock(principal, session);
      await this.db.collection('users').updateOne({ _id: current.user._id }, { $set: { name, updatedAt: new Date() } }, { session });
      await this.audit.record({ actor: current.user._id, target: current.user._id, action: 'account.profile_updated' }, session);
      return this.users.publicProfile({ ...current.user, name });
    });
  }

  async factors(principal: Principal) {
    const userId = principal.user._id;
    const totp = await this.totp.active(userId);
    const keys = await this.db.collection('webauthn_credentials').find({ userId }, { projection: { _id: 1, name: 1, createdAt: 1, lastUsedAt: 1, deviceType: 1, backedUp: 1 } }).sort({ _id: 1 }).limit(10).toArray();
    return { totp: totp ? { id: totp._id, createdAt: totp.createdAt } : null, securityKeys: keys, remainingRecoveryCodes: await this.db.collection('recovery_codes').countDocuments({ userId, usedAt: { $exists: false } }) };
  }

  async enrollTotp(principal: Principal) {
    await this.limits.take('totp-enrollment', principal.user._id, 5, 600);
    return this.db.transaction(async (session) => {
      const current = await this.sensitive(principal, session, 'enroll-totp');
      return this.totp.enroll(current.user, current.session._id, session);
    });
  }

  async confirmTotp(principal: Principal, factorId: string, code: string) {
    await this.limits.take('factor-account', principal.user._id, 30, 900);
    const result = await this.db.transaction(async (session) => {
      const current = await this.sensitive(principal, session, 'enroll-totp');
      if (!await this.totp.confirm(current.user._id, factorId, current.session._id, code, true, session)) return null;
      await this.db.collection('users').updateOne({ _id: current.user._id }, {
        $set: { requireMfaEnrollment: false }, $unset: { recoveryEnrollmentRequiresPassword: '' },
      }, { session });
      if (current.session.kind === 'recovery') await this.db.collection('webauthn_credentials').deleteMany({ userId: current.user._id }, { session });
      const recoveryCodes = await this.codes.replace(current.user._id, session);
      await this.factorChanged(current, 'Authenticator enrolled or replaced', session);
      return { recoveryCodes, signInRequired: true };
    });
    // Commit the incorrect guess (and retirement on the fifth) before returning the denial.
    if (!result) throw invalidCredentials();
    return result;
  }

  async revokeTotp(principal: Principal): Promise<void> {
    await this.db.transaction(async (session) => {
      const current = await this.sensitive(principal, session, 'remove-factor');
      const removed = await this.db.collection('mfa_factors').updateOne(
        { userId: current.user._id, type: 'totp', status: 'active' }, totpRevocationUpdate(), { session },
      );
      if (!removed.modifiedCount) throw new ApiError('not_found', 'Authenticator not found.', 404);
      await this.finishFactorRemoval(current, 'Authenticator removed', session);
      return true;
    });
  }

  async replaceRecoveryCodes(principal: Principal) {
    return this.db.transaction(async (session) => {
      const current = await this.authorization.lock(principal, session, { fresh: true, mfa: true });
      const recoveryCodes = await this.codes.replace(current.user._id, session);
      await this.outbox.notify(current.user.email, 'K-SSO recovery codes replaced', 'Your previous recovery codes are no longer usable. Contact your administrator if you did not make this change.', session);
      return { recoveryCodes };
    });
  }

  async factorChanged(principal: Principal, reason: string, session: ClientSession): Promise<void> {
    await this.db.collection('users').updateOne({ _id: principal.user._id }, { $inc: { credentialVersion: 1 } }, { session });
    await this.revocations.account(principal.user._id, 'factor_change', session);
    await this.audit.record({ actor: principal.user._id, target: principal.user._id, action: 'account.factor_changed', metadata: { reason } }, session);
    await this.outbox.notify(principal.user.email, `K-SSO: ${reason}`, 'Your authentication factors changed and previous sessions were revoked. Sign in again. Contact your administrator immediately if you did not make this change.', session);
  }

  async removeSecurityKey(principal: Principal, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      const current = await this.sensitive(principal, session, 'remove-factor');
      const removed = await this.db.collection('webauthn_credentials').deleteOne({ _id: id, userId: current.user._id }, { session });
      if (!removed.deletedCount) throw new ApiError('not_found', 'Security key not found.', 404);
      await this.finishFactorRemoval(current, 'Security key removed', session);
      return true;
    });
  }

  private async finishFactorRemoval(current: Principal, reason: string, session: ClientSession): Promise<void> {
    const userId = current.user._id;
    const options = { session, projection: { _id: 1 } };
    const totp = await this.db.collection('mfa_factors').findOne({ userId, type: 'totp', status: 'active' }, options);
    if (!totp) {
      const key = await this.db.collection('webauthn_credentials').findOne({ userId }, options);
      if (current.roles.some((role) => role !== 'user') && !(key && this.settings.get('KSSO_WEBAUTHN_ENABLED'))) {
        throw new ApiError('factor_required', 'A usable replacement factor is required before removing this authenticator.', 409);
      }
      if (!key) await this.db.collection('recovery_codes').deleteMany({ userId }, { session });
    }
    await this.factorChanged(current, reason, session);
  }

  async listSessions(principal: Principal, cursor: string | undefined, limit: number) {
    type Device = Pick<PortalSession, '_id' | 'kind' | 'createdAt' | 'lastSeenAt' | 'expiresAt' | 'userAgent'>;
    const items = await this.db.collection('portal_sessions').aggregate<Device>([
      { $match: {
        userId: principal.user._id, sessionVersion: principal.user.sessionVersion, credentialVersion: principal.user.credentialVersion,
        $or: [this.sessions.live(principal.roles, 'full'), this.sessions.live(principal.roles, 'recovery')],
        ...(cursor ? { _id: { $gt: cursor } } : {}),
      } },
      { $sort: { _id: 1 } },
      { $lookup: {
        from: 'browser_bindings', localField: 'browserDigest', foreignField: 'digest', as: 'binding',
        pipeline: [{ $match: unexpired() }, { $project: { _id: 0, expiresAt: 1 } }],
      } },
      { $unwind: '$binding' },
      { $limit: limit + 1 },
      { $project: {
        kind: 1, createdAt: 1, lastSeenAt: 1, userAgent: 1, expiresAt: { $min: ['$expiresAt', '$binding.expiresAt'] },
      } },
    ]).toArray();
    const page = items.slice(0, limit);
    return {
      items: page.map((item) => ({
        id: item._id, current: item._id === principal.session._id, kind: item.kind, createdAt: item.createdAt,
        lastSeenAt: item.lastSeenAt, expiresAt: this.sessions.absoluteExpiry(item, principal.roles), userAgent: item.userAgent,
      })),
      nextCursor: items.length > limit ? page.at(-1)!._id : null,
    };
  }

  async revokeSession(principal: Principal, id?: string): Promise<void> {
    await this.db.transaction(async (session) => {
      const current = await this.authorization.lock(principal, session);
      if (!id) await this.revocations.account(current.user._id, 'user_session_revocation', session);
      else {
        const target = await this.db.collection('portal_sessions').findOneAndUpdate({ _id: id, userId: current.user._id, revokedAt: { $exists: false } }, { $currentDate: { revokedAt: true } }, { session, returnDocument: 'before' });
        if (!target) throw new ApiError('not_found', 'Session not found.', 404);
        for (const grantId of target.grantIds) await this.revocations.grant(grantId, 'user_session_revocation', session, current.user._id);
        await this.audit.record({ actor: current.user._id, target: id, action: 'account.session_revoked' }, session);
      }
      return true;
    });
  }
}
