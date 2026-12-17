import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { displayNameSchema, normalizeEmail } from '../common/validation.js';
import { Database } from '../database/database.service.js';
import type { OrgGroup, ScimConnector, ScimUserLink, User } from '../database/entities.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { OrganizationsService } from './organizations.service.js';

export const SCIM_USER_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const SCIM_GROUP_SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Group';
export const SCIM_LIST_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const SCIM_ERROR_SCHEMA = 'urn:ietf:params:scim:api:messages:2.0:Error';

export type ScimErrorType =
  | 'invalidFilter'
  | 'invalidSyntax'
  | 'invalidPath'
  | 'invalidValue'
  | 'invalidVers'
  | 'mutability'
  | 'noTarget'
  | 'uniqueness';

export class ScimError extends ApiError {
  constructor(
    status: number,
    readonly scimType: ScimErrorType | undefined,
    detail: string,
  ) {
    super(scimType ?? `scim_${status}`, detail, status);
  }
}

export const createScimConnectorInputSchema = z.object({
  name: displayNameSchema,
  ttlDays: z.number().int().min(1).max(365).default(90),
  scopes: z.array(z.enum(['scim.users', 'scim.groups', 'audit.events.read'])).min(1).default(['scim.users', 'scim.groups']),
}).strict();

const scimUserCreateSchema = z.object({
  schemas: z.array(z.string()).optional(),
  externalId: z.string().trim().min(1).max(256).optional(),
  userName: z.string().trim().email().max(254),
  displayName: z.string().trim().min(1).max(100).optional(),
  name: z.object({
    formatted: z.string().trim().max(100).optional(),
    givenName: z.string().trim().max(64).optional(),
    familyName: z.string().trim().max(64).optional(),
  }).optional(),
  active: z.boolean().default(true),
  emails: z.array(z.object({ value: z.string().trim().email(), primary: z.boolean().optional() })).optional(),
});

const scimPatchSchema = z.object({
  schemas: z.array(z.string()).optional(),
  Operations: z.array(z.object({
    op: z.enum(['add', 'replace', 'remove', 'Add', 'Replace', 'Remove']),
    path: z.string().optional(),
    value: z.unknown().optional(),
  })).min(1).max(50),
});

const scimGroupCreateSchema = z.object({
  schemas: z.array(z.string()).optional(),
  externalId: z.string().trim().min(1).max(256).optional(),
  displayName: displayNameSchema,
  members: z.array(z.object({ value: z.string().trim().min(1).max(128) })).max(500).default([]),
});

function parseScimSchema<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const detail = issue ? `Invalid SCIM payload at ${issue.path.join('.') || 'root'}: ${issue.message}` : 'Invalid SCIM request payload.';
    throw new ScimError(400, 'invalidSyntax', detail);
  }
  return parsed.data;
}

function parseEtagVersion(ifMatch?: string): number | undefined {
  if (!ifMatch) return undefined;
  const match = /W\/"v(\d+)"|"v(\d+)"/.exec(ifMatch.trim());
  return match ? Number(match[1] ?? match[2]) : undefined;
}

function extractMemberValues(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  if (Array.isArray(value)) {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string' && item.trim()) out.push(item.trim());
      else if (item && typeof item === 'object' && typeof (item as { value?: unknown }).value === 'string') {
        const v = (item as { value: string }).value.trim();
        if (v) out.push(v);
      }
    }
    return out;
  }
  if (value && typeof value === 'object' && typeof (value as { value?: unknown }).value === 'string') {
    const v = (value as { value: string }).value.trim();
    return v ? [v] : [];
  }
  return [];
}

@Injectable()
export class ScimService {
  constructor(
    private readonly db: Database,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly keys: KeyringService,
    private readonly orgs: OrganizationsService,
    private readonly quotas: QuotaService,
  ) {}

  async listConnectors(orgId: string, userId: string) {
    await this.orgs.requireMembership(orgId, userId, ['owner', 'auditor']);
    const rows = await this.db.collection('scim_connectors').find({ orgId }).sort({ createdAt: -1 }).toArray();
    return {
      items: rows.map((c) => ({
        id: c._id,
        orgId: c.orgId,
        name: c.name,
        prefix: c.prefix,
        status: c.status,
        scopes: c.scopes,
        expiresAt: c.expiresAt.toISOString(),
        lastUsedAt: c.lastUsedAt?.toISOString() ?? null,
        createdAt: c.createdAt.toISOString(),
      })),
    };
  }

