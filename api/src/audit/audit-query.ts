import type { Filter, Sort } from 'mongodb';
import { z } from 'zod';
import { ApiError } from '../common/errors.js';
import { idSchema, paginationSchema } from '../common/validation.js';
import type { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import type { AuditEvent } from '../database/entities.js';
import { RESTORE_REVIEW_REFERENCE_MAX } from '../database/restore-state.js';

const metadataValue = z.union([z.string().max(128), z.number(), z.boolean()]);
const metadataSchema = z.object({
  reason: z.union([z.string().max(RESTORE_REVIEW_REFERENCE_MAX), z.number(), z.boolean()]),
  clientId: metadataValue, method: metadataValue, role: metadataValue, count: metadataValue,
  version: metadataValue, manifestId: metadataValue, invitationId: metadataValue,
  orgId: metadataValue, billingAccountId: metadataValue, orderId: metadataValue,
  refundId: metadataValue, withdrawalId: metadataValue, bucket: metadataValue,
  planCode: metadataValue, settingsVersion: metadataValue, caseId: metadataValue,
  movementId: metadataValue, connectorId: metadataValue, amountVnd: metadataValue,
  status: metadataValue, campaignId: metadataValue, couponCode: metadataValue,
  connectionId: metadataValue, revision: metadataValue,
}).partial().strict();
const metadataKeys = metadataSchema.keyof().options;

export function auditMetadata(input: unknown, action: string): AuditEvent['metadata'] {
  const metadata: AuditEvent['metadata'] = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return metadata;
  for (const key of metadataKeys) {
    if (!Object.hasOwn(input, key)) continue;
    const value: unknown = (input as Record<string, unknown>)[key];
    if (typeof value === 'string') {
      const limit = key === 'reason' && action === 'operator.restore_reconciled' ? RESTORE_REVIEW_REFERENCE_MAX : 128;
      metadata[key] = value.slice(0, limit).replace(/[\p{Cc}\u2028\u2029]/gu, '');
    }
    else if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) metadata[key] = value;
  }
  return metadata;
}

const action = z.string().min(1).max(100).regex(/^[a-z0-9_.]+$/);
const timestamp = z.iso.datetime({ precision: 3 });
const uuid = z.uuid();

// Input is a UTC ISO timestamp. Date.parse drops fractional digits after milliseconds.
function submillisecondDigits(value: string): string {
  const point = value.indexOf('.');
  return point === -1 ? '' : value.slice(point + 4, -1);
}

function orderedWindow(from?: string, to?: string): boolean {
  if (!from || !to) return true;
  const start = Date.parse(from);
  const end = Date.parse(to);
  if (start !== end) return start < end;
  const left = submillisecondDigits(from);
  const right = submillisecondDigits(to);
  const width = Math.max(left.length, right.length);
  return left.padEnd(width, '0') <= right.padEnd(width, '0');
}

export const auditCursor = z.string().max(128).refine((value) => {
  if (uuid.safeParse(value).success) return true;
  const parts = value.split('|');
  return parts.length === 2 && timestamp.safeParse(parts[0]).success && uuid.safeParse(parts[1]).success;
});

export const auditQuery = paginationSchema.extend({
  limit: z.union([z.number(), z.string().regex(/^\d{1,3}$/).transform(Number)]).pipe(z.number().int().min(1).max(100)).default(25),
  actor: idSchema.optional(), action: action.optional(), cursor: auditCursor.optional(),
  from: z.iso.datetime().optional(), to: z.iso.datetime().optional(),
}).refine(({ from, to }) => orderedWindow(from, to));
export type AuditQuery = z.output<typeof auditQuery>;

const eventSchema = z.object({
  _id: uuid, eventId: uuid, at: timestamp, actor: idSchema, target: z.union([idSchema, z.literal('')]),
  action, outcome: z.enum(['success', 'failure']), requestId: idSchema.optional(),
  metadata: metadataSchema,
});
export type PublicAuditEvent = z.output<typeof eventSchema>;
export const auditPageSchema = z.object({
  items: z.array(eventSchema).max(100),
  nextCursor: z.string().nullable(),
});

const projection = {
  _id: 1, eventId: 1, at: 1, actor: 1, target: 1, action: 1, outcome: 1, requestId: 1,
  ...Object.fromEntries(metadataKeys.map((key) => [`metadata.${key}`, 1])),
};

export async function readAuditPage(db: Database, input: AuditQuery): Promise<z.output<typeof auditPageSchema>> {
  const filter: Filter<AuditEvent> = { ...retained };
  if (input.actor) filter.actor = input.actor;
  if (input.action) filter.action = input.action;
  if (input.from || input.to) {
    const bounds: { $gte?: Date; $lte?: Date } = {};
    if (input.from) {
      const start = Date.parse(input.from);
      // BSON dates are whole milliseconds. Round the inclusive lower bound up.
      bounds.$gte = new Date(/[1-9]/.test(submillisecondDigits(input.from)) ? start + 1 : start);
    }
    if (input.to) bounds.$lte = new Date(input.to);
    filter.at = bounds;
  }
  let sort: Sort = { at: -1, _id: -1 };
  const legacyCursor = input.cursor !== undefined && !input.cursor.includes('|');
  if (input.cursor) {
    if (legacyCursor) {
      // Finish pages begun by the original UUID-ascending API in their original order.
      filter._id = { $gt: input.cursor };
      sort = { _id: 1 };
    } else {
      const [time, id] = input.cursor.split('|');
      const at = new Date(time);
      filter.$or = [{ at: { $lt: at } }, { at, _id: { $lt: id } }];
    }
  }
  const rows = await db.collection('audit_events').find(filter, {
    projection, readConcern: { level: 'majority' }, maxTimeMS: 5000, signal: AbortSignal.timeout(5000),
  }).sort(sort).limit(input.limit + 1).toArray();
  const items = rows.slice(0, input.limit).map((row) => {
    const result = eventSchema.safeParse({
      ...row, at: row.at instanceof Date && Number.isFinite(row.at.getTime()) ? row.at.toISOString() : undefined,
      requestId: row.requestId ?? undefined, metadata: auditMetadata(row.metadata, row.action),
    });
    if (!result.success) throw new ApiError('audit_integrity', 'The audit record could not be exported or displayed.', 503);
    return result.data;
  });
  const last = items.at(-1);
  const nextCursor = rows.length > input.limit && last ? (legacyCursor ? last._id : `${last.at}|${last._id}`) : null;
  return { items, nextCursor };
}
