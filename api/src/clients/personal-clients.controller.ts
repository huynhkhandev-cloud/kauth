import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { pagedResponse } from '../common/api-output.js';
import { ApiError } from '../common/errors.js';
import { SchemaPipe, idSchema, paginationSchema } from '../common/validation.js';
import {
  ClientAccessService,
  clientActivityQuerySchema,
  clientUsersQuerySchema,
} from './client-access.service.js';
import {
  clientActivityView,
  clientAuthorizedUserView,
  clientResponse,
  clientSummaryView,
  clientView,
  revokeResultView,
  statusInput,
} from './client-contract.js';
import { clientInputSchema, ClientsService } from './clients.service.js';

const personalInput = clientInputSchema.extend({ consent: z.literal('explicit').default('explicit') });
const createInput = personalInput.extend({ workspaceId: z.uuid().optional() });
const updateInput = personalInput.extend({ version: z.int().positive() });
const listQuery = paginationSchema.extend({ workspaceId: z.uuid().optional() });

@ApiTags('Personal applications')
@Access()
@Controller('api/v1/me/clients')
export class PersonalClientsController {
  constructor(
    private readonly clients: ClientsService,
    private readonly clientAccess: ClientAccessService,
  ) {}

  @Get() @ApiPagination() @ApiQuery({ name: 'workspaceId', type: String, required: false })
  @ApiOkResponse({ standardSchema: pagedResponse(clientView) })
  list(@Req() req: AuthenticatedRequest, @Query(new SchemaPipe(listQuery)) query: z.infer<typeof listQuery>) {
    return this.clients.list(query.cursor, query.limit, { ownerId: req.principal.user._id, ...(query.workspaceId ? { workspaceId: query.workspaceId } : {}) });
  }

  @Get(':id') @ApiOkResponse({ standardSchema: clientView })
  get(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.clients.get(id, { ownerId: req.principal.user._id });
  }

  @Get(':id/summary') @ApiOkResponse({ standardSchema: clientSummaryView })
  summary(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.clientAccess.summary(id, { ownerId: req.principal.user._id });
  }

  @Get(':id/users') @ApiPagination() @ApiQuery({ name: 'search', type: String, required: false })
  @ApiOkResponse({ standardSchema: pagedResponse(clientAuthorizedUserView) })
  users(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(clientUsersQuerySchema)) query: z.infer<typeof clientUsersQuerySchema>,
  ) {
    return this.clientAccess.listUsers(id, query, { ownerId: req.principal.user._id });
  }

  @Delete(':id/users/:userId') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: revokeResultView })
  revokeUser(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('userId', new SchemaPipe(idSchema)) userId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.clientAccess.revokeUserAccess(id, userId, { scope: 'personal', principal: req.principal });
  }

  @Post(':id/revoke-all') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: revokeResultView })
  revokeAll(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.clientAccess.revokeAllUsers(id, { scope: 'personal', principal: req.principal });
  }

  @Get(':id/activity') @ApiPagination()
  @ApiQuery({ name: 'outcome', required: false, schema: { type: 'string', enum: ['success', 'failure'] } })
  @ApiOkResponse({ standardSchema: pagedResponse(clientActivityView) })
  activity(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(clientActivityQuerySchema)) query: z.infer<typeof clientActivityQuerySchema>,
  ) {
    return this.clientAccess.listActivity(id, query, { ownerId: req.principal.user._id });
  }

  @Post() @ApiInput(createInput)
  @ApiCreatedResponse({ standardSchema: clientResponse.extend({ clientSecret: z.string() }) })
  create(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(createInput)) body: z.infer<typeof createInput>) {
    const { workspaceId, ...input } = body;
    return this.clients.save(input, { scope: 'personal', principal: req.principal }, { workspaceId });
  }

  @Put(':id') @ApiInput(updateInput) @ApiOkResponse({ standardSchema: clientResponse })
  update(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(updateInput)) body: z.infer<typeof updateInput>) {
    if (body.clientId !== id) throw new ApiError('invalid_client', 'The application identifier cannot be changed.');
    const { version, ...input } = body;
    return this.clients.save(input, { scope: 'personal', principal: req.principal }, { update: true, expectedVersion: version });
  }

  @Patch(':id/status') @HttpCode(204) @ApiInput(statusInput)
  status(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(statusInput)) body: z.infer<typeof statusInput>) {
    return this.clients.setStatus(id, body.status, { scope: 'personal', principal: req.principal });
  }

  @Post(':id/secret') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: z.object({ clientSecret: z.string() }) })
  async rotate(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return { clientSecret: await this.clients.rotateSecret(id, { scope: 'personal', principal: req.principal }) };
  }
}
