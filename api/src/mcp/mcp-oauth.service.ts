import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { effectivePermissions } from '../authorization/access.guard.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError } from '../common/errors.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type {
  McpOAuthClient,
  McpOAuthCode,
  McpOAuthRefreshToken,
  McpOAuthRequest,
  McpToken,
} from '../database/entities.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { UsersService } from '../users/users.service.js';
import {
  allowedMcpScopesForPermissions,
  canGrantMcpScope,
  isPersonalMcpScope,
  MCP_SCOPES,
  MCP_SCOPE_CATALOG,
  mcpScopeSchema,
  PERSONAL_MCP_SCOPES,
  type McpScope,
} from './mcp-scopes.js';
import { MCP_TOKEN_PREFIX } from './mcp-tokens.service.js';

const MCP_REFRESH_PREFIX = 'ksso_mcpr_';
const MCP_CLIENT_PREFIX = 'mcp_cli_';
const CLIENT_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 120 * 1000;
const ACCESS_TOKEN_TTL_SECONDS = 24 * 60 * 60;
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const ALLOWED_CUSTOM_SCHEMES = new Set([
  'cursor:',
  'vscode:',
  'vscode-insiders:',
  'antigravity:',
  'windsurf:',
  'claude:',
]);

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

// RFC 7591 clients frequently send additional metadata keys (software_id, client_uri, scope, etc.).
// Strip unknown keys rather than rejecting compliant OAuth/MCP clients.
export const mcpDcrInputSchema = z.object({
  client_name: z.string().trim().min(1).max(120).optional().default('MCP Client'),
  redirect_uris: z.array(z.string().trim().min(1).max(2048)).min(1).max(10),
  grant_types: z.array(z.string()).max(6).optional(),
  response_types: z.array(z.string()).max(4).optional(),
  token_endpoint_auth_method: z
    .enum(['none', 'client_secret_post', 'client_secret_basic'])
    .optional()
    .default('none'),
});

export const mcpOAuthDecisionSchema = z.object({
  requestId: z.uuid(),
  approve: z.boolean(),
  scopes: z.array(mcpScopeSchema).max(15).optional().default([]),
}).strict();

export class McpOAuthProtocolError extends Error {
  constructor(
    public readonly errorCode: string,
    public readonly errorDescription: string,
    public readonly statusCode = 400,
  ) {
    super(errorDescription);
  }
}

