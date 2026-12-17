import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Collection } from 'mongodb';
import type { AdapterPayload } from 'oidc-provider';
import type { OidcObject } from '../src/database/entities.js';
import type { ClientInput } from '../src/clients/clients.service.js';
import { InteractionsService } from '../src/interactions/interactions.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { MFA_ACR, ProviderService } from '../src/oidc/provider.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { createReplicaCluster } from './support/replica-cluster.js';
import { beginPortalLogin, preparePortalCallback } from './support/portal-flow.js';
import { parseSetCookie } from 'cookie';
import {
  ProtocolBrowser, authorization, authorizationCode, beginInteraction, callbackParameters, createPasswordIdentity,
  createProtocolClient, enrollExistingTotp, exchangeCode, requestInteraction, submitConsent, submitPassword, tokenRequest, verifiedIdentityToken,
} from './support/oidc-flow.js';

function latch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { release, promise };
}

describe('OIDC across two API processes sharing one replica set', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  beforeAll(async () => { cluster = await createReplicaCluster(); });
  beforeEach(async () => { await cluster.shared.reset(); });
  afterAll(async () => { await cluster?.close(); });

  async function offlineCode(shared = cluster.shared, tokenEndpointAuthMethod: ClientInput['tokenEndpointAuthMethod'] = 'client_secret_basic') {
    const client = await createProtocolClient(shared, { offline: true, tokenEndpointAuthMethod });
    const identity = await createPasswordIdentity(shared);
    const browser = new ProtocolBrowser(shared);
    const auth = authorization(shared, client, { scope: 'openid offline_access', prompt: 'consent' });
    const { uid, stage } = await beginInteraction(browser, auth);
    expect(stage).toBe('password');
    const password = await submitPassword(browser, uid, identity).expect(200);
    expect(password.body.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, uid), auth);
    const grantId = (await shared.app.get(ProviderService).provider.AuthorizationCode.find(code))?.grantId;
    if (!grantId) throw new Error('The authorization did not create a grant.');
    return { client, auth, code, grantId, browser, identity };
  }

  it.each(['approve', 'abort'] as const)('keeps only the first consent decision when the peer commits %s', async (winner) => {
    const { shared, owner } = cluster;
    const identity = await createPasswordIdentity(shared);
    const client = await createProtocolClient(shared);
    const browser = new ProtocolBrowser(shared);
    const auth = authorization(shared, client, { prompt: 'consent' });
    const { uid } = await beginInteraction(browser, auth);
    const password = await submitPassword(browser, uid, identity).expect(200);
    expect(password.body.stage).toBe('consent');

    const submit = (choice: 'approve' | 'abort', api: 'owner' | 'peer') => browser.request('post',
      choice === 'approve' ? `/interaction/${uid}/consent` : `/interaction/${uid}/abort`,
      choice === 'approve' ? { approve: true } : {},
    ).set('X-KSSO-Test-Replica', api).expect('X-KSSO-Test-Replica', api);
    // Both tabs pass the real browser and stage checks before either decision becomes final.
    const interactions = owner.app.get(InteractionsService);
    const readContext = interactions.context.bind(interactions);
    const read = latch();
    const resume = latch();
    const gate = vi.spyOn(interactions, 'context').mockImplementationOnce(async (...args) => {
      const context = await readContext(...args);
      read.release();
      await resume.promise;
      return context;
    });
    const loser = winner === 'approve' ? 'abort' : 'approve';
    const pending = submit(loser, 'owner').then((response) => response);
    let result;
    try {
      await Promise.race([read.promise, pending.then(() => { throw new Error('The first tab did not reach the consent screen.'); })]);
      result = await submit(winner, 'peer').expect(200);
    } finally {
      resume.release();
      gate.mockRestore();
      await pending.catch(() => undefined);
    }
    const rejected = await pending;
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('interaction_conflict');
    expect(rejected.body.redirectTo).toBeUndefined();
    const reload = await browser.request('get', `/interaction/${uid}/context`).set('X-KSSO-Test-Replica', 'owner').expect(410);
    expect(reload.body.error.code).toBe('invalid_action');
    const approved = winner === 'approve';
    const row = await shared.database.collection('authentication_transactions').findOne({
      uidDigest: shared.app.get(KeyringService).digest('interaction', uid),
    });
    expect(row?.stage).toBe(approved ? 'complete' : 'aborted');
    const events = await shared.database.collection('audit_events').find({
      actor: identity.user._id, target: client.clientId, action: { $in: ['authentication.completed', 'authentication.cancelled'] },
    }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: approved ? 'authentication.completed' : 'authentication.cancelled', requestId: result.headers['x-request-id'] });

    const callback = await browser.request('get', result.body.redirectTo).set('X-KSSO-Test-Replica', 'owner');
    const objects = shared.database.collection('oidc_objects');
    if (approved) {
      const code = authorizationCode(callback, auth);
      const tokens = await exchangeCode(owner, auth, code).expect(200);
      expect((await verifiedIdentityToken(owner, tokens.body.id_token, auth)).sub).toBe(identity.user.subject);
      expect(await objects.countDocuments({ kind: 'Grant', clientId: client.clientId })).toBe(1);
    } else {
      const params = callbackParameters(callback, auth);
      expect(params.get('error')).toBe('access_denied');
      expect(params.has('code')).toBe(false);
      expect(await objects.countDocuments({ kind: { $in: ['Grant', 'AuthorizationCode'] }, clientId: client.clientId })).toBe(0);
    }
  });

  it('resumes a saved SSO session and exchanges an outstanding code after replacing the issuer process', async () => {
    const { peer, owner } = cluster;
    const { client, auth, code, browser, identity } = await offlineCode(peer);
    await cluster.restartPeer();
    const tokens = await exchangeCode(peer, auth, code).expect(200);
    expect((await verifiedIdentityToken(owner, tokens.body.id_token, auth)).sub).toBe(identity.user.subject);
    const silent = authorization(peer, client, { prompt: 'none', scope: 'openid' });
    const nextCode = authorizationCode(await browser.request('get', silent.path), silent);
    const continued = await exchangeCode(owner, silent, nextCode).expect(200);
    expect((await verifiedIdentityToken(peer, continued.body.id_token, silent)).sub).toBe(identity.user.subject);
  }, 60000);

  it.each(['suspended', 'reactivated'] as const)('rejects pre-suspension credentials on the peer while the account is %s', async (state) => {
    const { peer, owner } = cluster;
    const identity = await createPasswordIdentity(peer);
    const secret = await enrollExistingTotp(peer, identity.user);
    const browser = new ProtocolBrowser(peer);
    const flow = await preparePortalCallback(peer, browser, identity, secret);
    await browser.request('get', flow.callback).expect(303);
    const portalSession = () => browser.request('get', '/api/v1/portal/session');

    const client = await createProtocolClient(peer, { offline: true });
    const auth = authorization(peer, client, { scope: 'openid offline_access', prompt: 'consent' });
    const consent = await beginInteraction(browser, auth);
    expect(consent.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, consent.uid), auth);
    const tokens = await exchangeCode(peer, auth, code).expect(200);
    const accessToken: string = tokens.body.access_token;
    const refreshToken: string = tokens.body.refresh_token;
    const inspectRefresh = () => tokenRequest(peer, client, {
      token: refreshToken, token_type_hint: 'refresh_token',
    }, '/oidc/token/introspection');
    expect((await inspectRefresh().expect(200)).body.active).toBe(true);
    await peer.request('get', '/oidc/me').set('Authorization', `Bearer ${accessToken}`).expect(200);
    const outstanding = authorization(peer, client, { prompt: 'none', scope: 'openid' });
    const outstandingCode = authorizationCode(await browser.request('get', outstanding.path), outstanding);

    expect((await portalSession().expect(200)).body.user.id).toBe(identity.user._id);

    const admin = await owner.createActor({ roles: ['security_admin'] });
    const statusPath = `/api/v1/internal/users/${identity.user._id}/status`;
    await owner.request('patch', statusPath, admin).send({ status: 'suspended' }).expect(204);
    if (state === 'reactivated') await owner.request('patch', statusPath, admin).send({ status: 'active' }).expect(204);

    const silent = authorization(peer, client, { prompt: 'none', scope: 'openid' });
    const params = callbackParameters(await browser.request('get', silent.path), silent);
    expect(params.get('error')).toBe('login_required');
    expect(params.has('code')).toBe(false);
    expect((await exchangeCode(peer, outstanding, outstandingCode).expect(400)).body.error).toBe('invalid_grant');
    expect((await inspectRefresh().expect(200)).body).toEqual({ active: false });
    const rotated = await tokenRequest(peer, client, { grant_type: 'refresh_token', refresh_token: refreshToken }).expect(400);
    expect(rotated.body.error).toBe('invalid_grant');
    await peer.request('get', '/oidc/me').set('Authorization', `Bearer ${accessToken}`).expect(401);
    await portalSession().expect(401);

    if (state === 'reactivated') {
      const fresh = new ProtocolBrowser(peer);
      const login = await preparePortalCallback(peer, fresh, identity, secret, { otpOffsetMs: 30000 });
      await fresh.request('get', login.callback).expect(303);
      expect((await fresh.request('get', '/api/v1/portal/session').expect(200)).body.user.id).toBe(identity.user._id);
    }
  }, 60000);

  it('reports the earlier encrypted grant expiry for both access and refresh tokens', async () => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code, grantId } = await offlineCode(owner);
    const tokens = await exchangeCode(owner, auth, code).expect(200);
    const rows = shared.database.collection('oidc_objects');
    const keys = shared.app.get(KeyringService);
    const row = await rows.findOne({ kind: 'Grant', idDigest: keys.digest('oidc:Grant', grantId) });
    if (!row?.expiresAt) throw new Error('Missing grant deadline in the introspection fixture.');
    const purpose = `oidc:Grant:${row._id}`;
    const payload = keys.open<Record<string, unknown>>(row.payload, purpose);
    const now = Math.floor((await shared.database.primaryTime()).getTime() / 1000);
    const exp = now + 60;
    expect(row.expiresAt.getTime()).toBeGreaterThan(exp * 1000);
    const setExpiry = (value: number) => rows.updateOne({ _id: row._id }, { $set: { payload: keys.seal({ ...payload, exp: value }, purpose) } });
    const inspect = (hint: 'access_token' | 'refresh_token') => tokenRequest(peer, client, {
      token: tokens.body[hint], token_type_hint: hint,
    }, '/oidc/token/introspection').expect(200);
    await setExpiry(exp);
    for (const hint of ['access_token', 'refresh_token'] as const) {
      expect((await inspect(hint)).body).toMatchObject({ active: true, exp });
    }
    await setExpiry(now - 1);
    for (const hint of ['access_token', 'refresh_token'] as const) {
      expect((await inspect(hint)).body).toEqual({ active: false });
    }
  });

  it.each(['family deadline', 'legacy expiry'] as const)('carries the %s across replicas with different refresh policies', async (source) => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code } = await offlineCode(owner);
    const keys = shared.app.get(KeyringService);
    const rows = shared.database.collection('oidc_objects');
    const filter = (token: string) => ({ kind: 'RefreshToken', idDigest: keys.digest('oidc:RefreshToken', token) });
    await cluster.restartPeer({ refreshLimits: { KSSO_REFRESH_IDLE_SECONDS: 300, KSSO_REFRESH_ABSOLUTE_SECONDS: 600 } });
    try {
      const original = await exchangeCode(peer, auth, code).expect(200);
      const originalToken = original.body.refresh_token;
      const stored = await rows.findOne(filter(originalToken));
      if (!stored?.expiresAt || !stored.purgeAt) throw new Error('The issued refresh token is missing its deadlines.');
      expect(stored.expiresAt.getTime()).toBeLessThan(stored.purgeAt.getTime());
      const deadline = source === 'legacy expiry' ? stored.expiresAt : stored.purgeAt;
      if (source === 'legacy expiry') await rows.updateOne({ _id: stored._id }, { $unset: { purgeAt: '' } });

      const rotate = (replica: typeof owner, token: string) => tokenRequest(replica, client, { grant_type: 'refresh_token', refresh_token: token });
      const next = await rotate(owner, originalToken).expect(200);
      expect(await rows.findOne(filter(next.body.refresh_token))).toMatchObject({ expiresAt: deadline, purgeAt: deadline });
      const introspection = await tokenRequest(peer, client, { token: next.body.refresh_token, token_type_hint: 'refresh_token' }, '/oidc/token/introspection').expect(200);
      expect(introspection.body).toMatchObject({ active: true, exp: Math.floor(deadline.getTime() / 1000) });

      const third = await rotate(peer, next.body.refresh_token).expect(200);
      expect((await rows.findOne(filter(third.body.refresh_token)))?.purgeAt).toEqual(deadline);
      expect((await rotate(owner, originalToken).expect(400)).body.error).toBe('invalid_grant');
      expect((await rotate(peer, third.body.refresh_token).expect(400)).body.error).toBe('invalid_grant');
    } finally { await cluster.restartPeer(); }
  }, 60000);

  it('honors the original replay window on a replica that now issues shorter-lived tokens', async () => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code } = await offlineCode(owner);
    const original = await exchangeCode(owner, auth, code).expect(200);
    const token = original.body.refresh_token;
    const keys = shared.app.get(KeyringService);
    const rows = shared.database.collection('oidc_objects');
    const row = await rows.findOne({ kind: 'RefreshToken', idDigest: keys.digest('oidc:RefreshToken', token) });
    if (!row) throw new Error('The original refresh token was not stored.');
    const binding = `oidc:RefreshToken:${row._id}`;
    const payload = keys.open<AdapterPayload>(row.payload, binding);
    const iiat = Math.floor((await shared.database.primaryTime()).getTime() / 1000) - 3600;
    await rows.updateOne({ _id: row._id }, { $set: {
      payload: keys.seal({ ...payload, iat: iiat, iiat }, binding),
      purgeAt: new Date((iiat + owner.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS')) * 1000),
    } });
    const exchange = { grant_type: 'refresh_token', refresh_token: token };
    const child = await tokenRequest(owner, client, exchange).expect(200);
    await cluster.restartPeer({ refreshLimits: { KSSO_REFRESH_IDLE_SECONDS: 300, KSSO_REFRESH_ABSOLUTE_SECONDS: 600 } });
    try {
      expect((await tokenRequest(peer, client, exchange).expect(400)).body.error).toBe('invalid_grant');
      const denied = await tokenRequest(owner, client, { grant_type: 'refresh_token', refresh_token: child.body.refresh_token }).expect(400);
      expect(denied.body.error).toBe('invalid_grant');
      expect(await shared.database.collection('revoked_grants').countDocuments({ reason: 'refresh_reuse' })).toBe(1);
    } finally { await cluster.restartPeer(); }
  }, 60000);

  it('renews the same browser on another API while preserving the deadlines of in-flight logins', async () => {
    const { shared } = cluster;
    const browser = new ProtocolBrowser(shared);
    const identity = await createPasswordIdentity(shared);
    const refresh = async (replica: 'owner' | 'peer') => {
      const response = await browser.request('get', '/api/v1/security/csrf').set('X-KSSO-Test-Replica', replica).expect(200);
      expect(response.headers['x-ksso-test-replica']).toBe(replica);
      const headers: unknown = response.headers['set-cookie'];
      const cookie = Array.isArray(headers) ? headers.map((header: string) => parseSetCookie(header))
        .find((item) => item.name === shared.settings.cookie('browser')) : undefined;
      if (!cookie?.value || !cookie.maxAge) throw new Error('Missing browser cookie or lifetime.');
      expect(cookie.maxAge).toBeGreaterThan(0);
      expect(cookie.maxAge).toBeLessThanOrEqual(86400);
      return { value: cookie.value, csrf: response.body.csrfToken };
    };
    const original = await refresh('owner');
    const bindings = shared.database.collection('browser_bindings');
    const keys = shared.app.get(KeyringService);
    const match = { digest: keys.digest('browser', original.value) };
    const now = (await shared.database.primaryTime()).getTime();
    const short = new Date(now + 90000);
    await bindings.updateOne(match, { $set: { expiresAt: short, purgeAt: short } });
    const flow = await beginPortalLogin(shared, browser);
    const interactions = shared.database.collection('authentication_transactions');
    const initial = await interactions.findOne({ browserDigest: match.digest });
    if (!initial) throw new Error('Portal authorization did not create an interaction.');
    expect(initial).toMatchObject({ expiresAt: short, purgeAt: short });
    // A transaction created before browser deadline capping can still be in flight.
    const legacyDeadline = new Date(short.getTime() + 300000);
    await interactions.updateOne({ _id: initial._id }, { $set: { expiresAt: legacyDeadline, purgeAt: legacyDeadline } });
    await browser.request('get', `/interaction/${flow.uid}/context`).set('X-KSSO-Test-Replica', 'peer').expect(200);
    expect(await refresh('peer')).toEqual(original);
    const renewed = await bindings.findOne(match);
    expect(renewed?.expiresAt.getTime()).toBeGreaterThanOrEqual(now + 86400000);
    expect(renewed?.purgeAt).toEqual(renewed?.expiresAt);
    expect(await shared.database.collection('portal_login_transactions').findOne({ digest: keys.digest('portal-state', flow.state) }))
      .toMatchObject({ expiresAt: short, purgeAt: short });
    expect(await interactions.findOne({ _id: initial._id })).toMatchObject({ expiresAt: short, purgeAt: short });
    await submitPassword(browser, flow.uid, identity).set('X-CSRF-Token', original.csrf).set('X-KSSO-Test-Replica', 'owner').expect(200);

    // Retain the expired record past its logical deadline, as the TTL monitor can.
    await bindings.updateOne(match, { $set: { expiresAt: new Date(0) } });
    const replacement = await refresh('peer');
    expect(replacement.value).not.toBe(original.value);
    expect(replacement.csrf).not.toBe(original.csrf);
    expect((await bindings.findOne(match))?.expiresAt).toEqual(new Date(0));
    await browser.request('get', `/interaction/${flow.uid}/context`).set('X-KSSO-Test-Replica', 'owner').expect(410);
  });

  it('issues only the winning browser binding when two first page loads arrive together', async () => {
    const { shared } = cluster;
    const client = await createProtocolClient(shared);
    const browser = new ProtocolBrowser(shared);
    const uid = await requestInteraction(browser, authorization(shared, client));
    const path = `/interaction/${uid}/context`;
    const replies = await Promise.all(['owner', 'peer'].map((replica) =>
      browser.request('get', path).set('X-KSSO-Test-Replica', replica)));
    expect(replies.map((reply) => reply.status).sort()).toEqual([200, 410]);
    const name = shared.settings.cookie('browser') + '=';
    for (const reply of replies) {
      const cookies: unknown = reply.headers['set-cookie'];
      const bindings = Array.isArray(cookies) ? cookies.filter((cookie: string) => cookie.startsWith(name)) : [];
      expect(bindings).toHaveLength(reply.status === 200 ? 1 : 0);
    }
    expect((await browser.context(uid)).stage).toBe('password');
    expect(await shared.database.collection('authentication_transactions').countDocuments({})).toBe(1);
  });

  it('shares the five password slots after a peer exits immediately after its reservation commits', async () => {
    const { shared } = cluster;
    const identity = await createPasswordIdentity(shared);
    const client = await createProtocolClient(shared);
    const browser = new ProtocolBrowser(shared);
    const { uid } = await beginInteraction(browser, authorization(shared, client));
    const attempt = (replica: 'owner' | 'peer', password: string) =>
      submitPassword(browser, uid, { ...identity, password }).set('X-KSSO-Test-Replica', replica);
    const tracker = shared.app.get(KeyringService).digest('rate:login-pair', identity.user.emailNormalized + '\0' + '127.0.0.1');
    const buckets = shared.database.collection('rate_limit_buckets');
    const audits = shared.database.collection('audit_events');
    const counts = new Map<number, number>();
    await cluster.restartPeer({ interruptAfter: 'password-reservation' });
    try {
      await attempt('peer', identity.password).expect(502);
      expect(await cluster.peerExitCode()).toBe(73);
      const first = await buckets.findOne({ tracker });
      if (!first) throw new Error('Expected a durable reservation after process exit.');
      expect(first.count).toBe(1);
      counts.set(first.window, first.count);
      expect(await audits.countDocuments({ action: { $in: ['authentication.password_failed', 'authentication.password_verified'] } })).toBe(0);
    } finally { await cluster.restartPeer(); }

    let failures = 0;
    const denied = new Set<string>();
    // Twelve alternating requests exhaust both processes even if a real window rolls over.
    for (let index = 0; index < 12 && denied.size < 2; index++) {
      const replica = index % 2 === 0 ? 'owner' : 'peer';
      const response = await attempt(replica, 'incorrect').expect('X-KSSO-Test-Replica', replica);
      if (response.status === 401) {
        expect(response.body.error.code).toBe('invalid_credentials');
        failures++;
      } else {
        expect(response.status).toBe(429);
        expect(response.body.error.code).toBe('rate_limited');
        expect(Number(response.headers['retry-after'])).toBeGreaterThanOrEqual(1);
        expect(Number(response.headers['retry-after'])).toBeLessThanOrEqual(900);
        denied.add(replica);
      }
      // Keep previous counts if MongoDB removes an elapsed window between reads.
      for (const bucket of await buckets.find({ tracker }).toArray()) {
        expect(bucket.count).toBeLessThanOrEqual(5);
        counts.set(bucket.window, bucket.count);
      }
    }
    expect(denied).toEqual(new Set(['owner', 'peer']));
    expect([...counts.values()]).toContain(5);
    expect([...counts.values()].reduce((total, count) => total + count, 0)).toBe(1 + failures);
    expect(await audits.countDocuments({ action: 'authentication.password_failed' })).toBe(failures);
    expect((await browser.context(uid)).stage).toBe('password');
  }, 120000);

  it('finishes an outstanding portal login and preserves its session and counters across two replacements', async () => {
    const { peer } = cluster;
    const identity = await createPasswordIdentity(peer);
    const userId = identity.user._id;
    const secret = await enrollExistingTotp(peer, identity.user);
    const browser = new ProtocolBrowser(peer);
    const flow = await preparePortalCallback(peer, browser, identity, secret, { destination: 'internal' });
    const db = peer.database;
    const keys = peer.app.get(KeyringService);
    const factor = () => db.collection('mfa_factors').findOne({ userId, status: 'active' });
    const tracker = keys.digest('rate:login-account', identity.user.emailNormalized);
    const lastBucket = () => db.collection('rate_limit_buckets').findOne({ tracker }, { sort: { window: -1 } });
    const before = await factor();
    const bucket = await lastBucket();
    if (!before || !bucket) throw new Error('The initial password and TOTP checks did not record their counters.');
    expect(bucket.count).toBe(1);
    const jwks = (await peer.request('get', '/oidc/jwks').expect(200)).body;

    await cluster.restartPeer();
    const callback = await browser.request('get', flow.callback).expect(303);
    expect(callback.headers.location).toBe('/internal');
    const session = await db.collection('portal_sessions').findOne({ userId });
    if (!session) throw new Error('The replacement did not create a portal session.');
    expect(session.grantIds).toHaveLength(1);
    expect(session.tokens?.v).toBe(1);
    const first = await browser.request('get', '/api/v1/portal/session').expect(200);
    expect(first.body).toMatchObject({ user: { id: userId }, kind: 'full', assurance: { acr: MFA_ACR, amr: ['pwd', 'otp', 'mfa'] } });

    await cluster.restartPeer();
    expect((await peer.request('get', '/oidc/jwks').expect(200)).body).toEqual(jwks);
    const resumed = await browser.request('get', '/api/v1/portal/session').expect(200);
    expect(resumed.body).toEqual(first.body);
    expect(await factor()).toEqual(before);
    const stepUp = await preparePortalCallback(peer, browser, identity, secret, { stepUp: true, otpOffsetMs: 30000 });
    await browser.request('get', stepUp.callback).expect(303);
    expect((await factor())?.lastAcceptedStep).toBeGreaterThan(before.lastAcceptedStep);
    const charged = await lastBucket();
    if (!charged) throw new Error('The replacement did not record the password attempt.');
    if (charged.window === bucket.window) {
      expect(charged._id).toBe(bucket._id);
      expect(charged.count).toBe(2);
    } else {
      expect(charged.window).toBeGreaterThan(bucket.window);
      expect(charged.count).toBe(1);
    }
    expect((await db.collection('portal_sessions').findOne({ _id: session._id }))?.revokedAt).toBeInstanceOf(Date);
    expect(await db.collection('portal_sessions').countDocuments({ userId, revokedAt: { $exists: false } })).toBe(1);
    await browser.request('get', '/api/v1/portal/session').expect(200);
  }, 90000);

  it.each(['AuthorizationCode', 'RefreshToken'] as const)('retains a consumed %s when the serving process exits before replying', async (kind) => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code, grantId } = await offlineCode();
    const credential: string = kind === 'AuthorizationCode' ? code : (await exchangeCode(owner, auth, code).expect(200)).body.refresh_token;
    expect(typeof credential).toBe('string');
    const exchange = (replica: typeof owner) => kind === 'AuthorizationCode'
      ? exchangeCode(replica, auth, credential)
      : tokenRequest(replica, client, { grant_type: 'refresh_token', refresh_token: credential });
    const keys = shared.app.get(KeyringService);
    const objects = shared.database.collection('oidc_objects');
    const family = { grantIdDigest: keys.digest('grant', grantId), kind: { $in: ['AccessToken', 'RefreshToken'] } };
    const before = await objects.find(family, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray();
    await cluster.restartPeer({ interruptAfter: kind });
    try {
      // This request loses its upstream socket before any API response headers.
      await exchange(shared).set('X-KSSO-Test-Replica', 'peer').expect(502);
      expect(await cluster.peerExitCode()).toBe(73);
      const spent = await objects.findOne({ kind, idDigest: keys.digest(`oidc:${kind}`, credential) });
      expect(typeof spent?.consumedAt).toBe('number');
      expect(await objects.find(family, { projection: { _id: 1 } }).sort({ _id: 1 }).toArray()).toEqual(before);
      expect(await shared.database.collection('revoked_grants').countDocuments({ grantIdDigest: family.grantIdDigest })).toBe(0);
      const retry = await exchange(owner).expect(400);
      expect(retry.body.error).toBe('invalid_grant');
      expect(retry.body.access_token).toBeUndefined();
      expect(await shared.database.collection('revoked_grants').countDocuments({ grantIdDigest: family.grantIdDigest })).toBe(1);
    } finally {
      await cluster.restartPeer();
    }
    const restarted = await exchange(peer).expect(400);
    expect(restarted.body.error).toBe('invalid_grant');
    expect(await shared.database.collection('audit_events').countDocuments({ action: 'oidc.grant_revoked', 'metadata.clientId': client.clientId })).toBe(1);
  }, 90000);

  it.each(['AuthorizationCode', 'RefreshToken'] as const)('serializes competing %s exchanges and rejects the winning credentials after reuse', async (kind) => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code, grantId } = await offlineCode();
    const credential: string = kind === 'AuthorizationCode' ? code : (await exchangeCode(owner, auth, code).expect(200)).body.refresh_token;
    expect(typeof credential).toBe('string');
    const exchange = (replica: typeof owner) => kind === 'AuthorizationCode'
      ? exchangeCode(replica, auth, credential)
      : tokenRequest(replica, client, { grant_type: 'refresh_token', refresh_token: credential });

    const adapter = shared.app.get(MongoAdapterService);
    const consume = adapter.consume.bind(adapter);
    const entered = latch();
    const resume = latch();
    // Both providers must have validated the same credential before the winner commits.
    const gate = vi.spyOn(adapter, 'consume').mockImplementation(async (model, id) => {
      if (model === kind && id === credential) { entered.release(); await resume.promise; }
      return consume(model, id);
    });
    const pending = exchange(owner).expect(400).then((response) => response);
    let winner;
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('The owner finished before consumption.'); })]);
      winner = await exchange(peer).expect(200);
    } finally {
      resume.release();
      gate.mockRestore();
      await pending.catch(() => undefined);
    }
    const loser = await pending;
    expect(loser.status).toBe(400);
    expect(loser.body.error).toBe('invalid_grant');
    expect(loser.body.access_token).toBeUndefined();
    expect(loser.body.refresh_token).toBeUndefined();
    expect(typeof winner.body.access_token).toBe('string');
    expect(typeof winner.body.refresh_token).toBe('string');
    const keys = shared.app.get(KeyringService);
    const consumed = await shared.database.collection('oidc_objects').findOne({ kind, idDigest: keys.digest(`oidc:${kind}`, credential) });
    expect(typeof consumed?.consumedAt).toBe('number');
    expect(await shared.database.collection('revoked_grants').countDocuments({ grantIdDigest: keys.digest('grant', grantId) })).toBe(1);
    expect(await shared.database.collection('audit_events').countDocuments({
      action: 'oidc.grant_revoked', requestId: loser.headers['x-request-id'], 'metadata.clientId': client.clientId,
    })).toBe(1);
    for (const replica of [owner, peer]) {
      const introspection = await tokenRequest(replica, client, { token: winner.body.access_token }, '/oidc/token/introspection').expect(200);
      expect(introspection.body).toEqual({ active: false });
      await replica.request('get', '/oidc/me').set('Authorization', `Bearer ${winner.body.access_token}`).expect(401);
      const repeated = await exchange(replica).expect(400);
      expect(repeated.body.error).toBe('invalid_grant');
      const next = await tokenRequest(replica, client, { grant_type: 'refresh_token', refresh_token: winner.body.refresh_token }).expect(400);
      expect(next.body.error).toBe('invalid_grant');
    }
  });

  it.each(['grant revocation', 'secret rotation', 'account suspension'] as const)('rolls back an access-token write when the other process commits %s first', async (change) => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code, grantId, identity } = await offlineCode();
    const admin = change === 'grant revocation' ? undefined : await shared.createActor({ roles: ['security_admin'] });
    let currentClient = client;
    const first = await exchangeCode(peer, auth, code).expect(200);
    const refresh = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
    const keys = shared.app.get(KeyringService);
    const digest = keys.digest('grant', grantId);
    const objects = shared.database.collection('oidc_objects');
    // Database.collection() obtains a fresh driver collection handle on each call.
    // Gate just this grant's insert in the owner's driver, after the adapter checks.
    const prototype = Object.getPrototypeOf(objects) as Collection<OidcObject>;
    const insert = prototype.insertOne;
    const entered = latch();
    const resume = latch();
    let rowId: string | undefined;
    let token: string | undefined;
    const gate = vi.spyOn(prototype, 'insertOne').mockImplementation(async function (this: Collection<OidcObject>, document, options) {
      if (this.namespace === objects.namespace && document.kind === 'AccessToken' && document.grantIdDigest === digest) {
        rowId = document._id;
        token = keys.open<AdapterPayload>(document.payload, `oidc:AccessToken:${document._id}`).jti;
        entered.release();
        await resume.promise;
      }
      return insert.call(this, document, options);
    });
    const pending = tokenRequest(owner, client, refresh).expect(400).then((response) => response);
    try {
      await Promise.race([entered.promise, pending.then(() => { throw new Error('The owner finished before persisting the access token.'); })]);
      if (change === 'grant revocation') {
        const reuse = await tokenRequest(peer, client, refresh).expect(400);
        expect(reuse.body.error).toBe('invalid_grant');
        expect(await shared.database.collection('revoked_grants').countDocuments({ grantIdDigest: digest })).toBe(1);
      } else if (change === 'secret rotation') {
        const rotation = await peer.request('post', `/api/v1/internal/clients/${client.clientId}/secret`, admin).send({}).expect(200);
        currentClient = { ...client, secret: rotation.body.clientSecret };
      } else {
        await peer.request('patch', `/api/v1/internal/users/${identity.user._id}/status`, admin).send({ status: 'suspended' }).expect(204);
      }
    } finally {
      resume.release();
      gate.mockRestore();
      await pending.catch(() => undefined);
    }
    const result = await pending;
    expect(result.body.error).toBe('invalid_grant');
    expect(result.body.access_token).toBeUndefined();
    expect(result.body.refresh_token).toBeUndefined();
    expect(result.body.id_token).toBeUndefined();
    if (!rowId || !token) throw new Error('Expected an attempted access-token insert.');
    expect(await objects.findOne({ _id: rowId })).toBeNull();
    for (const replica of [owner, peer]) {
      const inspect = await tokenRequest(replica, currentClient, { token }, '/oidc/token/introspection').expect(200);
      expect(inspect.body).toEqual({ active: false });
      await replica.request('get', '/oidc/me').set('Authorization', `Bearer ${token}`).expect(401);
    }
  });

  it.each(['AuthorizationCode', 'RefreshToken'] as const)('rolls back %s consumption when the client is disabled during exchange', async (kind) => {
    const { shared, owner, peer } = cluster;
    const { client, auth, code, grantId } = await offlineCode();
    const raw: string = kind === 'AuthorizationCode' ? code : (await exchangeCode(peer, auth, code).expect(200)).body.refresh_token;
    const admin = await shared.createActor({ roles: ['client_admin'] });
    const objects = shared.database.collection('oidc_objects');
    const keys = shared.app.get(KeyringService);
    const original = await objects.findOne({ kind, idDigest: keys.digest(`oidc:${kind}`, raw) });
    if (!original || original.consumedAt !== undefined) throw new Error('Expected a live, unused grant credential.');
    const children = { grantIdDigest: keys.digest('grant', grantId), kind: { $in: ['AccessToken', 'RefreshToken'] } };
    const count = await objects.countDocuments(children);
    const adapter = shared.app.get(MongoAdapterService);
    const consume = adapter.consume.bind(adapter);
    const db = shared.database;
    const transact = db.transaction.bind(db);
    let disabled = false;
    const hook = vi.spyOn(adapter, 'consume').mockImplementationOnce(async (model, id) => {
      expect([model, id]).toEqual([kind, raw]);
      const overlap = vi.spyOn(db, 'transaction').mockImplementationOnce((work) => transact(async (session) => {
        if (!disabled) {
          // Establish the consumer's snapshot before the peer commits the policy change.
          const policy = await db.collection('client_policies').findOne({ clientId: client.clientId, status: 'active', version: original.clientVersion }, { session });
          if (!policy) throw new Error('Expected the policy that issued the credential.');
          await peer.request('patch', `/api/v1/internal/clients/${client.clientId}/status`, admin).send({ status: 'disabled' }).expect(204);
          disabled = true;
        }
        return work(session);
      }));
      try { await consume(model, id); } finally { overlap.mockRestore(); }
    });
    try {
      const exchange = kind === 'AuthorizationCode' ? exchangeCode(owner, auth, code) : tokenRequest(owner, client, { grant_type: 'refresh_token', refresh_token: raw });
      const denied = await exchange.expect(400);
      expect(denied.body.error).toBe('invalid_grant');
      expect(denied.body.access_token).toBeUndefined();
      expect(denied.body.refresh_token).toBeUndefined();
      expect(denied.body.id_token).toBeUndefined();
    } finally { hook.mockRestore(); }
    expect(disabled).toBe(true);
    expect(await objects.findOne({ _id: original._id })).toEqual(original);
    expect(await objects.countDocuments(children)).toBe(count);
    expect(await shared.database.collection('revoked_grants').countDocuments({ grantIdDigest: children.grantIdDigest })).toBe(0);
  });

  it('accepts registered form credentials through exchange, introspection and revocation across replicas', async () => {
    const { owner, peer } = cluster;
    const { client, auth, code } = await offlineCode(owner, 'client_secret_post');
    const tokens = await exchangeCode(peer, auth, code).expect(200);
    expect(typeof tokens.body.access_token).toBe('string');
    const body = { token: tokens.body.access_token };
    const inspect = '/oidc/token/introspection';
    expect((await tokenRequest(owner, client, body, inspect).expect(200)).body).toMatchObject({ active: true, client_id: client.clientId });
    await tokenRequest(peer, client, body, '/oidc/token/revocation').expect(200);
    expect((await tokenRequest(owner, client, body, inspect).expect(200)).body).toEqual({ active: false });
  });

  it('enforces client authentication, secret rotation and client status on both warm providers', async () => {
    const { owner, peer } = cluster;
    const { client, auth, code } = await offlineCode();
    const tokens = await exchangeCode(peer, auth, code).expect(200);
    const request = { token: tokens.body.access_token };
    const path = '/oidc/token/introspection';
    const clientPath = `/api/v1/internal/clients/${client.clientId}`;
    const admin = await owner.createActor({ roles: ['client_admin'] });
    // Retrying the active state must leave this already issued token usable.
    await peer.request('patch', `${clientPath}/status`, admin).send({ status: 'active' }).expect(204);
    for (const replica of [peer, owner]) {
      expect((await tokenRequest(replica, client, request, path).expect(200)).body.active).toBe(true);
      await tokenRequest(replica, { ...client, clientId: 'unregistered-replica-fixture' }, request, path).expect(401);
      await replica.request('post', path).type('form').send({ ...request, client_id: client.clientId, client_secret: client.secret }).expect(401);
    }
    const rotated = await owner.request('post', `${clientPath}/secret`, admin).send({}).expect(200);
    expect(typeof rotated.body.clientSecret).toBe('string');
    const current = { ...client, secret: rotated.body.clientSecret };
    for (const replica of [peer, owner]) {
      await tokenRequest(replica, client, request, path).expect(401);
      expect((await tokenRequest(replica, current, request, path).expect(200)).body).toEqual({ active: false });
    }
    const policies = owner.database.collection('client_policies');
    const beforeDisable = await policies.findOne({ clientId: client.clientId });
    expect(beforeDisable).toBeTruthy();
    for (const replica of [peer, owner]) {
      await replica.request('patch', `${clientPath}/status`, admin).send({ status: 'disabled' }).expect(204);
    }
    expect((await policies.findOne({ clientId: client.clientId }))?.version).toBe(beforeDisable!.version + 1);
    expect(await owner.database.collection('audit_events').countDocuments({ action: 'client.disabled', target: client.clientId })).toBe(1);
    for (const replica of [owner, peer]) await tokenRequest(replica, current, request, path).expect(401);
    await owner.request('patch', `${clientPath}/status`, admin).send({ status: 'active' }).expect(204);
    for (const replica of [peer, owner]) {
      expect((await tokenRequest(replica, current, request, path).expect(200)).body).toEqual({ active: false });
    }
  });
});
