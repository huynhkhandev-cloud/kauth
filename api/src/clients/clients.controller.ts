import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Query, Req } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiQuery, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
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
import { ClientsService, clientInputSchema } from './clients.service.js';
import { SchemaPipe, idSchema, paginationSchema } from '../common/validation.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { pagedResponse } from '../common/api-output.js';
import { ApiError } from '../common/errors.js';

const updateInput = clientInputSchema.extend({ version: z.number().int().positive() });

@ApiTags('Client administration')
@Access({ permission: 'clients:write' })
@Controller('api/v1/internal/clients')
export class ClientsController {
  constructor(
    private readonly clients: ClientsService,
    private readonly clientAccess: ClientAccessService,
  ) {}

  @Get() @ApiPagination()
  @ApiOkResponse({ standardSchema: pagedResponse(clientView) })
  list(@Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) {
    return this.clients.list(query.cursor, query.limit);
  }

  @Get(':id')
  @ApiOkResponse({ standardSchema: clientView })
  get(@Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.clients.get(id);
  }

  @Get(':id/summary')
  @ApiOkResponse({ standardSchema: clientSummaryView })
  summary(@Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.clientAccess.summary(id);
  }

  @Get(':id/users') @ApiPagination() @ApiQuery({ name: 'search', type: String, required: false })
  @ApiOkResponse({ standardSchema: pagedResponse(clientAuthorizedUserView) })
  users(
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(clientUsersQuerySchema)) query: z.infer<typeof clientUsersQuerySchema>,
  ) {
    return this.clientAccess.listUsers(id, query);
  }

  @Access({ permission: 'clients:write', fresh: true })
  @Delete(':id/users/:userId') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: revokeResultView })
  revokeUser(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Param('userId', new SchemaPipe(idSchema)) userId: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.clientAccess.revokeUserAccess(id, userId, { scope: 'internal', principal: req.principal });
  }

  @Access({ permission: 'clients:write', fresh: true })
  @Post(':id/revoke-all') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: revokeResultView })
  revokeAll(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.clientAccess.revokeAllUsers(id, { scope: 'internal', principal: req.principal });
  }

  @Get(':id/activity') @ApiPagination()
  @ApiQuery({ name: 'outcome', required: false, schema: { type: 'string', enum: ['success', 'failure'] } })
  @ApiOkResponse({ standardSchema: pagedResponse(clientActivityView) })
  activity(
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Query(new SchemaPipe(clientActivityQuerySchema)) query: z.infer<typeof clientActivityQuerySchema>,
  ) {
    return this.clientAccess.listActivity(id, query);
  }

  @Access({ permission: 'clients:write', fresh: true }) @Post() @ApiInput(clientInputSchema)
  @ApiCreatedResponse({ standardSchema: clientResponse.extend({ clientSecret: z.string() }), description: 'The secret is returned once at creation.' })
  create(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(clientInputSchema)) body: z.infer<typeof clientInputSchema>) {
    return this.clients.save(body, { scope: 'internal', principal: req.principal });
  }

  @Access({ permission: 'clients:write', fresh: true }) @Put(':id') @ApiInput(updateInput)
  @ApiOkResponse({ standardSchema: clientResponse })
  update(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(updateInput)) body: z.infer<typeof updateInput>) {
    if (body.clientId !== id) throw new ApiError('invalid_client', 'The application identifier cannot be changed.');
    const { version, ...input } = body;
    return this.clients.save(input, { scope: 'internal', principal: req.principal }, { update: true, expectedVersion: version });
  }

  @Access({ permission: 'clients:write', fresh: true }) @Patch(':id/status') @HttpCode(204) @ApiInput(statusInput)
  status(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(statusInput)) body: z.infer<typeof statusInput>): Promise<void> {
    return this.clients.setStatus(id, body.status, { scope: 'internal', principal: req.principal });
  }

  @Access({ permission: 'clients:write', fresh: true }) @Post(':id/secret') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: z.object({ clientSecret: z.string() }), description: 'The replacement secret is returned once.' })
  async rotate(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) {
    return { clientSecret: await this.clients.rotateSecret(id, { scope: 'internal', principal: req.principal }) };
  }
}
