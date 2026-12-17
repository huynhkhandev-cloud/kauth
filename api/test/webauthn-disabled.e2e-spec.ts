import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { KeyringService } from '../src/security/keyring.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import {
  authorization, authorizationCode, beginInteraction, callbackParameters, createPasswordIdentity,
  createProtocolClient, enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent,
  submitPassword, totpCode, verifiedIdentityToken, type PasswordIdentity, type ProtocolClient,
} from './support/oidc-flow.js';
import { SoftwareAuthenticator } from './support/software-authenticator.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';

describe('disabled WebAuthn preserves enrolled account MFA policy', () => {
  let fixture: HttpFixture;
  let identity: PasswordIdentity;
  let client: ProtocolClient;
  let browser: ProtocolBrowser;
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    expect(fixture.settings.get('KSSO_WEBAUTHN_ENABLED')).toBe(false);
    identity = await createPasswordIdentity(fixture);
    client = await createProtocolClient(fixture, { requireMfa: false });
    browser = new ProtocolBrowser(fixture);
  });
  afterAll(async () => { await fixture?.close(); });

  async function password() {
    const request = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, request);
    const response = await submitPassword(browser, uid, identity).expect(200);
    return { uid, request, stage: response.body.stage as string };
  }

  it('keeps a key-only account at MFA and rejects ceremonies without consuming a retained challenge', async () => {
    const seeded = await seedSecurityKey(fixture, identity.user);
    const flow = await password(); expect(flow.stage).toBe('mfa');
    const context = await browser.request('get', `/interaction/${flow.uid}/context`).expect(200);
    expect(context.body).toMatchObject({ stage: 'mfa', webauthnEnabled: false });
    const keys = fixture.app.get(KeyringService);
    const transaction = await fixture.database.collection('authentication_transactions').findOne({ uidDigest: keys.digest('interaction', flow.uid) });
    if (!transaction) throw new Error('The isolated interaction is missing.');
    const token = randomBytes(32).toString('base64url'); const expected = randomBytes(32).toString('base64url');
    const id = randomUUID(); const expiresAt = new Date(Date.now() + 300000);
    // Model a challenge issued before a deployment disabled the verifier.
    await fixture.database.collection('webauthn_challenges').insertOne({
      _id: id, digest: keys.digest('webauthn', token), userId: identity.user._id, binding: transaction._id,
      purpose: 'authentication', challenge: keys.seal({ challenge: expected, credentialVersion: identity.user.credentialVersion, sessionVersion: identity.user.sessionVersion }, `webauthn:${id}`),
      attempts: 0, expiresAt, purgeAt: expiresAt,
    });
    expect((await browser.request('post', `/interaction/${flow.uid}/webauthn/options`, {}).expect(404)).body.error.code).toBe('not_enabled');
    const assertion = seeded.authenticator.authentication(expected);
    expect((await browser.request('post', `/interaction/${flow.uid}/webauthn/verify`, { challengeToken: token, response: assertion }).expect(404)).body.error.code).toBe('not_enabled');
    const retained = await fixture.database.collection('webauthn_challenges').findOne({ _id: id });
    expect(retained?.consumedAt).toBeUndefined(); expect(retained?.completedAt).toBeUndefined(); expect(retained?.attempts).toBe(0);
    expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: seeded.credential._id })).toEqual(seeded.credential);
    await browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(409);
    await browser.request('post', `/interaction/${flow.uid}/totp/enroll`, {}).expect(409);
    expect((await browser.context(flow.uid)).stage).toBe('mfa');
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
  });

  it('continues to allow password-only authentication when no factor is enrolled and policy permits it', async () => {
    const flow = await password(); expect(flow.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request)).amr).toEqual(['pwd']);
  });

  it('allows an already enrolled TOTP as the alternative to the disabled key verifier', async () => {
    await seedSecurityKey(fixture, identity.user);
    const secret = await enrollExistingTotp(fixture, identity.user);
    const flow = await password(); expect(flow.stage).toBe('mfa');
    await browser.request('post', `/interaction/${flow.uid}/totp/verify`, { code: totpCode(secret) }).expect(200);
    const code = authorizationCode(await submitConsent(browser, flow.uid), flow.request);
    const tokens = await exchangeCode(fixture, flow.request, code).expect(200);
    expect((await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request)).amr).toEqual(['pwd', 'otp', 'mfa']);
  });

  it('preserves the last usable TOTP for an administrator with a disabled security key', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const userId = actor.user._id;
    await seedSecurityKey(fixture, actor.user);
    await enrollExistingTotp(fixture, actor.user);
    await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(userId, session));
    const factors = await fixture.request('get', '/api/v1/me/mfa', actor).expect(200);
    expect(factors.body.totp.id).toEqual(expect.any(String));
    expect(factors.body.remainingRecoveryCodes).toBe(10);

    const result = await fixture.request('delete', '/api/v1/me/mfa/totp', actor).send({}).expect(409);
    expect(result.body.error.code).toBe('factor_required');
    const retained = await fixture.request('get', '/api/v1/me/mfa', actor).expect(200);
    expect(retained.body).toEqual(factors.body);
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: userId, action: 'account.factor_changed' })).toBe(0);
  });

  it.each([false, true])('checks for a usable factor before an admin removes a disabled security key, active TOTP: %s', async (hasTotp) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const userId = actor.user._id;
    const { credential } = await seedSecurityKey(fixture, actor.user);
    const retained = await seedSecurityKey(fixture, actor.user);
    if (hasTotp) await enrollExistingTotp(fixture, actor.user);
    await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(userId, session));

    const request = fixture.request('delete', `/api/v1/me/mfa/webauthn/${credential._id}`, actor).send({});
    const keys = fixture.database.collection('webauthn_credentials');
    if (hasTotp) {
      await request.expect(204);
      expect(await keys.findOne({ _id: credential._id })).toBeNull();
      await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
    } else {
      expect((await request.expect(409)).body.error.code).toBe('factor_required');
      expect(await keys.findOne({ _id: credential._id })).toEqual(credential);
      await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    }
    expect(await keys.findOne({ _id: retained.credential._id })).toEqual(retained.credential);
    expect(await fixture.database.collection('recovery_codes').countDocuments({ userId })).toBe(10);
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: userId, action: 'account.factor_changed' })).toBe(hasTotp ? 1 : 0);
  });

  it.each(['options', 'confirm'] as const)('does not allow disabled registration %s', async (endpoint) => {
    const actor = await fixture.createActor();
    const authenticator = new SoftwareAuthenticator(fixture.settings.origin, actor.user.subject);
    const body = endpoint === 'options' ? {} : {
      challengeToken: randomBytes(32).toString('base64url'), name: 'Disabled key', response: authenticator.registration('synthetic-challenge'),
    };
    expect((await fixture.request('post', `/api/v1/me/mfa/webauthn/${endpoint}`, actor).send(body).expect(404)).body.error.code).toBe('not_enabled');
    expect(await fixture.database.collection('webauthn_challenges').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('webauthn_credentials').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toMatchObject({ credentialVersion: actor.user.credentialVersion, sessionVersion: actor.user.sessionVersion });
  });

  it('does not reuse a weaker existing SSO session after enrolled-key policy becomes visible', async () => {
    const flow = await password(); expect(flow.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, flow.uid), flow.request);
    await exchangeCode(fixture, flow.request, code).expect(200);
    // Inject legacy state without a version bump to exercise the provider's SSO
    // policy check separately from normal enrollment's session revocation.
    await seedSecurityKey(fixture, identity.user);
    const request = authorization(fixture, client, { prompt: 'none' });
    const parameters = callbackParameters(await browser.request('get', request.path), request);
    expect(parameters.get('error')).toBe('login_required'); expect(parameters.has('code')).toBe(false);
    const interactive = await beginInteraction(browser, authorization(fixture, client));
    expect(interactive.stage).toBe('password');
    expect((await submitPassword(browser, interactive.uid, identity).expect(200)).body.stage).toBe('mfa');
  });

  it.each(['totp', 'webauthn'] as const)('rechecks newly visible %s policy at final consent', async (factor) => {
    const flow = await password(); expect(flow.stage).toBe('consent');
    // These fixture mutations deliberately preserve account versions so the
    // final policy check, rather than version invalidation, is under inspection.
    if (factor === 'totp') await enrollExistingTotp(fixture, identity.user);
    else await seedSecurityKey(fixture, identity.user);
    const response = await browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(403);
    expect(response.body.error.code).toBe('mfa_required');
    expect(response.body).not.toHaveProperty('redirectTo');
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.completed' })).toBe(0);
  });
});
