import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Filter } from 'mongodb';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { profileProjection, type ProfileFields, UsersService } from './users.service.js';
import type { Principal } from '../portal/sessions.service.js';
import type { Role, User, RecoveryRequest } from '../database/entities.js';
import { readAuditPage, type AuditQuery } from '../audit/audit-query.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { ResetRequestsService } from '../credentials/reset-requests.service.js';
import { ApiError } from '../common/errors.js';
import { idSchema, normalizeEmail, recoveryEvidenceSchema } from '../common/validation.js';
import { totpRevocationUpdate } from '../mfa/totp-lifecycle.js';
import { hasVerifiedMailbox, verifiedEmailFilter } from './email-verification.js';

const recoveryDelayMs = 24 * 60 * 60 * 1000;
const recoveryLifetimeMs = 7 * recoveryDelayMs;
const recoveryWindowClosed = () => new ApiError('recovery_unavailable', 'The recovery request expired or changed. Cancel and restart recovery.', 409);
const recoveryListProjection = {
  _id: 1, userId: 1, requestedBy: 1, approvedBy: 1, evidence: 1, approvals: 1,
  status: 1, notBefore: 1, expiresAt: 1, createdAt: 1,
} as const satisfies Partial<Record<keyof RecoveryRequest, 1>>;

function eligibleForCompletion(expiresAt?: Date): Filter<RecoveryRequest> {
  return {
    status: 'approved',
    notBefore: { $type: 'date' },
    $and: [unexpired(expiresAt), { $expr: { $lte: ['$notBefore', '$$NOW'] } }],
  };
}

function validRecoveryReview(record: RecoveryRequest): boolean {
  const { approvals, evidence, requestedBy, userId } = record;
  if (!Array.isArray(approvals) || !recoveryEvidenceSchema.safeParse(evidence).success) return false;
  if (!(record.expiresAt instanceof Date) || !Number.isFinite(record.expiresAt.getTime())) return false;
  const pending = record.status === 'pending' && approvals.length <= 1;
  const approved = record.status === 'approved' && approvals.length === 2
    && record.notBefore instanceof Date && Number.isFinite(record.notBefore.getTime());
  if (!pending && !approved) return false;
  const participants = [userId, requestedBy, ...approvals];
  return participants.every((id) => idSchema.safeParse(id).success)
    && new Set(participants).size === participants.length;
}

@Injectable()
export class AdminService {
  constructor(private readonly db: Database, private readonly auth: AuthorizationService, private readonly users: UsersService, private readonly revocations: RevocationService, private readonly audit: AuditService, private readonly outbox: OutboxService, private readonly resets: ResetRequestsService) {}

