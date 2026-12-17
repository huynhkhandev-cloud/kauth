import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { parse, parseSetCookie, serialize } from 'cookie';
import { decodeJwt, SignJWT } from 'jose';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { MFA_ACR, PASSWORD_ACR, ProviderService } from '../src/oidc/provider.service.js';
import { PortalService } from '../src/portal/portal.service.js';
import { BrowserService } from '../src/security/browser.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, tokenRequest, verifiedIdentityToken, type PasswordIdentity,
} from './support/oidc-flow.js';
import { beginPortalLogin, jsonResponse, preparePortalCallback, routePortalFetch, type PortalTransport } from './support/portal-flow.js';

const invalidTokens = [
  { kind: 'signature', status: 401, code: 'login_failed' },
  { kind: 'algorithm', status: 401, code: 'login_failed' },
  { kind: 'issuer', status: 401, code: 'login_failed' },
  { kind: 'audience', status: 401, code: 'login_failed' },
  { kind: 'authorized_party', status: 401, code: 'login_failed' },
  { kind: 'nonce', status: 401, code: 'login_failed' },
  { kind: 'expired', status: 401, code: 'login_failed' },
  { kind: 'future_iat', status: 410, code: 'invalid_action' },
  { kind: 'zero_iat', status: 410, code: 'invalid_action' },
  { kind: 'fractional_auth_time', status: 410, code: 'invalid_action' },
  { kind: 'zero_auth_time', status: 410, code: 'invalid_action' },
  { kind: 'future_auth_time', status: 410, code: 'invalid_action' },
  { kind: 'non_ascii_subject', status: 410, code: 'invalid_action' },
  { kind: 'restricted_recovery', status: 410, code: 'invalid_action' },
] as const;
type InvalidToken = typeof invalidTokens[number]['kind'];