function isSafeRedirectUri(uri: string): boolean {
  if (/[\s\p{Cc}#\\]/u.test(uri)) return false;
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === 'https:' || parsed.protocol === 'http:') return Boolean(parsed.hostname);
  return ALLOWED_CUSTOM_SCHEMES.has(parsed.protocol);
}

function redirectUriMatches(requested: string, registeredList: readonly string[]): boolean {
  if (registeredList.includes(requested)) return true;
  // RFC 8252 §7.3: allow dynamic loopback port if registered loopback URI omitted an explicit port.
  let reqUrl: URL;
  try {
    reqUrl = new URL(requested);
  } catch {
    return false;
  }
  if (reqUrl.protocol !== 'http:' || !LOOPBACK_HOSTS.has(reqUrl.hostname)) return false;
  for (const reg of registeredList) {
    try {
      const regUrl = new URL(reg);
      if (
        regUrl.protocol === 'http:' &&
        regUrl.hostname === reqUrl.hostname &&
        regUrl.port === '' &&
        regUrl.pathname === reqUrl.pathname
      ) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

function appendQuery(baseUrl: string, params: Record<string, string | undefined>): string {
  const url = new URL(baseUrl);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') url.searchParams.set(key, value);
  }
  return url.toString();
}

function pkceS256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

function parseRequestedMcpScopes(rawScope?: string): McpScope[] {
  if (!rawScope) return [];
  const valid = new Set<string>(MCP_SCOPES);
  const out: McpScope[] = [];
  for (const part of rawScope.split(/\s+/).filter(Boolean)) {
    if (valid.has(part) && !out.includes(part as McpScope)) {
      out.push(part as McpScope);
    }
  }
  return out;
}

@Injectable()
export class McpOAuthService {
  private collectionsReady = false;

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly auth: AuthorizationService,
    private readonly users: UsersService,
    private readonly limits: RateLimitService,
    private readonly audit: AuditService,
  ) {}

  private async ensureCollections(): Promise<void> {
    if (this.collectionsReady || !this.db.connection.db) return;
    for (const name of [
      'mcp_tokens',
      'mcp_oauth_clients',
      'mcp_oauth_requests',
      'mcp_oauth_codes',
      'mcp_oauth_refresh_tokens',
    ] as const) {
      try {
        await this.db.connection.db.createCollection(name);
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 48)) {
          // Ignore NamespaceExists (48) or restricted createCollection.
        }
      }
    }
    this.collectionsReady = true;
  }

  get oauthIssuer(): string {
    return `${this.settings.origin.replace(/\/$/, '')}/mcp/oauth`;
  }

  get mcpResourceUrl(): string {
    return `${this.settings.origin.replace(/\/$/, '')}/mcp`;
  }

  getAuthorizationServerMetadata() {
    const issuer = this.oauthIssuer;
    const origin = this.settings.origin.replace(/\/$/, '');
    return {
      issuer,
      authorization_endpoint: `${issuer}/authorize`,
      token_endpoint: `${issuer}/token`,
      registration_endpoint: `${issuer}/register`,
      revocation_endpoint: `${issuer}/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
      scopes_supported: [...MCP_SCOPES],
      service_documentation: `${origin}/account/mcp`,
    };
  }

  async registerClient(rawBody: unknown, ip: string) {
    await this.limits.take('mcp-oauth-dcr', ip, 30, 3600);
    await this.ensureCollections();

    const parsed = mcpDcrInputSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new McpOAuthProtocolError(
        'invalid_client_metadata',
        'Invalid Dynamic Client Registration payload.',
        400,
      );
    }

    const input = parsed.data;
    const uniqueRedirects = [...new Set(input.redirect_uris)];
    if (!uniqueRedirects.every(isSafeRedirectUri)) {
      throw new McpOAuthProtocolError(
        'invalid_redirect_uri',
        'Redirect URIs must use HTTPS, loopback HTTP (localhost/127.0.0.1), or an approved IDE scheme.',
        400,
      );
    }

    const grantTypes = (input.grant_types?.length ? input.grant_types : ['authorization_code', 'refresh_token'])
      .filter((g) => g === 'authorization_code' || g === 'refresh_token');
    if (!grantTypes.includes('authorization_code')) grantTypes.unshift('authorization_code');

    const now = new Date();
    const clientId = `${MCP_CLIENT_PREFIX}${randomUUID()}`;
    const needsSecret = input.token_endpoint_auth_method !== 'none';
    const rawSecret = needsSecret ? `ksso_mcpcs_${this.keys.random(32)}` : undefined;

    const doc: McpOAuthClient = {
      _id: clientId,
      clientName: input.client_name,
      redirectUris: uniqueRedirects,
      grantTypes,
      responseTypes: ['code'],
      tokenEndpointAuthMethod: input.token_endpoint_auth_method,
      ...(rawSecret ? { secretDigest: this.keys.digest('mcp_oauth_client_secret', rawSecret) } : {}),
      createdAt: now,
      expiresAt: new Date(now.getTime() + CLIENT_TTL_MS),
    };

    await this.db.collection('mcp_oauth_clients').insertOne(doc);

    return {
      client_id: clientId,
      ...(rawSecret ? { client_secret: rawSecret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(now.getTime() / 1000),
      client_name: doc.clientName,
      redirect_uris: doc.redirectUris,
      grant_types: doc.grantTypes,
      response_types: doc.responseTypes,
      token_endpoint_auth_method: doc.tokenEndpointAuthMethod,
    };
  }

  async createAuthorizationRequest(query: Record<string, unknown>, ip: string): Promise<string> {
    await this.limits.take('mcp-oauth-authz', ip, 60, 600);
    await this.ensureCollections();

    const str = (key: string): string | undefined => {
      const val = query[key];
      return typeof val === 'string' && val.trim() ? val.trim() : undefined;
    };

    const clientId = str('client_id');
    const redirectUri = str('redirect_uri');
    const responseType = str('response_type');
    const codeChallenge = str('code_challenge');
    const codeChallengeMethod = str('code_challenge_method') ?? 'S256';
    const state = str('state');
    const scope = str('scope');
    const resource = str('resource');

    if (!clientId || !redirectUri) {
      throw new McpOAuthProtocolError('invalid_request', 'Missing client_id or redirect_uri.', 400);
    }

    const now = new Date();
    const client = await this.db.collection('mcp_oauth_clients').findOne({
      _id: clientId,
      expiresAt: { $gt: now },
    });
    if (!client) {
      throw new McpOAuthProtocolError('invalid_client', 'Unknown or expired MCP OAuth client.', 400);
    }
    if (!redirectUriMatches(redirectUri, client.redirectUris)) {
      throw new McpOAuthProtocolError('invalid_redirect_uri', 'Redirect URI does not match registered client.', 400);
    }

    const failRedirect = (error: string, desc: string): string =>
      appendQuery(redirectUri, { error, error_description: desc, state });

    if (responseType !== 'code') {
      return failRedirect('unsupported_response_type', 'Only response_type=code is supported.');
    }
    if (!codeChallenge || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) {
      return failRedirect('invalid_request', 'A valid PKCE code_challenge is required.');
    }
    if (codeChallengeMethod !== 'S256') {
      return failRedirect('invalid_request', 'Only PKCE code_challenge_method=S256 is supported.');
    }
    if (resource) {
      const normalizedResource = resource.replace(/\/+$/, '');
      if (normalizedResource !== this.mcpResourceUrl) {
        return failRedirect('invalid_target', `Resource must target ${this.mcpResourceUrl}.`);
      }
    }

    const requestId = randomUUID();
    const requestedScopes = parseRequestedMcpScopes(scope);

    const requestDoc: McpOAuthRequest = {
      _id: requestId,
      clientId: client._id,
      clientName: client.clientName,
      redirectUri,
      ...(state ? { state } : {}),
      codeChallenge,
      codeChallengeMethod: 'S256',
      requestedScopes,
      ...(resource ? { resource: this.mcpResourceUrl } : {}),
      createdAt: now,
      expiresAt: new Date(now.getTime() + REQUEST_TTL_MS),
    };

    await this.db.collection('mcp_oauth_requests').insertOne(requestDoc);
    const origin = this.settings.origin.replace(/\/$/, '');
    return `${origin}/account/mcp/authorize?request_id=${encodeURIComponent(requestId)}`;
  }

  async describeAuthorizationRequest(principal: Principal, requestId: string) {
    await this.ensureCollections();
    const now = new Date();
    const req = await this.db.collection('mcp_oauth_requests').findOne({
      _id: requestId,
      consumedAt: { $exists: false },
      expiresAt: { $gt: now },
    });
    if (!req) {
      throw new ApiError('not_found', 'This authorization request has expired or was already completed.', 404);
    }

    const perms = effectivePermissions(principal.roles);
    const allowedSet = new Set(allowedMcpScopesForPermissions(perms));
    const availableScopes = MCP_SCOPE_CATALOG.filter((def) => allowedSet.has(def.scope)).map((def) => ({
      ...def,
      permitted: true,
    }));

    const requestedPermitted = req.requestedScopes.filter((s): s is McpScope =>
      mcpScopeSchema.safeParse(s).success && allowedSet.has(s as McpScope),
    );
    const defaultPersonalReads = PERSONAL_MCP_SCOPES.filter((s) => s.endsWith(':read'));
    const defaultScopes: McpScope[] = requestedPermitted.length > 0
      ? requestedPermitted
      : defaultPersonalReads.filter((s) => allowedSet.has(s));

    return {
      requestId: req._id,
      clientId: req.clientId,
      clientName: req.clientName,
      redirectUri: req.redirectUri,
      resource: req.resource ?? this.mcpResourceUrl,
      expiresAt: req.expiresAt.toISOString(),
      requestedScopes: requestedPermitted,
      defaultScopes,
      availableScopes,
    };
  }

  async completeAuthorizationDecision(
    principal: Principal,
    input: z.infer<typeof mcpOAuthDecisionSchema>,
  ) {
    await this.ensureCollections();

    return this.db.transaction(async (session) => {
      const current = await this.auth.lock(principal, session, { permission: 'profile' });
      const now = await this.db.primaryTime(session);

      const req = await this.db.collection('mcp_oauth_requests').findOneAndUpdate(
        { _id: input.requestId, consumedAt: { $exists: false }, expiresAt: { $gt: now } },
        { $set: { consumedAt: now } },
        { session, returnDocument: 'before' },
      );
      if (!req) {
        throw new ApiError('not_found', 'This authorization request has expired or was already completed.', 404);
      }

      if (!input.approve) {
        await this.audit.record(
          {
            actor: current.user._id,
            target: req.clientId,
            action: 'mcp.oauth_denied',
            metadata: { clientId: req.clientId },
          },
          session,
        );
        return {
          redirectUrl: appendQuery(req.redirectUri, {
            error: 'access_denied',
            error_description: 'The user denied MCP access.',
            state: req.state,
          }),
        };
      }

      const perms = effectivePermissions(current.roles);
      const uniqueScopes = [...new Set(input.scopes)];
      if (uniqueScopes.length === 0) {
        throw new ApiError('invalid_input', 'Select at least one MCP scope to approve.', 400);
      }
      const unauthorized = uniqueScopes.filter((scope) => !canGrantMcpScope(perms, scope));
      if (unauthorized.length > 0) {
        throw new ApiError(
          'forbidden',
          `Your account does not permit granting scope(s): ${unauthorized.join(', ')}.`,
          403,
        );
      }
      if (
        uniqueScopes.some((scope) => !isPersonalMcpScope(scope)) &&
        (!current.session.amr.includes('mfa') || current.session.acr !== 'urn:k-sso:acr:mfa')
      ) {
        throw new ApiError('step_up_required', 'Complete multi-factor authentication to grant organization MCP scopes.', 403);
      }

      const rawCode = `ksso_mcpc_${this.keys.random(32)}`;
      const codeDoc: McpOAuthCode = {
        _id: randomUUID(),
        digest: this.keys.digest('mcp_oauth_code', rawCode),
        clientId: req.clientId,
        clientName: req.clientName,
        userId: current.user._id,
        redirectUri: req.redirectUri,
        codeChallenge: req.codeChallenge,
        scopes: uniqueScopes,
        ...(req.resource ? { resource: req.resource } : {}),
        createdAt: now,
        expiresAt: new Date(now.getTime() + CODE_TTL_MS),
      };

      await this.db.collection('mcp_oauth_codes').insertOne(codeDoc, { session });
      await this.audit.record(
        {
          actor: current.user._id,
          target: req.clientId,
          action: 'mcp.oauth_authorized',
          metadata: { clientId: req.clientId, count: uniqueScopes.length },
        },
        session,
      );

      return {
        redirectUrl: appendQuery(req.redirectUri, {
          code: rawCode,
          state: req.state,
        }),
      };
    });
  }

  private extractClientCredentials(
    body: Record<string, unknown>,
    authHeader?: string,
  ): { clientId?: string; clientSecret?: string } {
    let clientId = typeof body.client_id === 'string' ? body.client_id.trim() : undefined;
    let clientSecret = typeof body.client_secret === 'string' ? body.client_secret : undefined;
    if (authHeader && /^Basic\s+/i.test(authHeader)) {
      try {
        const decoded = Buffer.from(authHeader.replace(/^Basic\s+/i, '').trim(), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx > 0) {
          clientId = clientId || decodeURIComponent(decoded.slice(0, idx));
          clientSecret = clientSecret || decodeURIComponent(decoded.slice(idx + 1));
        }
      } catch {
        // Ignore malformed Basic header; validation below rejects.
      }
    }
    return { clientId, clientSecret };
  }

  private verifyClientAuth(client: McpOAuthClient, clientSecret?: string): void {
    if (client.tokenEndpointAuthMethod === 'none') return;
    if (!clientSecret || !client.secretDigest) {
      throw new McpOAuthProtocolError('invalid_client', 'Client authentication failed.', 401);
    }
    const candidates = this.keys.digests('mcp_oauth_client_secret', clientSecret);
    if (!candidates.some((d) => this.keys.equal(d, client.secretDigest!))) {
      throw new McpOAuthProtocolError('invalid_client', 'Client authentication failed.', 401);
    }
  }

  async exchangeToken(rawBody: unknown, authHeader: string | undefined, ip: string) {
    await this.limits.take('mcp-oauth-token', ip, 60, 600);
    await this.ensureCollections();

    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
    const grantType = typeof body.grant_type === 'string' ? body.grant_type.trim() : '';
    const { clientId, clientSecret } = this.extractClientCredentials(body, authHeader);

    if (!clientId) {
      throw new McpOAuthProtocolError('invalid_client', 'Missing client_id.', 401);
    }
    const now = new Date();
    const client = await this.db.collection('mcp_oauth_clients').findOne({
      _id: clientId,
      expiresAt: { $gt: now },
    });
    if (!client) {
      throw new McpOAuthProtocolError('invalid_client', 'Unknown or expired MCP OAuth client.', 401);
    }
    this.verifyClientAuth(client, clientSecret);

    if (grantType === 'authorization_code') {
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      const redirectUri = typeof body.redirect_uri === 'string' ? body.redirect_uri.trim() : '';
      const codeVerifier = typeof body.code_verifier === 'string' ? body.code_verifier.trim() : '';

      if (!code || !redirectUri || !codeVerifier) {
        throw new McpOAuthProtocolError(
          'invalid_request',
          'Missing code, redirect_uri, or code_verifier.',
          400,
        );
      }
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(codeVerifier)) {
        throw new McpOAuthProtocolError('invalid_grant', 'Invalid PKCE code_verifier format.', 400);
      }

      const digests = this.keys.digests('mcp_oauth_code', code);
      const storedCode = await this.db.collection('mcp_oauth_codes').findOneAndUpdate(
        { digest: { $in: digests }, consumedAt: { $exists: false }, expiresAt: { $gt: now } },
        { $set: { consumedAt: now } },
        { returnDocument: 'before' },
      );
      if (!storedCode) {
        throw new McpOAuthProtocolError('invalid_grant', 'Authorization code is invalid, expired, or already used.', 400);
      }
      if (storedCode.clientId !== client._id || storedCode.redirectUri !== redirectUri) {
        throw new McpOAuthProtocolError('invalid_grant', 'Authorization code binding mismatch.', 400);
      }
      if (!this.keys.equal(pkceS256(codeVerifier), storedCode.codeChallenge)) {
        throw new McpOAuthProtocolError('invalid_grant', 'PKCE code_verifier verification failed.', 400);
      }

      return this.issueOAuthTokenPair(
        storedCode.userId,
        client,
        storedCode.scopes,
        storedCode.resource,
      );
    }

    if (grantType === 'refresh_token') {
      const rawRefresh = typeof body.refresh_token === 'string' ? body.refresh_token.trim() : '';
      if (!rawRefresh || !rawRefresh.startsWith(MCP_REFRESH_PREFIX)) {
        throw new McpOAuthProtocolError('invalid_grant', 'Invalid refresh_token.', 400);
      }
      const digests = this.keys.digests('mcp_oauth_refresh', rawRefresh);
      const stored = await this.db.collection('mcp_oauth_refresh_tokens').findOneAndUpdate(
        {
          digest: { $in: digests },
          clientId: client._id,
          rotatedAt: { $exists: false },
          revokedAt: { $exists: false },
          expiresAt: { $gt: now },
        },
        { $set: { rotatedAt: now } },
        { returnDocument: 'before' },
      );
      if (!stored) {
        throw new McpOAuthProtocolError('invalid_grant', 'Refresh token is invalid, expired, or already rotated.', 400);
      }
      return this.issueOAuthTokenPair(stored.userId, client, stored.scopes, stored.resource);
    }

    throw new McpOAuthProtocolError(
      'unsupported_grant_type',
      'Supported grant types are authorization_code and refresh_token.',
      400,
    );
  }

  private async issueOAuthTokenPair(
    userId: string,
    client: McpOAuthClient,
    grantedScopes: string[],
    resource?: string,
  ) {
    const owner = await this.users.findById(userId);
    if (!owner || owner.status !== 'active' || !hasVerifiedEmail(owner)) {
      throw new McpOAuthProtocolError('invalid_grant', 'Account is no longer active.', 400);
    }

    const roles = await this.users.roles(owner._id);
    const perms = effectivePermissions(roles);
    const allowedSet = new Set(allowedMcpScopesForPermissions(perms));
    const effectiveScopes = grantedScopes.filter(
      (s): s is McpScope => mcpScopeSchema.safeParse(s).success && allowedSet.has(s as McpScope),
    );
    if (effectiveScopes.length === 0) {
      throw new McpOAuthProtocolError('invalid_scope', 'No permitted MCP scopes remain for this account.', 400);
    }

    const now = new Date();
    const rawAccess = `${MCP_TOKEN_PREFIX}${this.keys.random(32)}`;
    const rawRefresh = `${MCP_REFRESH_PREFIX}${this.keys.random(32)}`;
    const tokenName = `${client.clientName} (OAuth)`.slice(0, 80);

    const tokenDoc: McpToken = {
      _id: randomUUID(),
      digest: this.keys.digest('mcp_token', rawAccess),
      prefix: `${rawAccess.slice(0, 16)}...`,
      name: tokenName,
      description: `OAuth 2.1 PKCE · ${client._id}`,
      ownerId: owner._id,
      scopes: effectiveScopes,
      expiresAt: new Date(now.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000),
      usageCount: 0,
      createdAt: now,
    };

    const refreshDoc: McpOAuthRefreshToken = {
      _id: randomUUID(),
      digest: this.keys.digest('mcp_oauth_refresh', rawRefresh),
      clientId: client._id,
      clientName: client.clientName,
      userId: owner._id,
      scopes: effectiveScopes,
      ...(resource ? { resource } : {}),
      createdAt: now,
      expiresAt: new Date(now.getTime() + REFRESH_TOKEN_TTL_MS),
    };

    await this.db.transaction(async (session) => {
      await this.db.collection('mcp_tokens').insertOne(tokenDoc, { session });
      await this.db.collection('mcp_oauth_refresh_tokens').insertOne(refreshDoc, { session });
      await this.audit.record(
        {
          actor: owner._id,
          target: tokenDoc._id,
          action: 'mcp.token_created',
          metadata: { clientId: client._id, count: effectiveScopes.length },
        },
        session,
      );
      return true;
    });

    return {
      access_token: rawAccess,
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: rawRefresh,
      scope: effectiveScopes.join(' '),
    };
  }

  async revokeOAuthToken(rawBody: unknown, ip: string): Promise<void> {
    await this.limits.take('mcp-oauth-revoke', ip, 60, 600);
    await this.ensureCollections();
    const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
      ? (rawBody as Record<string, unknown>)
      : {};
    const token = typeof body.token === 'string' ? body.token.trim() : '';
    if (!token) return;

    const now = new Date();
    if (token.startsWith(MCP_TOKEN_PREFIX)) {
      const digests = this.keys.digests('mcp_token', token);
      await this.db.collection('mcp_tokens').updateOne(
        { digest: { $in: digests }, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
      );
    } else if (token.startsWith(MCP_REFRESH_PREFIX)) {
      const digests = this.keys.digests('mcp_oauth_refresh', token);
      await this.db.collection('mcp_oauth_refresh_tokens').updateOne(
        { digest: { $in: digests }, revokedAt: { $exists: false } },
        { $set: { revokedAt: now } },
      );
    }
  }
}
