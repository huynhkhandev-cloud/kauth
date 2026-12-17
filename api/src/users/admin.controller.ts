import { applyDecorators, Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiAcceptedResponse, ApiCreatedResponse, ApiOkResponse, ApiQuery, ApiTags, type SchemaObject } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { AdminService } from './admin.service.js';
import {
  AdminConsoleService,
  adminGlobalSessionItemSchema,
  adminInvitationItemSchema,
  adminOverviewSchema,
  adminPoliciesSchema,
  adminUserDetailSchema,
  globalSessionsQuerySchema,
  invitationsQuerySchema,
} from './admin-console.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { ApiInput, ApiPagination, emptyBody, roleSchema } from '../common/api-input.js';
import { messageResponse, pagedResponse, publicProfile } from '../common/api-output.js';
import { SchemaPipe, displayNameSchema, emailSchema, idSchema, mailboxSchema, paginationSchema, recoveryEvidenceSchema } from '../common/validation.js';
import { auditPageSchema, auditQuery, type AuditQuery } from '../audit/audit-query.js';

const userQuery = paginationSchema.extend({
  email: emailSchema.optional(),
  search: z.string().trim().max(120).optional(),
  status: z.enum(['active', 'invited', 'suspended', 'deleted']).optional(),
});
const inviteInput = z.object({ email: mailboxSchema, name: displayNameSchema, roles: z.array(roleSchema).min(1).max(5) }).strict();
const statusInput = z.object({ status: z.enum(['active', 'suspended']) }).strict();
const recoveryInput = z.object({ evidenceReference: recoveryEvidenceSchema }).strict();

