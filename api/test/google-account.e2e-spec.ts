import { randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { GOOGLE_AMR, GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { expectExpiryAtCommit } from './support/commit-deadline.js';
import { createGoogleSigningMaterial, routeGoogleFetch, type GoogleIdentity, type GoogleResponseOptions, type GoogleTransport } from './support/google-flow.js';
import { createHttpFixture, type HttpActor, type HttpFixture } from './support/http-fixture.js';
import {
  ProtocolBrowser, authorization, authorizationCode, beginInteraction, createProtocolClient,
  exchangeCode, submitConsent, submitPassword, verifiedIdentityToken,
} from './support/oidc-flow.js';

describe('explicit Google account linking and unlink protection', () => {
  let fixture: HttpFixture;
  let signing: ReturnType<typeof createGoogleSigningMaterial>;
  let transport: GoogleTransport;
  let actor: HttpActor;
  beforeAll(async () => { fixture = await createHttpFixture({ google: true, googleSignup: true }); signing = createGoogleSigningMaterial(); });
  beforeEach(async () => { await fixture.reset(); transport = routeGoogleFetch(fixture, signing); actor = await fixture.createActor(); });
  afterEach(() => { transport?.restore(); });
  afterAll(async () => { await fixture?.close(); });

  const identity = (): GoogleIdentity => ({ sub: randomUUID(), email: `${randomUUID()}@example.test`, name: 'Synthetic linked account' });
  async function seedLink(userId = actor.user._id, google = identity()) {
    const mapping = { _id: randomUUID(), issuer: GOOGLE_ISSUER, subject: google.sub, userId, manifestId: 'fixture', createdAt: new Date() };
    await fixture.database.collection('external_identities').insertOne(mapping);
    return { google, mapping };
  }
  async function seedPassword() {
    const password = randomBytes(32).toString('base64url');
    const hash = await fixture.app.get(PasswordService).hash(password);
    await fixture.database.collection('password_credentials').insertOne({ _id: randomUUID(), userId: actor.user._id, hash, changedAt: new Date() });
    return password;
  }
  async function start(google = identity(), claims?: GoogleResponseOptions['claims']) {
    const response = await fixture.request('post', '/api/v1/me/identities/google', actor).send({}).expect(200);
    const remote = transport.authorize(response.body.redirectTo, { identity: google, claims });
    const stored = await fixture.database.collection('google_login_transactions').findOne({ digest: fixture.app.get(KeyringService).digest('google-state', remote.state) });
    if (!stored) throw new Error('The Google link fixture did not create a transaction.');
    return { ...remote, stored };
  }
  function callback(url: string) {
    const local = new URL(url);
    return fixture.request('get', `${local.pathname}${local.search}`, actor).redirects(0);
  }
  async function unchangedFactors() {
    const user = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    expect(user?.credentialVersion).toBe(actor.user.credentialVersion); expect(user?.sessionVersion).toBe(actor.user.sessionVersion);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: actor.user._id, destroyedAt: { $exists: true } })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: { $in: ['account.factor_changed', 'account.google_linked', 'account.google_unlinked'] } })).toBe(0);
  }
  async function changedFactors(action: string) {
    const user = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    expect(user?.credentialVersion).toBe(actor.user.credentialVersion + 1); expect(user?.sessionVersion).toBe(actor.user.sessionVersion + 1);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeInstanceOf(Date);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: actor.user._id, destroyedAt: { $exists: false } })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action, actor: actor.user._id })).toBe(1);
    await fixture.request('get', '/api/v1/me/identities', actor).expect(401);
  }
  function failEffect(effect: 'audit' | 'notification', action: string) {
    if (effect === 'notification') return vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic Google notification failure'));
    const audit = fixture.app.get(AuditService); const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      if (event.action === action) throw new Error('Synthetic Google audit failure');
      return original(event, session);
    });
  }

  it('returns a cancelled link to account security and keeps the portal session usable', async () => {
    const flow = await start();
    const url = new URL(flow.callback);
    url.searchParams.delete('code');
    url.searchParams.set('error', 'access_denied');
    const callsBefore = transport.calls.length;
    await callback(url.href).expect(303).expect('Location', '/account/security');
    await callback(flow.callback).expect(410);
    expect(transport.calls).toHaveLength(callsBefore);
    const account = await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
    expect(account.body.google.linked).toBe(false);
    await unchangedFactors();
    const audit = await fixture.database.collection('audit_events').findOne({ action: 'authentication.google_failed', actor: actor.user._id });
    expect(audit?.metadata).toEqual({ reason: 'access_denied', method: 'link' });
  });

  it('links a verified subject only after explicit fresh-account authorization and revokes prior sessions', async () => {
    const before = await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
    expect(before.body).toEqual({ google: { linked: false }, hasPassword: false });
    const flow = await start();
    const response = await callback(flow.callback).expect(303);
    expect(response.headers.location).toBe('/account/security?google=linked');
    expect(await fixture.database.collection('external_identities').findOne({ userId: actor.user._id })).toMatchObject({
      issuer: GOOGLE_ISSUER, subject: flow.identity.sub, manifestId: 'google-explicit-link',
    });
    expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.email).toBe(actor.user.email);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(1);
    expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('consumed');
    await changedFactors('account.google_linked');
    await callback(flow.callback).expect(410);
  });

  it.each(['owned-by-other', 'different-existing-link'] as const)('rejects %s without changing ownership or revoking the local account', async (fault) => {
    const other = await fixture.createActor();
    const seeded = await seedLink(fault === 'owned-by-other' ? other.user._id : actor.user._id);
    const flow = await start(fault === 'owned-by-other' ? seeded.google : identity());
    const response = await callback(flow.callback).expect(409);
    expect(response.body.error.code).toBe('google_link_conflict');
    await callback(flow.callback).expect(410);
    const failures = await fixture.database.collection('audit_events').find({ action: 'authentication.google_failed' }, {
      projection: { _id: 0, actor: 1, target: 1, requestId: 1, outcome: 1, metadata: 1 },
    }).toArray();
    expect(failures).toEqual([{
      actor: actor.user._id, target: '', requestId: response.headers['x-request-id'], outcome: 'failure',
      metadata: { method: 'link', reason: 'google_link_conflict' },
    }]);
    expect(await fixture.database.collection('external_identities').find({}).toArray()).toEqual([seeded.mapping]);
    expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
    await unchangedFactors();
  });

  it('treats relinking the same owned subject as a consumed, audited no-op', async () => {
    const seeded = await seedLink(); const flow = await start(seeded.google);
    await callback(flow.callback).expect(303);
    expect(await fixture.database.collection('external_identities').find({}).toArray()).toEqual([seeded.mapping]);
    const user = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    expect(user?.credentialVersion).toBe(actor.user.credentialVersion); expect(user?.sessionVersion).toBe(actor.user.sessionVersion);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.google_linked' })).toBe(1);
    await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
    await callback(flow.callback).expect(410);
  });

  it('attributes an unverified Google email during linking to the initiating portal account', async () => {
    const flow = await start(identity(), { email_verified: false });
    const response = await callback(flow.callback).expect(401);
    expect(response.body.error.code).toBe('google_identity_invalid');
    const event = await fixture.database.collection('audit_events').findOne({ requestId: response.headers['x-request-id'], action: 'authentication.google_failed' });
    expect(event?.actor).toBe(actor.user._id);
    expect(event?.metadata).toEqual({ method: 'link', reason: 'identity_claims' });
    await unchangedFactors();
  });

  it.each(['csrf', 'stale-auth', 'recovery-session', 'administrator-without-password'] as const)('rejects %s before discovery or creating a link transaction', async (fault) => {
    if (fault === 'stale-auth') actor = await fixture.createActor({ authAgeSeconds: 3600 });
    if (fault === 'recovery-session') actor = await fixture.createActor({ kind: 'recovery' });
    if (fault === 'administrator-without-password') actor = await fixture.createActor({ roles: ['security_admin'], amr: [GOOGLE_AMR, 'otp', 'mfa'] });
    const request = fixture.request('post', '/api/v1/me/identities/google', actor).send({});
    if (fault === 'csrf') request.set('X-CSRF-Token', 'invalid-csrf');
    const response = await request.expect(403);
    expect(response.body.error.code).toBe({ csrf: 'invalid_csrf', 'stale-auth': 'step_up_required', 'recovery-session': 'recovery_restricted', 'administrator-without-password': 'password_step_up_required' }[fault]);
    expect(await fixture.database.collection('google_login_transactions').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
    expect(transport.calls).toHaveLength(0);
  });

  it.each(['expired-state', 'deleted-state', 'deleted-binding', 'revoked-session', 'changed-account'] as const)('rejects %s injected after UserInfo without committing a link', async (fault) => {
    const flow = await start();
    transport.setAfterUserInfo(async () => {
      if (fault === 'expired-state') await fixture.database.collection('google_login_transactions').updateOne({ _id: flow.stored._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      if (fault === 'deleted-state') await fixture.database.collection('google_login_transactions').deleteOne({ _id: flow.stored._id });
      if (fault === 'deleted-binding') await fixture.database.collection('browser_bindings').deleteOne({ digest: flow.stored.browserDigest });
      if (fault === 'revoked-session') await fixture.database.collection('portal_sessions').updateOne({ _id: actor.session._id }, { $set: { revokedAt: new Date() } });
      if (fault === 'changed-account') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $inc: { credentialVersion: 1 } });
    });
    const response = await callback(flow.callback).expect(fault === 'revoked-session' || fault === 'changed-account' ? 401 : 410);
    expect(await fixture.database.collection('audit_events').findOne({ requestId: response.headers['x-request-id'], action: 'authentication.google_failed' }))
      .toMatchObject({ actor: actor.user._id, outcome: 'failure', metadata: { method: 'link', reason: response.body.error.code } });
    expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.google_linked' })).toBe(0);
    expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.sessionVersion).toBe(actor.user.sessionVersion);
    if (fault === 'deleted-state') expect(await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id })).toBeNull();
    else expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
  });

  it.each(['audit', 'notification'] as const)('rolls back link, revocation and consumed state on %s failure', async (effect) => {
    const flow = await start(); const failure = failEffect(effect, 'account.google_linked');
    try {
      const response = await callback(flow.callback).expect(500);
      expect(response.text).not.toContain('Synthetic');
      expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
      expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
      await unchangedFactors();
    } finally { failure.mockRestore(); }
    await callback(flow.callback).expect(410);
  });

  it('checks the link deadline after queuing its notification and audit', async () => {
    const flow = await start();
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const id = await record(event, session);
      if (event.action === 'account.google_linked') {
        await fixture.database.collection('google_login_transactions').updateOne({ _id: flow.stored._id }, { $set: { expiresAt: new Date(0) } }, { session });
      }
      return id;
    });
    await callback(flow.callback).expect(410);
    expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
    expect(await fixture.database.collection('external_identities').countDocuments()).toBe(0);
    await unchangedFactors();
  });

  it('rolls back the link when the Google ID Token expires before the final write', async () => {
    const claims = { exp: 0 };
    const flow = await start(identity(), claims);
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const delayedAudit = vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const id = await record(event, session);
      if (event.action === 'account.google_linked') {
        const now = await fixture.database.primaryTime();
        await delay(Math.max(0, claims.exp * 1000 - now.getTime()) + 25);
      }
      return id;
    });
    claims.exp = Math.floor((await fixture.database.primaryTime()).getTime() / 1000) + 4;
    await callback(flow.callback).expect(410);
    expect(delayedAudit.mock.calls.some(([event]) => event.action === 'account.google_linked')).toBe(true);
    expect((await fixture.database.collection('google_login_transactions').findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
    expect(await fixture.database.collection('external_identities').countDocuments({})).toBe(0);
    await unchangedFactors();
  });

  it.each(['signed token', 'stored state'] as const)('rolls back linking at the %s deadline after the state write', async (source) => {
    const db = fixture.database;
    const exp = Math.floor((await db.primaryTime()).getTime() / 1000) + 60;
    const flow = await start(identity(), { exp });
    const states = db.collection('google_login_transactions');
    const deadline = new Date(source === 'signed token' ? exp * 1000 : (exp - 20) * 1000);
    expect(flow.stored.expiresAt.getTime()).toBeGreaterThan(exp * 1000);
    if (source === 'stored state') {
      transport.setAfterUserInfo(async () => {
        await states.updateOne({ _id: flow.stored._id }, { $set: { expiresAt: deadline } });
      });
    }
    await expectExpiryAtCommit(fixture, callback(flow.callback), deadline, (session) =>
      states.findOne({ _id: flow.stored._id, status: 'consumed' }, { session, projection: { _id: 1 } }));
    expect((await states.findOne({ _id: flow.stored._id }))?.status).toBe('exchanging');
    expect(await db.collection('external_identities').countDocuments({ userId: actor.user._id })).toBe(0);
    await unchangedFactors();
    await callback(flow.callback).expect(410);
  });

  it.each(['missing', 'malformed'])('keeps Google linked when the local credential is %s', async (state) => {
    const seeded = await seedLink();
    if (state === 'malformed') {
      await fixture.database.collection('password_credentials').insertOne({
        _id: randomUUID(), userId: actor.user._id, hash: 'unreadable fixture record', changedAt: new Date(),
      });
    }
    const identities = await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
    expect(identities.body).toMatchObject({ google: { linked: true }, hasPassword: false });
    const response = await fixture.request('delete', '/api/v1/me/identities/google', actor).send({}).expect(409);
    expect(response.body.error.code).toBe('password_required');
    expect(await fixture.database.collection('external_identities').findOne({ _id: seeded.mapping._id })).toEqual(seeded.mapping);
    await unchangedFactors();
    await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
  });

  it('unlinks only the current account after a password exists and revokes its old sessions', async () => {
    const password = await seedPassword();
    await seedLink();
    const other = await fixture.createActor(); const retained = await seedLink(other.user._id);
    const before = await fixture.request('get', '/api/v1/me/identities', actor).expect(200);
    expect(before.body).toMatchObject({ google: { linked: true }, hasPassword: true });
    await fixture.request('delete', '/api/v1/me/identities/google', actor).send({}).expect(204);
    expect(await fixture.database.collection('external_identities').find({}).toArray()).toEqual([retained.mapping]);
    expect(await fixture.database.collection('password_credentials').countDocuments({ userId: actor.user._id })).toBe(1);
    await changedFactors('account.google_unlinked');
    await fixture.request('get', '/api/v1/me/identities', other).expect(200);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, await createProtocolClient(fixture));
    const { uid } = await beginInteraction(browser, request);
    await submitPassword(browser, uid, { user: actor.user, password }).expect(200);
    const code = authorizationCode(await submitConsent(browser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    expect(await verifiedIdentityToken(fixture, tokens.body.id_token, request)).toMatchObject({ sub: actor.user.subject, amr: ['pwd'] });
  });

  it.each(['audit', 'notification'] as const)('restores the mapping, account versions and sessions after unlink %s failure', async (effect) => {
    await seedPassword(); const seeded = await seedLink(); const failure = failEffect(effect, 'account.google_unlinked');
    try {
      await fixture.request('delete', '/api/v1/me/identities/google', actor).send({}).expect(500);
      expect(await fixture.database.collection('external_identities').findOne({ _id: seeded.mapping._id })).toEqual(seeded.mapping);
      await unchangedFactors();
    } finally { failure.mockRestore(); }
    await fixture.request('delete', '/api/v1/me/identities/google', actor).send({}).expect(204);
    await changedFactors('account.google_unlinked');
  });
});

