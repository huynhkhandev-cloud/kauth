import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ClientMetadata } from 'oidc-provider';
import { Database } from '../database/database.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { SecurityContext } from '../security/security-context.js';
import { AuditService } from '../audit/audit.service.js';
import { Settings } from '../config/settings.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { displayNameSchema, idSchema } from '../common/validation.js';
import type { ClientPolicy } from '../database/entities.js';
import type { ClientSession } from 'mongodb';
import { AuthorizationService } from '../authorization/authorization.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { StartupError } from '../common/startup-error.js';
import { QuotaService } from '../billing/quota.service.js';

// Keep the original spelling for the registration policy and exact OIDC matching.
// z.url() trims its input and removes embedded tabs and line breaks.
const redirectUriInput = z.string().max(2048).refine((uri) => URL.canParse(uri)).meta({ format: 'uri' });
export const clientInputSchema = z.object({
  clientId: idSchema, name: displayNameSchema,
  redirectUris: z.array(redirectUriInput).min(1).max(20),
  postLogoutRedirectUris: z.array(redirectUriInput).max(20).default([]),
  scopes: z.array(z.enum(['openid', 'profile', 'email', 'offline_access'])).min(1).max(4),
  requireMfa: z.boolean().default(true), consent: z.enum(['explicit', 'trusted']).default('explicit'),
  tokenEndpointAuthMethod: z.enum(['client_secret_basic', 'client_secret_post']).default('client_secret_basic'),
}).strict();
export type ClientInput = z.infer<typeof clientInputSchema>;
const clientViewProjection = {
  _id: 1, clientId: 1, name: 1, status: 1, scopes: 1, requireMfa: 1, consent: 1, version: 1, metadata: 1,
  ownerId: 1, orgId: 1, workspaceId: 1, disabledByAdmin: 1,
} as const satisfies Partial<Record<keyof ClientPolicy, 1>>;
type ClientViewFields = Pick<ClientPolicy, keyof typeof clientViewProjection>;

// Older registrations may omit optional OIDC metadata. Select only fields that
// describe the registration to an administrator, including on operator output.
export const publicMetadata = z.object({
  client_id: z.string(), client_name: z.string(), application_type: z.string(),
  redirect_uris: z.array(z.string()), post_logout_redirect_uris: z.array(z.string()),
  response_types: z.array(z.string()), grant_types: z.array(z.string()), token_endpoint_auth_method: z.string(),
  id_token_signed_response_alg: z.string(), scope: z.string(), require_auth_time: z.boolean(),
}).partial();

export type ClientActor =
  | 'operator:cli'
  | { scope: 'personal' | 'internal'; principal: Principal }
  | { scope: 'org'; orgId: string; principal: Principal; operation?: 'create' | 'manage'; targetClientId?: string };

interface SaveOptions {
  update?: boolean;
  suppliedSecret?: string;
  workspaceId?: string;
  expectedVersion?: number;
  prepareOutput?: (registration: { client: Record<string, unknown>; clientSecret: string }) => void;
}

@Injectable()
export class ClientsService {
  constructor(
    private readonly db: Database,
    private readonly keys: KeyringService,
    private readonly audit: AuditService,
    private readonly settings: Settings,
    private readonly authorization: AuthorizationService,
    private readonly security: SecurityContext,
    @Optional() private readonly quotas?: QuotaService,
  ) {}

