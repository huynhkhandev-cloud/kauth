import { Body, Controller, Delete, Get, Headers, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { clientInputSchema } from '../clients/clients.service.js';
import { statusInput } from '../clients/client-contract.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { ApiError } from '../common/errors.js';
import { idSchema, paginationSchema, SchemaPipe } from '../common/validation.js';
import { SessionsService } from '../portal/sessions.service.js';
import { EnterpriseIdpService } from './enterprise-idp.service.js';
import {
  acceptOrgInvitationInputSchema,
  createOrgDomainInputSchema,
  createOrgInputSchema,
  createOrgInvitationInputSchema,
  idpConnectionInputSchema,
  orgAuditQuerySchema,
  OrganizationsService,
  updateOrgInputSchema,
  updateOrgMemberInputSchema,
  verifyOrgDomainInputSchema,
} from './organizations.service.js';
import { createScimConnectorInputSchema, ScimService } from './scim.service.js';

const updateOrgClientInput = clientInputSchema.extend({ version: z.number().int().positive() });

@ApiTags('Organizations')
@Access()
@Controller('api/v1')
export class OrganizationsController {
  constructor(
    private readonly orgs: OrganizationsService,
    private readonly scim: ScimService,
    private readonly enterpriseIdp: EnterpriseIdpService,
    private readonly sessions: SessionsService,
  ) {}

  @Get('me/organizations')
  @ApiOkResponse({ description: 'List organizations the signed-in user belongs to.' })
  listMine(@Req() req: AuthenticatedRequest) {
    return this.orgs.listMyOrganizations(req.principal.user._id);
  }

  @Post('me/organizations')
  @Access({ mfa: true })
  @ApiInput(createOrgInputSchema)
  @ApiCreatedResponse({ description: 'Create a new organization owned by the signed-in user.' })
  create(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(createOrgInputSchema)) body: z.infer<typeof createOrgInputSchema>,
  ) {
    return this.orgs.createOrganization(req.principal, body);
  }

  @Post('org-invitations/accept')
  @HttpCode(200)
  @ApiInput(acceptOrgInvitationInputSchema)
  acceptInvitation(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(acceptOrgInvitationInputSchema)) body: z.infer<typeof acceptOrgInvitationInputSchema>,
  ) {
    return this.orgs.acceptInvitation(req.principal, body.token);
  }

  @Get('orgs/:orgId')
  getOrg(@Req() req: AuthenticatedRequest, @Param('orgId', new SchemaPipe(idSchema)) orgId: string) {
    return this.orgs.getOrganization(orgId, req.principal.user._id);
  }

  @Patch('orgs/:orgId')
  @Access({ fresh: true, mfa: true })
  @ApiInput(updateOrgInputSchema)
  updateOrg(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(updateOrgInputSchema)) body: z.infer<typeof updateOrgInputSchema>,
  ) {
    return this.orgs.updateOrganization(req.principal, orgId, body);
  }

  @Get('orgs/:orgId/members')
  @ApiPagination()
  listMembers(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>,
  ) {
    return this.orgs.listMembers(orgId, req.principal.user._id, query);
  }

  @Patch('orgs/:orgId/members/:memberId')
  @Access({ fresh: true, mfa: true })
  @ApiInput(updateOrgMemberInputSchema)
  updateMember(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('memberId', new SchemaPipe(idSchema)) memberId: string,
    @Body(new SchemaPipe(updateOrgMemberInputSchema)) body: z.infer<typeof updateOrgMemberInputSchema>,
  ) {
    return this.orgs.updateMember(req.principal, orgId, memberId, body);
  }

  @Delete('orgs/:orgId/members/:memberId')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  removeMember(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('memberId', new SchemaPipe(idSchema)) memberId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.orgs.removeMember(req.principal, orgId, memberId);
  }

  @Get('orgs/:orgId/invitations')
  listInvitations(@Req() req: AuthenticatedRequest, @Param('orgId', new SchemaPipe(idSchema)) orgId: string) {
    return this.orgs.listInvitations(orgId, req.principal.user._id);
  }

  @Post('orgs/:orgId/invitations')
  @Access({ fresh: true, mfa: true })
  @ApiInput(createOrgInvitationInputSchema)
  invite(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(createOrgInvitationInputSchema)) body: z.infer<typeof createOrgInvitationInputSchema>,
  ) {
    return this.orgs.inviteMember(req.principal, orgId, body);
  }

  @Delete('orgs/:orgId/invitations/:invitationId')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  revokeInvitation(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('invitationId', new SchemaPipe(idSchema)) invitationId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.orgs.revokeInvitation(req.principal, orgId, invitationId);
  }

  @Get('orgs/:orgId/clients')
  @ApiPagination()
  listClients(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>,
  ) {
    return this.orgs.listOrgClients(orgId, req.principal.user._id, query);
  }

  @Get('orgs/:orgId/clients/:clientId')
  getClient(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('clientId', new SchemaPipe(idSchema)) clientId: string,
  ) {
    return this.orgs.getOrgClient(orgId, req.principal.user._id, clientId);
  }

  @Post('orgs/:orgId/clients')
  @Access({ fresh: true, mfa: true })
  @ApiInput(clientInputSchema)
  createClient(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(clientInputSchema)) body: z.infer<typeof clientInputSchema>,
  ) {
    return this.orgs.saveOrgClient(req.principal, orgId, body);
  }

  @Put('orgs/:orgId/clients/:clientId')
  @Access({ fresh: true, mfa: true })
  @ApiInput(updateOrgClientInput)
  updateClient(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('clientId', new SchemaPipe(idSchema)) clientId: string,
    @Body(new SchemaPipe(updateOrgClientInput)) body: z.infer<typeof updateOrgClientInput>,
  ) {
    if (body.clientId !== clientId) throw new ApiError('invalid_client', 'The application identifier cannot be changed.');
    const { version, ...input } = body;
    return this.orgs.saveOrgClient(req.principal, orgId, input, { update: true, expectedVersion: version });
  }

  @Patch('orgs/:orgId/clients/:clientId/status')
  @HttpCode(204)
  @Access({ fresh: true, mfa: true })
  @ApiInput(statusInput)
  setClientStatus(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('clientId', new SchemaPipe(idSchema)) clientId: string,
    @Body(new SchemaPipe(statusInput)) body: z.infer<typeof statusInput>,
  ) {
    return this.orgs.setOrgClientStatus(req.principal, orgId, clientId, body.status);
  }

  @Post('orgs/:orgId/clients/:clientId/secret')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  rotateClientSecret(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('clientId', new SchemaPipe(idSchema)) clientId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.orgs.rotateOrgClientSecret(req.principal, orgId, clientId);
  }

  @Get('orgs/:orgId/domains')
  listDomains(@Req() req: AuthenticatedRequest, @Param('orgId', new SchemaPipe(idSchema)) orgId: string) {
    return this.orgs.listDomains(orgId, req.principal.user._id);
  }

  @Post('orgs/:orgId/domains')
  @Access({ fresh: true, mfa: true })
  @ApiInput(createOrgDomainInputSchema)
  createDomain(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(createOrgDomainInputSchema)) body: z.infer<typeof createOrgDomainInputSchema>,
  ) {
    return this.orgs.createDomain(req.principal, orgId, body);
  }

  @Post('orgs/:orgId/domains/:domainId/verify')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(verifyOrgDomainInputSchema)
  verifyDomain(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('domainId', new SchemaPipe(idSchema)) domainId: string,
    @Body(new SchemaPipe(verifyOrgDomainInputSchema)) body: z.infer<typeof verifyOrgDomainInputSchema>,
  ) {
    return this.orgs.verifyDomain(req.principal, orgId, domainId, body);
  }

  @Get('orgs/:orgId/idp-connections')
  listIdpConnections(@Req() req: AuthenticatedRequest, @Param('orgId', new SchemaPipe(idSchema)) orgId: string) {
    return this.orgs.listIdpConnections(orgId, req.principal.user._id);
  }

  @Post('orgs/:orgId/idp-connections')
  @Access({ fresh: true, mfa: true })
  @ApiInput(idpConnectionInputSchema)
  createIdpConnection(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(idpConnectionInputSchema)) body: z.infer<typeof idpConnectionInputSchema>,
  ) {
    return this.orgs.saveIdpConnectionDraft(req.principal, orgId, body);
  }

  @Put('orgs/:orgId/idp-connections/:connectionId')
  @Access({ fresh: true, mfa: true })
  @ApiInput(idpConnectionInputSchema)
  updateIdpConnection(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('connectionId', new SchemaPipe(idSchema)) connectionId: string,
    @Body(new SchemaPipe(idpConnectionInputSchema)) body: z.infer<typeof idpConnectionInputSchema>,
  ) {
    return this.orgs.saveIdpConnectionDraft(req.principal, orgId, body, connectionId);
  }

  @Post('orgs/:orgId/idp-connections/:connectionId/verify')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  verifyIdpConnection(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('connectionId', new SchemaPipe(idSchema)) connectionId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.enterpriseIdp.startDraftVerification(req, req.principal, orgId, connectionId);
  }

  @Post('orgs/:orgId/idp-connections/:connectionId/activate')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  activateIdpConnection(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('connectionId', new SchemaPipe(idSchema)) connectionId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.orgs.activateIdpConnection(req.principal, orgId, connectionId);
  }

  @Post('orgs/:orgId/idp-connections/:connectionId/disable')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  disableIdpConnection(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('connectionId', new SchemaPipe(idSchema)) connectionId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.orgs.disableIdpConnection(req.principal, orgId, connectionId);
  }

  @Get('orgs/:orgId/scim-connectors')
  listScimConnectors(@Req() req: AuthenticatedRequest, @Param('orgId', new SchemaPipe(idSchema)) orgId: string) {
    return this.scim.listConnectors(orgId, req.principal.user._id);
  }

  @Post('orgs/:orgId/scim-connectors')
  @Access({ fresh: true, mfa: true })
  @ApiInput(createScimConnectorInputSchema)
  createScimConnector(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Body(new SchemaPipe(createScimConnectorInputSchema)) body: z.infer<typeof createScimConnectorInputSchema>,
  ) {
    return this.scim.createConnector(req.principal, orgId, body);
  }

  @Delete('orgs/:orgId/scim-connectors/:connectorId')
  @HttpCode(200)
  @Access({ fresh: true, mfa: true })
  @ApiInput(emptyBody)
  revokeScimConnector(
    @Req() req: AuthenticatedRequest,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('connectorId', new SchemaPipe(idSchema)) connectorId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.scim.revokeConnector(req.principal, orgId, connectorId);
  }

  @Public()
  @Get('orgs/:orgId/audit/events')
  @ApiPagination()
  async pullAudit(
    @Req() req: Request,
    @Headers('authorization') authHeader: string | undefined,
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Query(new SchemaPipe(orgAuditQuerySchema)) query: z.infer<typeof orgAuditQuerySchema>,
  ) {
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const connector = await this.scim.authenticateConnector(orgId, authHeader, 'audit.events.read');
      return this.orgs.pullOrgAuditEvents(orgId, { kind: 'connector', connectorId: connector._id }, query);
    }
    const principal = await this.sessions.require(req);
    return this.orgs.pullOrgAuditEvents(orgId, { kind: 'user', userId: principal.user._id }, query);
  }
}
