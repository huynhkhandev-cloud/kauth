import { z } from 'zod';
import { idSchema, paginationSchema } from '../common/validation.js';
import { encodeTimeIdCursor, parseTimeIdCursor } from './ledger.service.js';

export const financePageSchema = paginationSchema.extend({
  limit: z.coerce.number().int().min(1).max(100).default(100),
  id: idSchema.optional(),
  reference: idSchema.optional(),
  before: z.iso.datetime().optional(),
});
export type FinancePageQuery = z.infer<typeof financePageSchema>;

export function financeFilter(
  query: FinancePageQuery,
  codeField?: 'caseCode' | 'withdrawalCode',
  oldestFirst = false,
) {
  const cursor = query.cursor ? parseTimeIdCursor(query.cursor) : null;
  const op = oldestFirst ? '$gt' : '$lt';
  return {
    ...(query.id ? { _id: query.id } : {}),
    ...(query.before ? { createdAt: { $lt: new Date(query.before) } } : {}),
    ...(query.reference
      ? {
          $or: [
            { _id: query.reference },
            { billingAccountId: query.reference },
            ...(codeField ? [{ [codeField]: query.reference.toUpperCase() }] : []),
          ],
        }
      : {}),
    ...(cursor
      ? {
          $and: [
            {
              $or: [
                { createdAt: { [op]: cursor.createdAt } },
                { createdAt: cursor.createdAt, _id: { [op]: cursor.id } },
              ],
            },
          ],
        }
      : {}),
  };
}

export function financePage<T extends { createdAt: Date; _id: string }, R>(
  rows: T[],
  limit: number,
  serialize: (row: T) => R,
) {
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    items: page.map(serialize),
    nextCursor: rows.length > limit && last ? encodeTimeIdCursor(last.createdAt, last._id) : null,
  };
}
