import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { KeyringService, type Sealed } from '../security/keyring.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import type { Collections } from '../database/entities.js';
import { Settings } from '../config/settings.js';
import { readProtectedFile } from '../security/protected-file.js';
import { parseSymmetricKeys, type SymmetricKeyDocument } from '../security/symmetric-keys.js';

interface ProtectedRecord { _id: string; kind?: string; [name: string]: unknown }
interface Target { collection: keyof Collections; field: string; context: (record: ProtectedRecord) => string }
const sealed = z.object({ v: z.literal(1), kid: z.string(), iv: z.string(), ciphertext: z.string(), tag: z.string() }).strict();
const targets: Target[] = [
  { collection: 'mfa_factors', field: 'secret', context: (row) => `totp:${row._id}` },
  { collection: 'client_policies', field: 'metadata', context: (row) => `client:${row._id}` },
  { collection: 'portal_sessions', field: 'tokens', context: (row) => `portal:${row._id}` },
  { collection: 'portal_login_transactions', field: 'data', context: (row) => `portal-login:${row._id}` },
  { collection: 'google_login_transactions', field: 'data', context: (row) => `google:${row._id}` },
  { collection: 'browser_bindings', field: 'csrf', context: (row) => `browser:${row._id}` },
  { collection: 'action_tokens', field: 'payload', context: (row) => `action:${row._id}` },
  { collection: 'webauthn_challenges', field: 'challenge', context: (row) => `webauthn:${row._id}` },
  { collection: 'oidc_objects', field: 'payload', context: (row) => `oidc:${row.kind}:${row._id}` },
  { collection: 'mail_outbox', field: 'payload', context: (row) => `mail:${row._id}` },
  { collection: 'identity_import_manifests', field: 'payload', context: (row) => `identity-import:${row._id}` },
];
const lookupFields: Array<{ collection: keyof Collections; fields: string[] }> = [
  { collection: 'recovery_codes', fields: ['digest'] }, { collection: 'action_tokens', fields: ['digest'] },
  { collection: 'invitations', fields: ['digest'] }, { collection: 'browser_bindings', fields: ['digest'] },
  { collection: 'portal_sessions', fields: ['digest', 'browserDigest'] },
  { collection: 'portal_login_transactions', fields: ['digest', 'browserDigest'] },
  { collection: 'google_login_transactions', fields: ['digest', 'browserDigest', 'completionDigest'] },
  { collection: 'authentication_transactions', fields: ['uidDigest', 'browserDigest'] },
  { collection: 'oidc_objects', fields: ['idDigest', 'grantIdDigest', 'uidDigest', 'userCodeDigest'] },
  { collection: 'revoked_grants', fields: ['grantIdDigest'] },
  { collection: 'rate_limit_buckets', fields: ['tracker'] },
  { collection: 'webauthn_challenges', fields: ['digest', 'binding'] },
  { collection: 'mfa_factors', fields: ['enrollmentBinding'] },
];

@Injectable()
export class ReencryptionService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly audit: AuditService, private readonly settings: Settings) {}

  async retirementCandidate(kind: 'encryption' | 'lookup', kid: string | undefined, backupsReviewed: boolean, replicasStopped: boolean) {
    if (!backupsReviewed || !replicasStopped) throw new ApiError('key_retirement_confirmation', 'Confirm --backups-reviewed and --replicas-stopped after checking backup requirements and stopping all runtime writers.');
    const references = await this.references(kid);
    const active = kind === 'encryption' ? this.keys.activeEncryptionKid : this.keys.activeLookupKid;
    if (kid === active || references[kind].some((entry) => entry.count > 0)) throw new ApiError('key_still_required', 'The key is active or still referenced by stored data. Keep it available.', 409);
    const path = this.settings.get(kind === 'encryption' ? 'KSSO_ENCRYPTION_KEYS_FILE' : 'KSSO_LOOKUP_KEYS_FILE');
    const changed = () => new ApiError('keyring_changed', 'The keyring changed or does not contain the selected key. Reload and review it.', 409);
    let ring: SymmetricKeyDocument;
    try { ring = parseSymmetricKeys(JSON.parse(readProtectedFile(path))); }
    catch { throw changed(); }
    // IDs alone cannot detect replaced key bytes or a missing retained version.
    if (!this.keys.matchesSymmetricKeys(kind, ring) || !Object.hasOwn(ring.keys, kid!)) throw changed();
    const keys = { ...ring.keys }; delete keys[kid!];
    const result = parseSymmetricKeys({ active, keys });
    await this.audit.record({ actor: 'operator:cli', target: kid, action: 'operator.key_retirement_prepared', metadata: { reason: kind } });
    return result;
  }

  async references(kid: string | undefined) {
    if (!kid || !/^[A-Za-z0-9_-]{1,64}$/.test(kid)) throw new ApiError('key_id', '--kid must be a valid key identifier.');
    const encryption: Array<{ collection: string; count: number }> = [];
    for (const target of targets) encryption.push({ collection: target.collection, count: await this.db.connection.db!.collection(target.collection).countDocuments({ [`${target.field}.kid`]: kid }) });
    const lookup: Array<{ collection: string; count: number }> = [];
    const prefix = new RegExp(`^${kid}\\.`); // kid is restricted above; no regexp metacharacters are accepted.
    for (const target of lookupFields) lookup.push({ collection: target.collection, count: await this.db.connection.db!.collection(target.collection).countDocuments({ $or: target.fields.map((field) => ({ [field]: prefix })) }) });
    return { kid, activeEncryptionKid: this.keys.activeEncryptionKid, activeLookupKid: this.keys.activeLookupKid, encryption, lookup, backupAndReplicaReviewRequired: true };
  }

  async batch(size: string | undefined, collectionName?: string) {
    const limit = size === undefined ? 50 : Number(size);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new ApiError('batch_size', '--batch-size must be between 1 and 100.');
    const selected = collectionName ? targets.filter((target) => target.collection === collectionName) : targets;
    if (!selected.length) throw new ApiError('collection', '--collection is not a supported encrypted collection.');
    let inspected = 0; let changed = 0;
    for (const target of selected) {
      if (inspected >= limit) break;
      const collection = this.db.connection.db!.collection<ProtectedRecord>(target.collection);
      const filter = { [target.field]: { $exists: true }, [`${target.field}.kid`]: { $ne: this.keys.activeEncryptionKid } };
      const rows = await collection.find(filter).sort({ _id: 1 }).limit(limit - inspected).toArray();
      for (const candidate of rows) {
        inspected++;
        const rewritten = await this.db.transaction(async (session) => {
          const current = await collection.findOne({ _id: candidate._id, ...filter }, { session });
          if (!current) return false;
          const envelope: Sealed = sealed.parse(current[target.field]);
          const context = target.context(current);
          const plaintext = this.keys.open<unknown>(envelope, context);
          const replacement = this.keys.seal(plaintext, context);
          const saved = await collection.updateOne({ _id: current._id, [target.field]: current[target.field] }, { $set: { [target.field]: replacement } }, { session });
          if (!saved.modifiedCount) return false;
          await this.audit.record({ actor: 'operator:cli', target: current._id, action: 'operator.encryption_rewrapped', metadata: { reason: target.collection, version: 1 } }, session);
          return true;
        });
        if (rewritten) changed++;
      }
    }
    // Repeat safely: records already on the active key are not selected again.
    return { activeEncryptionKid: this.keys.activeEncryptionKid, inspected, changed, batchLimit: limit, repeatUntilNoCandidates: true };
  }
}
