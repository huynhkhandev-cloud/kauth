import { Injectable } from '@nestjs/common';
import type { AdapterPayload } from 'oidc-provider';
import type { ClientSession } from 'mongodb';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import type { OidcObject, User } from '../database/entities.js';
import { KeyringService } from '../security/keyring.service.js';
import { grantDenialDigests, grantExpiry, matchesGrantOwner, type GrantBinding } from './stored-grant.js';

type Application = { clientId: string; name: string };
type Candidate = GrantBinding & Pick<OidcObject, '_id' | 'payload' | 'grantIdDigest'> & Application & { asOf: Date };

@Injectable()
export class AccountGrantsService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings) {}

  private async liveApplications(grants: Candidate[], session: ClientSession, signal: AbortSignal): Promise<Application[]> {
    const candidates = [];
    for (const grant of grants) {
      const payload = this.keys.open<AdapterPayload>(grant.payload, `oidc:Grant:${grant._id}`);
      if (!matchesGrantOwner(grant, payload) || !(grantExpiry(grant.expiresAt, payload) > grant.asOf)) continue;
      const digests = grantDenialDigests(this.keys, payload.jti, grant.grantIdDigest);
      if (digests.length) candidates.push({ application: { clientId: grant.clientId, name: grant.name }, digests });
    }
    if (!candidates.length) return [];
    // Read all retained key versions in one round trip per cursor batch.
    const digests = [...new Set(candidates.flatMap((candidate) => candidate.digests))];
    const markers = await this.db.collection('revoked_grants').find({ grantIdDigest: { $in: digests } }, {
      session, signal, projection: { _id: 0, grantIdDigest: 1 },
    }).toArray();
    const revoked = new Set(markers.map((marker) => marker.grantIdDigest));
    return candidates.filter((candidate) => !candidate.digests.some((digest) => revoked.has(digest))).map((candidate) => candidate.application);
  }

  async list(user: User, cursor: string | undefined, limit: number) {
    const signal = AbortSignal.timeout(5000);
    return this.db.transaction(async (session) => {
      const grants = this.db.collection('oidc_objects').aggregate<Candidate>([
        { $match: {
          kind: 'Grant', accountId: user._id, accountVersion: user.sessionVersion, destroyedAt: { $exists: false }, ...unexpired(),
          clientId: { $type: 'string', $ne: this.settings.get('KSSO_PORTAL_CLIENT_ID'), ...(cursor && { $gt: cursor }) },
        } },
        { $lookup: {
          from: 'client_policies', localField: 'clientId', foreignField: 'clientId', as: 'policy', let: { grantVersion: '$clientVersion' },
          pipeline: [
            { $match: { status: 'active', $expr: { $eq: ['$version', '$$grantVersion'] } } },
            { $project: { _id: 0, name: 1 } },
          ],
        } },
        { $unwind: '$policy' },
        { $project: { clientId: 1, accountId: 1, accountVersion: 1, clientVersion: 1, payload: 1, grantIdDigest: 1, expiresAt: 1, name: '$policy.name', asOf: '$$NOW' } },
        { $sort: { clientId: 1 } },
      ], { session, signal, maxTimeMS: 5000, batchSize: 32 });

      const items: Application[] = [];
      for await (const first of grants) {
        const applications = await this.liveApplications([first, ...grants.readBufferedDocuments()], session, signal);
        for (const application of applications) {
          if (items.at(-1)?.clientId === application.clientId) continue;
          if (items.length === limit) return { items, nextCursor: items[limit - 1].clientId };
          items.push(application);
        }
      }
      return { items, nextCursor: null };
    });
  }
}
