import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { parseSetCookie, serialize } from 'cookie';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { Secret, TOTP } from 'otpauth';
import type supertest from 'supertest';
import { ClientsService, type ClientInput } from '../../src/clients/clients.service.js';
import { PasswordService } from '../../src/credentials/password.service.js';
import type { Role, User } from '../../src/database/entities.js';
import { TotpService } from '../../src/mfa/totp.service.js';
import { UsersService } from '../../src/users/users.service.js';
import type { HttpFixture } from './http-fixture.js';

interface StoredCookie { name: string; value: string; path: string; expiresAt: number }
export interface ProtocolClient {
  clientId: string;
  secret: string;
  redirectUri: string;
  tokenEndpointAuthMethod?: ClientInput['tokenEndpointAuthMethod'];
}
export interface PasswordIdentity { user: User; password: string }
export interface Authorization {
  client: ProtocolClient; issuer: string; state: string; nonce: string; verifier: string; params: URLSearchParams; path: string;
}

/** Cookie replay for one simulated HTTPS origin; this is not a browser implementation. */
export class ProtocolBrowser {
  private readonly cookies = new Map<string, StoredCookie>();
  private csrf?: string;
  constructor(private readonly fixture: HttpFixture) {}

  private url(path: string): URL {
    const url = new URL(path, this.fixture.settings.origin);
    if (url.origin !== this.fixture.settings.origin || url.username || url.password) throw new Error('The protocol harness cannot follow an external URL.');
    return url;
  }

  request(method: 'get' | 'post' | 'delete', path: string, body?: Record<string, unknown>, encoding: 'json' | 'form' = 'json'): supertest.Test {
    const url = this.url(path);
    const cookies = [...this.cookies.values()].filter((cookie) => cookie.expiresAt > Date.now()
      && (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith('/') ? cookie.path : `${cookie.path}/`)))
      .sort((left, right) => right.path.length - left.path.length)
      .map((cookie) => serialize(cookie.name, cookie.value)).join('; ');
    const request = this.fixture.request(method, `${url.pathname}${url.search}`).redirects(0);
    if (cookies) request.set('Cookie', cookies);
    if (method !== 'get') {
      request.set('Origin', this.fixture.settings.origin);
      if (encoding === 'form') request.type('form');
      else if (this.csrf) request.set('X-CSRF-Token', this.csrf);
      request.send(body ?? {});
    }
    request.expect((response: supertest.Response) => {
      const headers: unknown = response.headers['set-cookie'];
      if (!Array.isArray(headers)) return;
      for (const header of headers) {
        if (typeof header !== 'string') continue;
        const cookie = parseSetCookie(header);
        if (cookie.domain && cookie.domain.replace(/^\./, '').toLowerCase() !== url.hostname) throw new Error('The protocol fixture received a foreign cookie domain.');
        const path = cookie.path?.startsWith('/') ? cookie.path : url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/';
        const key = `${path}\n${cookie.name}`;
        const expiresAt = cookie.maxAge === undefined ? cookie.expires?.getTime() ?? Infinity : Date.now() + cookie.maxAge * 1000;
        if (cookie.value === undefined || expiresAt <= Date.now()) this.cookies.delete(key);
        else this.cookies.set(key, { name: cookie.name, value: cookie.value, path, expiresAt });
      }
    });
    return request;
  }

  async context(uid: string): Promise<{ stage: string; csrfToken: string }> {
    const response = await this.request('get', `/interaction/${encodeURIComponent(uid)}/context`).expect(200);
    if (typeof response.body.csrfToken !== 'string' || typeof response.body.stage !== 'string') throw new Error('The interaction context is incomplete.');
    this.csrf = response.body.csrfToken;
    return response.body;
  }

  async initializeCsrf(): Promise<void> {
    const response = await this.request('get', '/api/v1/security/csrf').expect(200);
    if (typeof response.body.csrfToken !== 'string') throw new Error('The browser fixture did not receive a CSRF token.');
    this.csrf = response.body.csrfToken;
  }
}

