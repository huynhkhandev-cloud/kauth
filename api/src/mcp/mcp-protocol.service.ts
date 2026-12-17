import { Injectable } from '@nestjs/common';
import type { AdapterPayload } from 'oidc-provider';
import { z } from 'zod';
import { auditQuery } from '../audit/audit-query.js';
import { AuditService } from '../audit/audit.service.js';
import { effectivePermissions } from '../authorization/access.guard.js';
import { ClientAccessService } from '../clients/client-access.service.js';
import { ClientsService } from '../clients/clients.service.js';
import { ApiError } from '../common/errors.js';
import { idSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { HealthService } from '../health/health.service.js';
import { AccountGrantsService } from '../oidc/account-grants.js';
import { RevocationService } from '../oidc/revocation.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AccountService } from '../users/account.service.js';
import { AdminConsoleService } from '../users/admin-console.service.js';
import { AdminService } from '../users/admin.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { UsersService } from '../users/users.service.js';
import {
  allowedMcpScopesForPermissions,
  MCP_SCOPES,
  MCP_SCOPE_CATALOG,
  type McpAudience,
  type McpScope,
} from './mcp-scopes.js';
import type { McpPrincipal } from './mcp-tokens.service.js';

export const MCP_PROTOCOL_VERSION = '2025-06-18';
export const MCP_SUPPORTED_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

export const MCP_SERVER_INFO = {
  name: 'k-sso-iam',
  title: 'K-SSO Identity & OIDC MCP Server',
  version: '1.1.0',
} as const;

export interface McpToolSpec {
  name: string;
  title: string;
  description: string;
  audience: McpAudience;
  scope: McpScope;
  readOnly: boolean;
  destructive: boolean;
  inputSchema: Record<string, unknown>;
  sampleArgs: Record<string, unknown>;
}

export interface McpResourceSpec {
  uri: string;
  name: string;
  description: string;
  mimeType: string;
  audience: McpAudience;
  scope: McpScope;
}

export interface McpPromptSpec {
  name: string;
  title: string;
  description: string;
  audience: McpAudience;
  scope: McpScope;
  arguments: Array<{ name: string; description: string; required: boolean }>;
}

export const MCP_TOOLS: readonly McpToolSpec[] = [
  // ========= PERSONAL SELF-SERVICE TOOLS (Available to every member) =========
  {
    name: 'ksso_me_profile',
    title: 'Get My Account & 2FA Posture',
    description: 'Read your own K-SSO profile, email verification, 2FA methods (TOTP, Passkeys, remaining recovery codes), linked Google identity, and connected SSO apps.',
    audience: 'personal',
    scope: 'mcp:me:profile:read',
    readOnly: true,
    destructive: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    sampleArgs: {},
  },
  {
    name: 'ksso_me_sessions',
    title: 'List My Active Devices',
    description: 'List active browser sessions signed into your own K-SSO account, including User-Agent, last activity, and expiry.',
    audience: 'personal',
    scope: 'mcp:me:sessions:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 15 },
  },
  {
    name: 'ksso_me_revoke_session',
    title: 'Sign Out One of My Devices',
    description: 'DESTRUCTIVE: Remotely sign out one of your own active browser sessions and revoke SSO grants tied to it.',
    audience: 'personal',
    scope: 'mcp:me:sessions:write',
    readOnly: false,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Your active portal session ID.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    sampleArgs: { sessionId: '' },
  },
  {
    name: 'ksso_me_workspaces',
    title: 'List My Developer Workspaces',
    description: 'List your personal developer workspaces used to organize your OIDC applications.',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 20 },
  },
  {
    name: 'ksso_me_clients',
    title: 'List My Personal OIDC Applications',
    description: 'List OIDC client applications owned by your account, including redirect URIs, scopes, MFA requirement, and active status.',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        workspaceId: { type: 'string', description: 'Optional workspace UUID filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 20 },
  },
  {
    name: 'ksso_me_client_summary',
    title: 'Get My OIDC App Summary',
    description: 'Fetch live SSO adoption metrics and OIDC discovery metadata for one of your own personal OIDC applications.',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Your personal OIDC clientId.' },
      },
      required: ['clientId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '' },
  },
  {
    name: 'ksso_me_client_users',
    title: 'List Users Signed Into My OIDC App',
    description: 'List users who currently hold active SSO grants on one of your own personal OIDC applications.',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Your personal OIDC clientId.' },
        search: { type: 'string', description: 'Optional name or email search.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      required: ['clientId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '', limit: 10 },
  },
  {
    name: 'ksso_me_revoke_client_user',
    title: 'Revoke User Access on My OIDC App',
    description: 'DESTRUCTIVE: Revoke a user’s active SSO grants on one of your own personal OIDC applications.',
    audience: 'personal',
    scope: 'mcp:me:apps:write',
    readOnly: false,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Your personal OIDC clientId.' },
        userId: { type: 'string', description: 'Target user UUID to revoke.' },
      },
      required: ['clientId', 'userId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '', userId: '' },
  },

  // ========= ORGANIZATION ADMIN TOOLS (RBAC-gated) =========
  {
    name: 'ksso_get_overview',
    title: 'Get IAM Organization Overview',
    description: 'Retrieve live IAM posture metrics: user counts, MFA adoption rate, active sessions, OIDC clients, pending recoveries, and 24h security summary.',
    audience: 'internal',
    scope: 'mcp:overview:read',
    readOnly: true,
    destructive: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    sampleArgs: {},
  },
  {
    name: 'ksso_list_users',
    title: 'List Directory Users',
    description: 'Search and filter organization directory users by name, email substring, or account status, including MFA status and open session counts.',
    audience: 'internal',
    scope: 'mcp:users:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        search: { type: 'string', description: 'Case-insensitive substring match against name or email.' },
        status: { type: 'string', enum: ['active', 'invited', 'suspended', 'deleted'], description: 'Optional account status filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: 'Maximum rows to return (1-50).' },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 10 },
  },
  {
    name: 'ksso_get_user_360',
    title: 'Inspect Identity 360° Profile',
    description: 'Fetch a full 360-degree security view of a user: profile, RBAC roles, password/TOTP/Passkeys/Google credentials, active sessions, SSO grants, recoveries, and recent audit trail.',
    audience: 'internal',
    scope: 'mcp:users:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        userId: { type: 'string', description: 'Target user ID (UUID).' },
      },
      required: ['userId'],
      additionalProperties: false,
    },
    sampleArgs: { userId: '' },
  },
  {
    name: 'ksso_list_invitations',
    title: 'List Member Invitations',
    description: 'List pending, accepted, revoked, and expired onboarding invitations with assigned initial roles and inviter metadata.',
    audience: 'internal',
    scope: 'mcp:users:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'accepted', 'revoked'] },
        search: { type: 'string', description: 'Search invitee email or name.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 10 },
  },
  {
    name: 'ksso_list_sessions',
    title: 'List Global Active Sessions',
    description: 'List live active browser sessions across the organization, including user details, MFA assurance (amr), User-Agent, and expiry timestamps.',
    audience: 'internal',
    scope: 'mcp:sessions:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['full', 'recovery'] },
        search: { type: 'string', description: 'Search by user email, name, or browser User-Agent.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 10 },
  },
  {
    name: 'ksso_list_clients',
    title: 'List OIDC Applications',
    description: 'List registered OIDC client applications with redirect URIs, scopes, MFA enforcement policy, consent mode, and active status.',
    audience: 'internal',
    scope: 'mcp:clients:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 20 },
  },
  {
    name: 'ksso_get_client_summary',
    title: 'Get OIDC Client Summary',
    description: 'Fetch live SSO adoption metrics for a specific OIDC client: active users, live grants, offline_access users, and 24h/7d sign-in counts.',
    audience: 'internal',
    scope: 'mcp:clients:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Registered OIDC clientId.' },
      },
      required: ['clientId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '' },
  },
  {
    name: 'ksso_list_client_users',
    title: 'List Authorized SSO Users for Client',
    description: 'List users who currently hold active OIDC grants for a specific client application, including granted scopes and grant expiration.',
    audience: 'internal',
    scope: 'mcp:clients:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Registered OIDC clientId.' },
        search: { type: 'string', description: 'Optional user name or email filter.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      required: ['clientId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '', limit: 10 },
  },
  {
    name: 'ksso_list_recoveries',
    title: 'List 2FA Recovery Requests',
    description: 'Inspect pending, approved (in 24h hold), completed, and cancelled dual-admin 2FA recovery requests.',
    audience: 'internal',
    scope: 'mcp:users:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 10 },
  },
  {
    name: 'ksso_list_audit_events',
    title: 'Query Security Audit Trail',
    description: 'Query immutable security and administrative audit events by action name, actor ID, or UTC timestamp range.',
    audience: 'internal',
    scope: 'mcp:audit:read',
    readOnly: true,
    destructive: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', description: 'Exact audit action (e.g. authentication.password_failed, mcp.tool_called).' },
        actor: { type: 'string', description: 'Optional actor UUID.' },
        from: { type: 'string', description: 'Inclusive start UTC ISO-8601 timestamp.' },
        to: { type: 'string', description: 'Inclusive end UTC ISO-8601 timestamp.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
      },
      additionalProperties: false,
    },
    sampleArgs: { limit: 15 },
  },
  {
    name: 'ksso_get_policies',
    title: 'Get Policies, OIDC Discovery & RBAC Matrix',
    description: 'Read live server authentication policies, token/session TTLs, OIDC endpoints, JWKS signing schedule, and RBAC role-permission matrix.',
    audience: 'internal',
    scope: 'mcp:policies:read',
    readOnly: true,
    destructive: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    sampleArgs: {},
  },
  {
    name: 'ksso_get_health',
    title: 'Get System Health & Queue Diagnostics',
    description: 'Inspect MongoDB connectivity, OIDC provider initialization, mail outbox queue backlog, grant revocation sync, and active signing key ID.',
    audience: 'internal',
    scope: 'mcp:audit:read',
    readOnly: true,
    destructive: false,
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    sampleArgs: {},
  },
  {
    name: 'ksso_revoke_session',
    title: 'Revoke Active User Session',
    description: 'DESTRUCTIVE: Immediately terminate a specific active portal session and revoke its linked OIDC grants. Records an audit event.',
    audience: 'internal',
    scope: 'mcp:sessions:write',
    readOnly: false,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string', description: 'Target active portal session ID.' },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
    sampleArgs: { sessionId: '' },
  },
  {
    name: 'ksso_revoke_client_user',
    title: 'Revoke User SSO Access on Client',
    description: 'DESTRUCTIVE: Revoke all active OIDC grants for a specific user on a specific registered client application. Records an audit event.',
    audience: 'internal',
    scope: 'mcp:clients:write',
    readOnly: false,
    destructive: true,
    inputSchema: {
      type: 'object',
      properties: {
        clientId: { type: 'string', description: 'Target OIDC clientId.' },
        userId: { type: 'string', description: 'Target user ID (UUID).' },
      },
      required: ['clientId', 'userId'],
      additionalProperties: false,
    },
    sampleArgs: { clientId: '', userId: '' },
  },
];