describe('Google signup policy with federation enabled', () => {
  let fixture: HttpFixture;
  let signing: ReturnType<typeof createGoogleSigningMaterial>;
  let transport: GoogleTransport;
  beforeAll(async () => { fixture = await createHttpFixture({ google: true }); signing = createGoogleSigningMaterial(); });
  beforeEach(async () => { await fixture.reset(); transport = routeGoogleFetch(fixture, signing); });
  afterEach(() => { transport?.restore(); });
  afterAll(async () => { await fixture?.close(); });

  it.each([false, true])('allows only an existing subject mapping when signup is disabled (mapped=%s)', async (mapped) => {
    const google = { sub: randomUUID(), email: `${randomUUID()}@example.test`, name: 'Signup disabled' };
    const actor = mapped ? await fixture.createActor() : undefined;
    if (actor) await fixture.database.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject: google.sub, userId: actor.user._id, manifestId: 'fixture', createdAt: new Date() });
    const methods = await fixture.request('get', '/api/v1/auth/methods').expect(200);
    expect(methods.body).toEqual({ password: true, google: true, googleSignupAllowed: false });
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, await createProtocolClient(fixture)));
    const started = await browser.request('post', `/interaction/${uid}/google/start`, {}).expect(200);
    const flow = transport.authorize(started.body.redirectTo, { identity: google });
    const response = await browser.request('get', flow.callback).expect(mapped ? 303 : 403);
    if (mapped) {
      await browser.request('get', response.headers.location).expect(303);
      expect((await browser.context(uid)).stage).toBe('consent');
    } else expect(response.body.error.code).toBe('registration_unavailable');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.google_failed', 'metadata.reason': 'registration_unavailable' })).toBe(mapped ? 0 : 1);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(mapped ? 1 : 0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(0);
  });
});
