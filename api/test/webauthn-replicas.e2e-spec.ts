import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { _verifySignatureInternals } from '@simplewebauthn/server/helpers';
import { AuthorizationService } from '../src/authorization/authorization.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { MFA_ACR } from '../src/oidc/provider.service.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, submitPassword, verifiedIdentityToken,
} from './support/oidc-flow.js';
import { createReplicaCluster } from './support/replica-cluster.js';
import { SoftwareAuthenticator } from './support/software-authenticator.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';

describe('WebAuthn across two API processes', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  beforeAll(async () => { cluster = await createReplicaCluster({ webauthn: true }); });
  beforeEach(async () => { await cluster.shared.reset(); });
  afterAll(async () => { await cluster?.close(); });

  it.each(['TOTP', 'security key'] as const)('retains the other factor when a peer removes the administrator’s %s first', async (removed) => {
    const { owner, peer } = cluster;
    const actor = await owner.createActor({ roles: ['security_admin'] });
    const userId = actor.user._id;
    const db = owner.database;
    await enrollExistingTotp(owner, actor.user);
    const { credential } = await seedSecurityKey(owner, actor.user);
    await db.transaction((session) => owner.app.get(RecoveryCodesService).replace(userId, session));
    const totpPath = '/api/v1/me/mfa/totp';
    const keyPath = '/api/v1/me/mfa/webauthn/' + credential._id;
    const removeTotp = removed === 'TOTP';
    const auth = owner.app.get(AuthorizationService);
    const lock = auth.lock.bind(auth);
    const overlap = vi.spyOn(auth, 'lock').mockImplementationOnce(async (principal, session, options) => {
      // Start the local transaction snapshot before the peer retires its factor and this session.
      expect(await db.collection('webauthn_credentials').findOne({ _id: credential._id }, { session })).toBeTruthy();
      await peer.request('delete', removeTotp ? totpPath : keyPath, actor).send({}).expect(204);
      return lock(principal, session, options);
    });
    try {
      await owner.request('delete', removeTotp ? keyPath : totpPath, actor).send({}).expect(401);
      expect(overlap).toHaveBeenCalled();
    } finally { overlap.mockRestore(); }
    expect(await db.collection('mfa_factors').countDocuments({ userId, status: 'active' })).toBe(removeTotp ? 0 : 1);
    expect(await db.collection('webauthn_credentials').countDocuments({ userId })).toBe(removeTotp ? 1 : 0);
    expect(await db.collection('recovery_codes').countDocuments({ userId })).toBe(10);
    expect(await db.collection('audit_events').countDocuments({ actor: userId, action: 'account.factor_changed' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('completes a registration on the other API after the issuing process is replaced', async () => {
    const { owner, peer } = cluster;
    const actor = await owner.createActor();
    const userId = actor.user._id;
    const key = new SoftwareAuthenticator(owner.settings.origin, actor.user.subject);
    const path = '/api/v1/me/mfa/webauthn';
    const options = await peer.request('post', `${path}/options`, actor).send({}).expect(200);
    const proof = {
      challengeToken: options.body.challengeToken, name: 'Portable security key',
      response: key.registration(options.body.options.challenge),
    };
    await cluster.restartPeer();
    await owner.request('post', `${path}/confirm`, actor).send(proof).expect(200);
    await peer.request('get', '/api/v1/me', actor).expect(401);

    const db = owner.database;
    expect(await db.collection('webauthn_credentials').findOne({ userId })).toMatchObject({
      credentialId: key.credentialId, publicKey: key.publicKey, counter: 0,
    });
    expect(await db.collection('webauthn_challenges').findOne({ userId, purpose: 'registration' }))
      .toMatchObject({ attempts: 1, completedAt: expect.any(Date) });
    expect(await db.collection('audit_events').countDocuments({ actor: userId, action: 'mfa.webauthn_enrolled' })).toBe(1);
  });

  it('honors the counter committed by the peer while a verified local assertion is still in flight', async () => {
    const { owner, peer } = cluster;
    const identity = await createPasswordIdentity(owner);
    const { authenticator, credential } = await seedSecurityKey(owner, identity.user);
    const client = await createProtocolClient(owner, { requireMfa: true });
    async function signIn(api: typeof owner) {
      const browser = new ProtocolBrowser(api);
      const request = authorization(api, client);
      const { uid } = await beginInteraction(browser, request);
      expect((await submitPassword(browser, uid, identity).expect(200)).body.stage).toBe('mfa');
      const path = `/interaction/${uid}/webauthn`;
      const options = await browser.request('post', `${path}/options`, {}).expect(200);
      const proof = {
        challengeToken: options.body.challengeToken,
        response: authenticator.authentication(options.body.options.challenge, { counter: 1 }),
      };
      return { uid, request, browser, verify: () => browser.request('post', `${path}/verify`, proof) };
    }
    const local = await signIn(owner);
    const remote = await signIn(peer);
    // Finish the peer request after the owner verifies its signature using the old counter.
    const overlap = vi.spyOn(_verifySignatureInternals, 'stubThis').mockImplementationOnce(async (verification) => {
      const valid = await verification;
      expect(valid).toBe(true);
      await remote.verify().expect(200);
      return valid;
    });
    try {
      await local.verify().expect(401);
      expect(overlap).toHaveBeenCalledOnce();
    } finally { overlap.mockRestore(); }
    expect((await local.browser.context(local.uid)).stage).toBe('mfa');
    expect((await remote.browser.context(remote.uid)).stage).toBe('consent');
    const db = owner.database;
    const authChallenges = { userId: identity.user._id, purpose: 'authentication' as const };
    expect(await db.collection('webauthn_challenges').countDocuments({ ...authChallenges, consumedAt: { $type: 'date' } })).toBe(2);
    expect(await db.collection('webauthn_challenges').countDocuments({ ...authChallenges, completedAt: { $type: 'date' } })).toBe(1);
    expect(await db.collection('webauthn_credentials').findOne({ _id: credential._id })).toMatchObject({ counter: 1 });
    expect(await db.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(1);

    const code = authorizationCode(await submitConsent(remote.browser, remote.uid), remote.request);
    const tokens = await exchangeCode(owner, remote.request, code).expect(200);
    const claims = await verifiedIdentityToken(owner, tokens.body.id_token, remote.request);
    expect(claims).toMatchObject({ sub: identity.user.subject, acr: MFA_ACR, amr: ['pwd', 'mfa'] });
  });
});
