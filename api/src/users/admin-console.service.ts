import { Injectable } from '@nestjs/common';
import type { Filter } from 'mongodb';
import type { AdapterPayload, Grant } from 'oidc-provider';
import { z } from 'zod';
import { auditMetadata } from '../audit/audit-query.js';
import { AuditService } from '../audit/audit.service.js';
import { effectivePermissions, type Permission } from '../authorization/access.guard.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { roleSchema } from '../common/api-input.js';
import { ApiError } from '../common/errors.js';
import { paginationSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { ResetRequestsService } from '../credentials/reset-requests.service.js';
import { Database } from '../database/database.service.js';
import { retained, unexpired } from '../database/deadline.js';
import type { Invitation, OidcObject, PortalSession, Role, User } from '../database/entities.js';
import { GOOGLE_ISSUER } from '../federation/google.service.js';
import { HealthService } from '../health/health.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { grantDenialDigests, grantExpiry, matchesGrantOwner, type GrantBinding } from '../oidc/stored-grant.js';
import { SessionsService, type Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { hasVerifiedEmail, hasVerifiedMailbox } from './email-verification.js';
import { UsersService } from './users.service.js';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractGrantedScopes(payload: AdapterPayload & Pick<Grant, 'openid' | 'rejected'>): string[] {
  const granted = String(payload.openid?.scope ?? '').split(' ').filter(Boolean);
  const rejected = new Set(String(payload.rejected?.openid?.scope ?? '').split(' ').filter(Boolean));
  return [...new Set(granted.filter((scope) => !rejected.has(scope)))];
}

export const invitationsQuerySchema = paginationSchema.extend({
  status: z.enum(['pending', 'accepted', 'revoked']).optional(),
  search: z.string().trim().max(120).optional(),
}).strict();

export const globalSessionsQuerySchema = paginationSchema.extend({
  kind: z.enum(['full', 'recovery']).optional(),
  search: z.string().trim().max(120).optional(),
}).strict();

export const adminRecentAuditSchema = z.object({
  eventId: z.string(),
  at: z.iso.datetime(),
  actor: z.string(),
  target: z.string(),
  action: z.string(),
  outcome: z.enum(['success', 'failure']),
  requestId: z.string().optional(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export const adminOverviewSchema = z.object({
  permissions: z.array(z.string()),
  users: z.object({
    total: z.int(),
    active: z.int(),
    invited: z.int(),
    suspended: z.int(),
    emailVerified: z.int(),
    mfaEnrolled: z.int(),
    totpEnrolled: z.int(),
    passkeyEnrolled: z.int(),
    googleLinked: z.int(),
    roleBreakdown: z.object({
      user: z.int(),
      support: z.int(),
      client_admin: z.int(),
      security_admin: z.int(),
      super_admin: z.int(),
      finance_reviewer: z.int(),
      finance_approver: z.int(),
      finance_operator: z.int(),
      marketing_admin: z.int(),
      settings_admin: z.int(),
    }),
  }).nullable(),
  invitations: z.object({
    pending: z.int(),
    accepted: z.int(),
    revoked: z.int(),
    expired: z.int(),
  }).nullable(),
  sessions: z.object({
    activeTotal: z.int(),
    fullSessions: z.int(),
    recoverySessions: z.int(),
    uniqueActiveUsers: z.int(),
  }).nullable(),
  clients: z.object({
    total: z.int(),
    active: z.int(),
    disabled: z.int(),
    mfaRequired: z.int(),
    trusted: z.int(),
    totalLiveGrants: z.int(),
  }).nullable(),
  recoveries: z.object({
    pending: z.int(),
    approved: z.int(),
    awaitingHold: z.int(),
    readyToComplete: z.int(),
  }).nullable(),
  security24h: z.object({
    signInSucceeded: z.int(),
    signInFailed: z.int(),
    mfaFailed: z.int(),
    adminActions: z.int(),
    recentEvents: z.array(adminRecentAuditSchema),
  }).nullable(),
  system: z.object({
    issuer: z.string(),
    discoveryUrl: z.string(),
    jwksUrl: z.string(),
    googleEnabled: z.boolean(),
    webauthnEnabled: z.boolean(),
    registrationMode: z.string(),
    signingKeyCount: z.int(),
    activeSigningKid: z.string(),
    health: z.object({
      databaseConnected: z.boolean(),
      providerInitialized: z.boolean(),
      mailPending: z.int(),
      mailDead: z.int(),
      grantAuditPending: z.int(),
    }).nullable(),
  }),
});

export const adminUserDetailSchema = z.object({
  user: z.object({
    id: z.string(),
    subject: z.string(),
    email: z.email(),
    emailVerified: z.boolean(),
    emailVerifiedAt: z.iso.datetime().nullable(),
    name: z.string(),
    status: z.enum(['invited', 'active', 'suspended', 'deleted']),
    requireMfaEnrollment: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
  roles: z.array(z.object({
    role: roleSchema,
    assignedBy: z.string(),
    createdAt: z.iso.datetime(),
  })),
  credentials: z.object({
    hasPassword: z.boolean(),
    passwordChangedAt: z.iso.datetime().nullable(),
    totp: z.object({ active: z.literal(true), createdAt: z.iso.datetime() }).nullable(),
    passkeys: z.array(z.object({
      id: z.string(),
      name: z.string(),
      deviceType: z.string(),
      backedUp: z.boolean(),
      createdAt: z.iso.datetime(),
      lastUsedAt: z.iso.datetime().nullable(),
    })),
    remainingRecoveryCodes: z.int(),
    google: z.object({
      linked: z.boolean(),
      linkedAt: z.iso.datetime().nullable(),
    }),
  }),
  sessions: z.array(z.object({
    id: z.string(),
    current: z.boolean(),
    kind: z.enum(['full', 'recovery']),
    amr: z.array(z.string()),
    userAgent: z.string(),
    createdAt: z.iso.datetime(),
    lastSeenAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })),
  applications: z.array(z.object({
    clientId: z.string(),
    name: z.string(),
    scopes: z.array(z.string()),
    offlineAccess: z.boolean(),
    grantCount: z.int(),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })),
  recoveries: z.array(z.object({
    id: z.string(),
    status: z.enum(['pending', 'approved', 'completed', 'cancelled']),
    evidence: z.string(),
    approvalsCount: z.int(),
    notBefore: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    createdAt: z.iso.datetime(),
  })),
  recentActivity: z.array(adminRecentAuditSchema),
});

export const adminInvitationItemSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string(),
  roles: z.array(roleSchema),
  invitedBy: z.string(),
  invitedByEmail: z.string().nullable(),
  invitedByName: z.string().nullable(),
  status: z.enum(['pending', 'accepted', 'revoked']),
  expired: z.boolean(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export const adminGlobalSessionItemSchema = z.object({
  id: z.string(),
  current: z.boolean(),
  userId: z.string(),
  userName: z.string(),
  userEmail: z.string(),
  userStatus: z.enum(['invited', 'active', 'suspended', 'deleted']),
  userRoles: z.array(roleSchema),
  kind: z.enum(['full', 'recovery']),
  amr: z.array(z.string()),
  userAgent: z.string(),
  createdAt: z.iso.datetime(),
  lastSeenAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

export const adminPoliciesSchema = z.object({
  oidc: z.object({
    issuer: z.string(),
    discoveryUrl: z.string(),
    jwksUrl: z.string(),
    authorizationEndpoint: z.string(),
    tokenEndpoint: z.string(),
    userinfoEndpoint: z.string(),
    revocationEndpoint: z.string(),
    endSessionEndpoint: z.string(),
  }),
  authentication: z.object({
    registrationMode: z.string(),
    passwordMinLength: z.int(),
    passwordMaxLength: z.int(),
    googleEnabled: z.boolean(),
    googleAllowSignup: z.boolean(),
    webauthnEnabled: z.boolean(),
    stepUpMaxAgeSeconds: z.int(),
    recoveryApprovalsRequired: z.int(),
    recoveryHoldHours: z.int(),
  }),
  lifetimes: z.object({
    codeTtlSeconds: z.int(),
    accessTokenTtlSeconds: z.int(),
    idTokenTtlSeconds: z.int(),
    interactionTtlSeconds: z.int(),
    sessionIdleSeconds: z.int(),
    sessionAbsoluteSeconds: z.int(),
    adminIdleSeconds: z.int(),
    adminAbsoluteSeconds: z.int(),
    refreshIdleSeconds: z.int(),
    refreshAbsoluteSeconds: z.int(),
    auditRetentionDays: z.int(),
    mailRetentionDays: z.int(),
  }),
  signing: z.object({
    activeSigningKid: z.string(),
    signingKeyIds: z.array(z.string()),
    activatedAtSeconds: z.number().optional(),
    earliestRetireAfterSeconds: z.number().optional(),
  }),
  roles: z.array(z.object({
    role: roleSchema,
    permissions: z.array(z.string()),
    memberCount: z.int().nullable(),
  })),
});

@Injectable()
export class AdminConsoleService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly health: HealthService,
    private readonly auth: AuthorizationService,
    private readonly users: UsersService,
    private readonly sessions: SessionsService,
    private readonly revocations: RevocationService,
    private readonly audit: AuditService,
    private readonly outbox: OutboxService,
    private readonly resets: ResetRequestsService,
    private readonly credentials: CredentialsService,
  ) {}

  private assertAnyAdmin(principal: Principal): Permission[] {
    const perms = effectivePermissions(principal.roles);
    if (!perms.some((p) => p !== 'profile')) {
      throw new ApiError('forbidden', 'You do not have permission to access the admin console.', 403);
    }
    return perms;
  }

  private oidcEndpoints() {
    const issuer = this.settings.issuer.replace(/\/$/, '');
    return {
      issuer,
      discoveryUrl: `${issuer}/.well-known/openid-configuration`,
      jwksUrl: `${issuer}/jwks`,
      authorizationEndpoint: `${issuer}/auth`,
      tokenEndpoint: `${issuer}/token`,
      userinfoEndpoint: `${issuer}/me`,
      revocationEndpoint: `${issuer}/token/revocation`,
      endSessionEndpoint: `${issuer}/session/end`,
    };
  }

  async getOverview(principal: Principal) {
    const perms = this.assertAnyAdmin(principal);
    const canUsers = perms.includes('users:read');
    const canClients = perms.includes('clients:write');
    const canRecovery = perms.includes('recovery:request') || perms.includes('recovery:approve');
    const canAudit = perms.includes('audit:read');
    const signal = AbortSignal.timeout(5000);
    const now = new Date();
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [usersSlice, invitationsSlice, sessionsSlice, clientsSlice, recoveriesSlice, securitySlice, healthSlice] =
      await Promise.all([
        canUsers ? this.readUsersSummary(signal) : Promise.resolve(null),
        canUsers ? this.readInvitationsSummary(now, signal) : Promise.resolve(null),
        canUsers ? this.readSessionsSummary(signal) : Promise.resolve(null),
        canClients ? this.readClientsSummary(signal) : Promise.resolve(null),
        canRecovery ? this.readRecoveriesSummary(now, signal) : Promise.resolve(null),
        canAudit ? this.readSecurity24hSummary(since24h, signal) : Promise.resolve(null),
        canAudit
          ? this.health.diagnostics().then((d) => ({
              databaseConnected: d.databaseConnected,
              providerInitialized: d.providerInitialized,
              mailPending: d.mail.pending,
              mailDead: d.mail.dead,
              grantAuditPending: d.grantRevocationAudit.pending,
            })).catch(() => null)
          : Promise.resolve(null),
      ]);

    const oidc = this.oidcEndpoints();
    return {
      permissions: perms,
      users: usersSlice,
      invitations: invitationsSlice,
      sessions: sessionsSlice,
      clients: clientsSlice,
      recoveries: recoveriesSlice,
      security24h: securitySlice,
      system: {
        issuer: oidc.issuer,
        discoveryUrl: oidc.discoveryUrl,
        jwksUrl: oidc.jwksUrl,
        googleEnabled: this.settings.get('KSSO_GOOGLE_ENABLED'),
        webauthnEnabled: this.settings.get('KSSO_WEBAUTHN_ENABLED'),
        registrationMode: this.settings.get('KSSO_REGISTRATION_MODE'),
        signingKeyCount: this.keys.signingJwks.keys.length,
        activeSigningKid: this.keys.activeSigningKid,
        health: healthSlice,
      },
    };
  }

  private async readUsersSummary(signal: AbortSignal) {
    const [statusRows, totpIds, passkeyIds, googleIds, roleRows] = await Promise.all([
      this.db.collection('users').aggregate<{ _id: string; count: number; verified: number }>([
        { $match: { status: { $ne: 'deleted' } } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            verified: { $sum: { $cond: [{ $eq: [{ $type: '$emailVerifiedAt' }, 'date'] }, 1, 0] } },
          },
        },
      ], { maxTimeMS: 3000, signal }).toArray(),
      this.db.collection('mfa_factors').distinct('userId', { status: 'active' }),
      this.db.collection('webauthn_credentials').distinct('userId', {}),
      this.db.collection('external_identities').distinct('userId', { issuer: GOOGLE_ISSUER }),
      this.db.collection('role_assignments').aggregate<{ _id: Role; count: number }>([
        { $match: { scope: 'global' } },
        { $group: { _id: '$role', count: { $sum: 1 } } },
      ], { maxTimeMS: 3000, signal }).toArray(),
    ]);

    const byStatus = new Map(statusRows.map((r) => [r._id, r]));
    const active = byStatus.get('active')?.count ?? 0;
    const invited = byStatus.get('invited')?.count ?? 0;
    const suspended = byStatus.get('suspended')?.count ?? 0;
    const total = active + invited + suspended;
    const emailVerified = statusRows.reduce((sum, row) => sum + row.verified, 0);
    const mfaSet = new Set<string>([...totpIds, ...passkeyIds]);
    const roleMap = new Map(roleRows.map((r) => [r._id, r.count]));

    return {
      total,
      active,
      invited,
      suspended,
      emailVerified,
      mfaEnrolled: mfaSet.size,
      totpEnrolled: totpIds.length,
      passkeyEnrolled: passkeyIds.length,
      googleLinked: googleIds.length,
      roleBreakdown: {
        user: roleMap.get('user') ?? 0,
        support: roleMap.get('support') ?? 0,
        client_admin: roleMap.get('client_admin') ?? 0,
        security_admin: roleMap.get('security_admin') ?? 0,
        super_admin: roleMap.get('super_admin') ?? 0,
        finance_reviewer: roleMap.get('finance_reviewer') ?? 0,
        finance_approver: roleMap.get('finance_approver') ?? 0,
        finance_operator: roleMap.get('finance_operator') ?? 0,
        marketing_admin: roleMap.get('marketing_admin') ?? 0,
        settings_admin: roleMap.get('settings_admin') ?? 0,
      },
    };
  }

  private async readInvitationsSummary(now: Date, signal: AbortSignal) {
    const rows = await this.db.collection('invitations').aggregate<{ status: Invitation['status']; expired: boolean; count: number }>([
      {
        $group: {
          _id: {
            status: '$status',
            expired: { $and: [{ $eq: ['$status', 'pending'] }, { $lte: ['$expiresAt', now] }] },
          },
          count: { $sum: 1 },
        },
      },
      { $project: { _id: 0, status: '$_id.status', expired: '$_id.expired', count: 1 } },
    ], { maxTimeMS: 3000, signal }).toArray();

    let pending = 0;
    let accepted = 0;
    let revoked = 0;
    let expired = 0;
    for (const row of rows) {
      if (row.status === 'pending') {
        if (row.expired) expired += row.count;
        else pending += row.count;
      } else if (row.status === 'accepted') accepted += row.count;
      else if (row.status === 'revoked') revoked += row.count;
    }
    return { pending, accepted, revoked, expired };
  }

  private async readSessionsSummary(signal: AbortSignal) {
    const rows = await this.db.collection('portal_sessions').aggregate<{
      _id: string;
      userId: string;
      kind: PortalSession['kind'];
    }>([
      {
        $match: {
          revokedAt: { $exists: false },
          expiresAt: { $type: 'date' },
          $expr: { $gt: ['$expiresAt', '$$NOW'] },
        },
      },
      {
        $lookup: {
          from: 'browser_bindings',
          localField: 'browserDigest',
          foreignField: 'digest',
          as: 'binding',
          pipeline: [{ $match: unexpired() }, { $project: { _id: 1 } }],
        },
      },
      { $match: { 'binding.0': { $exists: true } } },
      {
        $lookup: {
          from: 'users',
          localField: 'userId',
          foreignField: '_id',
          as: 'user',
          let: { sv: '$sessionVersion', cv: '$credentialVersion' },
          pipeline: [
            {
              $match: {
                status: 'active',
                $expr: { $and: [{ $eq: ['$sessionVersion', '$$sv'] }, { $eq: ['$credentialVersion', '$$cv'] }] },
              },
            },
            { $project: { _id: 1 } },
          ],
        },
      },
      { $match: { 'user.0': { $exists: true } } },
      { $project: { userId: 1, kind: 1 } },
    ], { maxTimeMS: 3000, signal }).toArray();

    const uniqueUsers = new Set<string>();
    let fullSessions = 0;
    let recoverySessions = 0;
    for (const row of rows) {
      uniqueUsers.add(row.userId);
      if (row.kind === 'recovery') recoverySessions += 1;
      else fullSessions += 1;
    }
    return {
      activeTotal: rows.length,
      fullSessions,
      recoverySessions,
      uniqueActiveUsers: uniqueUsers.size,
    };
  }

  private async readClientsSummary(signal: AbortSignal) {
    const portalClientId = this.settings.get('KSSO_PORTAL_CLIENT_ID');
    const [policies, grantCount] = await Promise.all([
      this.db.collection('client_policies').find(
        { clientId: { $ne: portalClientId } },
        { projection: { status: 1, requireMfa: 1, consent: 1 }, signal },
      ).toArray(),
      this.db.collection('oidc_objects').countDocuments({
        kind: 'Grant',
        clientId: { $type: 'string', $ne: portalClientId },
        destroyedAt: { $exists: false },
        ...unexpired(),
      }),
    ]);

    let active = 0;
    let disabled = 0;
    let mfaRequired = 0;
    let trusted = 0;
    for (const p of policies) {
      if (p.status === 'active') active += 1;
      else disabled += 1;
      if (p.requireMfa) mfaRequired += 1;
      if (p.consent === 'trusted') trusted += 1;
    }
    return {
      total: policies.length,
      active,
      disabled,
      mfaRequired,
      trusted,
      totalLiveGrants: grantCount,
    };
  }

  private async readRecoveriesSummary(now: Date, signal: AbortSignal) {
    const rows = await this.db.collection('recovery_requests').find(
      { status: { $in: ['pending', 'approved'] }, expiresAt: { $gt: now } },
      { projection: { status: 1, notBefore: 1 }, signal },
    ).toArray();

    let pending = 0;
    let approved = 0;
    let awaitingHold = 0;
    let readyToComplete = 0;
    for (const row of rows) {
      if (row.status === 'pending') pending += 1;
      else if (row.status === 'approved') {
        approved += 1;
        if (row.notBefore instanceof Date && row.notBefore <= now) readyToComplete += 1;
        else awaitingHold += 1;
      }
    }
    return { pending, approved, awaitingHold, readyToComplete };
  }

  private async readSecurity24hSummary(since: Date, signal: AbortSignal) {
    const [counts, recent] = await Promise.all([
      this.db.collection('audit_events').aggregate<{ _id: { action: string; outcome: string }; count: number }>([
        { $match: { ...retained, at: { $gte: since } } },
        { $group: { _id: { action: '$action', outcome: '$outcome' }, count: { $sum: 1 } } },
      ], { maxTimeMS: 3000, signal }).toArray(),
      this.db.collection('audit_events').find(
        { ...retained },
        { projection: { eventId: 1, at: 1, actor: 1, target: 1, action: 1, outcome: 1, requestId: 1, metadata: 1 }, signal },
      ).sort({ at: -1, _id: -1 }).limit(12).toArray(),
    ]);

    let signInSucceeded = 0;
    let signInFailed = 0;
    let mfaFailed = 0;
    let adminActions = 0;
    for (const row of counts) {
      const { action, outcome } = row._id;
      if ((action === 'authentication.completed' || action === 'portal.signed_in') && outcome === 'success') {
        signInSucceeded += row.count;
      } else if (
        (action === 'authentication.password_failed' || action === 'authentication.google_failed') &&
        outcome === 'failure'
      ) {
        signInFailed += row.count;
      } else if (
        (action === 'authentication.mfa_failed' || action === 'authentication.recovery_failed') &&
        outcome === 'failure'
      ) {
        mfaFailed += row.count;
      } else if (
        action.startsWith('admin.') ||
        action.startsWith('client.') ||
        action.startsWith('recovery.') ||
        action === 'account.invited'
      ) {
        adminActions += row.count;
      }
    }

    return {
      signInSucceeded,
      signInFailed,
      mfaFailed,
      adminActions,
      recentEvents: recent.map((row) => ({
        eventId: row.eventId,
        at: row.at instanceof Date ? row.at.toISOString() : new Date().toISOString(),
        actor: row.actor,
        target: row.target,
        action: row.action,
        outcome: row.outcome,
        requestId: row.requestId ?? undefined,
        metadata: auditMetadata(row.metadata, row.action),
      })),
    };
  }

  async getUserDetail(principal: Principal, userId: string) {
    const signal = AbortSignal.timeout(5000);
    const user = await this.users.findById(userId);
    if (!user) throw new ApiError('not_found', 'Account not found.', 404);

    const [
      roleDocs,
      passwordDoc,
      totpDoc,
      passkeyDocs,
      remainingRecoveryCodes,
      googleDoc,
      recoveryDocs,
      auditDocs,
    ] = await Promise.all([
      this.db.collection('role_assignments').find(
        { userId, scope: 'global' },
        { projection: { role: 1, assignedBy: 1, createdAt: 1 }, signal },
      ).toArray(),
      this.db.collection('password_credentials').findOne(
        { userId },
        { projection: { changedAt: 1 }, signal },
      ),
      this.db.collection('mfa_factors').findOne(
        { userId, status: 'active' },
        { projection: { createdAt: 1 }, signal },
      ),
      this.db.collection('webauthn_credentials').find(
        { userId },
        { projection: { _id: 1, name: 1, deviceType: 1, backedUp: 1, createdAt: 1, lastUsedAt: 1 }, signal },
      ).sort({ createdAt: -1 }).toArray(),
      this.db.collection('recovery_codes').countDocuments({ userId, usedAt: { $exists: false } }),
      this.db.collection('external_identities').findOne(
        { userId, issuer: GOOGLE_ISSUER },
        { projection: { createdAt: 1 }, signal },
      ),
      this.db.collection('recovery_requests').find(
        { userId },
        { projection: { _id: 1, status: 1, evidence: 1, approvals: 1, notBefore: 1, expiresAt: 1, createdAt: 1 }, signal },
      ).sort({ createdAt: -1 }).limit(10).toArray(),
      this.db.collection('audit_events').find(
        { ...retained, $or: [{ actor: userId }, { target: userId }] },
        { projection: { eventId: 1, at: 1, actor: 1, target: 1, action: 1, outcome: 1, requestId: 1, metadata: 1 }, signal },
      ).sort({ at: -1, _id: -1 }).limit(25).toArray(),
    ]);

    const roles: Role[] = roleDocs.map((r) => r.role);

    const [sessionRows, applications] = await Promise.all([
      this.db.collection('portal_sessions').aggregate<
        Pick<PortalSession, '_id' | 'kind' | 'amr' | 'userAgent' | 'createdAt' | 'lastSeenAt' | 'expiresAt'>
      >([
        {
          $match: {
            userId,
            sessionVersion: user.sessionVersion,
            credentialVersion: user.credentialVersion,
            $or: [this.sessions.live(roles, 'full'), this.sessions.live(roles, 'recovery')],
          },
        },
        {
          $lookup: {
            from: 'browser_bindings',
            localField: 'browserDigest',
            foreignField: 'digest',
            as: 'binding',
            pipeline: [{ $match: unexpired() }, { $project: { _id: 0, expiresAt: 1 } }],
          },
        },
        { $unwind: '$binding' },
        { $sort: { lastSeenAt: -1 } },
        { $limit: 50 },
        {
          $project: {
            kind: 1,
            amr: 1,
            userAgent: 1,
            createdAt: 1,
            lastSeenAt: 1,
            expiresAt: { $min: ['$expiresAt', '$binding.expiresAt'] },
          },
        },
      ], { maxTimeMS: 3000, signal }).toArray(),
      this.readUserApplications(user, signal),
    ]);

    return {
      user: {
        id: user._id,
        subject: user.subject,
        email: user.email,
        emailVerified: hasVerifiedEmail(user),
        emailVerifiedAt: user.emailVerifiedAt instanceof Date ? user.emailVerifiedAt.toISOString() : null,
        name: user.name,
        status: user.status,
        requireMfaEnrollment: Boolean(user.requireMfaEnrollment),
        createdAt: user.createdAt.toISOString(),
        updatedAt: user.updatedAt.toISOString(),
      },
      roles: roleDocs.map((r) => ({
        role: r.role,
        assignedBy: r.assignedBy,
        createdAt: r.createdAt.toISOString(),
      })),
      credentials: {
        hasPassword: Boolean(passwordDoc),
        passwordChangedAt: passwordDoc?.changedAt instanceof Date ? passwordDoc.changedAt.toISOString() : null,
        totp: totpDoc ? { active: true as const, createdAt: totpDoc.createdAt.toISOString() } : null,
        passkeys: passkeyDocs.map((pk) => ({
          id: pk._id,
          name: pk.name,
          deviceType: pk.deviceType,
          backedUp: Boolean(pk.backedUp),
          createdAt: pk.createdAt.toISOString(),
          lastUsedAt: pk.lastUsedAt instanceof Date ? pk.lastUsedAt.toISOString() : null,
        })),
        remainingRecoveryCodes,
        google: {
          linked: Boolean(googleDoc),
          linkedAt: googleDoc?.createdAt instanceof Date ? googleDoc.createdAt.toISOString() : null,
        },
      },
      sessions: sessionRows.map((s) => ({
        id: s._id,
        current: s._id === principal.session._id,
        kind: s.kind,
        amr: Array.isArray(s.amr) ? s.amr : [],
        userAgent: s.userAgent ?? '',
        createdAt: s.createdAt.toISOString(),
        lastSeenAt: s.lastSeenAt.toISOString(),
        expiresAt: this.sessions.absoluteExpiry(s, roles).toISOString(),
      })),
      applications,
      recoveries: recoveryDocs.map((rec) => ({
        id: rec._id,
        status: rec.status,
        evidence: rec.evidence,
        approvalsCount: Array.isArray(rec.approvals) ? rec.approvals.length : 0,
        notBefore: rec.notBefore.toISOString(),
        expiresAt: rec.expiresAt.toISOString(),
        createdAt: rec.createdAt.toISOString(),
      })),
      recentActivity: auditDocs.map((row) => ({
        eventId: row.eventId,
        at: row.at instanceof Date ? row.at.toISOString() : new Date().toISOString(),
        actor: row.actor,
        target: row.target,
        action: row.action,
        outcome: row.outcome,
        requestId: row.requestId ?? undefined,
        metadata: auditMetadata(row.metadata, row.action),
      })),
    };
  }

  private async readUserApplications(user: User, signal: AbortSignal) {
    type Candidate = GrantBinding & Pick<OidcObject, '_id' | 'payload' | 'grantIdDigest' | 'createdAt'> & {
      clientId: string;
      name: string;
      asOf: Date;
    };
    const portalClientId = this.settings.get('KSSO_PORTAL_CLIENT_ID');
    const rows = await this.db.collection('oidc_objects').aggregate<Candidate>([
      {
        $match: {
          kind: 'Grant',
          accountId: user._id,
          accountVersion: user.sessionVersion,
          destroyedAt: { $exists: false },
          ...unexpired(),
          clientId: { $type: 'string', $ne: portalClientId },
        },
      },
      {
        $lookup: {
          from: 'client_policies',
          localField: 'clientId',
          foreignField: 'clientId',
          as: 'policy',
          let: { grantVersion: '$clientVersion' },
          pipeline: [
            { $match: { status: 'active', $expr: { $eq: ['$version', '$$grantVersion'] } } },
            { $project: { _id: 0, name: 1 } },
          ],
        },
      },
      { $unwind: '$policy' },
      {
        $project: {
          clientId: 1,
          accountId: 1,
          accountVersion: 1,
          clientVersion: 1,
          payload: 1,
          grantIdDigest: 1,
          createdAt: 1,
          expiresAt: 1,
          name: '$policy.name',
          asOf: '$$NOW',
        },
      },
      { $limit: 100 },
    ], { maxTimeMS: 3000, signal }).toArray();

    const candidates: Array<{
      clientId: string;
      name: string;
      scopes: string[];
      createdAt: Date;
      expiresAt: Date;
      digests: string[];
    }> = [];

    for (const row of rows) {
      const payload = this.keys.open<AdapterPayload & Pick<Grant, 'openid' | 'rejected'>>(row.payload, `oidc:Grant:${row._id}`);
      const exp = grantExpiry(row.expiresAt, payload);
      if (!matchesGrantOwner(row, payload) || !(exp > row.asOf)) continue;
      const digests = grantDenialDigests(this.keys, payload.jti, row.grantIdDigest);
      if (!digests.length) continue;
      candidates.push({
        clientId: row.clientId,
        name: row.name,
        scopes: extractGrantedScopes(payload),
        createdAt: row.createdAt,
        expiresAt: exp,
        digests,
      });
    }

    if (!candidates.length) return [];
    const allDigests = [...new Set(candidates.flatMap((c) => c.digests))];
    const markers = await this.db.collection('revoked_grants').find(
      { grantIdDigest: { $in: allDigests } },
      { projection: { _id: 0, grantIdDigest: 1 }, signal },
    ).toArray();
    const revoked = new Set(markers.map((m) => m.grantIdDigest));

    const grouped = new Map<string, {
      clientId: string;
      name: string;
      scopes: Set<string>;
      grantCount: number;
      createdAt: Date;
      expiresAt: Date;
    }>();

    for (const c of candidates) {
      if (c.digests.some((d) => revoked.has(d))) continue;
      const existing = grouped.get(c.clientId);
      if (!existing) {
        grouped.set(c.clientId, {
          clientId: c.clientId,
          name: c.name,
          scopes: new Set(c.scopes),
          grantCount: 1,
          createdAt: c.createdAt,
          expiresAt: c.expiresAt,
        });
      } else {
        for (const s of c.scopes) existing.scopes.add(s);
        existing.grantCount += 1;
        if (c.createdAt < existing.createdAt) existing.createdAt = c.createdAt;
        if (c.expiresAt > existing.expiresAt) existing.expiresAt = c.expiresAt;
      }
    }

    return [...grouped.values()].map((item) => {
      const scopes = [...item.scopes];
      return {
        clientId: item.clientId,
        name: item.name,
        scopes,
        offlineAccess: scopes.includes('offline_access'),
        grantCount: item.grantCount,
        createdAt: item.createdAt.toISOString(),
        expiresAt: item.expiresAt.toISOString(),
      };
    });
  }

  async revokeUserAllSessions(principal: Principal, userId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.users.findById(userId, session);
      if (!target || target.status === 'deleted') throw new ApiError('not_found', 'Account not found.', 404);
      await this.revocations.account(userId, 'admin_session_revocation', session, principal.user._id);
      await this.outbox.notify(
        target.email,
        'K-SSO sessions signed out',
        'An administrator signed out all active sessions on your K-SSO account. Sign in again to continue.',
        session,
      );
      return true;
    });
  }

  async revokeUserSession(principal: Principal, userId: string, sessionId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.db.collection('portal_sessions').findOneAndUpdate(
        { _id: sessionId, userId, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Session not found.', 404);
      for (const grantId of target.grantIds) {
        await this.revocations.grant(grantId, 'admin_session_revocation', session, principal.user._id);
      }
      await this.audit.record(
        { actor: principal.user._id, target: userId, action: 'account.session_revoked', metadata: { reason: 'admin_session_revocation' } },
        session,
      );
      return true;
    });
  }

  async revokeUserApplication(principal: Principal, userId: string, clientId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.users.findById(userId, session);
      if (!target) throw new ApiError('not_found', 'Account not found.', 404);
      const grants = await this.db.collection('oidc_objects').find(
        { kind: 'Grant', accountId: userId, clientId, destroyedAt: { $exists: false } },
        { session, projection: { _id: 1, payload: 1 } },
      ).toArray();
      let count = 0;
      for (const row of grants) {
        const payload = this.keys.open<AdapterPayload>(row.payload, `oidc:Grant:${row._id}`);
        if (typeof payload.jti === 'string' && payload.jti) {
          await this.revocations.grant(payload.jti, 'admin_user_application_revocation', session, principal.user._id);
          count += 1;
        }
      }
      await this.audit.record(
        { actor: principal.user._id, target: userId, action: 'client.user_revoked', metadata: { clientId, count } },
        session,
      );
      return true;
    });
  }

  async sendUserPasswordReset(principal: Principal, userId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.users.findById(userId, session);
      if (!target || target.status === 'deleted') throw new ApiError('not_found', 'Account not found.', 404);
      if (target.status !== 'active' || !hasVerifiedMailbox(target)) {
        throw new ApiError('account_unavailable', 'Only active accounts with a verified email can receive a password reset link.', 409);
      }
      await this.resets.issueForAccount(target, session, principal.user._id);
      return true;
    });
  }

  async listInvitations(query: { cursor?: string; limit: number; status?: Invitation['status']; search?: string }) {
    const signal = AbortSignal.timeout(5000);
    const filter: Filter<Invitation> = {
      ...(query.cursor ? { _id: { $gt: query.cursor } } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    if (query.search) {
      const rx = new RegExp(escapeRegex(query.search), 'i');
      filter.$or = [{ email: rx }, { name: rx }];
    }
    const rows = await this.db.collection('invitations').aggregate<
      Pick<Invitation, '_id' | 'email' | 'name' | 'roles' | 'invitedBy' | 'status' | 'createdAt' | 'expiresAt'> & {
        inviter?: { email: string; name: string };
      }
    >([
      { $match: filter },
      { $sort: { _id: 1 } },
      { $limit: query.limit + 1 },
      {
        $lookup: {
          from: 'users',
          localField: 'invitedBy',
          foreignField: '_id',
          as: 'inviterDoc',
          pipeline: [{ $project: { _id: 0, email: 1, name: 1 } }],
        },
      },
      {
        $project: {
          email: 1,
          name: 1,
          roles: 1,
          invitedBy: 1,
          status: 1,
          createdAt: 1,
          expiresAt: 1,
          inviter: { $arrayElemAt: ['$inviterDoc', 0] },
        },
      },
    ], { maxTimeMS: 5000, signal }).toArray();

    const now = Date.now();
    const page = rows.slice(0, query.limit);
    return {
      items: page.map((item) => ({
        id: item._id,
        email: item.email,
        name: item.name,
        roles: item.roles,
        invitedBy: item.invitedBy,
        invitedByEmail: item.inviter?.email ?? null,
        invitedByName: item.inviter?.name ?? null,
        status: item.status,
        expired: item.status === 'pending' && item.expiresAt.getTime() <= now,
        createdAt: item.createdAt.toISOString(),
        expiresAt: item.expiresAt.toISOString(),
      })),
      nextCursor: rows.length > query.limit ? page.at(-1)!._id : null,
    };
  }

  async revokeInvitation(principal: Principal, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.auth.lock(principal, session, { permission: 'users:invite', fresh: true, mfa: true });
      const target = await this.db.collection('invitations').findOneAndUpdate(
        { _id: id, status: 'pending' },
        { $set: { status: 'revoked' } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Pending invitation not found.', 404);
      await this.audit.record(
        { actor: principal.user._id, target: id, action: 'admin.invitation_revoked', metadata: { invitationId: id } },
        session,
      );
      return true;
    });
  }

  async resendInvitation(principal: Principal, id: string): Promise<void> {
    const existing = await this.db.collection('invitations').findOne(
      { _id: id },
      { projection: { email: 1, name: 1, roles: 1, status: 1 } },
    );
    if (!existing) throw new ApiError('not_found', 'Invitation not found.', 404);
    if (existing.status === 'accepted') {
      throw new ApiError('invitation_accepted', 'This invitation was already accepted.', 409);
    }
    const roles: Role[] = existing.roles.length > 0 ? existing.roles : ['user'];
    await this.credentials.invitation({ email: existing.email, name: existing.name, roles }, principal);
  }

  async listGlobalSessions(principal: Principal, query: { cursor?: string; limit: number; kind?: PortalSession['kind']; search?: string }) {
    const signal = AbortSignal.timeout(5000);
    const searchRx = query.search ? new RegExp(escapeRegex(query.search), 'i') : null;

    type AggRow = Pick<PortalSession, '_id' | 'userId' | 'kind' | 'amr' | 'userAgent' | 'createdAt' | 'lastSeenAt' | 'expiresAt'> & {
      user: Pick<User, 'name' | 'email' | 'status'>;
      userRoles: Role[];
    };

    const rows = await this.db.collection('portal_sessions').aggregate<AggRow>([
      {
        $match: {
          revokedAt: { $exists: false },
          expiresAt: { $type: 'date' },
          $expr: { $gt: ['$expiresAt', '$$NOW'] },
          ...(query.cursor ? { _id: { $gt: query.cursor } } : {}),
          ...(query.kind ? { kind: query.kind } : {}),
        },
      },
      { $sort: { _id: 1 } },
      {
        $lookup: {
          from: 'browser_bindings',
          localField: 'browserDigest',
          foreignField: 'digest',
          as: 'binding',
          pipeline: [{ $match: unexpired() }, { $project: { _id: 0, expiresAt: 1 } }],
        },
      },
      { $unwind: '$binding' },
      {
        $lookup: {
          from: 'users',
          localField: 'userId',
          foreignField: '_id',
          as: 'userDoc',
          let: { sv: '$sessionVersion', cv: '$credentialVersion' },
          pipeline: [
            {
              $match: {
                status: 'active',
                $expr: { $and: [{ $eq: ['$sessionVersion', '$$sv'] }, { $eq: ['$credentialVersion', '$$cv'] }] },
              },
            },
            { $project: { _id: 0, name: 1, email: 1, status: 1 } },
          ],
        },
      },
      { $unwind: '$userDoc' },
      ...(searchRx
        ? [{ $match: { $or: [{ 'userDoc.email': searchRx }, { 'userDoc.name': searchRx }, { userAgent: searchRx }] } }]
        : []),
      {
        $lookup: {
          from: 'role_assignments',
          localField: 'userId',
          foreignField: 'userId',
          as: 'roleDocs',
          pipeline: [{ $match: { scope: 'global' } }, { $project: { _id: 0, role: 1 } }],
        },
      },
      { $limit: query.limit + 1 },
      {
        $project: {
          userId: 1,
          kind: 1,
          amr: 1,
          userAgent: 1,
          createdAt: 1,
          lastSeenAt: 1,
          expiresAt: { $min: ['$expiresAt', '$binding.expiresAt'] },
          user: '$userDoc',
          userRoles: '$roleDocs.role',
        },
      },
    ], { maxTimeMS: 5000, signal }).toArray();

    const page = rows.slice(0, query.limit);
    return {
      items: page.map((row) => ({
        id: row._id,
        current: row._id === principal.session._id,
        userId: row.userId,
        userName: row.user.name,
        userEmail: row.user.email,
        userStatus: row.user.status,
        userRoles: row.userRoles,
        kind: row.kind,
        amr: Array.isArray(row.amr) ? row.amr : [],
        userAgent: row.userAgent ?? '',
        createdAt: row.createdAt.toISOString(),
        lastSeenAt: row.lastSeenAt.toISOString(),
        expiresAt: this.sessions.absoluteExpiry(row, row.userRoles).toISOString(),
      })),
      nextCursor: rows.length > query.limit ? page.at(-1)!._id : null,
    };
  }

  async revokeGlobalSession(principal: Principal, sessionId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.auth.lock(principal, session, { permission: 'users:suspend', fresh: true, mfa: true });
      const target = await this.db.collection('portal_sessions').findOneAndUpdate(
        { _id: sessionId, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Session not found.', 404);
      for (const grantId of target.grantIds) {
        await this.revocations.grant(grantId, 'admin_session_revocation', session, principal.user._id);
      }
      await this.audit.record(
        { actor: principal.user._id, target: target.userId, action: 'account.session_revoked', metadata: { reason: 'admin_session_revocation' } },
        session,
      );
      return true;
    });
  }

  async getPolicies(principal: Principal) {
    const perms = this.assertAnyAdmin(principal);
    const canUsers = perms.includes('users:read');
    const signal = AbortSignal.timeout(5000);

    const roleCounts = canUsers
      ? await this.db.collection('role_assignments').aggregate<{ _id: Role; count: number }>([
          { $match: { scope: 'global' } },
          { $group: { _id: '$role', count: { $sum: 1 } } },
        ], { maxTimeMS: 3000, signal }).toArray()
      : null;

    const countMap = roleCounts ? new Map(roleCounts.map((r) => [r._id, r.count])) : null;

    return {
      oidc: this.oidcEndpoints(),
      authentication: {
        registrationMode: this.settings.get('KSSO_REGISTRATION_MODE'),
        passwordMinLength: this.settings.get('KSSO_PASSWORD_MIN_LENGTH'),
        passwordMaxLength: this.settings.get('KSSO_PASSWORD_MAX_LENGTH'),
        googleEnabled: this.settings.get('KSSO_GOOGLE_ENABLED'),
        googleAllowSignup: this.settings.get('KSSO_GOOGLE_ALLOW_SIGNUP'),
        webauthnEnabled: this.settings.get('KSSO_WEBAUTHN_ENABLED'),
        stepUpMaxAgeSeconds: this.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS'),
        recoveryApprovalsRequired: 2,
        recoveryHoldHours: 24,
      },
      lifetimes: {
        codeTtlSeconds: this.settings.get('KSSO_CODE_TTL_SECONDS'),
        accessTokenTtlSeconds: this.settings.get('KSSO_ACCESS_TOKEN_TTL_SECONDS'),
        idTokenTtlSeconds: this.settings.get('KSSO_ID_TOKEN_TTL_SECONDS'),
        interactionTtlSeconds: this.settings.get('KSSO_INTERACTION_TTL_SECONDS'),
        sessionIdleSeconds: this.settings.get('KSSO_SESSION_IDLE_SECONDS'),
        sessionAbsoluteSeconds: this.settings.get('KSSO_SESSION_ABSOLUTE_SECONDS'),
        adminIdleSeconds: this.settings.get('KSSO_ADMIN_IDLE_SECONDS'),
        adminAbsoluteSeconds: this.settings.get('KSSO_ADMIN_ABSOLUTE_SECONDS'),
        refreshIdleSeconds: this.settings.get('KSSO_REFRESH_IDLE_SECONDS'),
        refreshAbsoluteSeconds: this.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS'),
        auditRetentionDays: this.settings.get('KSSO_AUDIT_RETENTION_DAYS'),
        mailRetentionDays: this.settings.get('KSSO_MAIL_RETENTION_DAYS'),
      },
      signing: {
        activeSigningKid: this.keys.activeSigningKid,
        signingKeyIds: this.keys.signingJwks.keys.map((key) => key.kid),
        ...this.keys.signingSchedule,
      },
      roles: roleSchema.options.map((role) => ({
        role,
        permissions: effectivePermissions([role]),
        memberCount: countMap ? (countMap.get(role) ?? 0) : null,
      })),
    };
  }
}
