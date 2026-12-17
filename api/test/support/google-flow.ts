import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { vi } from 'vitest';
import { GOOGLE_ISSUER } from '../../src/federation/google.service.js';
import type { HttpFixture } from './http-fixture.js';

const endpoints = {
  discovery: `${GOOGLE_ISSUER}/.well-known/openid-configuration`,
  authorization: `${GOOGLE_ISSUER}/fixture/authorize`,
  token: `${GOOGLE_ISSUER}/fixture/token`,
  jwks: `${GOOGLE_ISSUER}/fixture/jwks`,
  userinfo: `${GOOGLE_ISSUER}/fixture/userinfo`,
};

export interface GoogleIdentity { sub: string; email: string; name: string }

export interface GoogleResponseOptions {
  identity?: GoogleIdentity;
  claims?: Record<string, unknown>;
  userInfoSubject?: string;
  invalidSignature?: boolean;
  tokenError?: boolean;
}
interface Exchange {
  identity: GoogleIdentity; nonce: string; challenge: string; accessToken: string; options: GoogleResponseOptions;
}

/** Synthetic signing material is created only when a suite explicitly calls this. */
export function createGoogleSigningMaterial() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  return { privateKey, kid, jwks: { keys: [{ ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] } };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

/**
 * Exercise the real OIDC client/JWT verifier against synthetic Google responses.
 * This transport never forwards to native fetch, Google, or any other network.
 * Reuse the signing material across tests because the service caches its JWKS.
 */
export function routeGoogleFetch(fixture: HttpFixture, signing: ReturnType<typeof createGoogleSigningMaterial>) {
  const clientId = fixture.settings.get('KSSO_GOOGLE_CLIENT_ID');
  const clientSecret = fixture.settings.get('KSSO_GOOGLE_CLIENT_SECRET');
  const redirectUri = `${fixture.settings.origin}/api/v1/auth/google/callback`;
  const codes = new Map<string, Exchange>();
  const accessTokens = new Map<string, Exchange>();
  const issuedTokens: string[] = [];
  const calls: Array<{ path: string; method: string }> = [];
  const overrides = new Map<string, () => Response>();
  let afterUserInfo: (() => Promise<void>) | undefined;
  const respond: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const allowed = (request.method === 'GET' && [endpoints.discovery, endpoints.jwks, endpoints.userinfo].includes(url.href))
      || (request.method === 'POST' && url.href === endpoints.token);
    if (!allowed) throw new Error('The Google fixture refused an unapproved outbound request.');
    calls.push({ path: url.pathname, method: request.method });
    const override = overrides.get(url.href);
    if (override) return override();
    if (url.href === endpoints.discovery) return json({
      issuer: GOOGLE_ISSUER, authorization_endpoint: endpoints.authorization, token_endpoint: endpoints.token,
      jwks_uri: endpoints.jwks, userinfo_endpoint: endpoints.userinfo,
      response_types_supported: ['code'], grant_types_supported: ['authorization_code'], subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_post'],
      code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
    });
    if (url.href === endpoints.jwks) return json(signing.jwks);
    if (url.href === endpoints.token) {
      if (!request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) return json({ error: 'invalid_request' }, 400);
      const form = new URLSearchParams(await request.text());
      const code = form.get('code');
      const exchange = code ? codes.get(code) : undefined;
      if (form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) return json({ error: 'invalid_client' }, 401);
      if (!code || !exchange || form.get('grant_type') !== 'authorization_code' || form.get('redirect_uri') !== redirectUri
        || createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') !== exchange.challenge) return json({ error: 'invalid_grant' }, 400);
      codes.delete(code);
      if (exchange.options.tokenError) return json({ error: 'invalid_grant' }, 400);
      const now = Math.floor(Date.now() / 1000);
      let idToken = await new SignJWT({
        iss: GOOGLE_ISSUER, sub: exchange.identity.sub, aud: clientId, iat: now, exp: now + 600,
        nonce: exchange.nonce, email: exchange.identity.email, email_verified: true, name: exchange.identity.name,
        ...exchange.options.claims,
      }).setProtectedHeader({ alg: 'RS256', kid: signing.kid }).sign(signing.privateKey);
      if (exchange.options.invalidSignature) {
        const parts = idToken.split('.');
        const signature = Buffer.from(parts[2]!, 'base64url');
        signature[0] = signature[0]! ^ 1;
        parts[2] = signature.toString('base64url');
        idToken = parts.join('.');
      }
      accessTokens.set(exchange.accessToken, exchange);
      issuedTokens.push(exchange.accessToken, idToken);
      return json({ access_token: exchange.accessToken, token_type: 'Bearer', expires_in: 600, id_token: idToken });
    }
    const bearer = request.headers.get('authorization');
    const exchange = bearer?.startsWith('Bearer ') ? accessTokens.get(bearer.slice(7)) : undefined;
    if (!exchange) return json({ error: 'invalid_token' }, 401);
    if (afterUserInfo) await afterUserInfo();
    return json({ sub: exchange.options.userInfoSubject ?? exchange.identity.sub, email: exchange.identity.email, email_verified: true, name: exchange.identity.name });
  };
  const replacement = vi.spyOn(globalThis, 'fetch').mockImplementation(respond);

  return {
    calls, issuedTokens, respond,
    override(endpoint: Exclude<keyof typeof endpoints, 'authorization'>, reply: () => Response) {
      const url = endpoints[endpoint];
      overrides.set(url, reply);
      return () => overrides.delete(url);
    },
    setAfterUserInfo(hook?: () => Promise<void>) { afterUserInfo = hook; },
    authorize(location: string, options: GoogleResponseOptions = {}) {
      const url = new URL(location);
      const params = url.searchParams;
      const state = params.get('state'); const nonce = params.get('nonce'); const challenge = params.get('code_challenge');
      if (`${url.origin}${url.pathname}` !== endpoints.authorization || url.hash
        || params.get('client_id') !== clientId || params.get('redirect_uri') !== redirectUri
        || params.get('response_type') !== 'code' || params.get('scope') !== 'openid email profile'
        || params.get('code_challenge_method') !== 'S256' || params.get('prompt') !== 'select_account'
        || params.get('access_type') !== 'online' || !state || !nonce || !challenge
        || [...params.keys()].some((key) => params.getAll(key).length !== 1)) throw new Error('The synthetic Google authorization request is invalid.');
      const identity = options.identity ?? { sub: randomUUID(), email: `${randomUUID()}@example.test`, name: 'Synthetic Google account' };
      const code = randomBytes(32).toString('base64url');
      codes.set(code, { identity, nonce, challenge, accessToken: randomBytes(32).toString('base64url'), options });
      const callback = new URL(redirectUri);
      callback.search = new URLSearchParams({ state, code, iss: GOOGLE_ISSUER }).toString();
      return { identity, state, callback: callback.href };
    },
    restore() { replacement.mockRestore(); },
  };
}

export type GoogleTransport = ReturnType<typeof routeGoogleFetch>;