const AuditPage = (download = false) => applyDecorators(
  ApiPagination(),
  ApiQuery({ name: 'actor', required: false, type: String }),
  ApiQuery({ name: 'action', required: false, type: String }),
  ApiQuery({ name: 'from', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive UTC event time.' }),
  ApiQuery({ name: 'to', required: false, schema: { type: 'string', format: 'date-time' }, description: 'Inclusive UTC event time.' }),
  ApiOkResponse({
    schema: z.toJSONSchema(auditPageSchema) as SchemaObject,
    ...(download ? { headers: { 'Content-Disposition': { description: 'Audit page attachment.', schema: { type: 'string' as const } } } } : {}),
  }),
);

@ApiTags('User administration')
@Controller('api/v1/internal')
export class AdminController {
  constructor(
    private readonly admin: AdminService,
    private readonly console: AdminConsoleService,
    private readonly credentials: CredentialsService,
  ) {}

  @Access({ mfa: true }) @Get('overview')
  @ApiOkResponse({ standardSchema: adminOverviewSchema })
  overview(@Req() req: AuthenticatedRequest) { return this.console.getOverview(req.principal); }

  @Access({ mfa: true }) @Get('policies')
  @ApiOkResponse({ standardSchema: adminPoliciesSchema })
  policies(@Req() req: AuthenticatedRequest) { return this.console.getPolicies(req.principal); }

  @Access({ mfa: true }) @Get('super-admin/status')
  @ApiOkResponse({
    standardSchema: z.object({
      hasSuperAdmin: z.boolean(),
      isSuperAdmin: z.boolean(),
      canBootstrap: z.boolean(),
      superAdmins: z.array(z.object({ id: z.string(), name: z.string(), email: z.string() })),
    }),
  })
  superAdminStatus(@Req() req: AuthenticatedRequest) {
    return this.admin.getSuperAdminStatus(req.principal);
  }

  @Access({ permission: 'roles:write', fresh: true }) @Post('super-admin/bootstrap') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: z.object({ assigned: z.literal(true), userId: z.string() }) })
  bootstrapSuperAdmin(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return this.admin.bootstrapSuperAdmin(req.principal);
  }

  @Access({ permission: 'users:read' }) @Get('users') @ApiPagination()
  @ApiOkResponse({ standardSchema: pagedResponse(publicProfile.extend({
    roles: z.array(roleSchema),
    mfaEnabled: z.boolean().optional(),
    activeSessionCount: z.int().optional(),
  })) })
  @ApiQuery({ name: 'email', required: false, schema: { type: 'string', format: 'email' }, description: 'Exact normalized email address.' })
  @ApiQuery({ name: 'search', required: false, type: String, description: 'Case-insensitive substring match against email or name.' })
  @ApiQuery({ name: 'status', required: false, enum: userQuery.shape.status.unwrap().options })
  users(@Query(new SchemaPipe(userQuery)) query: z.infer<typeof userQuery>) { return this.admin.listUsers(query); }

  @Access({ permission: 'users:read' }) @Get('users/:id')
  @ApiOkResponse({ standardSchema: adminUserDetailSchema })
  userDetail(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.console.getUserDetail(req.principal, id);
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Delete('users/:id/sessions') @HttpCode(204) @ApiInput(emptyBody)
  revokeUserSessions(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> {
    return this.console.revokeUserAllSessions(req.principal, id);
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Delete('users/:id/sessions/:sessionId') @HttpCode(204) @ApiInput(emptyBody)
  revokeUserSession(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Param('sessionId', new SchemaPipe(idSchema)) sessionId: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> {
    return this.console.revokeUserSession(req.principal, id, sessionId);
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Delete('users/:id/applications/:clientId') @HttpCode(204) @ApiInput(emptyBody)
  revokeUserApplication(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Param('clientId', new SchemaPipe(idSchema)) clientId: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> {
    return this.console.revokeUserApplication(req.principal, id, clientId);
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Post('users/:id/password-reset') @HttpCode(202) @ApiInput(emptyBody)
  @ApiAcceptedResponse({ standardSchema: messageResponse })
  async triggerPasswordReset(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    await this.console.sendUserPasswordReset(req.principal, id);
    return { message: 'Password reset email queued for delivery.' };
  }

  @Access({ permission: 'users:invite', fresh: true }) @Post('users/invitations') @HttpCode(202) @ApiInput(inviteInput)
  @ApiAcceptedResponse({ standardSchema: messageResponse })
  async invite(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(inviteInput)) body: z.infer<typeof inviteInput>) {
    await this.credentials.invitation(body, req.principal);
    return { message: 'Invitation queued for delivery.' };
  }

  @Access({ permission: 'users:read' }) @Get('invitations') @ApiPagination()
  @ApiQuery({ name: 'status', required: false, enum: ['pending', 'accepted', 'revoked'] })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiOkResponse({ standardSchema: pagedResponse(adminInvitationItemSchema) })
  invitations(@Query(new SchemaPipe(invitationsQuerySchema)) query: z.infer<typeof invitationsQuerySchema>) {
    return this.console.listInvitations(query);
  }

  @Access({ permission: 'users:invite', fresh: true }) @Delete('invitations/:id') @HttpCode(204) @ApiInput(emptyBody)
  revokeInvitation(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> {
    return this.console.revokeInvitation(req.principal, id);
  }

  @Access({ permission: 'users:invite', fresh: true }) @Post('invitations/:id/resend') @HttpCode(202) @ApiInput(emptyBody)
  @ApiAcceptedResponse({ standardSchema: messageResponse })
  async resendInvitation(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    await this.console.resendInvitation(req.principal, id);
    return { message: 'Invitation resent.' };
  }

  @Access({ permission: 'users:read' }) @Get('sessions') @ApiPagination()
  @ApiQuery({ name: 'kind', required: false, enum: ['full', 'recovery'] })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiOkResponse({ standardSchema: pagedResponse(adminGlobalSessionItemSchema) })
  sessions(@Req() req: AuthenticatedRequest, @Query(new SchemaPipe(globalSessionsQuerySchema)) query: z.infer<typeof globalSessionsQuerySchema>) {
    return this.console.listGlobalSessions(req.principal, query);
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Delete('sessions/:id') @HttpCode(204) @ApiInput(emptyBody)
  revokeGlobalSession(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> {
    return this.console.revokeGlobalSession(req.principal, id);
  }

  @Access({ permission: 'users:invite', fresh: true }) @Post('users/:id/email-verification') @HttpCode(202) @ApiInput(emptyBody)
  @ApiAcceptedResponse({ standardSchema: messageResponse })
  async requestEmailVerification(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    await this.credentials.requestEmailVerification(req.principal, id);
    return { message: 'Verification email queued for delivery.' };
  }

  @Access({ permission: 'users:suspend', fresh: true }) @Patch('users/:id/status') @HttpCode(204) @ApiInput(statusInput)
  status(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(statusInput)) body: z.infer<typeof statusInput>): Promise<void> { return this.admin.setStatus(req.principal, id, body.status); }

  @Access({ permission: 'roles:write', fresh: true }) @Put('roles/:userId/:role') @HttpCode(204) @ApiInput(emptyBody)
  assign(@Req() req: AuthenticatedRequest, @Param('userId', new SchemaPipe(idSchema)) id: string, @Param('role', new SchemaPipe(roleSchema)) role: z.infer<typeof roleSchema>, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.admin.setRole(req.principal, id, role, true); }

  @Access({ permission: 'roles:write', fresh: true }) @Delete('roles/:userId/:role') @HttpCode(204) @ApiInput(emptyBody)
  revoke(@Req() req: AuthenticatedRequest, @Param('userId', new SchemaPipe(idSchema)) id: string, @Param('role', new SchemaPipe(roleSchema)) role: z.infer<typeof roleSchema>, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.admin.setRole(req.principal, id, role, false); }

  @Access({ permission: 'recovery:request', fresh: true }) @Post('users/:id/recovery') @ApiInput(recoveryInput)
  @ApiCreatedResponse({ standardSchema: z.object({ id: z.string(), status: z.literal('pending'), expiresAt: z.iso.datetime() }) })
  recovery(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(recoveryInput)) body: z.infer<typeof recoveryInput>) { return this.admin.requestRecovery(req.principal, id, body.evidenceReference); }

  @Access({ permission: 'recovery:request' }) @Get('recoveries') @ApiPagination()
  @ApiOkResponse({ standardSchema: pagedResponse(z.object({
    _id: z.string(), userId: z.string(), requestedBy: z.string(), approvedBy: z.string().optional(),
    evidence: z.string(), approvals: z.array(z.string()), status: z.enum(['pending', 'approved', 'completed', 'cancelled']),
    notBefore: z.iso.datetime(), expiresAt: z.iso.datetime(), createdAt: z.iso.datetime(),
    userEmail: z.string().optional(), userName: z.string().optional(), requestedByEmail: z.string().optional(),
  })) })
  recoveries(@Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) { return this.admin.listRecoveries(query.cursor, query.limit); }

  @Access({ permission: 'recovery:approve', fresh: true }) @Post('recoveries/:id/approvals') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: z.object({
    id: z.string(), status: z.enum(['pending', 'approved']), notBefore: z.iso.datetime(), approvals: z.array(z.string()),
  }) })
  approve(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.admin.approveRecovery(req.principal, id); }

  @Access({ permission: 'recovery:request', fresh: true }) @Delete('recoveries/:id') @HttpCode(204) @ApiInput(emptyBody)
  cancel(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.admin.cancelRecovery(req.principal, id); }

  @Access({ permission: 'recovery:approve', fresh: true }) @Post('recoveries/:id/complete') @HttpCode(204) @ApiInput(emptyBody)
  complete(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.admin.completeRecovery(req.principal, id); }

  @Access({ permission: 'system:super_admin', fresh: true }) @Post('recoveries/:id/emergency-complete') @HttpCode(204) @ApiInput(emptyBody)
  emergencyComplete(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.admin.emergencyCompleteRecovery(req.principal, id); }

  @Access({ permission: 'audit:read' }) @Get('audit') @AuditPage()
  audit(@Query(new SchemaPipe(auditQuery)) query: AuditQuery) { return this.admin.listAudit(query); }

  @Access({ permission: 'audit:read' }) @Get('audit/export') @AuditPage(true)
  async exportAudit(@Query(new SchemaPipe(auditQuery)) query: AuditQuery, @Res({ passthrough: true }) res: Response) {
    const page = await this.admin.listAudit(query);
    res.attachment('ksso-audit.json');
    return page;
  }
}
