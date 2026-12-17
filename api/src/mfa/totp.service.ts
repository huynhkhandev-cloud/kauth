import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Secret } from 'otpauth';
import type { ClientSession, Filter } from 'mongodb';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, invalidCredentials } from '../common/errors.js';
import type { User, TotpFactor } from '../database/entities.js';
import { totpRevocationUpdate } from './totp-lifecycle.js';
import { authenticator, matchTotpStep, totpPeriodMs } from './totp-profile.js';

const maxConfirmationFailures = 5;
const invalidEnrollment = () => new ApiError('invalid_enrollment', 'Start authenticator enrollment again.', 410);

@Injectable()
export class TotpService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly audit: AuditService, private readonly limits: RateLimitService) {}

  async active(userId: string, session?: ClientSession): Promise<TotpFactor | null> {
    return this.db.collection('mfa_factors').findOne({ userId, type: 'totp', status: 'active' }, { session });
  }

  async enroll(user: User, binding: string, transaction?: ClientSession): Promise<{ factorId: string; secret: string; uri: string }> {
    const factorId = randomUUID(); const secret = new Secret({ size: 20 }).base32;
    const sealed = this.keys.seal(secret, `totp:${factorId}`);
    const persist = async (session: ClientSession) => {
      const now = await this.db.primaryTime(session);
      const factor: TotpFactor = { _id: factorId, userId: user._id, type: 'totp', status: 'pending', secret: sealed, enrollmentBinding: binding, confirmationFailures: 0, lastAcceptedStep: -1, createdAt: now, updatedAt: now, expiresAt: new Date(now.getTime() + 600000) };
      await this.db.collection('mfa_factors').updateMany({ userId: user._id, status: 'pending', enrollmentBinding: binding }, totpRevocationUpdate(now), { session });
      await this.db.collection('mfa_factors').insertOne(factor, { session });
      await this.audit.record({ actor: user._id, target: factorId, action: 'mfa.enrollment_started' }, session);
      return true;
    };
    if (transaction) await persist(transaction); else await this.db.transaction(persist);
    return { factorId, secret, uri: authenticator(secret, user.email).toString() };
  }

  private proofFactor(filter: Filter<TotpFactor>, session?: ClientSession) {
    return this.db.collection('mfa_factors').findOne<Pick<TotpFactor, '_id' | 'secret' | 'createdAt' | 'expiresAt' | 'confirmationFailures'> & { now: Date }>(filter, {
      session, projection: { _id: 1, secret: 1, createdAt: 1, expiresAt: 1, confirmationFailures: 1, now: '$$NOW' },
    });
  }

  private matchedStep(factor: Pick<TotpFactor, '_id' | 'secret'> & { now: Date }, code: string): number | null {
    if (!/^\d{6}$/.test(code) || !factor.secret) return null;
    return matchTotpStep(this.keys.open<string>(factor.secret, `totp:${factor._id}`), code, factor.now.getTime());
  }

  private liveStep(step: number) {
    // A matched step is acceptable while the primary is on that step or either neighbour.
    return { $expr: { $and: [
      { $gte: ['$$NOW', new Date((step - 1) * totpPeriodMs)] }, { $lt: ['$$NOW', new Date((step + 2) * totpPeriodMs)] },
    ] } };
  }

  async verify(userId: string, code: string): Promise<Date> {
    const factor = await this.proofFactor({ userId, type: 'totp', status: 'active' });
    if (!factor?.secret) throw invalidCredentials();
    const step = this.matchedStep(factor, code);
    if (step === null) throw invalidCredentials();
    const accepted = await this.db.collection('mfa_factors').findOneAndUpdate({
      _id: factor._id, status: 'active', secret: factor.secret, lastAcceptedStep: { $lt: step }, ...this.liveStep(step),
    }, { $set: { lastAcceptedStep: step }, $currentDate: { updatedAt: true } }, { returnDocument: 'after', projection: { updatedAt: 1 } });
    if (!accepted) throw invalidCredentials();
    return accepted.updatedAt;
  }

  async confirm(userId: string, factorId: string, binding: string, code: string, replace: boolean, session: ClientSession): Promise<Date | false> {
    const enrollment = { _id: factorId, userId, status: 'pending' as const, enrollmentBinding: binding };
    const factor = await this.proofFactor({ ...enrollment, ...unexpired() }, session);
    const enrollmentDeadline = factor?.expiresAt;
    if (!factor?.secret || !enrollmentDeadline) throw invalidEnrollment();
    const step = this.matchedStep(factor, code);
    // Interaction-bound enrollments already charge an attempt on the sign-in transaction.
    if (replace) {
      const failures = factor.confirmationFailures ?? await this.limits.legacyEnrollmentAttempts(userId, factorId, factor.createdAt, factor.now, session);
      if (failures === undefined || !Number.isSafeInteger(failures) || failures < 0 || failures >= maxConfirmationFailures) throw invalidEnrollment();
      if (step === null) {
        const result = await this.db.collection('mfa_factors').updateOne({
          ...enrollment, confirmationFailures: factor.confirmationFailures ?? { $exists: false }, ...unexpired(factor.expiresAt),
        }, failures + 1 === maxConfirmationFailures ? totpRevocationUpdate(factor.now) : { $set: { confirmationFailures: failures + 1 } }, { session });
        if (!result.modifiedCount) throw invalidEnrollment();
        return false;
      }
    }
    if (step === null) throw invalidCredentials();
    const existing = await this.active(userId, session);
    if (existing && !replace) throw new ApiError('factor_exists', 'An authenticator is already enrolled.', 409);
    const pending = {
      ...enrollment, secret: factor.secret,
      expiresAt: enrollmentDeadline, $expr: { $gt: ['$expiresAt', '$$NOW'] }, lastAcceptedStep: { $lt: step },
    };
    let target: Filter<TotpFactor> = { ...pending, $and: [this.liveStep(step)] };
    let secret = factor.secret;
    if (existing) {
      // Keep the active unique-index entry and bind the replacement secret to its ID.
      secret = this.keys.seal(this.keys.open<string>(factor.secret, `totp:${factorId}`), `totp:${existing._id}`);
      target = { _id: existing._id, userId, status: 'active', ...this.liveStep(step) };
    }
    const activated = await this.db.collection('mfa_factors').findOneAndUpdate(target, {
      $set: { status: 'active', secret, lastAcceptedStep: step }, $currentDate: { updatedAt: true },
      $unset: { expiresAt: '', enrollmentBinding: '', confirmationFailures: '' },
    }, { session, returnDocument: 'after', projection: { updatedAt: 1 } });
    if (!activated) throw invalidCredentials();
    await this.audit.record({ actor: userId, target: existing?._id ?? factorId, action: existing ? 'mfa.factor_replaced' : 'mfa.factor_enrolled' }, session);
    if (existing) {
      // The pending enrollment must still be live after staging the replacement and audit.
      const consumed = await this.db.collection('mfa_factors').updateOne(pending, totpRevocationUpdate(activated.updatedAt), { session });
      if (!consumed.modifiedCount) throw invalidEnrollment();
    }
    // The caller still has to store recovery codes, revoke sessions and queue notifications.
    this.db.checkCommitTime(session, (now) => {
      if (now >= enrollmentDeadline) throw invalidEnrollment();
    });
    return activated.updatedAt;
  }
}
