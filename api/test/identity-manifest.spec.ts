import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createIdentityManifest, identityManifestSchema, identityPlanInput, manifestChecksum, type IdentityManifest } from '../src/operator/identity-manifest.js';

const existingId = '11111111-1111-4111-8111-111111111111';
const createdId = '22222222-2222-4222-8222-222222222222';
const manifestId = '33333333-3333-4333-8333-333333333333';
const oldIssuer = 'https://old-issuer.example.test/';
const row = () => ({ action: 'create' as const, oldSubject: 'auth0|synthetic-user', email: 'person@example.test', emailVerified: true, name: 'Synthetic person', status: 'active' as const, roles: ['user'] });
const plan = () => ({ oldIssuer, reviewReference: 'SYNTHETIC-IMPORT-REVIEW', identities: [row()] });
function manifest(): IdentityManifest {
  return identityManifestSchema.parse({
    format: 'ksso-identity-manifest-v1', manifestId, oldIssuer, reviewReference: 'SYNTHETIC-IMPORT-REVIEW',
    rows: [{ ...row(), newUserId: createdId, newSubject: createdId, migrationState: 'reset_and_enroll' }],
  });
}

describe('reviewed identity manifest projection and checksum', () => {
  it('assigns separate immutable UUID targets, preserves explicit link targets and normalizes approved roles', () => {
    const input = identityPlanInput.parse({ ...plan(), identities: [
      { ...row(), roles: ['security_admin', 'security_admin'] },
      { ...row(), action: 'link_existing', oldSubject: 'auth0|linked-person', email: 'linked@example.test', newUserId: existingId, ownershipReference: 'SYNTHETIC-OWNERSHIP' },
    ] });
    const result = createIdentityManifest(input);
    expect(z.uuid().safeParse(result.manifestId).success).toBe(true);
    expect(z.uuid().safeParse(result.rows[0].newUserId).success).toBe(true);
    expect(result.rows[0].newUserId).not.toBe(existingId);
    expect(result.rows[0]).toMatchObject({ newSubject: result.rows[0].newUserId, migrationState: 'reset_and_enroll', roles: ['security_admin', 'user'] });
    expect(result.rows[1]).toMatchObject({ newUserId: existingId, newSubject: existingId, migrationState: 'link_reviewed', ownershipReference: 'SYNTHETIC-OWNERSHIP' });
    expect(input.identities[0].roles).toEqual(['security_admin', 'security_admin']);
    expect(manifestChecksum(result)).toBe(manifestChecksum(JSON.parse(JSON.stringify(result)) as IdentityManifest));
  });

  it('hashes schema-projected values independent of JSON key order and formatting', () => {
    const value = manifest();
    const reordered = Object.fromEntries(Object.entries(value).reverse()) as IdentityManifest;
    expect(manifestChecksum(reordered)).toBe(manifestChecksum(value));
    expect(manifestChecksum({ ...value, reviewReference: `  ${value.reviewReference}  ` })).toBe(manifestChecksum(value));
    expect(manifestChecksum(value)).toMatch(/^[a-f0-9]{64}$/);
  });

  const changes: Array<[string, (value: IdentityManifest) => void]> = [
    ['manifest ID', (value) => { value.manifestId = existingId; }],
    ['source issuer', (value) => { value.oldIssuer = 'https://another-issuer.example.test/'; }],
    ['review reference', (value) => { value.reviewReference = 'SYNTHETIC-SECOND-REVIEW'; }],
    ['source subject', (value) => { value.rows[0].oldSubject = 'auth0|another-person'; }],
    ['email', (value) => { value.rows[0].email = 'another@example.test'; }],
    ['verified status', (value) => { value.rows[0].emailVerified = false; }],
    ['name', (value) => { value.rows[0].name = 'Changed name'; }],
    ['suspension', (value) => { value.rows[0].status = 'suspended'; }],
    ['roles', (value) => { value.rows[0].roles = ['user', 'support']; }],
    ['target', (value) => { value.rows[0].newUserId = existingId; value.rows[0].newSubject = existingId; }],
  ];
  it.each(changes)('changes the checksum when the reviewed %s changes', (_name, change) => {
    const value = manifest(); const initial = manifestChecksum(value); change(value);
    expect(manifestChecksum(value)).not.toBe(initial);
  });

  it.each([
    'http://old-issuer.example.test/', 'not-a-url',
    'https://name:password@old-issuer.example.test/',
    'https://old-issuer.example.test/?query=value', 'https://old-issuer.example.test/?',
    'https://old-issuer.example.test/#fragment', 'https://old-issuer.example.test/#',
    ' https://old-issuer.example.test/', 'https://old-issuer.example.test/\n',
    '\u00a0https://old-issuer.example.test/', 'https://old-issuer.example.test/with space',
    'https://old-issuer.example.test/with\ttab',
  ])('rejects an inexact or unsupported source issuer: %j', (source) => {
    expect(identityPlanInput.safeParse({ ...plan(), oldIssuer: source }).success).toBe(false);
    expect(identityManifestSchema.safeParse({ ...manifest(), oldIssuer: source }).success).toBe(false);
  });

  it.each([
    'https:old-issuer.example.test', 'https:/old-issuer.example.test/', 'https:///old-issuer.example.test/',
    'https://old-issuer.example.test\\tenant', 'https://@old-issuer.example.test/',
  ])('requires an explicit HTTPS authority in new plans (case %#)', (source) => {
    expect(identityPlanInput.safeParse({ ...plan(), oldIssuer: source }).success).toBe(false);
  });

  it.each(['https://old-issuer.example.test', 'https://old-issuer.example.test:8443/tenant/@group/'])(
    'preserves the exact issuer in the plan (case %#)', (source) => {
      const input = identityPlanInput.parse({ ...plan(), oldIssuer: source });
      expect(createIdentityManifest(input).oldIssuer).toBe(source);
    },
  );

  it('accepts exactly fifty rows and refuses an empty or oversized batch', () => {
    const identities = Array.from({ length: 50 }, (_, index) => ({ ...row(), oldSubject: `auth0|person-${index}`, email: `person-${index}@example.test` }));
    expect(identityPlanInput.safeParse({ ...plan(), identities }).success).toBe(true);
    expect(identityPlanInput.safeParse({ ...plan(), identities: [] }).success).toBe(false);
    expect(identityPlanInput.safeParse({ ...plan(), identities: [...identities, row()] }).success).toBe(false);
    const value = manifest();
    expect(identityManifestSchema.safeParse({ ...value, rows: Array.from({ length: 51 }, () => ({ ...value.rows[0] })) }).success).toBe(false);
  });

  it('requires issuer, subject and name text that survives UTF-8 storage for new plans', () => {
    for (const invalid of ['\uD800', '\uDFFF']) {
      expect(identityPlanInput.safeParse({ ...plan(), oldIssuer: oldIssuer + invalid }).success).toBe(false);
      for (const field of ['oldSubject', 'name'] as const) {
        expect(identityPlanInput.safeParse({ ...plan(), identities: [{ ...row(), [field]: 'a' + invalid }] }).success).toBe(false);
      }
    }
    const exact = '🪷e\u0301\uFFFD';
    const input = identityPlanInput.parse({ ...plan(), oldIssuer: oldIssuer + exact, identities: [{ ...row(), oldSubject: exact, name: exact }] });
    const output = createIdentityManifest(input);
    expect(output.oldIssuer).toBe(oldIssuer + exact);
    expect(output.rows[0]).toMatchObject({ oldSubject: exact, name: exact });
  });

  it.each(['password', 'passwordHash', 'totpSecret', 'refreshToken', 'clientSecret'])('refuses undeclared credential field %s', (field) => {
    expect(identityPlanInput.safeParse({ ...plan(), identities: [{ ...row(), [field]: 'synthetic-forbidden-input' }] }).success).toBe(false);
    const value = manifest();
    expect(identityManifestSchema.safeParse({ ...value, rows: [{ ...value.rows[0], [field]: 'synthetic-forbidden-input' }] }).success).toBe(false);
  });

  it('requires explicit link ownership and action-specific migration state', () => {
    expect(identityPlanInput.safeParse({ ...plan(), identities: [{ ...row(), action: 'link_existing', newUserId: existingId }] }).success).toBe(false);
    expect(identityPlanInput.safeParse({ ...plan(), identities: [{ ...row(), action: 'link_existing', ownershipReference: 'SYNTHETIC-OWNERSHIP' }] }).success).toBe(false);
    const value = manifest();
    expect(identityManifestSchema.safeParse({ ...value, rows: [{ ...value.rows[0], newSubject: existingId }] }).success).toBe(false);
    expect(identityManifestSchema.safeParse({ ...value, rows: [{ ...value.rows[0], migrationState: 'link_reviewed' }] }).success).toBe(false);
    expect(identityManifestSchema.safeParse({ ...value, unexpected: 'synthetic' }).success).toBe(false);
    expect(() => manifestChecksum({ ...value, rows: [{ ...value.rows[0], newSubject: existingId }] })).toThrow();
  });
});
