import { Body, Controller, Get, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiTags, type SchemaObject } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { InteractionsService } from './interactions.service.js';
import { Public } from '../authorization/access.guard.js';
import { SchemaPipe, emailSchema, passwordSchema, tokenSchema, idSchema, otpSchema } from '../common/validation.js';
import { ApiInput, emptyBody } from '../common/api-input.js';
import { ApiBrowserRedirect, ApiGoogleAuthorizationUrl, signInMethods, totpEnrollment, webauthnOptions } from '../common/api-output.js';
import { authenticationSchema } from '../mfa/webauthn.schemas.js';

const passwordInput = z.object({ email: emailSchema, password: passwordSchema }).strict();
const otpInput = z.object({ code: otpSchema }).strict();
const enrollmentInput = otpInput.extend({ factorId: idSchema });
const recoveryInput = z.object({ code: tokenSchema }).strict();
const consentInput = z.object({ approve: z.boolean() }).strict();
const completionQuery = z.object({ completion: tokenSchema }).strict();
const enterpriseDiscoverInput = z.object({ email: emailSchema }).strict();
const enterpriseStartInput = z.object({ connectionId: idSchema.optional(), email: emailSchema.optional() }).strict()
  .refine((v) => Boolean(v.connectionId || v.email), 'Provide connectionId or email.');
const resumeResponse = z.object({ redirectTo: z.string().describe('Provider resume URL for the current browser.') });
const consentRequired = z.object({ stage: z.literal('consent') });
const factorVerified = z.union([consentRequired, resumeResponse]);

@ApiTags('Interactions')
@Public()
@Controller('interaction/:uid')
export class InteractionsController {
  constructor(private readonly interactions: InteractionsService) {}
  @Post('google/start') @HttpCode(200) @ApiInput(emptyBody)
  @ApiGoogleAuthorizationUrl()
  googleStart(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.interactions.googleStart(uid, req, res); }
  @Get('google/complete')
  @ApiBrowserRedirect('Resume authorization or return to the current sign-in interaction.')
  @ApiQuery({ name: 'completion', required: true, schema: z.toJSONSchema(tokenSchema) as SchemaObject, description: 'One-time token from the Google callback.' })
  async googleComplete(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res() res: Response, @Query(new SchemaPipe(completionQuery)) query: z.infer<typeof completionQuery>): Promise<void> {
    const result = await this.interactions.googleComplete(uid, req, res, query.completion);
    res.redirect(303, typeof result.redirectTo === 'string' ? result.redirectTo : `/interaction/${encodeURIComponent(uid)}`);
  }
  @Post('enterprise/discover') @HttpCode(200) @ApiInput(enterpriseDiscoverInput)
  enterpriseDiscover(
    @Param('uid', new SchemaPipe(idSchema)) uid: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body(new SchemaPipe(enterpriseDiscoverInput)) body: z.infer<typeof enterpriseDiscoverInput>,
  ) {
    return this.interactions.enterpriseDiscover(uid, req, res, body.email);
  }
  @Post('enterprise/start') @HttpCode(200) @ApiInput(enterpriseStartInput)
  enterpriseStart(
    @Param('uid', new SchemaPipe(idSchema)) uid: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body(new SchemaPipe(enterpriseStartInput)) body: z.infer<typeof enterpriseStartInput>,
  ) {
    return this.interactions.enterpriseStart(uid, req, res, body);
  }
  @Get('enterprise/complete')
  async enterpriseComplete(
    @Param('uid', new SchemaPipe(idSchema)) uid: string,
    @Req() req: Request,
    @Res() res: Response,
    @Query(new SchemaPipe(completionQuery)) query: z.infer<typeof completionQuery>,
  ): Promise<void> {
    const result = await this.interactions.enterpriseComplete(uid, req, res, query.completion);
    res.redirect(303, typeof result.redirectTo === 'string' ? result.redirectTo : `/interaction/${encodeURIComponent(uid)}`);
  }
  @Get('context')
  @ApiOkResponse({ standardSchema: z.object({
    client: z.object({ name: z.string(), redirectOrigin: z.string().optional() }), stage: z.enum(['password', 'mfa', 'enroll', 'consent']),
    prompt: z.string(), scopes: z.array(z.string()), csrfToken: z.string(), expiresAt: z.iso.datetime(),
    webauthnEnabled: z.boolean(), methods: signInMethods, googleSignupAllowed: z.boolean(),
  }) })
  context(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response) { return this.interactions.describe(uid, req, res); }
  @Post('password') @HttpCode(200) @ApiInput(passwordInput)
  @ApiOkResponse({ standardSchema: z.union([z.object({ stage: z.enum(['enroll', 'mfa', 'consent']) }), resumeResponse]) })
  password(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(passwordInput)) body: z.infer<typeof passwordInput>) { return this.interactions.password(uid, req, res, body.email, body.password); }
  @Post('totp/enroll') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: totpEnrollment })
  enroll(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.interactions.enroll(uid, req, res); }
  @Post('totp/confirm') @HttpCode(200) @ApiInput(enrollmentInput)
  @ApiOkResponse({ standardSchema: consentRequired.extend({ recoveryCodes: z.array(z.string()) }) })
  confirm(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(enrollmentInput)) body: z.infer<typeof enrollmentInput>) { return this.interactions.verifyTotp(uid, req, res, body.code, body.factorId); }
  @Post('totp/verify') @HttpCode(200) @ApiInput(otpInput)
  @ApiOkResponse({ standardSchema: factorVerified })
  verify(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(otpInput)) body: z.infer<typeof otpInput>) { return this.interactions.verifyTotp(uid, req, res, body.code); }
  @Post('recovery') @HttpCode(200) @ApiInput(recoveryInput)
  @ApiOkResponse({ standardSchema: z.object({ stage: z.literal('recovery'), redirectTo: z.literal('/account/recovery') }) })
  recovery(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(recoveryInput)) body: z.infer<typeof recoveryInput>) { return this.interactions.recovery(uid, req, res, body.code); }
  @Post('consent') @HttpCode(200) @ApiInput(consentInput)
  @ApiOkResponse({ standardSchema: resumeResponse })
  consent(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(consentInput)) body: z.infer<typeof consentInput>) { return this.interactions.consent(uid, req, res, body.approve); }
  @Post('abort') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: resumeResponse })
  abort(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.interactions.abort(uid, req, res); }
  @Post('webauthn/options') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: webauthnOptions })
  webauthnOptions(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.interactions.webauthnOptions(uid, req, res); }
  @Post('webauthn/verify') @HttpCode(200) @ApiInput(authenticationSchema)
  @ApiOkResponse({ standardSchema: factorVerified })
  webauthnVerify(@Param('uid', new SchemaPipe(idSchema)) uid: string, @Req() req: Request, @Res({ passthrough: true }) res: Response, @Body(new SchemaPipe(authenticationSchema)) body: z.infer<typeof authenticationSchema>) { return this.interactions.verifyWebauthn(uid, req, res, body.challengeToken, body.response); }
}
