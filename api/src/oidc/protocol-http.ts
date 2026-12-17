import { Logger } from '@nestjs/common';
import type Provider from 'oidc-provider';
import type { Response } from 'express';
import { errors, type KoaContextWithOIDC } from 'oidc-provider';
import type { AuditService } from '../audit/audit.service.js';
import type { ClientsService } from '../clients/clients.service.js';
import type { RateLimitService } from '../security/rate-limit.service.js';
import type { MetricsService } from '../health/metrics.service.js';
import { ApiError, isDependencyUnavailable, retryAfterSeconds } from '../common/errors.js';
import { checkLogoutReturn, isAccountSwitch } from './logout-return.js';
import { assertBrowserOrigin } from '../security/browser.service.js';

const html = (value: string): string => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
// Match the pinned provider router's ASCII case-insensitive paths and optional final slash.
// This is only for policy selection; never rewrite the request or case-sensitive interaction ID.
const routePath = (path: string): string => path.replace(/\/$/, '').toLowerCase();
const browserAuthorization = (path: string): boolean => routePath(path) === '/auth' || routePath(path).startsWith('/auth/');

function rejectTargets(parameters: URLSearchParams | Record<string, unknown>): void {
  const has = (name: string) => parameters instanceof URLSearchParams ? parameters.has(name) : Object.hasOwn(parameters, name);
  if (has('resource') || has('audience')) throw new errors.InvalidTarget('This provider has no registered API resource.');
  if (has('authorization_details') || has('dpop_jkt')) throw new errors.InvalidRequest('The requested protocol extension is not enabled.');
}

/** The provider validates the secret but treats Basic and form credentials as interchangeable. */
export function assertRegisteredClientAuth(ctx: KoaContextWithOIDC | undefined, registered = 'client_secret_basic'): void {
  if (!ctx || ctx.oidc.client || !['token', 'introspection', 'revocation'].includes(ctx.oidc.route)) return;
  const body = ctx.oidc.body ?? {};
  const header = ctx.headers.authorization !== undefined;
  const form = Object.hasOwn(body, 'client_secret');
  if ((header && form) || Object.hasOwn(body, 'client_assertion') || Object.hasOwn(body, 'client_assertion_type')) {
    throw new errors.InvalidRequest('Use a single registered client authentication method.');
  }
  const expected = header ? 'client_secret_basic' : 'client_secret_post';
  if ((!header && !form) || registered !== expected) throw new errors.InvalidClientAuth();
}

/** Runs inside the provider's authorization error/redirect validation boundary. */
export async function assertAuthorizationRequest(ctx: KoaContextWithOIDC, clients: ClientsService): Promise<void> {
  const query = new URLSearchParams(ctx.querystring);
  const seen = new Set<string>();
  for (const name of query.keys()) {
    if (seen.has(name)) throw new errors.InvalidRequest('Authorization parameters must not be repeated.');
    seen.add(name);
  }
  rejectTargets(query);
  if (!query.get('nonce')?.trim() || !query.get('state')?.trim()) throw new errors.InvalidRequest('State and nonce are required.');
  if (query.get('code_challenge_method') !== 'S256') throw new errors.InvalidRequest('S256 PKCE is required.');
  const clientId = ctx.oidc.client?.clientId;
  if (!clientId) throw new errors.InvalidRequest('The authorization client is missing.');
  const policy = await clients.active(clientId).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === 'invalid_client') throw new errors.InvalidRequest('The application configuration changed. Start sign-in again.');
    throw error;
  });
  const requested = (query.get('scope') ?? '').split(' ').filter(Boolean);
  const invalidScope = requested.find((scope) => !policy.scopes.includes(scope));
  if (invalidScope) throw new errors.InvalidScope('An unapproved scope was requested.', invalidScope);
}

/** Called by findAccount before either supported grant can issue tokens. */
export function assertTokenRequest(ctx: KoaContextWithOIDC): void {
  if (ctx.oidc.route !== 'token') return;
  rejectTargets(ctx.oidc.body ?? {});
  const params = ctx.oidc.params;
  // The provider checks equality when supplied, but makes this parameter optional with S256.
  if (params?.grant_type === 'authorization_code' && !params.redirect_uri) {
    throw new errors.InvalidRequest('The redirect_uri parameter is required for code exchange.');
  }
}

