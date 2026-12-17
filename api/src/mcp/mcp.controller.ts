import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Access, Public, effectivePermissions, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput, emptyBody } from '../common/api-input.js';
import { SchemaPipe, idSchema } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { adminRecentAuditSchema } from '../users/admin-console.service.js';
import {
  McpOAuthProtocolError,
  McpOAuthService,
  mcpOAuthDecisionSchema,
} from './mcp-oauth.service.js';
import { MCP_PROTOCOL_VERSION, McpProtocolService } from './mcp-protocol.service.js';
import { mcpScopeSchema } from './mcp-scopes.js';
import {
  McpTokensService,
  createMcpTokenSchema,
  mcpTokenViewSchema,
} from './mcp-tokens.service.js';

const playgroundInputSchema = z.object({
  tool: z.string().trim().min(1).max(80),
  arguments: z.record(z.string(), z.unknown()).default({}),
}).strict();

const mcpInfoResponseSchema = z.object({
  endpoints: z.object({
    mcpEndpoint: z.string(),
    protectedResourceMetadataUrl: z.string(),
    oidcIssuer: z.string(),
    protocolVersion: z.string(),
    serverInfo: z.object({
      name: z.string(),
      title: z.string(),
      version: z.string(),
    }),
  }),
  stats: z.object({
    activeTokens: z.int(),
    revokedTokens: z.int(),
    expiredTokens: z.int(),
    totalTokens: z.int(),
    totalInvocations: z.int(),
    calls24h: z.int(),
  }),
  availableScopes: z.array(z.object({
    scope: mcpScopeSchema,
    audience: z.enum(['personal', 'internal']),
    category: z.enum(['read', 'write']),
    labelEn: z.string(),
    labelVi: z.string(),
    descriptionEn: z.string(),
    descriptionVi: z.string(),
    permitted: z.boolean(),
  })),
  tools: z.array(z.object({
    name: z.string(),
    title: z.string(),
    description: z.string(),
    audience: z.enum(['personal', 'internal']),
    scope: mcpScopeSchema,
    readOnly: z.boolean(),
    destructive: z.boolean(),
    inputSchema: z.record(z.string(), z.unknown()),
    sampleArgs: z.record(z.string(), z.unknown()),
    permitted: z.boolean(),
  })),
  resources: z.array(z.object({
    uri: z.string(),
    name: z.string(),
    description: z.string(),
    mimeType: z.string(),
    audience: z.enum(['personal', 'internal']),
    scope: mcpScopeSchema,
    permitted: z.boolean(),
  })),
  prompts: z.array(z.object({
    name: z.string(),
    title: z.string(),
    description: z.string(),
    audience: z.enum(['personal', 'internal']),
    scope: mcpScopeSchema,
    arguments: z.array(z.object({
      name: z.string(),
      description: z.string(),
      required: z.boolean(),
    })),
    permitted: z.boolean(),
  })),
  recentActivity: z.array(adminRecentAuditSchema),
});

@ApiTags('Model Context Protocol')
@Controller()
export class McpProtocolController {
  constructor(
    private readonly tokens: McpTokensService,
    private readonly protocol: McpProtocolService,
    private readonly oauth: McpOAuthService,
    private readonly settings: Settings,
  ) {}

  private setUnauthorizedHeader(res: Response, invalidToken: boolean) {
    const origin = this.settings.origin.replace(/\/$/, '');
    const errPart = invalidToken ? ', error="invalid_token"' : '';
    res.setHeader(
      'WWW-Authenticate',
      `Bearer realm="k-sso-mcp", resource_metadata="${origin}/.well-known/oauth-protected-resource"${errPart}`,
    );
  }

  private extractBearer(req: Request): string | null {
    const auth = req.get('authorization');
    if (!auth) return null;
    const match = auth.match(/^Bearer\s+(.+)$/i);
    return match ? match[1].trim() : null;
  }

  private writeOAuthError(res: Response, err: unknown): void {
    if (err instanceof McpOAuthProtocolError) {
      res.status(err.statusCode).type('application/json').json({
        error: err.errorCode,
        error_description: err.errorDescription,
      });
      return;
    }
    throw err;
  }

  @Public()
  @Get('.well-known/oauth-protected-resource')
  protectedResourceMetadata() {
    return this.protocol.getProtectedResourceMetadata();
  }

  @Public()
  @Get('.well-known/oauth-protected-resource/mcp')
  protectedResourceMetadataForMcp() {
    return this.protocol.getProtectedResourceMetadata();
  }

  @Public()
  @Get('.well-known/oauth-authorization-server')
  authorizationServerMetadataRoot() {
    return this.oauth.getAuthorizationServerMetadata();
  }

  @Public()
  @Get('.well-known/oauth-authorization-server/mcp/oauth')
  authorizationServerMetadataPathInserted() {
    return this.oauth.getAuthorizationServerMetadata();
  }

