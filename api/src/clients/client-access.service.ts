import { Injectable } from '@nestjs/common';
import type { ClientSession, Filter } from 'mongodb';
import type { AdapterPayload, Grant } from 'oidc-provider';
import { z } from 'zod';
import { auditCursor, auditMetadata } from '../audit/audit-query.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError } from '../common/errors.js';
import { paginationSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { retained, unexpired } from '../database/deadline.js';
import type { AuditEvent, ClientPolicy, OidcObject, User } from '../database/entities.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { grantDenialDigests, grantExpiry, matchesGrantOwner, type GrantBinding } from '../oidc/stored-grant.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';

export const clientUsersQuerySchema = paginationSchema.extend({
  search: z.string().trim().max(120).optional(),
}).strict();

export const clientActivityQuerySchema = paginationSchema.extend({
  cursor: auditCursor.optional(),
  outcome: z.enum(['success', 'failure']).optional(),
}).strict();

type AccessActor = { scope: 'personal' | 'internal'; principal: Principal };
type StoredGrantPayload = AdapterPayload & Pick<Grant, 'openid' | 'rejected'>;

type GrantWithUser = GrantBinding & Pick<OidcObject, '_id' | 'payload' | 'grantIdDigest' | 'createdAt'> & {
  asOf: Date;
  user: Pick<User, '_id' | 'subject' | 'name' | 'email' | 'emailVerifiedAt' | 'status' | 'sessionVersion'>;
};

interface LiveGrantSummary {
  grantId: string;
  user: GrantWithUser['user'];
  scopes: string[];
  offlineAccess: boolean;
  createdAt: Date;
  expiresAt: Date;
}

export interface ClientAuthorizedUser {
  userId: string;
  subject: string;
  name: string;
  email: string;
  emailVerified: boolean;
  status: User['status'];
  scopes: string[];
  offlineAccess: boolean;
  grantCount: number;
  firstAuthorizedAt: string;
  lastAuthorizedAt: string;
  expiresAt: string;
}

function extractGrantedScopes(payload: StoredGrantPayload): string[] {
  const granted = String(payload.openid?.scope ?? '').split(' ').filter(Boolean);
  const rejected = new Set(String(payload.rejected?.openid?.scope ?? '').split(' ').filter(Boolean));
  return [...new Set(granted.filter((scope) => !rejected.has(scope)))];
}

@Injectable()
export class ClientAccessService {
  constructor(
    private readonly db: Database,
    private readonly keys: KeyringService,
    private readonly audit: AuditService,
    private readonly revocations: RevocationService,
    private readonly authorization: AuthorizationService,
    private readonly settings: Settings,
  ) {}

  private async findClientPolicy(
    clientId: string,
    ownership: { ownerId: string } | undefined,
    session?: ClientSession,
    signal?: AbortSignal,
  ): Promise<ClientPolicy> {
    const client = await this.db.collection('client_policies').findOne(
      { clientId, ...ownership },
      { session, signal },
    );
    if (!client) throw new ApiError('not_found', 'Application not found.', 404);
    return client;
  }

  private async filterLiveGrants(
    rows: GrantWithUser[],
    session: ClientSession,
    signal: AbortSignal,
  ): Promise<LiveGrantSummary[]> {
    const candidates: Array<{ summary: LiveGrantSummary; digests: string[] }> = [];
    for (const row of rows) {
      if (!row.user || row.user.status !== 'active' || !hasVerifiedEmail(row.user)) continue;
      if (row.accountVersion !== row.user.sessionVersion) continue;
      const payload = this.keys.open<StoredGrantPayload>(row.payload, `oidc:Grant:${row._id}`);
      const expiresAt = grantExpiry(row.expiresAt, payload);
      if (!matchesGrantOwner(row, payload) || !(expiresAt > row.asOf)) continue;
      const grantId = typeof payload.jti === 'string' && payload.jti ? payload.jti : undefined;
      const digests = grantDenialDigests(this.keys, grantId, row.grantIdDigest);
      if (!grantId || !digests.length) continue;
      const scopes = extractGrantedScopes(payload);
      candidates.push({
        digests,
        summary: {
          grantId,
          user: row.user,
          scopes,
          offlineAccess: scopes.includes('offline_access'),
          createdAt: row.createdAt instanceof Date ? row.createdAt : new Date(0),
          expiresAt,
        },
      });
    }
    if (!candidates.length) return [];
    const allDigests = [...new Set(candidates.flatMap((c) => c.digests))];
    const markers = await this.db.collection('revoked_grants').find(
      { grantIdDigest: { $in: allDigests } },
      { session, signal, projection: { _id: 0, grantIdDigest: 1 } },
    ).toArray();
    const revoked = new Set(markers.map((marker) => marker.grantIdDigest));
    return candidates
      .filter((candidate) => !candidate.digests.some((digest) => revoked.has(digest)))
      .map((candidate) => candidate.summary);
  }

  private aggregateClientGrants(client: ClientPolicy, session: ClientSession, signal: AbortSignal, cursorUserId?: string) {
    return this.db.collection('oidc_objects').aggregate<GrantWithUser>([
      {
        $match: {
          kind: 'Grant',
          clientId: client.clientId,
          clientVersion: client.version,
          destroyedAt: { $exists: false },
          accountId: { $type: 'string', ...(cursorUserId ? { $gt: cursorUserId } : {}) },
          ...unexpired(),
        },
      },
      {
        $lookup: {
          from: 'users',
          localField: 'accountId',
          foreignField: '_id',
          as: 'user',
          pipeline: [
            { $match: { status: 'active' } },
            { $project: { _id: 1, subject: 1, name: 1, email: 1, emailVerifiedAt: 1, status: 1, sessionVersion: 1 } },
          ],
        },
      },
      { $unwind: '$user' },
      {
        $project: {
          _id: 1,
          clientId: 1,
          clientVersion: 1,
          accountId: 1,
          accountVersion: 1,
          payload: 1,
          grantIdDigest: 1,
          createdAt: 1,
          expiresAt: 1,
          user: 1,
          asOf: '$$NOW',
        },
      },
      { $sort: { accountId: 1, createdAt: -1 } },
    ], { session, signal, maxTimeMS: 5000, batchSize: 64 });
  }

  async summary(clientId: string, ownership?: { ownerId: string }) {
    const signal = AbortSignal.timeout(5000);
    return this.db.transaction(async (session) => {
      const client = await this.findClientPolicy(clientId, ownership, session, signal);
      const now = await this.db.primaryTime(session);
      const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

      let activeGrants = 0;
      const activeUserIds = new Set<string>();
      const offlineUserIds = new Set<string>();

      if (client.status === 'active') {
        const cursor = this.aggregateClientGrants(client, session, signal);
        for await (const first of cursor) {
          const batch = [first, ...cursor.readBufferedDocuments()];
          const live = await this.filterLiveGrants(batch, session, signal);
          for (const grant of live) {
            activeGrants += 1;
            activeUserIds.add(grant.user._id);
            if (grant.offlineAccess) offlineUserIds.add(grant.user._id);
          }
        }
      }

      const auditCol = this.db.collection('audit_events');
      const [signIns24h, signIns7d, failedSignIns7d, latestCompleted] = await Promise.all([
        auditCol.countDocuments(
          { ...retained, target: client.clientId, action: 'authentication.completed', outcome: 'success', at: { $gte: dayAgo } },
          { session, signal, maxTimeMS: 5000 },
        ),
        auditCol.countDocuments(
          { ...retained, target: client.clientId, action: 'authentication.completed', outcome: 'success', at: { $gte: weekAgo } },
          { session, signal, maxTimeMS: 5000 },
        ),
        auditCol.countDocuments(
          { ...retained, target: client.clientId, action: 'authentication.cancelled', outcome: 'failure', at: { $gte: weekAgo } },
          { session, signal, maxTimeMS: 5000 },
        ),
        auditCol.findOne(
          { ...retained, target: client.clientId, action: 'authentication.completed', outcome: 'success' },
          { session, signal, sort: { at: -1, _id: -1 }, projection: { at: 1 } },
        ),
      ]);

      return {
        activeUsers: activeUserIds.size,
        activeGrants,
        offlineAccessUsers: offlineUserIds.size,
        signIns24h,
        signIns7d,
        failedSignIns7d,
        lastSignInAt: latestCompleted?.at instanceof Date ? latestCompleted.at.toISOString() : null,
        createdAt: client.createdAt instanceof Date ? client.createdAt.toISOString() : now.toISOString(),
        updatedAt: client.updatedAt instanceof Date ? client.updatedAt.toISOString() : now.toISOString(),
      };
    });
  }

  async listUsers(
    clientId: string,
    query: z.infer<typeof clientUsersQuerySchema>,
    ownership?: { ownerId: string },
  ): Promise<{ items: ClientAuthorizedUser[]; nextCursor: string | null }> {
    const signal = AbortSignal.timeout(5000);
    const needle = query.search?.trim().toLowerCase() || '';

    return this.db.transaction(async (session) => {
      const client = await this.findClientPolicy(clientId, ownership, session, signal);
      if (client.status !== 'active') return { items: [], nextCursor: null };

      const cursor = this.aggregateClientGrants(client, session, signal, query.cursor);
      const byUser = new Map<string, {
        user: GrantWithUser['user'];
        scopes: Set<string>;
        offlineAccess: boolean;
        grantCount: number;
        firstAuthorizedAt: Date;
        lastAuthorizedAt: Date;
        expiresAt: Date;
      }>();

      const items: ClientAuthorizedUser[] = [];
      let currentUserId: string | null = null;

      const flushUser = (userId: string): boolean => {
        const entry = byUser.get(userId);
        byUser.delete(userId);
        if (!entry) return false;
        if (needle) {
          const hay = `${entry.user.name} ${entry.user.email} ${entry.user.subject}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        if (items.length === query.limit) return true;
        items.push({
          userId: entry.user._id,
          subject: entry.user.subject,
          name: entry.user.name,
          email: entry.user.email,
          emailVerified: hasVerifiedEmail(entry.user),
          status: entry.user.status,
          scopes: [...entry.scopes],
          offlineAccess: entry.offlineAccess,
          grantCount: entry.grantCount,
          firstAuthorizedAt: entry.firstAuthorizedAt.toISOString(),
          lastAuthorizedAt: entry.lastAuthorizedAt.toISOString(),
          expiresAt: entry.expiresAt.toISOString(),
        });
        return false;
      };

      for await (const first of cursor) {
        const batch = [first, ...cursor.readBufferedDocuments()];
        const live = await this.filterLiveGrants(batch, session, signal);
        for (const grant of live) {
          const uid = grant.user._id;
          if (currentUserId !== null && currentUserId !== uid) {
            if (flushUser(currentUserId)) {
              return { items, nextCursor: items[query.limit - 1].userId };
            }
          }
          currentUserId = uid;
          const existing = byUser.get(uid);
          if (!existing) {
            byUser.set(uid, {
              user: grant.user,
              scopes: new Set(grant.scopes),
              offlineAccess: grant.offlineAccess,
              grantCount: 1,
              firstAuthorizedAt: grant.createdAt,
              lastAuthorizedAt: grant.createdAt,
              expiresAt: grant.expiresAt,
            });
          } else {
            for (const s of grant.scopes) existing.scopes.add(s);
            existing.offlineAccess = existing.offlineAccess || grant.offlineAccess;
            existing.grantCount += 1;
            if (grant.createdAt < existing.firstAuthorizedAt) existing.firstAuthorizedAt = grant.createdAt;
            if (grant.createdAt > existing.lastAuthorizedAt) existing.lastAuthorizedAt = grant.createdAt;
            if (grant.expiresAt > existing.expiresAt) existing.expiresAt = grant.expiresAt;
          }
        }
      }

      if (currentUserId !== null && flushUser(currentUserId)) {
        return { items, nextCursor: items[query.limit - 1].userId };
      }

      return { items, nextCursor: null };
    });
  }

  async revokeUserAccess(clientId: string, targetUserId: string, actor: AccessActor): Promise<{ revokedGrants: number }> {
    if (clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID')) {
      if (actor.scope === 'personal') throw new ApiError('not_found', 'Application not found.', 404);
      throw new ApiError('portal_client', 'Manage portal sessions from user security controls instead.');
    }

    return this.db.transaction(async (session) => {
      const personal = actor.scope === 'personal';
      const { user } = await this.authorization.lock(actor.principal, session, {
        permission: personal ? 'profile' : 'clients:write',
        fresh: true,
        mfa: true,
      });
      const filter = personal ? { ownerId: user._id } : undefined;
      const client = await this.findClientPolicy(clientId, filter, session);

      const grantRows = await this.db.collection('oidc_objects').find(
        {
          kind: 'Grant',
          clientId: client.clientId,
          accountId: targetUserId,
          destroyedAt: { $exists: false },
          ...unexpired(),
        },
        { session, projection: { _id: 1, payload: 1 } },
      ).toArray();

      const reason = personal ? 'owner_user_revocation' : 'admin_user_revocation';
      let revokedGrants = 0;
      for (const row of grantRows) {
        const payload = this.keys.open<AdapterPayload>(row.payload, `oidc:Grant:${row._id}`);
        if (typeof payload.jti === 'string' && payload.jti) {
          await this.revocations.grant(payload.jti, reason, session, user._id);
          revokedGrants += 1;
        }
      }

      if (revokedGrants > 0) {
        await this.audit.record(
          {
            actor: user._id,
            target: client.clientId,
            action: 'client.user_revoked',
            metadata: { count: revokedGrants, reason },
          },
          session,
        );
      }

      return { revokedGrants };
    });
  }

  async revokeAllUsers(clientId: string, actor: AccessActor): Promise<{ revokedGrants: number }> {
    if (clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID')) {
      if (actor.scope === 'personal') throw new ApiError('not_found', 'Application not found.', 404);
      throw new ApiError('portal_client', 'The internal portal client grants cannot be bulk-revoked from this endpoint.');
    }

    return this.db.transaction(async (session) => {
      const personal = actor.scope === 'personal';
      const { user } = await this.authorization.lock(actor.principal, session, {
        permission: personal ? 'profile' : 'clients:write',
        fresh: true,
        mfa: true,
      });
      const filter = personal ? { ownerId: user._id } : undefined;
      const client = await this.findClientPolicy(clientId, filter, session);

      const grantRows = await this.db.collection('oidc_objects').find(
        {
          kind: 'Grant',
          clientId: client.clientId,
          destroyedAt: { $exists: false },
          ...unexpired(),
        },
        { session, projection: { _id: 1, payload: 1 } },
      ).toArray();

      const reason = personal ? 'owner_bulk_revocation' : 'admin_bulk_revocation';
      let revokedGrants = 0;
      for (const row of grantRows) {
        const payload = this.keys.open<AdapterPayload>(row.payload, `oidc:Grant:${row._id}`);
        if (typeof payload.jti === 'string' && payload.jti) {
          await this.revocations.grant(payload.jti, reason, session, user._id);
          revokedGrants += 1;
        }
      }

      // Increment client version so any in-flight tokens/interactions bound to the previous version cannot complete.
      await this.db.collection('client_policies').updateOne(
        { _id: client._id, ...filter },
        { $inc: { version: 1 }, $currentDate: { updatedAt: true } },
        { session },
      );

      await this.audit.record(
        {
          actor: user._id,
          target: client.clientId,
          action: 'client.grants_revoked',
          metadata: { count: revokedGrants, reason },
        },
        session,
      );

      return { revokedGrants };
    });
  }

  async listActivity(
    clientId: string,
    query: z.infer<typeof clientActivityQuerySchema>,
    ownership?: { ownerId: string },
  ) {
    const signal = AbortSignal.timeout(5000);
    await this.findClientPolicy(clientId, ownership, undefined, signal);

    const filter: Filter<AuditEvent> = {
      ...retained,
      $or: [{ target: clientId }, { 'metadata.clientId': clientId }],
      ...(query.outcome ? { outcome: query.outcome } : {}),
    };

    if (query.cursor && query.cursor.includes('|')) {
      const [time, id] = query.cursor.split('|');
      const at = new Date(time);
      filter.$and = [{ $or: [{ at: { $lt: at } }, { at, _id: { $lt: id } }] }];
    }

    const rows = await this.db.collection('audit_events').find(filter, {
      projection: {
        _id: 1,
        eventId: 1,
        at: 1,
        actor: 1,
        target: 1,
        action: 1,
        outcome: 1,
        requestId: 1,
        metadata: 1,
      },
      readConcern: { level: 'majority' },
      maxTimeMS: 5000,
      signal,
    }).sort({ at: -1, _id: -1 }).limit(query.limit + 1).toArray();

    const slice = rows.slice(0, query.limit);
    const actorIds = [...new Set(
      slice
        .map((row) => row.actor)
        .filter((actor) => actor && !actor.includes(':') && actor !== 'anonymous'),
    )];

    const actorMap = new Map<string, { name: string; email: string }>();
    if (actorIds.length > 0) {
      const users = await this.db.collection('users').find(
        { _id: { $in: actorIds } },
        { projection: { _id: 1, name: 1, email: 1 }, signal, maxTimeMS: 5000 },
      ).toArray();
      for (const u of users) {
        actorMap.set(u._id, { name: u.name, email: u.email });
      }
    }

    const items = slice.map((row) => {
      const actorInfo = actorMap.get(row.actor);
      return {
        eventId: row.eventId,
        at: row.at instanceof Date ? row.at.toISOString() : new Date(0).toISOString(),
        actor: row.actor,
        ...(actorInfo ? { actorName: actorInfo.name, actorEmail: actorInfo.email } : {}),
        target: row.target,
        action: row.action,
        outcome: row.outcome,
        ...(row.requestId ? { requestId: row.requestId } : {}),
        metadata: auditMetadata(row.metadata, row.action),
      };
    });

    const last = items.at(-1);
    const nextCursor = rows.length > query.limit && last ? `${last.at}|${last.eventId}` : null;
    return { items, nextCursor };
  }
}