export const MCP_RESOURCES: readonly McpResourceSpec[] = [
  {
    uri: 'ksso://me/account',
    name: 'My Account & 2FA Security Snapshot',
    description: 'Live JSON of your own profile, MFA enrollment, linked Google account, and connected SSO apps.',
    mimeType: 'application/json',
    audience: 'personal',
    scope: 'mcp:me:profile:read',
  },
  {
    uri: 'ksso://me/oidc-guide',
    name: 'My Developer Workspaces & OIDC Discovery',
    description: 'Canonical OIDC 1.0 endpoints paired with your personal workspaces and registered OIDC clients.',
    mimeType: 'application/json',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
  },
  {
    uri: 'ksso://overview/posture',
    name: 'IAM Security Posture',
    description: 'Live JSON snapshot of organization users, MFA adoption, active sessions, OIDC clients, and 24h security activity.',
    mimeType: 'application/json',
    audience: 'internal',
    scope: 'mcp:overview:read',
  },
  {
    uri: 'ksso://oidc/discovery',
    name: 'OIDC Discovery & JWKS Metadata',
    description: 'Canonical OIDC 1.0 issuer endpoints and active JWT signing keyring schedule.',
    mimeType: 'application/json',
    audience: 'internal',
    scope: 'mcp:policies:read',
  },
  {
    uri: 'ksso://policies/rbac',
    name: 'RBAC Role-Permission Matrix',
    description: 'Complete global role definitions, least-privilege permissions, and current member counts.',
    mimeType: 'application/json',
    audience: 'internal',
    scope: 'mcp:policies:read',
  },
  {
    uri: 'ksso://health/diagnostics',
    name: 'Runtime Health & Queue Diagnostics',
    description: 'Live database, OIDC provider, mail outbox, and grant revocation audit sync metrics.',
    mimeType: 'application/json',
    audience: 'internal',
    scope: 'mcp:audit:read',
  },
];

