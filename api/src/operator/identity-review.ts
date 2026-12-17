import type { ClientSession } from 'mongodb';
import { mailboxSchema, normalizeEmail } from '../common/validation.js';
import { unexpired } from '../database/deadline.js';
import type { Database } from '../database/database.service.js';
import type { RoleAssignment, User } from '../database/entities.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { hasImportableIdentityText, sameManifestEmail, sameManifestRoles, type IdentityManifest, type ManifestRow } from './identity-manifest.js';

type ReviewedAccount = Pick<User, '_id' | 'subject' | 'email' | 'emailNormalized' | 'emailVerifiedAt' | 'status'> & {
  assignments: Pick<RoleAssignment, 'role' | 'scope'>[];
};

export interface RowReview { index: number; state: 'ready' | 'conflict'; reason?: string }

function repeatedValues(values: string[]): Set<string> {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return repeated;
}

export function readManifestAccounts(db: Database, manifest: IdentityManifest, session: ClientSession) {
  return db.collection('users').aggregate<ReviewedAccount>([
    { $match: { _id: { $in: manifest.rows.map((row) => row.newUserId) } } },
    { $project: { subject: 1, email: 1, emailNormalized: 1, emailVerifiedAt: 1, status: 1 } },
    { $lookup: {
      from: 'role_assignments', localField: '_id', foreignField: 'userId', as: 'assignments',
      // A valid account has at most four global roles. A fifth already proves a mismatch.
      pipeline: [{ $limit: 5 }, { $project: { _id: 0, role: 1, scope: 1 } }],
    } },
  ], { session, maxTimeMS: 5000 }).toArray();
}

export async function reviewIdentityRows(db: Database, manifest: IdentityManifest, session: ClientSession): Promise<RowReview[]> {
  const options = { session, maxTimeMS: 5000 };
  const subjects = manifest.rows.filter(hasImportableIdentityText).map((row) => row.oldSubject);
  const mapped = new Set(await db.collection('external_identities').distinct('subject', {
    issuer: manifest.oldIssuer, subject: { $in: subjects },
  }, options));
  const accounts = await readManifestAccounts(db, manifest, session);
  const byId = new Map(accounts.map((user) => [user._id, user]));
  const creations = manifest.rows.filter((row) => row.action === 'create');
  const users = db.collection('users');
  const emails = { $in: creations.map((row) => normalizeEmail(row.email)) };
  const occupiedSubjects = new Set(await users.distinct('subject', { subject: { $in: creations.map((row) => row.newSubject) } }, options));
  const occupiedEmails = new Set(await users.distinct('emailNormalized', { emailNormalized: emails }, options));
  const invitedEmails = new Set(await db.collection('invitations').distinct('emailNormalized', {
    emailNormalized: emails, status: 'pending', ...unexpired(),
  }, options));

  function conflict(row: ManifestRow, email: string): string | undefined {
    if (!hasImportableIdentityText(row)) return 'invalid_identity_text';
    if (!row.emailVerified) return 'email_verification_required';
    if (mapped.has(row.oldSubject)) return 'source_identity_already_mapped';
    const user = byId.get(row.newUserId);
    if (row.action === 'create') {
      if (!mailboxSchema.safeParse(row.email).success) return 'invalid_email_address';
      if (user || occupiedSubjects.has(row.newSubject)) return 'target_identity_exists';
      if (occupiedEmails.has(email)) return 'email_collision_requires_explicit_review';
      if (invitedEmails.has(email)) return 'pending_invitation_conflict';
    } else {
      if (!user || user.subject !== row.newSubject || !sameManifestEmail(row, user) || !hasVerifiedEmail(user) || user.status !== row.status) return 'reviewed_target_changed';
      if (!sameManifestRoles(row, user.assignments)) return 'reviewed_target_roles_changed';
    }
  }

  const normalizedEmails = manifest.rows.map((row) => normalizeEmail(row.email));
  const duplicateSources = repeatedValues(manifest.rows.map((row) => row.oldSubject));
  const duplicateTargets = repeatedValues(manifest.rows.map((row) => row.newUserId));
  const duplicateEmails = repeatedValues(normalizedEmails);
  return manifest.rows.map((row, index) => {
    const email = normalizedEmails[index];
    const duplicate = duplicateSources.has(row.oldSubject) || duplicateTargets.has(row.newUserId) || duplicateEmails.has(email);
    const reason = duplicate ? 'duplicate_source_target_or_email_in_batch' : conflict(row, email);
    return reason ? { index, state: 'conflict', reason } : { index, state: 'ready' };
  });
}
