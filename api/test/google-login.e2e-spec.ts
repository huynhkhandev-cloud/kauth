import { randomBytes, randomUUID } from 'node:crypto';
import type { AdapterPayload } from 'oidc-provider';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { GoogleService, GOOGLE_ACR, GOOGLE_AMR, GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { MFA_ACR } from '../src/oidc/provider.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { RateLimitService } from '../src/security/rate-limit.service.js';
import { UsersService } from '../src/users/users.service.js';
import { fixtureActionLink } from './support/action-mail.js';
import { expectExpiryAtCommit } from './support/commit-deadline.js';
import { createGoogleSigningMaterial, routeGoogleFetch, type GoogleResponseOptions, type GoogleTransport } from './support/google-flow.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { openSmtpReceiver } from './support/smtp-loopback.js';
import { startReplica } from './support/start-replica.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';
import {
  ProtocolBrowser, authorization, authorizationCode, beginInteraction, createProtocolClient,
  exchangeCode, submitConsent, submitPassword, totpCode, verifiedIdentityToken, type ProtocolClient,
} from './support/oidc-flow.js';

describe('Google login through the real OIDC client and isolated signed responses', () => {
  let fixture: HttpFixture;
  let signing: ReturnType<typeof createGoogleSigningMaterial>;
  let transport: GoogleTransport;
  let client: ProtocolClient;
  beforeAll(async () => { fixture = await createHttpFixture({ google: true, googleSignup: true, webauthn: true }); signing = createGoogleSigningMaterial(); });
  beforeEach(async () => { await fixture.reset(); transport = routeGoogleFetch(fixture, signing); client = await createProtocolClient(fixture); });
  afterEach(() => { transport?.restore(); });
  afterAll(async () => { await fixture?.close(); });

  function login(state: string) {
    return fixture.database.collection('google_login_transactions').findOne({ digest: fixture.app.get(KeyringService).digest('google-state', state) });
  }
  function interaction(uid: string) {
    return fixture.database.collection('authentication_transactions').findOne({ uidDigest: fixture.app.get(KeyringService).digest('interaction', uid) });
  }
  async function start(options: GoogleResponseOptions = {}, selectedClient = client, params: Record<string, string> = {}) {
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, selectedClient, params);
    const { uid, stage } = await beginInteraction(browser, request);
    expect(stage).toBe('password');
    const response = await browser.request('post', `/interaction/${uid}/google/start`, {}).expect(200);
    expect(typeof response.body.redirectTo).toBe('string');
    const remote = transport.authorize(response.body.redirectTo, options);
    return { browser, request, uid, googleRequest: new URL(response.body.redirectTo), ...remote };
  }
  async function noSignup() {
    for (const collection of ['users', 'role_assignments', 'password_credentials', 'external_identities', 'mail_outbox'] as const) {
      expect(await fixture.database.collection(collection).countDocuments({})).toBe(0);
    }
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(0);
  }

  it('preserves Google state for the registered callback after a trailing-slash mismatch', async () => {
    const flow = await start();
    const variant = new URL(flow.callback);
    variant.pathname += '/';
    const callsBefore = transport.calls.length;
    await flow.browser.request('get', variant.href).expect(410);
    expect(transport.calls).toHaveLength(callsBefore);
    expect((await login(flow.state))?.status).toBe('pending');
    await noSignup();
    await flow.browser.request('get', flow.callback).expect(303);
    expect((await login(flow.state))?.status).toBe('verified');
  });

  it('returns a cancelled Google sign-in to the same interaction for a fresh attempt', async () => {
    const flow = await start();
    const url = new URL(flow.callback);
    url.searchParams.delete('code');
    url.searchParams.set('error', 'access_denied');
    const callsBefore = transport.calls.length;
    await flow.browser.request('get', url.href).expect(303).expect('Location', `/interaction/${flow.uid}`);
    expect((await login(flow.state))?.status).toBe('consumed');
    expect((await flow.browser.context(flow.uid)).stage).toBe('password');
    await flow.browser.request('get', flow.callback).expect(410);
    expect(transport.calls).toHaveLength(callsBefore);
    await noSignup();
    const audits = await fixture.database.collection('audit_events').find({ action: 'authentication.google_failed' }).toArray();
    expect(audits).toHaveLength(1);
    expect(audits[0]?.metadata).toEqual({ reason: 'access_denied', method: 'login' });

    const retry = await flow.browser.request('post', `/interaction/${flow.uid}/google/start`, {}).expect(200);
    const next = transport.authorize(retry.body.redirectTo);
    expect(next.state).not.toBe(flow.state);
    const callback = await flow.browser.request('get', next.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await flow.browser.context(flow.uid)).stage).toBe('consent');
  });
  function failAudit(action: string) {
    const audit = fixture.app.get(AuditService); const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      if (event.action === action) throw new Error('Synthetic Google audit failure');
      return original(event, session);
    });
  }

  it('creates only an ordinary account, issues truthful local claims, and rejects callback/completion replay', async () => {
    const methods = await fixture.request('get', '/api/v1/auth/methods').expect(200);
    expect(methods.body).toEqual({ password: true, google: true, googleSignupAllowed: true });
    const flow = await start({ claims: { name: 'Signed profile name', azp: fixture.settings.get('KSSO_GOOGLE_CLIENT_ID') } });
    expect(flow.googleRequest.searchParams.has('claims')).toBe(false);
    const original = await interaction(flow.uid);
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    expect(callback.headers.location).toMatch(new RegExp(`^/interaction/${flow.uid}/google/complete\\?completion=`));
    const verified = await login(flow.state);
    const user = await fixture.database.collection('users').findOne({ _id: verified?.userId });
    expect(user).toMatchObject({ name: 'Signed profile name', email: flow.identity.email, status: 'active', credentialVersion: 1, sessionVersion: 1 });
    expect(user?.emailVerifiedAt).toBeInstanceOf(Date);
    expect(await fixture.app.get(UsersService).roles(user!._id)).toEqual(['user']);
    expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('external_identities').findOne({ userId: user!._id })).toMatchObject({
      issuer: GOOGLE_ISSUER, subject: flow.identity.sub, manifestId: 'google-self-signup', createdAt: user!.createdAt,
    });
    expect(verified?.status).toBe('verified');
    const completion = fixture.app.get(KeyringService).open<Record<string, unknown>>(verified!.data, `google:${verified!._id}`);
    expect(completion).toEqual({
      uid: flow.uid, interactionId: original!._id, interactionVersion: original!.version + 1, verifiedAt: expect.any(Number),
    });
    expect((await interaction(flow.uid))?.version).toBe(original!.version + 1);
    expect((await interaction(flow.uid))?.stage).toBe('password');
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await flow.browser.context(flow.uid)).stage).toBe('consent');
    const code = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request);
    expect(claims.sub).toBe(user!.subject); expect(claims.amr).toEqual([GOOGLE_AMR]); expect(claims.acr).toBe(GOOGLE_ACR);
    expect(claims.auth_time).toBe(completion.verifiedAt);
    expect((await login(flow.state))?.status).toBe('consumed');
    await flow.browser.request('get', flow.callback).expect(410);
    await flow.browser.request('get', callback.headers.location).expect(410);
    expect(transport.calls.filter((call) => call.path === '/fixture/token')).toHaveLength(1);
    expect(transport.calls.filter((call) => call.path === '/fixture/userinfo')).toHaveLength(1);
    expect(transport.issuedTokens).toHaveLength(2);
    const persisted = JSON.stringify(await Promise.all([
      fixture.database.collection('google_login_transactions').find({}).toArray(),
      fixture.database.collection('external_identities').find({}).toArray(),
      fixture.database.collection('authentication_transactions').find({}).toArray(),
      fixture.database.collection('audit_events').find({}).toArray(),
      fixture.database.collection('mail_outbox').find({}).toArray(),
    ]));
    for (const token of transport.issuedTokens) {
      expect(persisted).not.toContain(token); expect(callback.headers.location).not.toContain(token); expect(tokens.text).not.toContain(token);
    }
  });

  it.each([
    { name: 'a'.repeat(99) + '🌻', expectedName: 'a'.repeat(99) },
    { name: 'a'.repeat(98) + '🌻', expectedName: 'a'.repeat(98) + '🌻' },
    { name: 'a\uD800b', expectedName: undefined },
    { name: 'Chi 🌻', tokenName: 'a\uDC00b', expectedName: 'Chi 🌻' },
    { name: '   ', expectedName: undefined },
  ])('bounds the initial Google profile name (case %#)', async ({ name, tokenName, expectedName }) => {
    const email = 'u'.repeat(60) + '@' + 'd'.repeat(60) + '.test';
    const flow = await start({ identity: { sub: randomUUID(), email, name }, claims: { name: tokenName ?? name } });
    await flow.browser.request('get', flow.callback).expect(303);
    const user = await fixture.app.get(UsersService).findByEmail(email);
    expect(user).toMatchObject({ email, name: expectedName ?? email.slice(0, 100) });
  });

  it('signs into the same account with a first password set through the emailed reset link after Google signup', async () => {
    const flow = await start({ claims: { name: undefined } });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    const googleCode = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const googleTokens = await exchangeCode(fixture, flow.request, googleCode).expect(200);
    const googleClaims = await verifiedIdentityToken(fixture, googleTokens.body.id_token, flow.request);
    const user = await fixture.app.get(UsersService).findByEmail(flow.identity.email);
    if (!user) throw new Error('Missing account after Google signup.');
    expect(user.name).toBe(flow.identity.name);
    expect(googleClaims).toMatchObject({ sub: user.subject, amr: [GOOGLE_AMR] });

    const freshBrowser = new ProtocolBrowser(fixture);
    await freshBrowser.initializeCsrf();
    const smtp = await openSmtpReceiver();
    let token: string;
    try {
      const worker = await startReplica({ ...fixture.replicaConfig, kind: 'mail', smtpPort: smtp.port });
      try {
        const jobs = fixture.database.collection('mail_outbox');
        const poll = { timeout: 15000, interval: 100 };
        await expect.poll(() => jobs.countDocuments({ type: 'security_notification', status: 'sent' }), poll).toBe(1);
        smtp.control.captureAddress = user.email;
        await freshBrowser.request('post', '/api/v1/password/forgot', { email: user.email }).expect(202);
        await expect.poll(() => jobs.countDocuments({ type: 'password_reset', status: 'sent' }), poll).toBe(1);
        token = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password').token;
      } finally { expect(await worker.close()).toEqual({ code: 0, signal: null }); }
    } finally { await smtp.close(); }
    const password = randomBytes(32).toString('base64url');
    await freshBrowser.request('post', '/api/v1/password/reset', { token, password }).expect(204);
    const request = authorization(fixture, client);
    const { uid, stage } = await beginInteraction(freshBrowser, request);
    expect(stage).toBe('password');
    await submitPassword(freshBrowser, uid, { user, password }).expect(200);
    const code = authorizationCode(await submitConsent(freshBrowser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, request);
    expect(claims).toMatchObject({ sub: googleClaims.sub, amr: ['pwd'] });
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('external_identities').countDocuments({
      issuer: GOOGLE_ISSUER, subject: flow.identity.sub, userId: user._id,
    })).toBe(1);
    expect(await fixture.app.get(UsersService).roles(user._id)).toEqual(['user']);
  }, 90000);

  it.each([
    { param: 'prompt', value: 'login', age: 120 },
    { param: 'max_age', value: '0', age: 120 },
    { param: 'max_age', value: '60', age: 120 },
    { param: 'max_age', value: '60', age: undefined },
  ])('requires signed recent authentication before signup for $param=$value with proof age $age', async ({ param, value, age }) => {
    const now = Math.floor((await fixture.database.primaryTime()).getTime() / 1000);
    const flow = await start({ claims: age === undefined ? {} : { auth_time: now - age } }, client, { [param]: value });
    expect(JSON.parse(flow.googleRequest.searchParams.get('claims')!)).toEqual({ id_token: { auth_time: { essential: true } } });
    const before = await interaction(flow.uid);
    const callback = await flow.browser.request('get', flow.callback).expect(403);
    expect(callback.body.error.code).toBe('google_reauthentication_required');
    await flow.browser.request('get', flow.callback).expect(410);
    await noSignup();
    expect(await interaction(flow.uid)).toEqual(before);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_failed', 'metadata.reason': 'authentication_time' })).toBe(1);
  });

  it('retains the signed authentication time through consent and bounds the completion by max_age', async () => {
    const authTime = Math.floor((await fixture.database.primaryTime()).getTime() / 1000) - 90;
    const flow = await start({ claims: { auth_time: authTime } }, client, { max_age: '300' });
    const pending = (await login(flow.state))!;
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    const verified = (await login(flow.state))!;
    const deadline = new Date(Math.min(pending.expiresAt.getTime(), (authTime + 301) * 1000));
    expect(verified.expiresAt).toEqual(deadline);
    expect(verified.purgeAt).toEqual(deadline);
    await flow.browser.request('get', callback.headers.location).expect(303);
    const code = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request);
    expect(claims).toMatchObject({ auth_time: authTime, amr: [GOOGLE_AMR], acr: GOOGLE_ACR });
  });

  it('bounds the browser completion by the signed Google ID Token expiry', async () => {
    const exp = Math.floor((await fixture.database.primaryTime()).getTime() / 1000) + 60;
    const flow = await start({ claims: { exp } });
    const deadline = new Date(exp * 1000);
    expect((await login(flow.state))!.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    const response = await flow.browser.request('get', flow.callback).expect(303);
    expect(await login(flow.state)).toMatchObject({ status: 'verified', expiresAt: deadline, purgeAt: deadline });
    await flow.browser.request('get', response.headers.location).expect(303);
  });

  it.each([false, true])('recovers the original RP parameters for a pre-upgrade callback (strict=%s)', async (strict) => {
    const flow = await start({}, client, strict ? { prompt: 'login' } : {});
    const row = (await login(flow.state))!;
    const tx = (await interaction(flow.uid))!;
    expect(tx.providerId).toBeTruthy();
    await fixture.database.collection('authentication_transactions').updateOne({ _id: tx._id }, { $unset: { providerId: '' } });
    await fixture.database.collection('oidc_objects').updateOne({ _id: tx.providerId }, { $unset: { interactionTransactionId: '' } });
    const keys = fixture.app.get(KeyringService);
    const data = keys.open<Record<string, unknown>>(row.data, `google:${row._id}`);
    delete data.freshness;
    await fixture.database.collection('google_login_transactions').updateOne({ _id: row._id }, { $set: { data: keys.seal(data, `google:${row._id}`) } });
    const callback = await flow.browser.request('get', flow.callback).expect(strict ? 403 : 303);
    if (strict) {
      expect(callback.body.error.code).toBe('google_reauthentication_required');
      await noSignup();
    } else {
      expect((await interaction(flow.uid))?.providerId).toBe(tx.providerId);
      expect(await fixture.database.collection('oidc_objects').countDocuments({ _id: tx.providerId, interactionTransactionId: tx._id })).toBe(1);
      await flow.browser.request('get', callback.headers.location).expect(303);
      expect((await interaction(flow.uid))?.stage).toBe('consent');
    }
  });

  it.each(['consent', 'resume'] as const)('rejects an expired max_age at %s while the interaction itself remains live', async (stage) => {
    const now = Math.floor((await fixture.database.primaryTime()).getTime() / 1000);
    const flow = await start({ claims: { auth_time: now } }, client, { max_age: '300' });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    const tx = (await interaction(flow.uid))!;
    const objects = fixture.database.collection('oidc_objects');
    if (stage === 'consent') {
      await fixture.database.collection('authentication_transactions').updateOne({ _id: tx._id }, { $set: { 'assurance.authTime': now - 310 } });
      const response = await flow.browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(403);
      expect(response.body.error.code).toBe('reauthentication_required');
      expect(await objects.countDocuments({ kind: 'Grant' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(0);
    } else {
      const approval = await flow.browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(200);
      const row = (await objects.findOne({ kind: 'Interaction', _id: tx.providerId }))!;
      const keys = fixture.app.get(KeyringService);
      const purpose = `oidc:Interaction:${row._id}`;
      const payload = keys.open<AdapterPayload>(row.payload, purpose);
      expect(payload.result?.login?.ts).toBe(now);
      payload.result!.login!.ts = now - 310;
      await objects.updateOne({ _id: row._id }, { $set: { payload: keys.seal(payload, purpose) } });
      const response = await flow.browser.request('get', approval.body.redirectTo);
      expect(response.status).toBeGreaterThanOrEqual(400);
    }
    expect(await objects.countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    expect(await objects.countDocuments({ kind: 'Session', accountId: tx.userId })).toBe(0);
  });

  it.each([false, true])('handles pre-upgrade verified completions without evidence of upstream authentication time (strict=%s)', async (strict) => {
    const now = Math.floor((await fixture.database.primaryTime()).getTime() / 1000);
    const flow = await start({ claims: { auth_time: now } }, client, strict ? { max_age: '300' } : {});
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    const row = (await login(flow.state))!;
    const keys = fixture.app.get(KeyringService);
    const before = (await interaction(flow.uid))!;
    const createdAt = new Date(before.createdAt.getTime() - 60_000);
    await fixture.database.collection('authentication_transactions').updateOne({ _id: before._id }, { $set: { createdAt } });
    const legacy = { uid: flow.uid, interactionId: before._id, interactionVersion: before.version };
    await fixture.database.collection('google_login_transactions').updateOne({ _id: row._id }, { $set: { data: keys.seal(legacy, `google:${row._id}`) } });
    const completed = await flow.browser.request('get', callback.headers.location).expect(strict ? 403 : 303);
    const after = (await interaction(flow.uid))!;
    if (strict) {
      expect(completed.body.error.code).toBe('google_reauthentication_required');
      expect(after.stage).toBe('password');
    } else {
      expect(after.stage).toBe('consent');
      expect(after.assurance?.authTime).toBe(Math.floor(createdAt.getTime() / 1000));
    }
  });

  it('preserves the completion when the provider cookie is missing or belongs to a different interaction', async () => {
    const flow = await start();
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    const general = flow.browser.request('get', '/api/v1/security/csrf');
    await general.expect(200);
    await flow.browser.request('get', callback.headers.location).set('Cookie', general.get('Cookie')).expect(410);
    const other = await beginInteraction(flow.browser, authorization(fixture, client));
    await flow.browser.request('get', callback.headers.location.replace(flow.uid, other.uid)).expect(410);
    expect((await login(flow.state))?.status).toBe('verified');
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await interaction(flow.uid))?.stage).toBe('consent');
    expect((await interaction(other.uid))?.stage).toBe('password');
  });

  it('requires the client MFA policy before a new Google user can receive an authorization code', async () => {
    const upstreamAuthTime = Math.floor((await fixture.database.primaryTime()).getTime() / 1000) - 90;
    const flow = await start({ claims: { auth_time: upstreamAuthTime } }, await createProtocolClient(fixture, { requireMfa: true }), { max_age: '300' });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await flow.browser.context(flow.uid)).stage).toBe('enroll');
    await flow.browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(409);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    const factor = await flow.browser.request('post', `/interaction/${flow.uid}/totp/enroll`, {}).expect(200);
    const enrolled = await flow.browser.request('post', `/interaction/${flow.uid}/totp/confirm`, { factorId: factor.body.factorId, code: totpCode(factor.body.secret) }).expect(200);
    expect(enrolled.body.stage).toBe('consent');
    const active = await fixture.database.collection('mfa_factors').findOne({ _id: factor.body.factorId, status: 'active' });
    if (!active) throw new Error('Expected an active TOTP factor.');
    const authTime = Math.floor(active.updatedAt.getTime() / 1000);
    expect(authTime).toBeGreaterThan(upstreamAuthTime);
    expect(await interaction(flow.uid)).toMatchObject({ firstFactorAuthTime: upstreamAuthTime, assurance: { authTime } });
    const code = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request);
    expect(claims.amr).toEqual([GOOGLE_AMR, 'otp', 'mfa']); expect(claims.acr).toBe(MFA_ACR);
    expect(claims.auth_time).toBe(authTime);
    const userId = (await login(flow.state))!.userId!;
    expect(await fixture.app.get(UsersService).roles(userId)).toEqual(['user']);
  });

  it('issues Google and MFA claims after a linked user verifies an enrolled security key', async () => {
    const { user } = await fixture.createActor();
    const { authenticator } = await seedSecurityKey(fixture, user);
    const subject = randomUUID();
    await fixture.database.collection('external_identities').insertOne({
      _id: randomUUID(), issuer: GOOGLE_ISSUER, subject, userId: user._id, manifestId: 'fixture', createdAt: new Date(),
    });
    const flow = await start({ identity: { sub: subject, email: user.email, name: user.name } });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await flow.browser.context(flow.uid)).stage).toBe('mfa');
    expect((await interaction(flow.uid))?.assurance).toMatchObject({ amr: [GOOGLE_AMR], acr: GOOGLE_ACR });
    await flow.browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(409);

    const { body } = await flow.browser.request('post', `/interaction/${flow.uid}/webauthn/options`, {}).expect(200);
    await flow.browser.request('post', `/interaction/${flow.uid}/webauthn/verify`, {
      challengeToken: body.challengeToken, response: authenticator.authentication(body.options.challenge),
    }).expect(200);
    const code = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request);
    expect(claims.sub).toBe(user.subject);
    expect(claims.amr).toEqual([GOOGLE_AMR, 'mfa']);
    expect(claims.acr).toBe(MFA_ACR);
  });

  it('advertises password alone and declines a pending completion on a Google-disabled replica', async () => {
    const flow = await start();
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    vi.spyOn(fixture.app.get(GoogleService), 'enabled').mockReturnValue(false);
    const methods = await fixture.request('get', '/api/v1/auth/methods').expect(200);
    expect(methods.body).toEqual({ password: true, google: false, googleSignupAllowed: false });
    const context = await flow.browser.request('get', `/interaction/${flow.uid}/context`).expect(200);
    expect(context.body).toMatchObject({ methods: { password: true, google: false }, googleSignupAllowed: false, stage: 'password' });
    const denied = await flow.browser.request('get', callback.headers.location).expect(503);
    expect(denied.body.error.code).toBe('google_not_configured');
    expect((await login(flow.state))?.status).toBe('verified');
    expect((await interaction(flow.uid))?.stage).toBe('password');
  });

  it('does not auto-link a verified Google email to an existing local account', async () => {
    const actor = await fixture.createActor();
    const flow = await start({ identity: { sub: randomUUID(), email: actor.user.email.toUpperCase(), name: 'Collision' } });
    const before = await interaction(flow.uid);
    const response = await flow.browser.request('get', flow.callback).expect(409);
    expect(response.body.error.code).toBe('google_link_required');
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(actor.user);
    expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await interaction(flow.uid)).toEqual(before);
    expect((await login(flow.state))?.status).toBe('exchanging');
    await flow.browser.request('get', flow.callback).expect(410);
    const failures = await fixture.database.collection('audit_events').find({ action: 'authentication.google_failed' }, {
      projection: { _id: 0, actor: 1, target: 1, outcome: 1, metadata: 1 },
    }).toArray();
    expect(failures).toEqual([{ actor: 'anonymous', target: '', outcome: 'failure', metadata: { method: 'login', reason: 'google_link_required' } }]);
  });

  it('rejects a new Google account when SMTP cannot address its recovery email', async () => {
    const flow = await start({ identity: { sub: randomUUID(), email: 'a'.repeat(65) + '@example.test', name: 'Fixture signup' } });
    const response = await flow.browser.request('get', flow.callback).expect(400);
    expect(response.body.error.code).toBe('invalid_input');
    await noSignup();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_failed', 'metadata.reason': 'invalid_input' })).toBe(1);
  });

  it('uses the mapped subject without overwriting local email or charging the signup budget', async () => {
    const actor = await fixture.createActor(); const subject = 'Aa'.repeat(127) + 'Z';
    await fixture.database.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject, userId: actor.user._id, manifestId: 'fixture', createdAt: new Date() });
    const limit = vi.spyOn(fixture.app.get(RateLimitService), 'take');
    const flow = await start({ identity: { sub: subject, email: `${randomUUID()}@example.test`, name: 'Changed Google name' } });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    await flow.browser.request('get', callback.headers.location).expect(303);
    expect((await interaction(flow.uid))?.userId).toBe(actor.user._id);
    expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.email).toBe(actor.user.email);
    expect(limit.mock.calls.some(([namespace]) => namespace === 'google-signup-ip')).toBe(false);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  it('rejects an inactive mapped account without creating a replacement', async () => {
    const actor = await fixture.createActor(); const subject = randomUUID();
    await fixture.database.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject, userId: actor.user._id, manifestId: 'fixture', createdAt: new Date() });
    await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { status: 'suspended' } });
    const flow = await start({ identity: { sub: subject, email: actor.user.email, name: 'Inactive' } });
    const response = await flow.browser.request('get', flow.callback).expect(401);
    expect(response.body.error.code).toBe('account_unavailable');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_failed', 'metadata.reason': 'account_unavailable' })).toBe(1);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect((await interaction(flow.uid))?.stage).toBe('password');
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  const rejectedProofs: Array<{ label: string; options: () => GoogleResponseOptions; code: string }> = [
    { label: 'invalid signature', options: () => ({ invalidSignature: true }), code: 'google_login_failed' },
    { label: 'wrong issuer', options: () => ({ claims: { iss: 'https://wrong.example.test' } }), code: 'google_login_failed' },
    { label: 'wrong audience', options: () => ({ claims: { aud: 'wrong-client' } }), code: 'google_login_failed' },
    { label: 'wrong authorized party', options: () => ({ claims: { azp: 'wrong-client' } }), code: 'google_login_failed' },
    { label: 'wrong nonce', options: () => ({ claims: { nonce: 'wrong-nonce' } }), code: 'google_login_failed' },
    { label: 'expired token', options: () => ({ claims: { exp: Math.floor(Date.now() / 1000) - 120 } }), code: 'google_login_failed' },
    { label: 'future issuance', options: () => ({ claims: { iat: Math.floor(Date.now() / 1000) + 3600 } }), code: 'google_login_failed' },
    { label: 'future authentication', options: () => ({ claims: { auth_time: Math.floor(Date.now() / 1000) + 3600 } }), code: 'google_login_failed' },
    { label: 'nonpositive issuance', options: () => ({ claims: { iat: 0 } }), code: 'google_login_failed' },
    { label: 'missing issuance', options: () => ({ claims: { iat: undefined } }), code: 'google_login_failed' },
    { label: 'unverified email', options: () => ({ claims: { email_verified: false } }), code: 'google_identity_invalid' },
    { label: 'string email verification', options: () => ({ claims: { email_verified: 'true' } }), code: 'google_identity_invalid' },
    { label: 'invalid email', options: () => ({ claims: { email: 'not-an-address' } }), code: 'google_identity_invalid' },
    { label: 'non-ASCII subject', options: () => ({ claims: { sub: 'account-ñ' } }), code: 'google_identity_invalid' },
    { label: 'oversized subject', options: () => ({ claims: { sub: 'a'.repeat(256) } }), code: 'google_identity_invalid' },
    { label: 'wrong UserInfo subject', options: () => ({ userInfoSubject: 'different-subject' }), code: 'google_login_failed' },
    { label: 'provider token error', options: () => ({ tokenError: true }), code: 'google_login_failed' },
  ];
  it.each(rejectedProofs)('rejects $label with a consumed state and no account writes', async ({ options, code }) => {
    const flow = await start(options()); const before = await interaction(flow.uid);
    const response = await flow.browser.request('get', flow.callback).expect(401);
    expect(response.body.error.code).toBe(code); expect(response.headers.location).toBeUndefined();
    expect((await login(flow.state))?.status).toBe('exchanging');
    expect(await interaction(flow.uid)).toEqual(before);
    await noSignup();
    const events = await fixture.database.collection('audit_events').find({ action: 'authentication.google_failed' }).toArray();
    expect(events).toHaveLength(1); expect(events[0]?.outcome).toBe('failure');
    if (code === 'google_identity_invalid') {
      expect(transport.calls.some((call) => call.path === '/fixture/userinfo')).toBe(false);
      expect(events[0]?.actor).toBe('anonymous');
      expect(events[0]?.metadata).toEqual({ reason: 'identity_claims', method: 'login' });
    }
    for (const token of transport.issuedTokens) { expect(response.text).not.toContain(token); expect(JSON.stringify(events)).not.toContain(token); }
    await flow.browser.request('get', flow.callback).expect(410);
  });

  it('sends the sealed PKCE verifier to the exchange and fails when it no longer matches', async () => {
    const flow = await start(); const stored = (await login(flow.state))!; const keys = fixture.app.get(KeyringService);
    const data = keys.open<Record<string, unknown>>(stored.data, `google:${stored._id}`);
    await fixture.database.collection('google_login_transactions').updateOne({ _id: stored._id }, { $set: { data: keys.seal({ ...data, verifier: randomBytes(32).toString('base64url') }, `google:${stored._id}`) } });
    const response = await flow.browser.request('get', flow.callback).expect(401);
    expect(response.body.error.code).toBe('google_login_failed');
    expect(transport.calls.filter((call) => call.path === '/fixture/token')).toHaveLength(1);
    expect(transport.calls.some((call) => call.path === '/fixture/userinfo')).toBe(false);
    await noSignup();
  });

  it.each(['missing', 'incorrect', 'duplicate'] as const)('rejects a callback with a %s issuer before token exchange', async (fault) => {
    const flow = await start();
    const url = new URL(flow.callback);
    if (fault === 'missing') url.searchParams.delete('iss');
    if (fault === 'incorrect') url.searchParams.set('iss', 'https://other.example.test');
    if (fault === 'duplicate') url.searchParams.append('iss', GOOGLE_ISSUER);
    const response = await flow.browser.request('get', url.href).expect(401);
    expect(response.body.error.code).toBe('google_login_failed');
    expect(transport.calls.some(({ path }) => path === '/fixture/token')).toBe(false);
    await noSignup();
    await flow.browser.request('get', flow.callback).expect(410);
  });

  it.each(['missing', 'unknown', 'duplicate', 'foreign-browser'] as const)('rejects %s state without consuming the legitimate transaction or exchanging a code', async (fault) => {
    const flow = await start(); const url = new URL(flow.callback);
    if (fault === 'missing') url.searchParams.delete('state');
    if (fault === 'unknown') url.searchParams.set('state', randomUUID());
    if (fault === 'duplicate') url.searchParams.append('state', flow.state);
    let browser = flow.browser;
    if (fault === 'foreign-browser') { browser = new ProtocolBrowser(fixture); await browser.initializeCsrf(); }
    await browser.request('get', url.href).expect(410);
    expect((await login(flow.state))?.status).toBe('pending');
    expect(transport.calls.some((call) => call.path === '/fixture/token')).toBe(false);
    await noSignup();
    await flow.browser.request('get', flow.callback).expect(303);
  });

  it.each(['expired-state', 'aborted-interaction', 'stale-policy'] as const)('rejects %s before the external exchange', async (fault) => {
    const flow = await start(); const stored = (await login(flow.state))!;
    if (fault === 'expired-state') await fixture.database.collection('google_login_transactions').updateOne({ _id: stored._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    if (fault === 'aborted-interaction') await flow.browser.request('post', `/interaction/${flow.uid}/abort`, {}).expect(200);
    if (fault === 'stale-policy') await fixture.database.collection('client_policies').updateOne({ clientId: client.clientId }, { $inc: { version: 1 } });
    await flow.browser.request('get', flow.callback).expect(410);
    expect(transport.calls.some((call) => call.path === '/fixture/token')).toBe(false);
    await noSignup();
  });

  it.each(['before exchange', 'during UserInfo'] as const)('rejects signup if the provider destroys its interaction %s', async (when) => {
    const flow = await start();
    const before = await interaction(flow.uid);
    const destroy = () => fixture.app.get(MongoAdapterService).destroy('Interaction', flow.uid);
    if (when === 'before exchange') await destroy();
    else transport.setAfterUserInfo(destroy);

    await flow.browser.request('get', flow.callback).expect(410);
    expect(transport.calls.filter((call) => call.path === '/fixture/token')).toHaveLength(when === 'before exchange' ? 0 : 1);
    expect(await interaction(flow.uid)).toEqual(before);
    await noSignup();
  });

  it('caps the Google completion at the provider deadline observed before exchange', async () => {
    const flow = await start();
    const tx = (await interaction(flow.uid))!;
    const parent = fixture.database.collection('oidc_objects');
    const deadline = new Date((await fixture.database.primaryTime()).getTime() + 60000);
    expect(tx.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    await parent.updateOne({ _id: tx.providerId }, { $set: { expiresAt: deadline } });
    transport.setAfterUserInfo(async () => {
      await parent.updateOne({ _id: tx.providerId }, { $set: { expiresAt: tx.expiresAt } });
    });
    await flow.browser.request('get', flow.callback).expect(303);
    expect(await login(flow.state)).toMatchObject({ status: 'verified', expiresAt: deadline, purgeAt: deadline });
  });

  it.each(['binding', 'google state'] as const)('rejects a retained expired %s on a slow API before exchanging the Google code', async (expired) => {
    const flow = await start();
    const stored = (await login(flow.state))!;
    const parent = (await interaction(flow.uid))!;
    expect(stored.expiresAt.getTime()).toBeLessThanOrEqual(parent.expiresAt.getTime());
    const now = (await fixture.database.primaryTime()).getTime();
    const change = { $set: { expiresAt: new Date(now - 1000), purgeAt: new Date(now + 600000) } };
    const altered = expired === 'binding'
      ? await fixture.database.collection('browser_bindings').updateOne({ digest: stored.browserDigest }, change)
      : await fixture.database.collection('google_login_transactions').updateOne({ _id: stored._id }, change);
    expect(altered.modifiedCount).toBe(1);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now - 60000);
      const response = await flow.browser.request('get', flow.callback).expect(expired === 'binding' ? 401 : 410);
      expect(response.body.error.code).toBe(expired === 'binding' ? 'invalid_browser' : 'invalid_action');
    } finally { vi.useRealTimers(); }
    expect((await login(flow.state))?.status).toBe('pending');
    expect(transport.calls.some((call) => call.path === '/fixture/token')).toBe(false);
    await noSignup();
  });

  it.each(['expired-state', 'deleted-state', 'expired-binding', 'expired-interaction', 'deleted-interaction', 'stale-policy'] as const)('rolls back signup when %s is injected after UserInfo', async (fault) => {
    const flow = await start(); const stored = (await login(flow.state))!; const before = (await interaction(flow.uid))!;
    transport.setAfterUserInfo(async () => {
      if (fault === 'expired-state') await fixture.database.collection('google_login_transactions').updateOne({ _id: stored._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      if (fault === 'deleted-state') await fixture.database.collection('google_login_transactions').deleteOne({ _id: stored._id });
      if (fault === 'expired-binding') await fixture.database.collection('browser_bindings').updateOne({ digest: stored.browserDigest }, { $set: { expiresAt: new Date(0) } });
      if (fault === 'expired-interaction') await fixture.database.collection('authentication_transactions').updateOne({ _id: before._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      if (fault === 'deleted-interaction') await fixture.database.collection('authentication_transactions').deleteOne({ _id: before._id });
      if (fault === 'stale-policy') await fixture.database.collection('client_policies').updateOne({ clientId: client.clientId }, { $inc: { version: 1 } });
    });
    await flow.browser.request('get', flow.callback).expect(410);
    expect(transport.calls.filter((call) => call.path === '/fixture/userinfo')).toHaveLength(1);
    await noSignup();
    const after = await interaction(flow.uid);
    if (fault === 'deleted-interaction') expect(after).toBeNull();
    else { expect(after?.stage).toBe('password'); expect(after?.version).toBe(before.version); }
    if (fault === 'deleted-state') expect(await login(flow.state)).toBeNull();
    else expect((await login(flow.state))?.status).toBe('exchanging');
  });

  it.each(['audit', 'notification'] as const)('rolls back account, mapping, roles and reservation on signup %s failure', async (fault) => {
    const flow = await start(); const before = await interaction(flow.uid);
    const failure = fault === 'audit' ? failAudit('account.google_registered')
      : vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic Google notification failure'));
    try {
      const response = await flow.browser.request('get', flow.callback).expect(500);
      expect(response.text).not.toContain('Synthetic'); await noSignup();
      expect(await interaction(flow.uid)).toEqual(before);
      expect((await login(flow.state))?.status).toBe('exchanging');
    } finally { failure.mockRestore(); }
    await flow.browser.request('get', flow.callback).expect(410);
  });

  it('rolls back account creation if the local interaction expires while the welcome message is queued', async () => {
    const flow = await start();
    const before = (await interaction(flow.uid))!;
    const outbox = fixture.app.get(OutboxService);
    const notify = outbox.notify.bind(outbox);
    vi.spyOn(outbox, 'notify').mockImplementationOnce(async (to, subject, text, session) => {
      await notify(to, subject, text, session);
      await fixture.database.collection('authentication_transactions').updateOne({ _id: before._id }, { $set: { expiresAt: new Date(0) } }, { session });
    });
    await flow.browser.request('get', flow.callback).expect(410);
    expect(await interaction(flow.uid)).toEqual(before);
    expect((await login(flow.state))?.status).toBe('exchanging');
    await noSignup();
  });

  it.each(['credential', 'session', 'interaction'] as const)('requires a new Google proof when the %s version changes before completion', async (version) => {
    const flow = await start();
    const response = await flow.browser.request('get', flow.callback).expect(303);
    const verified = (await login(flow.state))!;
    if (version === 'interaction') {
      await fixture.database.collection('authentication_transactions').updateOne({ _id: (await interaction(flow.uid))!._id }, { $inc: { version: 1 } });
    } else {
      const field = version === 'session' ? 'sessionVersion' : 'credentialVersion';
      await fixture.database.collection('users').updateOne({ _id: verified.userId }, { $inc: { [field]: 1 } });
    }
    await flow.browser.request('get', response.headers.location).expect(410);
    expect((await login(flow.state))?.status).toBe('consumed');
    expect((await interaction(flow.uid))?.stage).toBe('password');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_verified' })).toBe(0);
  });

  it('rolls back signup when the signed ID Token expires after staging the verified state', async () => {
    const db = fixture.database;
    const exp = Math.floor((await db.primaryTime()).getTime() / 1000) + 60;
    const flow = await start({ claims: { exp } });
    const pending = (await login(flow.state))!;
    const before = await interaction(flow.uid);
    expect(pending.expiresAt.getTime()).toBeGreaterThan(exp * 1000);
    await expectExpiryAtCommit(fixture, flow.browser.request('get', flow.callback), new Date(exp * 1000), (session) =>
      db.collection('google_login_transactions').findOne({ _id: pending._id, status: 'verified' }, { session, projection: { _id: 1 } }));
    await noSignup();
    expect(await interaction(flow.uid)).toEqual(before);
    expect((await login(flow.state))?.status).toBe('exchanging');
    await flow.browser.request('get', flow.callback).expect(410);
  });

  it('keeps the completion consumed if the signed proof expires after staging local sign-in', async () => {
    const db = fixture.database;
    const exp = Math.floor((await db.primaryTime()).getTime() / 1000) + 60;
    const flow = await start({ claims: { exp } });
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    const pending = (await interaction(flow.uid))!;
    expect(pending.expiresAt.getTime()).toBeGreaterThan(exp * 1000);
    await expectExpiryAtCommit(fixture, flow.browser.request('get', callback.headers.location), new Date(exp * 1000), (session) =>
      db.collection('authentication_transactions').findOne({ _id: pending._id, stage: 'consent' }, { session, projection: { _id: 1 } }));
    expect(await interaction(flow.uid)).toEqual(pending);
    expect((await login(flow.state))?.status).toBe('consumed');
    expect(await db.collection('audit_events').countDocuments({ action: 'authentication.google_verified' })).toBe(0);
    await flow.browser.request('get', callback.headers.location).expect(410);
  });

  it('checks the claimed Google proof deadline before committing the authenticated stage', async () => {
    const flow = await start();
    const callback = await flow.browser.request('get', flow.callback).expect(303);
    const pending = await interaction(flow.uid);
    const google = fixture.app.get(GoogleService);
    const consume = google.consumeCompletion.bind(google);
    vi.spyOn(google, 'consumeCompletion').mockImplementationOnce(async (...args) => {
      const proof = await consume(...args);
      // Simulate reaching the stage transition after the claimed proof's deadline.
      return { ...proof, expiresAt: new Date(0) };
    });
    await flow.browser.request('get', callback.headers.location).expect(409);
    expect(await interaction(flow.uid)).toEqual(pending);
    expect((await login(flow.state))?.status).toBe('consumed');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_verified' })).toBe(0);
  });

  it('retains consumed completion but rolls back authenticated stage when the success audit fails', async () => {
    const flow = await start(); const callback = await flow.browser.request('get', flow.callback).expect(303);
    const before = await interaction(flow.uid); const failure = failAudit('authentication.google_verified');
    try {
      const response = await flow.browser.request('get', callback.headers.location).expect(500);
      expect(response.text).not.toContain('Synthetic'); expect(await interaction(flow.uid)).toEqual(before);
      expect((await login(flow.state))?.status).toBe('consumed');
      expect((await flow.browser.context(flow.uid)).stage).toBe('password');
      await flow.browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(409);
      expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_verified' })).toBe(0);
    } finally { failure.mockRestore(); }
    await flow.browser.request('get', callback.headers.location).expect(410);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
  });
});