export const MCP_PROMPTS: readonly McpPromptSpec[] = [
  {
    name: 'my-security-checkup',
    title: 'Personal Account Security Checkup',
    description: 'Review your own 2FA posture, remaining recovery codes, linked Google identity, and active devices for anomalies.',
    audience: 'personal',
    scope: 'mcp:me:profile:read',
    arguments: [],
  },
  {
    name: 'my-app-oidc-setup',
    title: 'Personal App OIDC PKCE Setup Guide',
    description: 'Generate ready-to-use OIDC Authorization Code + PKCE setup code for one of your own personal applications.',
    audience: 'personal',
    scope: 'mcp:me:apps:read',
    arguments: [
      { name: 'clientId', description: 'Your personal OIDC clientId.', required: true },
    ],
  },
  {
    name: 'security-posture-brief',
    title: 'Executive Security Posture Brief',
    description: 'Generate an actionable IAM & MFA security posture briefing using live K-SSO overview, audit, and policy data.',
    audience: 'internal',
    scope: 'mcp:overview:read',
    arguments: [],
  },
  {
    name: 'investigate-user-risk',
    title: 'Investigate User Identity & Session Risk',
    description: 'Run a structured 360-degree security investigation on a member account, active sessions, SSO apps, and audit trail.',
    audience: 'internal',
    scope: 'mcp:users:read',
    arguments: [
      { name: 'userId', description: 'Target user UUID to investigate.', required: true },
    ],
  },
  {
    name: 'oidc-client-integration',
    title: 'OIDC PKCE Integration Guide',
    description: 'Produce a tailored OIDC Authorization Code + PKCE integration guide for a registered K-SSO application.',
    audience: 'internal',
    scope: 'mcp:clients:read',
    arguments: [
      { name: 'clientId', description: 'Registered OIDC clientId.', required: true },
    ],
  },
];

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function rpcOk(id: string | number | null, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

@Injectable()
export class McpProtocolService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly users: UsersService,
    private readonly account: AccountService,
    private readonly accountGrants: AccountGrantsService,
    private readonly admin: AdminService,
    private readonly adminConsole: AdminConsoleService,
    private readonly clients: ClientsService,
    private readonly clientAccess: ClientAccessService,
    private readonly health: HealthService,
    private readonly revocations: RevocationService,
    private readonly audit: AuditService,
  ) {}

  private oidcDiscoverySnapshot() {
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

  getProtectedResourceMetadata() {
    const origin = this.settings.origin.replace(/\/$/, '');
    return {
      resource: `${origin}/mcp`,
      authorization_servers: [`${origin}/mcp/oauth`],
      scopes_supported: [...MCP_SCOPES],
      bearer_methods_supported: ['header'],
      resource_name: MCP_SERVER_INFO.title,
      resource_documentation: `${origin}/account/mcp`,
    };
  }

  getServerEndpoints() {
    const origin = this.settings.origin.replace(/\/$/, '');
    return {
      mcpEndpoint: `${origin}/mcp`,
      protectedResourceMetadataUrl: `${origin}/.well-known/oauth-protected-resource`,
      oidcIssuer: `${origin}/mcp/oauth`,
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: MCP_SERVER_INFO,
    };
  }

  getCatalogForPermissions(
    permissions: ReturnType<typeof effectivePermissions>,
    audience: McpAudience = 'internal',
  ) {
    const allowedScopes = new Set(allowedMcpScopesForPermissions(permissions, audience));
    return {
      availableScopes: MCP_SCOPE_CATALOG.filter((def) => def.audience === audience).map((def) => ({
        ...def,
        permitted: allowedScopes.has(def.scope),
      })),
      tools: MCP_TOOLS.filter((tool) => tool.audience === audience).map((tool) => ({
        ...tool,
        permitted: allowedScopes.has(tool.scope),
      })),
      resources: MCP_RESOURCES.filter((res) => res.audience === audience).map((res) => ({
        ...res,
        permitted: allowedScopes.has(res.scope),
      })),
      prompts: MCP_PROMPTS.filter((pr) => pr.audience === audience).map((pr) => ({
        ...pr,
        permitted: allowedScopes.has(pr.scope),
      })),
    };
  }

  private asReadPrincipal(mcp: McpPrincipal): Principal {
    return {
      user: mcp.user,
      roles: mcp.roles,
      session: { _id: '' } as Principal['session'],
      binding: { digest: '' } as Principal['binding'],
    };
  }

  async handleRpcPayload(mcp: McpPrincipal, body: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > 20) {
        return rpcErr(null, -32600, 'Invalid JSON-RPC batch (must contain 1-20 messages).');
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of body) {
        const res = await this.handleSingleRpc(mcp, item);
        if (res) responses.push(res);
      }
      return responses.length > 0 ? responses : null;
    }
    return this.handleSingleRpc(mcp, body);
  }

  private async handleSingleRpc(mcp: McpPrincipal, raw: unknown): Promise<JsonRpcResponse | null> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return rpcErr(null, -32600, 'Invalid Request: expected JSON-RPC 2.0 object.');
    }
    const req = raw as Partial<JsonRpcRequest>;
    const id = req.id !== undefined ? req.id : null;
    const isNotification = req.id === undefined;

    if (req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return rpcErr(id, -32600, 'Invalid JSON-RPC 2.0 envelope.');
    }

    const params = (req.params && typeof req.params === 'object' && !Array.isArray(req.params))
      ? req.params
      : {};

    try {
      switch (req.method) {
        case 'initialize': {
          const requestedVersion = typeof params.protocolVersion === 'string' ? params.protocolVersion : MCP_PROTOCOL_VERSION;
          const negotiated = (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requestedVersion)
            ? requestedVersion
            : MCP_PROTOCOL_VERSION;
          return rpcOk(id, {
            protocolVersion: negotiated,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
              prompts: { listChanged: false },
            },
            serverInfo: MCP_SERVER_INFO,
            instructions: 'K-SSO Identity & OIDC MCP Server. Personal tokens access only your own account and personal apps; admin tokens enforce RBAC scopes and immutable audit logging.',
          });
        }

        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;

        case 'ping':
          return isNotification ? null : rpcOk(id, {});

        case 'tools/list': {
          const allowed = new Set(mcp.scopes);
          const tools = MCP_TOOLS.filter((tool) => allowed.has(tool.scope)).map((tool) => ({
            name: tool.name,
            title: tool.title,
            description: tool.description,
            inputSchema: tool.inputSchema,
            annotations: {
              title: tool.title,
              readOnlyHint: tool.readOnly,
              destructiveHint: tool.destructive,
              idempotentHint: tool.readOnly,
              openWorldHint: false,
            },
          }));
          return rpcOk(id, { tools });
        }

        case 'tools/call': {
          const name = typeof params.name === 'string' ? params.name : '';
          const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
            ? (params.arguments as Record<string, unknown>)
            : {};
          const spec = MCP_TOOLS.find((t) => t.name === name);
          if (!spec) return rpcErr(id, -32602, `Unknown tool: ${name}`);
          if (!mcp.scopes.includes(spec.scope)) {
            return rpcErr(id, -32001, `Insufficient MCP scope: requires ${spec.scope}`, {
              requiredScope: spec.scope,
            });
          }
          try {
            const data = await this.executeTool(mcp, spec, args);
            await this.audit.record({
              actor: mcp.user._id,
              target: mcp.tokenId,
              action: 'mcp.tool_called',
              metadata: { method: spec.name },
            });
            return rpcOk(id, {
              content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
              structuredContent: data,
              isError: false,
            });
          } catch (err) {
            const msg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Tool execution failed.';
            return rpcOk(id, {
              content: [{ type: 'text', text: JSON.stringify({ error: msg }, null, 2) }],
              isError: true,
            });
          }
        }

        case 'resources/list': {
          const allowed = new Set(mcp.scopes);
          const resources = MCP_RESOURCES.filter((r) => allowed.has(r.scope)).map((r) => ({
            uri: r.uri,
            name: r.name,
            description: r.description,
            mimeType: r.mimeType,
          }));
          return rpcOk(id, { resources });
        }

        case 'resources/read': {
          const uri = typeof params.uri === 'string' ? params.uri : '';
          const res = MCP_RESOURCES.find((r) => r.uri === uri);
          if (!res) return rpcErr(id, -32002, `Resource not found: ${uri}`);
          if (!mcp.scopes.includes(res.scope)) {
            return rpcErr(id, -32001, `Insufficient MCP scope: requires ${res.scope}`);
          }
          const content = await this.readResource(mcp, res.uri);
          return rpcOk(id, {
            contents: [{ uri: res.uri, mimeType: res.mimeType, text: JSON.stringify(content, null, 2) }],
          });
        }

        case 'prompts/list': {
          const allowed = new Set(mcp.scopes);
          const prompts = MCP_PROMPTS.filter((p) => allowed.has(p.scope)).map((p) => ({
            name: p.name,
            title: p.title,
            description: p.description,
            arguments: p.arguments,
          }));
          return rpcOk(id, { prompts });
        }

        case 'prompts/get': {
          const name = typeof params.name === 'string' ? params.name : '';
          const args = (params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments))
            ? (params.arguments as Record<string, unknown>)
            : {};
          const prompt = MCP_PROMPTS.find((p) => p.name === name);
          if (!prompt) return rpcErr(id, -32602, `Unknown prompt: ${name}`);
          if (!mcp.scopes.includes(prompt.scope)) {
            return rpcErr(id, -32001, `Insufficient MCP scope: requires ${prompt.scope}`);
          }
          return rpcOk(id, this.buildPrompt(prompt.name, args));
        }

        default:
          return isNotification ? null : rpcErr(id, -32601, `Method not found: ${req.method}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal MCP server error.';
      return isNotification ? null : rpcErr(id, -32603, message);
    }
  }

  async executePlaygroundTool(
    portalPrincipal: Principal,
    toolName: string,
    args: Record<string, unknown>,
    audience: McpAudience = 'internal',
  ) {
    const perms = effectivePermissions(portalPrincipal.roles);
    if (audience === 'internal' && !perms.some((p) => p !== 'profile')) {
      throw new ApiError('forbidden', 'Administrator privileges are required.', 403);
    }
    const spec = MCP_TOOLS.find((t) => t.name === toolName && t.audience === audience);
    if (!spec) throw new ApiError('not_found', `Unknown MCP tool: ${toolName}`, 404);
    if (!spec.readOnly) {
      throw new ApiError('forbidden', 'Destructive write tools must be invoked via an authenticated MCP Bearer client.', 403);
    }
    const allowedScopes = allowedMcpScopesForPermissions(perms, audience);
    if (!allowedScopes.includes(spec.scope)) {
      throw new ApiError('forbidden', `Your role does not permit executing ${toolName} (${spec.scope}).`, 403);
    }

    const mcpPrincipal: McpPrincipal = {
      tokenId: audience === 'personal' ? 'personal-playground' : 'portal-playground',
      tokenName: audience === 'personal' ? 'Personal MCP Playground' : 'Admin Console Playground',
      user: portalPrincipal.user,
      roles: portalPrincipal.roles,
      permissions: perms,
      scopes: allowedScopes,
    };

    const startedAt = performance.now();
    const result = await this.executeTool(mcpPrincipal, spec, args);
    const durationMs = Math.max(1, Math.round(performance.now() - startedAt));
    return { tool: spec.name, durationMs, result };
  }

  private async readPersonalProfileSnapshot(mcp: McpPrincipal) {
    const readPrincipal = this.asReadPrincipal(mcp);
    const [mfa, passwordDoc, externalIdentities, linkedApps] = await Promise.all([
      this.account.factors(readPrincipal),
      this.db.collection('password_credentials').findOne(
        { userId: mcp.user._id },
        { projection: { _id: 0, changedAt: 1 } },
      ),
      this.db.collection('external_identities')
        .find({ userId: mcp.user._id }, { projection: { _id: 0, issuer: 1, createdAt: 1 } })
        .limit(10)
        .toArray(),
      this.accountGrants.list(mcp.user, undefined, 50),
    ]);
    return {
      profile: this.users.publicProfile(mcp.user),
      roles: mcp.roles,
      password: {
        configured: Boolean(passwordDoc),
        changedAt: passwordDoc?.changedAt instanceof Date ? passwordDoc.changedAt.toISOString() : null,
      },
      mfa: {
        totp: mfa.totp ? { id: mfa.totp.id, createdAt: mfa.totp.createdAt.toISOString() } : null,
        securityKeys: mfa.securityKeys.map((key) => ({
          id: key._id,
          name: key.name,
          deviceType: key.deviceType,
          backedUp: key.backedUp,
          createdAt: key.createdAt.toISOString(),
          lastUsedAt: key.lastUsedAt instanceof Date ? key.lastUsedAt.toISOString() : null,
        })),
        remainingRecoveryCodes: mfa.remainingRecoveryCodes,
      },
      externalIdentities: externalIdentities.map((ident) => ({
        issuer: ident.issuer,
        linkedAt: ident.createdAt instanceof Date ? ident.createdAt.toISOString() : null,
      })),
      connectedApplications: linkedApps.items,
    };
  }

  private async listPersonalWorkspaces(ownerId: string, limit: number) {
    const rows = await this.db
      .collection('workspaces')
      .find({ ownerId }, { projection: { _id: 1, name: 1, createdAt: 1 } })
      .sort({ _id: 1 })
      .limit(limit)
      .toArray();
    return {
      items: rows.map((row) => ({
        id: row._id,
        name: row.name,
        createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : undefined,
      })),
    };
  }

  private async executeTool(
    mcp: McpPrincipal,
    spec: McpToolSpec,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const readPrincipal = this.asReadPrincipal(mcp);

    switch (spec.name) {
      // ===== PERSONAL SELF-SERVICE TOOLS =====
      case 'ksso_me_profile':
        return this.readPersonalProfileSnapshot(mcp);

      case 'ksso_me_sessions': {
        const { limit } = z.object({
          limit: z.coerce.number().int().min(1).max(50).default(25),
        }).parse(args);
        return this.account.listSessions(readPrincipal, undefined, limit);
      }

      case 'ksso_me_revoke_session': {
        const { sessionId } = z.object({ sessionId: idSchema }).parse(args);
        return this.mcpRevokeOwnSession(mcp, sessionId);
      }

      case 'ksso_me_workspaces': {
        const { limit } = z.object({
          limit: z.coerce.number().int().min(1).max(50).default(25),
        }).parse(args);
        return this.listPersonalWorkspaces(mcp.user._id, limit);
      }

      case 'ksso_me_clients': {
        const parsed = z.object({
          workspaceId: z.uuid().optional(),
          limit: z.coerce.number().int().min(1).max(50).default(25),
        }).parse(args);
        return this.clients.list(undefined, parsed.limit, {
          ownerId: mcp.user._id,
          ...(parsed.workspaceId ? { workspaceId: parsed.workspaceId } : {}),
        });
      }

      case 'ksso_me_client_summary': {
        const { clientId } = z.object({ clientId: idSchema }).parse(args);
        const [summary, client] = await Promise.all([
          this.clientAccess.summary(clientId, { ownerId: mcp.user._id }),
          this.clients.get(clientId, { ownerId: mcp.user._id }),
        ]);
        return { client, summary, oidc: this.oidcDiscoverySnapshot() };
      }

      case 'ksso_me_client_users': {
        const parsed = z.object({
          clientId: idSchema,
          search: z.string().trim().max(120).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.clientAccess.listUsers(
          parsed.clientId,
          { limit: parsed.limit, search: parsed.search },
          { ownerId: mcp.user._id },
        );
      }

      case 'ksso_me_revoke_client_user': {
        const { clientId, userId } = z.object({ clientId: idSchema, userId: idSchema }).parse(args);
        return this.mcpRevokeOwnClientUser(mcp, clientId, userId);
      }

      // ===== ORGANIZATION ADMIN TOOLS =====
      case 'ksso_get_overview':
        return this.adminConsole.getOverview(readPrincipal);

      case 'ksso_list_users': {
        const parsed = z.object({
          search: z.string().trim().max(120).optional(),
          status: z.enum(['active', 'invited', 'suspended', 'deleted']).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.admin.listUsers(parsed);
      }

      case 'ksso_get_user_360': {
        const { userId } = z.object({ userId: idSchema }).parse(args);
        return this.adminConsole.getUserDetail(readPrincipal, userId);
      }

      case 'ksso_list_invitations': {
        const parsed = z.object({
          status: z.enum(['pending', 'accepted', 'revoked']).optional(),
          search: z.string().trim().max(120).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.adminConsole.listInvitations(parsed);
      }

      case 'ksso_list_sessions': {
        const parsed = z.object({
          kind: z.enum(['full', 'recovery']).optional(),
          search: z.string().trim().max(120).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.adminConsole.listGlobalSessions(readPrincipal, parsed);
      }

      case 'ksso_list_clients': {
        const { limit } = z.object({
          limit: z.coerce.number().int().min(1).max(50).default(25),
        }).parse(args);
        return this.clients.list(undefined, limit);
      }

      case 'ksso_get_client_summary': {
        const { clientId } = z.object({ clientId: idSchema }).parse(args);
        return this.clientAccess.summary(clientId);
      }

      case 'ksso_list_client_users': {
        const parsed = z.object({
          clientId: idSchema,
          search: z.string().trim().max(120).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.clientAccess.listUsers(parsed.clientId, {
          limit: parsed.limit,
          search: parsed.search,
        });
      }

      case 'ksso_list_recoveries': {
        const { limit } = z.object({
          limit: z.coerce.number().int().min(1).max(50).default(20),
        }).parse(args);
        return this.admin.listRecoveries(undefined, limit);
      }

      case 'ksso_list_audit_events': {
        const parsed = auditQuery.parse({
          limit: args.limit ?? 20,
          action: args.action || undefined,
          actor: args.actor || undefined,
          from: args.from || undefined,
          to: args.to || undefined,
        });
        return this.admin.listAudit(parsed);
      }

      case 'ksso_get_policies':
        return this.adminConsole.getPolicies(readPrincipal);

      case 'ksso_get_health':
        return this.health.diagnostics();

      case 'ksso_revoke_session': {
        const { sessionId } = z.object({ sessionId: idSchema }).parse(args);
        return this.mcpRevokeSession(mcp, sessionId);
      }

      case 'ksso_revoke_client_user': {
        const { clientId, userId } = z.object({ clientId: idSchema, userId: idSchema }).parse(args);
        return this.mcpRevokeClientUser(mcp, clientId, userId);
      }

      default:
        throw new ApiError('not_found', `Unsupported tool: ${spec.name}`, 404);
    }
  }

  private async mcpRevokeOwnSession(mcp: McpPrincipal, sessionId: string) {
    return this.db.transaction(async (session) => {
      const owner = await this.users.findById(mcp.user._id, session);
      if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) {
        throw new ApiError('unauthenticated', 'Account is no longer active.', 401);
      }
      const target = await this.db.collection('portal_sessions').findOneAndUpdate(
        { _id: sessionId, userId: owner._id, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Active session not found on your account.', 404);
      for (const grantId of target.grantIds) {
        await this.revocations.grant(grantId, 'user_mcp_session_revocation', session, owner._id);
      }
      await this.audit.record(
        {
          actor: owner._id,
          target: sessionId,
          action: 'account.session_revoked',
          metadata: { reason: 'user_mcp_session_revocation' },
        },
        session,
      );
      return { revoked: true, sessionId, revokedGrants: target.grantIds.length };
    });
  }

  private async mcpRevokeOwnClientUser(mcp: McpPrincipal, clientId: string, userId: string) {
    return this.db.transaction(async (session) => {
      const owner = await this.users.findById(mcp.user._id, session);
      if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) {
        throw new ApiError('unauthenticated', 'Account is no longer active.', 401);
      }
      const ownedClient = await this.db.collection('client_policies').findOne(
        { clientId, ownerId: owner._id },
        { session, projection: { _id: 1 } },
      );
      if (!ownedClient) {
        throw new ApiError('not_found', 'Personal OIDC application not found.', 404);
      }
      const grants = await this.db.collection('oidc_objects').find(
        { kind: 'Grant', accountId: userId, clientId, destroyedAt: { $exists: false } },
        { session, projection: { _id: 1, payload: 1 } },
      ).toArray();
      let count = 0;
      for (const row of grants) {
        const payload = this.keys.open<AdapterPayload>(row.payload, `oidc:Grant:${row._id}`);
        if (typeof payload.jti === 'string' && payload.jti) {
          await this.revocations.grant(payload.jti, 'user_mcp_client_user_revocation', session, owner._id);
          count += 1;
        }
      }
      await this.audit.record(
        {
          actor: owner._id,
          target: userId,
          action: 'client.user_revoked',
          metadata: { clientId, count },
        },
        session,
      );
      return { revoked: true, clientId, userId, revokedGrants: count };
    });
  }

  private async mcpRevokeSession(mcp: McpPrincipal, sessionId: string) {
    return this.db.transaction(async (session) => {
      const owner = await this.users.findById(mcp.user._id, session);
      if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) {
        throw new ApiError('unauthenticated', 'Token owner account is no longer active.', 401);
      }
      const roles = await this.users.roles(owner._id, session);
      if (!effectivePermissions(roles).includes('users:suspend')) {
        throw new ApiError('forbidden', 'Token owner no longer holds users:suspend permission.', 403);
      }
      const target = await this.db.collection('portal_sessions').findOneAndUpdate(
        { _id: sessionId, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Active session not found.', 404);
      for (const grantId of target.grantIds) {
        await this.revocations.grant(grantId, 'mcp_session_revocation', session, owner._id);
      }
      await this.audit.record(
        {
          actor: owner._id,
          target: target.userId,
          action: 'account.session_revoked',
          metadata: { reason: 'mcp_session_revocation' },
        },
        session,
      );
      return { revoked: true, sessionId, userId: target.userId, revokedGrants: target.grantIds.length };
    });
  }

  private async mcpRevokeClientUser(mcp: McpPrincipal, clientId: string, userId: string) {
    return this.db.transaction(async (session) => {
      const owner = await this.users.findById(mcp.user._id, session);
      if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) {
        throw new ApiError('unauthenticated', 'Token owner account is no longer active.', 401);
      }
      const perms = effectivePermissions(await this.users.roles(owner._id, session));
      if (!perms.includes('clients:write') || !perms.includes('users:suspend')) {
        throw new ApiError('forbidden', 'Token owner no longer holds required permissions.', 403);
      }
      const grants = await this.db.collection('oidc_objects').find(
        { kind: 'Grant', accountId: userId, clientId, destroyedAt: { $exists: false } },
        { session, projection: { _id: 1, payload: 1 } },
      ).toArray();
      let count = 0;
      for (const row of grants) {
        const payload = this.keys.open<AdapterPayload>(row.payload, `oidc:Grant:${row._id}`);
        if (typeof payload.jti === 'string' && payload.jti) {
          await this.revocations.grant(payload.jti, 'mcp_client_user_revocation', session, owner._id);
          count += 1;
        }
      }
      await this.audit.record(
        {
          actor: owner._id,
          target: userId,
          action: 'client.user_revoked',
          metadata: { clientId, count },
        },
        session,
      );
      return { revoked: true, clientId, userId, revokedGrants: count };
    });
  }

  private async readResource(mcp: McpPrincipal, uri: string): Promise<unknown> {
    const readPrincipal = this.asReadPrincipal(mcp);
    if (uri === 'ksso://me/account') return this.readPersonalProfileSnapshot(mcp);
    if (uri === 'ksso://me/oidc-guide') {
      const [workspaces, clients] = await Promise.all([
        this.listPersonalWorkspaces(mcp.user._id, 50),
        this.clients.list(undefined, 50, { ownerId: mcp.user._id }),
      ]);
      return {
        oidc: this.oidcDiscoverySnapshot(),
        workspaces: workspaces.items,
        applications: clients.items,
      };
    }
    if (uri === 'ksso://overview/posture') return this.adminConsole.getOverview(readPrincipal);
    if (uri === 'ksso://oidc/discovery') {
      const policies = await this.adminConsole.getPolicies(readPrincipal);
      return { oidc: policies.oidc, signing: policies.signing };
    }
    if (uri === 'ksso://policies/rbac') {
      const policies = await this.adminConsole.getPolicies(readPrincipal);
      return { roles: policies.roles, authentication: policies.authentication };
    }
    if (uri === 'ksso://health/diagnostics') return this.health.diagnostics();
    throw new ApiError('not_found', `Unknown resource: ${uri}`, 404);
  }

  private buildPrompt(name: string, args: Record<string, unknown>) {
    if (name === 'my-security-checkup') {
      return {
        description: 'Run a personal K-SSO security & active devices checkup.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: 'Call ksso_me_profile and ksso_me_sessions. Summarize: (1) my current 2FA protection (TOTP, Passkeys, remaining recovery codes), (2) linked Google & connected SSO apps, (3) any unfamiliar or stale browser sessions, and (4) next steps to strengthen my account.',
            },
          },
        ],
      };
    }
    if (name === 'my-app-oidc-setup') {
      const clientId = typeof args.clientId === 'string' && args.clientId ? args.clientId : '<CLIENT_ID>';
      return {
        description: `Generate OIDC PKCE integration code for personal app ${clientId}.`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Call ksso_me_client_summary with clientId="${clientId}". Using the exact discoveryUrl, redirect_uris, and scopes returned, write a clean OIDC Authorization Code + PKCE integration snippet and .env template for this application.`,
            },
          },
        ],
      };
    }
    if (name === 'security-posture-brief') {
      return {
        description: 'Generate an executive K-SSO security posture brief.',
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: 'Call ksso_get_overview, ksso_get_policies, and ksso_list_audit_events (limit: 20). Summarize: (1) MFA adoption & gaps, (2) active sessions & pending 2FA recoveries, (3) failed sign-ins in the last 24h, and (4) prioritized hardening recommendations.',
            },
          },
        ],
      };
    }
    if (name === 'investigate-user-risk') {
      const userId = typeof args.userId === 'string' && args.userId ? args.userId : '<USER_ID>';
      return {
        description: `Investigate Identity 360° posture for user ${userId}.`,
        messages: [
          {
            role: 'user',
            content: {
              type: 'text',
              text: `Call ksso_get_user_360 with userId="${userId}". Review credential posture (password, TOTP, Passkeys, Google), inspect all active browser sessions and authorized OIDC apps, highlight anomalies in recentActivity, and recommend whether session revocation is warranted.`,
            },
          },
        ],
      };
    }
    const clientId = typeof args.clientId === 'string' && args.clientId ? args.clientId : '<CLIENT_ID>';
    return {
      description: `Generate OIDC PKCE integration guide for client ${clientId}.`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Call ksso_get_policies and ksso_get_client_summary with clientId="${clientId}". Produce a concise OIDC Authorization Code + PKCE integration guide including exact discovery URL, callback configuration, token TTLs, and MFA policy requirements.`,
          },
        },
      ],
    };
  }
}
