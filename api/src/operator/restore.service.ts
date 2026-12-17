import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Db, Filter, UpdateFilter } from 'mongodb';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { factorPolicySchema, readRestoreState, RESTORE_PHASES, RESTORE_STATE_ID, restoreReviewReference, type RestorePhase, type RestoreState } from '../database/restore-state.js';
import { totpRevocationUpdate } from '../mfa/totp-lifecycle.js';

interface RestoreRecord { _id: string; sessionVersion?: number; credentialVersion?: number; version?: number; status?: string }
interface PhaseAction { filter?: Filter<RestoreRecord>; update?: UpdateFilter<RestoreRecord>; remove?: boolean; skip?: boolean }

function recordInvalidation(field: 'destroyedAt' | 'revokedAt' | 'consumedAt', now: Date): PhaseAction {
  // An existing BSON date records the original event. Repair absent or malformed markers.
  return { filter: { $expr: { $ne: [{ $type: '$' + field }, 'date'] } }, update: { $set: { [field]: now } } };
}

function phaseAction(phase: RestorePhase, state: RestoreState, now: Date): PhaseAction {
  switch (phase) {
    case 'users': return { update: { $inc: { sessionVersion: 1, credentialVersion: 1 }, $set: { updatedAt: now, ...(state.factorPolicy === 'reenroll' ? { requireMfaEnrollment: true } : {}) } } };
    case 'client_policies': return { update: { $inc: { version: 1 }, $set: { updatedAt: now } } };
    case 'oidc_objects': return recordInvalidation('destroyedAt', now);
    case 'portal_sessions': return recordInvalidation('revokedAt', now);
    case 'authentication_transactions': return { update: { $set: { stage: 'aborted' }, $inc: { version: 1 } } };
    case 'action_tokens': case 'portal_login_transactions': case 'webauthn_challenges': return recordInvalidation('consumedAt', now);
    case 'invitations': return { filter: { status: 'pending' }, update: { $set: { status: 'revoked' } } };
    case 'google_login_transactions': return { update: { $set: { status: 'consumed' } } };
    case 'mail_outbox': return { filter: { status: { $in: ['pending', 'processing'] } }, update: { $set: { status: 'dead' }, $unset: { leaseOwner: '', leaseUntil: '' } } };
    case 'mfa_factors': return { filter: { status: { $in: state.factorPolicy === 'reenroll' ? ['pending', 'active'] : ['pending'] } }, update: totpRevocationUpdate(now) };
    case 'webauthn_credentials': return state.factorPolicy === 'reenroll' ? { remove: true } : { skip: true };
    case 'recovery_codes': case 'browser_bindings': return { remove: true };
    case 'recovery_requests': return { filter: { status: { $in: ['pending', 'approved'] } }, update: { $set: { status: 'cancelled' } } };
  }
}

function describeRestore(state: RestoreState) {
  return {
    operationId: state.operationId, status: state.status, factorPolicy: state.factorPolicy,
    phase: RESTORE_PHASES[state.phase] ?? null, completedPhases: state.phase, totalPhases: RESTORE_PHASES.length,
    processed: state.processed, trafficBlocked: state.status !== 'complete', startedAt: state.startedAt,
    updatedAt: state.updatedAt, completedAt: state.completedAt, reviewReference: state.reviewReference,
  };
}

export async function readRestoreStatus(db: Db) {
  const state = await readRestoreState(db);
  return state ? describeRestore(state) : { status: 'not_started', trafficBlocked: false };
}

@Injectable()
export class RestoreService {
  constructor(private readonly db: Database, private readonly audit: AuditService) {}

  private offline(confirmed: boolean): void {
    if (!confirmed) throw new ApiError('restore_offline_required', 'Stop and drain every API replica, worker, and other writer, then pass --replicas-stopped.');
  }

  status() { return readRestoreStatus(this.db.connection.db!); }

  async start(policy: string | undefined, replicasStopped: boolean, factorsReviewed: boolean) {
    this.offline(replicasStopped);
    const parsed = factorPolicySchema.safeParse(policy);
    if (!parsed.success) throw new ApiError('restore_factor_policy', 'Choose --factor-policy reenroll or preserve-verified.');
    if (parsed.data === 'preserve-verified' && !factorsReviewed) throw new ApiError('restore_factor_review', 'Preserving factors requires verified key, enrollment, revocation, and counter integrity; pass --factors-reviewed only after that review.');
    const operationId = randomUUID();
    return this.db.transaction(async (session) => {
      const now = await this.db.lockState('administration', session);
      const previous = await readRestoreState(this.db.connection.db!, session);
      if (previous && previous.status !== 'complete') throw new ApiError('restore_in_progress', 'A restore operation is already active. Use auth:restore-status and resume its operation ID.', 409);
      const state: RestoreState = { _id: RESTORE_STATE_ID, format: 1, version: (previous?.version ?? 0) + 1, operationId, status: 'invalidating', factorPolicy: parsed.data, phase: 0, processed: {}, startedAt: now, updatedAt: now };
      await this.db.connection.db!.collection<RestoreState>('system_state').replaceOne({ _id: RESTORE_STATE_ID }, state, { upsert: true, session });
      await this.audit.append(this.audit.prepare({ actor: 'operator:cli', target: operationId, action: 'operator.restore_started', metadata: { reason: parsed.data } }, now), session);
      return describeRestore(state);
    });
  }

