import type { ClientSession, Db } from 'mongodb';
import { z } from 'zod';
import { StartupError } from '../common/startup-error.js';

export const RESTORE_STATE_ID = 'restore-invalidation';
// Preserve phase order while an operation is in progress; append new phases through a reviewed upgrade.
export const RESTORE_PHASES = [
  'users', 'client_policies', 'oidc_objects', 'portal_sessions', 'authentication_transactions',
  'action_tokens', 'invitations', 'portal_login_transactions', 'google_login_transactions',
  'webauthn_challenges', 'mail_outbox', 'mfa_factors', 'webauthn_credentials',
  'recovery_codes', 'browser_bindings', 'recovery_requests',
] as const;
export type RestorePhase = typeof RESTORE_PHASES[number];
export const factorPolicySchema = z.enum(['reenroll', 'preserve-verified']);
export const RESTORE_REVIEW_REFERENCE_MAX = 160;
const storedReviewReference = z.string().min(8).max(RESTORE_REVIEW_REFERENCE_MAX).regex(/^[^\r\n]+$/).regex(/\S/);
// Keep checkpoints created by older releases readable. New evidence must survive BSON and audit serialization exactly.
export const restoreReviewReference = storedReviewReference.refine((value) => !/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(value));
const restoreStateSchema = z.object({
  _id: z.literal(RESTORE_STATE_ID), format: z.literal(1), version: z.number().int().positive(),
  operationId: z.uuid(), status: z.enum(['invalidating', 'reconciling', 'complete']),
  factorPolicy: factorPolicySchema, phase: z.number().int().min(0).max(RESTORE_PHASES.length),
  afterId: z.string().min(1).optional(), processed: z.record(z.string(), z.number().int().nonnegative()),
  startedAt: z.date(), updatedAt: z.date(), completedAt: z.date().optional(),
  reviewReference: storedReviewReference.optional(),
}).strict().superRefine((value, ctx) => {
  const currentPhase = RESTORE_PHASES[value.phase];
  if ((value.status === 'invalidating') !== Boolean(currentPhase)) ctx.addIssue({ code: 'custom', message: 'Invalid restore phase.' });

  // The batch writer records every finished phase, including an empty one.
  // Only a partially processed current phase can also have a count and cursor.
  const recordedPhases = RESTORE_PHASES.slice(0, value.phase);
  if (value.afterId !== undefined) {
    if (!currentPhase || !(value.processed[currentPhase] > 0)) ctx.addIssue({ code: 'custom', message: 'Invalid restore cursor.' });
    if (currentPhase) recordedPhases.push(currentPhase);
  }
  if (Object.keys(value.processed).length !== recordedPhases.length || recordedPhases.some(phase => !Object.hasOwn(value.processed, phase))) {
    ctx.addIssue({ code: 'custom', message: 'Restore phase counts do not match the checkpoint.' });
  }
  if (value.factorPolicy === 'preserve-verified' && value.processed.webauthn_credentials > 0) {
    ctx.addIssue({ code: 'custom', message: 'The preserved credential phase must be skipped.' });
  }
  const complete = value.status === 'complete';
  if (complete !== (value.completedAt !== undefined) || complete !== (value.reviewReference !== undefined)) {
    ctx.addIssue({ code: 'custom', message: 'Reconciliation evidence does not match the restore status.' });
  }
});
export type RestoreState = z.infer<typeof restoreStateSchema>;

export async function readRestoreState(db: Db, session?: ClientSession, signal?: AbortSignal): Promise<RestoreState | null> {
  const state = await db.collection<RestoreState>('system_state').findOne({ _id: RESTORE_STATE_ID }, {
    signal, readPreference: 'primary', ...(session ? { session } : { readConcern: { level: 'majority' } }),
  });
  if (!state) return null;
  const parsed = restoreStateSchema.safeParse(state);
  if (!parsed.success) throw new StartupError('restore_state_invalid', 'The restore maintenance record is invalid. Keep traffic and workers stopped and review operator recovery state.');
  return parsed.data;
}

export async function assertRuntimeAvailable(db: Db, session?: ClientSession, signal?: AbortSignal): Promise<void> {
  const state = await readRestoreState(db, session, signal);
  if (state && state.status !== 'complete') throw new StartupError('restore_reconciliation_required', 'Restore maintenance is active. Complete bounded invalidation and reviewed reconciliation through the operator before reopening traffic.');
}
