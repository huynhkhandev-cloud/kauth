import { randomBytes } from 'node:crypto';
import { MongoErrorLabel, MongoServerError, MongoWriteConcernError } from 'mongodb';
import { errors, type AdapterPayload } from 'oidc-provider';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { GrantAuditRecoveryService } from '../src/audit/grant-audit-recovery.service.js';
import { ApiError } from '../src/common/errors.js';
import { ClientsService } from '../src/clients/clients.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { MetricsService } from '../src/health/metrics.service.js';
import { TotpService } from '../src/mfa/totp.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { MFA_ACR, PASSWORD_ACR, ProviderService } from '../src/oidc/provider.service.js';
import { RevocationService } from '../src/oidc/revocation.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { RateLimitService } from '../src/security/rate-limit.service.js';
import { InteractionsService } from '../src/interactions/interactions.service.js';
import { expectExpiryAtCommit } from './support/commit-deadline.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import {
  ProtocolBrowser, authorization, authorizationCode, beginInteraction, callbackParameters,
  createPasswordIdentity, createProtocolClient, enrollExistingTotp, exchangeCode,
  submitConsent, submitPassword, tokenRequest, totpCode, verifiedIdentityToken, type ProtocolClient,
} from './support/oidc-flow.js';

describe('OIDC HTTP code flow, assurance and transaction boundaries', () => {
  let fixture: HttpFixture;
  let client: ProtocolClient;
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => { await fixture.reset(); client = await createProtocolClient(fixture); });
  afterAll(async () => { await fixture?.close(); });

  async function transaction(uid: string) {
    const digest = fixture.app.get(KeyringService).digest('interaction', uid);
    return fixture.database.collection('authentication_transactions').findOne({ uidDigest: digest });
  }

  async function pendingConsent(selectedClient = client, overrides: Record<string, string> = {}) {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, selectedClient, overrides);
    const interaction = await beginInteraction(browser, request);
    expect(interaction.stage).toBe('password');
    const verified = await submitPassword(browser, interaction.uid, identity).expect(200);
    expect(verified.body.stage).toBe('consent');
    return { identity, browser, request, uid: interaction.uid };
  }

  async function passwordCode(selectedClient = client, overrides: Record<string, string> = {}) {
    const pending = await pendingConsent(selectedClient, overrides);
    const response = await submitConsent(pending.browser, pending.uid);
    return { ...pending, code: authorizationCode(response, pending.request) };
  }

  function failAudit(action: string) {
    const audit = fixture.app.get(AuditService);
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic audit write failure');
      return original(input, session);
    });
  }

  it('completes password-only authentication with ordinary scopes and validates ID Token/UserInfo binding', async () => {
    const started = Math.floor(Date.now() / 1000);
    const flow = await passwordCode();
    expect(flow.request.params.has('claims')).toBe(false);
    expect(flow.request.params.has('acr_values')).toBe(false);
    const response = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    expect(response.body.token_type).toBe('Bearer');
    expect(response.body.refresh_token).toBeUndefined();
    expect(response.headers['cache-control']).toContain('no-store');
    const claims = await verifiedIdentityToken(fixture, response.body.id_token, flow.request);
    expect(claims.sub).toBe(flow.identity.user.subject);
    expect(claims.amr).toEqual(['pwd']);
    expect(claims.acr).toBe(PASSWORD_ACR);
    expect(claims.auth_time).toBeGreaterThanOrEqual(started);
    expect(claims.auth_time).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
    expect(claims).toMatchObject({ email: flow.identity.user.email, email_verified: true, name: flow.identity.user.name });
    const bearer = `Bearer ${response.body.id_token}`;
    const userinfo = await fixture.request('get', '/oidc/me').set('Authorization', bearer).expect(401);
    expect(userinfo.headers['www-authenticate']).toContain('error="invalid_token"');
    const account = await fixture.request('get', '/api/v1/me').set('Authorization', bearer).expect(401);
    expect(account.body.error.code).toBe('unauthenticated');
    for (const denied of [userinfo, account]) {
      expect(denied.text).not.toContain(flow.identity.user.email);
      expect(denied.text).not.toContain(flow.identity.user.subject);
      expect(denied.text).not.toContain(response.body.id_token);
    }
    const profile = await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${response.body.access_token}`).expect(200);
    expect(profile.body).toMatchObject({ sub: claims.sub, email: flow.identity.user.email, email_verified: true, name: flow.identity.user.name });
    expect((await transaction(flow.uid))?.stage).toBe('complete');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed', actor: flow.identity.user._id })).toBe(1);
    const replay = await exchangeCode(fixture, flow.request, flow.code).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(replay.body.access_token).toBeUndefined();
  });

  it('limits UserInfo to the scopes shared by the access token and the current consent', async () => {
    const rp = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(rp, { scope: 'openid profile email offline_access', prompt: 'consent' });
    const provider = fixture.app.get(ProviderService).provider;
    const code = await provider.AuthorizationCode.find(flow.code);
    const grant = code?.grantId && await provider.Grant.find(code.grantId);
    if (!grant) throw new Error('Missing approved grant.');

    const issued = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const narrowed = await tokenRequest(fixture, rp, {
      grant_type: 'refresh_token', refresh_token: issued.body.refresh_token, scope: 'openid profile',
    }).expect(200);
    expect(new Set(narrowed.body.scope.split(' '))).toEqual(new Set(['openid', 'profile']));
    const userInfo = (token: string) => fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${token}`).expect(200);
    const { subject, name, email } = flow.identity.user;
    expect((await userInfo(narrowed.body.access_token)).body).toEqual({ sub: subject, name });

    grant.rejectOIDCScope('profile');
    await grant.save();
    expect((await userInfo(issued.body.access_token)).body).toEqual({ sub: subject, email, email_verified: true });
    expect((await userInfo(narrowed.body.access_token)).body).toEqual({ sub: subject });
  });

  it('requires MFA enrollment and proof before consent, then emits password/TOTP assurance', async () => {
    const mfaClient = await createProtocolClient(fixture, { requireMfa: true });
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, mfaClient);
    const { uid } = await beginInteraction(browser, request);
    const password = await submitPassword(browser, uid, identity).expect(200);
    expect(password.body.stage).toBe('enroll');
    const bypass = await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(409);
    expect(bypass.body.error.code).toBe('invalid_step');
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    const enrolled = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
    const confirmed = await browser.request('post', `/interaction/${uid}/totp/confirm`, {
      factorId: enrolled.body.factorId, code: totpCode(enrolled.body.secret),
    }).expect(200);
    expect(confirmed.body.stage).toBe('consent');
    expect(Array.isArray(confirmed.body.recoveryCodes)).toBe(true);
    expect(confirmed.body.recoveryCodes.length).toBeGreaterThan(0);
    const code = authorizationCode(await submitConsent(browser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, request);
    expect(claims.amr).toEqual(['pwd', 'otp', 'mfa']);
    expect(claims.acr).toBe(MFA_ACR);
    expect(claims.sub).toBe(identity.user.subject);
    expect(await fixture.database.collection('mfa_factors').countDocuments({ userId: identity.user._id, status: 'active' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
  });

  it('keeps a single confirmable TOTP enrollment when a sign-in page opens enrollment twice', async () => {
    const identity = await createPasswordIdentity(fixture);
    const rp = await createProtocolClient(fixture, { requireMfa: true });
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, rp));
    expect((await submitPassword(browser, uid, identity).expect(200)).body.stage).toBe('enroll');
    const before = await transaction(uid);
    if (!before) throw new Error('Missing enrollment interaction.');
    const start = () => browser.request('post', `/interaction/${uid}/totp/enroll`, {});
    const results = await Promise.all([start(), start()]);
    const issued = results.filter((response) => response.status === 200);
    expect(issued.length).toBeGreaterThan(0);
    expect(results.every((response) => response.status === 200 || response.status === 409)).toBe(true);
    const pending = fixture.database.collection('mfa_factors');
    const binding = { userId: identity.user._id, enrollmentBinding: before._id, status: 'pending' as const };
    const factors = await pending.find(binding).toArray();
    expect(factors).toHaveLength(1);
    const current = issued.find((response) => response.body.factorId === factors[0]._id);
    if (!current) throw new Error('Pending enrollment did not match an issued factor.');
    const version = before.version + issued.length;
    expect(await transaction(uid)).toMatchObject({ stage: 'enroll', version });

    const failure = failAudit('mfa.enrollment_started');
    try { await start().expect(500); } finally { failure.mockRestore(); }
    expect(await transaction(uid)).toMatchObject({ stage: 'enroll', version });
    expect(await pending.countDocuments({ ...binding, _id: current.body.factorId })).toBe(1);
    const confirmation = await browser.request('post', `/interaction/${uid}/totp/confirm`, {
      factorId: current.body.factorId, code: totpCode(current.body.secret),
    }).expect(200);
    expect(confirmation.body.stage).toBe('consent');
  });

  it('keeps the pending TOTP secret when the provider interaction expires while issuing a replacement', async () => {
    const db = fixture.database;
    const identity = await createPasswordIdentity(fixture);
    const rp = await createProtocolClient(fixture, { requireMfa: true });
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, rp));
    await submitPassword(browser, uid, identity).expect(200);
    const enroll = () => browser.request('post', `/interaction/${uid}/totp/enroll`, {});
    const first = await enroll().expect(200);
    const before = await transaction(uid);
    if (!before?.providerId) throw new Error('Missing enrollment interaction.');
    const factors = db.collection('mfa_factors');
    const previous = await factors.findOne({ _id: first.body.factorId, status: 'pending' });
    expect(previous).toBeTruthy();
    const deadline = new Date((await db.primaryTime()).getTime() + 30000);
    expect(before.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    await db.collection('oidc_objects').updateOne({ _id: before.providerId }, { $set: { expiresAt: deadline } });
    const response = await expectExpiryAtCommit(fixture, enroll(), deadline, (session) =>
      db.collection('authentication_transactions').findOne({ _id: before._id, version: before.version + 1 }, { session }));
    expect(response.body).not.toHaveProperty('secret');
    expect(response.body).not.toHaveProperty('uri');
    expect(await transaction(uid)).toEqual(before);
    expect(await factors.find({ userId: identity.user._id }).toArray()).toEqual([previous]);
    expect(await db.collection('audit_events').countDocuments({ action: 'mfa.enrollment_started', actor: identity.user._id })).toBe(1);
  });

  it('rolls back initial TOTP enrollment and its recovery codes if the browser binding expires before confirmation commits', async () => {
    const db = fixture.database;
    const identity = await createPasswordIdentity(fixture);
    const rp = await createProtocolClient(fixture, { requireMfa: true });
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, rp));
    await submitPassword(browser, uid, identity).expect(200);
    const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
    const before = await transaction(uid);
    if (!before) throw new Error('Missing enrollment interaction.');
    const deadline = new Date((await db.primaryTime()).getTime() + 30000);
    expect(before.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    const interactions = fixture.app.get(InteractionsService);
    const context = interactions.context.bind(interactions);
    const read = vi.spyOn(interactions, 'context').mockImplementationOnce(async (...args) => {
      const result = await context(...args);
      await db.collection('browser_bindings').updateOne({ _id: result.binding._id }, { $set: { expiresAt: deadline } });
      return result;
    });
    const { secret, factorId } = enrollment.body;
    const userId = identity.user._id;
    const previous = await db.collection('mfa_factors').findOne({ _id: factorId, userId, status: 'pending' });
    expect(previous).toBeTruthy();
    try {
      const confirm = browser.request('post', `/interaction/${uid}/totp/confirm`, { factorId, code: totpCode(secret) });
      const response = await expectExpiryAtCommit(fixture, confirm, deadline, (session) =>
        db.collection('authentication_transactions').findOne({ _id: before._id, stage: 'consent' }, { session }));
      expect(response.body).not.toHaveProperty('recoveryCodes');
    } finally { read.mockRestore(); }
    expect(await transaction(uid)).toMatchObject({ stage: 'enroll', attempts: 1, assurance: before.assurance });
    expect(await db.collection('mfa_factors').findOne({ _id: factorId })).toEqual(previous);
    expect(await db.collection('recovery_codes').countDocuments({ userId })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    expect(await db.collection('audit_events').countDocuments({
      actor: userId, action: { $in: ['mfa.factor_enrolled', 'mfa.recovery_codes_replaced', 'authentication.mfa_verified'] },
    })).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ actor: userId, action: 'authentication.mfa_failed' })).toBe(1);
  });

  it.each(['client disabled', 'interaction expired'] as const)('rolls back initial TOTP confirmation when the %s during enrollment', async (change) => {
    const identity = await createPasswordIdentity(fixture);
    const rp = await createProtocolClient(fixture, { requireMfa: true });
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, rp));
    await submitPassword(browser, uid, identity).expect(200);
    const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
    const before = await transaction(uid);
    if (!before) throw new Error('Missing enrollment interaction.');
    const totp = fixture.app.get(TotpService);
    const confirm = totp.confirm.bind(totp);
    let changed = false;
    const hook = vi.spyOn(totp, 'confirm').mockImplementation(async (...args) => {
      const verified = await confirm(...args);
      if (changed) return verified;
      if (change === 'client disabled') {
        const update = await fixture.database.collection('client_policies').updateOne(
          { clientId: rp.clientId }, { $set: { status: 'disabled' } });
        changed = update.modifiedCount === 1;
      } else {
        const update = await fixture.database.collection('authentication_transactions').updateOne(
          { _id: before._id }, { $set: { expiresAt: new Date(0) } }, { session: args[5] });
        changed = update.modifiedCount === 1;
      }
      return verified;
    });
    try {
      const response = await browser.request('post', `/interaction/${uid}/totp/confirm`, {
        factorId: enrollment.body.factorId, code: totpCode(enrollment.body.secret),
      }).expect(change === 'client disabled' ? 400 : 409);
      expect(changed).toBe(true);
      expect(response.body).not.toHaveProperty('recoveryCodes');
      expect(await transaction(uid)).toMatchObject({ stage: 'enroll', attempts: 1, expiresAt: before.expiresAt });
      const userId = identity.user._id;
      expect(await fixture.database.collection('mfa_factors').findOne({ _id: enrollment.body.factorId }))
        .toMatchObject({ userId, status: 'pending', lastAcceptedStep: -1 });
      expect(await fixture.database.collection('recovery_codes').countDocuments({ userId })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({
        actor: userId, action: { $in: ['mfa.factor_enrolled', 'mfa.recovery_codes_replaced', 'authentication.mfa_verified'] },
      })).toBe(0);
    } finally { hook.mockRestore(); }
  });

  it('charges incorrect credentials and returns only the current slot on hash overload or success', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const ip = '192.0.2.20';
    const email = identity.user.email;
    const attempt = (value: string, address = email) => browser.request('post', `/interaction/${uid}/password`, {
      email: address, password: value,
    }).set('X-Forwarded-For', ip);
    async function charges(scope: string, value: string) {
      const tracker = fixture.app.get(KeyringService).digest('rate:' + scope, value);
      const buckets = await fixture.database.collection('rate_limit_buckets').find({ tracker }).toArray();
      return buckets.reduce((total, bucket) => total + bucket.count, 0);
    }

    const unknownEmail = 'missing@example.test';
    const unknown = await attempt('incorrect', unknownEmail).expect(401);
    const incorrect = await attempt('incorrect', email.toUpperCase()).expect(401);
    expect(incorrect.body.error.code).toBe('invalid_credentials');
    expect(unknown.body.error.code).toBe(incorrect.body.error.code);
    expect(unknown.body.error.message).toBe(incorrect.body.error.message);
    expect(await charges('login-pair', unknownEmail + '\0' + ip)).toBe(1);

    vi.spyOn(fixture.app.get(PasswordService), 'verify').mockRejectedValueOnce(new ApiError('busy', 'The service is busy.', 503));
    const busy = await attempt(identity.password).expect(503);
    expect(busy.headers['retry-after']).toBe('5');
    expect((await browser.context(uid)).stage).toBe('password');
    expect(await charges('login-pair', email + '\0' + ip)).toBe(1);
    expect((await attempt(identity.password).expect(200)).body.stage).toBe('consent');
    expect(await charges('login-pair', email + '\0' + ip)).toBe(1);
    expect(await charges('login-account', email)).toBe(3);
    expect(await charges('login-ip', ip)).toBe(4);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.password_failed' })).toBe(2);
  });

  it('retains the time of the password match if credential maintenance finishes later', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const verifiedAt = await fixture.database.primaryTime();
    const later = new Date(verifiedAt.getTime() + 90_000);
    const clock = vi.spyOn(fixture.database, 'primaryTime').mockResolvedValue(verifiedAt);
    const maintenance = vi.spyOn(fixture.app.get(PasswordService), 'needsRehash').mockImplementationOnce(() => {
      clock.mockResolvedValue(later);
      return false;
    });
    try {
      await submitPassword(browser, uid, identity).expect(200);
      expect(maintenance).toHaveBeenCalledOnce();
      expect((await transaction(uid))?.assurance?.authTime).toBe(Math.floor(verifiedAt.getTime() / 1000));
    } finally {
      maintenance.mockRestore();
      clock.mockRestore();
    }
  });

  it('discards the verified password stage when its browser binding ends during verification', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const before = await transaction(uid);
    if (!before) throw new Error('Missing sign-in interaction.');
    const passwords = fixture.app.get(PasswordService);
    const verify = passwords.verify.bind(passwords);
    const hook = vi.spyOn(passwords, 'verify').mockImplementationOnce(async (...args) => {
      const result = await verify(...args);
      const deleted = await fixture.database.collection('browser_bindings').deleteOne({ digest: before.browserDigest });
      expect(deleted.deletedCount).toBe(1);
      return result;
    });
    try {
      const response = await submitPassword(browser, uid, identity).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(response.body.redirectTo).toBeUndefined();
    } finally { hook.mockRestore(); }
    expect(await transaction(uid)).toEqual(before);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.password_verified' })).toBe(0);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
  });

  it('returns the remaining token request window with an OIDC rate-limit response', async () => {
    const ip = '192.0.2.31';
    const now = (await fixture.database.primaryTime()).getTime();
    const end = (Math.floor(now / 60000) + 1) * 60000;
    vi.spyOn(fixture.database, 'primaryTime').mockResolvedValue(new Date(end - 1250));
    await fixture.app.get(RateLimitService).take('oidc-token-ip', ip, 120, 60);
    const trackers = fixture.app.get(KeyringService).digests('rate:oidc-token-ip', ip);
    const seeded = await fixture.database.collection('rate_limit_buckets').updateMany({ tracker: { $in: trackers } }, { $set: { count: 120 } });
    expect(seeded.matchedCount).toBe(trackers.length);
    const denial = await fixture.request('post', '/oidc/token').set('X-Forwarded-For', ip)
      .type('form').send({ grant_type: 'authorization_code' }).expect(429).expect('Retry-After', '2');
    expect(denial.body.error).toBe('temporarily_unavailable');
  });

  it('returns an OAuth availability error when the primary changes before code consumption', async () => {
    const flow = await passwordCode();
    const adapter = fixture.app.get(MongoAdapterService);
    const find = adapter.find.bind(adapter);
    const outage = vi.spyOn(adapter, 'find').mockImplementation(async (kind, id) => {
      if (kind === 'AuthorizationCode') throw new MongoServerError({ code: 10107, errmsg: 'Private election detail' });
      return find(kind, id);
    });
    try {
      const reply = await exchangeCode(fixture, flow.request, flow.code).expect(503).expect('Retry-After', '5');
      expect(reply.body).toEqual({ error: 'temporarily_unavailable', error_description: expect.any(String) });
      expect(reply.headers.location).toBeUndefined();
      expect(reply.text).not.toContain('Private election detail');
      expect(await fixture.database.collection('audit_events').countDocuments({ requestId: reply.headers['x-request-id'], action: 'oidc.server_error' })).toBe(1);
    } finally { outage.mockRestore(); }
    const retried = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    expect((await verifiedIdentityToken(fixture, retried.body.id_token, flow.request)).sub).toBe(flow.identity.user.subject);
  });

  it('returns an OAuth 503 when code consumption commits but its acknowledgement is lost', async () => {
    const flow = await passwordCode();
    const adapter = fixture.app.get(MongoAdapterService);
    const consume = adapter.consume.bind(adapter);
    const outage = vi.spyOn(adapter, 'consume').mockImplementationOnce(async (kind, id) => {
      expect(kind).toBe('AuthorizationCode');
      await consume(kind, id);
      throw new MongoWriteConcernError({
        ok: 1, writeConcernError: { code: 64, errmsg: 'Private acknowledgement detail' },
        errorLabels: [MongoErrorLabel.UnknownTransactionCommitResult],
      });
    });
    try {
      const reply = await exchangeCode(fixture, flow.request, flow.code).expect(503).expect('Retry-After', '5');
      expect(reply.body).toEqual({ error: 'temporarily_unavailable', error_description: expect.any(String) });
      expect(reply.headers.location).toBeUndefined();
      expect(reply.text).not.toContain('Private acknowledgement detail');
      expect(await fixture.database.collection('audit_events').countDocuments({ requestId: reply.headers['x-request-id'], action: 'oidc.server_error' })).toBe(1);
    } finally { outage.mockRestore(); }

    const objects = fixture.database.collection('oidc_objects');
    const owner = { accountId: flow.identity.user._id, clientId: client.clientId };
    expect(await objects.countDocuments({ ...owner, kind: 'AuthorizationCode', consumedAt: { $exists: true } })).toBe(1);
    const retry = await exchangeCode(fixture, flow.request, flow.code).expect(400);
    expect(retry.body.error).toBe('invalid_grant');
    expect(await objects.countDocuments({ ...owner, kind: { $in: ['AccessToken', 'RefreshToken'] } })).toBe(0);
  });

  it('does not advance the password stage when its success audit fails', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const failure = failAudit('authentication.password_verified');
    try {
      const response = await submitPassword(browser, uid, identity).expect(500);
      expect(response.body).not.toHaveProperty('redirectTo');
      expect(response.text).not.toContain('Synthetic audit write failure');
      expect((await browser.context(uid)).stage).toBe('password');
      const stored = await transaction(uid);
      expect(stored?.userId).toBeUndefined(); expect(stored?.assurance).toBeUndefined();
      await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(409);
      expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.password_verified' })).toBe(0);
    } finally { failure.mockRestore(); }
    const retried = await submitPassword(browser, uid, identity).expect(200);
    expect(retried.body.stage).toBe('consent');
  });

  it('rolls back password verification if the interaction expires during success auditing', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const before = await transaction(uid);
    if (!before) throw new Error('Missing password interaction.');
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const expire = vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const id = await record(event, session);
      if (event.action === 'authentication.password_verified') {
        if (!session?.inTransaction()) throw new Error('Expected an authenticated transition transaction.');
        await fixture.database.collection('authentication_transactions').updateOne({ _id: before._id }, { $set: { expiresAt: new Date(0) } }, { session });
      }
      return id;
    });
    try { await submitPassword(browser, uid, identity).expect(409); }
    finally { expire.mockRestore(); }
    expect(await transaction(uid)).toEqual(before);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.password_verified' })).toBe(0);
  });

  it('uses the primary clock for TOTP enrollment and verification despite opposite API clock offsets', async () => {
    const identity = await createPasswordIdentity(fixture);
    const totp = fixture.app.get(TotpService);
    const db = fixture.database;
    const before = await db.primaryTime();
    const binding = 'clock-drift-fixture';
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(before.getTime() - 3_600_000);
      const enrollment = await totp.enroll(identity.user, binding);
      const factors = db.collection('mfa_factors');
      const pending = await factors.findOne({ _id: enrollment.factorId });
      const issued = await db.primaryTime();
      expect(pending?.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(pending?.createdAt.getTime()).toBeLessThanOrEqual(issued.getTime());
      expect(pending?.expiresAt?.getTime()).toBe(pending!.createdAt.getTime() + 600000);
      vi.setSystemTime(issued.getTime() + 3_600_000);
      const confirmed = await db.transaction(async (session) => {
        const now = await db.primaryTime(session);
        const verifiedAt = await totp.confirm(identity.user._id, enrollment.factorId, binding, totpCode(enrollment.secret, now.getTime()), false, session);
        if (!verifiedAt) throw new Error('Expected a valid enrollment code.');
        expect(verifiedAt.getTime()).toBeGreaterThanOrEqual(now.getTime());
        expect(verifiedAt.getTime()).toBeLessThanOrEqual((await db.primaryTime(session)).getTime());
        return Math.floor(now.getTime() / 30000);
      });
      const nextCode = totpCode(enrollment.secret, (confirmed + 1) * 30000);
      const verifiedAt = await totp.verify(identity.user._id, nextCode);
      expect(verifiedAt.getTime()).toBeGreaterThanOrEqual(issued.getTime());
      expect(verifiedAt.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime());
      expect((await factors.findOne({ _id: enrollment.factorId }))?.lastAcceptedStep).toBe(confirmed + 1);
      await expect(totp.verify(identity.user._id, nextCode)).rejects.toMatchObject({ code: 'invalid_credentials' });
    } finally { vi.useRealTimers(); }
  });

  it('retains a consumed TOTP and attempt when MFA success audit rolls back the authenticated stage', async () => {
    const identity = await createPasswordIdentity(fixture);
    const secret = await enrollExistingTotp(fixture, identity.user);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    expect((await submitPassword(browser, uid, identity).expect(200)).body.stage).toBe('mfa');
    const code = totpCode(secret);
    const failure = failAudit('authentication.mfa_verified');
    try { await browser.request('post', `/interaction/${uid}/totp/verify`, { code }).expect(500); }
    finally { failure.mockRestore(); }
    const stored = await transaction(uid);
    expect(stored?.stage).toBe('mfa'); expect(stored?.attempts).toBe(1);
    expect(stored?.assurance?.amr).toEqual(['pwd']);
    const replay = await browser.request('post', `/interaction/${uid}/totp/verify`, { code }).expect(401);
    expect(replay.body.error.code).toBe('invalid_credentials');
    expect((await transaction(uid))?.attempts).toBe(2);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.mfa_verified' })).toBe(0);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
  });

  it('rolls back additional scopes on an existing SSO grant when consent audit fails', async () => {
    const flow = await passwordCode(client, { scope: 'openid' });
    const provider = fixture.app.get(ProviderService).provider;
    const issuedCode = await provider.AuthorizationCode.find(flow.code);
    const grantId = issuedCode?.grantId;
    if (!grantId) throw new Error('The first authorization did not persist a grant.');
    expect((await provider.Grant.find(grantId))?.getOIDCScope()).toBe('openid');
    const request = authorization(fixture, client, { scope: 'openid profile email' });
    const next = await beginInteraction(flow.browser, request);
    expect(next.stage).toBe('consent');
    const failure = failAudit('authentication.completed');
    try { await flow.browser.request('post', `/interaction/${next.uid}/consent`, { approve: true }).expect(500); }
    finally { failure.mockRestore(); }
    expect((await provider.Grant.find(grantId))?.getOIDCScope()).toBe('openid');
    expect((await transaction(next.uid))?.stage).toBe('consent');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(1);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(1);
    const code = authorizationCode(await submitConsent(flow.browser, next.uid), request);
    await exchangeCode(fixture, request, code).expect(200);
    expect((await provider.Grant.find(grantId))?.getOIDCScope().split(' ').sort()).toEqual(['email', 'openid', 'profile']);
    expect((await transaction(next.uid))?.stage).toBe('complete');
  });

  it.each(['consent', 'login consent'])('honors the requested %s prompt after login to a trusted client', async (prompt) => {
    const rp = await createProtocolClient(fixture, { consent: 'trusted' });
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, rp, { prompt });
    const { uid } = await beginInteraction(browser, request);
    const password = await submitPassword(browser, uid, identity).expect(200);
    expect(password.body).toEqual({ stage: 'consent' });
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    const code = authorizationCode(await submitConsent(browser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, tokens.body.id_token, request)).sub).toBe(identity.user.subject);
  });

  it('continues a trusted login automatically when the RP leaves consent to its policy', async () => {
    const rp = await createProtocolClient(fixture, { consent: 'trusted' });
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, rp);
    const { uid } = await beginInteraction(browser, request);
    const password = await submitPassword(browser, uid, identity).expect(200);
    expect(password.body.redirectTo).toBeTypeOf('string');
    const code = authorizationCode(await browser.request('get', password.body.redirectTo), request);
    await exchangeCode(fixture, request, code).expect(200);
    expect((await transaction(uid))?.stage).toBe('complete');
  });

  it('rolls back a first grant on completion-audit failure and permits one subsequent approval', async () => {
    const { browser, request, uid } = await pendingConsent();
    const failed = failAudit('authentication.completed');
    try { await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(500); }
    finally { failed.mockRestore(); }
    const grants = fixture.database.collection('oidc_objects');
    const events = fixture.database.collection('audit_events');
    expect((await transaction(uid))?.stage).toBe('consent');
    expect(await grants.countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await events.countDocuments({ action: 'authentication.completed' })).toBe(0);
    const code = authorizationCode(await submitConsent(browser, uid), request);
    await exchangeCode(fixture, request, code).expect(200);
    expect(await grants.countDocuments({ kind: 'Grant' })).toBe(1);
    expect(await events.countDocuments({ action: 'authentication.completed' })).toBe(1);
  });

  it('retains committed approval when saving the provider result fails', async () => {
    const { identity, browser, uid } = await pendingConsent();
    const provider = fixture.app.get(ProviderService).provider;
    const failed = vi.spyOn(provider, 'interactionResult').mockRejectedValueOnce(new Error('Synthetic result-save failure.'));
    try { await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(500); }
    finally { failed.mockRestore(); }
    expect((await transaction(uid))?.stage).toBe('complete');
    expect((await provider.Interaction.find(uid))?.result).toBeUndefined();
    await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(410);
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: 'Grant', accountId: identity.user._id })).toBe(1);
    expect(await objects.countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(1);
  });

  it('preserves the original provider mount for the path-scoped resume cookie', async () => {
    const browser = new ProtocolBrowser(fixture);
    const auth = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, { ...auth, path: auth.path.replace('/oidc/', '/OIDC/') });
    const cancelled = await browser.request('post', `/interaction/${uid}/abort`, {}).expect(200);
    expect(new URL(cancelled.body.redirectTo).pathname).toBe(`/OIDC/auth/${uid}`);
    const callback = await browser.request('get', cancelled.body.redirectTo);
    expect(callbackParameters(callback, auth).get('error')).toBe('access_denied');
  });

  it('rejects a stale provider resume destination before recording a consent decision', async () => {
    const { browser, uid } = await pendingConsent();
    const provider = fixture.app.get(ProviderService).provider;
    const details = provider.interactionDetails.bind(provider);
    const stale = vi.spyOn(provider, 'interactionDetails').mockImplementation(async (req, res) => {
      const interaction = await details(req, res);
      interaction.returnTo = provider.urlFor('resume', { uid: 'previous-interaction' });
      return interaction;
    });
    try {
      await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(410);
      await browser.request('post', `/interaction/${uid}/abort`, {}).expect(410);
    } finally { stale.mockRestore(); }
    expect((await transaction(uid))?.stage).toBe('consent');
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: { $in: ['authentication.completed', 'authentication.cancelled'] },
    })).toBe(0);
  });

  it.each([true, false])('withholds a changed provider resume destination after consent (approve=%s)', async (approve) => {
    const { browser, uid } = await pendingConsent();
    const provider = fixture.app.get(ProviderService).provider;
    const save = provider.interactionResult.bind(provider);
    const changed = vi.spyOn(provider, 'interactionResult').mockImplementationOnce(async (...args) => {
      await save(...args);
      return provider.urlFor('resume', { uid: 'previous-interaction' });
    });
    try {
      const response = await browser.request('post', `/interaction/${uid}/consent`, { approve }).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(response.body.redirectTo).toBeUndefined();
      expect(response.headers.location).toBeUndefined();
    } finally { changed.mockRestore(); }
    expect((await transaction(uid))?.stage).toBe(approve ? 'complete' : 'aborted');
    await browser.request('get', `/interaction/${uid}/context`).expect(410);
  });

  it('creates one grant and saves the provider result once across a transaction retry', async () => {
    const { identity, browser, request, uid } = await pendingConsent();
    const objects = fixture.database.collection('oidc_objects');
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const attempts: string[] = [];
    const counted = vi.spyOn(fixture.app.get(MetricsService), 'security');
    const retry = vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      const id = await record(input, session);
      if (input.action === 'authentication.completed') {
        if (!session?.inTransaction()) throw new Error('Expected a consent transaction.');
        const grant = await objects.findOne({ kind: 'Grant', accountId: identity.user._id }, { session });
        if (!grant) throw new Error('Expected a grant before the completion audit.');
        attempts.push(grant.idDigest);
        if (attempts.length === 1) throw new MongoServerError({ message: 'Synthetic retry', errorLabels: ['TransientTransactionError'] });
      }
      return id;
    });
    const result = vi.spyOn(fixture.app.get(ProviderService).provider, 'interactionResult');
    try {
      const code = authorizationCode(await submitConsent(browser, uid), request);
      await exchangeCode(fixture, request, code).expect(200);
      expect(result).toHaveBeenCalledTimes(1);
      expect(counted.mock.calls.filter(([action]) => action === 'authentication.completed')).toHaveLength(1);
    } finally { result.mockRestore(); retry.mockRestore(); counted.mockRestore(); }
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).not.toBe(attempts[1]);
    expect(await objects.countDocuments({ kind: 'Grant', idDigest: attempts[0] })).toBe(0);
    expect(await objects.countDocuments({ kind: 'Grant', idDigest: attempts[1] })).toBe(1);
    expect((await transaction(uid))?.stage).toBe('complete');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(1);
  });

  it.each(['rotated client', 'legacy row without a recorded version'])('requires a new request before opening an unbound login page (%s)', async (change) => {
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, client);
    const start = await browser.request('get', request.path).expect(303);
    const path = new URL(start.headers.location, request.issuer).pathname;
    const uid = path.split('/').at(-1)!;
    const provider = fixture.app.get(ProviderService).provider;
    expect(await provider.Interaction.find(uid)).toBeDefined();
    expect(await transaction(uid)).toBeNull();
    if (change === 'rotated client') {
      await fixture.app.get(ClientsService).rotateSecret(client.clientId, 'operator:cli');
    } else {
      await fixture.database.collection('oidc_objects').updateOne({
        kind: 'Interaction', idDigest: fixture.app.get(KeyringService).digest('oidc:Interaction', uid),
      }, { $unset: { clientId: '', clientVersion: '' } });
    }
    await browser.request('get', path + '/context').expect(410);
    expect(await provider.Interaction.find(uid)).toBeUndefined();
    expect(await transaction(uid)).toBeNull();
  });

  it('continues a legacy pending interaction with a matching recorded policy version', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, request);
    const objects = fixture.database.collection('oidc_objects');
    const filter = { kind: 'Interaction', idDigest: fixture.app.get(KeyringService).digest('oidc:Interaction', uid) };
    const pending = (await transaction(uid))!;
    await objects.updateOne(filter, { $unset: { clientId: '', clientVersion: '', interactionTransactionId: '' } });
    await fixture.database.collection('authentication_transactions').updateOne({ _id: pending._id }, { $unset: { providerId: '' } });
    await submitPassword(browser, uid, identity).expect(200);
    const parent = await objects.findOne(filter);
    expect(parent?.interactionTransactionId).toBe(pending._id);
    expect((await transaction(uid))?.providerId).toBe(parent?._id);
    const approval = await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(200);
    expect(await objects.findOne(filter)).toMatchObject({ clientId: client.clientId, clientVersion: (await transaction(uid))!.policyVersion });
    const code = authorizationCode(await browser.request('get', approval.body.redirectTo), request);
    await exchangeCode(fixture, request, code).expect(200);
  });

  it.each(['current', 'legacy'] as const)('expires a %s completed interaction when its approved grant is revoked before resume', async (format) => {
    const { identity, browser, uid } = await pendingConsent();
    const approval = await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(200);
    const provider = fixture.app.get(ProviderService).provider;
    const grantId = (await provider.Interaction.find(uid))?.result?.consent?.grantId;
    if (!grantId) throw new Error('Missing approved grant before resume.');
    const keys = fixture.app.get(KeyringService);
    const objects = fixture.database.collection('oidc_objects');
    const interaction = { kind: 'Interaction', idDigest: keys.digest('oidc:Interaction', uid) };
    expect((await objects.findOne(interaction))?.grantIdDigest).toBe(keys.digest('grant', grantId));
    if (format === 'legacy') {
      // Earlier first-login rows kept the grant only in the sealed result.
      await objects.updateOne(interaction, { $unset: { grantIdDigest: '', clientId: '', clientVersion: '' } });
      expect(await provider.Interaction.find(uid)).toBeDefined();
    }
    await fixture.app.get(RevocationService).grant(grantId, 'fixture_withdrawal');
    expect(await provider.Interaction.find(uid)).toBeUndefined();
    const response = await browser.request('get', approval.body.redirectTo);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(await objects.countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    expect(await objects.countDocuments({ kind: 'Session', accountId: identity.user._id })).toBe(0);
  });

  it('returns an authorization error when the approved grant disappears at provider resume', async () => {
    const { browser, request, uid } = await pendingConsent();
    const approval = await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(200);
    const provider = fixture.app.get(ProviderService).provider;
    const grantId = (await provider.Interaction.find(uid))?.result?.consent?.grantId;
    if (!grantId) throw new Error('Missing approved grant before resume.');
    const unavailable = vi.spyOn(provider.Grant, 'find').mockResolvedValueOnce(undefined);
    try {
      const params = callbackParameters(await browser.request('get', approval.body.redirectTo), request);
      expect(unavailable).toHaveBeenCalledWith(grantId);
      expect(params.get('error')).toBe('access_denied');
      expect(params.has('code')).toBe(false);
    } finally { unavailable.mockRestore(); }
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
  });

  it('rolls back approval if the interaction deadline fails at its final write', async () => {
    const { browser, uid } = await pendingConsent();
    const pending = await transaction(uid);
    if (!pending) throw new Error('Missing pending consent.');
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const counted = vi.spyOn(fixture.app.get(MetricsService), 'security');
    const deadline = vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      const id = await record(input, session);
      if (input.action === 'authentication.completed') {
        if (!session?.inTransaction()) throw new Error('Expected a consent transaction.');
        await fixture.database.collection('authentication_transactions').updateOne({ _id: pending._id }, { $set: { expiresAt: new Date(0) } }, { session });
      }
      return id;
    });
    try {
      await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(409);
      expect(counted.mock.calls.some(([action]) => action === 'authentication.completed')).toBe(false);
    } finally { deadline.mockRestore(); counted.mockRestore(); }
    expect(await transaction(uid)).toEqual(pending);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(0);
  });

  it.each(['browser binding', 'provider interaction'] as const)('rolls back consent when the %s disappears after the browser submits it', async (source) => {
    const { browser, uid } = await pendingConsent();
    const pending = await transaction(uid);
    if (!pending) throw new Error('Missing pending consent.');
    const interactions = fixture.app.get(InteractionsService);
    const context = interactions.context.bind(interactions);
    const read = vi.spyOn(interactions, 'context').mockImplementationOnce(async (...args) => {
      const result = await context(...args);
      if (source === 'browser binding') {
        const deleted = await fixture.database.collection('browser_bindings').deleteOne({ digest: pending.browserDigest });
        expect(deleted.deletedCount).toBe(1);
      } else {
        await fixture.app.get(MongoAdapterService).destroy('Interaction', uid);
      }
      return result;
    });
    try {
      const response = await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(response.body.redirectTo).toBeUndefined();
    } finally { read.mockRestore(); }
    expect(await transaction(uid)).toEqual(pending);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(0);
  });

  it.each(['max_age', 'provider interaction', 'browser binding'] as const)('rolls back the staged consent decision at the %s deadline', async (source) => {
    const { browser, uid } = await pendingConsent(client, source === 'max_age' ? { max_age: '60' } : {});
    const pending = await transaction(uid);
    if (!pending?.providerId || !pending.assurance) throw new Error('Missing authenticated interaction.');
    const db = fixture.database;
    const deadline = source === 'max_age'
      ? new Date((pending.assurance.authTime + 61) * 1000)
      : new Date((await db.primaryTime()).getTime() + 30000);
    expect(pending.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    const interactions = fixture.app.get(InteractionsService);
    const context = interactions.context.bind(interactions);
    const read = vi.spyOn(interactions, 'context').mockImplementationOnce(async (...args) => {
      const checked = await context(...args);
      if (source === 'provider interaction') await db.collection('oidc_objects').updateOne({ _id: pending.providerId }, { $set: { expiresAt: deadline } });
      if (source === 'browser binding') await db.collection('browser_bindings').updateOne({ digest: pending.browserDigest }, { $set: { expiresAt: deadline } });
      return checked;
    });
    const approve = source !== 'browser binding';
    try {
      await expectExpiryAtCommit(fixture, browser.request('post', `/interaction/${uid}/consent`, { approve }), deadline, (session) =>
        db.collection('authentication_transactions').findOne({ _id: pending._id, stage: approve ? 'complete' : 'aborted' }, { session, projection: { _id: 1 } }));
    } finally { read.mockRestore(); }
    expect(await transaction(uid)).toEqual(pending);
    expect(await db.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ action: approve ? 'authentication.completed' : 'authentication.cancelled' })).toBe(0);
  });

  it('reports a transient context failure without expiring the pending interaction', async () => {
    const { browser, uid } = await pendingConsent();
    const provider = fixture.app.get(ProviderService).provider;
    const unavailable = vi.spyOn(provider, 'interactionDetails').mockRejectedValueOnce(Object.assign(
      new Error('Synthetic dependency detail'), { name: 'MongoServerSelectionError' },
    ));
    try {
      const response = await browser.request('get', `/interaction/${uid}/context`).expect(503);
      expect(response.body.error.code).toBe('unavailable');
      expect(response.text).not.toContain('Synthetic dependency detail');
    } finally { unavailable.mockRestore(); }
    expect((await browser.context(uid)).stage).toBe('consent');
  });

  it('denies consent with bound state and prevents a later approval or token issuance', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, request);
    await submitPassword(browser, uid, identity).expect(200);
    const params = callbackParameters(await submitConsent(browser, uid, false), request);
    expect(params.get('error')).toBe('access_denied'); expect(params.has('code')).toBe(false);
    expect((await transaction(uid))?.stage).toBe('aborted');
    await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(410);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    const audit = await fixture.database.collection('audit_events').findOne({ action: 'authentication.cancelled' });
    expect(audit?.metadata.reason).toBe('consent_denied');
  });

  it('records an explicit cancellation at the consent screen only after its audit commits', async () => {
    const { browser, uid, request } = await pendingConsent();
    const failed = failAudit('authentication.cancelled');
    try { await browser.request('post', `/interaction/${uid}/abort`, {}).expect(500); }
    finally { failed.mockRestore(); }
    expect((await transaction(uid))?.stage).toBe('consent');
    const cancelled = await browser.request('post', `/interaction/${uid}/abort`, {}).expect(200);
    const params = callbackParameters(await browser.request('get', cancelled.body.redirectTo), request);
    expect(params.get('error')).toBe('access_denied');
    expect((await transaction(uid))?.stage).toBe('aborted');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.cancelled', 'metadata.reason': 'user_cancelled' })).toBe(1);
  });

  it('rejects a copied interaction URL and rejects forged assurance fields', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    const foreign = new ProtocolBrowser(fixture);
    await foreign.request('get', `/interaction/${uid}/context`).expect(410);
    await browser.request('post', `/interaction/${uid}/password`, {
      email: identity.user.email, password: identity.password, accountId: identity.user._id, amr: ['mfa'], acr: MFA_ACR,
    }).expect(400);
    expect((await transaction(uid))?.stage).toBe('password');
    expect((await transaction(uid))?.assurance).toBeUndefined();
  });

  it.each([
    'https://*.example.test/callback',
    'https://rp.example.test.invalid/callback',
    'https://rp.example.test:443/callback',
    'https://rp.example.test:9443/callback',
    'https://rp.example.test/callback#',
    'https://rp.example.test/Callback',
  ])('renders a local error before starting an interaction for an unregistered redirect %s', async (uri) => {
    const request = authorization(fixture, client, { redirect_uri: uri });
    const result = await fixture.request('get', request.path).redirects(0).expect(400);
    expect(result.text).toContain('invalid_redirect_uri');
    expect(result.headers.location).toBeUndefined();
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['Interaction', 'AuthorizationCode'] } })).toBe(0);
  });

  it('returns a local error when authorization omits the only registered redirect URI', async () => {
    const request = authorization(fixture, client);
    request.params.delete('redirect_uri');
    const denied = await fixture.request('get', request.path).redirects(0).expect(400);
    expect(denied.text).toContain('invalid_request');
    expect(denied.headers.location).toBeUndefined();
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['Interaction', 'AuthorizationCode'] } })).toBe(0);
  });

  it.each([
    { label: 'both fields omitted', challenge: false, method: undefined },
    { label: 'challenge omitted', challenge: false, method: 'S256' },
    { label: 'method omitted', challenge: true, method: undefined },
    { label: 'plain method', challenge: true, method: 'plain' },
  ])('requires S256 PKCE before opening an interaction ($label)', async ({ challenge, method }) => {
    const request = authorization(fixture, client);
    if (!challenge) request.params.delete('code_challenge');
    if (method === undefined) request.params.delete('code_challenge_method');
    else request.params.set('code_challenge_method', method);

    const response = await new ProtocolBrowser(fixture).request('get', request.path);
    const params = callbackParameters(response, request);
    expect(params.get('error')).toBe('invalid_request');
    expect(params.has('code')).toBe(false);
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['Interaction', 'AuthorizationCode'] } })).toBe(0);
  });

  it.each(['omitted', 'empty'])('requires a fresh code when the token request has an %s redirect URI', async (variant) => {
    const flow = await passwordCode();
    const form: Record<string, string> = { grant_type: 'authorization_code', code: flow.code, code_verifier: flow.request.verifier };
    if (variant === 'empty') form.redirect_uri = '';
    const denied = await tokenRequest(fixture, client, form).expect(400);
    expect(denied.body.error).toBe('invalid_request');
    expect(denied.body.id_token).toBeUndefined();
    expect(denied.body.access_token).toBeUndefined();
    expect(denied.body.refresh_token).toBeUndefined();
    const retry = await exchangeCode(fixture, flow.request, flow.code).expect(400);
    expect(retry.body.error).toBe('invalid_grant');
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['AccessToken', 'RefreshToken'] } })).toBe(0);
  });

  it.each(['missing', 'wrong', 'redirect mismatch'] as const)('rejects %s code proof before issuing any token', async (failure) => {
    const flow = await passwordCode();
    const response = failure === 'missing'
      ? await tokenRequest(fixture, client, { grant_type: 'authorization_code', code: flow.code, redirect_uri: client.redirectUri }).expect(400)
      : await exchangeCode(fixture, flow.request, flow.code, failure === 'wrong'
        ? { code_verifier: randomBytes(32).toString('base64url') } : { redirect_uri: 'https://rp.example.test/wrong-callback' }).expect(400);
    expect(response.body.error).toBe('invalid_grant');
    expect(response.body.access_token).toBeUndefined(); expect(response.body.id_token).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AccessToken' })).toBe(0);
  });

  it('binds the code to the chosen callback when two registered URIs differ only in their query', async () => {
    const selected = { ...client, redirectUri: client.redirectUri + '?tenant=alpha' };
    const other = client.redirectUri + '?tenant=beta';
    await fixture.app.get(ClientsService).save({
      clientId: client.clientId, name: 'Two callback RP', redirectUris: [selected.redirectUri, other],
      postLogoutRedirectUris: [], scopes: ['openid', 'profile', 'email'], requireMfa: false,
      consent: 'explicit', tokenEndpointAuthMethod: 'client_secret_basic',
    }, 'operator:cli', { update: true });
    const { browser, request, uid, identity } = await pendingConsent(selected);
    const callback = await submitConsent(browser, uid);
    expect(callbackParameters(callback, request).getAll('tenant')).toEqual(['alpha']);
    const code = authorizationCode(callback, request);
    const wrong = await exchangeCode(fixture, request, code, { redirect_uri: other }).expect(400);
    expect(wrong.body.error).toBe('invalid_grant');
    const result = await exchangeCode(fixture, request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, result.body.id_token, request)).sub).toBe(identity.user.subject);
  });

  const unsupportedParameters = [
    { name: 'resource', value: 'https://api.example.test', error: 'invalid_target' },
    { name: 'audience', value: 'https://api.example.test', error: 'invalid_target' },
    { name: 'authorization_details', value: JSON.stringify([{ type: 'example' }]), error: 'invalid_request' },
    { name: 'dpop_jkt', value: Buffer.alloc(32, 1).toString('base64url'), error: 'invalid_request' },
  ];

  it.each(unsupportedParameters)('rejects unsupported $name at authorization', async ({ name, value, error }) => {
    const request = authorization(fixture, client, { [name]: value });
    const response = await new ProtocolBrowser(fixture).request('get', request.path);
    const params = callbackParameters(response, request);
    expect(params.get('error')).toBe(error);
    expect(params.has('code')).toBe(false);
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['Interaction', 'AuthorizationCode'] } })).toBe(0);
  });

  it.each(unsupportedParameters)('rejects unsupported $name at token exchange and leaves the code consumed', async ({ name, value, error }) => {
    const flow = await passwordCode();
    const rejected = await exchangeCode(fixture, flow.request, flow.code, { [name]: value }).expect(400);
    expect(rejected.body.error).toBe(error); expect(rejected.body.access_token).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AccessToken' })).toBe(0);
    const replay = await exchangeCode(fixture, flow.request, flow.code).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
  });

  it.each(['client_credentials', 'password'])('rejects the disabled %s grant for an authenticated client', async (grantType) => {
    const response = await tokenRequest(fixture, client, { grant_type: grantType }).expect(400);
    expect(response.body.error).toBe('unsupported_grant_type');
    for (const name of ['access_token', 'refresh_token', 'id_token']) {
      expect(response.body).not.toHaveProperty(name);
    }
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['AccessToken', 'RefreshToken', 'ClientCredentials'] } })).toBe(0);
  });

  it.each([
    { scope: 'openid offline_access', prompt: undefined },
    { scope: 'openid', prompt: 'consent' },
  ])('issues only online tokens for scope=$scope and prompt=$prompt', async ({ scope, prompt }) => {
    const rp = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(rp, prompt ? { scope, prompt } : { scope });
    const result = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    expect(result.body.scope).toBe('openid');
    expect(result.body.refresh_token).toBeUndefined();
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'RefreshToken' })).toBe(0);
    const profile = await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${result.body.access_token}`).expect(200);
    expect(profile.body).toEqual({ sub: flow.identity.user.subject });
  });

  it('rejects an offline scope outside the client registration before consent', async () => {
    const request = authorization(fixture, client, { scope: 'openid offline_access', prompt: 'consent' });
    const params = callbackParameters(await new ProtocolBrowser(fixture).request('get', request.path), request);
    expect(params.get('error')).toBe('invalid_scope');
    expect(params.has('code')).toBe(false);
    const objects = fixture.database.collection('oidc_objects');
    expect(await objects.countDocuments({ kind: { $in: ['Interaction', 'AuthorizationCode', 'RefreshToken'] } })).toBe(0);
  });

  it.each(['before exchange', 'after exchange'] as const)('honors offline consent withdrawn %s', async (withdrawal) => {
    const rp = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(rp, { scope: 'openid offline_access', prompt: 'consent' });
    const provider = fixture.app.get(ProviderService).provider;
    const code = await provider.AuthorizationCode.find(flow.code);
    const grant = code?.grantId && await provider.Grant.find(code.grantId);
    if (!grant) throw new Error('Missing approved grant.');
    expect(grant.getOIDCScopeFiltered(['offline_access'])).toBe('offline_access');
    const withdrawOfflineAccess = async () => {
      grant.rejectOIDCScope('offline_access');
      await grant.save();
    };
    if (withdrawal === 'before exchange') await withdrawOfflineAccess();
    const first = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const objects = fixture.database.collection('oidc_objects');
    if (withdrawal === 'before exchange') {
      expect(first.body.scope).toBe('openid');
      expect(first.body.refresh_token).toBeUndefined();
      expect(await objects.countDocuments({ kind: 'RefreshToken' })).toBe(0);
    } else {
      expect(first.body.refresh_token).toBeTypeOf('string');
      await withdrawOfflineAccess();
      const inspection = await tokenRequest(fixture, rp, { token: first.body.refresh_token }, '/oidc/token/introspection').expect(200);
      expect(inspection.body).toEqual({ active: false });
      const denied = await tokenRequest(fixture, rp, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token }).expect(400);
      expect(denied.body.error).toBe('invalid_grant');
      expect(await objects.countDocuments({ kind: 'RefreshToken' })).toBe(1);
      expect(await objects.countDocuments({ kind: 'AccessToken' })).toBe(1);
    }
    const profile = await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${first.body.access_token}`).expect(200);
    expect(profile.body.sub).toBe(flow.identity.user.subject);
  });

  it('rotates refresh credentials twice without changing authentication time, then revokes the family on reuse', async () => {
    const offlineClient = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(offlineClient, { scope: 'openid profile email offline_access', prompt: 'consent' });
    const first = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    expect(typeof first.body.refresh_token).toBe('string');
    const firstClaims = await verifiedIdentityToken(fixture, first.body.id_token, flow.request);
    const provider = fixture.app.get(ProviderService).provider;
    const original = await provider.RefreshToken.find(first.body.refresh_token);
    expect(original?.iiat).toBeTypeOf('number');
    // Cross a real second boundary so resetting auth_time to now cannot pass by coincidence.
    await new Promise<void>((resolve) => setTimeout(resolve, 1100));
    const second = await tokenRequest(fixture, offlineClient, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token }).expect(200);
    const secondClaims = await verifiedIdentityToken(fixture, second.body.id_token, flow.request);
    expect(secondClaims.auth_time).toBe(firstClaims.auth_time);
    expect(secondClaims.amr).toEqual(firstClaims.amr); expect(secondClaims.acr).toBe(firstClaims.acr);
    expect(second.body.refresh_token).not.toBe(first.body.refresh_token);
    const rotated = await provider.RefreshToken.find(second.body.refresh_token);
    expect(rotated?.iiat).toBe(original?.iiat);
    const third = await tokenRequest(fixture, offlineClient, { grant_type: 'refresh_token', refresh_token: second.body.refresh_token }).expect(200);
    expect(third.body.refresh_token).not.toBe(second.body.refresh_token);
    expect((await provider.RefreshToken.find(third.body.refresh_token))?.iiat).toBe(original?.iiat);
    expect((await verifiedIdentityToken(fixture, third.body.id_token, flow.request)).auth_time).toBe(firstClaims.auth_time);
    const replay = await tokenRequest(fixture, offlineClient, { grant_type: 'refresh_token', refresh_token: first.body.refresh_token }).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
    const child = await tokenRequest(fixture, offlineClient, { grant_type: 'refresh_token', refresh_token: third.body.refresh_token }).expect(400);
    expect(child.body.error).toBe('invalid_grant');
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${third.body.access_token}`).expect(401);
  });

  it('denies rotated credentials while the revocation audit waits for delivery', async () => {
    const reader = await fixture.createActor({ roles: ['security_admin'] });
    async function countedRevocations() {
      const response = await fixture.request('get', '/api/v1/internal/metrics', reader).expect(200);
      return Number(response.text.match(/^ksso_refresh_reuse_revocations_total (\d+)$/m)?.[1]);
    }
    const initialCount = await countedRevocations();
    const owner = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(owner, { scope: 'openid offline_access', prompt: 'consent' });
    const first = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const reuse = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
    const second = await tokenRequest(fixture, owner, reuse).expect(200);
    const audit = fixture.app.get(AuditService);
    const append = audit.append.bind(audit);
    const failure = vi.spyOn(audit, 'append').mockImplementation(async (event, session) => {
      if (event.action === 'oidc.grant_revoked') throw new Error('Synthetic revocation audit failure');
      return append(event, session);
    });
    const published = fixture.database.collection('audit_events');
    const pending = fixture.database.collection('grant_revocation_outbox');
    const filter = { action: 'oidc.grant_revoked', 'metadata.clientId': owner.clientId };
    try {
      const denied = await tokenRequest(fixture, owner, reuse).expect(503);
      expect(denied.body.error).toBe('temporarily_unavailable');
      expect(denied.headers['retry-after']).toBe('5');
      expect(denied.body.access_token).toBeUndefined();
      expect(await published.countDocuments(filter)).toBe(0);
      expect(await pending.findOne(filter)).toMatchObject({ requestId: denied.headers['x-request-id'], metadata: { reason: 'refresh_reuse' } });
      expect(await countedRevocations()).toBe(initialCount);
      const introspection = await tokenRequest(fixture, owner, { token: second.body.access_token }, '/oidc/token/introspection').expect(200);
      expect(introspection.body).toEqual({ active: false });
      const rotated = await tokenRequest(fixture, owner, { grant_type: 'refresh_token', refresh_token: second.body.refresh_token }).expect(400);
      expect(rotated.body.error).toBe('invalid_grant');
    } finally { failure.mockRestore(); }
    await fixture.app.get(GrantAuditRecoveryService).drainBatch();
    expect(await published.countDocuments(filter)).toBe(1);
    expect(await pending.countDocuments(filter)).toBe(0);
    expect(await countedRevocations()).toBe(initialCount + 1);
  });

  it.each(['open', 'past the absolute deadline'] as const)('handles reuse of an idle-expired refresh token when its family is %s', async (family) => {
    const owner = await createProtocolClient(fixture, { offline: true });
    const flow = await passwordCode(owner, { scope: 'openid offline_access', prompt: 'consent' });
    const first = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const reuse = { grant_type: 'refresh_token', refresh_token: first.body.refresh_token };
    const rotated = await tokenRequest(fixture, owner, reuse).expect(200);
    // A new code exchange can start a separate refresh chain on the same grant.
    let active = rotated;
    if (family === 'past the absolute deadline') {
      const request = authorization(fixture, owner, { scope: 'openid offline_access', prompt: 'consent' });
      const consent = await beginInteraction(flow.browser, request);
      expect(consent.stage).toBe('consent');
      const code = authorizationCode(await submitConsent(flow.browser, consent.uid), request);
      active = await exchangeCode(fixture, request, code).expect(200);
      const provider = fixture.app.get(ProviderService).provider;
      const previous = await provider.RefreshToken.find(rotated.body.refresh_token);
      expect(previous?.grantId).toBeTruthy();
      expect((await provider.RefreshToken.find(active.body.refresh_token))?.grantId).toBe(previous?.grantId);
    }
    const keys = fixture.app.get(KeyringService);
    const rows = fixture.database.collection('oidc_objects');
    const old = await rows.findOne({ kind: 'RefreshToken', idDigest: keys.digest('oidc:RefreshToken', reuse.refresh_token) });
    if (!old?.consumedAt) throw new Error('Expected a retained, consumed refresh token.');
    const binding = `oidc:RefreshToken:${old._id}`;
    const payload = keys.open<AdapterPayload>(old.payload, binding);
    const now = Math.floor((await fixture.database.primaryTime()).getTime() / 1000);
    const absolute = fixture.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS');
    // Put the primary and API clocks on opposite sides of the recorded family deadline.
    const iiat = now - absolute + (family === 'open' ? 60 : -60);
    await rows.updateOne({ _id: old._id }, { $set: {
      payload: keys.seal({ ...payload, iiat, iat: iiat, exp: now - 1 }, binding),
      expiresAt: new Date((now - 1) * 1000), purgeAt: new Date((iiat + absolute) * 1000),
    } });
    const inspect = (token: string) => tokenRequest(fixture, owner, { token }, '/oidc/token/introspection');
    expect((await inspect(reuse.refresh_token).expect(200)).body.active).toBe(false);
    const stranger = await createProtocolClient(fixture, { offline: true });
    const foreign = await tokenRequest(fixture, stranger, reuse).expect(400);
    expect(foreign.body.error).toBe('invalid_grant');
    await tokenRequest(fixture, { ...owner, secret: 'incorrect-fixture-secret' }, reuse).expect(401);
    expect((await inspect(active.body.access_token).expect(200)).body.active).toBe(true);
    expect(await fixture.database.collection('revoked_grants').countDocuments()).toBe(0);

    const apiTime = (now + (family === 'open' ? 120 : -120)) * 1000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(apiTime);
    try {
      const replay = await tokenRequest(fixture, owner, reuse).expect(400);
      expect(replay.body.error).toBe('invalid_grant');
    } finally { clock.mockRestore(); }
    expect((await inspect(active.body.access_token).expect(200)).body.active).toBe(family !== 'open');
    const child = await tokenRequest(fixture, owner, { grant_type: 'refresh_token', refresh_token: active.body.refresh_token });
    if (family === 'open') {
      expect(child.status).toBe(400);
      expect(child.body.error).toBe('invalid_grant');
      expect(await fixture.database.collection('revoked_grants').countDocuments({ reason: 'refresh_reuse' })).toBe(1);
    } else {
      expect(child.status).toBe(200);
      expect(await fixture.database.collection('revoked_grants').countDocuments()).toBe(0);
    }
  });

  it('returns login_required for prompt=none without creating an interaction', async () => {
    const request = authorization(fixture, client, { prompt: 'none' });
    const response = await new ProtocolBrowser(fixture).request('get', request.path);
    const params = callbackParameters(response, request);
    expect(params.get('error')).toBe('login_required'); expect(params.has('code')).toBe(false);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Interaction' })).toBe(0);
  });

  const signedOut = 'https://rp.example.test/signed-out?lang=en';

  async function logoutForm(browser: ProtocolBrowser, params: URLSearchParams, destination: string) {
    const page = await browser.request('get', '/oidc/session/end?' + params).expect(200);
    expect(page.headers['referrer-policy']).toBe('strict-origin');
    const action = /<form id="op\.logoutForm" method="post" action="([^"]+)"/.exec(page.text)?.[1];
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(page.text)?.[1];
    if (!xsrf || !action || action !== fixture.settings.issuer + '/session/end/confirm') throw new Error('Missing provider logout confirmation form.');
    expect(page.headers['cache-control']).toContain('no-store');
    const formPolicy = String(page.headers['content-security-policy']).split(';').map((value) => value.trim()).filter((value) => value.startsWith('form-action'));
    expect(formPolicy).toEqual([`form-action 'self' ${new URL(destination).origin}`]);
    return { action, xsrf };
  }

  async function logoutFlow({ destination = signedOut, includeState = true, offline = false } = {}) {
    const rp = await createProtocolClient(fixture, { postLogoutRedirectUris: [destination], offline });
    const flow = await passwordCode(rp, offline ? { scope: 'openid offline_access', prompt: 'consent' } : {});
    const tokens = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const state = 'logout + / state';
    const params = new URLSearchParams({ client_id: rp.clientId, id_token_hint: tokens.body.id_token, post_logout_redirect_uri: destination });
    if (includeState) params.set('state', state);
    const form = await logoutForm(flow.browser, params, destination);
    return { ...flow, ...form, rp, tokens, params, state };
  }

  it.each(['rp', 'browser'] as const)('applies %s logout to session-bound tokens across two applications', async (scope) => {
    const first = await passwordCode(client);
    const firstTokens = await exchangeCode(fixture, first.request, first.code).expect(200);
    const destination = 'https://second.example.test/signed-out';
    const second = await createProtocolClient(fixture, { redirectUri: 'https://second.example.test/login/callback', postLogoutRedirectUris: [destination] });
    const request = authorization(fixture, second);
    const interaction = await beginInteraction(first.browser, request);
    expect(interaction.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(first.browser, interaction.uid), request);
    const secondTokens = await exchangeCode(fixture, request, code).expect(200);
    const userInfo = (token: string) => fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${token}`);
    for (const tokens of [firstTokens, secondTokens]) {
      expect((await userInfo(tokens.body.access_token).expect(200)).body.sub).toBe(first.identity.user.subject);
    }

    const params = new URLSearchParams({ client_id: second.clientId, id_token_hint: secondTokens.body.id_token, post_logout_redirect_uri: destination });
    const { action, xsrf } = await logoutForm(first.browser, params, destination);
    const form = scope === 'browser' ? { xsrf, logout: 'yes' } : { xsrf };
    await first.browser.request('post', action, form, 'form').expect(303).expect('Location', destination);
    await userInfo(secondTokens.body.access_token).expect(401);
    await userInfo(firstTokens.body.access_token).expect(scope === 'browser' ? 401 : 200);
    const silent = authorization(fixture, client, { prompt: 'none' });
    const response = await first.browser.request('get', silent.path);
    if (scope === 'browser') expect(callbackParameters(response, silent).get('error')).toBe('login_required');
    else expect(authorizationCode(response, silent)).toBeTruthy();
  });

  it('requires a same-origin confirmation and keeps the logout form usable after a rejected request', async () => {
    const flow = await logoutFlow();
    const form = { xsrf: flow.xsrf, logout: 'yes' };
    const localReferer = fixture.settings.issuer + '/session/end';
    // Exercise a path variant as well as the canonical form target.
    const action = flow.action.replace('/session/end/confirm', '/Session/End/Confirm/');
    const post = () => flow.browser.request('post', action, form, 'form');
    for (const { origin, referer, fetchSite } of [
      { origin: 'https://other.example.test', referer: localReferer },
      { origin: 'null', referer: localReferer },
      {},
      { referer: 'https://other.example.test/' },
      { origin: fixture.settings.origin, fetchSite: 'cross-site' },
    ]) {
      const request = post().unset('Origin');
      if (origin) request.set('Origin', origin);
      if (referer) request.set('Referer', referer);
      if (fetchSite) request.set('Sec-Fetch-Site', fetchSite);
      const denied = await request.expect(403);
      expect(denied.body.error).toBe('invalid_request');
      expect(denied.headers.location).toBeUndefined();
    }
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${flow.tokens.body.access_token}`).expect(200);
    const completed = await post().unset('Origin').set('Referer', localReferer).expect(303);
    const expected = new URL(signedOut);
    expected.searchParams.set('state', flow.state);
    expect(completed.headers.location).toBe(expected.href);
    expect(completed.headers['referrer-policy']).toBe('no-referrer');
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${flow.tokens.body.access_token}`).expect(401);
  });

  it('accepts the provider confirmation once, returns the registered URI and state, and ends SSO', async () => {
    const flow = await logoutFlow();
    const rejected = await flow.browser.request('post', flow.action, {}, 'form').expect(400);
    expect(rejected.headers.location).toBeUndefined();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'oidc.end_session_confirm.error' })).toBe(1);
    const response = await flow.browser.request('post', flow.action, { xsrf: flow.xsrf, logout: 'yes' }, 'form').expect(303);
    const expected = new URL(signedOut);
    expected.searchParams.set('state', flow.state);
    expect(response.headers.location).toBe(expected.href);
    await flow.browser.request('post', flow.action, { xsrf: flow.xsrf, logout: 'yes' }, 'form').expect(400);
    const silent = authorization(fixture, flow.rp, { prompt: 'none' });
    expect(callbackParameters(await flow.browser.request('get', silent.path), silent).get('error')).toBe('login_required');
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${flow.tokens.body.access_token}`).expect(401);
  });

  it('ends browser SSO while an explicitly approved offline grant can still refresh', async () => {
    const flow = await logoutFlow({ offline: true });
    expect(flow.tokens.body.refresh_token).toBeTypeOf('string');
    await flow.browser.request('post', flow.action, { xsrf: flow.xsrf, logout: 'yes' }, 'form').expect(303);
    const silent = authorization(fixture, flow.rp, { prompt: 'none' });
    expect(callbackParameters(await flow.browser.request('get', silent.path), silent).get('error')).toBe('login_required');
    const refresh = await tokenRequest(fixture, flow.rp, { grant_type: 'refresh_token', refresh_token: flow.tokens.body.refresh_token }).expect(200);
    expect(refresh.body.refresh_token).toBeTypeOf('string');
    expect(refresh.body.refresh_token).not.toBe(flow.tokens.body.refresh_token);
  });

  it('keeps SSO under a replacement session ID when only the requesting RP signs out', async () => {
    const flow = await logoutFlow();
    const objects = fixture.database.collection('oidc_objects');
    const live = { kind: 'Session', accountId: flow.identity.user._id, destroyedAt: { $exists: false } };
    const before = await objects.findOne(live);
    expect(before?.uidDigest).toBeTypeOf('string');
    const response = await flow.browser.request('post', flow.action, { xsrf: flow.xsrf }, 'form').expect(303);
    const expected = new URL(signedOut);
    expected.searchParams.set('state', flow.state);
    expect(response.headers.location).toBe(expected.href);
    const after = await objects.findOne(live);
    expect(after?.uidDigest).toBe(before!.uidDigest);
    expect(after?.idDigest).not.toBe(before!.idDigest);
    expect((await objects.findOne({ _id: before!._id }))?.destroyedAt).toBeInstanceOf(Date);
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${flow.tokens.body.access_token}`).expect(401);
    const next = await beginInteraction(flow.browser, authorization(fixture, flow.rp));
    expect(next.stage).toBe('consent');
  });

  it.each(['changed query', 'changed registered state', 'removed local URI', 'disabled'] as const)('uses the local completion page after a client policy change: %s', async (change) => {
    const destination = change === 'removed local URI' ? fixture.settings.issuer + '/auth/previously-registered' : signedOut;
    const flow = await logoutFlow({ destination, includeState: change !== 'removed local URI' });
    const clients = fixture.app.get(ClientsService);
    if (change === 'disabled') await clients.setStatus(flow.rp.clientId, 'disabled', 'operator:cli');
    else await clients.save({
      clientId: flow.rp.clientId, name: 'Updated RP', redirectUris: [flow.rp.redirectUri],
      postLogoutRedirectUris: [change === 'changed registered state' ? signedOut + '&state=registered' : signedOut.replace('lang=en', 'lang=vi')], scopes: ['openid', 'profile', 'email'],
      requireMfa: false, consent: 'explicit', tokenEndpointAuthMethod: 'client_secret_basic',
    }, 'operator:cli', { update: true });
    const response = await flow.browser.request('post', flow.action, { xsrf: flow.xsrf, logout: 'yes' }, 'form').expect(303);
    expect(response.headers.location).toBe(fixture.settings.issuer + '/session/end/success');
    expect(response.text).not.toContain(destination);
    await flow.browser.request('get', response.headers.location!).expect(200);
  });

  it.each(['browser', 'RP only'] as const)('uses local completion when the client is disabled during %s logout', async (scope) => {
    const flow = await logoutFlow();
    const adapter = fixture.app.get(MongoAdapterService);
    const destroy = adapter.destroy.bind(adapter);
    let disabled = false;
    const hook = vi.spyOn(adapter, 'destroy').mockImplementation(async (kind, id) => {
      await destroy(kind, id);
      if (kind === 'Session' && !disabled) {
        await fixture.app.get(ClientsService).setStatus(flow.rp.clientId, 'disabled', 'operator:cli');
        disabled = true;
      }
    });
    try {
      const form = scope === 'browser' ? { xsrf: flow.xsrf, logout: 'yes' } : { xsrf: flow.xsrf };
      const response = await flow.browser.request('post', flow.action, form, 'form').expect(303);
      expect(disabled).toBe(true);
      expect(response.headers.location).toBe(fixture.settings.issuer + '/session/end/success');
      expect(response.text).not.toContain(signedOut);
      const live = await fixture.database.collection('oidc_objects').countDocuments({
        kind: 'Session', accountId: flow.identity.user._id, destroyedAt: { $exists: false },
      });
      expect(live).toBe(scope === 'browser' ? 0 : 1);
    } finally { hook.mockRestore(); }
  });

  it.each(['same', 'different'] as const)('returns to the provider-created interaction when switching accounts for the %s RP', async (which) => {
    const first = await passwordCode(client, { scope: 'openid email' });
    const provider = fixture.app.get(ProviderService).provider;
    const oldGrantId = (await provider.AuthorizationCode.find(first.code))?.grantId;
    if (!oldGrantId) throw new Error('Missing first account grant.');
    const previous = await exchangeCode(fixture, first.request, first.code).expect(200);
    const rp = which === 'same' ? client : await createProtocolClient(fixture);
    const request = authorization(fixture, rp, { prompt: 'login', scope: 'openid profile' });
    const login = await beginInteraction(first.browser, request);
    expect((await provider.Interaction.find(login.uid))?.grantId).toBe(which === 'same' ? oldGrantId : undefined);
    const second = await createPasswordIdentity(fixture);
    await submitPassword(first.browser, login.uid, second).expect(200);
    const form = await submitConsent(first.browser, login.uid);
    expect(form.status).toBe(200);
    expect(form.headers['referrer-policy']).toBe('strict-origin');
    const newGrantId = (await provider.Interaction.find(login.uid))?.result?.consent?.grantId;
    if (!newGrantId || newGrantId === oldGrantId) throw new Error('Account change did not create a separate grant.');
    const oldGrant = await provider.Grant.find(oldGrantId);
    expect(oldGrant?.accountId).toBe(first.identity.user._id);
    expect(oldGrant?.getOIDCScope().split(' ').sort()).toEqual(['email', 'openid']);
    const newGrant = await provider.Grant.find(newGrantId);
    expect(newGrant?.accountId).toBe(second.user._id);
    expect(newGrant?.getOIDCScope().split(' ').sort()).toEqual(['openid', 'profile']);
    const action = /<form method="post" action="([^"]+)"/.exec(form.text)?.[1];
    const xsrf = /name="xsrf" value="([^"]+)"/.exec(form.text)?.[1];
    if (!action || action !== fixture.settings.issuer + '/session/end/confirm' || !xsrf) throw new Error('Missing account-switch confirmation.');
    await first.browser.request('post', action, {}, 'form').expect(400);
    const confirmation = await first.browser.request('post', action, { xsrf, logout: 'yes' }, 'form').expect(303);
    const resume = fixture.settings.issuer + '/auth/' + login.uid;
    expect(confirmation.headers.location).toBe(resume);
    const code = authorizationCode(await first.browser.request('get', resume), request);
    expect((await provider.AuthorizationCode.find(code))?.grantId).toBe(newGrantId);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, tokens.body.id_token, request)).sub).toBe(second.user.subject);
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${previous.body.access_token}`).expect(401);
  });

  it('retains the grant when the same account completes fresh login for the same RP', async () => {
    const first = await passwordCode(client, { scope: 'openid' });
    const provider = fixture.app.get(ProviderService).provider;
    const previous = await provider.AuthorizationCode.find(first.code);
    if (!previous?.grantId) throw new Error('Missing initial grant.');
    const request = authorization(fixture, client, { prompt: 'login', scope: 'openid profile' });
    const { uid } = await beginInteraction(first.browser, request);
    await submitPassword(first.browser, uid, first.identity).expect(200);
    const code = authorizationCode(await submitConsent(first.browser, uid), request);
    expect((await provider.AuthorizationCode.find(code))?.grantId).toBe(previous.grantId);
    expect((await provider.Grant.find(previous.grantId))?.getOIDCScope().split(' ').sort()).toEqual(['openid', 'profile']);
    await exchangeCode(fixture, request, code).expect(200);
  });

  it.each(['retired', 'idle-expired'] as const)('rejects an RP-only logout rotation when the original session is %s before save', async (state) => {
    const flow = await logoutFlow();
    const objects = fixture.database.collection('oidc_objects');
    const adapter = fixture.app.get(MongoAdapterService);
    const destroy = adapter.destroy.bind(adapter);
    let changed = false;
    const lastSeenAt = new Date(Date.now() - (fixture.settings.get('KSSO_SESSION_IDLE_SECONDS') + 60) * 1000);
    const intercept = vi.spyOn(adapter, 'destroy').mockImplementation(async (kind, id) => {
      if (kind === 'Session' && !changed) {
        const match = { kind, idDigest: fixture.app.get(KeyringService).digest('oidc:Session', id), destroyedAt: { $exists: false } };
        const updated = state === 'retired'
          ? await objects.updateOne(match, { $set: { destroyedAt: new Date() }, $unset: { uidDigest: '' } })
          : await objects.updateOne(match, { $set: { lastSeenAt } });
        changed = updated.modifiedCount === 1;
      }
      return destroy(kind, id);
    });
    try {
      const response = await flow.browser.request('post', flow.action, { xsrf: flow.xsrf }, 'form').expect(400);
      expect(changed).toBe(true);
      expect(response.headers.location).toBeUndefined();
    } finally { intercept.mockRestore(); }
    const remaining = await objects.find({ kind: 'Session', accountId: flow.identity.user._id, destroyedAt: { $exists: false } }).toArray();
    expect(remaining).toHaveLength(state === 'retired' ? 0 : 1);
    if (state === 'idle-expired') expect(remaining[0].lastSeenAt).toEqual(lastSeenAt);
  });

  it('rejects an unregistered post-logout URI at initiation', async () => {
    const flow = await logoutFlow();
    flow.params.set('post_logout_redirect_uri', signedOut + '&extra=1');
    const response = await flow.browser.request('get', '/oidc/session/end?' + flow.params).expect(400);
    expect(response.headers.location).toBeUndefined();
    expect(response.headers['content-security-policy']).toMatch(/(?:^|;)\s*form-action 'self'(?:;|$)/);
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${flow.tokens.body.access_token}`).expect(200);
  });

  it('extends idle time for browser authorization and leaves it unchanged for token and UserInfo requests', async () => {
    const flow = await passwordCode();
    const objects = fixture.database.collection('oidc_objects');
    const match = { kind: 'Session', accountId: flow.identity.user._id, destroyedAt: { $exists: false } };
    const previous = new Date(Date.now() - 60_000);
    const session = await objects.findOneAndUpdate(match, { $set: { lastSeenAt: previous } }, { returnDocument: 'after' });
    if (!session) throw new Error('Missing fixture SSO session.');
    const tokens = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${tokens.body.access_token}`).expect(200);
    expect((await objects.findOne(match))?.lastSeenAt).toEqual(previous);

    const silent = authorization(fixture, client, { prompt: 'none' });
    expect(authorizationCode(await flow.browser.request('get', silent.path), silent)).toBeTypeOf('string');
    const touched = await objects.findOne(match);
    expect(touched?.lastSeenAt?.getTime()).toBeGreaterThan(previous.getTime());
    expect(touched?.expiresAt).toEqual(session.expiresAt);
  });

  it.each([
    { age: 90, clockOffset: -90, permitted: false },
    { age: 5, clockOffset: 90, permitted: true },
  ])('checks a $age-second SSO session against max_age=60 with an API clock offset of $clockOffset seconds', async ({ age, clockOffset, permitted }) => {
    const flow = await passwordCode();
    const objects = fixture.database.collection('oidc_objects');
    const session = (await objects.findOne({ kind: 'Session', accountId: flow.identity.user._id, destroyedAt: { $exists: false } }))!;
    const keys = fixture.app.get(KeyringService);
    const binding = `oidc:Session:${session._id}`;
    const payload = keys.open<AdapterPayload>(session.payload, binding);
    const now = (await fixture.database.primaryTime()).getTime();
    const authTime = Math.floor(now / 1000) - age;
    await objects.updateOne({ _id: session._id }, { $set: { payload: keys.seal({ ...payload, loginTs: authTime }, binding) } });
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now + clockOffset * 1000);
      const silent = authorization(fixture, client, { prompt: 'none', max_age: '60' });
      const response = await flow.browser.request('get', silent.path);
      if (permitted) {
        const code = authorizationCode(response, silent);
        const tokens = await exchangeCode(fixture, silent, code).expect(200);
        expect((await verifiedIdentityToken(fixture, tokens.body.id_token, silent)).auth_time).toBe(authTime);
      } else {
        const params = callbackParameters(response, silent);
        expect(params.get('error')).toBe('login_required');
        expect(params.has('code')).toBe(false);
        const interactive = await beginInteraction(flow.browser, authorization(fixture, client, { max_age: '60' }));
        expect(interactive.stage).toBe('password');
      }
    } finally { vi.useRealTimers(); }
  });

  it('requires a new password interaction for prompt=login even with a usable SSO session', async () => {
    const flow = await passwordCode();
    await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const next = await beginInteraction(flow.browser, authorization(fixture, client, { prompt: 'login' }));
    expect(next.stage).toBe('password');
    expect((await transaction(next.uid))?.assurance).toBeUndefined();
  });

  it('rejects a wrong client secret before consuming an authorization code', async () => {
    const flow = await passwordCode();
    const response = await tokenRequest(fixture, { ...client, secret: randomBytes(32).toString('base64url') }, {
      grant_type: 'authorization_code', code: flow.code, redirect_uri: client.redirectUri, code_verifier: flow.request.verifier,
    }).expect(401);
    expect(response.body.error).toBe('invalid_client');
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AccessToken' })).toBe(0);
    await exchangeCode(fixture, flow.request, flow.code).expect(200);
  });

  it('prevents another client from introspecting or revoking an owned token', async () => {
    const flow = await passwordCode();
    const response = await exchangeCode(fixture, flow.request, flow.code).expect(200);
    const other = await createProtocolClient(fixture);
    const body = { token: response.body.access_token as string, token_type_hint: 'access_token' };
    const hidden = await tokenRequest(fixture, other, body, '/oidc/token/introspection').expect(200);
    expect(hidden.body).toEqual({ active: false });
    await tokenRequest(fixture, other, body, '/oidc/token/revocation').expect(200);
    const owner = await tokenRequest(fixture, client, body, '/oidc/token/introspection').expect(200);
    expect(owner.body).toMatchObject({ active: true, sub: flow.identity.user.subject, client_id: client.clientId });
    await tokenRequest(fixture, client, body, '/oidc/token/revocation').expect(200);
    const revoked = await tokenRequest(fixture, client, body, '/oidc/token/introspection').expect(200);
    expect(revoked.body).toEqual({ active: false });
  });

  it('renders a form_post callback with exact destination CSP and retained inline script hash', async () => {
    const identity = await createPasswordIdentity(fixture);
    const browser = new ProtocolBrowser(fixture);
    const request = authorization(fixture, client, { response_mode: 'form_post' });
    const { uid } = await beginInteraction(browser, request);
    await submitPassword(browser, uid, identity).expect(200);
    const response = await submitConsent(browser, uid);
    expect(response.status).toBe(200);
    expect(response.text).toContain(`action="${client.redirectUri}"`);
    expect(response.text).toContain(`name="state" value="${request.state}"`);
    const csp = response.headers['content-security-policy'] as string;
    expect(csp.split(';').map((part) => part.trim()).filter((part) => part.startsWith('form-action'))).toEqual(['form-action https://rp.example.test']);
    expect(csp).toMatch(/script-src[^;]*'sha256-[^']+'/);
    expect(csp).toContain("frame-ancestors 'none'");
    const code = /name="code" value="([A-Za-z0-9_.-]+)"/.exec(response.text)?.[1];
    if (!code) throw new Error('The form_post document did not contain an authorization code.');
    await exchangeCode(fixture, request, code).expect(200);
  });

  it('measures initial authorization requests, completed code responses and token endpoint outcomes', async () => {
    const reader = await fixture.createActor({ roles: ['security_admin'] });
    async function scrape() {
      const { text } = await fixture.request('get', '/api/v1/internal/metrics', reader).expect(200);
      return {
        started: Number(text.match(/^ksso_oidc_authorization_requests_total (\d+)$/m)?.[1]),
        completed: Number(text.match(/^ksso_oidc_authorization_completions_total (\d+)$/m)?.[1]),
        tokens: Number(text.match(/^ksso_oidc_token_responses_total\{outcome="success"\} (\d+)$/m)?.[1]),
        errors: Number(text.match(/^ksso_oidc_token_responses_total\{outcome="failure"\} (\d+)$/m)?.[1]),
      };
    }
    const initial = await scrape();
    for (const count of Object.values(initial)) expect(Number.isSafeInteger(count)).toBe(true);
    const flow = await pendingConsent();
    expect(await scrape()).toEqual({ ...initial, started: initial.started + 1 });
    const code = authorizationCode(await submitConsent(flow.browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    await tokenRequest(fixture, client, { token: tokens.body.access_token }, '/oidc/token/introspection').expect(200);
    await tokenRequest(fixture, client, { grant_type: 'authorization_code' }, '/oidc/TOKEN/').expect(400);

    const silent = authorization(fixture, client, { prompt: 'none', response_mode: 'form_post' });
    const form = await flow.browser.request('get', silent.path).expect(200);
    expect(form.text).toContain('name="code"');

    const noSession = authorization(fixture, client, { prompt: 'none' });
    const error = callbackParameters(await new ProtocolBrowser(fixture).request('get', noSession.path), noSession);
    expect(error.get('error')).toBe('login_required');
    expect(await scrape()).toEqual({
      started: initial.started + 3, completed: initial.completed + 2,
      tokens: initial.tokens + 1, errors: initial.errors + 1,
    });

    // Failure in the response path after the provider generated a code must not count as a completion.
    const provider = fixture.app.get(ProviderService).provider;
    const failAfterIssuance = () => { throw new errors.AccessDenied('Synthetic response failure'); };
    provider.once('authorization.success', failAfterIssuance);
    try {
      const retry = authorization(fixture, client, { prompt: 'none' });
      const replaced = callbackParameters(await flow.browser.request('get', retry.path), retry);
      expect(replaced.get('error')).toBe('access_denied');
      expect(replaced.has('code')).toBe(false);
      expect(await scrape()).toEqual({
        started: initial.started + 4, completed: initial.completed + 2,
        tokens: initial.tokens + 1, errors: initial.errors + 1,
      });
    } finally { provider.removeListener('authorization.success', failAfterIssuance); }
  });

  it('replaces a protocol error redirect with 503 when its failure audit cannot be persisted', async () => {
    const request = authorization(fixture, client);
    request.params.delete('nonce');
    const failure = failAudit('oidc.authorization.error');
    try {
      const response = await fixture.request('get', `/oidc/auth?${request.params}`).redirects(0).expect(503);
      expect(response.headers.location).toBeUndefined();
      expect(response.headers['retry-after']).toBe('5');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.text).not.toContain('Synthetic audit write failure');
      expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    } finally { failure.mockRestore(); }
  });
});
