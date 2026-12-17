import type { INestApplication } from '@nestjs/common';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Settings } from '../config/settings.js';
import { OpenApiService } from './openapi.service.js';

/** Shared by production startup and the isolated HTTP acceptance fixture. */
export function configureOpenApi(app: INestApplication): void {
  const settings = app.get(Settings);
  const interactionCookie = settings.cookie('interaction', false);
  const config = new DocumentBuilder()
    .setOpenAPIVersion('3.1.0')
    .setTitle('K-SSO application API')
    .setDescription('Cookie-bound account and administration APIs. OIDC endpoints are described by provider discovery. JSON mutations require a same-origin request and X-CSRF-Token.')
    .setVersion('1.0.0')
    .addServer(settings.origin)
    .addCookieAuth(settings.cookie('portal'), undefined, 'portalCookie')
    .addCookieAuth(settings.cookie('browser'), undefined, 'browserCookie')
    .addCookieAuth(interactionCookie, undefined, 'interactionCookie')
    .addCookieAuth(`${interactionCookie}.sig`, undefined, 'interactionSignature')
    .build();
  const document = SwaggerModule.createDocument(app, config);
  document.components ??= {};
  document.components.responses ??= {};
  document.components.responses.ApplicationError = {
    description: 'Application error. Use requestId to correlate the failure.',
    headers: { 'Retry-After': { description: 'Seconds to wait after HTTP 429 or 503.', schema: { type: 'integer', minimum: 1 } } },
    content: {
      'application/json': {
        schema: {
          type: 'object', required: ['error'], properties: {
            error: {
              type: 'object', required: ['code', 'message', 'requestId'],
              properties: { code: { type: 'string' }, message: { type: 'string' }, requestId: { type: 'string' } },
            },
          },
        },
      },
    },
  };
  for (const [path, item] of Object.entries(document.paths)) {
    if (!item) continue;
    for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
      const operation = item[method];
      if (!operation) continue;
      operation.responses.default ??= { $ref: '#/components/responses/ApplicationError' };
      if (/^\/api\/v1\/(?:me(?:\/|$)|internal(?:\/|$)|orgs(?:\/|$)|billing(?:\/|$)|org-invitations\/accept$|portal\/(?:session|logout)$)/.test(path)) {
        operation.security = [{ portalCookie: [], browserCookie: [] }];
      } else if (path.startsWith('/interaction/')) {
        const signedInteraction = { interactionCookie: [], interactionSignature: [] };
        operation.security = [path.endsWith('/context') ? signedInteraction : { ...signedInteraction, browserCookie: [] }];
      } else if (path.startsWith('/api/v1/payments/sepay/webhook') || path.startsWith('/api/v1/telegram/webhook') || path.startsWith('/scim/v2')) {
        operation.security = [];
      } else if (method !== 'get') {
        operation.security = [{ browserCookie: [] }];
      }
      const skipCsrf = path.startsWith('/api/v1/payments/sepay/webhook') || path.startsWith('/api/v1/telegram/webhook') || path.startsWith('/scim/v2') || path.startsWith('/mcp');
      if (method !== 'get' && !skipCsrf) operation.parameters = [...operation.parameters ?? [], { name: 'X-CSRF-Token', in: 'header', required: true, schema: { type: 'string' }, description: 'Obtain from the CSRF endpoint or interaction context in the same browser.' }];
      if (method !== 'get' && operation.security?.some((entry) => 'portalCookie' in entry)) {
        operation.parameters!.push({ name: 'X-KSSO-Expected-User', in: 'header', required: false, schema: { type: 'string' }, description: 'Reject the change with 409 if the session now belongs to another account.' });
      }
    }
  }
  app.get(OpenApiService).set(document);
}