  @Public()
  @Get('.well-known/openid-configuration/mcp/oauth')
  authorizationServerMetadataOidcPathInserted() {
    return this.oauth.getAuthorizationServerMetadata();
  }

  @Public()
  @Get('mcp/oauth/.well-known/oauth-authorization-server')
  authorizationServerMetadataPathAppended() {
    return this.oauth.getAuthorizationServerMetadata();
  }

  @Public()
  @Get('mcp/oauth/.well-known/openid-configuration')
  authorizationServerMetadataOidcFallback() {
    return this.oauth.getAuthorizationServerMetadata();
  }

  @Public()
  @Post('mcp/oauth/register')
  async registerDynamicClient(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const registered = await this.oauth.registerClient(req.body, req.ip ?? 'unknown');
      res.status(201).type('application/json').json(registered);
    } catch (err) {
      this.writeOAuthError(res, err);
    }
  }

  @Public()
  @Get('mcp/oauth/authorize')
  async authorizeMcpClient(
    @Req() req: Request,
    @Res() res: Response,
    @Query() query: Record<string, unknown>,
  ): Promise<void> {
    try {
      const targetUrl = await this.oauth.createAuthorizationRequest(query, req.ip ?? 'unknown');
      res.redirect(302, targetUrl);
    } catch (err) {
      this.writeOAuthError(res, err);
    }
  }

  @Public()
  @Post('mcp/oauth/token')
  async exchangeMcpToken(@Req() req: Request, @Res() res: Response): Promise<void> {
    try {
      const payload = await this.oauth.exchangeToken(
        req.body,
        req.get('authorization'),
        req.ip ?? 'unknown',
      );
      res.status(200).type('application/json').json(payload);
    } catch (err) {
      this.writeOAuthError(res, err);
    }
  }

  @Public()
  @Post('mcp/oauth/revoke')
  async revokeMcpOAuthToken(@Req() req: Request, @Res() res: Response): Promise<void> {
    await this.oauth.revokeOAuthToken(req.body, req.ip ?? 'unknown');
    res.status(200).end();
  }

  @Public()
  @Post('mcp')
  async handlePost(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);
    const bearer = this.extractBearer(req);
    if (!bearer) {
      this.setUnauthorizedHeader(res, false);
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: 'Missing Bearer MCP access token. See /.well-known/oauth-protected-resource.',
        },
      });
      return;
    }

    const principal = await this.tokens.authenticateBearer(bearer);
    if (!principal) {
      this.setUnauthorizedHeader(res, true);
      res.status(401).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32001,
          message: 'Invalid, expired, or revoked MCP access token.',
        },
      });
      return;
    }

    const result = await this.protocol.handleRpcPayload(principal, req.body);
    if (result === null) {
      res.status(202).end();
      return;
    }
    res.status(200).type('application/json').json(result);
  }

  @Public()
  @Get('mcp')
  async handleGet(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.setHeader('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);
    const bearer = this.extractBearer(req);
    if (!bearer) {
      this.setUnauthorizedHeader(res, false);
      res.status(401).json({ error: 'unauthorized', message: 'Valid Bearer MCP token required.' });
      return;
    }
    if (!(await this.tokens.authenticateBearer(bearer))) {
      this.setUnauthorizedHeader(res, true);
      res.status(401).json({ error: 'unauthorized', message: 'Valid Bearer MCP token required.' });
      return;
    }
    res.setHeader('Allow', 'POST, DELETE');
    res.status(405).json({
      error: 'method_not_allowed',
      message: 'This stateless MCP Streamable HTTP server accepts JSON-RPC 2.0 requests via POST /mcp.',
    });
  }

  @Public()
  @Delete('mcp')
  @HttpCode(204)
  handleDelete(@Res() res: Response): void {
    res.setHeader('MCP-Protocol-Version', MCP_PROTOCOL_VERSION);
    res.status(204).end();
  }
}

@ApiTags('Personal MCP')
@Controller('api/v1/me/mcp')
export class McpPersonalController {
  constructor(
    private readonly tokens: McpTokensService,
    private readonly protocol: McpProtocolService,
    private readonly oauth: McpOAuthService,
  ) {}

