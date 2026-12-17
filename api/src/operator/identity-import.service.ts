import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { normalizeEmail } from '../common/validation.js';
import type { IdentityImportManifest, RoleAssignment, User } from '../database/entities.js';
import { protectedInput } from './protected-input.js';
import { createIdentityManifest, identityPlanInput, identityManifestSchema, importIssuer, manifestChecksum, type IdentityManifest } from './identity-manifest.js';
import { reconcileIdentityRows } from './identity-reconciliation.js';
import { reviewIdentityRows, type RowReview } from './identity-review.js';

const targetIssuer = z.string().refine((value) => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return value === `${url.origin}/oidc` && (url.protocol === 'https:' || (loopback && url.protocol === 'http:'));
});

const historyPayload = z.union([
  z.object({ manifest: identityManifestSchema, newIssuer: targetIssuer, appliedAt: z.iso.datetime() }).strict(),
  identityManifestSchema, // Older releases stored the reviewed manifest alone.
]);

@Injectable()
export class IdentityImportService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings, private readonly audit: AuditService) {}

  plan(path: string | undefined): IdentityManifest { return createIdentityManifest(protectedInput(path, identityPlanInput)); }

  private read(path: string | undefined): IdentityManifest {
    const manifest = protectedInput(path, identityManifestSchema);
    // Google runtime federation uses its own ownership proof; imported mappings must not bypass it.
    const source = new URL(manifest.oldIssuer);
    if (source.origin === new URL(this.settings.issuer).origin || source.hostname === 'accounts.google.com') throw new ApiError('migration_source', 'Use a distinct reviewed source issuer; Google mappings must use the Google linking flow.');
    return manifest;
  }

  private async assertUnusedBatchId(manifestId: string, session: ClientSession): Promise<void> {
    const lookup = { session, maxTimeMS: 5000, projection: { _id: 1 } };
    const mapping = await this.db.collection('external_identities').findOne({ manifestId }, lookup);
    if (mapping || await this.db.collection('audit_events').findOne({
      actor: 'operator:cli', action: 'operator.identity_manifest_applied', outcome: 'success', target: manifestId, ...retained,
    }, lookup)) {
      throw new ApiError('manifest_integrity', 'The batch has a mapping or a successful import event but its receipt is missing. Review the batch history.', 409);
    }
  }

  private async requiredReceipt(manifestId: string, session: ClientSession): Promise<IdentityImportManifest> {
    const stored = await this.db.collection('identity_import_manifests').findOne({ _id: manifestId }, { session });
    if (stored) return stored;
    await this.assertUnusedBatchId(manifestId, session);
    throw new ApiError('not_found', 'Applied manifest not found.', 404);
  }

  private async review(manifest: IdentityManifest, session: ClientSession) {
    const checksum = manifestChecksum(manifest);
    const applied = await this.db.collection('identity_import_manifests').findOne({ _id: manifest.manifestId }, { session });
    if (applied) {
      const history = this.readHistory(applied);
      if (applied.checksum !== checksum) throw new ApiError('manifest_conflict', 'This manifest ID was already applied with different contents.', 409);
      if (history.newIssuer !== undefined && history.newIssuer !== this.settings.issuer) {
        throw new ApiError('manifest_issuer_conflict', 'This manifest was applied under a different K-SSO issuer.', 409);
      }
      return { manifestId: manifest.manifestId, checksum, state: 'already_applied' as const, ready: true, rowCount: manifest.rows.length, rows: [] as RowReview[] };
    }
    if (!importIssuer.safeParse(manifest.oldIssuer).success) {
      throw new ApiError('migration_source', 'Use the exact HTTPS issuer from the source provider metadata. Check the hostname, URL separators and Unicode encoding.');
    }
    await this.assertUnusedBatchId(manifest.manifestId, session);
    const rows = await reviewIdentityRows(this.db, manifest, session);
    return { manifestId: manifest.manifestId, checksum, state: 'reviewed' as const, ready: rows.every((row) => row.state === 'ready'), rowCount: rows.length, rows };
  }

  async check(path: string | undefined) {
    const manifest = this.read(path);
    return this.db.transaction((session) => this.review(manifest, session));
  }

  async apply(path: string | undefined, expectedChecksum: string | undefined) {
    const manifest = this.read(path); const checksum = manifestChecksum(manifest);
    if (!expectedChecksum || !/^[a-f0-9]{64}$/.test(expectedChecksum) || !this.keys.equal(checksum, expectedChecksum)) throw new ApiError('manifest_confirmation', 'Pass --manifest-sha256 with the checksum from migration:check for this exact reviewed manifest.');
    try {
      return await this.db.transaction(async (session) => {
        // Serialize imports with invitations, role/suspension changes and duplicate batch attempts.
        await this.db.serializeAdministration(session);
        const review = await this.review(manifest, session);
        if (review.state === 'already_applied') return { manifestId: manifest.manifestId, checksum, applied: false, rowCount: manifest.rows.length };
        if (!review.ready) throw new ApiError('manifest_conflicts', 'The manifest contains conflicts. Run migration:check and resolve each flagged row; no rows were imported.', 409);
        const appliedAt = await this.db.primaryTime(session);
        await this.applyRows(manifest, appliedAt, session);
        const receipt = { manifest, newIssuer: this.settings.issuer, appliedAt: appliedAt.toISOString() };
        await this.db.collection('identity_import_manifests').insertOne({ _id: manifest.manifestId, checksum, oldIssuer: manifest.oldIssuer, rowCount: manifest.rows.length, appliedAt, payload: this.keys.seal(receipt, `identity-import:${manifest.manifestId}`) }, { session });
        const event = this.audit.prepare({
          actor: 'operator:cli', target: manifest.manifestId, action: 'operator.identity_manifest_applied',
          metadata: { manifestId: manifest.manifestId, count: manifest.rows.length },
        }, appliedAt);
        await this.audit.append(event, session);
        return { manifestId: manifest.manifestId, checksum, applied: true, rowCount: manifest.rows.length };
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ApiError('manifest_conflict', 'Identity data changed concurrently. No partial batch was committed; re-run migration:check.', 409);
      throw error;
    }
  }

  private async applyRows(manifest: IdentityManifest, now: Date, session: ClientSession) {
    const accounts: User[] = [];
    const roles: RoleAssignment[] = [];
    for (const row of manifest.rows) {
      if (row.action !== 'create') continue;
      accounts.push({
        _id: row.newUserId, subject: row.newSubject, email: row.email.trim(), emailNormalized: normalizeEmail(row.email),
        emailVerifiedAt: now, name: row.name, status: row.status, requireMfaEnrollment: true,
        credentialVersion: 1, sessionVersion: 1, createdAt: now, updatedAt: now,
      });
      for (const role of new Set(['user' as const, ...row.roles])) {
        roles.push({ _id: randomUUID(), userId: row.newUserId, role, scope: 'global', assignedBy: 'operator:identity-import', createdAt: now });
      }
    }

    const users = this.db.collection('users');
    if (accounts.length) {
      await users.insertMany(accounts, { session });
      await this.db.collection('role_assignments').insertMany(roles, { session });
    }
    const linked = manifest.rows.filter((row) => row.action === 'link_existing');
    if (linked.length) {
      // Touch every reviewed account so concurrent changes force a new review on retry.
      const guarded = await users.bulkWrite(linked.map((row) => ({
        updateOne: {
          filter: { _id: row.newUserId, subject: row.newSubject, status: row.status, emailNormalized: normalizeEmail(row.email) },
          update: { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } },
        },
      })), { session });
      if (guarded.modifiedCount !== linked.length) throw new ApiError('manifest_conflict', 'The reviewed account changed. Re-run migration:check.', 409);
    }
    await this.db.collection('external_identities').insertMany(manifest.rows.map((row) => ({
      _id: randomUUID(), issuer: manifest.oldIssuer, subject: row.oldSubject, userId: row.newUserId,
      manifestId: manifest.manifestId, createdAt: now,
    })), { session });
  }

  private readHistory(stored: IdentityImportManifest) {
    try {
      const payload = historyPayload.parse(this.keys.open<unknown>(stored.payload, `identity-import:${stored._id}`));
      const manifest = 'manifest' in payload ? payload.manifest : payload;
      if (manifest.manifestId !== stored._id || manifest.oldIssuer !== stored.oldIssuer || manifest.rows.length !== stored.rowCount
        || !(stored.appliedAt instanceof Date) || !Number.isFinite(stored.appliedAt.getTime())
        || !this.keys.equal(manifestChecksum(manifest), stored.checksum)) throw new Error();
      if ('manifest' in payload) {
        if (payload.appliedAt !== stored.appliedAt.toISOString() || new URL(payload.newIssuer).origin === new URL(manifest.oldIssuer).origin) throw new Error();
        return { manifest, newIssuer: payload.newIssuer };
      }
      return { manifest, newIssuer: undefined };
    } catch { throw new ApiError('manifest_integrity', 'The stored manifest failed its integrity check.'); }
  }

  private originalIssuer(oldIssuer: string, recordedIssuer?: string, legacyIssuer?: string) {
    if (recordedIssuer === undefined) {
      const supplied = targetIssuer.safeParse(legacyIssuer);
      if (!supplied.success || new URL(supplied.data).origin === new URL(oldIssuer).origin) {
        throw new ApiError('manifest_issuer_required', 'This legacy import requires --legacy-issuer with the original K-SSO issuer from the cutover records.');
      }
      return supplied.data;
    }
    if (legacyIssuer !== undefined && legacyIssuer !== recordedIssuer) {
      throw new ApiError('manifest_issuer_conflict', 'The supplied issuer differs from the issuer recorded at import.', 409);
    }
    return recordedIssuer;
  }

  async reconcile(path: string | undefined, legacyIssuer?: string) {
    const reviewed = this.read(path);
    const checksum = manifestChecksum(reviewed);
    return this.db.transaction(async (session) => {
      const stored = await this.requiredReceipt(reviewed.manifestId, session);
      const history = this.readHistory(stored);
      if (stored.checksum !== checksum) throw new ApiError('manifest_conflict', 'The reviewed manifest differs from the applied manifest.', 409);
      const issuer = this.originalIssuer(reviewed.oldIssuer, history.newIssuer, legacyIssuer);
      if (issuer !== this.settings.issuer) throw new ApiError('manifest_issuer_conflict', 'The configured K-SSO issuer differs from the issuer at import.', 409);
      const comparison = await reconcileIdentityRows(this.db, reviewed, session);
      const checkedAt = await this.db.primaryTime(session);
      return { manifestId: reviewed.manifestId, checksum, checkedAt, ...comparison };
    });
  }

  async export(manifestId: string | undefined, legacyIssuer?: string) {
    if (!manifestId || !z.uuid().safeParse(manifestId).success) throw new ApiError('manifest_id', '--manifest-id must identify an applied manifest.');
    const stored = await this.db.transaction((session) => this.requiredReceipt(manifestId, session));
    const history = this.readHistory(stored);
    const manifest = history.manifest;
    const newIssuer = this.originalIssuer(manifest.oldIssuer, history.newIssuer, legacyIssuer);
    return { format: 'ksso-identity-mapping-v1', manifestId, checksum: stored.checksum, appliedAt: stored.appliedAt, newIssuer, mappings: manifest.rows.map((row) => ({ oldIssuer: manifest.oldIssuer, oldSubject: row.oldSubject, newUserId: row.newUserId, newSubject: row.newSubject, statusAtImport: row.status, migrationState: row.migrationState })) };
  }
}