  async createConnector(principal: Principal, orgId: string, input: z.infer<typeof createScimConnectorInputSchema>) {
    const rawToken = `ksso_scim_${this.keys.random(32)}`;
    const secretDigest = this.keys.digest('scim_connector', rawToken);
    const prefix = rawToken.slice(0, 16);

    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { org } = await this.orgs.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);

      await this.quotas.assertAndConsumeSlot({
        ownerType: 'org',
        ownerId: orgId,
        displayName: org.name,
        bucket: 'directory.scim_sources',
        operationKey: `scim:connector:${orgId}:${now.getTime()}`,
        canPurchase: true,
        session,
      });

      const connector: ScimConnector = {
        _id: randomUUID(),
        orgId,
        name: input.name,
        prefix,
        secretDigest,
        status: 'active',
        scopes: [...new Set(input.scopes)],
        expiresAt: new Date(now.getTime() + input.ttlDays * 86_400_000),
        createdBy: user._id,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('scim_connectors').insertOne(connector, { session });
      await this.audit.record(
        { actor: user._id, orgId, target: connector._id, action: 'org.scim_connector_created', metadata: { orgId, connectorId: connector._id } },
        session,
      );
      return {
        id: connector._id,
        orgId,
        name: connector.name,
        prefix: connector.prefix,
        scopes: connector.scopes,
        expiresAt: connector.expiresAt.toISOString(),
        bearerToken: rawToken,
      };
    });
  }

  async revokeConnector(principal: Principal, orgId: string, connectorId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.orgs.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);
      const res = await this.db.collection('scim_connectors').updateOne(
        { _id: connectorId, orgId, status: 'active' },
        { $set: { status: 'revoked', updatedAt: now } },
        { session },
      );
      if (!res.matchedCount) throw new ApiError('not_found', 'Active SCIM connector not found.', 404);
      await this.audit.record(
        { actor: user._id, orgId, target: connectorId, action: 'org.scim_connector_revoked', metadata: { orgId, connectorId } },
        session,
      );
      return { revoked: true, id: connectorId };
    });
  }

  /** Authenticate SCIM Bearer token bound strictly to `:orgId`. */
  async authenticateConnector(orgId: string, authHeader: string | undefined, requiredScope: string): Promise<ScimConnector> {
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      throw new ScimError(401, undefined, 'Missing SCIM bearer credential.');
    }
    const token = authHeader.slice(7).trim();
    const digests = this.keys.digests('scim_connector', token);
    const now = await this.db.primaryTime();
    const connector = await this.db.collection('scim_connectors').findOne({
      orgId,
      secretDigest: { $in: digests },
      status: 'active',
      expiresAt: { $gt: now },
    });
    if (!connector) throw new ScimError(401, undefined, 'Invalid or expired SCIM connector token.');
    if (!connector.scopes.includes(requiredScope)) {
      throw new ScimError(403, undefined, `Connector lacks required scope ${requiredScope}.`);
    }
    await this.db.collection('scim_connectors').updateOne({ _id: connector._id }, { $set: { lastUsedAt: now } });
    return connector;
  }

  private toScimUser(link: ScimUserLink, user: User | null, origin: string) {
    // Directory-managed profile stays scoped to the org SCIM link, never mutating global users.name (docs/18)
    const displayName = link.displayName ?? user?.name ?? link.userName;
    return {
      schemas: [SCIM_USER_SCHEMA],
      id: link._id,
      externalId: link.externalId,
      userName: link.userName,
      displayName,
      ...((link.givenName || link.familyName)
        ? {
            name: {
              formatted: displayName,
              ...(link.givenName ? { givenName: link.givenName } : {}),
              ...(link.familyName ? { familyName: link.familyName } : {}),
            },
          }
        : {}),
      active: link.active,
      emails: [{ value: link.userName, primary: true }],
      meta: {
        resourceType: 'User',
        created: link.createdAt.toISOString(),
        lastModified: link.updatedAt.toISOString(),
        version: `W/"v${link.version}"`,
        location: `${origin}/scim/v2/${link.orgId}/Users/${link._id}`,
      },
    };
  }

  async listScimUsers(connector: ScimConnector, origin: string, params: { filter?: string; startIndex: number; count: number }) {
    const queryFilter: Record<string, unknown> = { orgId: connector.orgId, deleted: { $ne: true } };
    if (params.filter !== undefined && params.filter.trim().length > 0) {
      const m = /^(userName|externalId)\s+eq\s+"([^"]{1,254})"$/i.exec(params.filter.trim());
      if (!m) {
        throw new ScimError(
          400,
          'invalidFilter',
          'Unsupported SCIM Users filter. Supported expressions: userName eq "<value>" or externalId eq "<value>".',
        );
      }
      const attr = m[1]!.toLowerCase();
      queryFilter[attr === 'username' ? 'userName' : 'externalId'] = attr === 'username' ? m[2]!.toLowerCase() : m[2]!;
    }
    const totalResults = await this.db.collection('scim_user_links').countDocuments(queryFilter);
    const count = Math.min(100, Math.max(0, Math.trunc(params.count)));
    if (count === 0) {
      return {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults,
        startIndex: params.startIndex,
        itemsPerPage: 0,
        Resources: [],
      };
    }
    const links = await this.db.collection('scim_user_links')
      .find(queryFilter)
      .sort({ _id: 1 })
      .skip(Math.max(0, params.startIndex - 1))
      .limit(count)
      .toArray();
    const users = links.length
      ? await this.db.collection('users').find({ _id: { $in: links.map((l) => l.userId) } }).toArray()
      : [];
    const byId = new Map(users.map((u) => [u._id, u]));
    return {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults,
      startIndex: params.startIndex,
      itemsPerPage: links.length,
      Resources: links.map((l) => this.toScimUser(l, byId.get(l.userId) ?? null, origin)),
    };
  }

  async getScimUser(connector: ScimConnector, id: string, origin: string) {
    const link = await this.db.collection('scim_user_links').findOne({ _id: id, orgId: connector.orgId, deleted: { $ne: true } });
    if (!link) throw new ScimError(404, undefined, 'SCIM user resource not found.');
    const user = await this.db.collection('users').findOne({ _id: link.userId });
    return this.toScimUser(link, user, origin);
  }

  async createScimUser(connector: ScimConnector, rawBody: unknown, origin: string) {
    const input = parseScimSchema(scimUserCreateSchema, rawBody);
    const emailNormalized = normalizeEmail(input.userName);
    const externalId = input.externalId ?? emailNormalized;
    const displayName = input.displayName ?? input.name?.formatted ?? emailNormalized.split('@')[0]!;

    try {
      return await this.db.transaction(async (session) => {
        const now = await this.db.lockState(`org:${connector.orgId}`, session);
        const org = await this.db.collection('organizations').findOne({ _id: connector.orgId }, { session });
        if (!org || org.status !== 'active') throw new ScimError(403, undefined, 'Organization is not active.');

        // Enforce uniqueness strictly among non-deleted SCIM links (deleted tombstones allow re-provisioning)
        const dup = await this.db.collection('scim_user_links').findOne(
          { orgId: connector.orgId, deleted: { $ne: true }, $or: [{ userName: emailNormalized }, { connectorId: connector._id, externalId }] },
          { session },
        );
        if (dup) throw new ScimError(409, 'uniqueness', 'A SCIM user with this userName or externalId already exists.');

        let user = await this.db.collection('users').findOne({ emailNormalized }, { session });
        const existingMembership = user
          ? await this.db.collection('org_memberships').findOne({ orgId: connector.orgId, userId: user._id }, { session })
          : null;

        // Enforce shared last-active-owner invariant before suspending an already-active owner via SCIM POST (docs/18)
        if (!input.active && user && existingMembership?.status === 'active') {
          await this.orgs.assertNotLastActiveOwner(connector.orgId, user._id, now, session);
        }

        // Reserve org.members seat whenever creating an active member who is not already an active org member
        if (input.active && existingMembership?.status !== 'active') {
          await this.quotas.assertAndConsumeSlot({
            ownerType: 'org',
            ownerId: connector.orgId,
            displayName: org.name,
            bucket: 'org.members',
            operationKey: `scim:user:${connector.orgId}:${externalId}:${now.getTime()}`,
            canPurchase: false,
            session,
          });
        }

        if (!user) {
          user = {
            _id: randomUUID(),
            subject: randomUUID(),
            email: input.userName.trim(),
            emailNormalized,
            emailVerifiedAt: now,
            name: displayName,
            status: 'active',
            credentialVersion: 1,
            sessionVersion: 1,
            createdAt: now,
            updatedAt: now,
          };
          await this.db.collection('users').insertOne(user, { session });
          await this.db.collection('role_assignments').insertOne(
            { _id: randomUUID(), userId: user._id, role: 'user', scope: 'global', assignedBy: `scim:${connector._id}`, createdAt: now },
            { session },
          );
        }

        const membershipStatus = input.active ? 'active' : 'suspended';
        await this.db.collection('org_memberships').updateOne(
          { orgId: connector.orgId, userId: user._id },
          {
            $set: { status: membershipStatus, updatedAt: now },
            $setOnInsert: { _id: randomUUID(), orgId: connector.orgId, userId: user._id, role: 'member', assignedClientIds: [], version: 1, createdAt: now },
          },
          { upsert: true, session },
        );
        if (!input.active && existingMembership?.status === 'active') {
          await this.orgs.revokeOrgMemberGrants(connector.orgId, user._id, `scim:${connector._id}`, 'scim_user_provisioned_inactive', session);
        }

        const link: ScimUserLink = {
          _id: randomUUID(),
          orgId: connector.orgId,
          connectorId: connector._id,
          externalId,
          userId: user._id,
          userName: emailNormalized,
          displayName,
          ...(input.name?.givenName ? { givenName: input.name.givenName } : {}),
          ...(input.name?.familyName ? { familyName: input.name.familyName } : {}),
          active: input.active,
          deleted: false,
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('scim_user_links').insertOne(link, { session });

        await this.audit.record(
          {
            actor: `scim:${connector._id}`,
            actorType: 'service',
            orgId: connector.orgId,
            target: user._id,
            action: 'scim.user_provisioned',
            metadata: { orgId: connector.orgId, connectorId: connector._id },
          },
          session,
        );
        return this.toScimUser(link, user, origin);
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ScimError(409, 'uniqueness', 'Duplicate SCIM user resource.');
      throw error;
    }
  }

  async patchScimUser(connector: ScimConnector, id: string, rawBody: unknown, origin: string, ifMatch?: string) {
    const patch = parseScimSchema(scimPatchSchema, rawBody);
    const expectedVersion = parseEtagVersion(ifMatch);

    return this.db.transaction(async (session) => {
      const now = await this.db.lockState(`org:${connector.orgId}`, session);
      const org = await this.db.collection('organizations').findOne({ _id: connector.orgId, status: 'active' }, { session });
      if (!org) throw new ScimError(403, undefined, 'Organization is not active.');

      const link = await this.db.collection('scim_user_links').findOne({ _id: id, orgId: connector.orgId, deleted: { $ne: true } }, { session });
      if (!link) throw new ScimError(404, undefined, 'SCIM user resource not found.');
      if (expectedVersion !== undefined && link.version !== expectedVersion) {
        throw new ScimError(412, 'invalidVers', 'Resource version mismatch.');
      }

      let nextActive = link.active;
      let activeSpecified = false;
      let nextDisplayName = link.displayName;
      let nextGivenName = link.givenName;
      let nextFamilyName = link.familyName;
      for (const op of patch.Operations) {
        const path = (op.path ?? '').toLowerCase();
        if (path === 'active') {
          if (typeof op.value !== 'boolean') throw new ScimError(400, 'invalidValue', 'active must be a boolean.');
          nextActive = op.value;
          activeSpecified = true;
        } else if (path === 'displayname' || path === 'name.formatted') {
          if (typeof op.value !== 'string') throw new ScimError(400, 'invalidValue', 'displayName must be a string.');
          nextDisplayName = op.value.trim().slice(0, 100);
        } else if (path === 'name.givenname' && typeof op.value === 'string') {
          nextGivenName = op.value.trim().slice(0, 64);
        } else if (path === 'name.familyname' && typeof op.value === 'string') {
          nextFamilyName = op.value.trim().slice(0, 64);
        } else if (!path && op.value && typeof op.value === 'object') {
          const obj = op.value as Record<string, unknown>;
          if (typeof obj.active === 'boolean') {
            nextActive = obj.active;
            activeSpecified = true;
          }
          if (typeof obj.displayName === 'string') nextDisplayName = obj.displayName.trim().slice(0, 100);
        }
      }

      const currentMembership = activeSpecified
        ? await this.db.collection('org_memberships').findOne(
            { orgId: connector.orgId, userId: link.userId },
            { session },
          )
        : null;

      // Only alter membership status, seat quota, or grants when the PATCH explicitly sets `active`!
      // A profile-only PATCH (e.g. displayName) must NEVER reactivate a portal-suspended member (docs/18).
      const transitioningToInactive = activeSpecified && !nextActive && (link.active || currentMembership?.status === 'active');
      if (transitioningToInactive) {
        await this.orgs.assertNotLastActiveOwner(connector.orgId, link.userId, now, session);
      }

      if (activeSpecified && nextActive && currentMembership?.status !== 'active') {
        await this.quotas.assertAndConsumeSlot({
          ownerType: 'org',
          ownerId: connector.orgId,
          displayName: org.name,
          bucket: 'org.members',
          operationKey: `scim:reactivate:${connector.orgId}:${link.userId}:${now.getTime()}`,
          canPurchase: false,
          session,
        });
      }

      // Update directory-scoped profile fields ONLY on scim_user_links — never overwrite global users.name!
      const updatedLink = await this.db.collection('scim_user_links').findOneAndUpdate(
        { _id: link._id, version: link.version, deleted: { $ne: true } },
        {
          $set: {
            ...(activeSpecified ? { active: nextActive } : {}),
            ...(nextDisplayName !== undefined ? { displayName: nextDisplayName } : {}),
            ...(nextGivenName !== undefined ? { givenName: nextGivenName } : {}),
            ...(nextFamilyName !== undefined ? { familyName: nextFamilyName } : {}),
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updatedLink) throw new ScimError(412, 'invalidVers', 'Resource updated concurrently.');

      // Update ONLY org membership when `active` was explicitly patched — never touch global account or overwrite portal suspension!
      const nextMembershipStatus = activeSpecified ? (nextActive ? 'active' : 'suspended') : undefined;
      if (nextMembershipStatus) {
        await this.db.collection('org_memberships').updateOne(
          { orgId: connector.orgId, userId: link.userId },
          { $set: { status: nextMembershipStatus, updatedAt: now }, $inc: { version: 1 } },
          { session },
        );
      }

      if (transitioningToInactive) {
        await this.orgs.revokeOrgMemberGrants(connector.orgId, link.userId, `scim:${connector._id}`, 'scim_user_deactivated', session);
      }

      await this.audit.record(
        {
          actor: `scim:${connector._id}`,
          actorType: 'service',
          orgId: connector.orgId,
          target: link.userId,
          action: !activeSpecified || nextActive ? 'scim.user_updated' : 'scim.user_deactivated',
          metadata: { orgId: connector.orgId, connectorId: connector._id, ...(nextMembershipStatus ? { status: nextMembershipStatus } : {}) },
        },
        session,
      );

      const user = await this.db.collection('users').findOne({ _id: link.userId }, { session });
      return this.toScimUser(updatedLink, user, origin);
    });
  }

  async deleteScimUser(connector: ScimConnector, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      const now = await this.db.lockState(`org:${connector.orgId}`, session);
      const link = await this.db.collection('scim_user_links').findOne({ _id: id, orgId: connector.orgId, deleted: { $ne: true } }, { session });
      if (!link) throw new ScimError(404, undefined, 'SCIM user resource not found.');

      // Enforce shared last-active-owner invariant before SCIM deletion (docs/18)
      await this.orgs.assertNotLastActiveOwner(connector.orgId, link.userId, now, session);

      // Tombstone the link so GET/list hide it and POST can cleanly re-provision the user later
      await this.db.collection('scim_user_links').updateOne(
        { _id: link._id, deleted: { $ne: true } },
        { $set: { active: false, deleted: true, deletedAt: now, updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      await this.db.collection('org_memberships').updateOne(
        { orgId: connector.orgId, userId: link.userId },
        { $set: { status: 'removed', updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      await this.db.collection('org_groups').updateMany(
        { orgId: connector.orgId, memberUserIds: link.userId },
        { $pull: { memberUserIds: link.userId }, $set: { updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      await this.orgs.revokeOrgMemberGrants(connector.orgId, link.userId, `scim:${connector._id}`, 'scim_user_deleted', session);
      await this.audit.record(
        {
          actor: `scim:${connector._id}`,
          actorType: 'service',
          orgId: connector.orgId,
          target: link.userId,
          action: 'scim.user_deprovisioned',
          metadata: { orgId: connector.orgId, connectorId: connector._id },
        },
        session,
      );
      return true;
    });
  }

  /* ============ SCIM GROUPS ============ */
  private async resolveGroupMemberValues(orgId: string, values: readonly string[], session?: ClientSession): Promise<string[]> {
    const distinct = [...new Set(values)];
    if (distinct.length === 0) return [];
    const links = await this.db.collection('scim_user_links').find(
      { orgId, deleted: { $ne: true }, $or: [{ _id: { $in: distinct } }, { userId: { $in: distinct } }] },
      { projection: { _id: 1, userId: 1 }, session },
    ).toArray();
    const byKey = new Map<string, string>();
    for (const link of links) {
      byKey.set(link._id, link.userId);
      byKey.set(link.userId, link.userId);
    }
    const resolvedUserIds: string[] = [];
    for (const raw of distinct) {
      const userId = byKey.get(raw);
      if (!userId) throw new ScimError(400, 'invalidValue', `Group member "${raw}" does not belong to this organization SCIM directory.`);
      resolvedUserIds.push(userId);
    }
    return [...new Set(resolvedUserIds)];
  }

  private async serializeScimGroup(group: OrgGroup, origin: string, session?: ClientSession) {
    // Map internal userIds back to live SCIM user resource IDs so connectors can look up /Users/:id (docs/18)
    const links = group.memberUserIds.length
      ? await this.db.collection('scim_user_links').find(
          { orgId: group.orgId, userId: { $in: group.memberUserIds }, deleted: { $ne: true } },
          { projection: { _id: 1, userId: 1, displayName: 1, userName: 1 }, session },
        ).toArray()
      : [];
    const byUserId = new Map(links.map((l) => [l.userId, l]));
    const members = group.memberUserIds
      .map((uid) => byUserId.get(uid))
      .filter((l): l is ScimUserLink => Boolean(l))
      .map((l) => ({
        value: l._id,
        $ref: `${origin}/scim/v2/${group.orgId}/Users/${l._id}`,
        display: l.displayName ?? l.userName,
      }));
    return {
      schemas: [SCIM_GROUP_SCHEMA],
      id: group._id,
      ...(group.externalId ? { externalId: group.externalId } : {}),
      displayName: group.displayName,
      members,
      meta: {
        resourceType: 'Group',
        created: group.createdAt.toISOString(),
        lastModified: group.updatedAt.toISOString(),
        version: `W/"v${group.version}"`,
        location: `${origin}/scim/v2/${group.orgId}/Groups/${group._id}`,
      },
    };
  }

  async listScimGroups(connector: ScimConnector, origin: string, params: { filter?: string; startIndex: number; count: number } = { startIndex: 1, count: 100 }) {
    const queryFilter: Record<string, unknown> = { orgId: connector.orgId };
    if (params.filter !== undefined && params.filter.trim().length > 0) {
      const m = /^(displayName|externalId)\s+eq\s+"([^"]{1,254})"$/i.exec(params.filter.trim());
      if (!m) {
        throw new ScimError(
          400,
          'invalidFilter',
          'Unsupported SCIM Groups filter. Supported expressions: displayName eq "<value>" or externalId eq "<value>".',
        );
      }
      const attr = m[1]!.toLowerCase();
      queryFilter[attr === 'displayname' ? 'displayName' : 'externalId'] = m[2]!;
    }
    const totalResults = await this.db.collection('org_groups').countDocuments(queryFilter);
    const count = Math.min(100, Math.max(0, Math.trunc(params.count)));
    if (count === 0) {
      return {
        schemas: [SCIM_LIST_SCHEMA],
        totalResults,
        startIndex: params.startIndex,
        itemsPerPage: 0,
        Resources: [],
      };
    }
    const groups = await this.db.collection('org_groups')
      .find(queryFilter)
      .sort({ displayName: 1 })
      .skip(Math.max(0, params.startIndex - 1))
      .limit(count)
      .toArray();
    const resources = await Promise.all(groups.map((g) => this.serializeScimGroup(g, origin)));
    return {
      schemas: [SCIM_LIST_SCHEMA],
      totalResults,
      startIndex: params.startIndex,
      itemsPerPage: resources.length,
      Resources: resources,
    };
  }

  async getScimGroup(connector: ScimConnector, id: string, origin: string) {
    const group = await this.db.collection('org_groups').findOne({ _id: id, orgId: connector.orgId });
    if (!group) throw new ScimError(404, undefined, 'SCIM group resource not found.');
    return this.serializeScimGroup(group, origin);
  }

  async createScimGroup(connector: ScimConnector, rawBody: unknown, origin: string) {
    const input = parseScimSchema(scimGroupCreateSchema, rawBody);
    try {
      return await this.db.transaction(async (session) => {
        const now = await this.db.lockState(`org:${connector.orgId}`, session);
        const resolvedUserIds = await this.resolveGroupMemberValues(
          connector.orgId,
          input.members.map((m) => m.value),
          session,
        );
        const group: OrgGroup = {
          _id: randomUUID(),
          orgId: connector.orgId,
          ...(input.externalId ? { externalId: input.externalId } : {}),
          displayName: input.displayName,
          memberUserIds: resolvedUserIds,
          assignedClientIds: [],
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('org_groups').insertOne(group, { session });
        await this.audit.record(
          { actor: `scim:${connector._id}`, actorType: 'service', orgId: connector.orgId, target: group._id, action: 'scim.group_created', metadata: { orgId: connector.orgId, connectorId: connector._id } },
          session,
        );
        return this.serializeScimGroup(group, origin, session);
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ScimError(409, 'uniqueness', 'A group with this displayName already exists.');
      throw error;
    }
  }

  async putScimGroup(connector: ScimConnector, id: string, rawBody: unknown, origin: string, ifMatch?: string) {
    const input = parseScimSchema(scimGroupCreateSchema, rawBody);
    const expectedVersion = parseEtagVersion(ifMatch);
    try {
      return await this.db.transaction(async (session) => {
        const now = await this.db.lockState(`org:${connector.orgId}`, session);
        const group = await this.db.collection('org_groups').findOne({ _id: id, orgId: connector.orgId }, { session });
        if (!group) throw new ScimError(404, undefined, 'SCIM group resource not found.');
        if (expectedVersion !== undefined && group.version !== expectedVersion) {
          throw new ScimError(412, 'invalidVers', 'Group resource version mismatch.');
        }
        const resolvedUserIds = await this.resolveGroupMemberValues(
          connector.orgId,
          input.members.map((m) => m.value),
          session,
        );
        const updated = await this.db.collection('org_groups').findOneAndUpdate(
          { _id: group._id, orgId: connector.orgId, version: group.version },
          {
            $set: {
              displayName: input.displayName,
              ...(input.externalId !== undefined ? { externalId: input.externalId } : {}),
              memberUserIds: resolvedUserIds,
              updatedAt: now,
            },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        );
        if (!updated) throw new ScimError(412, 'invalidVers', 'Group updated concurrently.');
        await this.audit.record(
          { actor: `scim:${connector._id}`, actorType: 'service', orgId: connector.orgId, target: group._id, action: 'scim.group_updated', metadata: { orgId: connector.orgId, connectorId: connector._id } },
          session,
        );
        return this.serializeScimGroup(updated, origin, session);
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ScimError(409, 'uniqueness', 'A group with this displayName already exists.');
      throw error;
    }
  }

  async patchScimGroup(connector: ScimConnector, id: string, rawBody: unknown, origin: string, ifMatch?: string) {
    const patch = parseScimSchema(scimPatchSchema, rawBody);
    const expectedVersion = parseEtagVersion(ifMatch);

    try {
      return await this.db.transaction(async (session) => {
        const now = await this.db.lockState(`org:${connector.orgId}`, session);
        const group = await this.db.collection('org_groups').findOne({ _id: id, orgId: connector.orgId }, { session });
        if (!group) throw new ScimError(404, undefined, 'SCIM group resource not found.');
        if (expectedVersion !== undefined && group.version !== expectedVersion) {
          throw new ScimError(412, 'invalidVers', 'Group resource version mismatch.');
        }

        let nextDisplayName = group.displayName;
        let nextExternalId = group.externalId;
        const memberSet = new Set(group.memberUserIds);

        // Pre-resolve ALL member removal targets across the PATCH in a single batched $in query (avoids N+1 on 500-member removals)
        const pendingRemoveTargets = new Set<string>();
        for (const op of patch.Operations) {
          const action = op.op.toLowerCase();
          const rawPath = (op.path ?? '').trim();
          const filterMatch = /^members\[value\s+eq\s+"([^"]{1,128})"\]$/i.exec(rawPath);
          if (filterMatch && action === 'remove') {
            pendingRemoveTargets.add(filterMatch[1]!);
          } else if (rawPath.toLowerCase() === 'members' && action === 'remove' && op.value !== undefined) {
            for (const v of extractMemberValues(op.value)) pendingRemoveTargets.add(v);
          }
        }
        const removeLookupMap = new Map<string, string>();
        if (pendingRemoveTargets.size > 0) {
          const distinctRemove = [...pendingRemoveTargets];
          const links = await this.db.collection('scim_user_links').find(
            { orgId: connector.orgId, deleted: { $ne: true }, $or: [{ _id: { $in: distinctRemove } }, { userId: { $in: distinctRemove } }] },
            { projection: { _id: 1, userId: 1 }, session },
          ).toArray();
          for (const link of links) {
            removeLookupMap.set(link._id, link.userId);
            removeLookupMap.set(link.userId, link.userId);
          }
        }

        for (const op of patch.Operations) {
          const action = op.op.toLowerCase() as 'add' | 'replace' | 'remove';
          const rawPath = (op.path ?? '').trim();
          const lowerPath = rawPath.toLowerCase();

          // Entra/Okta member removal filter syntax: members[value eq "<id>"]
          const memberFilterMatch = /^members\[value\s+eq\s+"([^"]{1,128})"\]$/i.exec(rawPath);
          if (memberFilterMatch) {
            const targetVal = memberFilterMatch[1]!;
            if (action === 'remove') {
              memberSet.delete(removeLookupMap.get(targetVal) ?? targetVal);
            } else {
              throw new ScimError(400, 'invalidPath', `Operation ${action} is not supported on filtered member path.`);
            }
            continue;
          }

          if (lowerPath === 'displayname') {
            if (typeof op.value !== 'string' || !op.value.trim()) throw new ScimError(400, 'invalidValue', 'displayName must be a non-empty string.');
            nextDisplayName = displayNameSchema.parse(op.value);
          } else if (lowerPath === 'externalid') {
            if (typeof op.value === 'string') nextExternalId = op.value.trim();
          } else if (lowerPath === 'members') {
            if (action === 'remove' && op.value === undefined) {
              memberSet.clear();
            } else {
              const vals = extractMemberValues(op.value);
              if (action === 'remove') {
                for (const v of vals) {
                  memberSet.delete(removeLookupMap.get(v) ?? v);
                }
              } else {
                const resolvedIds = await this.resolveGroupMemberValues(connector.orgId, vals, session);
                if (action === 'replace') memberSet.clear();
                for (const uid of resolvedIds) memberSet.add(uid);
              }
            }
          } else if (!lowerPath && op.value && typeof op.value === 'object') {
            const obj = op.value as Record<string, unknown>;
            if (typeof obj.displayName === 'string') nextDisplayName = displayNameSchema.parse(obj.displayName);
            if (typeof obj.externalId === 'string') nextExternalId = obj.externalId.trim();
            if (obj.members !== undefined) {
              const vals = extractMemberValues(obj.members);
              const resolvedIds = await this.resolveGroupMemberValues(connector.orgId, vals, session);
              if (action === 'replace') memberSet.clear();
              for (const uid of resolvedIds) memberSet.add(uid);
            }
          } else {
            throw new ScimError(400, 'invalidPath', `Unsupported SCIM Group PATCH path: ${rawPath}`);
          }
        }

        const updated = await this.db.collection('org_groups').findOneAndUpdate(
          { _id: group._id, orgId: connector.orgId, version: group.version },
          {
            $set: {
              displayName: nextDisplayName,
              ...(nextExternalId !== undefined ? { externalId: nextExternalId } : {}),
              memberUserIds: [...memberSet],
              updatedAt: now,
            },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        );
        if (!updated) throw new ScimError(412, 'invalidVers', 'Group updated concurrently.');

        await this.audit.record(
          { actor: `scim:${connector._id}`, actorType: 'service', orgId: connector.orgId, target: group._id, action: 'scim.group_updated', metadata: { orgId: connector.orgId, connectorId: connector._id } },
          session,
        );
        return this.serializeScimGroup(updated, origin, session);
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ScimError(409, 'uniqueness', 'A group with this displayName already exists.');
      throw error;
    }
  }

  async deleteScimGroup(connector: ScimConnector, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      const res = await this.db.collection('org_groups').deleteOne({ _id: id, orgId: connector.orgId }, { session });
      if (!res.deletedCount) throw new ScimError(404, undefined, 'SCIM group not found.');
      await this.audit.record(
        { actor: `scim:${connector._id}`, actorType: 'service', orgId: connector.orgId, target: id, action: 'scim.group_deleted', metadata: { orgId: connector.orgId, connectorId: connector._id } },
        session,
      );
      return true;
    });
  }
}
