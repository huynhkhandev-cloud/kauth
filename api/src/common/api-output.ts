import { applyDecorators } from '@nestjs/common';
import { ApiOkResponse, ApiQuery, ApiSecurity, ApiSeeOtherResponse } from '@nestjs/swagger';
import { z } from 'zod';

export const signInMethods = z.object({ password: z.literal(true), google: z.boolean() });
export const messageResponse = z.object({ message: z.string() });
export const pagedResponse = (item: z.ZodType) => z.object({ items: z.array(item).max(100), nextCursor: z.string().nullable() });
export const publicProfile = z.object({
  id: z.string(), subject: z.string(), email: z.email(), emailVerified: z.boolean(), name: z.string(),
  status: z.enum(['invited', 'active', 'suspended', 'deleted']), createdAt: z.iso.datetime(),
});
export const totpEnrollment = z.object({ factorId: z.string(), secret: z.string(), uri: z.url() });
export const webauthnOptions = z.object({
  challengeToken: z.string(), options: z.looseObject({ challenge: z.string() }),
});

export const ApiBrowserRedirect = (description: string) => ApiSeeOtherResponse({
  description,
  headers: { Location: { required: true, description: 'Next URL for this browser.', schema: { type: 'string', format: 'uri-reference' } } },
});
export const ApiAuthorizationCallback = (description: string) => applyDecorators(
  ApiBrowserRedirect(description),
  ApiSecurity('browserCookie'),
  ApiQuery({ name: 'state', required: true, schema: { type: 'string', minLength: 1, maxLength: 128 }, description: 'One-time state returned to the browser that started the flow.' }),
  ApiQuery({ name: 'code', required: false, type: String, description: 'Authorization code returned on success.' }),
  ApiQuery({ name: 'error', required: false, type: String, description: 'OAuth error returned when authorization fails or is declined.' }),
  ApiQuery({ name: 'iss', required: true, type: String, description: 'Issuer identifier returned by the authorization server.' }),
);
export const ApiGoogleAuthorizationUrl = () => ApiOkResponse({
  description: 'Navigate the same browser to redirectTo to continue with Google.',
  standardSchema: z.object({ redirectTo: z.url() }),
});
