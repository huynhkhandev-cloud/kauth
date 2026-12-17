import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { resolveTxt } from 'node:dns/promises';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { auditMetadata } from '../audit/audit-query.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { ClientsService, type ClientInput } from '../clients/clients.service.js';
import { ApiError, expiredAction, isDuplicate } from '../common/errors.js';
import { displayNameSchema, idSchema, mailboxSchema, normalizeEmail, paginationSchema, tokenSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import type {
  Organization,
  OrgDomain,
  OrgIdentityConnection,
  OrgInvitation,
  OrgMembership,
  OrgRole,
} from '../database/entities.js';
import { OutboxService } from '../mail/mail.service.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';

export const orgRoleSchema = z.enum(['owner', 'member_admin', 'app_admin', 'billing_admin', 'auditor', 'member']);
export const orgSlugSchema = z.string().trim().min(2).max(64).regex(/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/);

export const createOrgInputSchema = z.object({
  name: displayNameSchema,
  slug: orgSlugSchema,
}).strict();

export const updateOrgInputSchema = z.object({
  name: displayNameSchema,
  version: z.number().int().positive(),
}).strict();

export const createOrgInvitationInputSchema = z.object({
  email: mailboxSchema,
  role: orgRoleSchema.default('member'),
  assignedClientIds: z.array(idSchema).max(50).default([]),
}).strict();

export const acceptOrgInvitationInputSchema = z.object({
  token: tokenSchema,
}).strict();

export const updateOrgMemberInputSchema = z.object({
  role: orgRoleSchema.optional(),
  status: z.enum(['active', 'suspended']).optional(),
  assignedClientIds: z.array(idSchema).max(50).optional(),
  version: z.number().int().positive(),
}).strict();

export const createOrgDomainInputSchema = z.object({
  domain: z.string().trim().min(3).max(253).regex(/^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/),
  jitEnabled: z.boolean().default(false),
  defaultRole: z.enum(['member', 'auditor', 'app_admin']).default('member'),
}).strict();

export const verifyOrgDomainInputSchema = z.object({}).strict();

export type DnsTxtResolver = (hostname: string) => Promise<string[][]>;

export const idpConnectionInputSchema = z.object({
  name: displayNameSchema,
  protocol: z.enum(['oidc', 'saml']),
  issuer: z.url().refine((u) => u.startsWith('https://'), 'Enterprise IdP issuer must use HTTPS.'),
  clientId: z.string().trim().min(1).max(256).optional(),
  clientSecret: z.string().min(1).max(1024).optional(),
  authorizationEndpoint: z.url().optional(),
  tokenEndpoint: z.url().optional(),
  jwksUri: z.url().optional(),
  samlEntityId: z.string().trim().min(1).max(512).optional(),
  samlSsoUrl: z.url().optional(),
  samlCertificatePem: z.string().min(32).max(16384).optional(),
  allowedDomains: z.array(z.string().trim().min(3).max(253)).max(20).default([]),
}).strict();

export const orgAuditQuerySchema = paginationSchema.extend({
  afterSeq: z.coerce.number().int().min(0).optional(),
  action: z.string().min(1).max(100).regex(/^[a-z0-9_.]+$/).optional(),
}).strict();

const INVITE_TTL_MS = 72 * 3_600_000;
const DOMAIN_CHALLENGE_TTL_MS = 7 * 86_400_000;

@Injectable()
export class OrganizationsService {
  constructor(
    private readonly db: Database,
    private readonly auth: AuthorizationService,
    private readonly audit: AuditService,
    private readonly keys: KeyringService,
    private readonly outbox: OutboxService,
    private readonly clients: ClientsService,
    private readonly revocations: RevocationService,
    private readonly quotas: QuotaService,
    private readonly notifications: NotificationsService,
    private readonly settings: Settings,
  ) {}

  /** Shared non-zero active owner invariant enforced across portal and SCIM paths (docs/18). */
  async assertNotLastActiveOwner(orgId: string, targetUserId: string, now: Date, session: ClientSession): Promise<void> {
    const target = await this.db.collection('org_memberships').findOne(
      { orgId, userId: targetUserId, status: 'active' },
      { projection: { role: 1 }, session },
    );
    if (!target || target.role !== 'owner') return;
    await this.db.collection('organizations').updateOne({ _id: orgId }, { $inc: { version: 1 }, $set: { updatedAt: now } }, { session });
    const ownerCount = await this.db.collection('org_memberships').countDocuments(
      { orgId, role: 'owner', status: 'active' },
      { session },
    );
    if (ownerCount <= 1) {
      throw new ApiError('last_org_owner', 'An organization must retain at least one active owner. Transfer ownership first.', 409);
    }
  }

  async requireMembership(
    orgId: string,
    userId: string,
    allowedRoles?: readonly OrgRole[],
    session?: ClientSession,
  ): Promise<{ org: Organization; membership: OrgMembership }> {
    const [org, membership] = await Promise.all([
      this.db.collection('organizations').findOne({ _id: orgId }, { session }),
      this.db.collection('org_memberships').findOne({ orgId, userId, status: 'active' }, { session }),
    ]);
    if (!org || !membership) throw new ApiError('not_found', 'Organization not found.', 404);
    if (org.status !== 'active') throw new ApiError('forbidden', 'This organization is suspended.', 403);
    if (allowedRoles && !allowedRoles.includes(membership.role)) {
      throw new ApiError('forbidden', 'Your organization role does not permit this action.', 403);
    }
    return { org, membership };
  }

  async listMyOrganizations(userId: string) {
    const memberships = await this.db.collection('org_memberships')
      .find({ userId, status: 'active' })
      .sort({ createdAt: 1 })
      .toArray();
    if (!memberships.length) return { items: [] };
    const orgIds = memberships.map((m) => m.orgId);
    const orgs = await this.db.collection('organizations')
      .find({ _id: { $in: orgIds } })
      .toArray();
    const byId = new Map(orgs.map((o) => [o._id, o]));
    const billingAccounts = await this.db.collection('billing_accounts')
      .find({ ownerType: 'org', ownerId: { $in: orgIds } }, { projection: { _id: 1, ownerId: 1 } })
      .toArray();
    const baByOrgId = new Map(billingAccounts.map((ba) => [ba.ownerId, ba._id]));
    const subscriptions = billingAccounts.length
      ? await this.db.collection('subscriptions')
          .find({ billingAccountId: { $in: billingAccounts.map((ba) => ba._id) } }, { projection: { billingAccountId: 1, planCode: 1 } })
          .toArray()
      : [];
    const planByBaId = new Map(subscriptions.map((s) => [s.billingAccountId, s.planCode]));
    return {
      items: memberships
        .map((m) => {
          const org = byId.get(m.orgId);
          if (!org) return null;
          const billingAccountId = baByOrgId.get(org._id);
          return {
            id: org._id,
            slug: org.slug,
            name: org.name,
            status: org.status,
            version: org.version,
            role: m.role,
            membershipId: m._id,
            assignedClientIds: m.assignedClientIds,
            ...(billingAccountId ? { billingAccountId } : {}),
            planCode: (billingAccountId ? planByBaId.get(billingAccountId) : undefined) ?? 'free',
            createdAt: org.createdAt.toISOString(),
          };
        })
        .filter((item): item is NonNullable<typeof item> => item !== null),
    };
  }

  async getOrganization(orgId: string, userId: string) {
    const { org, membership } = await this.requireMembership(orgId, userId);
    const { account, subscription } = await this.quotas.ensureBillingAccount('org', org._id, org.name);
    return {
      id: org._id,
      slug: org.slug,
      name: org.name,
      status: org.status,
      version: org.version,
      role: membership.role,
      billingAccountId: account._id,
      planCode: subscription.planCode,
      createdAt: org.createdAt.toISOString(),
      updatedAt: org.updatedAt.toISOString(),
    };
  }

  async createOrganization(principal: Principal, input: z.infer<typeof createOrgInputSchema>) {
    const slugNormalized = input.slug.trim().toLowerCase();
    try {
      return await this.db.transaction(async (session) => {
        const { user } = await this.auth.lock(principal, session, { permission: 'profile', mfa: true });
        const now = await this.db.primaryTime(session);
        const orgId = randomUUID();
        const org: Organization = {
          _id: orgId,
          slug: slugNormalized,
          slugNormalized,
          name: input.name,
          status: 'active',
          version: 1,
          createdBy: user._id,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('organizations').insertOne(org, { session });

        const membership: OrgMembership = {
          _id: randomUUID(),
          orgId,
          userId: user._id,
          role: 'owner',
          status: 'active',
          assignedClientIds: [],
          version: 1,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('org_memberships').insertOne(membership, { session });
        const { account } = await this.quotas.ensureBillingAccount('org', orgId, org.name, session);

        await this.audit.record(
          {
            actor: user._id,
            orgId,
            target: orgId,
            action: 'org.created',
            metadata: { orgId, billingAccountId: account._id },
          },
          session,
        );
        return {
          id: org._id,
          slug: org.slug,
          name: org.name,
          status: org.status,
          version: org.version,
          role: membership.role,
          billingAccountId: account._id,
          createdAt: now.toISOString(),
        };
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ApiError('org_slug_conflict', 'An organization with this slug already exists.', 409);
      throw error;
    }
  }

  async updateOrganization(principal: Principal, orgId: string, input: z.infer<typeof updateOrgInputSchema>) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { org } = await this.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.lockState(`org:${orgId}`, session);
      const updated = await this.db.collection('organizations').findOneAndUpdate(
        { _id: org._id, version: input.version },
        { $set: { name: input.name, updatedAt: now }, $inc: { version: 1 } },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Organization was modified concurrently. Reload and try again.', 409);
      await this.db.collection('billing_accounts').updateOne(
        { ownerType: 'org', ownerId: orgId },
        { $set: { displayName: input.name, updatedAt: now } },
        { session },
      );
      await this.audit.record({ actor: user._id, orgId, target: orgId, action: 'org.updated', metadata: { orgId, version: updated.version } }, session);
      return { id: updated._id, slug: updated.slug, name: updated.name, status: updated.status, version: updated.version, updatedAt: updated.updatedAt.toISOString() };
    });
  }

  async listMembers(orgId: string, userId: string, query: z.infer<typeof paginationSchema>) {
    await this.requireMembership(orgId, userId, ['owner', 'member_admin', 'billing_admin', 'auditor', 'member']);
    const rows = await this.db.collection('org_memberships')
      .find({ orgId, status: { $ne: 'removed' }, ...(query.cursor ? { _id: { $gt: query.cursor } } : {}) })
      .sort({ _id: 1 })
      .limit(query.limit + 1)
      .toArray();
    const page = rows.slice(0, query.limit);
    const users = page.length
      ? await this.db.collection('users').find(
          { _id: { $in: page.map((m) => m.userId) } },
          { projection: { _id: 1, email: 1, name: 1, status: 1 } },
        ).toArray()
      : [];
    const userById = new Map(users.map((u) => [u._id, u]));
    return {
      items: page.map((m) => {
        const u = userById.get(m.userId);
        return {
          id: m._id,
          orgId: m.orgId,
          userId: m.userId,
          email: u?.email ?? '',
          name: u?.name ?? '',
          userStatus: u?.status ?? 'active',
          role: m.role,
          status: m.status,
          assignedClientIds: m.assignedClientIds,
          version: m.version,
          createdAt: m.createdAt.toISOString(),
        };
      }),
      nextCursor: rows.length > query.limit ? page[page.length - 1]!._id : null,
    };
  }

  async updateMember(
    principal: Principal,
    orgId: string,
    memberId: string,
    input: z.infer<typeof updateOrgMemberInputSchema>,
  ) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { membership: actorMembership } = await this.requireMembership(orgId, user._id, ['owner', 'member_admin'], session);
      const now = await this.db.lockState(`org:${orgId}`, session);

      const target = await this.db.collection('org_memberships').findOne({ _id: memberId, orgId }, { session });
      if (!target || target.status === 'removed') throw new ApiError('not_found', 'Organization member not found.', 404);
      if (target.version !== input.version) throw new ApiError('version_conflict', 'Member record changed concurrently. Reload first.', 409);

      const nextRole = input.role ?? target.role;
      const nextStatus = input.status ?? target.status;

      // Only owners can grant or alter owner role
      if ((target.role === 'owner' || nextRole === 'owner') && actorMembership.role !== 'owner') {
        throw new ApiError('forbidden', 'Only organization owners can assign or modify the owner role.', 403);
      }

      // Enforce non-zero active owners invariant atomically via org version bump
      const leavesOwner = target.role === 'owner' && target.status === 'active' && (nextRole !== 'owner' || nextStatus !== 'active');
      if (leavesOwner) {
        await this.assertNotLastActiveOwner(orgId, target.userId, now, session);
      }

      // Reserve org.members seat when re-activating a previously suspended member (docs/18 & docs/20)
      if (target.status !== 'active' && nextStatus === 'active') {
        const org = await this.db.collection('organizations').findOne({ _id: orgId }, { session });
        if (!org) throw new ApiError('not_found', 'Organization not found.', 404);
        await this.quotas.assertAndConsumeSlot({
          ownerType: 'org',
          ownerId: orgId,
          displayName: org.name,
          bucket: 'org.members',
          operationKey: `org:reactivate:${orgId}:${target.userId}:${now.getTime()}`,
          canPurchase: actorMembership.role === 'owner',
          session,
        });
      }

      const assignedClientIds = input.assignedClientIds ?? target.assignedClientIds;
      if (assignedClientIds.length > 0) {
        const validCount = await this.db.collection('client_policies').countDocuments(
          { orgId, clientId: { $in: assignedClientIds } },
          { session },
        );
        if (validCount !== new Set(assignedClientIds).size) {
          throw new ApiError('invalid_client', 'All assigned clients must belong to this organization.', 400);
        }
      }

      const updated = await this.db.collection('org_memberships').findOneAndUpdate(
        { _id: target._id, orgId, version: target.version },
        {
          $set: {
            role: nextRole,
            status: nextStatus,
            assignedClientIds: [...new Set(assignedClientIds)],
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('version_conflict', 'Member record changed concurrently.', 409);

      // If suspended in org, revoke ONLY grants for this org's clients — preserve personal & other orgs!
      if (nextStatus === 'suspended' && target.status !== 'suspended') {
        await this.revokeOrgMemberGrants(orgId, target.userId, user._id, 'org_member_suspended', session);
      }

      await this.audit.record(
        {
          actor: user._id,
          orgId,
          target: target.userId,
          action: 'org.member_updated',
          metadata: { orgId, role: nextRole, status: nextStatus, version: updated.version },
        },
        session,
      );
      return {
        id: updated._id,
        orgId: updated.orgId,
        userId: updated.userId,
        role: updated.role,
        status: updated.status,
        assignedClientIds: updated.assignedClientIds,
        version: updated.version,
      };
    });
  }

  async removeMember(principal: Principal, orgId: string, memberId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { membership: actorMembership } = await this.requireMembership(orgId, user._id, ['owner', 'member_admin'], session);
      const now = await this.db.lockState(`org:${orgId}`, session);

      const target = await this.db.collection('org_memberships').findOne({ _id: memberId, orgId }, { session });
      if (!target || target.status === 'removed') throw new ApiError('not_found', 'Organization member not found.', 404);
      if (target.role === 'owner' && actorMembership.role !== 'owner') {
        throw new ApiError('forbidden', 'Only an organization owner can remove an owner.', 403);
      }
      if (target.role === 'owner' && target.status === 'active') {
        await this.db.collection('organizations').updateOne({ _id: orgId }, { $inc: { version: 1 }, $set: { updatedAt: now } }, { session });
        const ownerCount = await this.db.collection('org_memberships').countDocuments({ orgId, role: 'owner', status: 'active' }, { session });
        if (ownerCount <= 1) {
          throw new ApiError('last_org_owner', 'Cannot remove the last active owner of an organization.', 409);
        }
      }

      await this.db.collection('org_memberships').updateOne(
        { _id: target._id, orgId },
        { $set: { status: 'removed', updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      await this.db.collection('org_groups').updateMany(
        { orgId, memberUserIds: target.userId },
        { $pull: { memberUserIds: target.userId }, $set: { updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      await this.revokeOrgMemberGrants(orgId, target.userId, user._id, 'org_member_removed', session);

      await this.audit.record(
        { actor: user._id, orgId, target: target.userId, action: 'org.member_removed', metadata: { orgId } },
        session,
      );
      return { removed: true, memberId: target._id, userId: target.userId };
    });
  }

  /** Revoke OIDC grants strictly for clients owned by `orgId` without impacting personal or other orgs. */
  async revokeOrgMemberGrants(
    orgId: string,
    userId: string,
    actorId: string,
    reason: string,
    session: ClientSession,
  ): Promise<number> {
    const orgClients = await this.db.collection('client_policies')
      .find({ orgId }, { projection: { clientId: 1 }, session })
      .toArray();
    const clientIds = orgClients.map((c) => c.clientId);
    if (!clientIds.length) return 0;

    const now = await this.db.primaryTime(session);
    const grants = await this.db.collection('oidc_objects')
      .find(
        { kind: 'Grant', accountId: userId, clientId: { $in: clientIds }, destroyedAt: { $exists: false } },
        { projection: { _id: 1, payload: 1 }, session },
      )
      .toArray();

    let count = 0;
    for (const grant of grants) {
      try {
        const opened = this.keys.open<{ jti?: string }>(grant.payload, `oidc:Grant:${grant._id}`);
        if (opened.jti) {
          await this.revocations.grant(opened.jti, reason, session, actorId);
          count += 1;
        }
      } catch {
        // Fall through to mark object destroyed below.
      }
    }
    await this.db.collection('oidc_objects').updateMany(
      { accountId: userId, clientId: { $in: clientIds }, destroyedAt: { $exists: false } },
      { $set: { destroyedAt: now } },
      { session },
    );
    return count;
  }

  async inviteMember(principal: Principal, orgId: string, input: z.infer<typeof createOrgInvitationInputSchema>) {
    const rawToken = this.keys.random(32);
    const digest = this.keys.digest('org_invite', rawToken);
    const emailNormalized = normalizeEmail(input.email);

    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { org, membership } = await this.requireMembership(orgId, user._id, ['owner', 'member_admin'], session);
      if (input.role === 'owner' && membership.role !== 'owner') {
        throw new ApiError('forbidden', 'Only organization owners can invite another owner.', 403);
      }
      const now = await this.db.lockState(`org:${orgId}`, session);

      // Check existing active membership
      const existingUser = await this.db.collection('users').findOne({ emailNormalized }, { projection: { _id: 1 }, session });
      if (existingUser) {
        const existingMember = await this.db.collection('org_memberships').findOne(
          { orgId, userId: existingUser._id, status: 'active' },
          { session },
        );
        if (existingMember) throw new ApiError('member_exists', 'This user is already an active member of this organization.', 409);
      }

      // Revoke any previous pending invitation to the same email for this org (old token invalidated)
      const prevPending = await this.db.collection('org_invitations').findOneAndUpdate(
        { orgId, emailNormalized, status: 'pending' },
        { $set: { status: 'revoked' } },
        { session },
      );

      // Only inherit the quota seat if the replaced pending invitation was still unexpired!
      const replacedUnexpiredInvite = Boolean(prevPending && prevPending.expiresAt > now);
      if (!replacedUnexpiredInvite) {
        await this.quotas.assertAndConsumeSlot({
          ownerType: 'org',
          ownerId: orgId,
          displayName: org.name,
          bucket: 'org.members',
          operationKey: `org:invite:${orgId}:${emailNormalized}:${now.getTime()}`,
          canPurchase: membership.role === 'owner',
          session,
        });
      }

      const invitation: OrgInvitation = {
        _id: randomUUID(),
        orgId,
        email: input.email.trim(),
        emailNormalized,
        role: input.role,
        assignedClientIds: [...new Set(input.assignedClientIds)],
        invitedBy: user._id,
        digest,
        status: 'pending',
        expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
        purgeAt: new Date(now.getTime() + 14 * 86_400_000),
        createdAt: now,
      };
      await this.db.collection('org_invitations').insertOne(invitation, { session });

      await this.outbox.enqueue(
        'org_invitation',
        {
          to: invitation.email,
          subject: `Invitation to join ${org.name} on K-SSO`,
          text: `You were invited to join organization "${org.name}" with role "${invitation.role}".\n\nSign in with your verified K-SSO account (${invitation.email}) and accept using token:\n${rawToken}\n\nThis invitation expires in 72 hours.`,
        },
        session,
      );

      if (existingUser) {
        await this.notifications.enqueue(
          {
            eventId: `org:invite:${invitation._id}`,
            type: 'org.invitation_received',
            category: 'system',
            scope: 'personal',
            recipientUserIds: [existingUser._id],
            title: { vi: `Lời mời tham gia tổ chức ${org.name}`, en: `Invitation to join ${org.name}` },
            body: {
              vi: `Bạn được mời tham gia tổ chức ${org.name} với vai trò ${invitation.role}.`,
              en: `You have been invited to join ${org.name} as ${invitation.role}.`,
            },
            actionPath: `/orgs`,
            metadata: { orgId, invitationId: invitation._id, role: invitation.role },
          },
          session,
        );
      }

      await this.audit.record(
        {
          actor: user._id,
          orgId,
          target: invitation._id,
          action: 'org.invitation_created',
          metadata: { orgId, invitationId: invitation._id, role: invitation.role },
        },
        session,
      );

      return {
        id: invitation._id,
        orgId,
        email: invitation.email,
        role: invitation.role,
        status: invitation.status,
        expiresAt: invitation.expiresAt.toISOString(),
        createdAt: invitation.createdAt.toISOString(),
      };
    });
  }

  async listInvitations(orgId: string, userId: string) {
    await this.requireMembership(orgId, userId, ['owner', 'member_admin', 'auditor']);
    const rows = await this.db.collection('org_invitations')
      .find({ orgId, ...retained })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();
    return {
      items: rows.map((r) => ({
        id: r._id,
        orgId: r.orgId,
        email: r.email,
        role: r.role,
        assignedClientIds: r.assignedClientIds,
        status: r.status,
        expiresAt: r.expiresAt.toISOString(),
        createdAt: r.createdAt.toISOString(),
      })),
    };
  }

  async revokeInvitation(principal: Principal, orgId: string, invitationId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.requireMembership(orgId, user._id, ['owner', 'member_admin'], session);
      const updated = await this.db.collection('org_invitations').findOneAndUpdate(
        { _id: invitationId, orgId, status: 'pending' },
        { $set: { status: 'revoked' } },
        { returnDocument: 'after', session },
      );
      if (!updated) throw new ApiError('not_found', 'Pending organization invitation not found.', 404);
      await this.audit.record(
        { actor: user._id, orgId, target: invitationId, action: 'org.invitation_revoked', metadata: { orgId, invitationId } },
        session,
      );
      return { revoked: true, id: invitationId };
    });
  }

  async acceptInvitation(principal: Principal, token: string) {
    const digests = this.keys.digests('org_invite', token);
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile' });
      if (!user.emailVerifiedAt) {
        throw new ApiError('email_unverified', 'Verify your email address before accepting an organization invitation.', 403);
      }
      const now = await this.db.primaryTime(session);
      const invite = await this.db.collection('org_invitations').findOne(
        { digest: { $in: digests }, status: 'pending', expiresAt: { $gt: now } },
        { session },
      );
      if (!invite) throw expiredAction();
      if (invite.emailNormalized !== user.emailNormalized) {
        throw new ApiError('email_mismatch', 'This invitation belongs to a different verified email address.', 403);
      }

      const claimed = await this.db.collection('org_invitations').findOneAndUpdate(
        { _id: invite._id, status: 'pending', expiresAt: { $gt: now } },
        { $set: { status: 'accepted', acceptedBy: user._id, acceptedAt: now } },
        { returnDocument: 'after', session },
      );
      if (!claimed) throw expiredAction();

      const existingMembership = await this.db.collection('org_memberships').findOne(
        { orgId: invite.orgId, userId: user._id },
        { session },
      );
      let membershipId: string;
      if (existingMembership) {
        membershipId = existingMembership._id;
        await this.db.collection('org_memberships').updateOne(
          { _id: existingMembership._id },
          {
            $set: { role: invite.role, status: 'active', assignedClientIds: invite.assignedClientIds, updatedAt: now },
            $inc: { version: 1 },
          },
          { session },
        );
      } else {
        membershipId = randomUUID();
        await this.db.collection('org_memberships').insertOne(
          {
            _id: membershipId,
            orgId: invite.orgId,
            userId: user._id,
            role: invite.role,
            status: 'active',
            assignedClientIds: invite.assignedClientIds,
            invitedBy: invite.invitedBy,
            version: 1,
            createdAt: now,
            updatedAt: now,
          },
          { session },
        );
      }

      await this.audit.record(
        {
          actor: user._id,
          orgId: invite.orgId,
          target: membershipId,
          action: 'org.invitation_accepted',
          metadata: { orgId: invite.orgId, invitationId: invite._id, role: invite.role },
        },
        session,
      );
      return { orgId: invite.orgId, membershipId, role: invite.role };
    });
  }

  /* ============ ORG CLIENTS ============ */
  async listOrgClients(orgId: string, userId: string, query: z.infer<typeof paginationSchema>) {
    const { membership } = await this.requireMembership(orgId, userId);
    const allowedClientIds = membership.role === 'app_admin' ? membership.assignedClientIds : undefined;
    return this.clients.list(query.cursor, query.limit, { orgId, ...(allowedClientIds ? { allowedClientIds } : {}) });
  }

  async getOrgClient(orgId: string, userId: string, clientId: string) {
    const { membership } = await this.requireMembership(orgId, userId);
    if (membership.role === 'app_admin' && !membership.assignedClientIds.includes(clientId)) {
      throw new ApiError('forbidden', 'You are not assigned to view this organization application.', 403);
    }
    return this.clients.get(clientId, { orgId });
  }

  async saveOrgClient(
    principal: Principal,
    orgId: string,
    input: ClientInput,
    options: { update?: boolean; expectedVersion?: number } = {},
  ) {
    return this.clients.save(
      input,
      {
        scope: 'org',
        orgId,
        principal,
        operation: options.update ? 'manage' : 'create',
        targetClientId: input.clientId,
      },
      options,
    );
  }

  async setOrgClientStatus(principal: Principal, orgId: string, clientId: string, status: 'active' | 'disabled') {
    return this.clients.setStatus(clientId, status, {
      scope: 'org',
      orgId,
      principal,
      operation: 'manage',
      targetClientId: clientId,
    });
  }

  async rotateOrgClientSecret(principal: Principal, orgId: string, clientId: string) {
    const clientSecret = await this.clients.rotateSecret(clientId, {
      scope: 'org',
      orgId,
      principal,
      operation: 'manage',
      targetClientId: clientId,
    });
    return { clientSecret };
  }

  /* ============ ORG DOMAINS (DOCS 18 ĐỢT 2) ============ */
  async listDomains(orgId: string, userId: string) {
    await this.requireMembership(orgId, userId, ['owner', 'member_admin', 'auditor']);
    const rows = await this.db.collection('org_domains').find({ orgId, status: { $ne: 'revoked' } }).sort({ createdAt: -1 }).toArray();
    return {
      items: rows.map((d) => ({
        id: d._id,
        orgId: d.orgId,
        domain: d.domain,
        status: d.status,
        txtRecordName: `_ksso-verify.${d.domain}`,
        txtRecordValue: `k-sso-domain-verify=${d.verificationToken}`,
        jitEnabled: d.jitEnabled,
        defaultRole: d.defaultRole,
        challengeExpiresAt: d.challengeExpiresAt.toISOString(),
        verifiedAt: d.verifiedAt?.toISOString() ?? null,
      })),
    };
  }

  async createDomain(principal: Principal, orgId: string, input: z.infer<typeof createOrgDomainInputSchema>) {
    const domainNormalized = input.domain.trim().toLowerCase();
    try {
      return await this.db.transaction(async (session) => {
        const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
        await this.requireMembership(orgId, user._id, ['owner'], session);
        const now = await this.db.primaryTime(session);
        const doc: OrgDomain = {
          _id: randomUUID(),
          orgId,
          domain: domainNormalized,
          domainNormalized,
          verificationToken: this.keys.random(18),
          status: 'pending',
          challengeExpiresAt: new Date(now.getTime() + DOMAIN_CHALLENGE_TTL_MS),
          jitEnabled: input.jitEnabled,
          defaultRole: input.defaultRole,
          createdBy: user._id,
          createdAt: now,
          updatedAt: now,
        };
        await this.db.collection('org_domains').insertOne(doc, { session });
        await this.audit.record({ actor: user._id, orgId, target: doc._id, action: 'org.domain_added', metadata: { orgId } }, session);
        return {
          id: doc._id,
          domain: doc.domain,
          status: doc.status,
          txtRecordName: `_ksso-verify.${doc.domain}`,
          txtRecordValue: `k-sso-domain-verify=${doc.verificationToken}`,
          challengeExpiresAt: doc.challengeExpiresAt.toISOString(),
        };
      });
    } catch (error) {
      if (isDuplicate(error)) throw new ApiError('domain_conflict', 'This domain is already claimed by an organization.', 409);
      throw error;
    }
  }

  async verifyDomain(
    principal: Principal,
    orgId: string,
    domainId: string,
    _input?: z.infer<typeof verifyOrgDomainInputSchema>,
    txtResolver: DnsTxtResolver = resolveTxt,
  ) {
    // 1. Pre-check ownership & pending challenge outside the transaction before external DNS lookup
    await this.requireMembership(orgId, principal.user._id, ['owner']);
    const pending = await this.db.collection('org_domains').findOne({ _id: domainId, orgId, status: 'pending' });
    if (!pending) throw new ApiError('not_found', 'Pending organization domain not found.', 404);
    const checkNow = await this.db.primaryTime();
    if (pending.challengeExpiresAt <= checkNow) throw new ApiError('challenge_expired', 'Domain verification challenge expired.', 410);

    // 2. Perform independent DNS TXT lookup (never trust caller-supplied proof strings)
    const expected = `k-sso-domain-verify=${pending.verificationToken}`;
    const candidateHosts = [`_ksso-verify.${pending.domain}`, pending.domain];
    let matchedHost: string | null = null;
    for (const host of candidateHosts) {
      try {
        const records = await txtResolver(host);
        for (const chunks of records) {
          const joined = chunks.join('').trim();
          if (this.keys.equal(joined, expected)) {
            matchedHost = host;
            break;
          }
        }
        if (matchedHost) break;
      } catch {
        // NXDOMAIN / ENODATA / temporary lookup failure on this candidate host; try fallback.
      }
    }
    if (!matchedHost) {
      throw new ApiError(
        'domain_verification_failed',
        `No matching DNS TXT record was found at _ksso-verify.${pending.domain}. Publish the issued TXT record and retry after DNS propagation.`,
        400,
      );
    }

    // 3. Commit verified status atomically inside transaction after re-checking challenge & membership
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);
      const doc = await this.db.collection('org_domains').findOne(
        { _id: domainId, orgId, status: 'pending', verificationToken: pending.verificationToken },
        { session },
      );
      if (!doc) throw new ApiError('not_found', 'Pending organization domain not found.', 404);
      if (doc.challengeExpiresAt <= now) throw new ApiError('challenge_expired', 'Domain verification challenge expired.', 410);
      await this.db.collection('org_domains').updateOne(
        { _id: doc._id, status: 'pending' },
        { $set: { status: 'verified', verifiedAt: now, verifiedBy: user._id, verifiedTxtHost: matchedHost, updatedAt: now } },
        { session },
      );
      await this.audit.record({ actor: user._id, orgId, target: doc._id, action: 'org.domain_verified', metadata: { orgId } }, session);
      return { id: doc._id, domain: doc.domain, status: 'verified', verifiedTxtHost: matchedHost, verifiedAt: now.toISOString() };
    });
  }

  /* ============ ORG ENTERPRISE IDP CONNECTIONS (DOCS 18 ĐỢT 2) ============ */
  async listIdpConnections(orgId: string, userId: string) {
    await this.requireMembership(orgId, userId, ['owner', 'auditor']);
    const rows = await this.db.collection('org_identity_connections').find({ orgId }).sort({ createdAt: -1 }).toArray();
    return {
      items: rows.map((c) => ({
        id: c._id,
        orgId: c.orgId,
        name: c.name,
        protocol: c.protocol,
        issuer: c.issuer,
        status: c.status,
        version: c.version,
        draftVersion: c.draftVersion ?? 1,
        verifiedDraftVersion: c.verifiedDraftVersion ?? null,
        draftVerified: Boolean(c.verifiedAt && c.verifiedDraftVersion === (c.draftVersion ?? 1) && c.lastTestSubject),
        hasActiveConfig: Boolean(c.activeConfig),
        verifiedAt: c.verifiedAt?.toISOString() ?? null,
        activatedAt: c.activatedAt?.toISOString() ?? null,
        updatedAt: c.updatedAt.toISOString(),
      })),
    };
  }

  async saveIdpConnectionDraft(
    principal: Principal,
    orgId: string,
    input: z.infer<typeof idpConnectionInputSchema>,
    connectionId?: string,
  ) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);
      const id = connectionId ?? randomUUID();
      const sealedDraft = this.keys.seal(input, `idp:${orgId}:${id}`);

      if (connectionId) {
        const existing = await this.db.collection('org_identity_connections').findOne({ _id: connectionId, orgId }, { session });
        if (!existing) throw new ApiError('not_found', 'Identity provider connection not found.', 404);
        const nextDraftVersion = (existing.draftVersion ?? 1) + 1;
        // Editing the draft invalidates prior draft verification while preserving activeConfig intact (docs/18)
        const nextStatus: OrgIdentityConnection['status'] = existing.status === 'active' ? 'active' : 'draft';
        const updated = await this.db.collection('org_identity_connections').findOneAndUpdate(
          { _id: existing._id, version: existing.version },
          {
            $set: {
              name: input.name,
              protocol: input.protocol,
              issuer: input.issuer,
              status: nextStatus,
              draftVersion: nextDraftVersion,
              draftConfig: sealedDraft,
              updatedAt: now,
            },
            $unset: { verifiedAt: '', verifiedDraftVersion: '', lastTestSubject: '' },
            $inc: { version: 1 },
          },
          { returnDocument: 'after', session },
        );
        if (!updated) throw new ApiError('version_conflict', 'IdP connection changed concurrently.', 409);
        await this.audit.record(
          { actor: user._id, orgId, target: id, action: 'org.idp_draft_updated', metadata: { orgId, connectionId: id, version: updated.draftVersion } },
          session,
        );
        return { id: updated._id, status: updated.status, version: updated.version, draftVersion: updated.draftVersion };
      }

      const doc: OrgIdentityConnection = {
        _id: id,
        orgId,
        name: input.name,
        protocol: input.protocol,
        issuer: input.issuer,
        status: 'draft',
        version: 1,
        draftVersion: 1,
        draftConfig: sealedDraft,
        createdBy: user._id,
        createdAt: now,
        updatedAt: now,
      };
      await this.db.collection('org_identity_connections').insertOne(doc, { session });
      await this.audit.record({ actor: user._id, orgId, target: id, action: 'org.idp_created', metadata: { orgId, connectionId: id } }, session);
      return { id: doc._id, status: doc.status, version: doc.version, draftVersion: doc.draftVersion };
    });
  }

  async activateIdpConnection(principal: Principal, orgId: string, connectionId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      const { org } = await this.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);
      const conn = await this.db.collection('org_identity_connections').findOne({ _id: connectionId, orgId }, { session });
      if (!conn) throw new ApiError('not_found', 'Identity provider connection not found.', 404);
      const draftVersion = conn.draftVersion ?? 1;
      if (conn.protocol !== 'oidc') {
        throw new ApiError('saml_activation_unsupported', 'SAML SP connections cannot be activated until a SAML ACS verification test is completed.', 501);
      }
      if (!conn.verifiedAt || conn.verifiedDraftVersion !== draftVersion || !conn.lastTestSubject) {
        throw new ApiError(
          'verification_required',
          'Complete a real OIDC test login against the current draft revision before activating this IdP connection.',
          409,
        );
      }

      if (conn.status !== 'active') {
        await this.quotas.assertAndConsumeSlot({
          ownerType: 'org',
          ownerId: orgId,
          displayName: org.name,
          bucket: 'enterprise.sso_connections',
          operationKey: `org:idp:activate:${conn._id}`,
          canPurchase: true,
          session,
        });
      }

      await this.db.collection('org_identity_connections').updateOne(
        { _id: conn._id, version: conn.version },
        {
          $set: {
            status: 'active',
            activeConfig: conn.draftConfig,
            activeConfigVersion: draftVersion,
            activatedAt: now,
            updatedAt: now,
          },
          $inc: { version: 1 },
        },
        { session },
      );
      await this.audit.record(
        { actor: user._id, orgId, target: conn._id, action: 'org.idp_activated', metadata: { orgId, connectionId: conn._id, version: draftVersion } },
        session,
      );
      return { id: conn._id, status: 'active', activeConfigVersion: draftVersion, activatedAt: now.toISOString() };
    });
  }

  async disableIdpConnection(principal: Principal, orgId: string, connectionId: string) {
    return this.db.transaction(async (session) => {
      const { user } = await this.auth.lock(principal, session, { permission: 'profile', fresh: true, mfa: true });
      await this.requireMembership(orgId, user._id, ['owner'], session);
      const now = await this.db.primaryTime(session);
      const res = await this.db.collection('org_identity_connections').updateOne(
        { _id: connectionId, orgId },
        { $set: { status: 'disabled', updatedAt: now }, $inc: { version: 1 } },
        { session },
      );
      if (!res.matchedCount) throw new ApiError('not_found', 'Identity provider connection not found.', 404);
      await this.audit.record({ actor: user._id, orgId, target: connectionId, action: 'org.idp_disabled', metadata: { orgId, connectionId } }, session);
      return { id: connectionId, status: 'disabled' };
    });
  }

  /* ============ ORG AUDIT PULL API (DOCS 18 ĐỢT 4) ============ */
  async pullOrgAuditEvents(
    orgId: string,
    actor: { kind: 'user'; userId: string } | { kind: 'connector'; connectorId: string },
    query: z.infer<typeof orgAuditQuerySchema>,
  ) {
    let orgName: string;
    let canPurchase = false;
    if (actor.kind === 'user') {
      const { org, membership } = await this.requireMembership(orgId, actor.userId, ['owner', 'auditor']);
      orgName = org.name;
      canPurchase = membership.role === 'owner';
    } else {
      const org = await this.db.collection('organizations').findOne({ _id: orgId, status: 'active' });
      if (!org) throw new ApiError('not_found', 'Organization not found.', 404);
      orgName = org.name;
    }

    // Apply commercial plan entitlements AFTER RBAC / connector scope authorization (docs/18 & docs/20)
    const { account, subscription } = await this.quotas.ensureBillingAccount('org', orgId, orgName);
    const catalog = await this.quotas.getPublishedCatalog();
    const plan = catalog.plans.find((p) => p.code === subscription.planCode) ?? catalog.plans[0]!;
    const enforce = this.settings.get('KSSO_BILLING_ENFORCEMENT_MODE') === 'enforce';

    if (enforce && !plan.features.auditOrgExport) {
      throw new ApiError(
        'feature_not_in_plan',
        'Organization audit event export is not included in your current plan. Upgrade to Business or Enterprise.',
        403,
        {
          feature: 'auditOrgExport',
          accountId: account._id,
          minimumPlanCode: 'business',
          canPurchase,
        },
      );
    }

    const now = await this.db.primaryTime();
    const historyDays = Math.max(1, plan.features.auditOrgHistoryDays || 30);
    const historyCutoff = new Date(now.getTime() - historyDays * 86_400_000);
    const afterSeq = query.afterSeq ?? (query.cursor && /^\d+$/.test(query.cursor) ? Number(query.cursor) : 0);

    const baseWindowFilter: Record<string, unknown> = {
      orgId,
      at: { $gte: historyCutoff },
      ...retained,
    };

    const earliest = await this.db.collection('audit_events')
      .find({ ...baseWindowFilter, orgSeq: { $gt: 0 } }, { projection: { orgSeq: 1 } })
      .sort({ orgSeq: 1 })
      .limit(1)
      .toArray();
    const earliestAvailableSeq = earliest[0]?.orgSeq ?? null;
    const retentionGapDetected = afterSeq > 0 && earliestAvailableSeq !== null && earliestAvailableSeq > afterSeq + 1;

    const filter: Record<string, unknown> = {
      ...baseWindowFilter,
      orgSeq: { $gt: afterSeq },
    };
    if (query.action) filter.action = query.action;

    const rows = await this.db.collection('audit_events')
      .find(filter)
      .sort({ orgSeq: 1 })
      .limit(query.limit + 1)
      .toArray();
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      schemaVersion: '1.0',
      orgId,
      historyDays,
      retentionGapDetected,
      earliestAvailableSeq,
      items: page.map((e) => ({
        eventId: e.eventId,
        orgId: e.orgId,
        orgSeq: e.orgSeq,
        at: e.at.toISOString(),
        actor: e.actor,
        actorType: e.actorType ?? 'user',
        target: e.target,
        action: e.action,
        outcome: e.outcome,
        requestId: e.requestId ?? null,
        metadata: auditMetadata(e.metadata, e.action),
      })),
      nextCursor: rows.length > query.limit && last?.orgSeq !== undefined ? String(last.orgSeq) : null,
      checkpointSeq: last?.orgSeq ?? afterSeq,
    };
  }
}
