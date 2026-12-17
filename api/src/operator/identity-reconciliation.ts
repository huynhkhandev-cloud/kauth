import type { ClientSession } from 'mongodb';
import type { Database } from '../database/database.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { sameManifestEmail, sameManifestRoles, type IdentityManifest } from './identity-manifest.js';
import { readManifestAccounts } from './identity-review.js';

export async function reconcileIdentityRows(db: Database, manifest: IdentityManifest, session: ClientSession) {
  const options = { session, maxTimeMS: 5000 };
  const identities = db.collection('external_identities');
  const subjects = new Set(manifest.rows.map((row) => row.oldSubject));
  const links = await identities.find({
    issuer: manifest.oldIssuer, subject: { $in: [...subjects] },
  }, { ...options, projection: { _id: 0, issuer: 1, subject: 1, userId: 1, manifestId: 1 } }).toArray();
  const exactLinks = links.filter((link) => link.issuer === manifest.oldIssuer && subjects.has(link.subject));
  const storedMappingCount = await identities.countDocuments({ manifestId: manifest.manifestId }, options);
  const expectedLinksInBatch = exactLinks.filter((link) => link.manifestId === manifest.manifestId).length;
  const unexpectedMappingCount = storedMappingCount - expectedLinksInBatch;

  const users = await readManifestAccounts(db, manifest, session);
  const bySource = new Map(exactLinks.map((link) => [link.subject, link]));
  const byId = new Map(users.map((user) => [user._id, user]));
  const differences = manifest.rows.flatMap((row, index) => {
    const issues: string[] = [];
    const link = bySource.get(row.oldSubject);
    if (!link) issues.push('mapping_missing');
    else {
      if (link.userId !== row.newUserId) issues.push('mapping_target_changed');
      if (link.manifestId !== manifest.manifestId) issues.push('mapping_batch_changed');
    }
    const user = byId.get(row.newUserId);
    if (!user) issues.push('account_missing');
    else {
      if (user.subject !== row.newSubject) issues.push('subject_changed');
      if (!sameManifestEmail(row, user)) issues.push('email_changed');
      if (!hasVerifiedEmail(user)) issues.push('email_unverified');
      if (user.status !== row.status) issues.push('status_changed');
      if (!sameManifestRoles(row, user.assignments)) issues.push('roles_changed');
    }
    return issues.length ? [{ index, issues }] : [];
  });
  return {
    matchesImport: differences.length === 0 && unexpectedMappingCount === 0,
    rowCount: manifest.rows.length, matchingRows: manifest.rows.length - differences.length,
    suspendedAtImport: manifest.rows.filter((row) => row.status === 'suspended').length,
    suspendedNow: users.filter((user) => user.status === 'suspended').length,
    storedMappingCount, unexpectedMappingCount, differences,
  };
}
