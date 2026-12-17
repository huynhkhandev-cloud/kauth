import * as oidc from 'openid-client';
import { expiredAction } from '../common/errors.js';

/** Express can match route variants. Only the registered URI may claim login state. */
export function authorizationCallbackUrl(redirectUri: string, requestTarget: string): URL {
  const url = new URL(redirectUri);
  const query = requestTarget.indexOf('?');
  const target = query < 0 ? requestTarget : requestTarget.slice(0, query);
  if ((target !== url.pathname && target !== redirectUri) || requestTarget.includes('#')) throw expiredAction();
  if (query >= 0) url.search = requestTarget.slice(query);
  return url;
}

/** The OIDC client checks state and the response issuer before raising this error. */
export function isAuthorizationDenied(error: unknown, url: URL): boolean {
  return error instanceof oidc.AuthorizationResponseError && error.error === 'access_denied'
    && !['code', 'id_token', 'access_token'].some((name) => url.searchParams.has(name));
}

/** A token endpoint may reject the client in the OAuth body or in an HTTP challenge. */
export function rejectedClientAuthentication(error: unknown): boolean {
  if (error instanceof oidc.ResponseBodyError) return error.error === 'invalid_client';
  return error instanceof oidc.WWWAuthenticateChallengeError && error.status === 401
    && error.cause.some(({ scheme, parameters }) => parameters.error === 'invalid_client'
      || (scheme === 'basic' && parameters.error === undefined));
}

export function idTokenClaimsForClient(tokens: oidc.TokenEndpointResponseHelpers, clientId: string) {
  const claims = tokens.claims();
  // The library checks azp for multiple audiences. A single audience may also carry azp.
  if (claims?.azp !== undefined && claims.azp !== clientId) throw new oidc.ClientError('Unexpected ID Token authorized party.');
  return claims;
}

/** Preserve the issuer's exact subject when using it as a database key. */
export function isOidcSubject(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && !/\P{ASCII}/u.test(value);
}

// openid-client preserves ClientError instances thrown by a custom fetch.
class OidcTransportError extends oidc.ClientError {}

export const fetchOidc: oidc.CustomFetch = async (url, options) => {
  const body = options.body instanceof Uint8Array ? Uint8Array.from(options.body) : options.body;
  let response: Response;
  try { response = await fetch(url, { ...options, body }); }
  catch { throw new OidcTransportError(); }
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    await response.body?.cancel().catch(() => undefined);
    throw new OidcTransportError();
  }
  return response;
};

export function isOidcUnavailable(error: unknown): boolean {
  if (error instanceof OidcTransportError) return true;
  if (error instanceof oidc.AuthorizationResponseError || error instanceof oidc.ResponseBodyError) {
    return error.error === 'temporarily_unavailable' || error.error === 'server_error';
  }
  if (!(error instanceof oidc.ClientError)) return false;
  if (error.code === 'OAUTH_TIMEOUT' || error.code === 'OAUTH_ABORT') return true;
  // A body transport failure after headers arrived can surface as a wrapped JSON parse error.
  if (error.code !== 'OAUTH_PARSE_ERROR' || !(error.cause instanceof Error)) return false;
  const cause = error.cause.cause;
  return cause instanceof TypeError || (cause instanceof DOMException && (cause.name === 'TimeoutError' || cause.name === 'AbortError'));
}
