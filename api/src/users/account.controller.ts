import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from '@nestjs/common';
import { ApiAcceptedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { AccountService } from './account.service.js';
import { UsersService } from './users.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { WebauthnService } from '../mfa/webauthn.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { SchemaPipe, displayNameSchema, mailboxSchema, idSchema, passwordSchema, otpSchema, paginationSchema } from '../common/validation.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { messageResponse, pagedResponse, publicProfile, totpEnrollment, webauthnOptions } from '../common/api-output.js';
import { registrationSchema } from '../mfa/webauthn.schemas.js';
import { AccountGrantsService } from '../oidc/account-grants.js';

const profileInput = z.object({ name: displayNameSchema }).strict();
const passwordInput = z.object({ currentPassword: passwordSchema, password: passwordSchema }).strict();
const emailInput = z.object({ email: mailboxSchema }).strict();
const confirmInput = z.object({ factorId: idSchema, code: otpSchema }).strict();
const recoveryCodes = z.object({ recoveryCodes: z.array(z.string()) });

@ApiTags('Account')
@Access()
@Controller('api/v1/me')
export class AccountController {
  constructor(private readonly account: AccountService, private readonly users: UsersService, private readonly credentials: CredentialsService, private readonly webauthn: WebauthnService, private readonly limits: RateLimitService, private readonly grants: AccountGrantsService) {}
  @Get()
  @ApiOkResponse({ standardSchema: publicProfile })
  profile(@Req() req: AuthenticatedRequest) { return this.users.publicProfile(req.principal.user); }
  @Get('applications') @ApiPagination()
  @ApiOkResponse({ description: 'Applications with current OIDC grants for the signed-in account.', standardSchema: pagedResponse(z.object({ clientId: z.string(), name: z.string() })) })
  applications(@Req() req: AuthenticatedRequest, @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) {
    return this.grants.list(req.principal.user, query.cursor, query.limit);
  }
  @Patch() @ApiInput(profileInput)
  @ApiOkResponse({ standardSchema: publicProfile })
  update(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(profileInput)) body: z.infer<typeof profileInput>) { return this.account.updateProfile(req.principal, body.name); }
  @Post('password') @HttpCode(204) @ApiInput(passwordInput)
  password(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(passwordInput)) body: z.infer<typeof passwordInput>): Promise<void> { return this.credentials.changePassword(req.principal, body.currentPassword, body.password, req.ip ?? 'unknown'); }
  @Post('email-change') @HttpCode(202) @ApiInput(emailInput)
  @ApiAcceptedResponse({ standardSchema: messageResponse })
  async email(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emailInput)) body: z.infer<typeof emailInput>) { await this.limits.take('email-change', req.principal.user._id, 3, 3600); await this.credentials.requestEmailChange(req.principal, body.email); return { message: 'Check your new email address to confirm the change.' }; }
  @Get('mfa')
  @ApiOkResponse({ standardSchema: z.object({
    totp: z.object({ id: z.string(), createdAt: z.iso.datetime() }).nullable(),
    securityKeys: z.array(z.object({
      _id: z.string(), name: z.string(), createdAt: z.iso.datetime(), lastUsedAt: z.iso.datetime().optional(),
      deviceType: z.string(), backedUp: z.boolean(),
    })), remainingRecoveryCodes: z.int().nonnegative(),
  }) })
  factors(@Req() req: AuthenticatedRequest) { return this.account.factors(req.principal); }
  @Access({ recovery: true }) @Post('mfa/totp/enroll') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: totpEnrollment })
  enroll(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.account.enrollTotp(req.principal); }
  @Access({ recovery: true }) @Post('mfa/totp/confirm') @HttpCode(200) @ApiInput(confirmInput)
  @ApiOkResponse({ standardSchema: recoveryCodes.extend({ signInRequired: z.literal(true) }) })
  confirm(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(confirmInput)) body: z.infer<typeof confirmInput>) { return this.account.confirmTotp(req.principal, body.factorId, body.code); }
  @Delete('mfa/totp') @HttpCode(204) @ApiInput(emptyBody)
  revokeTotp(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.account.revokeTotp(req.principal); }
  @Post('recovery-codes') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: recoveryCodes })
  codes(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { return this.account.replaceRecoveryCodes(req.principal); }
  @Get('sessions') @ApiPagination()
  @ApiOkResponse({ standardSchema: pagedResponse(z.object({
    id: z.string(), current: z.boolean(), kind: z.enum(['full', 'recovery']), userAgent: z.string(),
    createdAt: z.iso.datetime(), lastSeenAt: z.iso.datetime(), expiresAt: z.iso.datetime(),
  })) })
  sessions(@Req() req: AuthenticatedRequest, @Query(new SchemaPipe(paginationSchema)) query: z.infer<typeof paginationSchema>) { return this.account.listSessions(req.principal, query.cursor, query.limit); }
  @Delete('sessions') @HttpCode(204) @ApiInput(emptyBody)
  revokeAll(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.account.revokeSession(req.principal); }
  @Delete('sessions/:id') @HttpCode(204) @ApiInput(emptyBody)
  revokeOne(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.account.revokeSession(req.principal, id); }
  @Post('mfa/webauthn/options') @HttpCode(200) @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: webauthnOptions })
  async registrationOptions(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>) { await this.limits.take('webauthn-enroll', req.principal.user._id, 10, 600); return this.webauthn.portalRegistrationOptions(req.principal); }
  @Post('mfa/webauthn/confirm') @HttpCode(200) @ApiInput(registrationSchema)
  @ApiOkResponse({ standardSchema: z.object({ signInRequired: z.literal(true) }) })
  async registrationConfirm(@Req() req: AuthenticatedRequest, @Body(new SchemaPipe(registrationSchema)) body: z.infer<typeof registrationSchema>) { await this.limits.take('webauthn-enroll', req.principal.user._id, 10, 600); await this.webauthn.finishRegistration(req.principal, body.challengeToken, body.response, body.name); return { signInRequired: true }; }
  @Delete('mfa/webauthn/:id') @HttpCode(204) @ApiInput(emptyBody)
  removeSecurityKey(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string, @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>): Promise<void> { return this.account.removeSecurityKey(req.principal, id); }
}