function failureResponse(path: string, error: unknown) {
  let code = 'server_error'; let status = 500;
  if (error instanceof errors.OIDCProviderError && error.expose && /^[a-z_]{1,64}$/.test(error.error)) {
    code = error.error; status = error.statusCode;
  } else if (error instanceof ApiError && error.code === 'invalid_client') {
    code = 'invalid_client'; status = 400;
  } else if (error instanceof ApiError && error.code === 'invalid_origin') {
    code = 'invalid_request'; status = error.getStatus();
  } else if (error instanceof ApiError && (error.code === 'rate_limited' || error.getStatus() === 503)) {
    code = 'temporarily_unavailable'; status = error.getStatus();
  } else if (isDependencyUnavailable(error)) {
    code = 'temporarily_unavailable'; status = 503;
  }
  const headers: Record<string, string> = { 'Cache-Control': 'no-store', Pragma: 'no-cache' };
  const retry = retryAfterSeconds(status, error);
  if (retry !== undefined) headers['Retry-After'] = String(retry);
  const description = status >= 500 || status === 429 ? 'The service is temporarily unavailable. Try again later.' : 'The protocol request could not be completed. Start sign-in again.';
  const body = browserAuthorization(path)
    ? `<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign-in error</title><body><h1>Sign-in could not be completed</h1><p>${html(code)}</p><p>${description}</p></body></html>`
    : { error: code, error_description: description };
  return { status, headers, body, type: typeof body === 'string' ? 'html' : 'application/json' };
}

export function writeProtocolBoundaryFailure(res: Response, path: string, error: unknown): void {
  const { status, headers, body, type } = failureResponse(path, error);
  res.removeHeader('Location');
  res.removeHeader('WWW-Authenticate');
  res.status(status).set(headers).type(type).send(body);
}

function writeFailure(ctx: KoaContextWithOIDC, error: unknown): void {
  const { status, headers, body, type } = failureResponse(ctx.path, error);
  ctx.remove('Location');
  ctx.remove('WWW-Authenticate');
  ctx.set(headers);
  ctx.status = status;
  ctx.type = type;
  ctx.body = body;
}

function setFormDestination(ctx: KoaContextWithOIDC, uri: string, includeSelf: boolean): void {
  const destination = new URL(uri);
  if (!['http:', 'https:'].includes(destination.protocol) || /[;,\s]/.test(destination.origin)) throw new errors.InvalidRedirectUri();
  const csp = ctx.response.get('Content-Security-Policy');
  if (!csp) return;
  const directives = csp.split(';').map((directive) => directive.trim()).filter((directive) =>
    directive
    && !/^form-action(?:\s|$)/i.test(directive)
    && !(destination.protocol === 'http:' && /^upgrade-insecure-requests(?:\s|$)/i.test(directive)),
  );
  const sources = includeSelf ? `'self' ${destination.origin}` : destination.origin;
  ctx.set('Content-Security-Policy', [...directives, `form-action ${sources}`].join('; '));
}

function configureFormHeaders(ctx: KoaContextWithOIDC): void {
  if (typeof ctx.body !== 'string' || !ctx.oidc) return;
  const { client, params, session, route } = ctx.oidc;
  const accountSwitch = route === 'resume' && Boolean(session && isAccountSwitch(session, ctx));
  if (ctx.status === 200 && (route === 'end_session' || accountSwitch)) {
    // A native form POST under no-referrer can send Origin: null. Expose only
    // the issuer origin on the document that submits the confirmation.
    ctx.set('Referrer-Policy', 'strict-origin');
  }
  if (accountSwitch && ctx.status === 200) {
    const uri = ctx.oidc.entities.Interaction?.params?.redirect_uri;
    if (typeof uri === 'string') setFormDestination(ctx, uri, true);
    return;
  }
  if (!params) return;
  if (browserAuthorization(ctx.path) && ctx.oidc.responseMode === 'form_post') {
    const uri = params.redirect_uri;
    if (typeof uri === 'string' && client?.redirectUriAllowed(uri)) setFormDestination(ctx, uri, false);
  } else if (ctx.oidc.route === 'end_session' && ctx.status === 200) {
    // The browser posts to the issuer, then follows the confirmation's redirect to the RP.
    const uri = params.post_logout_redirect_uri;
    if (typeof uri === 'string' && client?.postLogoutRedirectUriAllowed(uri)) setFormDestination(ctx, uri, true);
  }
}

