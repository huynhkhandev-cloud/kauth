import { randomBytes, randomUUID } from 'node:crypto';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { _verifySignatureInternals } from '@simplewebauthn/server/helpers';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { WebauthnService } from '../src/mfa/webauthn.service.js';
import { MFA_ACR } from '../src/oidc/provider.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { AccountService } from '../src/users/account.service.js';
import { createHttpFixture, type HttpActor, type HttpFixture } from './support/http-fixture.js';
import { expectExpiryAtCommit } from './support/commit-deadline.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, submitPassword, verifiedIdentityToken,
  type PasswordIdentity, type ProtocolClient,
} from './support/oidc-flow.js';
import { SoftwareAuthenticator } from './support/software-authenticator.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';
import { GOOGLE_AMR } from '../src/federation/google.service.js';

interface Ceremony { challengeToken: string; options: { challenge: string } }

describe('WebAuthn second-factor ceremonies over HTTP', () => {
  let fixture: HttpFixture;
  beforeAll(async () => { fixture = await createHttpFixture({ webauthn: true }); });
  beforeEach(async () => { await fixture.reset(); });
  afterAll(async () => { await fixture?.close(); });

  async function challenge(token: string) {
    const digest = fixture.app.get(KeyringService).digest('webauthn', token);
    const record = await fixture.database.collection('webauthn_challenges').findOne({ digest });
    if (!record) throw new Error('The isolated WebAuthn challenge is missing.');
    return record;
  }

  function failAudit(action: string) {
    const audit = fixture.app.get(AuditService); const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic WebAuthn audit failure');
      return original(input, session);
    });
  }

  async function addPassword(actor: HttpActor): Promise<PasswordIdentity> {
    const password = randomBytes(32).toString('base64url');
    const passwords = fixture.app.get(PasswordService);
    passwords.validate(password, actor.user.email);
    await fixture.database.collection('password_credentials').insertOne({
      _id: randomUUID(), userId: actor.user._id, hash: await passwords.hash(password), changedAt: new Date(),
    });
    return { user: actor.user, password };
  }

  function afterVerifiedSignature(effect: () => Promise<void>) {
    let injected = false;
    // The installed verifier still performs the signature check before the fixture changes state.
    const hook = vi.spyOn(_verifySignatureInternals, 'stubThis').mockImplementation(async (verification) => {
      const valid = await verification;
      if (valid && !injected) { injected = true; await effect(); }
      return valid;
    });
    return { restore: () => hook.mockRestore(), injected: () => injected };
  }

  describe('registration with a fresh portal session', () => {
    let actor: HttpActor;
    let authenticator: SoftwareAuthenticator;
    beforeEach(async () => {
      actor = await fixture.createActor();
      authenticator = new SoftwareAuthenticator(fixture.settings.origin, actor.user.subject);
    });

    async function options(): Promise<Ceremony> {
      const response = await fixture.request('post', '/api/v1/me/mfa/webauthn/options', actor).send({}).expect(200);
      expect(response.body.options).toMatchObject({
        rp: { id: new URL(fixture.settings.origin).hostname },
        user: { id: Buffer.from(actor.user.subject).toString('base64url') },
        attestation: 'none', authenticatorSelection: { userVerification: 'required' },
      });
      expect(typeof response.body.options.challenge).toBe('string');
      expect(typeof response.body.challengeToken).toBe('string');
      expect(response.headers['cache-control']).toBe('no-store');
      return response.body;
    }

    function confirm(ceremony: Ceremony, response = authenticator.registration(ceremony.options.challenge), selectedActor = actor) {
      return fixture.request('post', '/api/v1/me/mfa/webauthn/confirm', selectedActor)
        .send({ challengeToken: ceremony.challengeToken, name: 'Synthetic security key', response });
    }

    async function expectUnchanged() {
      const user = await fixture.database.collection('users').findOne({ _id: actor.user._id });
      expect(user).toMatchObject({ credentialVersion: actor.user.credentialVersion, sessionVersion: actor.user.sessionVersion });
      expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: actor.user._id })).toBe(0);
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
      expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: actor.user._id, destroyedAt: { $exists: true } })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: { $in: ['mfa.webauthn_enrolled', 'account.factor_changed', 'account.sessions_revoked'] } })).toBe(0);
    }

    it('stores a verified credential and atomically revokes old sessions with audit and notification', async () => {
      const ceremony = await options();
      const response = await confirm(ceremony).expect(200);
      expect(response.body).toEqual({ signInRequired: true });
      const stored = await fixture.database.collection('webauthn_credentials').findOne({ userId: actor.user._id });
      expect(stored).toMatchObject({ credentialId: authenticator.credentialId, publicKey: authenticator.publicKey, counter: 0, deviceType: 'singleDevice', backedUp: false, transports: ['internal'] });
      expect(stored?.enrollment).toEqual({
        origin: fixture.settings.origin, rpId: new URL(fixture.settings.origin).hostname, userVerified: true, attestationFormat: 'none',
      });
      expect(await challenge(ceremony.challengeToken)).toMatchObject({ consumedAt: expect.any(Date), completedAt: expect.any(Date), attempts: 1 });
      expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toMatchObject({ credentialVersion: actor.user.credentialVersion + 1, sessionVersion: actor.user.sessionVersion + 1 });
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeInstanceOf(Date);
      expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: actor.user._id, kind: 'Grant', destroyedAt: { $exists: true } })).toBe(1);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'mfa.webauthn_enrolled' })).toBe(1);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
      await fixture.request('get', '/api/v1/me', actor).expect(401);
    });

    const invalidRegistrations: { name: string; fields: Parameters<SoftwareAuthenticator['registration']>[1] }[] = [
      { name: 'challenge', fields: { clientData: { challenge: 'different-challenge' } } },
      { name: 'origin', fields: { clientData: { origin: 'https://foreign.example.test' } } },
      { name: 'RP ID', fields: { rpId: 'foreign.example.test' } },
      { name: 'ceremony type', fields: { clientData: { type: 'webauthn.get' } } },
      { name: 'missing user presence', fields: { flags: 0x44 } },
      { name: 'missing user verification', fields: { flags: 0x41 } },
      { name: 'cross-origin frame', fields: { clientData: { crossOrigin: true } } },
      { name: 'nonboolean crossOrigin', fields: { clientData: { crossOrigin: 'false' } } },
      { name: 'unexpected topOrigin', fields: { clientData: { topOrigin: 'https://parent.example.test' } } },
      { name: 'outer versus attested credential ID', fields: { id: 'ZGlmZmVyZW50LWlk' } },
      { name: 'id versus rawId', fields: { rawId: 'ZGlmZmVyZW50LWlk' } },
    ];
    it.each(invalidRegistrations)('rejects registration with $name and retains the one-time claim', async ({ fields }) => {
      const ceremony = await options();
      const response = await confirm(ceremony, authenticator.registration(ceremony.options.challenge, fields)).expect(401);
      expect(response.body.error.code).toBe('invalid_credentials');
      expect(response.text).not.toContain(ceremony.challengeToken);
      expect(await challenge(ceremony.challengeToken)).toMatchObject({ consumedAt: expect.any(Date), attempts: 1 });
      expect((await challenge(ceremony.challengeToken)).completedAt).toBeUndefined();
      await expectUnchanged();
      await confirm(ceremony).expect(401);
      expect((await challenge(ceremony.challengeToken)).attempts).toBe(1);
    });

    it('accepts legacy client data that omits crossOrigin', async () => {
      const ceremony = await options();
      await confirm(ceremony, authenticator.registration(ceremony.options.challenge, { clientData: { crossOrigin: undefined } })).expect(200);
    });

    it('does not let another account consume a registration challenge', async () => {
      const ceremony = await options(); const other = await fixture.createActor();
      await confirm(ceremony, authenticator.registration(ceremony.options.challenge), other).expect(401);
      expect((await challenge(ceremony.challengeToken)).consumedAt).toBeUndefined();
      expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: other.user._id })).toBe(0);
      await confirm(ceremony).expect(200);
    });

    it('rejects an expired challenge still retained in MongoDB', async () => {
      const ceremony = await options(); const record = await challenge(ceremony.challengeToken);
      await fixture.database.collection('webauthn_challenges').updateOne({ _id: record._id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      await confirm(ceremony).expect(401);
      expect((await challenge(ceremony.challengeToken)).consumedAt).toBeUndefined();
      await expectUnchanged();
    });

    it('rolls back enrollment if the challenge expires after the notification is queued', async () => {
      const ceremony = await options();
      const record = await challenge(ceremony.challengeToken);
      const outbox = fixture.app.get(OutboxService);
      const notify = outbox.notify.bind(outbox);
      const hook = vi.spyOn(outbox, 'notify').mockImplementation(async (to, subject, message, session) => {
        await notify(to, subject, message, session);
        await fixture.database.collection('webauthn_challenges').updateOne(
          { _id: record._id }, { $set: { expiresAt: new Date(0) } }, { session });
      });
      try {
        await confirm(ceremony).expect(401);
        expect(hook).toHaveBeenCalled();
        await expectUnchanged();
        const retained = await challenge(ceremony.challengeToken);
        expect(retained.consumedAt).toBeInstanceOf(Date);
        expect(retained.completedAt).toBeUndefined();
      } finally { hook.mockRestore(); }
      await confirm(ceremony).expect(401);
    });

    it('keeps the claimed registration deadline when the stored challenge is extended before commit', async () => {
      const ceremony = await options();
      const record = await challenge(ceremony.challengeToken);
      const db = fixture.database;
      const deadline = new Date((await db.primaryTime()).getTime() + 30000);
      const rows = db.collection('webauthn_challenges');
      expect(record.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
      await rows.updateOne({ _id: record._id }, { $set: { expiresAt: deadline } });
      const outbox = fixture.app.get(OutboxService);
      const notify = outbox.notify.bind(outbox);
      const hook = vi.spyOn(outbox, 'notify').mockImplementationOnce(async (to, subject, message, session) => {
        await notify(to, subject, message, session);
        const result = await rows.updateOne({ _id: record._id }, { $set: { expiresAt: record.expiresAt } }, { session });
        expect(result.modifiedCount).toBe(1);
      });
      try {
        await expectExpiryAtCommit(fixture, confirm(ceremony), deadline, (session) =>
          rows.findOne({ _id: record._id, completedAt: { $type: 'date' } }, { session }), { status: 401, code: 'invalid_credentials' });
      } finally { hook.mockRestore(); }
      await expectUnchanged();
      const retained = await challenge(ceremony.challengeToken);
      expect(retained).toMatchObject({ consumedAt: expect.any(Date), attempts: 1, expiresAt: deadline });
      expect(retained.completedAt).toBeUndefined();
      await confirm(ceremony).expect(401);
    });

    it.each(['audit', 'notification'] as const)('rolls back enrollment on %s failure but keeps the original claim consumed', async (effect) => {
      const ceremony = await options();
      const fault = effect === 'audit' ? failAudit('account.factor_changed')
        : vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic WebAuthn notification failure'));
      try {
        const response = await confirm(ceremony).expect(500);
        expect(response.text).not.toContain('Synthetic WebAuthn');
        await expectUnchanged();
        const record = await challenge(ceremony.challengeToken);
        expect(record.consumedAt).toBeInstanceOf(Date); expect(record.completedAt).toBeUndefined();
      } finally { fault.mockRestore(); }
      await confirm(ceremony).expect(401);
      await confirm(await options()).expect(200);
    });

    it.each(['stale', 'recovery'] as const)('denies registration options for a %s portal session', async (kind) => {
      actor = await fixture.createActor(kind === 'stale'
        ? { authAgeSeconds: fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') + 60 }
        : { kind: 'recovery', amr: ['pwd', 'urn:k-sso:amr:recovery'] });
      await fixture.request('post', '/api/v1/me/mfa/webauthn/options', actor).send({}).expect(403);
      expect(await fixture.database.collection('webauthn_challenges').countDocuments({})).toBe(0);
    });

    it('rolls back the registration challenge with the options transaction', async () => {
      const challenges = fixture.database.collection('webauthn_challenges');
      const filter = { userId: actor.user._id, binding: actor.session._id, purpose: 'registration' as const };
      const transact = fixture.database.transaction.bind(fixture.database);
      const hook = vi.spyOn(fixture.database, 'transaction').mockImplementationOnce((work) => transact(async (session) => {
        await work(session);
        expect(await challenges.countDocuments(filter, { session })).toBe(1);
        throw new Error('Synthetic failure before registration options commit');
      }));
      try {
        const service = fixture.app.get(WebauthnService);
        const binding = await fixture.database.collection('browser_bindings').findOne({ digest: actor.session.browserDigest });
        if (!binding) throw new Error('Missing fixture browser binding.');
        await expect(service.portalRegistrationOptions({ user: actor.user, session: actor.session, binding, roles: ['user'] }))
          .rejects.toThrow('Synthetic failure before registration options commit');
      } finally { hook.mockRestore(); }
      expect(await challenges.countDocuments(filter)).toBe(0);
      await options();
      expect(await challenges.countDocuments(filter)).toBe(1);
    });

    it('commits one enrollment when two keys finish using the same portal session', async () => {
      const first = await options();
      const second = await options();
      const otherKey = new SoftwareAuthenticator(fixture.settings.origin, actor.user.subject);
      const results = await Promise.all([confirm(first), confirm(second, otherKey.registration(second.options.challenge))]);
      expect(results.map(({ status }) => status).sort()).toEqual([200, 401]);
      const winner = results[0].status === 200 ? authenticator : otherKey;
      const credentials = await fixture.database.collection('webauthn_credentials').find({ userId: actor.user._id }).toArray();
      expect(credentials.map(({ credentialId }) => credentialId)).toEqual([winner.credentialId]);
      expect(await fixture.database.collection('webauthn_challenges').countDocuments({ userId: actor.user._id, completedAt: { $exists: true } })).toBe(1);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'mfa.webauthn_enrolled' })).toBe(1);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    });

    it('authenticates with the same credential registered through HTTP after revoking the enrollment session', async () => {
      const identity = await addPassword(actor);
      await confirm(await options()).expect(200);
      await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
      const client = await createProtocolClient(fixture, { requireMfa: false });
      const browser = new ProtocolBrowser(fixture); const request = authorization(fixture, client);
      const { uid } = await beginInteraction(browser, request);
      expect((await submitPassword(browser, uid, identity).expect(200)).body.stage).toBe('mfa');
      const ceremony = await browser.request('post', `/interaction/${uid}/webauthn/options`, {}).expect(200);
      expect(ceremony.body.options.allowCredentials.map((entry: { id: string }) => entry.id)).toEqual([authenticator.credentialId]);
      await browser.request('post', `/interaction/${uid}/webauthn/verify`, { challengeToken: ceremony.body.challengeToken, response: authenticator.authentication(ceremony.body.options.challenge) }).expect(200);
      const code = authorizationCode(await submitConsent(browser, uid), request);
      const tokens = await exchangeCode(fixture, request, code).expect(200);
      const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, request);
      expect(claims.sub).toBe(actor.user.subject); expect(claims.amr).toEqual(['pwd', 'mfa']); expect(claims.acr).toBe(MFA_ACR);
      expect((await fixture.database.collection('webauthn_credentials').findOne({ userId: actor.user._id }))?.counter).toBe(1);
    });

    it('excludes existing credentials and enforces the ten-key limit at issuance and completion', async () => {
      const ids: string[] = [];
      for (let count = 0; count < 9; count++) ids.push((await seedSecurityKey(fixture, actor.user)).credential.credentialId);
      const issued = await fixture.request('post', '/api/v1/me/mfa/webauthn/options', actor).send({}).expect(200);
      expect(issued.body.options.excludeCredentials.map((entry: { id: string }) => entry.id).sort()).toEqual(ids.sort());
      const ceremony: Ceremony = issued.body;
      await seedSecurityKey(fixture, actor.user);
      const denied = await fixture.request('post', '/api/v1/me/mfa/webauthn/options', actor).send({}).expect(400);
      expect(denied.body.error.code).toBe('factor_limit');
      expect(await fixture.database.collection('webauthn_challenges').countDocuments({})).toBe(1);
      expect((await confirm(ceremony).expect(400)).body.error.code).toBe('factor_limit');
      expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: actor.user._id })).toBe(10);
      const record = await challenge(ceremony.challengeToken);
      expect(record.consumedAt).toBeInstanceOf(Date); expect(record.completedAt).toBeUndefined();
      expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.credentialVersion).toBe(actor.user.credentialVersion);
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
    });

    it('cannot register an already-owned credential for a different account', async () => {
      const other = await fixture.createActor(); const existing = await seedSecurityKey(fixture, other.user);
      const ceremony = await options();
      await confirm(ceremony, existing.authenticator.registration(ceremony.options.challenge)).expect(409);
      await expectUnchanged();
      expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: existing.credential._id })).toEqual(existing.credential);
      expect((await challenge(ceremony.challengeToken)).consumedAt).toBeInstanceOf(Date);
      expect((await challenge(ceremony.challengeToken)).completedAt).toBeUndefined();
    });

    it.each(['expired', 'deleted', 'session_revoked'] as const)('rejects enrollment when %s after verification but before transactional authorization', async (fault) => {
      const ceremony = await options(); const record = await challenge(ceremony.challengeToken);
      const account = fixture.app.get(AccountService); const original = account.sensitive.bind(account);
      let injected = false;
      // finishRegistration reaches this service only after the real none-attestation verifier.
      const hook = vi.spyOn(account, 'sensitive').mockImplementation(async (principal, session, recoveryAllowed) => {
        if (!injected) {
          injected = true;
          if (fault === 'session_revoked') await fixture.database.collection('portal_sessions').updateOne({ _id: actor.session._id }, { $set: { revokedAt: new Date() } });
          else if (fault === 'deleted') await fixture.database.collection('webauthn_challenges').deleteOne({ _id: record._id });
          else await fixture.database.collection('webauthn_challenges').updateOne({ _id: record._id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
        }
        return original(principal, session, recoveryAllowed);
      });
      try {
        await confirm(ceremony).expect(401); expect(injected).toBe(true);
        expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: actor.user._id })).toBe(0);
        expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toMatchObject({ credentialVersion: actor.user.credentialVersion, sessionVersion: actor.user.sessionVersion });
        expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
        expect(await fixture.database.collection('audit_events').countDocuments({ action: 'mfa.webauthn_enrolled' })).toBe(0);
        const retained = await fixture.database.collection('webauthn_challenges').findOne({ _id: record._id });
        if (fault === 'deleted') expect(retained).toBeNull();
        else { expect(retained?.consumedAt).toBeInstanceOf(Date); expect(retained?.completedAt).toBeUndefined(); }
      } finally { hook.mockRestore(); }
    });
  });

  it('allows an administrator to remove TOTP when their registered security key is usable', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const userId = actor.user._id;
    const { credential } = await seedSecurityKey(fixture, actor.user);
    await enrollExistingTotp(fixture, actor.user);
    await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(userId, session));

    await fixture.request('delete', '/api/v1/me/mfa/totp', actor).send({}).expect(204);
    expect(await fixture.database.collection('mfa_factors').countDocuments({ userId, status: 'active' })).toBe(0);
    expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: credential._id })).toEqual(credential);
    expect(await fixture.database.collection('recovery_codes').countDocuments({ userId })).toBe(10);
    await fixture.request('get', '/api/v1/me/mfa', actor).expect(401);
  });

  describe('security-key removal', () => {
    let actor: HttpActor;
    let seeded: Awaited<ReturnType<typeof seedSecurityKey>>;
    beforeEach(async () => {
      actor = await fixture.createActor(); seeded = await seedSecurityKey(fixture, actor.user);
      await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(actor.user._id, session));
    });

    function remove(selected = actor, id = seeded.credential._id) {
      return fixture.request('delete', `/api/v1/me/mfa/webauthn/${id}`, selected).send({});
    }

    async function expectRetained() {
      expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: seeded.credential._id })).toEqual(seeded.credential);
      expect(await fixture.database.collection('recovery_codes').countDocuments({ userId: actor.user._id })).toBe(10);
      expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toMatchObject({ credentialVersion: actor.user.credentialVersion, sessionVersion: actor.user.sessionVersion });
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.factor_changed' })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    }

    it.each([false, true])('removes an owned key and retains recovery codes only with a replacement factor: %s', async (replacement) => {
      const other = replacement ? await seedSecurityKey(fixture, actor.user) : undefined;
      await remove().expect(204);
      expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: seeded.credential._id })).toBeNull();
      expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: actor.user._id })).toBe(replacement ? 1 : 0);
      if (other) expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: other.credential._id })).toEqual(other.credential);
      expect(await fixture.database.collection('recovery_codes').countDocuments({ userId: actor.user._id })).toBe(replacement ? 10 : 0);
      expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toMatchObject({ credentialVersion: actor.user.credentialVersion + 1, sessionVersion: actor.user.sessionVersion + 1 });
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.factor_changed' })).toBe(1);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
      await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
    });

    it('refuses removal of another account\'s key', async () => {
      await remove(await fixture.createActor()).expect(404);
      await expectRetained();
    });

    it('refuses removal of the last factor from a security administrator', async () => {
      actor = await fixture.createActor({ roles: ['security_admin'] }); seeded = await seedSecurityKey(fixture, actor.user);
      await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(actor.user._id, session));
      expect((await remove().expect(409)).body.error.code).toBe('factor_required');
      await expectRetained();
    });

    it('requires fresh MFA to remove an owned key', async () => {
      actor = await fixture.createActor({ authAgeSeconds: fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') + 60 });
      seeded = await seedSecurityKey(fixture, actor.user);
      await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(actor.user._id, session));
      expect((await remove().expect(403)).body.error.code).toBe('step_up_required');
      await expectRetained();
    });

    it('requires a fresh local password to remove a security key for an ordinary account', async () => {
      await fixture.database.collection('portal_sessions').updateOne({ _id: actor.session._id }, { $set: { amr: [GOOGLE_AMR, 'mfa'] } });
      expect((await remove().expect(403)).body.error.code).toBe('password_step_up_required');
      await expectRetained();
    });

    it('keeps an in-flight login revoked when the account removes its key after signature verification', async () => {
      const identity = await addPassword(actor);
      const client = await createProtocolClient(fixture, { requireMfa: true });
      const browser = new ProtocolBrowser(fixture);
      const { uid } = await beginInteraction(browser, authorization(fixture, client));
      expect((await submitPassword(browser, uid, identity).expect(200)).body.stage).toBe('mfa');
      const { body: ceremony } = await browser.request('post', `/interaction/${uid}/webauthn/options`, {}).expect(200);
      const hook = afterVerifiedSignature(async () => { await remove().expect(204); });
      try {
        await browser.request('post', `/interaction/${uid}/webauthn/verify`, {
          challengeToken: ceremony.challengeToken, response: seeded.authenticator.authentication(ceremony.options.challenge),
        }).expect(401);
        expect(hook.injected()).toBe(true);
      } finally { hook.restore(); }
      const proof = await challenge(ceremony.challengeToken);
      expect(proof.consumedAt).toBeInstanceOf(Date);
      expect(proof.completedAt).toBeUndefined();
      expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: seeded.credential._id })).toBeNull();
      expect((await fixture.database.collection('authentication_transactions').findOne({ _id: proof.binding }))?.stage).toBe('aborted');
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'authentication.mfa_verified' })).toBe(0);
    });

    it.each(['audit', 'notification'] as const)('rolls back key removal, codes and revocation on %s failure', async (effect) => {
      const fault = effect === 'audit' ? failAudit('account.factor_changed')
        : vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic WebAuthn notification failure'));
      try { await remove().expect(500); await expectRetained(); }
      finally { fault.mockRestore(); }
      await remove().expect(204);
    });
  });

  describe('authentication after password verification', () => {
    let identity: PasswordIdentity;
    let client: ProtocolClient;
    let browser: ProtocolBrowser;
    let authenticator: SoftwareAuthenticator;
    let credentialId: string;
    beforeEach(async () => {
      identity = await createPasswordIdentity(fixture);
      // Authentication cases seed an existing credential; registration is exercised separately above.
      const seeded = await seedSecurityKey(fixture, identity.user);
      authenticator = seeded.authenticator; credentialId = seeded.credential._id;
      client = await createProtocolClient(fixture, { requireMfa: true });
      browser = new ProtocolBrowser(fixture);
    });

    async function startMfa(selected = browser) {
      const request = authorization(fixture, client); const { uid } = await beginInteraction(selected, request);
      expect((await submitPassword(selected, uid, identity).expect(200)).body.stage).toBe('mfa');
      return { uid, request };
    }

    async function interaction(uid: string) {
      const uidDigest = fixture.app.get(KeyringService).digest('interaction', uid);
      const record = await fixture.database.collection('authentication_transactions').findOne({ uidDigest });
      if (!record) throw new Error('The isolated authentication transaction is missing.');
      return record;
    }

    async function options(uid: string, selected = browser): Promise<Ceremony> {
      const response = await selected.request('post', `/interaction/${uid}/webauthn/options`, {}).expect(200);
      expect(response.body.options).toMatchObject({ rpId: new URL(fixture.settings.origin).hostname, userVerification: 'required', allowCredentials: [{ id: authenticator.credentialId, type: 'public-key', transports: ['internal'] }] });
      expect(typeof response.body.options.challenge).toBe('string'); expect(typeof response.body.challengeToken).toBe('string');
      return response.body;
    }

    function verify(uid: string, ceremony: Ceremony, response = authenticator.authentication(ceremony.options.challenge), selected = browser) {
      return selected.request('post', `/interaction/${uid}/webauthn/verify`, { challengeToken: ceremony.challengeToken, response });
    }

    async function expectNoAuthentication(uid: string, counter = 0) {
      expect((await interaction(uid)).stage).toBe('mfa');
      expect((await interaction(uid)).assurance?.amr).toEqual(['pwd']);
      const stored = await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId });
      expect(stored?.counter).toBe(counter); expect(stored?.lastUsedAt).toBeUndefined();
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(0);
      expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
    }

    it('issues two challenges for the same MFA step within the provider interaction deadline', async () => {
      const { uid } = await startMfa();
      const before = await interaction(uid);
      if (!before.providerId) throw new Error('Missing provider interaction.');
      const db = fixture.database;
      const deadline = new Date((await db.primaryTime()).getTime() + 30000);
      await db.collection('oidc_objects').updateOne({ _id: before.providerId }, { $set: { expiresAt: deadline } });
      const [first, second] = await Promise.all([options(uid), options(uid)]);
      expect(first.challengeToken).not.toBe(second.challengeToken);
      for (const ceremony of [first, second]) {
        expect(await challenge(ceremony.challengeToken)).toMatchObject({ binding: before._id, expiresAt: deadline, purgeAt: deadline });
      }
      expect(await interaction(uid)).toMatchObject({ stage: 'mfa', version: before.version, attempts: 0 });
      await verify(uid, first).expect(200);
    });

    it('rolls back an authentication challenge if its browser binding expires before issuance commits', async () => {
      const { uid } = await startMfa();
      const before = await interaction(uid);
      const db = fixture.database;
      const deadline = new Date((await db.primaryTime()).getTime() + 30000);
      await db.collection('browser_bindings').updateOne({ digest: before.browserDigest }, { $set: { expiresAt: deadline } });
      const match = { binding: before._id, userId: identity.user._id, purpose: 'authentication' as const };
      const res = await expectExpiryAtCommit(fixture, browser.request('post', `/interaction/${uid}/webauthn/options`, {}), deadline, (session) =>
        db.collection('webauthn_challenges').findOne(match, { session }));
      expect(res.body.challengeToken).toBeUndefined();
      expect(await db.collection('webauthn_challenges').countDocuments(match)).toBe(0);
      expect(await interaction(uid)).toMatchObject({ stage: 'mfa', version: before.version, attempts: 0 });
    });

    it('rolls back the assertion counter when the stored challenge expires at commit', async () => {
      const { uid } = await startMfa();
      const ceremony = await options(uid);
      const record = await challenge(ceremony.challengeToken);
      const db = fixture.database;
      const deadline = new Date((await db.primaryTime()).getTime() + 30000);
      expect(record.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
      const rows = db.collection('webauthn_challenges');
      const hook = afterVerifiedSignature(async () => {
        const result = await rows.updateOne({ _id: record._id }, { $set: { expiresAt: deadline } });
        expect(result.modifiedCount).toBe(1);
      });
      try {
        await expectExpiryAtCommit(fixture, verify(uid, ceremony), deadline, (session) =>
          rows.findOne({ _id: record._id, completedAt: { $type: 'date' } }, { session }), { status: 401, code: 'invalid_credentials' });
        expect(hook.injected()).toBe(true);
      } finally { hook.restore(); }
      await expectNoAuthentication(uid);
      const retained = await challenge(ceremony.challengeToken);
      expect(retained).toMatchObject({ consumedAt: expect.any(Date), attempts: 1 });
      expect(retained.completedAt).toBeUndefined();
      await verify(uid, ceremony).expect(401);
    });

    it('advances a positive signature counter once across two simultaneous login ceremonies', async () => {
      const secondBrowser = new ProtocolBrowser(fixture);
      const first = await startMfa();
      const second = await startMfa(secondBrowser);
      const firstOptions = await options(first.uid);
      const secondOptions = await options(second.uid, secondBrowser);
      const responses = await Promise.all([
        verify(first.uid, firstOptions),
        verify(second.uid, secondOptions, authenticator.authentication(secondOptions.options.challenge, { counter: 1 }), secondBrowser),
      ]);
      expect(responses.map(({ status }) => status).sort()).toEqual([200, 401]);
      const attempts = [first, second];
      for (const [index, attempt] of attempts.entries()) {
        expect((await interaction(attempt.uid)).stage).toBe(responses[index].status === 200 ? 'consent' : 'mfa');
      }
      const rows = fixture.database.collection('webauthn_challenges');
      expect(await rows.countDocuments({ userId: identity.user._id, consumedAt: { $exists: true } })).toBe(2);
      expect(await rows.countDocuments({ userId: identity.user._id, completedAt: { $exists: true } })).toBe(1);
      expect((await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId }))?.counter).toBe(1);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(1);
    });

    it('uses the database clock for issuance and proof acceptance on hosts with opposite clock offsets', async () => {
      const flow = await startMfa();
      const pending = await interaction(flow.uid);
      const binding = pending._id;
      const service = fixture.app.get(WebauthnService);
      const db = fixture.database.connection.db!;
      const before: Date = (await db.command({ hello: 1 })).localTime;
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(before.getTime() - 600_000);
        const ceremony = await fixture.database.transaction((session) => service.authenticationOptions(identity.user, binding, session, pending.expiresAt));
        const afterIssue: Date = (await db.command({ hello: 1 })).localTime;
        const deadline = (await challenge(ceremony.challengeToken)).expiresAt.getTime();
        expect(deadline).toBeGreaterThanOrEqual(before.getTime() + 300_000);
        expect(deadline).toBeLessThanOrEqual(afterIssue.getTime() + 300_000);

        vi.setSystemTime(afterIssue.getTime() + 600_000);
        await service.authenticate(identity.user, binding, ceremony.challengeToken, authenticator.authentication(ceremony.options.challenge));
        const retained = await challenge(ceremony.challengeToken);
        const afterProof: Date = (await db.command({ hello: 1 })).localTime;
        expect(retained.consumedAt!.getTime()).toBeGreaterThanOrEqual(afterIssue.getTime());
        expect(retained.completedAt!.getTime()).toBeGreaterThanOrEqual(retained.consumedAt!.getTime());
        expect(retained.completedAt!.getTime()).toBeLessThanOrEqual(afterProof.getTime());
        const key = await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId });
        expect(key?.counter).toBe(1);
      } finally { vi.useRealTimers(); }
    });

    it('verifies a real ES256 assertion, advances the counter and issues MFA claims without hardware or OTP claims', async () => {
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      const firstFactorAuthTime = (await interaction(flow.uid)).assurance!.authTime;
      expect((await verify(flow.uid, ceremony).expect(200)).body.stage).toBe('consent');
      const proof = await challenge(ceremony.challengeToken);
      expect(proof).toMatchObject({ attempts: 1, consumedAt: expect.any(Date), completedAt: expect.any(Date) });
      const authTime = Math.floor(proof.completedAt!.getTime() / 1000);
      expect(await interaction(flow.uid)).toMatchObject({ firstFactorAuthTime, assurance: { authTime } });
      expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId })).toMatchObject({ counter: 1, lastUsedAt: expect.any(Date), deviceType: 'singleDevice', backedUp: false });
      const response = await submitConsent(browser, flow.uid);
      const tokens = await exchangeCode(fixture, flow.request, authorizationCode(response, flow.request)).expect(200);
      const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, flow.request);
      expect(claims).toMatchObject({ sub: identity.user.subject, acr: MFA_ACR });
      expect(claims.auth_time).toBe(authTime);
      expect(claims.amr).toEqual(['pwd', 'mfa']);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified', 'metadata.method': 'webauthn' })).toBe(1);
    });

    const invalidAssertions: { name: string; fields?: Parameters<SoftwareAuthenticator['authentication']>[1]; mutate?: (response: AuthenticationResponseJSON) => void }[] = [
      { name: 'challenge', fields: { clientData: { challenge: 'different-challenge' } } },
      { name: 'origin', fields: { clientData: { origin: 'https://foreign.example.test' } } },
      { name: 'RP ID', fields: { rpId: 'foreign.example.test' } },
      { name: 'ceremony type', fields: { clientData: { type: 'webauthn.create' } } },
      { name: 'missing user presence', fields: { flags: 0x04 } },
      { name: 'missing user verification', fields: { flags: 0x01 } },
      { name: 'cross-origin frame', fields: { clientData: { crossOrigin: true } } },
      { name: 'nonboolean crossOrigin', fields: { clientData: { crossOrigin: 'false' } } },
      { name: 'unexpected topOrigin', fields: { clientData: { topOrigin: 'https://parent.example.test' } } },
      { name: 'foreign user handle', fields: { userHandle: 'Zm9yZWlnbi11c2Vy' } },
      { name: 'id versus rawId', fields: { rawId: 'ZGlmZmVyZW50LWlk' } },
      { name: 'changed backup eligibility', fields: { flags: 0x0d } },
      { name: 'backup state without eligibility', fields: { flags: 0x15 } },
      { name: 'corrupted signature', mutate: (response) => {
        const signature = Buffer.from(response.response.signature, 'base64url');
        signature[signature.length - 1] = signature[signature.length - 1]! ^ 1;
        response.response.signature = signature.toString('base64url');
      } },
    ];
    it.each(invalidAssertions)('rejects an assertion with $name without upgrading assurance or changing the counter', async ({ fields, mutate }) => {
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      const assertion = authenticator.authentication(ceremony.options.challenge, fields); mutate?.(assertion);
      const response = await verify(flow.uid, ceremony, assertion).expect(401);
      expect(response.body.error.code).toBe('invalid_credentials');
      expect(response.text).not.toContain(ceremony.challengeToken);
      expect(await challenge(ceremony.challengeToken)).toMatchObject({ attempts: 1, consumedAt: expect.any(Date) });
      expect((await challenge(ceremony.challengeToken)).completedAt).toBeUndefined();
      await expectNoAuthentication(flow.uid);
      const events = await fixture.database.collection('audit_events').find({ actor: identity.user._id, action: 'authentication.mfa_failed' }).toArray();
      expect(events).toHaveLength(1); expect(events[0]?.outcome).toBe('failure');
      const serialized = JSON.stringify(events);
      for (const sensitive of [ceremony.challengeToken, assertion.response.signature, identity.password]) expect(serialized).not.toContain(sensitive);
      await verify(flow.uid, ceremony).expect(401);
      expect((await challenge(ceremony.challengeToken)).attempts).toBe(1);
    });

    it('rejects a valid signature from a credential owned by another account', async () => {
      const other = await fixture.createActor();
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      // Inject a foreign owner after the original account obtains its challenge.
      await fixture.database.collection('webauthn_credentials').updateOne({ _id: credentialId }, { $set: { userId: other.user._id } });
      await verify(flow.uid, ceremony).expect(401);
      await expectNoAuthentication(flow.uid);
    });

    it.each([0, 4, 5])('rejects counter %s when the stored nonzero counter is five', async (counter) => {
      await fixture.database.collection('webauthn_credentials').updateOne({ _id: credentialId }, { $set: { counter: 5 } });
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      await verify(flow.uid, ceremony, authenticator.authentication(ceremony.options.challenge, { counter })).expect(401);
      await expectNoAuthentication(flow.uid, 5);
    });

    it('accepts zero-to-zero counters only with a new bound challenge for each ceremony', async () => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const selected = new ProtocolBrowser(fixture); const flow = await startMfa(selected); const ceremony = await options(flow.uid, selected);
        const assertion = authenticator.authentication(ceremony.options.challenge, { counter: 0 });
        await verify(flow.uid, ceremony, assertion, selected).expect(200);
        expect((await challenge(ceremony.challengeToken)).completedAt).toBeInstanceOf(Date);
        expect((await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId }))?.counter).toBe(0);
      }
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(2);
    });

    it('allows backup state to change while preserving multi-device eligibility', async () => {
      await fixture.database.collection('webauthn_credentials').updateOne({ _id: credentialId }, { $set: { deviceType: 'multiDevice' } });
      for (const backedUp of [true, false]) {
        const selected = new ProtocolBrowser(fixture); const flow = await startMfa(selected); const ceremony = await options(flow.uid, selected);
        await verify(flow.uid, ceremony, authenticator.authentication(ceremony.options.challenge, { counter: 0, flags: backedUp ? 0x1d : 0x0d }), selected).expect(200);
        expect(await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId })).toMatchObject({ counter: 0, deviceType: 'multiDevice', backedUp });
      }
    });

    it('accepts an absent userHandle and legacy crossOrigin only after the password step', async () => {
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      await verify(flow.uid, ceremony, authenticator.authentication(ceremony.options.challenge, { userHandle: null, clientData: { crossOrigin: undefined } })).expect(200);
    });

    it('binds a challenge to one interaction even for two browsers using the same account', async () => {
      const first = await startMfa(); const ceremony = await options(first.uid);
      const secondBrowser = new ProtocolBrowser(fixture); const second = await startMfa(secondBrowser);
      await verify(second.uid, ceremony, authenticator.authentication(ceremony.options.challenge), secondBrowser).expect(401);
      expect((await challenge(ceremony.challengeToken)).consumedAt).toBeUndefined();
      await verify(first.uid, ceremony).expect(200);
      expect((await interaction(second.uid)).stage).toBe('mfa');
    });

    it.each(['purpose', 'expiry'] as const)('rejects a challenge with invalid %s before claiming it', async (fault) => {
      const flow = await startMfa(); const ceremony = await options(flow.uid); const record = await challenge(ceremony.challengeToken);
      await fixture.database.collection('webauthn_challenges').updateOne({ _id: record._id }, {
        $set: fault === 'purpose' ? { purpose: 'registration' } : { expiresAt: new Date(Date.now() - 1) },
      });
      await verify(flow.uid, ceremony).expect(401);
      expect((await challenge(ceremony.challengeToken)).consumedAt).toBeUndefined();
      await expectNoAuthentication(flow.uid);
    });

    it.each(['expired', 'deleted'] as const)('rejects a challenge %s after real signature verification and before completion', async (fault) => {
      const flow = await startMfa(); const ceremony = await options(flow.uid); const record = await challenge(ceremony.challengeToken);
      const hook = afterVerifiedSignature(async () => {
        if (fault === 'deleted') await fixture.database.collection('webauthn_challenges').deleteOne({ _id: record._id });
        else await fixture.database.collection('webauthn_challenges').updateOne({ _id: record._id }, { $set: { expiresAt: new Date(Date.now() - 1) } });
      });
      try {
        await verify(flow.uid, ceremony).expect(401); expect(hook.injected()).toBe(true);
        await expectNoAuthentication(flow.uid);
        const retained = await fixture.database.collection('webauthn_challenges').findOne({ _id: record._id });
        if (fault === 'deleted') expect(retained).toBeNull();
        else { expect(retained?.consumedAt).toBeInstanceOf(Date); expect(retained?.completedAt).toBeUndefined(); }
      } finally { hook.restore(); }
    });

    it.each(['credentialVersion', 'sessionVersion'] as const)('rejects a changed account %s after signature verification', async (field) => {
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      const hook = afterVerifiedSignature(async () => {
        await fixture.database.collection('users').updateOne({ _id: identity.user._id }, { $inc: { [field]: 1 } });
      });
      try {
        await verify(flow.uid, ceremony).expect(401); expect(hook.injected()).toBe(true);
        await expectNoAuthentication(flow.uid);
        const record = await challenge(ceremony.challengeToken);
        expect(record.consumedAt).toBeInstanceOf(Date); expect(record.completedAt).toBeUndefined();
      } finally { hook.restore(); }
    });

    it.each(['deleted', 'publicKey', 'counter', 'deviceType'] as const)('rejects a credential %s change after signature verification', async (field) => {
      const flow = await startMfa(); const ceremony = await options(flow.uid);
      const replacement = new SoftwareAuthenticator(fixture.settings.origin, identity.user.subject);
      const hook = afterVerifiedSignature(async () => {
        if (field === 'deleted') await fixture.database.collection('webauthn_credentials').deleteOne({ _id: credentialId });
        else await fixture.database.collection('webauthn_credentials').updateOne({ _id: credentialId }, {
          $set: field === 'publicKey' ? { publicKey: replacement.publicKey } : field === 'counter' ? { counter: 2 } : { deviceType: 'multiDevice' },
        });
      });
      try {
        await verify(flow.uid, ceremony).expect(401); expect(hook.injected()).toBe(true);
        expect((await interaction(flow.uid)).stage).toBe('mfa');
        expect((await interaction(flow.uid)).assurance?.amr).toEqual(['pwd']);
        const record = await challenge(ceremony.challengeToken);
        expect(record.consumedAt).toBeInstanceOf(Date); expect(record.completedAt).toBeUndefined();
        const stored = await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId });
        if (field === 'deleted') expect(stored).toBeNull();
        else {
          expect(stored?.lastUsedAt).toBeUndefined();
          expect(stored).toMatchObject({ counter: field === 'counter' ? 2 : 0, publicKey: field === 'publicKey' ? replacement.publicKey : authenticator.publicKey, deviceType: field === 'deviceType' ? 'multiDevice' : 'singleDevice' });
        }
        expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(0);
      } finally { hook.restore(); }
    });

    it('keeps the proof consumed when the later MFA success audit rolls back the stage', async () => {
      const flow = await startMfa(); const ceremony = await options(flow.uid); const fault = failAudit('authentication.mfa_verified');
      try {
        const response = await verify(flow.uid, ceremony).expect(500);
        expect(response.text).not.toContain('Synthetic WebAuthn');
        expect((await interaction(flow.uid)).stage).toBe('mfa');
        expect((await interaction(flow.uid)).assurance?.amr).toEqual(['pwd']);
        expect((await challenge(ceremony.challengeToken)).completedAt).toBeInstanceOf(Date);
        expect((await fixture.database.collection('webauthn_credentials').findOne({ _id: credentialId }))?.counter).toBe(1);
        expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.mfa_verified' })).toBe(0);
        await browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(409);
        expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'AuthorizationCode' })).toBe(0);
      } finally { fault.mockRestore(); }
      await verify(flow.uid, ceremony).expect(401);
      const next = await options(flow.uid);
      await verify(flow.uid, next, authenticator.authentication(next.options.challenge, { counter: 2 })).expect(200);
    });

    it('does not grant assurance when the rejection audit fails', async () => {
      const flow = await startMfa(); const ceremony = await options(flow.uid); const fault = failAudit('authentication.mfa_failed');
      try {
        const response = await verify(flow.uid, ceremony, authenticator.authentication(ceremony.options.challenge, { clientData: { challenge: randomBytes(32).toString('base64url') } })).expect(500);
        expect(response.text).not.toContain('Synthetic WebAuthn');
        await expectNoAuthentication(flow.uid);
        expect((await challenge(ceremony.challengeToken)).consumedAt).toBeInstanceOf(Date);
      } finally { fault.mockRestore(); }
    });

    it('refuses passkey-only authentication before password verification', async () => {
      const request = authorization(fixture, client); const { uid, stage } = await beginInteraction(browser, request);
      expect(stage).toBe('password');
      await browser.request('post', `/interaction/${uid}/webauthn/options`, {}).expect(409);
      await browser.request('post', `/interaction/${uid}/webauthn/verify`, {
        challengeToken: randomBytes(32).toString('base64url'), response: authenticator.authentication('synthetic-challenge'),
      }).expect(409);
      expect(await fixture.database.collection('webauthn_challenges').countDocuments({})).toBe(0);
      expect((await interaction(uid)).stage).toBe('password');
    });
  });
});