describe('portal BFF callback and step-up through real local OIDC HTTP endpoints', () => {
  let fixture: HttpFixture;
  let transport: PortalTransport;
  let identity: PasswordIdentity;
  let browser: ProtocolBrowser;
  let secret: string;

  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    transport = routePortalFetch(fixture);
    identity = await createPasswordIdentity(fixture);
    secret = await enrollExistingTotp(fixture, identity.user);
    browser = new ProtocolBrowser(fixture);
  });
  afterEach(() => { transport?.restore(); });
  afterAll(async () => { await fixture?.close(); });

  async function loginRecord(state: string) {
    const digest = fixture.app.get(KeyringService).digest('portal-state', state);
    const login = await fixture.database.collection('portal_login_transactions').findOne({ digest });
    if (!login) throw new Error('The fixture portal login record is missing.');
    return login;
  }

  function portalCookies(response: supertest.Response) {
    const headers: unknown = response.headers['set-cookie'];
    return (Array.isArray(headers) ? headers : [])
      .filter((header): header is string => typeof header === 'string')
      .map((header) => parseSetCookie(header)).filter((cookie) => cookie.name === fixture.settings.cookie('portal'));
  }

  async function expectNoNewSession(response: supertest.Response, existing = 0) {
    expect(portalCookies(response)).toEqual([]);
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(existing);
    expect(response.headers.location).toBeUndefined();
    expect(response.text).not.toContain('Synthetic audit write failure');
  }

  async function expectClaimRetained(state: string) {
    const record = await loginRecord(state);
    expect(record.consumedAt).toBeInstanceOf(Date);
    expect(record.completedAt).toBeUndefined();
  }

  async function expectReplayDenied(callback: string) {
    const exchanges = transport.calls.filter((call) => call.path === '/oidc/token').length;
    const response = await browser.request('get', callback).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expect(portalCookies(response)).toEqual([]);
    expect(transport.calls.filter((call) => call.path === '/oidc/token')).toHaveLength(exchanges);
  }

  function failAudit(action: string) {
    const audit = fixture.app.get(AuditService);
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic audit write failure');
      return original(input, session);
    });
  }

  async function signedIn() {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const response = await browser.request('get', flow.callback).expect(303);
    expect(response.headers.location).toBe('/account');
    const session = await fixture.database.collection('portal_sessions').findOne({ userId: identity.user._id });
    if (!session) throw new Error('Portal sign-in did not create its session.');
    return { ...flow, session };
  }

  it('preserves portal state for the registered callback after a path case mismatch', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const variant = new URL(flow.callback);
    variant.pathname = '/api/v1/portal/auth/Callback';
    const callsBefore = transport.calls.length;
    const denied = await browser.request('get', variant.href).expect(410);
    await expectNoNewSession(denied);
    expect(transport.calls).toHaveLength(callsBefore);
    expect((await loginRecord(flow.state)).consumedAt).toBeUndefined();
    await browser.request('get', flow.callback).expect(303).expect('Location', '/account');
    expect((await loginRecord(flow.state)).completedAt).toBeInstanceOf(Date);
  });

  async function alterIdToken(token: string, kind: InvalidToken): Promise<string> {
    if (kind === 'signature') {
      const [header, payload, signature] = token.split('.');
      if (!header || !payload || !signature) throw new Error('The fixture ID Token is malformed.');
      return `${header}.${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`;
    }
    const claims = decodeJwt(token);
    switch (kind) {
      case 'issuer': claims.iss = 'https://other-issuer.example.test/oidc'; break;
      case 'audience': claims.aud = 'a-different-client'; break;
      case 'authorized_party': claims.azp = 'a-different-client'; break;
      case 'nonce': claims.nonce = randomBytes(24).toString('base64url'); break;
      case 'expired': claims.exp = Math.floor(Date.now() / 1000) - 120; break;
      case 'future_iat': claims.iat = Math.floor(Date.now() / 1000) + 600; break;
      case 'zero_iat': claims.iat = 0; break;
      case 'fractional_auth_time': claims.auth_time = Math.floor(Date.now() / 1000) - 0.5; break;
      case 'zero_auth_time': claims.auth_time = 0; break;
      case 'restricted_recovery':
        claims.amr = ['pwd', 'urn:k-sso:amr:recovery'];
        claims.acr = PASSWORD_ACR;
        break;
      case 'future_auth_time': claims.auth_time = Math.floor(Date.now() / 1000) + 600; break;
      case 'non_ascii_subject': claims.sub = 'account-ñ'; break;
      case 'algorithm': return new SignJWT(claims).setProtectedHeader({ alg: 'HS256' }).sign(randomBytes(32));
    }
    const keys = fixture.app.get(KeyringService);
    const signingKey = keys.signingKeys.find((key) => key.kid === keys.activeSigningKid)?.privateKey;
    if (!signingKey) throw new Error('The generated fixture signing key is missing.');
    // A valid fixture signature isolates claim validation from signature rejection.
    return new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: keys.activeSigningKid }).sign(signingKey);
  }

  it('creates one encrypted MFA session, exposes no browser tokens, and honors the internal destination', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { destination: 'internal' });
    const response = await browser.request('get', flow.callback).expect(303);
    expect(response.headers.location).toBe('/internal');
    const cookies = portalCookies(response);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatchObject({ name: '__Host-k_sso_portal', httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(cookies[0]?.domain).toBeUndefined();
    expect(cookies[0]?.maxAge).toBeGreaterThan(0);
    expect(cookies[0]?.maxAge).toBeLessThanOrEqual(fixture.settings.get('KSSO_SESSION_ABSOLUTE_SECONDS'));
    const sessions = await fixture.database.collection('portal_sessions').find({}).toArray();
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session).toMatchObject({ userId: identity.user._id, amr: ['pwd', 'otp', 'mfa'], acr: MFA_ACR, kind: 'full' });
    expect(session.tokens).toMatchObject({ v: 1, ciphertext: expect.any(String), tag: expect.any(String) });
    expect(session.tokens).not.toHaveProperty('access_token');
    expect(session.grantIds).toHaveLength(1);
    expect((await loginRecord(flow.state)).completedAt).toBeInstanceOf(Date);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_in', actor: identity.user._id })).toBe(1);
    const profile = await browser.request('get', '/api/v1/portal/session').expect(200);
    expect(profile.body).toMatchObject({ user: { id: identity.user._id, subject: identity.user.subject }, kind: 'full', assurance: { amr: ['pwd', 'otp', 'mfa'], acr: MFA_ACR } });
    expect(Object.keys(profile.body).sort()).toEqual(['assurance', 'csrfToken', 'expiresAt', 'kind', 'permissions', 'roles', 'user']);
    expect(profile.body.roles).toEqual(['user']);
    // The destination does not grant administrative authority to an ordinary user.
    await browser.request('get', '/api/v1/internal/users').expect(403);
    await expectReplayDenied(flow.callback);
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(1);
  });

  it('rotates an offline token after MFA goes stale and still requires step-up to replace recovery codes', async () => {
    const { session } = await signedIn();
    await browser.request('post', '/api/v1/me/recovery-codes', {}).expect(200);
    const db = fixture.database;
    const savedCodes = () => db.collection('recovery_codes').find(
      { userId: identity.user._id }, { projection: { _id: 1, setId: 1 } },
    ).sort({ _id: 1 }).toArray();
    const originalCodes = await savedCodes();
    expect(originalCodes).toHaveLength(10);
    const rp = await createProtocolClient(fixture, { offline: true, requireMfa: true });
    const request = authorization(fixture, rp, { scope: 'openid offline_access', prompt: 'consent' });
    const consent = await beginInteraction(browser, request);
    expect(consent.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, consent.uid), request);
    const first = await exchangeCode(fixture, request, code).expect(200);
    const proof = { sub: identity.user.subject, amr: ['pwd', 'otp', 'mfa'], acr: MFA_ACR, auth_time: session.authTime };
    expect(await verifiedIdentityToken(fixture, first.body.id_token, request)).toMatchObject(proof);
    expect(first.body.refresh_token).toBeTypeOf('string');

    // Advance the issuer clock and the API's primary-time sample together.
    // The portal session and refresh family outlive the step-up window.
    const maxAge = fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS');
    const later = new Date((session.authTime + maxAge + 1) * 1000);
    const clock = vi.spyOn(db, 'primaryTime').mockResolvedValue(later);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(later);
      const refresh = await tokenRequest(fixture, rp, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token }).expect(200);
      expect(refresh.body.refresh_token).toBeTypeOf('string');
      expect(refresh.body.refresh_token).not.toBe(first.body.refresh_token);
      const claims = await verifiedIdentityToken(fixture, refresh.body.id_token, request);
      expect(claims).toMatchObject(proof);
      expect(claims.iat).toBeGreaterThan(session.authTime + maxAge);
      const current = await browser.request('get', '/api/v1/portal/session').expect(200);
      expect(current.body.assurance).toEqual({ authTime: session.authTime, amr: proof.amr, acr: proof.acr });

      const denied = await browser.request('post', '/api/v1/me/recovery-codes', {}).expect(403);
      expect(denied.body.error.code).toBe('step_up_required');
      expect(await savedCodes()).toEqual(originalCodes);
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
    }
  });

  it.each([false, true])('bounds the portal session by its grant (expired at commit=%s)', async (expiredAtCommit) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const db = fixture.database;
    const deadline = new Date((await db.primaryTime()).getTime() + 90_000);
    const grant = await db.collection('oidc_objects').updateOne({
      kind: 'Grant', accountId: identity.user._id, clientId: fixture.settings.get('KSSO_PORTAL_CLIENT_ID'),
    }, { $set: { expiresAt: deadline } });
    expect(grant.modifiedCount).toBe(1);

    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const primaryTime = db.primaryTime.bind(db);
    let recorded = false;
    vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const eventId = await record(event, session);
      if (event.action === 'portal.signed_in') recorded = true;
      return eventId;
    });
    vi.spyOn(db, 'primaryTime').mockImplementation((session) =>
      expiredAtCommit && recorded && session ? Promise.resolve(deadline) : primaryTime(session));

    const response = await browser.request('get', flow.callback).expect(expiredAtCommit ? 401 : 303);
    expect(recorded).toBe(true);
    if (expiredAtCommit) {
      expect(response.body.error.code).toBe('unauthenticated');
      await expectNoNewSession(response);
      await expectClaimRetained(flow.state);
      expect(await db.collection('audit_events').countDocuments({ action: 'portal.signed_in' })).toBe(0);
    } else {
      const session = await db.collection('portal_sessions').findOne({ userId: identity.user._id });
      expect(session).toMatchObject({ expiresAt: deadline, purgeAt: deadline });
      const age = portalCookies(response)[0]?.maxAge;
      expect(age).toBeGreaterThan(0);
      expect(age).toBeLessThanOrEqual(90);
      const profile = await browser.request('get', '/api/v1/portal/session').expect(200);
      expect(profile.body.expiresAt).toBe(deadline.toISOString());
    }
  });

  it.each([false, true])('returns to a local page after a cancelled interaction (step-up %s)', async (stepUp) => {
    if (stepUp) await signedIn();
    const flow = await beginPortalLogin(fixture, browser, { destination: 'security', stepUp });
    const callsBefore = transport.calls.length;
    const abort = await browser.request('post', `/interaction/${flow.uid}/abort`, {}).expect(200);
    const resume = await browser.request('get', abort.body.redirectTo).expect(303);
    const callback = new URL(resume.headers.location);
    expect(callback.searchParams.get('error')).toBe('access_denied');
    const response = await browser.request('get', callback.href).expect(303)
      .expect('Location', stepUp ? '/account/security' : '/login');
    expect(portalCookies(response)).toEqual([]);
    expect(transport.calls).toHaveLength(callsBefore);
    await expectClaimRetained(flow.state);
    await expectReplayDenied(callback.href);
    await browser.request('get', '/api/v1/portal/session').expect(stepUp ? 200 : 401);
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(stepUp ? 1 : 0);
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'portal.callback_failed', outcome: 'failure', 'metadata.reason': 'access_denied',
    })).toBe(1);
  });

  it.each(['missing', 'wrong', 'duplicate'] as const)('rejects a %s response issuer before exchanging the code', async (kind) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const callback = new URL(flow.callback);
    if (kind === 'missing') callback.searchParams.delete('iss');
    else if (kind === 'wrong') callback.searchParams.set('iss', 'https://other-issuer.example.test/oidc');
    else callback.searchParams.append('iss', fixture.settings.issuer);
    const response = await browser.request('get', callback.href).expect(401);
    expect(response.body.error.code).toBe('login_failed');
    expect(transport.calls).toEqual([]);
    await expectNoNewSession(response);
    await expectClaimRetained(flow.state);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.callback_failed', outcome: 'failure' })).toBe(1);
    await expectReplayDenied(flow.callback);
  });

  it('finishes an in-flight login from before the management route rename at /internal', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const login = await loginRecord(flow.state);
    await fixture.database.collection('portal_login_transactions').updateOne({ _id: login._id }, { $set: { returnPath: '/admin' } });
    const response = await browser.request('get', flow.callback).expect(303);
    expect(response.headers.location).toBe('/internal');
    await browser.request('get', '/api/v1/portal/session').expect(200);
    await browser.request('get', '/api/v1/internal/users').expect(403);
  });

  it('rejects an unknown stored portal destination before exchanging the code', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const login = await loginRecord(flow.state);
    await fixture.database.collection('portal_login_transactions').updateOne({ _id: login._id }, { $set: { returnPath: '/unregistered' } });
    const response = await browser.request('get', flow.callback).expect(410);
    await expectNoNewSession(response);
    expect(transport.calls).toEqual([]);
    await expectClaimRetained(flow.state);
  });

  async function signInOnTwoDevices() {
    const first = await signedIn();
    const otherBrowser = new ProtocolBrowser(fixture);
    const second = await preparePortalCallback(fixture, otherBrowser, identity, secret, { otpOffsetMs: 30000 });
    await otherBrowser.request('get', second.callback).expect(303);
    const otherSession = await fixture.database.collection('portal_sessions').findOne({ userId: identity.user._id, _id: { $ne: first.session._id } });
    if (!otherSession || !first.session.grantIds[0] || !otherSession.grantIds[0]) throw new Error('Expected two portal grants.');
    expect(otherSession.grantIds[0]).not.toBe(first.session.grantIds[0]);
    return { first, otherSession, otherBrowser };
  }

  it('revokes one owned device and preserves its revocation time when the owner later revokes all devices', async () => {
    const { first, otherSession, otherBrowser } = await signInOnTwoDevices();
    const unrelated = await fixture.createActor();
    const devices = '/api/v1/me/sessions';
    await browser.request('delete', `${devices}/${unrelated.session._id}`).expect(404);
    const revoked = await browser.request('delete', `${devices}/${otherSession._id}`).expect(204);
    const audit = fixture.database.collection('audit_events');
    expect(await audit.findOne({ action: 'account.session_revoked', requestId: revoked.headers['x-request-id'] }))
      .toMatchObject({ actor: identity.user._id, target: otherSession._id });
    await otherBrowser.request('get', '/api/v1/portal/session').expect(401);
    const page = await browser.request('get', devices).expect(200);
    expect(page.body.items).toMatchObject([{ id: first.session._id, current: true }]);

    const grants = fixture.database.collection('oidc_objects');
    const retiredGrant = { kind: 'Grant', idDigest: fixture.app.get(KeyringService).digest('oidc:Grant', otherSession.grantIds[0]) };
    const retiredAt = (await grants.findOne(retiredGrant))?.destroyedAt;
    expect(retiredAt).toBeInstanceOf(Date);
    const all = await browser.request('delete', devices).expect(204);
    expect(await audit.findOne({ action: 'account.sessions_revoked', requestId: all.headers['x-request-id'] }))
      .toMatchObject({ actor: identity.user._id, target: identity.user._id, metadata: { reason: 'user_session_revocation' } });
    expect((await grants.findOne(retiredGrant))?.destroyedAt).toEqual(retiredAt);
    await browser.request('get', '/api/v1/portal/session').expect(401);
    await fixture.request('get', '/api/v1/portal/session', unrelated).expect(200);
  });

  async function approveOfflineAccess(onDevice: ProtocolBrowser) {
    const rp = await createProtocolClient(fixture, { offline: true });
    const offline = authorization(fixture, rp, { scope: 'openid offline_access', prompt: 'consent' });
    const consent = await beginInteraction(onDevice, offline);
    expect(consent.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(onDevice, consent.uid), offline);
    const tokens = await exchangeCode(fixture, offline, code).expect(200);
    expect(tokens.body.refresh_token).toBeTypeOf('string');
    return { rp, tokens };
  }

  it('revokes offline access from the device page after the approving browser expires', async () => {
    const { first, otherSession, otherBrowser } = await signInOnTwoDevices();
    const { rp, tokens } = await approveOfflineAccess(otherBrowser);
    await fixture.database.collection('browser_bindings').updateOne({ digest: otherSession.browserDigest }, { $currentDate: { expiresAt: true } });
    const devices = '/api/v1/me/sessions';
    const page = await browser.request('get', devices).expect(200);
    expect(page.body.items).toMatchObject([{ id: first.session._id, current: true }]);
    const refreshed = await tokenRequest(fixture, rp, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token }).expect(200);
    expect(refreshed.body.refresh_token).toBeTypeOf('string');
    await browser.request('delete', devices).expect(204);
    const denied = await tokenRequest(fixture, rp, { grant_type: 'refresh_token', refresh_token: refreshed.body.refresh_token }).expect(400);
    expect(denied.body.error).toBe('invalid_grant');
  });

  it.each(['portal', 'all'] as const)('applies %s logout to the requested sessions and grants', async (scope) => {
    const { first, otherSession, otherBrowser } = await signInOnTwoDevices();
    const unrelated = await fixture.createActor();
    const { rp, tokens } = await approveOfflineAccess(otherBrowser);
    const linked = await browser.request('get', '/api/v1/me/applications').expect(200);
    expect(linked.body).toEqual({ items: [{ clientId: rp.clientId, name: 'Synthetic protocol RP' }], nextCursor: null });

    const response = await browser.request('post', '/api/v1/portal/logout', scope === 'portal' ? {} : { scope }).expect(204);
    expect(response.headers.location).toBeUndefined();
    expect(portalCookies(response)).toMatchObject([{ maxAge: 0 }]);
    await browser.request('get', '/api/v1/portal/session').expect(401);
    await otherBrowser.request('get', '/api/v1/portal/session').expect(scope === 'all' ? 401 : 200);
    await fixture.request('get', '/api/v1/portal/session', unrelated).expect(200);

    const provider = fixture.app.get(ProviderService).provider;
    expect(await provider.Grant.find(first.session.grantIds[0])).toBeUndefined();
    expect(Boolean(await provider.Grant.find(otherSession.grantIds[0]))).toBe(scope === 'portal');
    const account = await fixture.database.collection('users').findOne({ _id: identity.user._id });
    expect(account?.sessionVersion).toBe(identity.user.sessionVersion + (scope === 'all' ? 1 : 0));
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Session', accountId: identity.user._id, destroyedAt: { $exists: false } })).toBe(scope === 'all' ? 0 : 2);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_out', actor: identity.user._id, 'metadata.reason': scope })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'account.sessions_revoked', actor: identity.user._id, target: identity.user._id,
      requestId: response.headers['x-request-id'], 'metadata.reason': 'user_logout_all',
    })).toBe(scope === 'all' ? 1 : 0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'oidc.grant_revoked', actor: identity.user._id, requestId: response.headers['x-request-id'] })).toBe(scope === 'portal' ? 1 : 0);
    const refresh = await tokenRequest(fixture, rp, { grant_type: 'refresh_token', refresh_token: tokens.body.refresh_token }).expect(scope === 'all' ? 400 : 200);
    if (scope === 'all') expect(refresh.body.error).toBe('invalid_grant');
    else expect(refresh.body.refresh_token).toBeTypeOf('string');
  });

  it.each(['portal', 'all'] as const)('rolls back %s logout and preserves its cookie when audit fails', async (scope) => {
    const { session } = await signedIn();
    const failure = failAudit('portal.signed_out');
    try {
      const response = await browser.request('post', '/api/v1/portal/logout', { scope }).expect(500);
      expect(portalCookies(response)).toEqual([]);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.sessions_revoked', actor: identity.user._id })).toBe(0);
    } finally { failure.mockRestore(); }
    expect(await fixture.database.collection('revoked_grants').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'oidc.grant_revoked', actor: identity.user._id })).toBe(0);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: session._id }))?.revokedAt).toBeUndefined();
    expect((await fixture.database.collection('users').findOne({ _id: identity.user._id }))?.sessionVersion).toBe(identity.user.sessionVersion);
    await browser.request('get', '/api/v1/portal/session').expect(200);
    await browser.request('post', '/api/v1/portal/logout', { scope }).expect(204);
  });

  it('rechecks the caller before account-wide logout if its portal session was revoked after the guard', async () => {
    const { session } = await signedIn();
    const service = fixture.app.get(PortalService);
    const logout = service.logout.bind(service);
    const intercepted = vi.spyOn(service, 'logout').mockImplementationOnce(async (principal, response, scope) => {
      await fixture.database.collection('portal_sessions').updateOne({ _id: session._id }, { $set: { revokedAt: new Date() } });
      return logout(principal, response, scope);
    });
    try {
      const denied = await browser.request('post', '/api/v1/portal/logout', { scope: 'all' }).expect(401);
      expect(denied.body.error.code).toBe('unauthenticated');
      expect(portalCookies(denied)).toEqual([]);
      expect(intercepted).toHaveBeenCalledOnce();
    } finally { intercepted.mockRestore(); }
    expect((await fixture.database.collection('users').findOne({ _id: identity.user._id }))?.sessionVersion).toBe(identity.user.sessionVersion);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_out' })).toBe(0);
  });

  it.each(['missing', 'wrong', 'duplicate'] as const)('rejects a %s state without consuming the valid transaction', async (kind) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const callback = new URL(flow.callback);
    if (kind === 'missing') callback.searchParams.delete('state');
    else if (kind === 'wrong') callback.searchParams.set('state', randomBytes(24).toString('base64url'));
    else callback.searchParams.append('state', flow.state);
    const response = await browser.request('get', callback.href).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expect(transport.calls).toEqual([]);
    expect((await loginRecord(flow.state)).consumedAt).toBeUndefined();
    await expectNoNewSession(response);
    await browser.request('get', flow.callback).expect(303);
  });

  it('rejects a callback copied to a different browser without consuming the original state', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const other = new ProtocolBrowser(fixture);
    await other.request('get', '/api/v1/security/csrf').expect(200);
    const response = await other.request('get', flow.callback).expect(410);
    expect(transport.calls).toEqual([]);
    expect((await loginRecord(flow.state)).consumedAt).toBeUndefined();
    await expectNoNewSession(response);
    await browser.request('get', flow.callback).expect(303);
  });

  it.each(invalidTokens)('rejects an invalid ID Token: $kind', async ({ kind, status, code }) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    let injected = 0;
    transport.setResponseHook(async (path, response) => {
      if (path !== '/oidc/token') return response;
      if (response.status !== 200) throw new Error('The local token exchange failed before fault injection.');
      const body = await response.json() as Record<string, unknown>;
      if (typeof body.id_token !== 'string') throw new Error('The local token response has no ID Token.');
      body.id_token = await alterIdToken(body.id_token, kind);
      injected += 1;
      return jsonResponse(body);
    });
    const response = await browser.request('get', flow.callback).expect(status);
    expect(injected).toBe(1);
    expect(response.body.error.code).toBe(code);
    const failures = await fixture.database.collection('audit_events').find({ action: 'portal.callback_failed' }).toArray();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ actor: 'anonymous', outcome: 'failure', metadata: { reason: status === 410 ? 'identity_claims' : 'code_exchange' } });
    expect(transport.calls.some((call) => call.path === '/oidc/me')).toBe(false);
    await expectNoNewSession(response);
    await expectClaimRetained(flow.state);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_in' })).toBe(0);
    await expectReplayDenied(flow.callback);
  });

  it.each([
    { path: '/oidc/token', status: 400, error: 'temporarily_unavailable' },
    { path: '/oidc/token', status: 503, error: 'server_error' },
    { path: '/oidc/me', status: 429, error: 'temporarily_unavailable' },
  ])('reports an unavailable dependency for $path HTTP $status and consumes the state', async ({ path, status, error }) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    transport.setResponseHook(async (endpoint, response) => endpoint === path ? jsonResponse({ error }, status) : response);
    const response = await browser.request('get', flow.callback).expect(503);
    expect(response.body.error.code).toBe('unavailable');
    expect(response.headers['retry-after']).toBe('5');
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'portal.callback_failed', outcome: 'failure', 'metadata.reason': 'upstream_unavailable',
    })).toBe(1);
    await expectNoNewSession(response);
    await expectClaimRetained(flow.state);
    await expectReplayDenied(flow.callback);
  });

  it.each(['different subject', 'HTTP authentication challenge'])('rejects a UserInfo response with a %s after validating the ID Token', async (fault) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    let injected = false;
    transport.setResponseHook(async (path, response) => {
      if (path !== '/oidc/me') return response;
      if (response.status !== 200) throw new Error('The local UserInfo request failed before fault injection.');
      injected = true;
      if (fault === 'HTTP authentication challenge') return new Response(null, {
        status: 401, headers: { 'WWW-Authenticate': 'Basic realm="fixture"' },
      });
      const body = await response.json() as Record<string, unknown>;
      body.sub = 'a-different-subject';
      return jsonResponse(body);
    });
    const response = await browser.request('get', flow.callback).expect(410);
    expect(injected).toBe(true);
    expect(response.body.error.code).toBe('invalid_action');
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'portal.callback_failed', outcome: 'failure', 'metadata.reason': 'userinfo',
    })).toBe(1);
    await expectNoNewSession(response);
    await expectClaimRetained(flow.state);
    await expectReplayDenied(flow.callback);
  });

  it('rejects an expired portal login on a slow API before sending its code to the token endpoint', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const record = await loginRecord(flow.state);
    const now = (await fixture.database.primaryTime()).getTime();
    await fixture.database.collection('portal_login_transactions').updateOne({ _id: record._id }, {
      $set: { expiresAt: new Date(now - 1000), purgeAt: new Date(now + 600000) },
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now - 60000);
      await expectReplayDenied(flow.callback);
    } finally { vi.useRealTimers(); }
    expect((await loginRecord(flow.state)).consumedAt).toBeUndefined();
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
  });

  it.each(['expired', 'deleted'] as const)('rejects a claimed transaction %s during UserInfo work', async (kind) => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const login = await loginRecord(flow.state);
    let changed = false;
    transport.setResponseHook(async (path, response) => {
      if (path !== '/oidc/me') return response;
      if (response.status !== 200) throw new Error('The local UserInfo request failed before fault injection.');
      if (kind === 'deleted') {
        const result = await fixture.database.collection('portal_login_transactions').deleteOne({ _id: login._id, consumedAt: { $exists: true } });
        changed = result.deletedCount === 1;
      } else {
        const result = await fixture.database.collection('portal_login_transactions').updateOne({ _id: login._id, consumedAt: { $exists: true } }, {
          $set: { expiresAt: new Date(Date.now() - 1000), purgeAt: new Date(Date.now() + 600000) },
        });
        changed = result.modifiedCount === 1;
      }
      return response;
    });
    const response = await browser.request('get', flow.callback).expect(410);
    expect(changed).toBe(true);
    expect(response.body.error.code).toBe('invalid_action');
    await expectNoNewSession(response);
    if (kind === 'expired') await expectClaimRetained(flow.state);
    else expect(await fixture.database.collection('portal_login_transactions').findOne({ _id: login._id })).toBeNull();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_in' })).toBe(0);
    await expectReplayDenied(flow.callback);
  });

  it.each([
    { stepUp: false, target: 'login' }, { stepUp: true, target: 'login' },
    { stepUp: false, target: 'browser' }, { stepUp: true, target: 'browser' },
  ])('rolls back an expired $target after the success audit (step-up $stepUp)', async ({ stepUp, target }) => {
    const previous = stepUp ? await signedIn() : undefined;
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp, otpOffsetMs: stepUp ? 30000 : 0 });
    const login = await loginRecord(flow.state);
    const action = stepUp ? 'portal.step_up_completed' : 'portal.signed_in';
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const hook = vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const eventId = await record(event, session);
      if (event.action === action && session) {
        if (target === 'browser') {
          await fixture.database.collection('browser_bindings').updateOne(
            { digest: login.browserDigest }, { $set: { expiresAt: new Date(0) } }, { session });
        } else {
          await fixture.database.collection('portal_login_transactions').updateOne(
            { _id: login._id }, { $set: { expiresAt: new Date(0) } }, { session });
        }
      }
      return eventId;
    });
    try {
      const response = await browser.request('get', flow.callback).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(hook).toHaveBeenCalledWith(expect.objectContaining({ action }), expect.anything());
      await expectNoNewSession(response, stepUp ? 1 : 0);
      await expectClaimRetained(flow.state);
      expect(await fixture.database.collection('audit_events').countDocuments({ action })).toBe(0);
      if (previous) {
        expect((await fixture.database.collection('portal_sessions').findOne({ _id: previous.session._id }))?.revokedAt).toBeUndefined();
        await browser.request('get', '/api/v1/portal/session').expect(200);
      }
      await expectReplayDenied(flow.callback);
    } finally { hook.mockRestore(); }
  });

  it.each([false, true])('rolls back the callback at the signed ID Token expiry (step-up %s)', async (stepUp) => {
    const previous = stepUp ? await signedIn() : undefined;
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp, otpOffsetMs: stepUp ? 30000 : 0 });
    const login = await loginRecord(flow.state);
    let tokenExpiry: Date | undefined;
    transport.setResponseHook(async (path, response) => {
      if (path === '/oidc/token' && response.ok) {
        const body = await response.clone().json() as { id_token: string };
        const { exp } = decodeJwt(body.id_token);
        if (!exp) throw new Error('Expected a signed expiry from the fixture provider.');
        tokenExpiry = new Date(exp * 1000);
      }
      return response;
    });
    const db = fixture.database;
    const primaryTime = db.primaryTime.bind(db);
    let reachedCommit = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (tokenExpiry && session && await db.collection('portal_login_transactions').findOne({
        _id: login._id, completedAt: { $exists: true },
      }, { session, projection: { _id: 1 } })) {
        reachedCommit = true;
        return tokenExpiry;
      }
      return primaryTime(session);
    });
    try {
      const response = await browser.request('get', flow.callback).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(reachedCommit).toBe(true);
      expect(tokenExpiry!.getTime()).toBeLessThan(login.expiresAt.getTime());
      await expectNoNewSession(response, previous ? 1 : 0);
      await expectClaimRetained(flow.state);
      const action = stepUp ? 'portal.step_up_completed' : 'portal.signed_in';
      expect(await db.collection('audit_events').countDocuments({ action, requestId: response.headers['x-request-id'] })).toBe(0);
      await expectReplayDenied(flow.callback);
      if (previous) await browser.request('get', '/api/v1/portal/session').expect(200);
    } finally {
      clock.mockRestore();
    }
  });

  it('rolls back sign-in completion and session issuance when the success audit fails', async () => {
    const flow = await preparePortalCallback(fixture, browser, identity, secret);
    const failure = failAudit('portal.signed_in');
    try {
      const response = await browser.request('get', flow.callback).expect(500);
      expect(response.body.error.code).toBe('internal_error');
      await expectNoNewSession(response);
      await expectClaimRetained(flow.state);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.signed_in' })).toBe(0);
    } finally { failure.mockRestore(); }
    await expectReplayDenied(flow.callback);
    await browser.request('get', '/api/v1/portal/session').expect(401);
  });

  it('replaces the predecessor session only after a fresh password and unused TOTP complete step-up', async () => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { destination: 'security', stepUp: true, otpOffsetMs: 30000 });
    const response = await browser.request('get', flow.callback).expect(303);
    expect(response.headers.location).toBe('/account/security');
    expect(portalCookies(response)).toHaveLength(1);
    const stored = await fixture.database.collection('portal_sessions').findOne({ _id: previous.session._id });
    expect(stored?.revokedAt).toBeInstanceOf(Date);
    const active = await fixture.database.collection('portal_sessions').find({ revokedAt: { $exists: false } }).toArray();
    expect(active).toHaveLength(1);
    expect(active[0]?._id).not.toBe(previous.session._id);
    expect(active[0]?.authTime).toBeGreaterThanOrEqual(previous.session.authTime);
    expect((await loginRecord(flow.state)).completedAt).toBeInstanceOf(Date);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.step_up_completed', actor: identity.user._id })).toBe(1);
    await browser.request('get', '/api/v1/portal/session').expect(200);
    await expectReplayDenied(flow.callback);
  });

  it.each(['missing', 'changed'])('rejects step-up before code exchange when the portal cookie is %s', async (mode) => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp: true, otpOffsetMs: 30000 });
    const request = browser.request('get', flow.callback);
    const browserName = fixture.settings.cookie('browser');
    const binding = parse(request.get('Cookie') ?? '')[browserName];
    if (!binding) throw new Error('Expected the original browser cookie.');
    const cookies = [serialize(browserName, binding)];
    if (mode === 'changed') cookies.push(serialize(fixture.settings.cookie('portal'), randomBytes(32).toString('base64url')));

    const exchanges = transport.calls.filter((call) => call.path === '/oidc/token').length;
    const response = await request.set('Cookie', cookies.join('; ')).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expect(transport.calls.filter((call) => call.path === '/oidc/token')).toHaveLength(exchanges);
    await expectNoNewSession(response, 1);
    expect(await fixture.database.collection('portal_sessions').countDocuments({ _id: previous.session._id, revokedAt: { $exists: false } })).toBe(1);
    await expectClaimRetained(flow.state);
    await expectReplayDenied(flow.callback);
  });

  it('keeps the current session when MFA expires immediately before completing step-up', async () => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp: true, otpOffsetMs: 30000 });
    // Compress the MFA lifetime for this fixture; the provider proof and MongoDB clock are real.
    const config = fixture.replicaConfig.environment;
    const originalAge = config.KSSO_STEP_UP_MAX_AGE_SECONDS;
    config.KSSO_STEP_UP_MAX_AGE_SECONDS = 3;
    const bindings = fixture.app.get(BrowserService);
    const currentDeadline = bindings.callbackDeadline.bind(bindings);
    const boundary = vi.spyOn(bindings, 'callbackDeadline').mockImplementation(async (binding, deadline, session) => {
      const liveUntil = await currentDeadline(binding, deadline, session);
      const replacement = await fixture.database.collection('portal_sessions').findOne({
        userId: identity.user._id, _id: { $ne: previous.session._id },
      }, { session, projection: { authTime: 1 } });
      if (!replacement) throw new Error('Expected the pending step-up session.');
      const expiresAt = (replacement.authTime + config.KSSO_STEP_UP_MAX_AGE_SECONDS + 1) * 1000;
      const now = await fixture.database.primaryTime(session);
      await delay(Math.max(0, expiresAt - now.getTime()) + 20);
      return liveUntil;
    });
    try {
      const response = await browser.request('get', flow.callback).expect(403);
      expect(response.body.error.code).toBe('step_up_required');
      expect(boundary).toHaveBeenCalled();
      await expectNoNewSession(response, 1);
      await expectClaimRetained(flow.state);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.step_up_completed' })).toBe(0);
      await expectReplayDenied(flow.callback);
      await browser.request('get', '/api/v1/portal/session').expect(200);
    } finally {
      boundary.mockRestore();
      config.KSSO_STEP_UP_MAX_AGE_SECONDS = originalAge;
    }
  });

  it('preserves the previous valid session when step-up success audit rolls back completion', async () => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { destination: 'security', stepUp: true, otpOffsetMs: 30000 });
    const failure = failAudit('portal.step_up_completed');
    try {
      const response = await browser.request('get', flow.callback).expect(500);
      await expectNoNewSession(response, 1);
      await expectClaimRetained(flow.state);
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: previous.session._id }))?.revokedAt).toBeUndefined();
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.step_up_completed' })).toBe(0);
    } finally { failure.mockRestore(); }
    await browser.request('get', '/api/v1/portal/session').expect(200);
    await expectReplayDenied(flow.callback);
  });

  it.each([
    { offsetMs: -1, status: 303 }, { offsetMs: 0, status: 410 },
  ])('checks predecessor inactivity at commit with a $offsetMs ms offset from expiry', async ({ offsetMs, status }) => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp: true, otpOffsetMs: 30000 });
    const login = await loginRecord(flow.state);
    const db = fixture.database;
    const sessions = db.collection('portal_sessions');
    const idleDeadline = (await db.primaryTime()).getTime() + 30_000;
    const lastSeenAt = new Date(idleDeadline - fixture.settings.get('KSSO_SESSION_IDLE_SECONDS') * 1000);
    await sessions.updateOne({ _id: previous.session._id }, { $set: { lastSeenAt, createdAt: new Date(lastSeenAt.getTime() - 1000) } });

    const primaryTime = db.primaryTime.bind(db);
    let reachedCommit = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (session && await db.collection('portal_login_transactions').findOne({
        _id: login._id, completedAt: { $exists: true },
      }, { session, projection: { _id: 1 } })) {
        reachedCommit = true;
        return new Date(idleDeadline + offsetMs);
      }
      return primaryTime(session);
    });
    try {
      const response = await browser.request('get', flow.callback).expect(status);
      expect(reachedCommit).toBe(true);
      const stored = await sessions.findOne({ _id: previous.session._id });
      expect(stored?.lastSeenAt).toEqual(lastSeenAt);
      const auditCount = await db.collection('audit_events').countDocuments({ action: 'portal.step_up_completed', requestId: response.headers['x-request-id'] });
      if (status === 410) {
        expect(response.body.error.code).toBe('invalid_action');
        expect(stored?.revokedAt).toBeUndefined();
        expect(auditCount).toBe(0);
        await expectNoNewSession(response, 1);
        await expectClaimRetained(flow.state);
      } else {
        expect(stored?.revokedAt).toBeInstanceOf(Date);
        expect(auditCount).toBe(1);
        expect(portalCookies(response)).toHaveLength(1);
        expect((await loginRecord(flow.state)).completedAt).toBeInstanceOf(Date);
      }
    } finally { clock.mockRestore(); }
    await expectReplayDenied(flow.callback);
  });

  it.each(['idle', 'absolute', 'policy'] as const)('rejects step-up when the predecessor passes its %s deadline during UserInfo', async (kind) => {
    const previous = await signedIn();
    const flow = await preparePortalCallback(fixture, browser, identity, secret, { stepUp: true, otpOffsetMs: 30000 });
    let changed = false;
    transport.setResponseHook(async (path, response) => {
      if (path !== '/oidc/me') return response;
      if (response.status !== 200) throw new Error('The local UserInfo request failed before fault injection.');
      const fields = kind === 'idle'
        ? { lastSeenAt: new Date(Date.now() - (fixture.settings.get('KSSO_SESSION_IDLE_SECONDS') + 60) * 1000) }
        : kind === 'policy' ? { createdAt: new Date(Date.now() - (fixture.settings.get('KSSO_SESSION_ABSOLUTE_SECONDS') + 60) * 1000) }
        : { expiresAt: new Date(Date.now() - 1000), purgeAt: new Date(Date.now() + 600000) };
      const updated = await fixture.database.collection('portal_sessions').updateOne({ _id: previous.session._id }, { $set: fields });
      changed = updated.modifiedCount === 1;
      return response;
    });
    const response = await browser.request('get', flow.callback).expect(410);
    expect(changed).toBe(true);
    await expectNoNewSession(response, 1);
    await expectClaimRetained(flow.state);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: previous.session._id }))?.revokedAt).toBeUndefined();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'portal.step_up_completed' })).toBe(0);
    await expectReplayDenied(flow.callback);
    await browser.request('get', '/api/v1/portal/session').expect(401);
  });
});

