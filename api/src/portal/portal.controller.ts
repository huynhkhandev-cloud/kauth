import { Body, Controller, Get, HttpCode, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { PortalService } from './portal.service.js';
import { SchemaPipe } from '../common/validation.js';
import { ApiInput, roleSchema } from '../common/api-input.js';
import { ApiAuthorizationCallback, ApiBrowserRedirect, publicProfile } from '../common/api-output.js';

const startQuery = z.object({
  destination: z.enum(['account', 'orgs', 'billing', 'wallet', 'notifications', 'security', 'internal', 'internalBilling', 'internalSettings', 'applications', 'internalClients', 'mcpAuthorize']).default('account'),
  stepUp: z.enum(['true', 'false']).default('false'),
  prompt: z.enum(['login']).optional(),
  clientSaveId: z.uuid().optional(),
  mcpRequestId: z.uuid().optional(),
}).strict();
const logoutInput = z.object({ scope: z.enum(['portal', 'all']).default('portal') }).strict();

@ApiTags('Portal')
@Controller('api/v1/portal')
export class PortalController {
  constructor(private readonly portal: PortalService) {}
  @Public() @Get('auth/start')
  @ApiBrowserRedirect('Continue to the K-SSO authorization endpoint.')
  @ApiQuery({ name: 'destination', required: false, schema: { type: 'string', enum: startQuery.shape.destination.unwrap().options, default: 'account' } })
  @ApiQuery({ name: 'stepUp', required: false, schema: { type: 'string', enum: startQuery.shape.stepUp.unwrap().options, default: 'false' }, description: 'Use true to reauthenticate the account in the current full portal session.' })
  @ApiQuery({ name: 'clientSaveId', required: false, type: String, description: 'Tab-local draft identifier for application step-up.' })
  @ApiQuery({ name: 'mcpRequestId', required: false, type: String, description: 'Pending MCP OAuth authorization request ID to resume after sign-in.' })
  @ApiQuery({ name: 'prompt', required: false, schema: { type: 'string', enum: ['login'] }, description: 'Use login to force an interactive sign-in screen.' })
  async start(@Req() req: Request, @Res() res: Response, @Query(new SchemaPipe(startQuery)) query: z.infer<typeof startQuery>): Promise<void> { res.redirect(303, await this.portal.start(req, res, query.destination, query.stepUp === 'true', query.clientSaveId, query.mcpRequestId, query.prompt === 'login')); }
  @Public() @Get('auth/callback')
  @ApiAuthorizationCallback('Return to the saved portal destination, or to sign-in after a cancelled login.')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> { res.redirect(303, await this.portal.callback(req, res)); }
  @Access({ recovery: true }) @Get('session')
  @ApiOkResponse({ standardSchema: z.object({
    user: publicProfile, roles: z.array(roleSchema), permissions: z.array(z.string()),
    assurance: z.object({ amr: z.array(z.string()), acr: z.string(), authTime: z.int().describe('Unix time in seconds.') }),
    kind: z.enum(['full', 'recovery']), csrfToken: z.string(), expiresAt: z.iso.datetime(),
  }) })
  session(@Req() req: AuthenticatedRequest) { return this.portal.describe(req, req.principal); }
  @Access({ recovery: true }) @Post('logout') @HttpCode(204) @ApiInput(logoutInput)
  logout(@Req() req: AuthenticatedRequest, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(logoutInput)) body: z.infer<typeof logoutInput>): Promise<void> { return this.portal.logout(req.principal, res, body.scope); }
}
