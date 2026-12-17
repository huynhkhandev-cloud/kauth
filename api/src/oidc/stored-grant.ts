import type { ClientSession, Filter } from 'mongodb';
import type { AdapterPayload, Grant } from 'oidc-provider';
import type { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import type { OidcObject } from '../database/entities.js';
import type { KeyringService } from '../security/keyring.service.js';

type GrantOwner = Pick<OidcObject, 'accountId' | 'accountVersion' | 'clientId' | 'clientVersion'>;
export type GrantBinding = GrantOwner & Pick<OidcObject, 'expiresAt'>;
type StoredGrant = GrantBinding & Pick<OidcObject, '_id' | 'payload'> & { asOf: Date };
type StoredGrantPayload = AdapterPayload & Pick<Grant, 'openid' | 'rejected'>;

export function matchesGrantOwner(row: GrantOwner, payload: AdapterPayload): boolean {
  return Boolean(payload.accountId && payload.clientId && row.accountId === payload.accountId && row.clientId === payload.clientId
    && row.accountVersion !== undefined && row.clientVersion !== undefined);
}

export function grantDenialDigests(keys: KeyringService, id?: string, storedDigest?: string): string[] {
  if (id) return keys.digests('grant', id);
  return storedDigest ? [storedDigest] : [];
}

/** Older writers could persist a database deadline later than the grant's own expiry. */
export function grantExpiry(expiresAt: Date | undefined, payload: AdapterPayload): Date {
  if (!(expiresAt instanceof Date)) return new Date(0);
  if (payload.exp === undefined) return expiresAt;
  if (!Number.isFinite(payload.exp)) return new Date(0);
  return new Date(Math.min(expiresAt.getTime(), payload.exp * 1000));
}

export function liveGrantFilter(keys: KeyringService, id: string, binding?: GrantBinding): Filter<OidcObject> {
  return {
    kind: 'Grant', idDigest: { $in: keys.digests('oidc:Grant', id) }, destroyedAt: { $exists: false },
    ...(binding && {
      accountId: binding.accountId, accountVersion: binding.accountVersion,
      clientId: binding.clientId, clientVersion: binding.clientVersion,
    }),
    ...unexpired(binding?.expiresAt),
  };
}

/** Reads the authenticated owner and effective expiry. The calling workflow checks revocation markers separately. */
export async function findLiveGrant(db: Database, keys: KeyringService, id: string, session?: ClientSession, binding?: GrantBinding) {
  const row = await db.collection('oidc_objects').findOne<StoredGrant>(liveGrantFilter(keys, id, binding), {
    session, projection: { accountId: 1, accountVersion: 1, clientId: 1, clientVersion: 1, payload: 1, expiresAt: 1, asOf: '$$NOW' },
  });
  if (!row) return;
  const payload = keys.open<StoredGrantPayload>(row.payload, `oidc:Grant:${row._id}`);
  const expiresAt = grantExpiry(row.expiresAt, payload);
  if (!matchesGrantOwner(row, payload) || !(expiresAt > row.asOf)) return;
  const offlineAccess = payload.openid?.scope?.split(' ').includes('offline_access') === true
    && !payload.rejected?.openid?.scope?.split(' ').includes('offline_access');
  return { _id: row._id, accountId: row.accountId, accountVersion: row.accountVersion, clientId: row.clientId, clientVersion: row.clientVersion, expiresAt, offlineAccess };
}