  private async authorize(
    actor: ClientActor,
    session: ClientSession,
    targetClientId?: string,
  ): Promise<{ actorId: string; actorName: string; filter: { ownerId?: string; orgId?: string }; orgId?: string; orgName?: string; canPurchase?: boolean }> {
    if (actor === 'operator:cli') return { actorId: actor, actorName: 'operator', filter: {} };
    if (actor.scope === 'org') {
      const { user } = await this.authorization.lock(actor.principal, session, { permission: 'profile', fresh: true, mfa: true });
      // Re-verify active organization, role, and client assignment INSIDE the write transaction (docs/18)
      const org = await this.db.collection('organizations').findOne({ _id: actor.orgId, status: 'active' }, { session });
      if (!org) throw new ApiError('not_found', 'Organization not found or suspended.', 404);
      const membership = await this.db.collection('org_memberships').findOne(
        { orgId: actor.orgId, userId: user._id, status: 'active', role: { $in: ['owner', 'app_admin'] } },
        { session },
      );
      if (!membership) throw new ApiError('forbidden', 'You do not have permission to manage applications for this organization.', 403);
      if (actor.operation === 'create' && membership.role !== 'owner') {
        throw new ApiError('forbidden', 'Only organization owners can register new organization applications.', 403);
      }
      const checkClientId = targetClientId ?? actor.targetClientId;
      if (membership.role === 'app_admin' && (!checkClientId || !membership.assignedClientIds.includes(checkClientId))) {
        throw new ApiError('forbidden', 'You are not assigned to manage this organization application.', 403);
      }
      return {
        actorId: user._id,
        actorName: user.name || user.email,
        filter: { orgId: org._id },
        orgId: org._id,
        orgName: org.name,
        canPurchase: membership.role === 'owner',
      };
    }
    const personal = actor.scope === 'personal';
    const { user } = await this.authorization.lock(actor.principal, session, {
      permission: personal ? 'profile' : 'clients:write', fresh: true, mfa: true,
    });
    return { actorId: user._id, actorName: user.name || user.email, filter: personal ? { ownerId: user._id } : {}, canPurchase: true };
  }

  /**
   * Authoritative org-application access check enforced across grant issuance, code exchange,
   * refresh token rotation, and userinfo (docs/18 offboarding guarantee).
   */
  async hasOrgClientAccess(client: Pick<ClientPolicy, 'clientId' | 'orgId'>, userId: string, session?: ClientSession): Promise<boolean> {
    if (!client.orgId) return true;
    const org = await this.db.collection('organizations').findOne(
      { _id: client.orgId, status: 'active' },
      { projection: { _id: 1 }, session },
    );
    if (!org) return false;
    const membership = await this.db.collection('org_memberships').findOne(
      { orgId: client.orgId, userId, status: 'active' },
      { projection: { role: 1, assignedClientIds: 1 }, session },
    );
    if (!membership) return false;
    if (membership.role === 'owner' || membership.assignedClientIds.includes(client.clientId)) return true;
    const restrictedGroups = await this.db.collection('org_groups').find(
      { orgId: client.orgId, assignedClientIds: client.clientId },
      { projection: { memberUserIds: 1 }, session },
    ).toArray();
    if (!restrictedGroups.length) return true;
    return restrictedGroups.some((group) => group.memberUserIds.includes(userId));
  }

  async list(cursor: string | undefined, limit: number, ownership?: { ownerId?: string; orgId?: string; workspaceId?: string; allowedClientIds?: string[] }) {
    const queryFilter: Record<string, unknown> = {};
    if (ownership?.ownerId) queryFilter.ownerId = ownership.ownerId;
    if (ownership?.orgId) queryFilter.orgId = ownership.orgId;
    if (ownership?.workspaceId) queryFilter.workspaceId = ownership.workspaceId;
    if (ownership?.allowedClientIds) queryFilter.clientId = { $in: ownership.allowedClientIds };
    if (cursor) {
      queryFilter.clientId = queryFilter.clientId
        ? { ...(queryFilter.clientId as Record<string, unknown>), $gt: cursor }
        : { $gt: cursor };
    }
    const found = await this.db.collection('client_policies').find<ClientViewFields>(
      queryFilter, { projection: clientViewProjection },
    ).sort({ clientId: 1 }).limit(limit + 1).toArray();
    return { items: found.slice(0, limit).map((entry) => this.public(entry)), nextCursor: found.length > limit ? found[limit - 1].clientId : null };
  }

  async get(clientId: string, ownership?: { ownerId?: string; orgId?: string }) {
    const client = await this.db.collection('client_policies').findOne<ClientViewFields>({ clientId, ...ownership }, { projection: clientViewProjection });
    if (!client) throw new ApiError('not_found', 'Application not found.', 404);
    return this.public(client);
  }

  async active(clientId: string, session?: ClientSession): Promise<ClientPolicy> {
    const client = await this.db.collection('client_policies').findOne({ clientId, status: 'active' }, { session });
    if (!client || !this.security.rememberClient(clientId, client.version)) throw new ApiError('invalid_client', 'This application is unavailable or its configuration changed. Start sign-in again.', 400);
    return client;
  }

