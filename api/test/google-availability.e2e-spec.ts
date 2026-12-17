import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { RateLimitService } from '../src/security/rate-limit.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { createGoogleSigningMaterial, routeGoogleFetch, type GoogleTransport } from './support/google-flow.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  exchangeCode, ProtocolBrowser, submitConsent, submitPassword, verifiedIdentityToken, type ProtocolClient,
} from './support/oidc-flow.js';

describe('Google availability and independent local password sign-in', () => {
  let signing: ReturnType<typeof createGoogleSigningMaterial>;
  let fixture: HttpFixture;
  let google: GoogleTransport;
  let client: ProtocolClient;
  let browser: ProtocolBrowser;
  beforeAll(() => { signing = createGoogleSigningMaterial(); });
  beforeEach(async () => {
    // Each API starts with a cold discovery and JWKS cache.
    fixture = await createHttpFixture({ google: true, googleSignup: true });
    google = routeGoogleFetch(fixture, signing);
    client = await createProtocolClient(fixture);
    browser = new ProtocolBrowser(fixture);
  });
  afterEach(async () => {
    try { google?.restore(); } finally { await fixture?.close(); }
  });

  function start(uid: string) { return browser.request('post', `/interaction/${uid}/google/start`, {}); }
  function transaction(state: string) {
    const digest = fixture.app.get(KeyringService).digest('google-state', state);
    return fixture.database.collection('google_login_transactions').findOne({ digest });
  }

  it('rediscovers after an outage or incomplete metadata and accepts a local password during the outage', async () => {
    const local = await createPasswordIdentity(fixture);
    const request = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, request);
    google.override('discovery', () => new Response('synthetic private upstream detail', { status: 503 }));
    const failed = await start(uid).expect(503);
    expect(failed.body.error.code).toBe('google_unavailable');
    expect(failed.text).not.toContain('private upstream detail');
    expect(await fixture.database.collection('google_login_transactions').countDocuments({})).toBe(0);
    const callsBeforePassword = google.calls.length;
    const password = await submitPassword(browser, uid, local).expect(200);
    expect(password.body.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, tokens.body.id_token, request)).sub).toBe(local.user.subject);
    expect(google.calls).toHaveLength(callsBeforePassword);

    browser = new ProtocolBrowser(fixture);
    const fresh = await beginInteraction(browser, authorization(fixture, client));
    const restore = google.override('discovery', () => Response.json({ issuer: GOOGLE_ISSUER }));
    expect((await start(fresh.uid).expect(503)).body.error.code).toBe('google_unavailable');
    expect(await fixture.database.collection('google_login_transactions').countDocuments({})).toBe(0);
    restore();
    const remote = google.authorize((await start(fresh.uid).expect(200)).body.redirectTo);
    const callback = await browser.request('get', remote.callback).expect(303);
    await browser.request('get', callback.headers.location).expect(303);
    expect((await browser.context(fresh.uid)).stage).toBe('consent');
    expect(google.calls.filter(({ path }) => path === '/.well-known/openid-configuration')).toHaveLength(3);
  });

  it.each(['https://login.example.test', 'https://accounts.google.com:8443'])('requires the Google browser origin when discovery returns %s', async (origin) => {
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const metadata = await (await google.respond(GOOGLE_ISSUER + '/.well-known/openid-configuration')).json();
    const restore = google.override('discovery', () => Response.json({ ...metadata, authorization_endpoint: origin + '/authorize' }));
    try {
      const rejected = await start(uid).expect(503);
      expect(rejected.body.error.code).toBe('google_unavailable');
      expect(rejected.body.redirectTo).toBeUndefined();
      expect(await fixture.database.collection('google_login_transactions').countDocuments({})).toBe(0);
    } finally { restore(); }
    const retry = await start(uid).expect(200);
    expect(new URL(retry.body.redirectTo).origin).toBe(GOOGLE_ISSUER);
  });

  const basicChallenge = () => new Response(null, { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="fixture"' } });
  it.each([
    { name: 'token error body', endpoint: 'token', reply: () => Response.json({ error: 'invalid_client' }, { status: 400 }), status: 503, reason: 'google_client_authentication' },
    { name: 'token HTTP challenge', endpoint: 'token', reply: basicChallenge, status: 503, reason: 'google_client_authentication' },
    { name: 'UserInfo HTTP challenge', endpoint: 'userinfo', reply: basicChallenge, status: 401, reason: 'verification_failed' },
  ] as const)('classifies a $name at the endpoint that authenticated the request', async ({ endpoint, reply, status, reason }) => {
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const remote = google.authorize((await start(uid).expect(200)).body.redirectTo);
    google.override(endpoint, reply);
    const failed = await browser.request('get', remote.callback).expect(status);
    expect(failed.body.error.code).toBe(status === 503 ? 'google_unavailable' : 'google_login_failed');
    expect(failed.text).not.toContain(reason);
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'authentication.google_failed', outcome: 'failure', 'metadata.method': 'login', 'metadata.reason': reason,
    })).toBe(1);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
    await browser.request('get', remote.callback).expect(410);
  });

  const outages = [
    { name: 'token endpoint overload', endpoint: 'token', reply: () => new Response(null, { status: 429 }) },
    { name: 'signing key connection loss', endpoint: 'jwks', reply: () => { throw new TypeError('synthetic private upstream detail'); } },
    { name: 'UserInfo service outage', endpoint: 'userinfo', reply: () => new Response('synthetic private upstream detail', { status: 502 }) },
    { name: 'UserInfo body timeout', endpoint: 'userinfo', reply: () => new Response(new ReadableStream({
      start(stream) { stream.error(new DOMException('synthetic private upstream detail', 'TimeoutError')); },
    }), { headers: { 'Content-Type': 'application/json' } }) },
    { name: 'temporary OAuth error', endpoint: 'token', reply: () => Response.json({ error: 'temporarily_unavailable', error_description: 'synthetic private upstream detail' }, { status: 400 }) },
  ] as const;
  it.each(outages)('requires a fresh Google callback after $name', async ({ endpoint, reply }) => {
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const remote = google.authorize((await start(uid).expect(200)).body.redirectTo);
    const restore = google.override(endpoint, reply);
    const failed = await browser.request('get', remote.callback).expect(503);
    expect(failed.body.error.code).toBe('google_unavailable');
    expect(failed.headers['retry-after']).toBe('5');
    expect(failed.headers.location).toBeUndefined();
    expect((await transaction(remote.state))?.status).toBe('exchanging');
    expect((await browser.context(uid)).stage).toBe('password');
    for (const collection of ['users', 'external_identities', 'mail_outbox'] as const) {
      expect(await fixture.database.collection(collection).countDocuments({})).toBe(0);
    }
    const audit = await fixture.database.collection('audit_events').find({ action: 'authentication.google_failed' }).toArray();
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ outcome: 'failure', metadata: { reason: 'upstream_unavailable' } });
    for (const value of ['private upstream detail', remote.state, ...google.issuedTokens]) {
      expect(failed.text).not.toContain(value);
      expect(JSON.stringify(audit)).not.toContain(value);
    }
    restore();
    const calls = google.calls.length;
    await browser.request('get', remote.callback).expect(410);
    expect(google.calls).toHaveLength(calls);
    const retry = google.authorize((await start(uid).expect(200)).body.redirectTo, { identity: remote.identity });
    const callback = await browser.request('get', retry.callback).expect(303);
    await browser.request('get', callback.headers.location).expect(303);
    expect((await browser.context(uid)).stage).toBe('consent');
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
  });

  it.each([
    { scope: 'google-start-ip', limit: 30, seconds: 600 },
    { scope: 'google-callback-ip', limit: 60, seconds: 600 },
    { scope: 'google-signup-ip', limit: 10, seconds: 3600 },
  ])('enforces the exhausted $scope budget at its corresponding step', async ({ scope, limit, seconds }) => {
    const ip = '192.0.2.21';
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    // Keep the seeded counter and the HTTP request in the same fixed window.
    const now = (await fixture.database.primaryTime()).getTime();
    const duration = seconds * 1000;
    const end = (Math.floor(now / duration) + 1) * duration;
    vi.spyOn(fixture.database, 'primaryTime').mockResolvedValue(new Date(now));
    const retry = String(Math.ceil((end - now) / 1000));
    await fixture.app.get(RateLimitService).take(scope, ip, limit, seconds);
    const trackers = fixture.app.get(KeyringService).digests(`rate:${scope}`, ip);
    const charged = await fixture.database.collection('rate_limit_buckets').updateMany({ tracker: { $in: trackers } }, { $set: { count: limit } });
    expect(charged.matchedCount).toBe(trackers.length);

    if (scope === 'google-start-ip') {
      const denied = await start(uid).set('X-Forwarded-For', ip).expect(429).expect('Retry-After', retry);
      expect(denied.body.error.code).toBe('rate_limited');
      expect(google.calls).toHaveLength(0);
      expect(await fixture.database.collection('google_login_transactions').countDocuments({})).toBe(0);
    } else {
      const remote = google.authorize((await start(uid).set('X-Forwarded-For', ip).expect(200)).body.redirectTo);
      const calls = google.calls.length;
      const denied = await browser.request('get', remote.callback).set('X-Forwarded-For', ip).expect(429).expect('Retry-After', retry);
      expect(denied.body.error.code).toBe('rate_limited');
      if (scope === 'google-callback-ip') {
        expect((await transaction(remote.state))?.status).toBe('pending');
        expect(google.calls).toHaveLength(calls);
      } else {
        expect((await transaction(remote.state))?.status).toBe('exchanging');
        expect(google.calls.filter(({ path }) => path === '/fixture/userinfo')).toHaveLength(1);
      }
    }
    expect((await browser.context(uid)).stage).toBe('password');
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });
});
