import { Body, Controller, Get, Headers, HttpCode, Post, Put, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput } from '../common/api-input.js';
import { SchemaPipe } from '../common/validation.js';
import {
  GeneralSettingsService,
  generalSettingsDraftInputSchema,
  publishGeneralSettingsInputSchema,
  rollbackGeneralSettingsInputSchema,
  verifyGeneralSettingsInputSchema,
} from './general-settings.service.js';

function parseIfMatch(header?: string): { version?: number; revision?: number } | undefined {
  if (!header) return undefined;
  const cleaned = header.trim().replace(/^W\//, '').replace(/^"|"$/g, '');
  const withRev = /^(?:gs-v)?(\d+)-r(\d+)$/.exec(cleaned);
  if (withRev) return { version: Number(withRev[1]), revision: Number(withRev[2]) };
  const match = /^(?:gs-v)?(\d+)(?:-.*)?$/.exec(cleaned);
  return match ? { version: Number(match[1]) } : undefined;
}

@ApiTags('Public general settings')
@Public()
@Controller('api/v1/public/settings')
export class PublicGeneralSettingsController {
  constructor(private readonly generalSettings: GeneralSettingsService) {}

  @Get('general')
  @ApiOkResponse({ description: 'Published allowlisted project contact & business settings.' })
  async getPublicGeneral(
    @Headers('if-none-match') ifNoneMatch: string | undefined,
    @Res() res: Response,
  ) {
    const { dto, cacheable } = await this.generalSettings.getPublishedForHttp();
    if (!cacheable) {
      // Write raw JSON via res.end so Express never auto-generates a weak ETag or responds 304 for fallback data.
      res.removeHeader('ETag');
      res.status(200);
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.end(JSON.stringify(dto));
      return;
    }
    res.setHeader('ETag', dto.etag);
    res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
    if (ifNoneMatch && ifNoneMatch.trim() === dto.etag) {
      res.status(304).end();
      return;
    }
    res.status(200).json(dto);
  }
}

@ApiTags('Internal general settings')
@Controller('api/v1/internal/settings/general')
export class InternalGeneralSettingsController {
  constructor(private readonly generalSettings: GeneralSettingsService) {}

  @Get()
  @Access({ permission: 'general_settings:read' })
  overview() {
    return this.generalSettings.getAdminOverview();
  }

  @Get('draft')
  @Access({ permission: 'general_settings:read' })
  async draft(@Res({ passthrough: true }) res: Response) {
    const data = await this.generalSettings.getDraft();
    if (data.draft?.etag) res.setHeader('ETag', data.draft.etag);
    return data;
  }

  @Put('draft')
  @Access({ permission: 'general_settings:write' })
  @ApiInput(generalSettingsDraftInputSchema)
  async saveDraft(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new SchemaPipe(generalSettingsDraftInputSchema)) body: z.infer<typeof generalSettingsDraftInputSchema>,
  ) {
    const saved = await this.generalSettings.saveDraft(req.principal, body, parseIfMatch(ifMatch));
    res.setHeader('ETag', saved.etag);
    return saved;
  }

  @Post('verify')
  @HttpCode(200)
  @Access({ permission: 'general_settings:write', fresh: true })
  @ApiInput(verifyGeneralSettingsInputSchema)
  async verify(
    @Req() req: AuthenticatedRequest,
    @Res({ passthrough: true }) res: Response,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new SchemaPipe(verifyGeneralSettingsInputSchema)) body: z.infer<typeof verifyGeneralSettingsInputSchema>,
  ) {
    const verified = await this.generalSettings.verifyContact(req.principal, body, parseIfMatch(ifMatch));
    res.setHeader('ETag', verified.etag);
    return verified;
  }

  @Post('publish')
  @HttpCode(200)
  @Access({ permission: 'general_settings:publish', fresh: true })
  @ApiInput(publishGeneralSettingsInputSchema)
  publish(
    @Req() req: AuthenticatedRequest,
    @Headers('if-match') ifMatch: string | undefined,
    @Body(new SchemaPipe(publishGeneralSettingsInputSchema)) body: z.infer<typeof publishGeneralSettingsInputSchema>,
  ) {
    return this.generalSettings.publish(req.principal, body, parseIfMatch(ifMatch));
  }

  @Post('rollback')
  @HttpCode(200)
  @Access({ permission: 'general_settings:publish', fresh: true })
  @ApiInput(rollbackGeneralSettingsInputSchema)
  rollback(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(rollbackGeneralSettingsInputSchema)) body: z.infer<typeof rollbackGeneralSettingsInputSchema>,
  ) {
    return this.generalSettings.rollback(req.principal, body);
  }
}
