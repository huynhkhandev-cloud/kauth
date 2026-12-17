import { randomBytes, randomUUID } from 'node:crypto';
import type { Collection } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthorizationService } from '../src/authorization/authorization.service.js';
import { ActionTokensService } from '../src/credentials/action-tokens.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import type { TotpFactor } from '../src/database/entities.js';
import { UsersService } from '../src/users/users.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { TotpService } from '../src/mfa/totp.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { actionMail } from './support/action-mail.js';
import { ProtocolBrowser, authorization, beginInteraction, createPasswordIdentity, createProtocolClient, enrollExistingTotp, submitPassword, totpCode } from './support/oidc-flow.js';
import { createReplicaCluster } from './support/replica-cluster.js';

describe('credential actions across two API processes', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  let owner: ProtocolBrowser;
  let peer: ProtocolBrowser;
  const password = () => randomBytes(32).toString('base64url');

  beforeAll(async () => { cluster = await createReplicaCluster(); });
  beforeEach(async () => {
    await cluster.shared.reset();
    owner = new ProtocolBrowser(cluster.owner);
    peer = new ProtocolBrowser(cluster.peer);
    await Promise.all([owner.initializeCsrf(), peer.initializeCsrf()]);
  });
  afterAll(async () => { await cluster?.close(); });

  it('commits one account quota slot per queued reset across replicas', async () => {
    const address = `${randomUUID()}@example.test`;
    const responses = await Promise.all([owner, peer, owner, peer, owner, peer].map(browser =>
      browser.request('post', '/api/v1/password/forgot', { email: address }).expect(202)));
    for (const response of responses) expect(response.body).toEqual(responses[0].body);
    const db = cluster.owner.database;
    const tracker = cluster.owner.app.get(KeyringService).digest('rate:reset-account', address);
    const buckets = await db.collection('rate_limit_buckets').find({ tracker }).toArray();
    const queued = await db.collection('mail_outbox').countDocuments({ type: 'password_reset_request' });
    expect(queued).toBeGreaterThanOrEqual(3);
    for (const bucket of buckets) expect(bucket.count).toBeLessThanOrEqual(3);
    expect(buckets.reduce((total, bucket) => total + bucket.count, 0)).toBe(queued);
  });

  async function startRecoveries() {
    const { shared } = cluster;
    const identity = await createPasswordIdentity(shared);
    const secret = await enrollExistingTotp(shared, identity.user);
    const db = shared.database;
    const codes = await db.transaction((session) => shared.app.get(RecoveryCodesService).replace(identity.user._id, session));
    const client = await createProtocolClient(shared, { requireMfa: true });
    const submissions = await Promise.all([owner, peer].map(async (browser) => {
      const { uid } = await beginInteraction(browser, authorization(shared, client));
      await submitPassword(browser, uid, identity).expect(200);
      return { browser, uid, path: `/interaction/${uid}/recovery` };
    }));
    return { identity, db, codes, submissions, secret };
  }

  it('redeems one recovery code once across both APIs and issues only the winning restricted session', async () => {
    const { identity, db, codes, submissions } = await startRecoveries();
    const responses = await Promise.all(submissions.map(({ browser, path }) => browser.request('post', path, { code: codes[0] })));
    expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
    const winner = submissions[responses.findIndex((r) => r.status === 200)]!.browser;
    const loser = submissions[responses.findIndex((r) => r.status === 401)]!.browser;
    expect((await winner.request('get', '/api/v1/portal/session').expect(200)).body.kind).toBe('recovery');
    await loser.request('get', '/api/v1/portal/session').expect(401);
    expect(await db.collection('recovery_codes').countDocuments({ userId: identity.user._id, usedAt: { $type: 'date' } })).toBe(1);
    expect(await db.collection('portal_sessions').countDocuments({ kind: 'recovery', userId: identity.user._id })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'mfa.recovery_code_consumed' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    expect(await db.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
  });

  it('preserves the peer factor and codes when two restricted sessions confirm different replacements', async () => {
    const { identity, db, codes, submissions } = await startRecoveries();
    const enrollments = await Promise.all(submissions.map(async ({ browser, path }, i) => {
      await browser.request('post', path, { code: codes[i] }).expect(200);
      const enrolled = await browser.request('post', '/api/v1/me/mfa/totp/enroll', {}).expect(200);
      return enrolled.body as { factorId: string; secret: string };
    }));
    const [local, remote] = enrollments;
    const path = '/api/v1/me/mfa/totp/confirm';
    const factors = db.collection('mfa_factors');
    const auth = cluster.owner.app.get(AuthorizationService);
    const lock = auth.lock.bind(auth);
    let newCodes: string[] = [];
    // The local session passed the HTTP guard. The peer replaces the factor after
    // the local transaction's first read and before it writes the account guard.
    const overlap = vi.spyOn(auth, 'lock').mockImplementationOnce(async (principal, session, options) => {
      expect((await factors.findOne({ _id: local.factorId }, { session }))?.status).toBe('pending');
      const confirmed = await peer.request('post', path, { factorId: remote.factorId, code: totpCode(remote.secret) }).expect(200);
      newCodes = confirmed.body.recoveryCodes;
      expect(newCodes).toHaveLength(10);
      return lock(principal, session, options);
    });
    try {
      const denied = await owner.request('post', path, { factorId: local.factorId, code: totpCode(local.secret) }).expect(401);
      expect(denied.body.recoveryCodes).toBeUndefined();
      expect(overlap).toHaveBeenCalled();
    } finally { overlap.mockRestore(); }
    const keys = cluster.shared.app.get(KeyringService);
    const active = await factors.find({ userId: identity.user._id, status: 'active' }).toArray();
    expect(active).toHaveLength(1);
    expect(keys.open<string>(active[0].secret!, `totp:${active[0]._id}`)).toBe(remote.secret);
    const stored = await db.collection('recovery_codes').find({ userId: identity.user._id }).toArray();
    expect(stored.map((r) => r.digest).sort()).toEqual(newCodes.map((code) => keys.digest('recovery', code)).sort());
    expect(await db.collection('users').findOne({ _id: identity.user._id })).toMatchObject({
      credentialVersion: identity.user.credentialVersion + 1, sessionVersion: identity.user.sessionVersion + 1,
    });
    expect(await db.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'mfa.factor_replaced' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(3);
    for (const browser of [owner, peer]) await browser.request('get', '/api/v1/portal/session').expect(401);
  });

  it('does not advance the replacement factor when a sign-in already matched the old secret on another API', async () => {
    const { identity, db, codes, submissions, secret } = await startRecoveries();
    await peer.request('post', submissions[1].path, { code: codes[0] }).expect(200);
    const enrollment = await peer.request('post', '/api/v1/me/mfa/totp/enroll', {}).expect(200);
    const factors = db.collection('mfa_factors');
    const active = { userId: identity.user._id, status: 'active' as const };
    const original = await factors.findOne(active);
    if (!original) throw new Error('Expected the original active authenticator.');

    const now = (await db.primaryTime()).getTime();
    const oldStep = Math.floor(now / 30000) + 1;
    const oldCode = totpCode(secret, oldStep * 30000);
    let replacement: TotpFactor | null = null;
    // The owner has read the secret and matched the OTP. Let the peer finish recovery
    // before the owner's conditional counter update reaches MongoDB.
    const prototype = Object.getPrototypeOf(factors) as Collection<TotpFactor>;
    const update = prototype.findOneAndUpdate;
    const gate = vi.spyOn(prototype, 'findOneAndUpdate').mockImplementation(async function (this: Collection<TotpFactor>, ...args) {
      if (this.namespace === factors.namespace && args[0]._id === original._id) {
        const current = await db.primaryTime();
        const code = totpCode(enrollment.body.secret, current.getTime() - 30000);
        await peer.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.body.factorId, code }).expect(200);
        replacement = await factors.findOne(active);
      }
      return update.apply(this, args);
    });
    try {
      const denied = await owner.request('post', `/interaction/${submissions[0].uid}/totp/verify`, { code: oldCode }).expect(401);
      expect(denied.body.error.code).toBe('invalid_credentials');
    } finally { gate.mockRestore(); }
    expect(replacement).toMatchObject({ _id: original._id, status: 'active' });
    const retained = await factors.findOne(active);
    if (!retained?.secret) throw new Error('Expected the replacement authenticator.');
    expect(retained).toEqual(replacement);
    expect(retained.lastAcceptedStep).toBeLessThan(oldStep);
    const storedSecret = cluster.shared.app.get(KeyringService).open<string>(retained.secret, `totp:${original._id}`);
    expect(storedSecret === enrollment.body.secret).toBe(true);
    expect(await db.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'authentication.mfa_verified' })).toBe(0);
  });

  it('shares the last portal TOTP enrollment attempt between independent replicas', async () => {
    const { shared } = cluster;
    const actor = await shared.createActor();
    const activeSecret = await enrollExistingTotp(shared, actor.user);
    const response = await cluster.owner.request('post', '/api/v1/me/mfa/totp/enroll', actor).send({}).expect(200);
    const { factorId, secret } = response.body as { factorId: string; secret: string };
    const path = '/api/v1/me/mfa/totp/confirm';
    const now = (await shared.database.primaryTime()).getTime();
    const used = new Set([-2, -1, 0, 1, 2].map((step) => totpCode(secret, now + step * 30000)));
    const wrong = ['000000', '000001', '000002', '000003', '000004', '000005'].find((code) => !used.has(code))!;
    for (const api of [cluster.owner, cluster.peer, cluster.owner, cluster.peer]) {
      await api.request('post', path, actor).send({ factorId, code: wrong }).expect(401);
    }
    const results = await Promise.all([cluster.owner, cluster.peer].map((api) => api.request('post', path, actor).send({ factorId, code: wrong })));
    expect(results.map((r) => r.status).sort()).toEqual([401, 410]);
    for (const api of [cluster.owner, cluster.peer]) {
      await api.request('post', path, actor).send({ factorId, code: totpCode(secret) }).expect(410);
    }
    const factors = shared.database.collection('mfa_factors');
    const retired = await factors.findOne({ _id: factorId });
    expect(retired?.status).toBe('revoked');
    expect(retired?.secret).toBeUndefined();
    expect(await factors.countDocuments({ userId: actor.user._id, status: 'active' })).toBe(1);
    expect(await shared.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'mfa.factor_replaced' })).toBe(0);
    await shared.app.get(TotpService).verify(actor.user._id, totpCode(activeSecret));
  });

  it('commits one activation when both processes have read the invitation', async () => {
    const { shared } = cluster;
    const admin = await shared.createActor({ roles: ['security_admin'] });
    const email = `${randomUUID()}@example.test`;
    await cluster.owner.request('post', '/api/v1/internal/users/invitations', admin).send({
      email, name: 'Invited replica account', roles: ['user', 'support'],
    }).expect(202);
    const { token } = await actionMail(shared, 'invitation', '/invite');
    const users = shared.app.get(UsersService);
    const create = users.create.bind(users);
    const winner = password();
    const loser = password();
    const path = '/api/v1/invitations/accept';
    // The owner's transaction has read the invitation but has not written any account data.
    const hook = vi.spyOn(users, 'create').mockImplementationOnce(async (input, session) => {
      await peer.request('post', path, { token, password: winner }).expect(204);
      return create(input, session);
    });
    try {
      const denied = await owner.request('post', path, { token, password: loser }).expect(410);
      expect(denied.body.error.code).toBe('invalid_action');
      expect(hook).toHaveBeenCalled();
    } finally { hook.mockRestore(); }
    const created = await users.findByEmail(email);
    if (!created) throw new Error('Expected the invitation winner to create an account.');
    const db = shared.database;
    expect(await db.collection('users').countDocuments({ emailNormalized: email })).toBe(1);
    expect((await users.roles(created._id)).sort()).toEqual(['support', 'user']);
    const credential = await db.collection('password_credentials').findOne({ userId: created._id });
    expect(await shared.app.get(PasswordService).verify(winner, credential?.hash)).toBe(true);
    expect(await shared.app.get(PasswordService).verify(loser, credential?.hash)).toBe(false);
    expect(await db.collection('invitations').countDocuments({ emailNormalized: email, status: 'accepted' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ actor: created._id, action: 'account.invitation_accepted' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('commits only the peer password and revocations when both processes hold the same reset link', async () => {
    const { shared } = cluster;
    const db = shared.database;
    const actor = await shared.createActor();
    const actions = shared.app.get(ActionTokensService);
    const token = await db.transaction((session) => actions.issue(actor.user, 'password_reset', session));
    const winner = password();
    const loser = password();
    const path = '/api/v1/password/reset';
    const check = actions.assertPending.bind(actions);
    const hook = vi.spyOn(actions, 'assertPending').mockImplementationOnce(async (action, session) => {
      await check(action, session);
      await peer.request('post', path, { token, password: winner }).expect(204);
    });
    try {
      const denied = await owner.request('post', path, { token, password: loser }).expect(410);
      expect(denied.body.error.code).toBe('invalid_action');
      expect(hook).toHaveBeenCalled();
    } finally { hook.mockRestore(); }
    const credential = await db.collection('password_credentials').findOne({ userId: actor.user._id });
    expect(await shared.app.get(PasswordService).verify(winner, credential?.hash)).toBe(true);
    expect(await shared.app.get(PasswordService).verify(loser, credential?.hash)).toBe(false);
    expect(await db.collection('users').findOne({ _id: actor.user._id })).toMatchObject({
      credentialVersion: actor.user.credentialVersion + 1, sessionVersion: actor.user.sessionVersion + 1,
    });
    expect(await db.collection('action_tokens').countDocuments({ userId: actor.user._id, consumedAt: { $type: 'date' } })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.password_reset' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    for (const api of [cluster.owner, cluster.peer]) await api.request('get', '/api/v1/portal/session', actor).expect(401);
  });

  it.each(['portal logout', 'password reset'] as const)('honors a peer %s during a signed-in password change', async (operation) => {
    const { shared } = cluster;
    const db = shared.database;
    const actor = await shared.createActor();
    const userId = actor.user._id;
    const passwords = shared.app.get(PasswordService);
    const original = password();
    const hash = await passwords.hash(original);
    await db.collection('password_credentials').insertOne({ _id: randomUUID(), userId, hash, changedAt: new Date() });
    const replacement = password();
    const token = operation === 'password reset'
      ? await db.transaction((session) => shared.app.get(ActionTokensService).issue(actor.user, 'password_reset', session))
      : undefined;
    const derive = passwords.hash.bind(passwords);
    const overlap = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (...args) => {
      const prepared = await derive(...args);
      if (token) await peer.request('post', '/api/v1/password/reset', { token, password: replacement }).expect(204);
      else await cluster.peer.request('post', '/api/v1/portal/logout', actor).send({ scope: 'portal' }).expect(204);
      return prepared;
    });
    try {
      const result = await cluster.owner.request('post', '/api/v1/me/password', actor)
        .send({ currentPassword: original, password: password() }).expect(401);
      expect(result.body.error.code).toBe('unauthenticated');
      expect(overlap).toHaveBeenCalledOnce();
    } finally { overlap.mockRestore(); }
    const credential = await db.collection('password_credentials').findOne({ userId });
    if (token) expect(await passwords.verify(replacement, credential?.hash)).toBe(true);
    else expect(credential?.hash).toBe(hash);
    expect(await db.collection('audit_events').countDocuments({ actor: userId, action: 'account.password_changed' })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(token ? 1 : 0);
    await cluster.peer.request('get', '/api/v1/portal/session', actor).expect(401);
  });

  it('honors the replacement email link issued on a peer before the original confirmation writes', async () => {
    const { shared } = cluster;
    const actor = await shared.createActor();
    const oldTarget = `${randomUUID()}@example.test`;
    const newTarget = `${randomUUID()}@example.test`;
    const path = '/api/v1/me/email-change';
    const confirm = '/api/v1/email/verify';
    const purpose = 'email_change';
    await cluster.owner.request('post', path, actor).send({ email: oldTarget }).expect(202);
    const original = await actionMail(shared, purpose, '/verify-email');
    const actions = shared.app.get(ActionTokensService);
    const find = actions.find.bind(actions);
    const hook = vi.spyOn(actions, 'find').mockImplementationOnce(async (raw, actionPurpose, session) => {
      const action = await find(raw, actionPurpose, session);
      await cluster.peer.request('post', path, actor).send({ email: newTarget }).expect(202);
      return action;
    });
    try {
      const denied = await owner.request('post', confirm, { token: original.token, purpose }).expect(410);
      expect(denied.body.error.code).toBe('invalid_action');
      expect(hook).toHaveBeenCalled();
    } finally { hook.mockRestore(); }
    const db = shared.database;
    expect((await db.collection('users').findOne({ _id: actor.user._id }))?.email).toBe(actor.user.email);
    expect(await db.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.email_change' })).toBe(0);
    const replacement = await actionMail(shared, purpose, '/verify-email', [original.job._id]);
    expect(replacement.payload.to).toBe(newTarget);
    await owner.request('post', confirm, { token: replacement.token, purpose }).expect(204);
    await peer.request('post', confirm, { token: replacement.token, purpose }).expect(410);
    expect(await db.collection('users').findOne({ _id: actor.user._id })).toMatchObject({
      email: newTarget, subject: actor.user.subject, sessionVersion: actor.user.sessionVersion + 1,
    });
    expect(await db.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.email_change' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(3);
  });
});
