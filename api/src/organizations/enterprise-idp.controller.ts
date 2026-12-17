import { Controller, Get, Req, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { Public } from '../authorization/access.guard.js';
import { EnterpriseIdpService } from './enterprise-idp.service.js';

@ApiTags('Enterprise SSO')
@Public()
@Controller('api/v1/auth/enterprise')
export class EnterpriseIdpController {
  constructor(private readonly enterpriseIdp: EnterpriseIdpService) {}

  @Get('callback')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> {
    res.redirect(303, await this.enterpriseIdp.callback(req));
  }
}
