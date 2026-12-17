import { Controller, Get } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Access } from '../authorization/access.guard.js';
import { OpenApiService } from './openapi.service.js';

@ApiTags('Operations')
@Access({ permission: 'audit:read' })
@Controller('api/v1/internal')
export class OpenApiController {
  constructor(private readonly openapi: OpenApiService) {}
  @Get('openapi.json')
  @ApiOkResponse({ description: 'OpenAPI 3.1 document for the K-SSO application API.', schema: {
    type: 'object', required: ['openapi', 'info', 'paths'],
    properties: { openapi: { type: 'string', enum: ['3.1.0'] }, info: { type: 'object' }, paths: { type: 'object' } },
  } })
  document() { return this.openapi.get(); }
}
