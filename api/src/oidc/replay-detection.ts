import { createHash, randomUUID } from 'node:crypto';
import { errors, type AdapterPayload } from 'oidc-provider';
import type { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import type { KeyringService } from '../security/keyring.service.js';
import { isDuplicate } from '../common/errors.js';

export async function registerReplay(db: Database, keys: KeyringService, id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
  const invalidLifetime = () => new errors.InvalidGrant('The authorization lifetime is invalid.');
  if (expiresIn === undefined || !Number.isFinite(expiresIn) || expiresIn <= 0) throw invalidLifetime();
  if (payload.exp !== undefined && !Number.isFinite(payload.exp)) throw invalidLifetime();
  // The provider includes the absolute expiry of the assertion it checked.
  // For TTL-only callers, sample the primary once so retries preserve the original deadline.
  const expiresAt = new Date(payload.exp === undefined
    ? (await db.primaryTime()).getTime() + expiresIn * 1000
    : payload.exp * 1000);
  if (!Number.isFinite(expiresAt.getTime())) throw invalidLifetime();

  const kind = 'ReplayDetection';
  const digests = keys.digests('oidc:ReplayDetection', id);
  const objects = db.collection('oidc_objects');
  // The byte selects one of 256 shared write locks, independently of the active
  // HMAC key. Only keyed digests identify individual markers in storage.
  const bucket = createHash('sha256').update(id).digest().readUInt8(0);
  const register = () => db.transaction(async (session) => {
    const now = await db.lockState(`oidc-replay:${bucket}`, session);
    if (expiresAt <= now) throw invalidLifetime();

    const retained = await objects.find({ kind, idDigest: { $in: digests } }, {
      session, projection: { idDigest: 1, expiresAt: 1 },
    }).toArray();
    if (retained.some((row) => !(row.expiresAt instanceof Date && row.expiresAt.getTime() <= now.getTime()))) {
      throw new errors.InvalidGrant('Replay detected.');
    }

    // A previous writer may have left expired rows under several retained
    // keys. Replace the active-key row in place when it exists.
    const prior = retained.find((row) => row.idDigest === digests[0]) ?? retained[0];
    const documentId = prior?._id ?? randomUUID();
    const marker = {
      _id: documentId, kind, idDigest: digests[0], createdAt: now, expiresAt, purgeAt: expiresAt,
      payload: keys.seal(payload, `oidc:ReplayDetection:${documentId}`),
    };
    if (prior) {
      const replaced = await objects.replaceOne({ _id: prior._id, expiresAt: { $lte: now } }, marker, { session });
      if (replaced.modifiedCount !== 1) throw new errors.InvalidGrant('The replay marker changed.');
      const obsolete = retained.filter((row) => row._id !== prior._id);
      if (obsolete.length) await objects.deleteMany({ _id: { $in: obsolete.map((row) => row._id) } }, { session });
    } else {
      await objects.insertOne(marker, { session });
    }
    if (!await objects.findOne({ _id: documentId, ...unexpired() }, { session, projection: { _id: 1 } })) throw invalidLifetime();
    return true;
  });

  try { await register(); }
  catch (error) {
    // Re-read once on a new snapshot if a competing writer's unique insert
    // reaches this boundary without a driver retry label.
    if (!isDuplicate(error)) throw error;
    await register();
  }
}
