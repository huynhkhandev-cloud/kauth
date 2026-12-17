import {
  Body,
  Catch,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpException,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UseFilters,
  type ArgumentsHost,
  type ExceptionFilter,
} from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { ZodError } from 'zod';
import { Public } from '../authorization/access.guard.js';
import { ApiError, isDuplicate } from '../common/errors.js';
import { idSchema, SchemaPipe } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import {
  SCIM_ERROR_SCHEMA,
  SCIM_GROUP_SCHEMA,
  SCIM_USER_SCHEMA,
  ScimError,
  ScimService,
} from './scim.service.js';

@Catch()
export class ScimExceptionFilter implements ExceptionFilter {
  catch(error: unknown, host: ArgumentsHost): void {
    const res = host.switchToHttp().getResponse<Response>();
    if (res.headersSent) {
      res.end();
      return;
    }
    let status = 500;
    let scimType: string | undefined;
    let detail = 'The SCIM request could not be completed.';

    if (error instanceof ScimError) {
      status = error.getStatus();
      scimType = error.scimType;
      detail = error.publicMessage;
    } else if (error instanceof ZodError) {
      status = 400;
      scimType = 'invalidSyntax';
      detail = error.issues[0]?.message ?? 'Invalid SCIM request payload.';
    } else if (error instanceof ApiError) {
      status = error.getStatus();
      detail = error.publicMessage;
      if (error.code === 'uniqueness' || error.code === 'conflict') scimType = 'uniqueness';
      else if (error.code === 'invalid_input') scimType = 'invalidSyntax';
      else if (error.code === 'precondition_failed' || error.code === 'version_conflict') scimType = 'invalidVers';
      else if (error.code === 'last_org_owner') scimType = 'mutability';
    } else if (error instanceof HttpException) {
      status = error.getStatus();
      detail = status === 400 ? 'Invalid SCIM request syntax.' : 'SCIM request failed.';
      if (status === 400) scimType = 'invalidSyntax';
    } else if (isDuplicate(error)) {
      status = 409;
      scimType = 'uniqueness';
      detail = 'Duplicate SCIM resource.';
    }

    res.setHeader('Content-Type', 'application/scim+json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.status(status).json({
      schemas: [SCIM_ERROR_SCHEMA],
      status: String(status),
      ...(scimType ? { scimType } : {}),
      detail,
    });
  }
}

@ApiTags('SCIM v2 Directory Sync')
@Public()
@UseFilters(ScimExceptionFilter)
@Controller('scim/v2/:orgId')
export class ScimController {
  constructor(
    private readonly scim: ScimService,
    private readonly settings: Settings,
  ) {}

  private sendScim(res: Response, status: number, body: unknown, etag?: string): void {
    res.setHeader('Content-Type', 'application/scim+json; charset=utf-8');
    if (etag) res.setHeader('ETag', etag);
    res.status(status).json(body);
  }

  private parseCount(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === '') return fallback;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(100, Math.max(0, Math.trunc(parsed)));
  }

  @Get('ServiceProviderConfig')
  async serviceProviderConfig(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ) {
    await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    this.sendScim(res, 200, {
      schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
      patch: { supported: true },
      bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: 100 },
      changePassword: { supported: false },
      sort: { supported: false },
      etag: { supported: true },
      authenticationSchemes: [
        { type: 'oauthbearertoken', name: 'OAuth Bearer Token', description: 'Organization-scoped SCIM connector bearer token.' },
      ],
    });
  }

  @Get('ResourceTypes')
  async resourceTypes(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ) {
    await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    this.sendScim(res, 200, [
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'User', name: 'User', endpoint: '/Users', schema: SCIM_USER_SCHEMA },
      { schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'], id: 'Group', name: 'Group', endpoint: '/Groups', schema: SCIM_GROUP_SCHEMA },
    ]);
  }

  @Get('Schemas')
  async schemas(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ) {
    await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    this.sendScim(res, 200, {
      schemas: ['urn:ietf:params:scim:api:messages:2.0:ListResponse'],
      totalResults: 2,
      Resources: [
        { id: SCIM_USER_SCHEMA, name: 'User', description: 'K-SSO Organization SCIM User' },
        { id: SCIM_GROUP_SCHEMA, name: 'Group', description: 'K-SSO Organization SCIM Group' },
      ],
    });
  }

  @Get('Users')
  async listUsers(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Query('filter') filter: string | undefined,
    @Query('startIndex') startIndexRaw: string | undefined,
    @Query('count') countRaw: string | undefined,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    const startIndex = Math.max(1, Number(startIndexRaw) || 1);
    const count = this.parseCount(countRaw, 25);
    const body = await this.scim.listScimUsers(connector, this.settings.origin, { filter, startIndex, count });
    this.sendScim(res, 200, body);
  }

  @Get('Users/:id')
  async getUser(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    const user = await this.scim.getScimUser(connector, id, this.settings.origin);
    this.sendScim(res, 200, user, user.meta.version);
  }

  @Post('Users')
  async createUser(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    const user = await this.scim.createScimUser(connector, body, this.settings.origin);
    this.sendScim(res, 201, user, user.meta.version);
  }

  @Patch('Users/:id')
  async patchUser(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    const user = await this.scim.patchScimUser(connector, id, body, this.settings.origin, ifMatch);
    this.sendScim(res, 200, user, user.meta.version);
  }

  @Delete('Users/:id')
  @HttpCode(204)
  async deleteUser(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.users');
    await this.scim.deleteScimUser(connector, id);
  }

  @Get('Groups')
  async listGroups(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Query('filter') filter: string | undefined,
    @Query('startIndex') startIndexRaw: string | undefined,
    @Query('count') countRaw: string | undefined,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    const startIndex = Math.max(1, Number(startIndexRaw) || 1);
    const count = this.parseCount(countRaw, 100);
    const body = await this.scim.listScimGroups(connector, this.settings.origin, { filter, startIndex, count });
    this.sendScim(res, 200, body);
  }

  @Get('Groups/:id')
  async getGroup(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    const group = await this.scim.getScimGroup(connector, id, this.settings.origin);
    this.sendScim(res, 200, group, group.meta.version);
  }

  @Post('Groups')
  async createGroup(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Headers('authorization') auth: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    const group = await this.scim.createScimGroup(connector, body, this.settings.origin);
    this.sendScim(res, 201, group, group.meta.version);
  }

  @Put('Groups/:id')
  async putGroup(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    const group = await this.scim.putScimGroup(connector, id, body, this.settings.origin, ifMatch);
    this.sendScim(res, 200, group, group.meta.version);
  }

  @Patch('Groups/:id')
  async patchGroup(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
    @Headers('if-match') ifMatch: string | undefined,
    @Body() body: unknown,
    @Res() res: Response,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    const group = await this.scim.patchScimGroup(connector, id, body, this.settings.origin, ifMatch);
    this.sendScim(res, 200, group, group.meta.version);
  }

  @Delete('Groups/:id')
  @HttpCode(204)
  async deleteGroup(
    @Param('orgId', new SchemaPipe(idSchema)) orgId: string,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Headers('authorization') auth: string | undefined,
  ) {
    const connector = await this.scim.authenticateConnector(orgId, auth, 'scim.groups');
    await this.scim.deleteScimGroup(connector, id);
  }
}