type ProtocolClientOptions = Partial<Pick<ClientInput, 'requireMfa' | 'consent' | 'postLogoutRedirectUris' | 'tokenEndpointAuthMethod'>> & {
  offline?: boolean;
  redirectUri?: string;
};

export async function createProtocolClient(fixture: HttpFixture, options: ProtocolClientOptions = {}): Promise<ProtocolClient> {
  const clientId = `protocol-${randomUUID()}`;
  const redirectUri = options.redirectUri ?? 'https://rp.example.test/callback';
  const tokenEndpointAuthMethod = options.tokenEndpointAuthMethod ?? 'client_secret_basic';
  const saved = await fixture.app.get(ClientsService).save({
    clientId, name: 'Synthetic protocol RP', redirectUris: [redirectUri], postLogoutRedirectUris: options.postLogoutRedirectUris ?? [],
    scopes: ['openid', 'profile', 'email', ...(options.offline ? ['offline_access' as const] : [])],
    requireMfa: options.requireMfa ?? false, consent: options.consent ?? 'explicit', tokenEndpointAuthMethod,
  }, 'operator:cli');
  if (!saved.clientSecret) throw new Error('Protocol fixture client secret was not issued.');
  return { clientId, secret: saved.clientSecret, redirectUri, tokenEndpointAuthMethod };
}

export async function createPasswordIdentity(fixture: HttpFixture, roles: Role[] = []): Promise<PasswordIdentity> {
  const password = randomBytes(32).toString('base64url');
  const email = `${randomUUID()}@example.test`;
  const passwords = fixture.app.get(PasswordService);
  passwords.validate(password, email);
  const hash = await passwords.hash(password);
  const user = await fixture.database.transaction(async (session) => {
    const user = await fixture.app.get(UsersService).create({ email, name: 'Protocol test account', roles, actor: 'operator:fixture' }, session);
    await fixture.database.collection('password_credentials').insertOne({ _id: randomUUID(), userId: user._id, hash, changedAt: new Date() }, { session });
    return user;
  });
  return { user, password };
}

export function totpCode(secret: string, timestamp = Date.now()): string {
  return new TOTP({ secret: Secret.fromBase32(secret), algorithm: 'SHA1', digits: 6, period: 30 }).generate({ timestamp });
}

/** Seed an existing factor through its service; leave the current time step unused. */
export async function enrollExistingTotp(fixture: HttpFixture, user: User): Promise<string> {
  const totp = fixture.app.get(TotpService);
  const binding = randomUUID();
  const enrollment = await totp.enroll(user, binding);
  await fixture.database.transaction(async (session) => {
    const confirmed = await totp.confirm(user._id, enrollment.factorId, binding, totpCode(enrollment.secret, Date.now() - 30000), false, session);
    if (!confirmed) throw new Error('Could not enroll the fixture authenticator.');
    return true;
  });
  return enrollment.secret;
}

export function authorization(fixture: HttpFixture, client: ProtocolClient, overrides: Record<string, string> = {}): Authorization {
  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(24).toString('base64url'); const nonce = randomBytes(24).toString('base64url');
  const params = new URLSearchParams({
    client_id: client.clientId, redirect_uri: client.redirectUri, response_type: 'code', scope: 'openid profile email',
    state, nonce, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    ...overrides,
  });
  return { client, issuer: fixture.settings.issuer, state: params.get('state')!, nonce: params.get('nonce')!, verifier, params, get path() { return `/oidc/auth?${params}`; } };
}

