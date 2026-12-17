import type { Server } from 'node:http';
import { vi } from 'vitest';
import type { HttpFixture } from './http-fixture.js';
import { ProtocolBrowser, submitPassword, totpCode, type PasswordIdentity } from './oidc-flow.js';
import { loopbackPortalFetch } from './portal-loopback.js';

type ResponseHook = (path: string, response: Response) => Promise<Response>;

/** Route the real OIDC client's fetch calls only to this owned HTTP fixture. */
export function routePortalFetch(fixture: HttpFixture) {
  const server = fixture.app.getHttpServer() as Server;
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Portal transport requires the active loopback fixture.');
  const forward = loopbackPortalFetch(fixture.settings.origin, address.port);
  const calls: Array<{ path: string; method: string }> = [];
  let hook: ResponseHook | undefined;
  const replacement = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    const response = await forward(request);
    const path = new URL(request.url).pathname;
    calls.push({ path, method: request.method });
    return hook ? hook(path, response) : response;
  });
  return {
    calls,
    setResponseHook(next?: ResponseHook) { hook = next; },
    restore() { replacement.mockRestore(); },
  };
}
export type PortalTransport = ReturnType<typeof routePortalFetch>;

/** Fault injection changes one actual local-provider response, never a service. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
}

export async function beginPortalLogin(
  fixture: HttpFixture,
  browser: ProtocolBrowser,
  options: { destination?: 'account' | 'security' | 'internal'; stepUp?: boolean } = {},
) {
  const query = new URLSearchParams({ destination: options.destination ?? 'account', stepUp: String(options.stepUp ?? false) });
  const start = await browser.request('get', `/api/v1/portal/auth/start?${query}`).expect(303);
  if (typeof start.headers.location !== 'string') throw new Error('Portal start did not return an authorization location.');
  const authorization = new URL(start.headers.location);
  const state = authorization.searchParams.get('state');
  if (authorization.origin !== fixture.settings.origin || authorization.pathname !== '/oidc/auth' || !state) throw new Error('Portal authorization location is invalid.');
  const response = await browser.request('get', authorization.href).expect(303);
  if (typeof response.headers.location !== 'string') throw new Error('Portal authorization did not return an interaction.');
  const location = new URL(response.headers.location);
  const uid = /^\/interaction\/([A-Za-z0-9_.:-]+)$/.exec(location.pathname)?.[1];
  if (location.origin !== fixture.settings.origin || !uid) throw new Error('Portal interaction location is invalid.');
  if ((await browser.context(uid)).stage !== 'password') throw new Error('The portal fixture expected a new password interaction.');
  return { uid, state };
}

export async function preparePortalCallback(
  fixture: HttpFixture,
  browser: ProtocolBrowser,
  identity: PasswordIdentity,
  secret: string,
  options: { destination?: 'account' | 'security' | 'internal'; stepUp?: boolean; otpOffsetMs?: number } = {},
): Promise<{ callback: string; state: string; uid: string }> {
  const { uid, state } = await beginPortalLogin(fixture, browser, options);
  const password = await submitPassword(browser, uid, identity).expect(200);
  if (password.body.stage !== 'mfa') throw new Error('The portal did not require its enrolled second factor.');
  const verified = await browser.request('post', `/interaction/${uid}/totp/verify`, { code: totpCode(secret, Date.now() + (options.otpOffsetMs ?? 0)) }).expect(200);
  if (typeof verified.body.redirectTo !== 'string') throw new Error('Trusted portal consent did not return a resume URL.');
  const resumed = await browser.request('get', verified.body.redirectTo).expect(303);
  if (typeof resumed.headers.location !== 'string') throw new Error('Portal resume did not return a callback.');
  const callback = new URL(resumed.headers.location);
  if (callback.origin !== fixture.settings.origin || callback.pathname !== '/api/v1/portal/auth/callback'
    || callback.searchParams.get('state') !== state || callback.searchParams.get('iss') !== fixture.settings.issuer
    || !callback.searchParams.get('code')) throw new Error('The portal callback parameters are invalid.');
  return { callback: callback.href, state, uid };
}