  async listUsers(input: { cursor?: string; limit: number; email?: string; search?: string; status?: User['status'] }) {
    const filter: Filter<User> = {
      ...(input.cursor ? { _id: { $gt: input.cursor } } : {}),
      ...(input.email ? { emailNormalized: normalizeEmail(input.email) } : {}),
      ...(input.status ? { status: input.status } : {}),
    };
    if (input.search && !input.email) {
      const rx = new RegExp(input.search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ email: rx }, { name: rx }];
    }
    const found = await this.db.collection('users').aggregate<
      ProfileFields & { roles: Role[]; mfaEnabled: boolean; activeSessionCount: number }
    >([
      { $match: filter },
      { $sort: { _id: 1 } },
      { $limit: input.limit + 1 },
      { $lookup: {
        from: 'role_assignments', localField: '_id', foreignField: 'userId', as: 'assignments',
        pipeline: [{ $match: { scope: 'global' } }, { $project: { _id: 0, role: 1 } }],
      } },
      { $lookup: {
        from: 'mfa_factors', localField: '_id', foreignField: 'userId', as: 'totpFactors',
        pipeline: [{ $match: { status: 'active' } }, { $limit: 1 }, { $project: { _id: 1 } }],
      } },
      { $lookup: {
        from: 'webauthn_credentials', localField: '_id', foreignField: 'userId', as: 'passkeyFactors',
        pipeline: [{ $limit: 1 }, { $project: { _id: 1 } }],
      } },
      { $lookup: {
        from: 'portal_sessions', localField: '_id', foreignField: 'userId', as: 'liveSessions',
        let: { sv: '$sessionVersion', cv: '$credentialVersion' },
        pipeline: [
          {
            $match: {
              revokedAt: { $exists: false },
              expiresAt: { $type: 'date' },
              $expr: { $and: [{ $gt: ['$expiresAt', '$$NOW'] }, { $eq: ['$sessionVersion', '$$sv'] }, { $eq: ['$credentialVersion', '$$cv'] }] },
            },
          },
          { $project: { _id: 1 } },
        ],
      } },
      { $project: {
        ...profileProjection,
        roles: '$assignments.role',
        mfaEnabled: { $or: [{ $gt: [{ $size: '$totpFactors' }, 0] }, { $gt: [{ $size: '$passkeyFactors' }, 0] }] },
        activeSessionCount: { $size: '$liveSessions' },
      } },
    ], { readConcern: { level: 'snapshot' }, maxTimeMS: 5000, signal: AbortSignal.timeout(5000) }).toArray();
    const page = found.slice(0, input.limit);
    return {
      items: page.map((user) => ({
        ...this.users.publicProfile(user),
        roles: user.roles,
        mfaEnabled: user.mfaEnabled,
        activeSessionCount: user.activeSessionCount,
      })),
      nextCursor: found.length > input.limit ? page.at(-1)!._id : null,
    };
  }

  private async countActiveRoleHolders(roles: readonly Role[], session?: ClientSession): Promise<number> {
    const [row] = await this.db.collection('role_assignments').aggregate<{ total: number }>([
      { $match: { role: { $in: [...roles] }, scope: 'global' } },
      { $group: { _id: '$userId' } },
      { $lookup: {
        from: 'users', localField: '_id', foreignField: '_id', as: 'account',
        pipeline: [
          { $match: { status: 'active', ...verifiedEmailFilter } },
          { $project: { _id: 1 } },
        ],
      } },
      { $match: { 'account.0': { $exists: true } } },
      { $count: 'total' },
    ], session ? { session } : undefined).toArray();
    return row?.total ?? 0;
  }

  private async assertRemainingAdmin(session: ClientSession, requireSuperAdmin = false): Promise<void> {
    const activeAdmins = await this.countActiveRoleHolders(['security_admin', 'super_admin'], session);
    if (activeAdmins < 1) {
      throw new ApiError('last_security_admin', 'The last active security administrator cannot be removed or suspended.', 409);
    }
    if (requireSuperAdmin) {
      const activeSuperAdmins = await this.countActiveRoleHolders(['super_admin'], session);
      if (activeSuperAdmins < 1) {
        throw new ApiError('last_super_admin', 'The last active super administrator cannot be removed or suspended.', 409);
      }
    }
  }

  async getSuperAdminStatus(principal: Principal) {
    const activeSuperAdminDocs = await this.db.collection('role_assignments').aggregate<{
      userId: string;
      account: { _id: string; name: string; email: string }[];
    }>([
      { $match: { role: 'super_admin', scope: 'global' } },
      {
        $lookup: {
          from: 'users',
          localField: 'userId',
          foreignField: '_id',
          as: 'account',
          pipeline: [
            { $match: { status: 'active', ...verifiedEmailFilter } },
            { $project: { _id: 1, name: 1, email: 1 } },
          ],
        },
      },
      { $match: { 'account.0': { $exists: true } } },
    ]).toArray();
    const superAdmins = activeSuperAdminDocs.map((row) => ({
      id: row.account[0]._id,
      name: row.account[0].name,
      email: row.account[0].email,
    }));
    const hasSuperAdmin = superAdmins.length > 0;
    const isSuperAdmin = principal.roles.includes('super_admin');
    const canBootstrap = !hasSuperAdmin && principal.roles.includes('security_admin');
    return { hasSuperAdmin, isSuperAdmin, canBootstrap, superAdmins };
  }

  async bootstrapSuperAdmin(principal: Principal): Promise<{ assigned: true; userId: string }> {
    return this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      const current = await this.auth.lock(principal, session, { permission: 'roles:write', fresh: true, mfa: true });
      const existingSuper = await this.countActiveRoleHolders(['super_admin'], session);
      if (existingSuper > 0) {
        throw new ApiError('forbidden', 'A super administrator already exists. Ask an existing super administrator to assign this role.', 403);
      }
      await this.db.collection('role_assignments').updateOne(
        { userId: current.user._id, role: 'super_admin', scope: 'global' as const },
        { $setOnInsert: { _id: randomUUID(), assignedBy: current.user._id, createdAt: new Date() } },
        { upsert: true, session },
      );
      await this.audit.record(
        { actor: current.user._id, target: current.user._id, action: 'admin.role_assigned', metadata: { role: 'super_admin', reason: 'super_admin_bootstrap' } },
        session,
      );
      return { assigned: true as const, userId: current.user._id };
    });
  }

  async setStatus(principal: Principal, userId: string, status: 'active' | 'suspended'): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      const actor = await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.users.findById(userId, session);
      if (!target || !['active', 'suspended'].includes(target.status)) throw new ApiError('not_found', 'Account not found.', 404);
      const targetRoles = await this.users.roles(userId, session);
      const targetIsSuper = targetRoles.includes('super_admin');
      if (targetIsSuper && !actor.roles.includes('super_admin')) {
        throw new ApiError('forbidden', 'Only a super administrator can modify another super administrator.', 403);
      }
      const hadSuperAdmins = targetIsSuper && (await this.countActiveRoleHolders(['super_admin'], session)) > 0;
      const change = await this.db.collection('users').updateOne(
        { _id: userId, status: { $ne: status } }, { $set: { status }, $currentDate: { updatedAt: true } }, { session },
      );
      await this.assertRemainingAdmin(session, hadSuperAdmins);
      if (!change.modifiedCount) return true;
      await this.revocations.account(userId, 'account_status_change', session, principal.user._id);
      await this.audit.record({ actor: principal.user._id, target: userId, action: `admin.account_${status}` }, session);
      await this.outbox.notify(target.email, 'K-SSO account status changed', `An administrator changed your account status to ${status}. Contact your administrator for details.`, session);
      return true;
    });
  }

  async setRole(principal: Principal, userId: string, role: Role, assign: boolean): Promise<void> {
    if (role === 'user' && !assign) throw new ApiError('base_role', 'The base user role cannot be removed.');
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      const actor = await this.auth.lock(principal, session, { permission: 'roles:write', fresh: true, mfa: true });
      const target = await this.users.findById(userId, session);
      if (!target || target.status === 'deleted') throw new ApiError('not_found', 'Account not found.', 404);
      const activeSuperCount = await this.countActiveRoleHolders(['super_admin'], session);
      const targetRoles = await this.users.roles(userId, session);
      if ((role === 'super_admin' || targetRoles.includes('super_admin')) && !actor.roles.includes('super_admin')) {
        const allowFirstSuperBootstrap = assign && role === 'super_admin' && activeSuperCount === 0 && actor.roles.includes('security_admin');
        if (!allowFirstSuperBootstrap) {
          throw new ApiError('forbidden', 'Only a super administrator can assign or revoke super administrator privileges.', 403);
        }
      }
      const roles = this.db.collection('role_assignments');
      const assignment = { userId, role, scope: 'global' as const };
      const changed = assign
        ? (await roles.updateOne(assignment, { $setOnInsert: { _id: randomUUID(), assignedBy: principal.user._id, createdAt: new Date() } }, { upsert: true, session })).upsertedCount
        : (await roles.deleteOne(assignment, { session })).deletedCount;
      await this.assertRemainingAdmin(session, !assign && role === 'super_admin' && activeSuperCount > 0);
      if (!changed) return true;
      await this.revocations.account(userId, 'role_change', session, principal.user._id);
      await this.audit.record({ actor: principal.user._id, target: userId, action: assign ? 'admin.role_assigned' : 'admin.role_revoked', metadata: { role } }, session);
      await this.outbox.notify(target.email, 'K-SSO account permissions changed', 'An administrator changed your account permissions. Your previous sessions were revoked.', session);
      return true;
    });
  }

  private async lockRecoveryTarget(userId: string, session: ClientSession, request?: RecoveryRequest): Promise<User> {
    const user = await this.users.findById(userId, session);
    if (!user || user.status !== 'active') throw new ApiError('account_unavailable', 'This account is not available.', 401);
    const changed = () => new ApiError('recovery_changed', 'The account changed after recovery was requested. Cancel and restart recovery.', 409);
    if (![user.credentialVersion, user.sessionVersion].every((version) => Number.isSafeInteger(version) && version > 0)) {
      throw new ApiError('recovery_unavailable', 'Reviewed recovery requires valid credential and session versions.', 409);
    }
    if (request && (request.userId !== user._id || request.credentialVersion !== user.credentialVersion || request.sessionVersion !== user.sessionVersion)) throw changed();
    if (!hasVerifiedMailbox(user)) {
      throw new ApiError('recovery_unavailable', 'Reviewed recovery requires a verified address that can receive the reset email.', 409);
    }
    // Force a write conflict with a concurrent credential, factor, role or session
    // change. A snapshot read alone could approve recovery for stale account state.
    const locked = await this.db.collection('users').updateOne({
      _id: user._id, status: 'active', ...verifiedEmailFilter,
      credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { $inc: { writeVersion: 1 } }, { session });
    if (locked.modifiedCount !== 1) throw changed();
    return user;
  }

  private checkRecoveryWindowBeforeCommit(session: ClientSession, expiresAt: Date, notBefore?: Date): void {
    this.db.checkCommitTime(session, (now) => {
      if (now >= expiresAt || (notBefore && now < notBefore)) throw recoveryWindowClosed();
    });
  }

  async requestRecovery(principal: Principal, userId: string, evidence: string) {
    return this.db.transaction(async (session) => {
      const createdAt = await this.db.lockState('administration', session);
      await this.auth.lock(principal, session, { permission: 'recovery:request', fresh: true, mfa: true });
      if (principal.user._id === userId) throw new ApiError('independent_review', 'Another operator must initiate this recovery.', 403);
      const target = await this.lockRecoveryTarget(userId, session);
      const pending = await this.db.collection('recovery_requests').findOne({ userId, status: { $in: ['pending', 'approved'] }, ...unexpired() }, { session });
      if (pending) throw new ApiError('recovery_pending', 'A recovery request is already pending.', 409);
      const request: RecoveryRequest = {
        _id: randomUUID(), userId, credentialVersion: target.credentialVersion, sessionVersion: target.sessionVersion,
        requestedBy: principal.user._id, evidence, approvals: [], status: 'pending', createdAt,
        notBefore: new Date(createdAt.getTime() + recoveryDelayMs), expiresAt: new Date(createdAt.getTime() + recoveryLifetimeMs),
      };
      await this.db.collection('recovery_requests').insertOne(request, { session });
      await this.audit.record({ actor: principal.user._id, target: userId, action: 'recovery.requested' }, session);
      await this.outbox.notify(target.email, 'K-SSO account recovery requested', 'An operator requested recovery of your authentication factors. Two independent security administrators must review it, followed by a 24-hour delay. Contact your administrator immediately if this was not you.', session);
      return { id: request._id, status: request.status, expiresAt: request.expiresAt };
    });
  }

  async listRecoveries(cursor: string | undefined, limit: number) {
    type EnrichedRecovery = Pick<RecoveryRequest, keyof typeof recoveryListProjection> & {
      targetUser?: { email: string; name: string };
      requesterUser?: { email: string; name: string };
    };
    const found = await this.db.collection('recovery_requests').aggregate<EnrichedRecovery>([
      { $match: cursor ? { _id: { $gt: cursor } } : {} },
      { $sort: { _id: 1 } },
      { $limit: limit + 1 },
      { $lookup: {
        from: 'users', localField: 'userId', foreignField: '_id', as: 'targetDocs',
        pipeline: [{ $project: { _id: 0, email: 1, name: 1 } }],
      } },
      { $lookup: {
        from: 'users', localField: 'requestedBy', foreignField: '_id', as: 'requesterDocs',
        pipeline: [{ $project: { _id: 0, email: 1, name: 1 } }],
      } },
      { $project: {
        ...recoveryListProjection,
        targetUser: { $arrayElemAt: ['$targetDocs', 0] },
        requesterUser: { $arrayElemAt: ['$requesterDocs', 0] },
      } },
    ], { maxTimeMS: 5000, signal: AbortSignal.timeout(5000) }).toArray();
    const page = found.slice(0, limit);
    return {
      items: page.map(({ targetUser, requesterUser, ...rest }) => ({
        ...rest,
        ...(targetUser ? { userEmail: targetUser.email, userName: targetUser.name } : {}),
        ...(requesterUser ? { requestedByEmail: requesterUser.email } : {}),
      })),
      nextCursor: found.length > limit ? page.at(-1)!._id : null,
    };
  }

  async approveRecovery(principal: Principal, id: string) {
    return this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.auth.lock(principal, session, { permission: 'recovery:approve', fresh: true, mfa: true });
      const record = await this.db.collection('recovery_requests').findOne({ _id: id, status: 'pending', ...unexpired() }, { session });
      if (!record) throw new ApiError('not_found', 'Pending recovery request not found.', 404);
      if (!validRecoveryReview(record)) throw new ApiError('review_expired', 'The recovery review is no longer valid. Cancel and restart recovery.', 409);
      if ([record.requestedBy, record.userId, ...record.approvals].includes(principal.user._id)) throw new ApiError('independent_review', 'A different security administrator must review this request.', 403);
      const user = await this.lockRecoveryTarget(record.userId, session, record);
      const approvals = [...record.approvals, principal.user._id];
      const status = approvals.length === 2 ? 'approved' as const : 'pending' as const;
      await this.audit.record({ actor: principal.user._id, target: record.userId, action: 'recovery.reviewed', metadata: { count: approvals.length } }, session);
      if (status === 'approved') await this.outbox.notify(user.email, 'K-SSO recovery approved', 'Two security administrators approved your factor recovery. It cannot be completed for another 24 hours. Contact your administrator immediately to cancel an unexpected request.', session);
      const reviewed = await this.db.collection('recovery_requests').findOneAndUpdate({
        _id: id, status: 'pending', approvals: record.approvals,
        credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion, ...unexpired(record.expiresAt),
      }, [{ $set: { approvals: { $literal: approvals }, status, notBefore: { $add: ['$$NOW', recoveryDelayMs] } } }],
      { session, returnDocument: 'after', projection: { notBefore: 1 } });
      if (!reviewed) throw recoveryWindowClosed();
      this.checkRecoveryWindowBeforeCommit(session, record.expiresAt);
      return { id, status, notBefore: reviewed.notBefore, approvals };
    });
  }

  async cancelRecovery(principal: Principal, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'recovery:request', fresh: true, mfa: true });
      const result = await this.db.collection('recovery_requests').findOneAndUpdate({ _id: id, status: { $in: ['pending', 'approved'] } }, { $set: { status: 'cancelled' } }, { session, returnDocument: 'before' });
      if (!result) throw new ApiError('not_found', 'Pending recovery request not found.', 404);
      await this.audit.record({ actor: principal.user._id, target: result.userId, action: 'recovery.cancelled' }, session);
      return true;
    });
  }

  async completeRecovery(principal: Principal, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.auth.lock(principal, session, { permission: 'recovery:approve', fresh: true, mfa: true });
      const request = await this.db.collection('recovery_requests').findOne({ _id: id, ...eligibleForCompletion() }, { session });
      if (!request || !validRecoveryReview(request) || request.userId === principal.user._id) throw new ApiError('recovery_unavailable', 'Recovery has not completed its independent review and waiting period.', 409);
      for (const reviewer of request.approvals) {
        await this.users.active(reviewer, session);
        const reviewerRoles = await this.users.roles(reviewer, session);
        if (!reviewerRoles.includes('security_admin') && !reviewerRoles.includes('super_admin')) throw new ApiError('review_expired', 'A reviewer no longer has the required permission. Cancel and restart recovery.', 409);
      }
      const user = await this.lockRecoveryTarget(request.userId, session, request);
      await this.db.collection('password_credentials').deleteOne({ userId: user._id }, { session });
      await this.db.collection('mfa_factors').updateMany({ userId: user._id }, totpRevocationUpdate(), { session });
      await this.db.collection('webauthn_credentials').deleteMany({ userId: user._id }, { session });
      await this.db.collection('recovery_codes').deleteMany({ userId: user._id }, { session });
      await this.db.collection('users').updateOne({ _id: user._id }, {
        $inc: { credentialVersion: 1 },
        $set: { requireMfaEnrollment: true, recoveryEnrollmentRequiresPassword: true },
      }, { session });
      await this.revocations.account(user._id, 'reviewed_factor_recovery', session, principal.user._id);
      const recovered = await this.users.active(request.userId, session);
      await this.resets.issueForAccount(recovered, session, principal.user._id);
      await this.outbox.notify(user.email, 'K-SSO account recovery completed', 'Your previous factors and sessions were revoked. Set a new password using the separate reset link, then enroll a new authenticator. Contact your administrator if this recovery was unexpected.', session);
      await this.audit.record({ actor: principal.user._id, target: user._id, action: 'recovery.completed' }, session);
      const completed = await this.db.collection('recovery_requests').updateOne({
        _id: id, approvals: request.approvals, ...eligibleForCompletion(request.expiresAt),
        credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
      }, { $set: { status: 'completed' } }, { session });
      if (completed.modifiedCount !== 1) throw recoveryWindowClosed();
      this.checkRecoveryWindowBeforeCommit(session, request.expiresAt, request.notBefore);
      return true;
    });
  }

  async emergencyCompleteRecovery(principal: Principal, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      const actor = await this.auth.lock(principal, session, { permission: 'system:super_admin', fresh: true, mfa: true });
      await this.finishEmergencyRecoveryTx(actor.user._id, id, 'super_admin_emergency_override', session);
      return true;
    });
  }

  async executeEmergencyRecoveryAsSuperAdmin(actorUserId: string, id: string, reason: string): Promise<{ userEmail: string; userId: string }> {
    return this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.users.active(actorUserId, session);
      const actorRoles = await this.users.roles(actorUserId, session);
      if (!actorRoles.includes('super_admin')) {
        throw new ApiError('forbidden', 'Super administrator privileges are required.', 403);
      }
      return this.finishEmergencyRecoveryTx(actorUserId, id, reason, session);
    });
  }

  private async finishEmergencyRecoveryTx(
    actorUserId: string,
    id: string,
    reason: string,
    session: ClientSession,
  ): Promise<{ userEmail: string; userId: string }> {
    const request = await this.db.collection('recovery_requests').findOne(
      { _id: id, status: { $in: ['pending', 'approved'] }, ...unexpired() },
      { session },
    );
    if (!request) throw new ApiError('not_found', 'Pending or approved recovery request not found.', 404);
    if (request.userId === actorUserId) {
      throw new ApiError('independent_review', 'You cannot emergency-complete recovery for your own account.', 403);
    }
    const user = await this.lockRecoveryTarget(request.userId, session, request);
    await this.db.collection('password_credentials').deleteOne({ userId: user._id }, { session });
    await this.db.collection('mfa_factors').updateMany({ userId: user._id }, totpRevocationUpdate(), { session });
    await this.db.collection('webauthn_credentials').deleteMany({ userId: user._id }, { session });
    await this.db.collection('recovery_codes').deleteMany({ userId: user._id }, { session });
    await this.db.collection('users').updateOne(
      { _id: user._id },
      {
        $inc: { credentialVersion: 1 },
        $set: { requireMfaEnrollment: true, recoveryEnrollmentRequiresPassword: true },
      },
      { session },
    );
    await this.revocations.account(user._id, 'super_admin_emergency_recovery', session, actorUserId);
    const recovered = await this.users.active(request.userId, session);
    await this.resets.issueForAccount(recovered, session, actorUserId);
    await this.outbox.notify(
      user.email,
      'K-SSO emergency account recovery completed',
      'A super administrator completed emergency recovery for your account. Your previous factors and sessions were revoked. Set a new password using the separate reset link, then enroll a new authenticator.',
      session,
    );
    await this.audit.record(
      {
        actor: actorUserId,
        target: user._id,
        action: 'recovery.emergency_completed',
        metadata: { reason },
      },
      session,
    );
    const completed = await this.db.collection('recovery_requests').updateOne(
      { _id: id, status: { $in: ['pending', 'approved'] } },
      { $set: { status: 'completed', approvedBy: actorUserId } },
      { session },
    );
    if (completed.modifiedCount !== 1) throw recoveryWindowClosed();
    return { userEmail: user.email, userId: user._id };
  }

  listAudit(input: AuditQuery) { return readAuditPage(this.db, input); }
}