export async function requestInteraction(browser: ProtocolBrowser, request: Authorization): Promise<string> {
  const response = await browser.request('get', request.path).expect(303);
  const location = response.headers.location;
  if (typeof location !== 'string') throw new Error('The authorization did not return an interaction location.');
  const url = new URL(location, request.issuer);
  const uid = /^\/interaction\/([A-Za-z0-9_.:-]+)$/.exec(url.pathname)?.[1];
  if (url.origin !== new URL(request.issuer).origin || !uid) throw new Error('The authorization did not enter a local interaction.');
  return uid;
}

export async function beginInteraction(browser: ProtocolBrowser, request: Authorization): Promise<{ uid: string; stage: string }> {
  const uid = await requestInteraction(browser, request);
  const context = await browser.context(uid);
  return { uid, stage: context.stage };
}

export function submitPassword(browser: ProtocolBrowser, uid: string, identity: PasswordIdentity): supertest.Test {
  return browser.request('post', `/interaction/${uid}/password`, { email: identity.user.email, password: identity.password });
}

export async function submitConsent(browser: ProtocolBrowser, uid: string, approve = true): Promise<supertest.Response> {
  const response = await browser.request('post', `/interaction/${uid}/consent`, { approve }).expect(200);
  if (typeof response.body.redirectTo !== 'string') throw new Error('Consent did not return a provider resume URL.');
  return browser.request('get', response.body.redirectTo);
}

/** Inspect the RP callback without contacting that external host. */
export function callbackParameters(response: supertest.Response, authorization: Authorization): URLSearchParams {
  if (response.status !== 303 || typeof response.headers.location !== 'string') throw new Error('Expected an authorization callback redirect.');
  const url = new URL(response.headers.location);
  const registered = new URL(authorization.client.redirectUri);
  if (url.origin !== registered.origin || url.pathname !== registered.pathname) throw new Error('The authorization callback destination does not match the RP.');
  const params = authorization.params.get('response_mode') === 'fragment' ? new URLSearchParams(url.hash.slice(1)) : url.searchParams;
  if (params.getAll('state').length !== 1 || params.get('state') !== authorization.state) throw new Error('The RP state binding failed.');
  if (params.getAll('iss').length !== 1 || params.get('iss') !== authorization.issuer) throw new Error('The authorization response issuer does not match.');
  return params;
}

export function authorizationCode(response: supertest.Response, authorization: Authorization): string {
  const params = callbackParameters(response, authorization);
  const code = params.get('code');
  if (params.has('error') || !code || params.getAll('code').length !== 1) throw new Error('The authorization did not issue one code.');
  return code;
}

export function tokenRequest(fixture: HttpFixture, client: ProtocolClient, body: Record<string, string>, path = '/oidc/token'): supertest.Test {
  const request = fixture.request('post', path).redirects(0).type('form');
  if (client.tokenEndpointAuthMethod === 'client_secret_post') {
    return request.send({ ...body, client_id: client.clientId, client_secret: client.secret });
  }
  const credentials = Buffer.from(`${encodeURIComponent(client.clientId)}:${encodeURIComponent(client.secret)}`).toString('base64');
  return request.set('Authorization', `Basic ${credentials}`).send(body);
}

export function exchangeCode(fixture: HttpFixture, authorization: Authorization, code: string, overrides: Record<string, string> = {}): supertest.Test {
  return tokenRequest(fixture, authorization.client, { grant_type: 'authorization_code', code, redirect_uri: authorization.client.redirectUri, code_verifier: authorization.verifier, ...overrides });
}

export async function verifiedIdentityToken(fixture: HttpFixture, token: string, authorization: Authorization) {
  const response = await fixture.request('get', '/oidc/jwks').expect(200);
  const result = await jwtVerify(token, createLocalJWKSet(response.body), {
    issuer: authorization.issuer, audience: authorization.client.clientId, algorithms: ['RS256'],
    requiredClaims: ['sub', 'iat', 'exp', 'auth_time', 'amr', 'acr'],
  });
  if (result.payload.nonce !== authorization.nonce) throw new Error('The ID Token nonce does not match the RP transaction.');
  return result.payload;
}
