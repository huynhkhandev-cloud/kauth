import { randomUUID } from 'node:crypto';
import { createServer } from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { parse, serialize } from 'cookie';
import * as oidc from 'openid-client';
import { Agent } from 'undici';
import type { HttpFixture } from './http-fixture.js';
import type { loopbackTls } from './loopback-tls.js';
import { createProtocolClient } from './oidc-flow.js';
import { closeServer, listenLoopback } from './browser-site.js';

/** One confidential RP with its own redirect URI, credentials and pending browser logins. */
export async function startBrowserRp(fixture: HttpFixture, tls: ReturnType<typeof loopbackTls>, mode: 'query' | 'form_post') {
  const pending = new Map<string, { state: string; nonce: string; verifier: string }>();
  const sessions = new Map<string, { subject: string; authTime?: number; audience: string | string[] }>();
  const cookie = '__Host-ksso_test_' + randomUUID();
  const sessionCookie = cookie + '_session';
  const logoutCookie = cookie + '_logout';
  const pendingLogouts = new Set<string>();
  const cookieOptions = { path: '/', secure: true, httpOnly: true, sameSite: mode === 'query' ? 'lax' : 'none' } as const;
  const sessionOptions = { ...cookieOptions, sameSite: 'lax' } as const;
  let config: oidc.Configuration;
  let origin: string;
  let redirectUri: string;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (req.headers.host !== new URL(origin).host) { res.writeHead(400).end(); return; }
    const url = new URL(req.url!, origin);
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'GET' && url.pathname === '/login') {
      const binding = randomUUID();
      const state = oidc.randomState();
      const nonce = oidc.randomNonce();
      const verifier = oidc.randomPKCECodeVerifier();
      pending.set(binding, { state, nonce, verifier });
      const target = oidc.buildAuthorizationUrl(config, {
        redirect_uri: redirectUri, scope: 'openid profile email', response_type: 'code', response_mode: mode,
        state, nonce, code_challenge_method: 'S256', code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
        ...(url.searchParams.has('silent') ? { prompt: 'none' } : {}),
      });
      res.setHeader('Set-Cookie', serialize(cookie, binding, cookieOptions));
      res.writeHead(303, { Location: target.href }).end();
      return;
    }
    if (url.pathname === '/callback' && req.method === (mode === 'query' ? 'GET' : 'POST')) {
      const binding = parse(req.headers.cookie ?? '')[cookie];
      const login = binding && pending.get(binding);
      if (!login) { res.writeHead(400).end(); return; }
      pending.delete(binding);
      const clearBinding = serialize(cookie, '', { ...cookieOptions, maxAge: 0 });
      res.setHeader('Set-Cookie', clearBinding);
      let callback: URL | Request = url;
      if (req.method === 'POST') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') { res.writeHead(415).end(); return; }
        let body = '';
        for await (const chunk of req) {
          body += chunk.toString();
          if (body.length > 16_384) { res.writeHead(413).end(); return; }
        }
        callback = new Request(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
      }
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedState: login.state, expectedNonce: login.nonce, pkceCodeVerifier: login.verifier, idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error('Missing RP identity.');
      await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
      const sessionId = randomUUID();
      sessions.set(sessionId, { subject: claims.sub, authTime: claims.auth_time, audience: claims.aud });
      res.setHeader('Set-Cookie', [clearBinding, serialize(sessionCookie, sessionId, sessionOptions)]);
      res.writeHead(303, { Location: '/done' }).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/done') {
      const id = parse(req.headers.cookie ?? '')[sessionCookie];
      const identity = id && sessions.get(id);
      res.writeHead(identity ? 200 : 401, { 'Content-Type': 'text/plain' }).end(JSON.stringify(identity ?? null));
      return;
    }
    if (req.method === 'GET' && url.pathname === '/logout') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<form method="post" action="/logout"><button>Sign out of application</button></form>');
      return;
    }
    if (req.method === 'POST' && url.pathname === '/logout') {
      if (req.headers.origin !== origin) { res.writeHead(403).end(); return; }
      const sessionId = parse(req.headers.cookie ?? '')[sessionCookie];
      if (!sessionId || !sessions.delete(sessionId)) { res.writeHead(401).end(); return; }
      const state = oidc.randomState();
      pendingLogouts.add(state);
      const target = oidc.buildEndSessionUrl(config, { post_logout_redirect_uri: origin + '/signed-out', state });
      res.setHeader('Set-Cookie', [
        serialize(sessionCookie, '', { ...sessionOptions, maxAge: 0 }),
        serialize(logoutCookie, state, sessionOptions),
      ]);
      res.writeHead(303, { Location: target.href }).end();
      return;
    }
    if (req.method === 'GET' && url.pathname === '/signed-out') {
      const states = url.searchParams.getAll('state');
      const bound = parse(req.headers.cookie ?? '')[logoutCookie];
      if (!bound || states.length !== 1 || states[0] !== bound || !pendingLogouts.delete(bound)) {
        res.writeHead(400).end(); return;
      }
      res.setHeader('Set-Cookie', serialize(logoutCookie, '', { ...sessionOptions, maxAge: 0 }));
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Signed out');
      return;
    }
    res.writeHead(404).end();
  }

  const server = createServer(tls, (req, res) => {
    void handle(req, res).catch((error: unknown) => {
      if (error instanceof oidc.AuthorizationResponseError && error.error === 'login_required') {
        res.writeHead(401, { 'Content-Type': 'text/plain' }).end('Login required');
        return;
      }
      if (!res.headersSent) res.writeHead(400);
      res.end('RP callback failed');
    });
  });
  const dispatcher = new Agent({ connect: { ca: tls.cert, rejectUnauthorized: true } });
  async function close() {
    try { await closeServer(server); } finally { await dispatcher.close(); }
  }
  try {
    // Cookies are host-scoped across ports. Give each RP a different host from its peer and the issuer.
    origin = mode === 'form_post' ? 'https://localhost:' + await listenLoopback(server)
      : 'https://[::1]:' + await listenLoopback(server, '::1');
    redirectUri = origin + '/callback';
    const client = await createProtocolClient(fixture, { redirectUri, postLogoutRedirectUris: [origin + '/signed-out'] });
    const issuer = fixture.settings.issuer;
    const discoveryUrl = mode === 'query' ? issuer + '/.well-known/openid-configuration'
      : fixture.settings.origin + '/.well-known/oauth-authorization-server/oidc';
    const allowed = new Set(['GET ' + discoveryUrl, 'POST ' + issuer + '/token', 'GET ' + issuer + '/jwks', 'GET ' + issuer + '/me']);
    config = await oidc.discovery(new URL(issuer), client.clientId, client.secret, oidc.ClientSecretBasic(client.secret), {
      algorithm: mode === 'query' ? 'oidc' : 'oauth2',
      execute: [oidc.enableNonRepudiationChecks],
      [oidc.customFetch]: (url, options) => {
        if (!allowed.has(options.method + ' ' + url)) throw new Error('Unexpected URL or method for an RP request.');
        const init = { ...options, body: options.body instanceof Uint8Array ? Uint8Array.from(options.body) : options.body, dispatcher };
        return fetch(url, init);
      },
    });
    return {
      origin, clientId: client.clientId, metadata: config.serverMetadata(),
      signingKeys: () => oidc.getJwksCache(config)?.jwks.keys, close,
    };
  } catch (error) { await close(); throw error; }
}
