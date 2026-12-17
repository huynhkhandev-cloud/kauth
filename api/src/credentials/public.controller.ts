import { Body, Controller, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiAcceptedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Public } from '../authorization/access.guard.js';
import { CredentialsService } from './credentials.service.js';
import { BrowserService } from '../security/browser.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { ApiInput } from '../common/api-input.js';
import { messageResponse } from '../common/api-output.js';
import { SchemaPipe, emailSchema, passwordSchema, tokenSchema } from '../common/validation.js';

const emailInput = z.object({ email: emailSchema }).strict();
const passwordAction = z.object({ token: tokenSchema, password: passwordSchema }).strict();
const emailAction = z.object({ token: tokenSchema, purpose: z.enum(['email_verify', 'email_change']) }).strict();

@ApiTags('Public account actions')
@Public()
@Controller('api/v1')
export class PublicController {
  constructor(private readonly credentials: CredentialsService, private readonly browser: BrowserService, private readonly limits: RateLimitService) {}
  @Get('security/csrf')
  @ApiOkResponse({
    description: 'Use csrfToken in the X-CSRF-Token header on mutations from the same browser.',
    schema: { type: 'object', required: ['csrfToken'], properties: { csrfToken: { type: 'string' } } },
  })
  async csrf(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    await this.limits.take('csrf-ip', req.ip ?? 'unknown', 60, 60);
    const result = await this.browser.get(req, res, 'refresh');
    return { csrfToken: result.csrf };
  }
  private async mutation(req: Request): Promise<void> {
    await this.browser.assertMutation(req);
    await this.limits.take('account-action-ip', req.ip ?? 'unknown', 30, 900);
  }
  @Post('invitations/accept') @HttpCode(204) @ApiInput(passwordAction)
  async accept(@Req() req: Request, @Body(new SchemaPipe(passwordAction)) body: z.infer<typeof passwordAction>): Promise<void> { await this.mutation(req); await this.credentials.acceptInvitation(body.token, body.password); }
  @Post('password/forgot') @HttpCode(202) @ApiInput(emailInput)
  @ApiAcceptedResponse({
    description: 'The same acknowledgement is returned for existing and unknown accounts.',
    standardSchema: messageResponse,
  })
  async forgot(@Req() req: Request, @Body(new SchemaPipe(emailInput)) body: z.infer<typeof emailInput>) { await this.browser.assertMutation(req); await this.credentials.forgot(body.email, req.ip ?? 'unknown'); return { message: 'If this account is eligible, password reset instructions will be sent.' }; }
  @Post('password/reset') @HttpCode(204) @ApiInput(passwordAction)
  async reset(@Req() req: Request, @Body(new SchemaPipe(passwordAction)) body: z.infer<typeof passwordAction>): Promise<void> { await this.mutation(req); await this.credentials.reset(body.token, body.password); }
  @Post('email/verify') @HttpCode(204) @ApiInput(emailAction)
  async verify(@Req() req: Request, @Body(new SchemaPipe(emailAction)) body: z.infer<typeof emailAction>): Promise<void> { await this.mutation(req); await this.credentials.verifyEmail(body.token, body.purpose); }
}