it('retries a failed JWKS fetch and reuses the verified key set across independent portal logins', async () => {
  const fixture = await createHttpFixture();
  let transport: PortalTransport | undefined;
  try {
    transport = routePortalFetch(fixture);
    const keysRequest = { path: '/oidc/jwks', method: 'GET' };
    const exchange = { path: '/oidc/token', method: 'POST' };
    const userInfo = { path: '/oidc/me', method: 'GET' };

    async function prepareLogin() {
      const identity = await createPasswordIdentity(fixture);
      const secret = await enrollExistingTotp(fixture, identity.user);
      const browser = new ProtocolBrowser(fixture);
      const { callback } = await preparePortalCallback(fixture, browser, identity, secret);
      return { browser, callback, user: identity.user };
    }

    const failed = await prepareLogin();
    transport.setResponseHook(async (path, response) => path === '/oidc/jwks' ? jsonResponse({}, 503) : response);
    const unavailable = await failed.browser.request('get', failed.callback).expect(503);
    expect(unavailable.body.error.code).toBe('unavailable');
    expect(unavailable.headers['retry-after']).toBe('5');
    await failed.browser.request('get', failed.callback).expect(410);
    expect(transport.calls).toEqual([exchange, keysRequest]);
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
    transport.setResponseHook();

    const first = await prepareLogin();
    const second = await prepareLogin();
    await first.browser.request('get', first.callback).expect(303);
    await second.browser.request('get', second.callback).expect(303);
    expect(transport.calls).toEqual([exchange, keysRequest, exchange, keysRequest, userInfo, exchange, userInfo]);
    for (const { browser, user } of [first, second]) {
      const session = await browser.request('get', '/api/v1/portal/session').expect(200);
      expect(session.body.user.subject).toBe(user.subject);
    }
  } finally {
    transport?.restore();
    await fixture.close();
  }
}, 120000);
