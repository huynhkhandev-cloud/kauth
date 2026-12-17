import { mailboxSchema } from '../common/validation.js';
import type { User } from '../database/entities.js';

export function hasVerifiedEmail(user: Pick<User, 'emailVerifiedAt'>): boolean {
  return user.emailVerifiedAt instanceof Date && Number.isFinite(user.emailVerifiedAt.getTime());
}

/** Compare both stored fields with an already normalized account identifier. */
export function matchesAccountEmail(user: Pick<User, 'email' | 'emailNormalized'>, normalized: string): boolean {
  return user.emailNormalized === normalized && typeof user.email === 'string' && user.email.trim().toLowerCase() === normalized;
}

export function hasAccountMailbox(user: Pick<User, 'email' | 'emailNormalized'>): boolean {
  const mailbox = mailboxSchema.safeParse(user.email);
  return mailbox.success && mailbox.data.toLowerCase() === user.emailNormalized;
}

export function hasVerifiedMailbox(user: Pick<User, 'email' | 'emailNormalized' | 'emailVerifiedAt'>): boolean {
  return hasVerifiedEmail(user) && hasAccountMailbox(user);
}

// A BSON date can exceed the JavaScript Date range. Mongo field comparisons
// also match elements of arrays, while account verification requires one date.
const maxDateMs = 8_640_000_000_000_000;
export const verifiedEmailFilter = {
  emailVerifiedAt: { $gte: new Date(-maxDateMs), $lte: new Date(maxDateMs), $not: { $type: 'array' as const } },
};