  @Access({ permission: 'profile' })
  @Get('oauth/requests/:id')
  @ApiOkResponse({
    standardSchema: z.object({
      requestId: z.string(),
      clientId: z.string(),
      clientName: z.string(),
      redirectUri: z.string(),
      resource: z.string(),
      expiresAt: z.iso.datetime(),
      requestedScopes: z.array(mcpScopeSchema),
      defaultScopes: z.array(mcpScopeSchema),
      availableScopes: mcpInfoResponseSchema.shape.availableScopes,
    }),
  })
  getOAuthRequest(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(z.uuid())) id: string,
  ) {
    return this.oauth.describeAuthorizationRequest(req.principal, id);
  }

  @Access({ permission: 'profile' })
  @Post('oauth/decision')
  @HttpCode(200)
  @ApiInput(mcpOAuthDecisionSchema)
  @ApiOkResponse({
    standardSchema: z.object({ redirectUrl: z.string() }),
  })
  oauthDecision(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(mcpOAuthDecisionSchema)) body: z.infer<typeof mcpOAuthDecisionSchema>,
  ) {
    return this.oauth.completeAuthorizationDecision(req.principal, body);
  }

  @Access({ permission: 'profile' })
  @Get('info')
  @ApiOkResponse({ standardSchema: mcpInfoResponseSchema })
  async info(@Req() req: AuthenticatedRequest) {
    const perms = effectivePermissions(req.principal.roles);
    const [{ stats, recentActivity }, catalog] = await Promise.all([
      this.tokens.getStatsAndRecentActivity(req.principal, 'personal'),
      Promise.resolve(this.protocol.getCatalogForPermissions(perms, 'personal')),
    ]);
    return {
      endpoints: this.protocol.getServerEndpoints(),
      stats,
      ...catalog,
      recentActivity,
    };
  }

  @Access({ permission: 'profile' })
  @Get('tokens')
  @ApiOkResponse({ standardSchema: z.object({ items: z.array(mcpTokenViewSchema) }) })
  async listTokens(@Req() req: AuthenticatedRequest) {
    return { items: await this.tokens.listTokens(req.principal, 'personal') };
  }

  @Access({ permission: 'profile' })
  @Post('tokens')
  @ApiInput(createMcpTokenSchema)
  @ApiCreatedResponse({
    standardSchema: z.object({ token: z.string(), record: mcpTokenViewSchema }),
  })
  createToken(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(createMcpTokenSchema)) body: z.infer<typeof createMcpTokenSchema>,
  ) {
    return this.tokens.createToken(req.principal, body, 'personal');
  }

  @Access({ permission: 'profile' })
  @Delete('tokens/:id')
  @HttpCode(204)
  @ApiInput(emptyBody)
  revokeToken(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ): Promise<void> {
    return this.tokens.revokeToken(req.principal, id, 'personal');
  }

  @Access({ permission: 'profile' })
  @Post('playground')
  @HttpCode(200)
  @ApiInput(playgroundInputSchema)
  @ApiOkResponse({
    standardSchema: z.object({
      tool: z.string(),
      durationMs: z.int(),
      result: z.unknown(),
    }),
  })
  playground(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(playgroundInputSchema)) body: z.infer<typeof playgroundInputSchema>,
  ) {
    return this.protocol.executePlaygroundTool(req.principal, body.tool, body.arguments, 'personal');
  }
}

@ApiTags('MCP Administration')
@Controller('api/v1/internal/mcp')
export class McpAdminController {
  constructor(
    private readonly tokens: McpTokensService,
    private readonly protocol: McpProtocolService,
  ) {}

  @Access({ mfa: true })
  @Get('info')
  @ApiOkResponse({ standardSchema: mcpInfoResponseSchema })
  async info(@Req() req: AuthenticatedRequest) {
    const perms = effectivePermissions(req.principal.roles);
    const [{ stats, recentActivity }, catalog] = await Promise.all([
      this.tokens.getStatsAndRecentActivity(req.principal, 'internal'),
      Promise.resolve(this.protocol.getCatalogForPermissions(perms, 'internal')),
    ]);
    return {
      endpoints: this.protocol.getServerEndpoints(),
      stats,
      ...catalog,
      recentActivity,
    };
  }

  @Access({ mfa: true })
  @Get('tokens')
  @ApiOkResponse({ standardSchema: z.object({ items: z.array(mcpTokenViewSchema) }) })
  async listTokens(@Req() req: AuthenticatedRequest) {
    return { items: await this.tokens.listTokens(req.principal, 'internal') };
  }

  @Access({ mfa: true, fresh: true })
  @Post('tokens')
  @ApiInput(createMcpTokenSchema)
  @ApiCreatedResponse({
    standardSchema: z.object({ token: z.string(), record: mcpTokenViewSchema }),
  })
  createToken(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(createMcpTokenSchema)) body: z.infer<typeof createMcpTokenSchema>,
  ) {
    return this.tokens.createToken(req.principal, body, 'internal');
  }

  @Access({ mfa: true, fresh: true })
  @Delete('tokens/:id')
  @HttpCode(204)
  @ApiInput(emptyBody)
  revokeToken(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ): Promise<void> {
    return this.tokens.revokeToken(req.principal, id, 'internal');
  }

  @Access({ mfa: true })
  @Post('playground')
  @HttpCode(200)
  @ApiInput(playgroundInputSchema)
  @ApiOkResponse({
    standardSchema: z.object({
      tool: z.string(),
      durationMs: z.int(),
      result: z.unknown(),
    }),
  })
  playground(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(playgroundInputSchema)) body: z.infer<typeof playgroundInputSchema>,
  ) {
    return this.protocol.executePlaygroundTool(req.principal, body.tool, body.arguments, 'internal');
  }
}