export function configureProtocolHttp(provider: Provider, dependencies: { audit: AuditService; limits: RateLimitService; metrics: MetricsService }): void {
  const { audit, limits, metrics } = dependencies;
  const issuerOrigin = new URL(provider.issuer).origin;
  const logger = new Logger('OidcProtocol');
  interface RequestFailures { events: Set<string>; unavailable?: unknown }
  const failures = new WeakMap<object, RequestFailures>();
  // EventEmitter does not await asynchronous listeners. Collect events synchronously,
  // then persist them before the enclosing request middleware releases its response.
  const record = (event: string) => (ctx: KoaContextWithOIDC): void => { failures.get(ctx)?.events.add(event); };
  provider.on('authorization.success', (ctx, result) => {
    const failure = failures.get(ctx);
    if (!failure || typeof result?.code !== 'string') return;
    // The provider emits before rendering the response. An error may still replace the callback.
    const res = ctx.res;
    const head = ctx.method === 'HEAD';
    res.once('finish', () => {
      if (!failure.events.size && (res.statusCode === 303 || (!head && res.statusCode === 200))) metrics.completeAuthorization();
    });
  });
  provider.on('grant.error', record('grant.error'));
  provider.on('authorization.error', record('authorization.error'));
  provider.on('userinfo.error', record('userinfo.error'));
  provider.on('introspection.error', record('introspection.error'));
  provider.on('revocation.error', record('revocation.error'));
  provider.on('end_session.error', record('end_session.error'));
  provider.on('end_session_confirm.error', record('end_session_confirm.error'));
  provider.on('end_session_success.error', record('end_session_success.error'));
  provider.on('discovery.error', record('discovery.error'));
  provider.on('jwks.error', record('jwks.error'));
  provider.on('server_error', (ctx, error) => {
    const state = failures.get(ctx);
    if (!state) return;
    state.events.add('server_error');
    // The provider catches adapter errors and emits the original exception.
    // Restore our bounded unavailable response after its error handler returns.
    if ((error instanceof ApiError && error.getStatus() === 503) || isDependencyUnavailable(error)) state.unavailable = error;
  });

  provider.use(async (context, next) => {
    const ctx = context as KoaContextWithOIDC;
    const path = routePath(ctx.path);
    const failure: RequestFailures = { events: new Set() };
    failures.set(ctx, failure);
    try {
      ctx.set('Cache-Control', path === '/jwks' || path.startsWith('/.well-known/') ? 'public, max-age=60' : 'no-store');
      if (path === '/session/end/confirm' && ctx.method === 'POST') assertBrowserOrigin(ctx.req.headers, issuerOrigin);
      if (browserAuthorization(path) && (ctx.method === 'GET' || ctx.method === 'HEAD')) {
        if (path === '/auth') metrics.startAuthorization();
        await limits.take('oidc-authorize-ip', ctx.ip, 120, 60);
      }
      if (path === '/token' || path === '/token/revocation' || path === '/token/introspection') {
        if (path === '/token' && ctx.method === 'POST') {
          const res = ctx.res;
          res.once('finish', () => metrics.tokenResponse(res.statusCode));
        }
        await limits.take('oidc-token-ip', ctx.ip, 120, 60);
        rejectTargets(new URLSearchParams(ctx.querystring));
      }
      await next();
      await checkLogoutReturn(ctx);
      configureFormHeaders(ctx);
      if (ctx.status >= 400) {
        ctx.set('Cache-Control', 'no-store');
        if (ctx.oidc?.route === 'end_session_confirm') ctx.remove('Location');
      }
    } catch (error) {
      failure.events.add('request.error');
      writeFailure(ctx, error);
    }
    try {
      for (const event of failure.events) await audit.record({ action: `oidc.${event}`, outcome: 'failure' });
      if (failure.unavailable) writeFailure(ctx, failure.unavailable);
    } catch {
      logger.error('OIDC failure audit could not be persisted.');
      writeFailure(ctx, new ApiError('unavailable', 'The service is temporarily unavailable.', 503));
    } finally { failures.delete(ctx); }
  });
}