  private validateUri(uri: string): void {
    const parsed = URL.parse(uri);
    const denied = () => new ApiError('invalid_redirect', 'Use exact HTTP or HTTPS redirect URIs.');
    // The URL parser repairs missing or extra slashes and treats backslashes as path separators.
    const authority = /^https?:\/\/([^/?#]+)/i.exec(uri)?.[1];
    if (!authority || authority.includes('@') || /[\\*#\s\p{Cc}]/u.test(uri)) throw denied();
    if (!parsed || /[;,\s]/.test(parsed.origin)) throw denied();
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return;
    throw denied();
  }

  metadata(client: Pick<ClientPolicy, '_id' | 'metadata'>): ClientMetadata { return this.keys.open<ClientMetadata>(client.metadata, `client:${client._id}`); }
  async assertPortalConfiguration(session?: ClientSession, signal?: AbortSignal): Promise<void> {
    const client = await this.db.collection('client_policies').findOne({ clientId: this.settings.get('KSSO_PORTAL_CLIENT_ID'), status: 'active' }, { session, signal });
    if (!client || !this.matchesPortalConfiguration(client, this.metadata(client))) {
      throw new StartupError('portal_configuration_required', 'The internal portal client is missing or differs from the configured secret and policy. Review portal:status, provisioning, and any pending secret cutover.');
    }
  }

  private matchesPortalConfiguration(client: ClientPolicy, metadata: ClientMetadata): boolean {
    const same = (actual: readonly string[] | undefined, expected: readonly string[]) => Array.isArray(actual) && actual.length === expected.length && expected.every((value) => actual.includes(value));
    const scopes = ['openid', 'profile', 'email'];
    return client.status === 'active' && client.requireMfa && client.consent === 'trusted' && same(client.scopes, scopes)
      && metadata.client_id === client.clientId && this.keys.equal(metadata.client_secret ?? '', this.keys.portalSecret)
      && metadata.token_endpoint_auth_method === 'client_secret_basic' && metadata.id_token_signed_response_alg === 'RS256'
      && metadata.require_auth_time === true && same(metadata.scope?.split(' ').filter(Boolean), scopes)
      && same(metadata.redirect_uris, [this.settings.portalRedirectUri])
      && same(metadata.post_logout_redirect_uris, [`${this.settings.origin}/signed-out`])
      && same(metadata.response_types, ['code']) && same(metadata.grant_types, ['authorization_code']);
  }
  public(client: ClientViewFields) {
    const metadata = publicMetadata.safeParse(this.metadata(client));
    if (!metadata.success) throw new ApiError('client_metadata_invalid', 'The application registration could not be displayed.', 503);
    return { id: client._id, clientId: client.clientId, name: client.name, status: client.status, scopes: client.scopes, requireMfa: client.requireMfa, consent: client.consent, version: client.version, metadata: metadata.data,
      ...(client.ownerId ? { personal: true, workspaceId: client.workspaceId, disabledByAdmin: Boolean(client.disabledByAdmin) } : {}),
      ...(client.orgId ? { orgId: client.orgId, disabledByAdmin: Boolean(client.disabledByAdmin) } : {}),
    };
  }

  async save(input: ClientInput, actor: ClientActor, options: SaveOptions = {}): Promise<{ client: Record<string, unknown>; clientSecret?: string }> {
    const { update = false, suppliedSecret, expectedVersion } = options;
    if (!update && ['.', '..'].includes(input.clientId)) throw new ApiError('invalid_client', 'Choose an application identifier other than a dot path segment.');
    const isPortal = input.clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID');
    if (isPortal && update && actor !== 'operator:cli' && (actor.scope === 'personal' || actor.scope === 'org')) throw new ApiError('not_found', 'Application not found.', 404);
    if (isPortal && (actor !== 'operator:cli' || (!update && suppliedSecret === undefined))) {
      throw new ApiError('portal_client', 'Register the internal portal client with portal:provision.');
    }
    input.redirectUris.forEach((uri) => this.validateUri(uri)); input.postLogoutRedirectUris.forEach((uri) => this.validateUri(uri));
    if (!input.scopes.includes('openid')) throw new ApiError('invalid_scope', 'The openid scope is required.');
    if (input.scopes.includes('offline_access') && input.consent !== 'explicit') throw new ApiError('invalid_consent', 'Offline access requires explicit consent.');
    const secret = suppliedSecret ?? this.keys.random();
    // The published registration and its secret must survive retries of the transaction body.
    const registrationId = randomUUID();
    try {
      return await this.db.transaction(async (session) => {
        const { actorId, actorName, filter, orgId, orgName, canPurchase } = await this.authorize(actor, session, input.clientId);
        const existing = await this.db.collection('client_policies').findOne({ clientId: input.clientId, ...filter }, { session });
        if (update && !existing) throw new ApiError('not_found', 'Application not found.', 404);
        if ((filter.ownerId || existing?.ownerId) && input.consent !== 'explicit') throw new ApiError('invalid_consent', 'Personal applications require explicit consent.');
        if (options.workspaceId) {
          const workspace = filter.ownerId && await this.db.collection('workspaces').findOne(
            { _id: options.workspaceId, ownerId: filter.ownerId }, { session, projection: { _id: 1 } },
          );
          if (!workspace) throw new ApiError('not_found', 'Workspace not found.', 404);
        }
        if (!update && existing) throw new ApiError('client_conflict', 'Application already exists.', 409);
        if (existing && expectedVersion !== undefined && existing.version !== expectedVersion) throw new ApiError('conflict', 'Reload this application before editing it.', 409);

        // Enforce oidc.clients quota atomically when creating a new personal or org client
        if (!existing && this.quotas) {
          if (filter.ownerId) {
            await this.quotas.assertAndConsumeSlot({
              ownerType: 'user',
              ownerId: filter.ownerId,
              displayName: actorName,
              bucket: 'oidc.clients',
              operationKey: `client:create:${input.clientId}`,
              canPurchase: true,
              session,
            });
          } else if (orgId) {
            await this.quotas.assertAndConsumeSlot({
              ownerType: 'org',
              ownerId: orgId,
              displayName: orgName ?? orgId,
              bucket: 'oidc.clients',
              operationKey: `client:create:${input.clientId}`,
              canPurchase: canPurchase ?? false,
              session,
            });
          }
        }

        const id = existing?._id ?? registrationId;
        const clientSecret = existing ? this.metadata(existing).client_secret! : secret;
        const metadata: ClientMetadata = {
          client_id: input.clientId, client_secret: clientSecret, client_name: input.name, application_type: 'web',
          redirect_uris: [...new Set(input.redirectUris)], post_logout_redirect_uris: [...new Set(input.postLogoutRedirectUris)],
          response_types: ['code'], grant_types: input.scopes.includes('offline_access') ? ['authorization_code', 'refresh_token'] : ['authorization_code'],
          token_endpoint_auth_method: input.tokenEndpointAuthMethod, id_token_signed_response_alg: 'RS256',
          scope: [...new Set(input.scopes)].join(' '), require_auth_time: true,
        };
        const client: ClientPolicy = { _id: id, clientId: input.clientId, name: input.name, status: existing?.status ?? 'active', scopes: [...new Set(input.scopes)], requireMfa: input.requireMfa, consent: input.consent, version: (existing?.version ?? 0) + 1, metadata: this.keys.seal(metadata, `client:${id}`), createdAt: existing?.createdAt ?? new Date(), updatedAt: new Date() };
        const ownerId = existing?.ownerId ?? filter.ownerId;
        const resolvedOrgId = existing?.orgId ?? filter.orgId;
        if (ownerId && resolvedOrgId) {
          throw new ApiError('ownership_conflict', 'An application cannot belong to both a personal owner and an organization.', 409);
        }
        if (ownerId) {
          client.ownerId = ownerId;
          const workspaceId = options.workspaceId ?? existing?.workspaceId;
          if (workspaceId) client.workspaceId = workspaceId;
          if (existing?.disabledByAdmin) client.disabledByAdmin = true;
        } else if (resolvedOrgId) {
          client.orgId = resolvedOrgId;
          if (existing?.disabledByAdmin) client.disabledByAdmin = true;
        }
        if (isPortal && !this.matchesPortalConfiguration(client, metadata)) {
          throw new ApiError('portal_client', 'The proposed portal configuration differs from the required portal policy or the locally configured secret.');
        }
        if (existing) {
          const result = await this.db.collection('client_policies').replaceOne({ _id: id, version: existing.version, ...filter }, client, { session });
          if (!result.modifiedCount) throw new ApiError('conflict', 'Reload this application and try again.', 409);
        } else await this.db.collection('client_policies').insertOne(client, { session });
        await this.audit.record({ actor: actorId, orgId: resolvedOrgId, target: input.clientId, action: existing ? 'client.updated' : 'client.created', metadata: { clientId: input.clientId, ...(resolvedOrgId ? { orgId: resolvedOrgId } : {}) } }, session);
        const publicClient = this.public(client);
        if (existing) return { client: publicClient };
        const registration = { client: publicClient, clientSecret };
        options.prepareOutput?.(registration);
        return registration;
      });
    } catch (error) { if (isDuplicate(error)) throw new ApiError('client_conflict', 'Application already exists.', 409); throw error; }
  }

  async setStatus(clientId: string, status: 'active' | 'disabled', actor: ClientActor): Promise<void> {
    if (clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID')) {
      if (actor !== 'operator:cli' && (actor.scope === 'personal' || actor.scope === 'org')) throw new ApiError('not_found', 'Application not found.', 404);
      if (status === 'disabled') throw new ApiError('portal_client', 'The internal portal client cannot be disabled through the portal.');
    }
    await this.db.transaction(async (session) => {
      const { actorId, filter, orgId } = await this.authorize(actor, session, clientId);
      const policies = this.db.collection('client_policies');
      const policy = await policies.findOne({ clientId, ...filter }, { session });
      if (!policy) throw new ApiError('not_found', 'Application not found.', 404);
      if ((filter.ownerId || filter.orgId) && policy.disabledByAdmin && status === 'active') throw new ApiError('forbidden', 'An administrator has disabled this application.', 403);
      const adminHold = Boolean((policy.ownerId || policy.orgId) && !filter.ownerId && !filter.orgId && status === 'disabled');
      if (policy.status === status && (filter.ownerId || filter.orgId || Boolean(policy.disabledByAdmin) === adminHold)) return true;
      await policies.updateOne({ _id: policy._id, ...filter }, {
        $set: { status, ...((policy.ownerId || policy.orgId) ? { disabledByAdmin: adminHold } : {}) },
        $inc: { version: 1 }, $currentDate: { updatedAt: true },
      }, { session });
      await this.audit.record({ actor: actorId, orgId: orgId ?? policy.orgId, target: clientId, action: `client.${status}`, metadata: { clientId, ...(policy.orgId ? { orgId: policy.orgId } : {}) } }, session);
      return true;
    });
  }

  async rotateSecret(clientId: string, actor: ClientActor, prepareOutput?: (rotation: { clientId: string; clientSecret: string }) => void): Promise<string> {
    if (clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID')) {
      if (actor !== 'operator:cli' && (actor.scope === 'personal' || actor.scope === 'org')) throw new ApiError('not_found', 'Application not found.', 404);
      throw new ApiError('portal_client', 'Rotate the internal portal secret with the operator workflow.');
    }
    const secret = this.keys.random();
    await this.db.transaction(async (session) => {
      const { actorId, filter, orgId } = await this.authorize(actor, session, clientId);
      const client = await this.db.collection('client_policies').findOne({ clientId, ...filter }, { session });
      if (!client) throw new ApiError('not_found', 'Application not found.', 404);
      const metadata = { ...this.metadata(client), client_secret: secret };
      const result = await this.db.collection('client_policies').updateOne({ _id: client._id, version: client.version, ...filter }, { $set: { metadata: this.keys.seal(metadata, `client:${client._id}`), updatedAt: new Date() }, $inc: { version: 1 } }, { session });
      if (!result.modifiedCount) throw new ApiError('conflict', 'Reload this application and try again.', 409);
      await this.audit.record({ actor: actorId, orgId: orgId ?? client.orgId, target: clientId, action: 'client.secret_rotated', metadata: { clientId, ...(client.orgId ? { orgId: client.orgId } : {}) } }, session);
      prepareOutput?.({ clientId, clientSecret: secret });
      return true;
    });
    return secret;
  }
}
