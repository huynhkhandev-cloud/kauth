import { randomUUID } from 'node:crypto';
import type { Db } from 'mongodb';
import type { KeyringService } from '../../src/security/keyring.service.js';

export interface RestoreFixtureRecord { _id: string; [field: string]: unknown }

/**
 * Synthetic snapshot rows for restore mutations, indexes and preservation checks.
 * These are phase-focused records, not issued sessions/tokens or verified factors.
 * This helper is called only after an integration suite owns its test database.
 */
export async function seedRestoreRecords(db: Db, keys: KeyringService) {
  const now = new Date(); const future = new Date(Date.now() + 86400000);
  const userId = 'restore-user-a'; const clientId = 'restore-client';
  const seal = (purpose: string) => keys.seal({ synthetic: purpose }, purpose);
  const rows: Record<string, RestoreFixtureRecord[]> = {
    users: ['a', 'b', 'c'].map((suffix, index) => ({
      _id: `restore-user-${suffix}`, subject: `restore-subject-${suffix}`, email: `${suffix}@example.test`, emailNormalized: `${suffix}@example.test`,
      name: `Restore ${suffix}`, status: index === 1 ? 'suspended' : 'active', emailVerifiedAt: now,
      credentialVersion: 4, sessionVersion: 7, createdAt: now, updatedAt: now,
      ...(suffix === 'c' ? { requireMfaEnrollment: true } : {}),
    })),
    password_credentials: [{ _id: 'restore-password', userId, hash: 'synthetic-preserved-hash', changedAt: now }],
    role_assignments: [{ _id: 'restore-role', userId, role: 'security_admin', scope: 'global', assignedBy: 'operator:fixture', createdAt: now }],
    client_policies: [{ _id: 'restore-policy', clientId, name: 'Synthetic client', status: 'active', scopes: ['openid'], requireMfa: true,
      consent: 'explicit', version: 3, metadata: seal('client:restore-policy'), createdAt: now, updatedAt: now }],
    oidc_objects: ['Grant', 'RefreshToken', 'Session'].map((kind) => ({
      _id: `restore-oidc-${kind}`, kind, idDigest: keys.digest(`oidc:${kind}`, randomUUID()), accountId: userId, accountVersion: 7,
      clientId, clientVersion: 3, payload: seal(`oidc:${kind}:restore-oidc-${kind}`), createdAt: now, expiresAt: future, purgeAt: future,
    })),
    portal_sessions: [{ _id: 'restore-portal', userId, digest: keys.digest('portal', randomUUID()), browserDigest: 'restore-browser-digest',
      amr: ['pwd', 'otp', 'mfa'], acr: 'urn:k-sso:acr:mfa', authTime: Math.floor(Date.now() / 1000), kind: 'full',
      credentialVersion: 4, sessionVersion: 7, grantIds: ['restore-grant'], csrfDigest: '', userAgent: 'Synthetic restore',
      createdAt: now, lastSeenAt: now, expiresAt: future, purgeAt: future }],
    authentication_transactions: [{ _id: 'restore-interaction', uidDigest: keys.digest('interaction', randomUUID()), browserDigest: 'restore-browser-digest',
      userId, credentialVersion: 4, sessionVersion: 7, clientId, policyVersion: 3, contextHash: 'synthetic', stage: 'mfa', attempts: 0, version: 6,
      createdAt: now, expiresAt: future, purgeAt: future }],
    action_tokens: [{ _id: 'restore-action', digest: keys.digest('action', randomUUID()), purpose: 'password_reset', userId,
      credentialVersion: 4, sessionVersion: 7, createdAt: now, expiresAt: future, purgeAt: future }],
    invitations: ['pending', 'accepted', 'revoked'].map((status) => ({
      _id: `restore-invitation-${status}`, digest: keys.digest('invitation', randomUUID()), email: `${status}@example.test`, emailNormalized: `${status}@example.test`,
      name: 'Synthetic invitation', roles: ['user'], invitedBy: userId, status, createdAt: now, expiresAt: future, purgeAt: future,
    })),
    portal_login_transactions: [{ _id: 'restore-portal-login', digest: keys.digest('portal-state', randomUUID()), browserDigest: 'restore-browser-digest',
      data: seal('portal-login:restore-portal-login'), returnPath: '/internal', stepUp: false, expiresAt: future, purgeAt: future }],
    google_login_transactions: [{ _id: 'restore-google-login', digest: keys.digest('google-state', randomUUID()), browserDigest: 'restore-browser-digest',
      purpose: 'login', status: 'verified', data: seal('google:restore-google-login'), userId, credentialVersion: 4, sessionVersion: 7, expiresAt: future, purgeAt: future }],
    webauthn_challenges: [{ _id: 'restore-challenge', digest: keys.digest('webauthn', randomUUID()), userId, purpose: 'authenticate',
      data: seal('webauthn:restore-challenge'), createdAt: now, expiresAt: future, purgeAt: future }],
    mail_outbox: ['pending', 'processing', 'sent', 'dead'].map((status) => ({
      _id: `restore-mail-${status}`, eventId: `restore-mail-${status}`, type: 'security_notification', status, attempts: 1,
      payload: seal(`mail:restore-mail-${status}`), createdAt: now, nextAttemptAt: now, purgeAt: future,
      ...(status === 'processing' ? { leaseOwner: 'synthetic-old-worker', leaseUntil: future } : {}),
    })),
    mfa_factors: ['active', 'pending', 'revoked'].map((status) => ({
      _id: `restore-totp-${status}`, userId, type: 'totp', status, lastAcceptedStep: 123, createdAt: now, updatedAt: now,
      ...(status !== 'revoked' ? { secret: seal(`totp:restore-totp-${status}`), enrollmentBinding: 'synthetic-old-binding', expiresAt: future } : {}),
    })),
    webauthn_credentials: [{ _id: 'restore-security-key', userId, credentialId: 'synthetic-credential', publicKey: 'synthetic-public-key',
      counter: 12, transports: ['internal'], deviceType: 'singleDevice', backedUp: false, name: 'Synthetic key', createdAt: now }],
    recovery_codes: ['a', 'b', 'c'].map((suffix) => ({
      _id: `restore-recovery-code-${suffix}`, userId, setId: 'synthetic-set', digest: keys.digest('recovery', randomUUID()), createdAt: now,
    })),
    browser_bindings: ['a', 'b', 'c'].map((suffix) => ({
      _id: `restore-browser-${suffix}`, digest: suffix === 'a' ? 'restore-browser-digest' : `restore-browser-digest-${suffix}`,
      csrf: seal(`browser:restore-browser-${suffix}`), createdAt: now, expiresAt: future, purgeAt: future,
    })),
    recovery_requests: ['pending', 'approved', 'completed', 'cancelled'].map((status) => ({
      _id: `restore-review-${status}`, userId, status, requestedBy: 'synthetic-support', evidenceReference: 'SYNTHETIC-CASE', approvals: [],
      credentialVersion: 4, sessionVersion: 7, createdAt: now, updatedAt: now, expiresAt: future, purgeAt: future,
    })),
    external_identities: [{ _id: 'restore-identity', issuer: 'https://old.example.test', subject: 'synthetic-subject', userId, manifestId: 'restore-manifest', createdAt: now }],
    identity_import_manifests: [{ _id: 'restore-manifest', checksum: 'synthetic-checksum', oldIssuer: 'https://old.example.test', rowCount: 1,
      appliedAt: now, payload: seal('identity-manifest:restore-manifest') }],
  };
  for (const [collection, documents] of Object.entries(rows)) await db.collection<RestoreFixtureRecord>(collection).insertMany(documents);
  return rows;
}
