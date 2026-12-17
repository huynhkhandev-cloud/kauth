import { Body, Controller, Delete, Get, HttpCode, Post, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Public, Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { GoogleService } from './google.service.js';
import { ApiInput, emptyBody } from '../common/api-input.js';
import { ApiAuthorizationCallback, ApiGoogleAuthorizationUrl, signInMethods } from '../common/api-output.js';
import { SchemaPipe } from '../common/validation.js';

@ApiTags('Google sign-in')
@Controller('api/v1')
export class GoogleController {
  constructor(private readonly google: GoogleService) {}
  @Public() @Get('auth/methods')
  @ApiOkResponse({
    description: 'Available sign-in methods and whether new users may register through Google.',
    standardSchema: signInMethods.extend({ googleSignupAllowed: z.boolean() }),
  })
  methods() { return { password: true, google: this.google.enabled(), googleSignupAllowed: this.google.signupAllowed() }; }
  @Public() @Get('auth/google/callback')
  @ApiAuthorizationCallback('Continue the sign-in interaction or return to account security. Linking also requires the portal session that started the request.')
  async callback(@Req() req: Request, @Res() res: Response): Promise<void> { res.redirect(303, await this.google.callback(req)); }
  @Access() @Get('me/identities')
  @ApiOkResponse({ standardSchema: z.object({
    google: z.object({ linked: z.boolean(), linkedAt: z.iso.datetime().optional() }), hasPassword: z.boolean(),
  }) })
  identities(@Req() req: AuthenticatedRequest) { return this.google.linked(req.principal); }
  @Access() @Post('me/identities/google') @HttpCode(200) @ApiInput(emptyBody)
  @ApiGoogleAuthorizationUrl()
  link(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.google.startLink(req, req.principal); }
  @Access() @Delete('me/identities/google') @HttpCode(204) @ApiInput(emptyBody)
  unlink(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.google.unlink(req.principal); }
}