  private async current(operationId: string | undefined, session: ClientSession): Promise<RestoreState> {
    if (!z.uuid().safeParse(operationId).success) throw new ApiError('restore_operation', 'Supply the operation ID returned by auth:restore-start.');
    const state = await readRestoreState(this.db.connection.db!, session);
    if (!state || state.operationId !== operationId) throw new ApiError('restore_operation', 'The operation ID does not match current restore state.', 409);
    return state;
  }

  async batch(operationId: string | undefined, size: string | undefined, replicasStopped: boolean) {
    this.offline(replicasStopped);
    const limit = size === undefined ? 100 : Number(size);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) throw new ApiError('batch_size', '--batch-size must be between 1 and 500.');
    return this.db.transaction(async (session) => {
      const now = await this.db.lockState('administration', session);
      const state = await this.current(operationId, session);
      if (state.status !== 'invalidating') return { ...describeRestore(state), processedThisBatch: 0 };
      const phase = RESTORE_PHASES[state.phase];
      const action = phaseAction(phase, state, now);
      const collection = this.db.connection.db!.collection<RestoreRecord>(phase);
      // Walk the _id index in bounded pages, including already-invalidated rows. Filtering by
      // status before pagination could require scanning an unbounded number of skipped records.
      const filter: Filter<RestoreRecord> = state.afterId ? { _id: { $ne: state.afterId } } : {};
      const cursor = collection.find(filter, { session, projection: { _id: 1 } }).sort({ _id: 1 }).hint({ _id: 1 }).limit(limit);
      // An index lower bound also visits unexpected BSON ID types instead of silently skipping
      // them through a string-only $gt comparison. The cursor ID itself is excluded above.
      if (state.afterId) cursor.min({ _id: state.afterId });
      const rows = action.skip ? [] : await cursor.toArray();
      if (rows.some((row) => typeof row._id !== 'string' || row._id.length === 0)) throw new ApiError('restore_identifier', 'Restore found an empty or non-string record identifier. Keep maintenance active and review imported records.');
      if (rows.length) {
        const ids = { ...action.filter, _id: { $in: rows.map((row) => row._id) } };
        if (action.remove) await collection.deleteMany(ids, { session });
        else if (action.update) await collection.updateMany(ids, action.update, { session });
        else throw new ApiError('restore_phase', 'The restore phase has no invalidation action.');
      }
      const finishedPhase = rows.length < limit;
      const next: RestoreState = { ...state, version: state.version + 1, updatedAt: now, phase: state.phase + (finishedPhase ? 1 : 0), processed: { ...state.processed, [phase]: (state.processed[phase] ?? 0) + rows.length } };
      if (finishedPhase) delete next.afterId; else next.afterId = rows[rows.length - 1]._id;
      if (next.phase === RESTORE_PHASES.length) next.status = 'reconciling';
      const saved = await this.db.connection.db!.collection<RestoreState>('system_state').replaceOne({ _id: RESTORE_STATE_ID, version: state.version }, next, { session });
      if (!saved.modifiedCount) throw new ApiError('restore_conflict', 'Restore progress changed. Reload its status and continue.', 409);
      await this.audit.append(this.audit.prepare({
        actor: 'operator:cli', target: state.operationId, action: 'operator.restore_batch',
        metadata: { reason: phase, count: rows.length, version: next.version },
      }, now), session);
      return { ...describeRestore(next), processedThisBatch: rows.length };
    });
  }

  async complete(operationId: string | undefined, replicasStopped: boolean, reconciliationReviewed: boolean, factorsReviewed: boolean, reference: string | undefined) {
    this.offline(replicasStopped);
    const reviewRequired = () => new ApiError('restore_review_required', 'Complete account/client/credential reconciliation and factor-integrity review, then supply --reconciliation-reviewed --factors-reviewed --review-reference ID.');
    if (!reconciliationReviewed || !factorsReviewed || !reference) throw reviewRequired();
    return this.db.transaction(async (session) => {
      const now = await this.db.lockState('administration', session);
      const state = await this.current(operationId, session);
      if (state.status === 'complete') {
        if (reference !== state.reviewReference) throw new ApiError('restore_review_conflict', 'This operation was completed with a different review reference. Check auth:restore-status.', 409);
        return describeRestore(state);
      }
      const review = restoreReviewReference.safeParse(reference);
      if (!review.success) throw reviewRequired();
      if (state.status !== 'reconciling') throw new ApiError('restore_incomplete', 'Finish every invalidation phase before completing reconciliation.', 409);
      const next: RestoreState = { ...state, version: state.version + 1, status: 'complete', updatedAt: now, completedAt: now, reviewReference: review.data };
      const saved = await this.db.connection.db!.collection<RestoreState>('system_state').replaceOne({ _id: RESTORE_STATE_ID, version: state.version }, next, { session });
      if (!saved.modifiedCount) throw new ApiError('restore_conflict', 'Restore progress changed. Reload its status and continue.', 409);
      await this.audit.append(this.audit.prepare({
        actor: 'operator:cli', target: state.operationId, action: 'operator.restore_reconciled',
        metadata: { reason: review.data, count: state.processed.users ?? 0 },
      }, now), session);
      return describeRestore(next);
    });
  }
}
