import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import { auditMetadata } from '../audit/audit-query.js';
import { AuditService } from '../audit/audit.service.js';
import { effectivePermissions, type Permission } from '../authorization/access.guard.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError } from '../common/errors.js';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import type { McpToken, Role, User } from '../database/entities.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AccountService } from '../users/account.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { UsersService } from '../users/users.service.js';
import {
  allowedMcpScopesForPermissions,
  canGrantMcpScope,
  isPersonalMcpScope,
  mcpScopeSchema,
  PERSONAL_MCP_SCOPES,
  type McpAudience,
  type McpScope,
} from './mcp-scopes.js';

export const MCP_TOKEN_PREFIX = 'ksso_mcp_';
const MAX_ACTIVE_TOKENS_PER_USER = 25;

export const createMcpTokenSchema = z.object({
  name: z.string().trim().min(2).max(80),
  description: z.string().trim().max(240).optional().default(''),
  scopes: z.array(mcpScopeSchema).min(1).max(8),
  expiresInDays: z.number().int().min(1).max(365).default(30),
}).strict();

export const mcpTokenViewSchema = z.object({
  id: z.string(),
  prefix: z.string(),
  name: z.string(),
  description: z.string(),
  ownerId: z.string(),
  ownerEmail: z.string().nullable(),
  ownerName: z.string().nullable(),
  scopes: z.array(mcpScopeSchema),
  status: z.enum(['active', 'revoked', 'expired']),
  usageCount: z.int(),
  lastUsedAt: z.iso.datetime().nullable(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
  createdAt: z.iso.datetime(),
});

export type McpTokenView = z.output<typeof mcpTokenViewSchema>;

export interface McpPrincipal {
  tokenId: string;
  tokenName: string;
  user: User;
  roles: Role[];
  permissions: Permission[];
  scopes: McpScope[];
}

@Injectable()
export class McpTokensService {
  private collectionReady = false;

  constructor(
    private readonly db: Database,
    private readonly keys: KeyringService,
    private readonly auth: AuthorizationService,
    private readonly account: AccountService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
  ) {}

  private async ensureCollection(): Promise<void> {
    if (this.collectionReady || !this.db.connection.db) return;
    try {
      await this.db.connection.db.createCollection('mcp_tokens');
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 48)) {
        // Ignore NamespaceExists (48) or restricted createCollection; insert/find still works on MongoDB 4.4+.
      }
    }
    this.collectionReady = true;
  }

  private assertAudienceAccess(principal: Principal, audience: McpAudience): Permission[] {
    const perms = effectivePermissions(principal.roles);
    if (audience === 'internal' && !perms.some((p) => p !== 'profile')) {
      throw new ApiError('forbidden', 'Administrator privileges are required for organization MCP access.', 403);
    }
    if (audience === 'personal' && !perms.includes('profile')) {
      throw new ApiError('forbidden', 'You do not have permission to access personal MCP.', 403);
    }
    return perms;
  }

  private toView(
    doc: McpToken,
    nowMs: number,
    owner?: { email: string; name: string } | null,
  ): McpTokenView {
    const status = doc.revokedAt
      ? 'revoked'
      : doc.expiresAt.getTime() <= nowMs
        ? 'expired'
        : 'active';
    return {
      id: doc._id,
      prefix: doc.prefix,
      name: doc.name,
      description: doc.description ?? '',
      ownerId: doc.ownerId,
      ownerEmail: owner?.email ?? null,
      ownerName: owner?.name ?? null,
      scopes: doc.scopes.filter((s): s is McpScope => mcpScopeSchema.safeParse(s).success),
      status,
      usageCount: doc.usageCount ?? 0,
      lastUsedAt: doc.lastUsedAt instanceof Date ? doc.lastUsedAt.toISOString() : null,
      expiresAt: doc.expiresAt.toISOString(),
      revokedAt: doc.revokedAt instanceof Date ? doc.revokedAt.toISOString() : null,
      createdAt: doc.createdAt.toISOString(),
    };
  }

  async createToken(
    principal: Principal,
    input: z.infer<typeof createMcpTokenSchema>,
    audience: McpAudience = 'internal',
  ) {
    await this.ensureCollection();
    const uniqueScopes = [...new Set(input.scopes)];
    const raw = `${MCP_TOKEN_PREFIX}${this.keys.random(32)}`;
    const prefix = `${raw.slice(0, 16)}...`;
    const digest = this.keys.digest('mcp_token', raw);

    const record = await this.db.transaction(async (session) => {
      const current = audience === 'internal'
        ? await this.auth.lock(principal, session, { fresh: true, mfa: true })
        : await this.account.sensitive(principal, session);
      const perms = this.assertAudienceAccess(current, audience);
      const unauthorized = uniqueScopes.filter((scope) => !canGrantMcpScope(perms, scope, audience));
      if (unauthorized.length > 0) {
        throw new ApiError(
          'forbidden',
          `Your role does not permit granting MCP scope(s): ${unauthorized.join(', ')}.`,
          403,
        );
      }

      const now = await this.db.primaryTime(session);
      const activeCount = await this.db.collection('mcp_tokens').countDocuments(
        { ownerId: current.user._id, revokedAt: { $exists: false }, expiresAt: { $gt: now } },
        { session },
      );
      if (activeCount >= MAX_ACTIVE_TOKENS_PER_USER) {
        throw new ApiError(
          'quota_exceeded',
          `Maximum of ${MAX_ACTIVE_TOKENS_PER_USER} active MCP tokens reached. Revoke unused tokens first.`,
          409,
        );
      }

      const doc: McpToken = {
        _id: randomUUID(),
        digest,
        prefix,
        name: input.name,
        description: input.description ?? '',
        ownerId: current.user._id,
        scopes: uniqueScopes,
        expiresAt: new Date(now.getTime() + input.expiresInDays * 24 * 60 * 60 * 1000),
        usageCount: 0,
        createdAt: now,
      };

      await this.db.collection('mcp_tokens').insertOne(doc, { session });
      await this.audit.record(
        {
          actor: current.user._id,
          target: doc._id,
          action: 'mcp.token_created',
          metadata: { count: uniqueScopes.length },
        },
        session,
      );
      return this.toView(doc, now.getTime(), {
        email: current.user.email,
        name: current.user.name,
      });
    });

    return { token: raw, record };
  }

  async listTokens(principal: Principal, audience: McpAudience = 'internal'): Promise<McpTokenView[]> {
    const perms = this.assertAudienceAccess(principal, audience);
    const canSeeAll = audience === 'internal' && perms.includes('users:read') && perms.includes('audit:read');
    const signal = AbortSignal.timeout(5000);
    const filter = canSeeAll ? {} : { ownerId: principal.user._id };

    const rows = await this.db
      .collection('mcp_tokens')
      .aggregate<McpToken & { owner?: { email: string; name: string } }>([
        { $match: filter },
        { $sort: { createdAt: -1 } },
        { $limit: 100 },
        {
          $lookup: {
            from: 'users',
            localField: 'ownerId',
            foreignField: '_id',
            as: 'ownerDocs',
            pipeline: [{ $project: { _id: 0, email: 1, name: 1 } }],
          },
        },
        {
          $addFields: {
            owner: { $arrayElemAt: ['$ownerDocs', 0] },
          },
        },
        { $project: { ownerDocs: 0 } },
      ], { maxTimeMS: 4000, signal })
      .toArray();

    const nowMs = Date.now();
    const mapped = rows.map(({ owner, ...doc }) => this.toView(doc, nowMs, owner));
    if (audience === 'personal') {
      return mapped.filter((tk) => tk.scopes.length > 0 && tk.scopes.every((s) => isPersonalMcpScope(s)));
    }
    return mapped.filter((tk) => tk.scopes.some((s) => !isPersonalMcpScope(s)));
  }

  async revokeToken(principal: Principal, id: string, audience: McpAudience = 'internal'): Promise<void> {
    await this.ensureCollection();
    await this.db.transaction(async (session) => {
      const current = audience === 'internal'
        ? await this.auth.lock(principal, session, { fresh: true, mfa: true })
        : await this.account.sensitive(principal, session);
      const perms = this.assertAudienceAccess(current, audience);
      const isSecAdmin = audience === 'internal' && perms.includes('users:read') && perms.includes('audit:read');
      const personalScopeList = [...PERSONAL_MCP_SCOPES];
      const filter = isSecAdmin
        ? { _id: id, revokedAt: { $exists: false } }
        : audience === 'personal'
          ? {
              _id: id,
              ownerId: current.user._id,
              revokedAt: { $exists: false },
              scopes: { $not: { $elemMatch: { $nin: personalScopeList } } },
            }
          : {
              _id: id,
              ownerId: current.user._id,
              revokedAt: { $exists: false },
              scopes: { $elemMatch: { $nin: personalScopeList } },
            };

      const target = await this.db.collection('mcp_tokens').findOneAndUpdate(
        filter,
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Active MCP token not found.', 404);
      await this.audit.record(
        {
          actor: current.user._id,
          target: id,
          action: 'mcp.token_revoked',
          metadata: {
            reason: audience === 'personal' ? 'user_mcp_token_revoked' : 'admin_mcp_token_revoked',
          },
        },
        session,
      );
      return true;
    });
  }

  async authenticateBearer(rawBearer: string): Promise<McpPrincipal | null> {
    const token = rawBearer.trim();
    if (!token.startsWith(MCP_TOKEN_PREFIX) || token.length < 32 || token.length > 200) {
      return null;
    }
    const digests = this.keys.digests('mcp_token', token);
    const now = new Date();
    const stored = await this.db.collection('mcp_tokens').findOne({
      digest: { $in: digests },
      revokedAt: { $exists: false },
      expiresAt: { $gt: now },
    });
    if (!stored) return null;

    const owner = await this.users.findById(stored.ownerId);
    if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) return null;

    const roles = await this.users.roles(owner._id);
    const permissions = effectivePermissions(roles);
    const allowedByRole = new Set(allowedMcpScopesForPermissions(permissions));
    const effectiveScopes = stored.scopes.filter(
      (s): s is McpScope => mcpScopeSchema.safeParse(s).success && allowedByRole.has(s as McpScope),
    );
    if (effectiveScopes.length === 0) return null;

    await this.db
      .collection('mcp_tokens')
      .updateOne(
        { _id: stored._id },
        { $set: { lastUsedAt: now }, $inc: { usageCount: 1 } },
      )
      .catch(() => undefined);

    return {
      tokenId: stored._id,
      tokenName: stored.name,
      user: owner,
      roles,
      permissions,
      scopes: effectiveScopes,
    };
  }

  async getStatsAndRecentActivity(principal: Principal, audience: McpAudience = 'internal') {
    const perms = this.assertAudienceAccess(principal, audience);
    const canSeeAll = audience === 'internal' && perms.includes('users:read') && perms.includes('audit:read');
    const signal = AbortSignal.timeout(5000);
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const [tokens, recentAudit] = await Promise.all([
      this.listTokens(principal, audience),
      this.db
        .collection('audit_events')
        .find(
          {
            ...retained,
            action: { $regex: '^mcp\\.' },
            ...(canSeeAll ? {} : { actor: principal.user._id }),
          },
          {
            projection: {
              eventId: 1,
              at: 1,
              actor: 1,
              target: 1,
              action: 1,
              outcome: 1,
              requestId: 1,
              metadata: 1,
            },
            signal,
          },
        )
        .sort({ at: -1, _id: -1 })
        .limit(30)
        .toArray(),
    ]);

    let activeTokens = 0;
    let revokedTokens = 0;
    let expiredTokens = 0;
    let totalInvocations = 0;
    for (const tk of tokens) {
      totalInvocations += tk.usageCount;
      if (tk.status === 'active') activeTokens += 1;
      else if (tk.status === 'revoked') revokedTokens += 1;
      else expiredTokens += 1;
    }

    const calls24h = recentAudit.filter(
      (ev) => ev.action === 'mcp.tool_called' && ev.at instanceof Date && ev.at >= since24h,
    ).length;

    return {
      stats: {
        activeTokens,
        revokedTokens,
        expiredTokens,
        totalTokens: tokens.length,
        totalInvocations,
        calls24h,
      },
      recentActivity: recentAudit.map((row) => ({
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
}
