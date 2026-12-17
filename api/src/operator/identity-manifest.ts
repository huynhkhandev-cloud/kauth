import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { emailSchema, normalizeEmail, unpairedSurrogate } from '../common/validation.js';
import { matchesAccountEmail } from '../users/email-verification.js';
import type { RoleAssignment, User } from '../database/entities.js';

const reference = z.string().trim().min(8).max(160).regex(/^[^\r\n]+$/);
export function hasImportableIdentityText(row: { oldSubject: string; name: string }): boolean {
  return !unpairedSurrogate.test(row.oldSubject) && !unpairedSurrogate.test(row.name);
}

const identity = z.object({
  oldSubject: z.string().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/),
  email: emailSchema,
  emailVerified: z.boolean(),
  name: z.string().trim().min(1).max(100),
  status: z.enum(['active', 'suspended']),
  roles: z.array(z.enum(['user', 'support', 'client_admin', 'security_admin', 'super_admin'])).min(1).max(5),
}).strict();

// Check the raw string before Zod's URL parser trims whitespace/tab/newline input.
// URL.search/hash also hide empty delimiters. The issuer must remain an exact key.
const issuer = z.string().max(2048).regex(/^[^\s\u0000-\u001f\u007f?#]+$/).pipe(z.url().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch { return false; }
}));

// The v1 schema below also authenticates historical receipts. Only new imports
// require an explicit authority and forward slashes in the original text.
export const importIssuer = issuer.refine((value) => /^https:\/\/[^/@\\]+(?:\/[^\\]*)?$/i.test(value) && !unpairedSurrogate.test(value));

export const identityPlanInput = z.object({
  oldIssuer: importIssuer,
  reviewReference: reference,
  identities: z.array(z.discriminatedUnion('action', [
    identity.extend({ action: z.literal('create') }),
    identity.extend({ action: z.literal('link_existing'), newUserId: z.uuid(), ownershipReference: reference }),
  ]).refine(hasImportableIdentityText)).min(1).max(50),
}).strict();

const target = { newUserId: z.uuid(), newSubject: z.uuid() };
export const identityManifestSchema = z.object({
  format: z.literal('ksso-identity-manifest-v1'),
  manifestId: z.uuid(),
  oldIssuer: issuer,
  reviewReference: reference,
  rows: z.array(z.discriminatedUnion('action', [
    identity.extend({ ...target, action: z.literal('create'), migrationState: z.literal('reset_and_enroll') }),
    identity.extend({ ...target, action: z.literal('link_existing'), ownershipReference: reference, migrationState: z.literal('link_reviewed') }),
  ])).min(1).max(50),
}).strict().refine((value) => value.rows.every((row) => row.newSubject === row.newUserId));

export type IdentityManifest = z.infer<typeof identityManifestSchema>;
export type ManifestRow = IdentityManifest['rows'][number];

export function sameManifestEmail(row: ManifestRow, user: Pick<User, 'email' | 'emailNormalized'>): boolean {
  return matchesAccountEmail(user, normalizeEmail(row.email));
}

export function sameManifestRoles(row: ManifestRow, assignments: Pick<RoleAssignment, 'role' | 'scope'>[]): boolean {
  const expected = new Set(['user', ...row.roles]);
  return assignments.length === expected.size && assignments.every(({ scope }) => scope === 'global')
    && [...expected].every((role) => assignments.some((assignment) => assignment.role === role));
}

export function createIdentityManifest(input: z.infer<typeof identityPlanInput>): IdentityManifest {
  return identityManifestSchema.parse({
    format: 'ksso-identity-manifest-v1', manifestId: randomUUID(), oldIssuer: input.oldIssuer, reviewReference: input.reviewReference,
    rows: input.identities.map((row) => {
      const id = row.action === 'create' ? randomUUID() : row.newUserId;
      return { ...row, roles: [...new Set(['user', ...row.roles])].sort(), newUserId: id, newSubject: id, migrationState: row.action === 'create' ? 'reset_and_enroll' : 'link_reviewed' };
    }),
  });
}

export function manifestChecksum(manifest: IdentityManifest): string {
  // Hash the complete strict-schema projection, including explicit targets and review references.
  return createHash('sha256').update(JSON.stringify(identityManifestSchema.parse(manifest))).digest('hex');
}
