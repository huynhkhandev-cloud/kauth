import { randomBytes, randomUUID } from 'node:crypto';
import { MongoErrorLabel, MongoWriteConcernError, type ClientSession } from 'mongodb';
import type supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { ActionTokensService } from '../src/credentials/action-tokens.service.js';
import { CredentialsService } from '../src/credentials/credentials.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { ResetRequestsService } from '../src/credentials/reset-requests.service.js';
import type { ActionToken, Role, User } from '../src/database/entities.js';
import { OutboxService, type MailPayload } from '../src/mail/mail.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { UsersService } from '../src/users/users.service.js';
import { actionMail } from './support/action-mail.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { authorization, authorizationCode, beginInteraction, createProtocolClient, enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, submitPassword, totpCode, verifiedIdentityToken } from './support/oidc-flow.js';

describe('public credential actions, one-time tokens and transaction rollback', () => {
  let fixture: HttpFixture;
  let browser: ProtocolBrowser;
  const password = () => randomBytes(32).toString('base64url');
  const email = () => `${randomUUID()}@example.test`;
  beforeAll(async () => { fixture = await createHttpFixture({ passwordLengths: { min: 24, max: 96 } }); });
  beforeEach(async () => { await fixture.reset(); browser = new ProtocolBrowser(fixture); await browser.initializeCsrf(); });
  afterAll(async () => { await fixture?.close(); });

  function expectNoLogin(response: supertest.Response) {
    const cookies: unknown = response.headers['set-cookie'];
    expect((Array.isArray(cookies) ? cookies : []).some((cookie) => typeof cookie === 'string'
      && cookie.startsWith(`${fixture.settings.cookie('portal')}=`))).toBe(false);
    expect(response.headers.location).toBeUndefined();
    expect(response.body).not.toHaveProperty('access_token');
    expect(response.body).not.toHaveProperty('id_token');
  }

  async function expectExpiryAfterRedemption(
    request: supertest.Test, expiresAt: Date, redeemed: (session: ClientSession) => Promise<unknown>,
  ) {
    const db = fixture.database;
    const primaryTime = db.primaryTime.bind(db);
    let observedRedemption = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (session && await redeemed(session)) {
        observedRedemption = true;
        return expiresAt;
      }
      return primaryTime(session);
    });
    try {
      const response = await request.expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expectNoLogin(response);
      expect(observedRedemption).toBe(true);
    } finally { clock.mockRestore(); }
  }

  async function actionRecord(raw: string) {
    const digest = fixture.app.get(KeyringService).digest('action', raw);
    const record = await fixture.database.collection('action_tokens').findOne({ digest });
    if (!record) throw new Error('The fixture action token is missing.');
    return record;
  }

  async function issue(user: User, purpose: ActionToken['purpose'] = 'password_reset', payload?: unknown) {
    return fixture.database.transaction((session) => fixture.app.get(ActionTokensService).issue(user, purpose, session, payload));
  }

  async function passwordAccount(currentPassword = password()) {
    const actor = await fixture.createActor();
    const hash = await fixture.app.get(PasswordService).hash(currentPassword);
    await fixture.database.collection('password_credentials').insertOne({ _id: randomUUID(), userId: actor.user._id, hash, changedAt: new Date() });
    return { actor, currentPassword, hash };
  }

  it('authenticates an older password outside the new range and enforces the range when changing it', async () => {
    const { actor, currentPassword, hash } = await passwordAccount('🔑'.repeat(100));
    const client = await createProtocolClient(fixture);
    const interaction = await beginInteraction(browser, authorization(fixture, client));
    await submitPassword(browser, interaction.uid, { user: actor.user, password: currentPassword }).expect(200);

    const change = (next: string) => fixture.request('post', '/api/v1/me/password', actor).send({ currentPassword, password: next });
    for (const next of ['🔑'.repeat(23), '🔑'.repeat(97)]) {
      const denied = await change(next).expect(400);
      expect(denied.body.error).toMatchObject({ code: 'weak_password', message: expect.stringContaining('24 and 96') });
    }
    expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
    const replacement = '🔑'.repeat(24);
    await change(replacement).expect(204);
    const updated = await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id });
    expect(await fixture.app.get(PasswordService).verify(replacement, updated?.hash)).toBe(true);
  });

  it('requires fresh authentication before checking the current password or hashing its replacement', async () => {
    const { actor, currentPassword, hash } = await passwordAccount();
    const passwords = fixture.app.get(PasswordService);
    const before = passwords.capacity().completed;
    const authTime = actor.session.authTime - fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') - 60;
    await fixture.database.collection('portal_sessions').updateOne({ _id: actor.session._id }, { $set: { authTime } });
    for (const proof of [currentPassword, password()]) {
      const result = await fixture.request('post', '/api/v1/me/password', actor).send({ currentPassword: proof, password: password() }).expect(403);
      expect(result.body.error.code).toBe('step_up_required');
    }
    expect(passwords.capacity().completed).toBe(before);
    expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'authorization.rejected', 'metadata.reason': 'step_up_required' })).toBe(2);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.password_failed' })).toBe(0);
  });

  it('changes the signed-in account password and revokes its authorization only after verifying the current password', async () => {
    const { actor, currentPassword, hash } = await passwordAccount();
    const nextPassword = password();
    const db = fixture.database;
    const userId = actor.user._id;
    const change = (proof: string) => fixture.request('post', '/api/v1/me/password', actor).send({ currentPassword: proof, password: nextPassword });
    const denied = await change(password()).expect(401);
    expect(denied.body.error.code).toBe('invalid_credentials');
    expect((await db.collection('password_credentials').findOne({ userId }))?.hash).toBe(hash);
    await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    await enrollExistingTotp(fixture, actor.user);
    await change(currentPassword).expect(204);
    const stored = await db.collection('password_credentials').findOne({ userId });
    const passwords = fixture.app.get(PasswordService);
    expect(await passwords.verify(nextPassword, stored?.hash)).toBe(true);
    expect(await passwords.verify(currentPassword, stored?.hash)).toBe(false);
    expect(await db.collection('mfa_factors').countDocuments({ userId, status: 'active' })).toBe(1);
    expect(await db.collection('users').findOne({ _id: userId })).toMatchObject({
      credentialVersion: actor.user.credentialVersion + 1, sessionVersion: actor.user.sessionVersion + 1,
    });
    await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
    expect(await db.collection('audit_events').countDocuments({ actor: userId, action: 'account.password_changed' })).toBe(1);
    expect(await db.collection('audit_events').findOne({ action: 'account.sessions_revoked', target: userId }))
      .toMatchObject({ actor: userId, metadata: { reason: 'password_change' } });
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  async function invitation(roles: Role[] = ['user']) {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const invitedEmail = email();
    const response = await fixture.request('post', '/api/v1/internal/users/invitations', actor).send({
      email: invitedEmail, name: 'Invited test account', roles,
    }).expect(202);
    const message = await actionMail(fixture, 'invitation', '/invite');
    expect(response.text).not.toContain(message.token);
    expect(message.payload.to).toBe(invitedEmail);
    const record = await fixture.database.collection('invitations').findOne({ emailNormalized: invitedEmail, status: 'pending' });
    if (!record) throw new Error('The fixture invitation was not persisted.');
    return { actor, invitedEmail, record, ...message };
  }

  function failCompletion(point: 'audit' | 'notification', action: string) {
    if (point === 'notification') {
      return vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic completion failure'));
    }
    const audit = fixture.app.get(AuditService);
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic completion failure');
      return original(input, session);
    });
  }

  it.each([
    'a'.repeat(65) + '@example.test',
    'user@' + 'b'.repeat(64) + '.test',
    'user@invalid-.test',
  ])('refuses an unusable mailbox before committing an invitation or email change (case %#)', async (address) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    await fixture.request('post', '/api/v1/internal/users/invitations', actor)
      .send({ email: address, name: 'Invited account', roles: ['user'] }).expect(400);
    await fixture.request('post', '/api/v1/me/email-change', actor).send({ email: address }).expect(400);
    await browser.request('post', '/api/v1/password/forgot', { email: address }).expect(202);
    expect(await fixture.database.collection('invitations').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  it('accepts the longest SMTP local part and domain label on an invitation', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const address = 'a'.repeat(64) + '@' + 'b'.repeat(63) + '.test';
    await fixture.request('post', '/api/v1/internal/users/invitations', actor)
      .send({ email: address, name: 'Invited account', roles: ['user'] }).expect(202);
    expect((await actionMail(fixture, 'invitation', '/invite')).payload.to).toBe(address);
  });

  it('lets an existing user sign in with a stored identifier that exceeds the SMTP limit', async () => {
    const { actor, currentPassword } = await passwordAccount();
    const email = 'a'.repeat(65) + '@example.test';
    await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { email, emailNormalized: email } });
    const client = await createProtocolClient(fixture);
    const interaction = await beginInteraction(browser, authorization(fixture, client));
    await submitPassword(browser, interaction.uid, { user: { ...actor.user, email }, password: currentPassword }).expect(200);
    expect((await browser.context(interaction.uid)).stage).toBe('consent');
  });

  it.each(['user', 'security_admin'] as const)('activates an invitation once and enforces the %s role on first sign-in', async (role) => {
    const flow = await invitation([role]);
    const nextPassword = password();
    const forged = await browser.request('post', '/api/v1/invitations/accept', {
      token: flow.token, password: nextPassword, roles: ['security_admin'],
    }).expect(400);
    expect(forged.body.error.code).toBe('invalid_input');
    expect(await fixture.database.collection('users').findOne({ emailNormalized: flow.invitedEmail })).toBeNull();
    const response = await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: nextPassword }).expect(204);
    expectNoLogin(response);
    const user = await fixture.app.get(UsersService).findByEmail(flow.invitedEmail);
    if (!user) throw new Error('Invitation acceptance did not create an account.');
    expect(user).toMatchObject({ status: 'active', name: 'Invited test account', credentialVersion: 1, sessionVersion: 1 });
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    const roles = await fixture.app.get(UsersService).roles(user._id);
    expect(roles.sort()).toEqual(role === 'user' ? ['user'] : ['security_admin', 'user']);
    expect(await fixture.database.collection('invitations').findOne({ _id: flow.record._id }))
      .toMatchObject({ status: 'accepted', invitedBy: flow.actor.user._id });
    expect(await fixture.database.collection('portal_sessions').countDocuments({ userId: user._id })).toBe(0);
    await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
    const events = fixture.database.collection('audit_events');
    expect(await events.countDocuments({ action: 'account.invited', actor: flow.actor.user._id, target: flow.record._id })).toBe(1);
    expect(await events.countDocuments({ action: 'account.invitation_accepted', actor: user._id })).toBe(1);
    expect(await events.findOne({ action: 'account.invitation_accepted', actor: user._id }))
      .toMatchObject({ target: user._id, metadata: { invitationId: flow.record._id } });
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);

    const client = await createProtocolClient(fixture, { requireMfa: false });
    const request = authorization(fixture, client);
    const { uid, stage } = await beginInteraction(browser, request);
    expect(stage).toBe('password');
    const signedIn = await submitPassword(browser, uid, { user, password: nextPassword }).expect(200);
    if (role === 'security_admin') {
      expect(signedIn.body.stage).toBe('enroll');
      const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
      const confirmation = await browser.request('post', `/interaction/${uid}/totp/confirm`, {
        factorId: enrollment.body.factorId, code: totpCode(enrollment.body.secret),
      }).expect(200);
      expect(confirmation.body.stage).toBe('consent');
    } else {
      expect(signedIn.body.stage).toBe('consent');
    }
    const code = authorizationCode(await submitConsent(browser, uid), request);
    const tokens = await exchangeCode(fixture, request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, request);
    expect(claims.sub).toBe(user.subject);
    expect(claims.amr).toEqual(role === 'security_admin' ? ['pwd', 'otp', 'mfa'] : ['pwd']);
    const profile = await fixture.request('get', '/oidc/me').set('Authorization', `Bearer ${tokens.body.access_token}`).expect(200);
    expect(profile.body).toMatchObject({ sub: claims.sub, email: flow.invitedEmail, email_verified: true });
  });

  it('timestamps an invited account and a later password reset on the database clock', async () => {
    const flow = await invitation(['support']);
    const credentials = fixture.app.get(CredentialsService);
    const db = fixture.database;
    const before = await db.primaryTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(before.getTime() - 20 * 60_000);
      await credentials.acceptInvitation(flow.token, password());
      const user = await fixture.app.get(UsersService).findByEmail(flow.invitedEmail);
      if (!user) throw new Error('Expected an activated account.');
      const after = await db.primaryTime();
      expect(user.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(user.createdAt.getTime()).toBeLessThanOrEqual(after.getTime());
      expect(user.emailVerifiedAt).toEqual(user.createdAt);
      expect(user.updatedAt).toEqual(user.createdAt);
      const roles = await db.collection('role_assignments').find({ userId: user._id }).toArray();
      expect(roles.map(role => role.role).sort()).toEqual(['support', 'user']);
      for (const role of roles) expect(role.createdAt).toEqual(user.createdAt);
      const credential = db.collection('password_credentials');
      expect((await credential.findOne({ userId: user._id }))?.changedAt).toEqual(user.createdAt);

      vi.setSystemTime(after.getTime() + 20 * 60_000);
      const token = await issue(user);
      await credentials.reset(token, password());
      const changed = await credential.findOne({ userId: user._id });
      if (!changed) throw new Error('Expected a password credential after reset.');
      expect(changed.changedAt.getTime()).toBeGreaterThanOrEqual(after.getTime());
      expect(changed.changedAt.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime());
    } finally { vi.useRealTimers(); }
  });

  it.each(['expired', 'revoked'] as const)('rejects a physically retained %s invitation', async (kind) => {
    const flow = await invitation();
    await fixture.database.collection('invitations').updateOne({ _id: flow.record._id }, {
      $set: kind === 'expired' ? { expiresAt: new Date(Date.now() - 1000) } : { status: 'revoked' },
    });
    const response = await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expectNoLogin(response);
    expect(await fixture.database.collection('users').findOne({ emailNormalized: flow.invitedEmail })).toBeNull();
    expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(0);
  });

  it('rolls back account activation if the accepted invitation reaches its deadline before commit', async () => {
    const flow = await invitation();
    const db = fixture.database;
    const invite = db.collection('invitations');
    await expectExpiryAfterRedemption(
      browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }),
      flow.record.expiresAt,
      (session) => invite.findOne({ _id: flow.record._id, status: 'accepted' }, { session, projection: { _id: 1 } }),
    );
    expect(await invite.findOne({ _id: flow.record._id })).toEqual(flow.record);
    expect(await fixture.app.get(UsersService).findByEmail(flow.invitedEmail)).toBeNull();
    expect(await db.collection('password_credentials').countDocuments({})).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
  });

  it.each(['expiry', 'mailbox change'] as const)('rolls back invitation activation on %s during notification enqueueing', async (condition) => {
    const flow = await invitation();
    const outbox = fixture.app.get(OutboxService);
    const notify = outbox.notify.bind(outbox);
    const hook = vi.spyOn(outbox, 'notify').mockImplementationOnce(async (email, subject, text, session) => {
      await notify(email, subject, text, session);
      const change = condition === 'expiry' ? { expiresAt: new Date(0) } : { emailNormalized: 'changed@example.test' };
      await fixture.database.collection('invitations').updateOne({ _id: flow.record._id }, { $set: change }, { session });
    });
    try {
      const response = await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
      expectNoLogin(response);
      expect(hook).toHaveBeenCalledOnce();
      expect(await fixture.database.collection('invitations').findOne({ _id: flow.record._id })).toEqual(flow.record);
      expect(await fixture.app.get(UsersService).findByEmail(flow.invitedEmail)).toBeNull();
      expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    } finally { hook.mockRestore(); }
  });

  it.each(['undeliverable', 'mismatched'] as const)('rejects a pending invitation with a %s mailbox before hashing', async (condition) => {
    const flow = await invitation();
    const email = condition === 'undeliverable' ? 'a'.repeat(65) + '@example.test' : flow.invitedEmail;
    const emailNormalized = condition === 'mismatched' ? 'other@example.test' : email;
    const db = fixture.database;
    await db.collection('invitations').updateOne({ _id: flow.record._id }, { $set: { email, emailNormalized } });
    const passwords = fixture.app.get(PasswordService);
    const before = passwords.capacity().completed;
    const response = await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expect(passwords.capacity().completed).toBe(before);
    expect(await db.collection('users').countDocuments({ emailNormalized: { $in: [email, emailNormalized] } })).toBe(0);
    expect(await db.collection('invitations').findOne({ _id: flow.record._id })).toMatchObject({ status: 'pending' });
  });

  it('invalidates the old invitation when an administrator replaces it', async () => {
    const flow = await invitation();
    await fixture.request('post', '/api/v1/internal/users/invitations', flow.actor).send({
      email: flow.invitedEmail.toUpperCase(), name: 'Revised invitation', roles: ['user', 'client_admin'],
    }).expect(202);
    const replacement = await actionMail(fixture, 'invitation', '/invite', [flow.job._id]);
    await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
    await browser.request('post', '/api/v1/invitations/accept', { token: replacement.token, password: password() }).expect(204);
    const user = await fixture.app.get(UsersService).findByEmail(flow.invitedEmail);
    if (!user) throw new Error('The replacement invitation did not create an account.');
    expect(user.name).toBe('Revised invitation');
    expect((await fixture.app.get(UsersService).roles(user._id)).sort()).toEqual(['client_admin', 'user']);
    expect((await fixture.database.collection('invitations').findOne({ _id: flow.record._id }))?.status).toBe('revoked');
    const accepted = await fixture.database.collection('invitations').findOne({ emailNormalized: flow.invitedEmail, status: 'accepted' });
    if (!accepted) throw new Error('The replacement invitation was not recorded as accepted.');
    const events = fixture.database.collection('audit_events');
    expect(await events.countDocuments({ action: 'account.invited', actor: flow.actor.user._id, target: accepted._id })).toBe(1);
    const history = await fixture.request('get', '/api/v1/internal/audit/export', flow.actor)
      .query({ action: 'account.invitation_accepted', actor: user._id }).expect(200);
    expect(history.body.items).toEqual([expect.objectContaining({
      target: user._id, metadata: { invitationId: accepted._id },
    })]);
    expect(history.text).not.toContain(flow.invitedEmail);
    expect(history.text).not.toContain(replacement.token);
  });

  it('keeps the original invitation usable when auditing its replacement fails', async () => {
    const flow = await invitation();
    const db = fixture.database;
    const failure = failCompletion('audit', 'account.invited');
    try {
      await fixture.request('post', '/api/v1/internal/users/invitations', flow.actor).send({
        email: flow.invitedEmail, name: 'Uncommitted replacement', roles: ['client_admin'],
      }).expect(500);
    } finally { failure.mockRestore(); }

    expect(await db.collection('invitations').find({ emailNormalized: flow.invitedEmail }).toArray()).toEqual([flow.record]);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'invitation' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.invited' })).toBe(1);
    await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(204);
    const user = await fixture.app.get(UsersService).findByEmail(flow.invitedEmail);
    if (!user) throw new Error('The original invitation did not create an account.');
    expect(await fixture.app.get(UsersService).roles(user._id)).toEqual(['user']);
  });

  it('does not merge an invitation into an account created with the same normalized email', async () => {
    const flow = await invitation();
    const existing = await fixture.database.transaction((session) => fixture.app.get(UsersService).create({
      email: flow.invitedEmail.toUpperCase(), name: 'Existing account', roles: [], actor: 'operator:fixture',
    }, session));
    const passwords = fixture.app.get(PasswordService);
    const hashes = passwords.capacity().completed;
    await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: password() }).expect(410);
    expect(passwords.capacity().completed).toBe(hashes);
    expect(await fixture.database.collection('users').findOne({ _id: existing._id })).toEqual(existing);
    expect(await fixture.database.collection('users').countDocuments({ emailNormalized: flow.invitedEmail })).toBe(1);
    expect(await fixture.database.collection('password_credentials').countDocuments({ userId: existing._id })).toBe(0);
    expect((await fixture.database.collection('invitations').findOne({ _id: flow.record._id }))?.status).toBe('pending');
  });

  it('commits at most one activation for overlapping invitation accept requests', async () => {
    const flow = await invitation();
    const responses = await Promise.all([password(), password()].map((nextPassword) =>
      browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: nextPassword })));
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([204, 410]);
    expect(await fixture.database.collection('users').countDocuments({ emailNormalized: flow.invitedEmail })).toBe(1);
    expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it.each(['audit', 'notification'] as const)('rolls back invitation activation on %s failure and permits a clean retry', async (point) => {
    const flow = await invitation();
    const nextPassword = password();
    const failure = failCompletion(point, 'account.invitation_accepted');
    try {
      const response = await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: nextPassword }).expect(500);
      expectNoLogin(response);
      expect(response.text).not.toContain('Synthetic completion failure');
      expect(await fixture.database.collection('users').findOne({ emailNormalized: flow.invitedEmail })).toBeNull();
      expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(0);
      expect((await fixture.database.collection('invitations').findOne({ _id: flow.record._id }))?.status).toBe('pending');
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    } finally { failure.mockRestore(); }
    await browser.request('post', '/api/v1/invitations/accept', { token: flow.token, password: nextPassword }).expect(204);
  });

  it.each(['active', 'suspended', 'unverified', 'mismatched_mailbox'] as const)('keeps the public forgot-password response independent of %s account eligibility', async (status) => {
    const actor = await fixture.createActor();
    if (status === 'active') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { email: actor.user.email.toUpperCase() } });
    if (status === 'mismatched_mailbox') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { email: email() } });
    if (status === 'suspended') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { status: 'suspended' } });
    if (status === 'unverified') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $unset: { emailVerifiedAt: '' } });
    const known = await browser.request('post', '/api/v1/password/forgot', { email: actor.user.email }).expect(202);
    const unknown = await browser.request('post', '/api/v1/password/forgot', { email: email() }).expect(202);
    expect(known.body).toEqual(unknown.body);
    expect(Object.keys(known.body)).toEqual(['message']);
    expectNoLogin(known); expectNoLogin(unknown);
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(0);
    const jobs = await fixture.database.collection('mail_outbox').find({ type: 'password_reset_request' }).toArray();
    expect(jobs).toHaveLength(2);
    // Exercise the deferred processor directly; no worker timer, lease or SMTP is started.
    for (const job of jobs) {
      expect(job.payload).not.toHaveProperty('to');
      const payload = fixture.app.get(KeyringService).open<MailPayload>(job.payload, `mail:${job._id}`);
      await fixture.database.transaction(async (session) => { await fixture.app.get(ResetRequestsService).process(payload.to, session); return true; });
    }
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(status === 'active' ? 1 : 0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(status === 'active' ? 1 : 0);
    if (status === 'active') {
      const message = await actionMail(fixture, 'password_reset', '/reset-password');
      expect(message.payload.to).toBe(actor.user.email.toUpperCase());
      expect((await actionRecord(message.token)).userId).toBe(actor.user._id);
      await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    }
    const user = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    expect(user?.credentialVersion).toBe(actor.user.credentialVersion);
    expect(user?.sessionVersion).toBe(actor.user.sessionVersion);
  });

  it('silently caps account reset requests while preserving the generic response and hashed tracker', async () => {
    const address = email();
    const responses: supertest.Response[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) responses.push(await browser.request('post', '/api/v1/password/forgot', { email: address }).expect(202));
    for (const response of responses) expect(response.body).toEqual(responses[0]!.body);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset_request' })).toBe(3);
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(0);
    expect(JSON.stringify(await fixture.database.collection('rate_limit_buckets').find({}).toArray())).not.toContain(address);
  });

  it.each(['before commit', 'after commit'] as const)('reports a password reset write timeout %s and applies the link exactly once', async (point) => {
    const { actor, hash } = await passwordAccount();
    const userId = actor.user._id;
    const token = await issue(actor.user);
    const nextPassword = password();
    const reset = () => browser.request('post', '/api/v1/password/reset', { token, password: nextPassword });
    const actions = fixture.app.get(ActionTokensService);
    const consume = actions.consume.bind(actions);
    const fault = vi.spyOn(actions, 'consume').mockImplementationOnce(async (action, session) => {
      await consume(action, session);
      if (point === 'before commit') {
        throw new MongoWriteConcernError({ ok: 1, writeConcernError: { code: 64, errmsg: 'Private write timeout' } });
      }
      const commit = session.commitTransaction.bind(session);
      vi.spyOn(session, 'commitTransaction').mockImplementationOnce(async (options) => {
        await commit(options);
        // A maxTimeMS error with this label can propagate directly from withTransaction.
        throw new MongoWriteConcernError({
          ok: 1, writeConcernError: { code: 50, errmsg: 'Private commit timeout' },
          errorLabels: [MongoErrorLabel.UnknownTransactionCommitResult],
        });
      });
    });
    try {
      const response = await reset().expect(503).expect('Retry-After', '5');
      expect(response.body.error).toEqual({ code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: response.headers['x-request-id'] });
      expectNoLogin(response);
      expect(fault).toHaveBeenCalledOnce();
    } finally { fault.mockRestore(); }

    const audit = fixture.database.collection('audit_events');
    const mail = fixture.database.collection('mail_outbox');
    const credentials = fixture.database.collection('password_credentials');
    const committed = point === 'after commit';
    expect(Boolean((await actionRecord(token)).consumedAt)).toBe(committed);
    const stored = await credentials.findOne({ userId });
    expect(stored).not.toBeNull();
    expect(stored!.hash === hash).toBe(!committed);
    expect(await audit.countDocuments({ actor: userId, action: 'account.password_reset' })).toBe(Number(committed));
    expect(await mail.countDocuments({ type: 'security_notification' })).toBe(Number(committed));
    await fixture.request('get', '/api/v1/portal/session', actor).expect(committed ? 401 : 200);
    await reset().expect(committed ? 410 : 204);
    expect(await fixture.app.get(PasswordService).verify(nextPassword, (await credentials.findOne({ userId }))?.hash)).toBe(true);
    expect(await audit.countDocuments({ actor: userId, action: 'account.password_reset' })).toBe(1);
    expect(await mail.countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('changes the password once, revokes existing authorization, and still requires the enrolled factor', async () => {
    const { actor, currentPassword, hash } = await passwordAccount();
    await enrollExistingTotp(fixture, actor.user);
    await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(actor.user._id, session));
    const factors = await fixture.database.collection('mfa_factors').find({ userId: actor.user._id }).toArray();
    const codes = await fixture.database.collection('recovery_codes').find({ userId: actor.user._id }).sort({ _id: 1 }).toArray();
    const token = await issue(actor.user);
    const nextPassword = password();
    const response = await browser.request('post', '/api/v1/password/reset', { token, password: nextPassword }).expect(204);
    expectNoLogin(response);
    const user = await fixture.app.get(UsersService).active(actor.user._id);
    expect(user.subject).toBe(actor.user.subject);
    expect(user.credentialVersion).toBe(actor.user.credentialVersion + 1);
    expect(user.sessionVersion).toBe(actor.user.sessionVersion + 1);
    const updated = await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id });
    expect(updated?.hash).not.toBe(hash);
    expect(await fixture.app.get(PasswordService).verify(currentPassword, updated?.hash)).toBe(false);
    expect(await fixture.app.get(PasswordService).verify(nextPassword, updated?.hash)).toBe(true);
    expect(await fixture.database.collection('mfa_factors').find({ userId: user._id }).toArray()).toEqual(factors);
    expect(await fixture.database.collection('recovery_codes').find({ userId: user._id }).sort({ _id: 1 }).toArray()).toEqual(codes);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: user._id, destroyedAt: { $exists: false } })).toBe(0);
    expect(await fixture.database.collection('portal_sessions').countDocuments({ userId: user._id })).toBe(1);
    expect((await actionRecord(token)).consumedAt).toBeInstanceOf(Date);
    await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
    await browser.request('post', '/api/v1/password/reset', { token, password: password() }).expect(410);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset', actor: user._id })).toBe(1);
    expect(await fixture.database.collection('audit_events').findOne({ action: 'account.sessions_revoked', requestId: response.headers['x-request-id'] }))
      .toMatchObject({ actor: user._id, target: user._id, metadata: { reason: 'password_reset' } });
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    const client = await createProtocolClient(fixture);
    const interaction = await beginInteraction(browser, authorization(fixture, client));
    const login = await submitPassword(browser, interaction.uid, { user, password: nextPassword }).expect(200);
    expect(login.body.stage).toBe('mfa');
    await browser.request('post', `/interaction/${interaction.uid}/consent`, { approve: true }).expect(409);
  });

  it.each(['expired', 'wrong_purpose', 'stale_credentials', 'stale_sessions', 'suspended', 'unverified', 'mismatched_mailbox', 'consumed', 'unknown'] as const)(
    'rejects a %s reset token without mutating credentials', async (kind) => {
      const { actor, hash } = await passwordAccount();
      const token = await issue(actor.user, kind === 'wrong_purpose' ? 'email_verify' : 'password_reset');
      const action = await actionRecord(token);
      if (kind === 'expired') await fixture.database.collection('action_tokens').updateOne({ _id: action._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      if (kind === 'consumed') await fixture.database.collection('action_tokens').updateOne({ _id: action._id }, { $set: { consumedAt: new Date() } });
      if (kind === 'stale_credentials') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $inc: { credentialVersion: 1 } });
      if (kind === 'stale_sessions') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $inc: { sessionVersion: 1 } });
      if (kind === 'suspended') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { status: 'suspended' } });
      if (kind === 'unverified') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $unset: { emailVerifiedAt: '' } });
      if (kind === 'mismatched_mailbox') await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $set: { email: email() } });
      const before = await fixture.database.collection('users').findOne({ _id: actor.user._id });
      const beforeToken = await actionRecord(token);
      const hashAttempt = vi.spyOn(fixture.app.get(PasswordService), 'hash');
      const response = await browser.request('post', '/api/v1/password/reset', { token: kind === 'unknown' ? password() : token, password: password() }).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(hashAttempt).not.toHaveBeenCalled();
      expectNoLogin(response);
      expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
      expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(before);
      expect(await actionRecord(token)).toEqual(beforeToken);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset' })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    },
  );

  it('keeps a reset link usable when the password contains the account email', async () => {
    const { actor } = await passwordAccount();
    const token = await issue(actor.user);
    const hashAttempt = vi.spyOn(fixture.app.get(PasswordService), 'hash');
    const response = await browser.request('post', '/api/v1/password/reset', {
      token, password: actor.user.email.toUpperCase() + '-new-password',
    }).expect(400);
    expect(response.body.error.code).toBe('weak_password');
    expect(hashAttempt).not.toHaveBeenCalled();
    expect((await actionRecord(token)).consumedAt).toBeUndefined();
    await browser.request('post', '/api/v1/password/reset', { token, password: password() }).expect(204);
    expect(hashAttempt).toHaveBeenCalledTimes(1);
  });

  it('uses primary time for action expiry with opposite issuer and consumer clock offsets', async () => {
    const { actor } = await passwordAccount();
    const credentials = fixture.app.get(CredentialsService);
    const db = fixture.database.connection.db!;
    const before: Date = (await db.command({ hello: 1 })).localTime;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(before.getTime() - 20 * 60_000);
      const token = await issue(actor.user, 'email_verify');
      const issued = await actionRecord(token);
      const afterIssue: Date = (await db.command({ hello: 1 })).localTime;
      expect(issued.createdAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
      expect(issued.createdAt.getTime()).toBeLessThanOrEqual(afterIssue.getTime());
      expect(issued.expiresAt.getTime() - issued.createdAt.getTime()).toBe(15 * 60_000);

      vi.setSystemTime(afterIssue.getTime() + 20 * 60_000);
      await credentials.verifyEmail(token, 'email_verify');
      const afterUse: Date = (await db.command({ hello: 1 })).localTime;
      const used = await actionRecord(token);
      expect(used.consumedAt!.getTime()).toBeGreaterThanOrEqual(afterIssue.getTime());
      expect(used.consumedAt!.getTime()).toBeLessThanOrEqual(afterUse.getTime());
      const verified = await fixture.app.get(UsersService).active(actor.user._id);
      expect(verified.emailVerifiedAt!.getTime()).toBeGreaterThanOrEqual(afterIssue.getTime());
      expect(verified.emailVerifiedAt!.getTime()).toBeLessThanOrEqual(afterUse.getTime());

      const expired = await issue(actor.user);
      const prior = await actionRecord(expired);
      await fixture.database.collection('action_tokens').updateOne({ _id: prior._id }, { $set: { expiresAt: before } });
      vi.setSystemTime(before.getTime() - 20 * 60_000);
      const hash = vi.spyOn(fixture.app.get(PasswordService), 'hash');
      await expect(credentials.reset(expired, password())).rejects.toMatchObject({ code: 'invalid_action' });
      expect(hash).not.toHaveBeenCalled();
      expect((await actionRecord(expired)).consumedAt).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('rechecks the reset token when its replacement was issued during hashing', async () => {
    const { actor, hash } = await passwordAccount();
    const token = await issue(actor.user);
    const passwords = fixture.app.get(PasswordService);
    const derive = passwords.hash.bind(passwords);
    let replacement: string | undefined;
    const attempt = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (value) => {
      replacement = await issue(actor.user);
      return derive(value);
    });
    const response = await browser.request('post', '/api/v1/password/reset', { token, password: password() }).expect(410);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(response.body.error.code).toBe('invalid_action');
    expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset' })).toBe(0);
    expect(replacement).toBeDefined();
    await browser.request('post', '/api/v1/password/reset', { token: replacement, password: password() }).expect(204);
  });

  it.each(['unverified', 'mismatched_mailbox'] as const)('rechecks a mailbox that became %s during password hashing', async (change) => {
    const { actor, hash } = await passwordAccount();
    const token = await issue(actor.user);
    const passwords = fixture.app.get(PasswordService);
    const derive = passwords.hash.bind(passwords);
    const hook = vi.spyOn(passwords, 'hash').mockImplementationOnce(async (value) => {
      const result = await derive(value);
      const update = change === 'unverified' ? { $unset: { emailVerifiedAt: '' as const } } : { $set: { email: email() } };
      await fixture.database.collection('users').updateOne({ _id: actor.user._id }, update);
      return result;
    });
    try {
      const response = await browser.request('post', '/api/v1/password/reset', { token, password: password() }).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(hook).toHaveBeenCalledOnce();
      expect((await actionRecord(token)).consumedAt).toBeUndefined();
      expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset' })).toBe(0);
    } finally { hook.mockRestore(); }
  });

  it('does not consume a reset link on GET or accept a browser-supplied account identifier', async () => {
    const { actor, hash } = await passwordAccount();
    const token = await issue(actor.user);
    await browser.request('get', `/api/v1/password/reset?token=${encodeURIComponent(token)}`).expect(404);
    await browser.request('post', '/api/v1/password/reset', { token, password: password(), userId: randomUUID() }).expect(400);
    expect((await actionRecord(token)).consumedAt).toBeUndefined();
    expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
  });

  it('invalidates the earlier reset token when a replacement is issued without revoking a live session', async () => {
    const { actor } = await passwordAccount();
    const old = await issue(actor.user);
    const replacement = await issue(actor.user);
    expect((await actionRecord(old)).consumedAt).toBeInstanceOf(Date);
    await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    await browser.request('post', '/api/v1/password/reset', { token: old, password: password() }).expect(410);
    await browser.request('post', '/api/v1/password/reset', { token: replacement, password: password() }).expect(204);
  });

  it('serializes overlapping reset requests so only the winning password and one audit commit', async () => {
    const { actor } = await passwordAccount();
    const token = await issue(actor.user);
    const choices = [password(), password()];
    const responses = await Promise.all(choices.map((nextPassword) => browser.request('post', '/api/v1/password/reset', { token, password: nextPassword })));
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([204, 410]);
    const winner = responses.findIndex((response) => response.status === 204);
    const credential = await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id });
    expect(await fixture.app.get(PasswordService).verify(choices[winner]!, credential?.hash)).toBe(true);
    expect(await fixture.app.get(PasswordService).verify(choices[1 - winner]!, credential?.hash)).toBe(false);
    const user = await fixture.app.get(UsersService).active(actor.user._id);
    expect(user.credentialVersion).toBe(actor.user.credentialVersion + 1);
    expect(user.sessionVersion).toBe(actor.user.sessionVersion + 1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it.each(['audit', 'notification'] as const)('rolls back reset consumption, credentials and revocations on %s failure', async (point) => {
    const { actor, hash } = await passwordAccount();
    const token = await issue(actor.user);
    const before = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    const nextPassword = password();
    const failure = failCompletion(point, 'account.password_reset');
    try {
      const response = await browser.request('post', '/api/v1/password/reset', { token, password: nextPassword }).expect(500);
      expectNoLogin(response);
      expect(response.text).not.toContain('Synthetic completion failure');
      expect((await actionRecord(token)).consumedAt).toBeUndefined();
      expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(before);
      expect((await fixture.database.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
      expect(await fixture.database.collection('oidc_objects').countDocuments({ accountId: actor.user._id, destroyedAt: { $exists: true } })).toBe(0);
      expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: { $in: ['account.password_reset', 'account.sessions_revoked'] } })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    } finally { failure.mockRestore(); }
    await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    await browser.request('post', '/api/v1/password/reset', { token, password: nextPassword }).expect(204);
  });

  describe.each(['during the final notification', 'before commit'] as const)('link expiry %s', (timing) => {
    it.each(['password_reset', 'email_verify', 'email_change'] as const)('rolls back %s', async (purpose) => {
      const { actor, hash } = await passwordAccount();
      const db = fixture.database;
      const users = db.collection('users');
      const tokens = db.collection('action_tokens');
      if (purpose === 'email_verify') await users.updateOne({ _id: actor.user._id }, { $unset: { emailVerifiedAt: '' } });
      const nextEmail = email();
      const token = await issue(actor.user, purpose, purpose === 'email_change' ? { email: nextEmail, emailNormalized: nextEmail } : undefined);
      const record = await actionRecord(token);
      const before = await users.findOne({ _id: actor.user._id });
      const request = purpose === 'password_reset'
        ? browser.request('post', '/api/v1/password/reset', { token, password: password() })
        : browser.request('post', '/api/v1/email/verify', { token, purpose });

      if (timing === 'before commit') {
        await expectExpiryAfterRedemption(request, record.expiresAt, (session) =>
          tokens.findOne({ _id: record._id, consumedAt: { $exists: true } }, { session, projection: { _id: 1 } }));
      } else {
        const outbox = fixture.app.get(OutboxService);
        const notify = outbox.notify.bind(outbox);
        const hook = vi.spyOn(outbox, 'notify').mockImplementationOnce(async (to, subject, text, session) => {
          await notify(to, subject, text, session);
          await tokens.updateOne({ _id: record._id }, { $set: { expiresAt: new Date(0) } }, { session });
        });
        try {
          const response = await request.expect(410);
          expect(response.body.error.code).toBe('invalid_action');
          expectNoLogin(response);
          expect(hook).toHaveBeenCalledOnce();
        } finally { hook.mockRestore(); }
      }

      expect(await actionRecord(token)).toEqual(record);
      expect(await users.findOne({ _id: actor.user._id })).toEqual(before);
      expect((await db.collection('password_credentials').findOne({ userId: actor.user._id }))?.hash).toBe(hash);
      expect((await db.collection('portal_sessions').findOne({ _id: actor.session._id }))?.revokedAt).toBeUndefined();
      expect(await db.collection('oidc_objects').countDocuments({ accountId: actor.user._id, destroyedAt: { $exists: true } })).toBe(0);
      expect(await db.collection('audit_events').countDocuments({
        actor: actor.user._id, action: { $in: [`account.${purpose}`, 'account.sessions_revoked'] },
      })).toBe(0);
      expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    });
  });

  it.each([
    { path: '/api/v1/password/forgot', body: { email: 'synthetic@example.test' } },
    { path: '/api/v1/password/reset', body: { token: 'synthetic-unclaimed-token', password: 'synthetic-new-password' } },
    { path: '/api/v1/invitations/accept', body: { token: 'synthetic-unclaimed-token', password: 'synthetic-new-password' } },
    { path: '/api/v1/email/verify', body: { token: 'synthetic-unclaimed-token', purpose: 'email_verify' } },
  ])('requires anonymous browser CSRF before acting on $path', async ({ path, body }) => {
    const response = await browser.request('post', path, body).unset('X-CSRF-Token').expect(403);
    expect(response.body.error.code).toBe('invalid_csrf');
    expectNoLogin(response);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
  });

  it('sends verification to the account mailbox and allows password login after one confirmation', async () => {
    const { actor, currentPassword } = await passwordAccount();
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const path = `/api/v1/internal/users/${actor.user._id}/email-verification`;
    await fixture.database.collection('users').updateOne({ _id: actor.user._id }, { $unset: { emailVerifiedAt: '' } });
    const client = await createProtocolClient(fixture);
    const interaction = await beginInteraction(browser, authorization(fixture, client));
    const identity = { user: actor.user, password: currentPassword };
    await submitPassword(browser, interaction.uid, identity).expect(401);
    const queued = await fixture.request('post', path, admin).send({}).expect(202);
    const { url, token, payload } = await actionMail(fixture, 'email_verify', '/verify-email');
    expect(payload.to).toBe(actor.user.email);
    expect(queued.text).not.toContain(token);
    expect(await fixture.database.collection('audit_events').countDocuments({
      action: 'account.email_verification_requested', actor: admin.user._id, target: actor.user._id,
    })).toBe(1);
    const confirmation = Object.fromEntries(url.searchParams);
    const response = await browser.request('post', '/api/v1/email/verify', confirmation).expect(204);
    expectNoLogin(response);
    const user = await fixture.app.get(UsersService).active(actor.user._id);
    expect(user.email).toBe(actor.user.email);
    expect(user.subject).toBe(actor.user.subject);
    expect(user.emailVerifiedAt).toBeInstanceOf(Date);
    expect(user.credentialVersion).toBe(actor.user.credentialVersion);
    expect(user.sessionVersion).toBe(actor.user.sessionVersion);
    expect((await actionRecord(token)).consumedAt).toBeInstanceOf(Date);
    await browser.request('post', '/api/v1/email/verify', confirmation).expect(410);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.email_verify', actor: user._id })).toBe(1);
    await submitPassword(browser, interaction.uid, identity).expect(200);
    await fixture.request('post', path, admin).send({}).expect(409);
  });

  it('restricts verification issuance to a fresh administrator and the stored active mailbox', async () => {
    const target = await fixture.createActor();
    const support = await fixture.createActor({ roles: ['support'] });
    const stale = await fixture.createActor({ roles: ['security_admin'], authAgeSeconds: fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') + 60 });
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const path = `/api/v1/internal/users/${target.user._id}/email-verification`;
    const db = fixture.database;
    await db.collection('users').updateOne({ _id: target.user._id }, { $unset: { emailVerifiedAt: '' } });
    await fixture.request('post', path, support).send({}).expect(403);
    await fixture.request('post', path, stale).send({}).expect(403);
    await fixture.request('post', path, admin).send({ email: email() }).expect(400);
    await db.collection('users').updateOne({ _id: target.user._id }, { $set: { status: 'suspended' } });
    await fixture.request('post', path, admin).send({}).expect(409);
    await db.collection('users').updateOne({ _id: target.user._id }, { $set: { status: 'active', email: email() } });
    await fixture.request('post', path, admin).send({}).expect(409);
    expect(await db.collection('action_tokens').countDocuments({ purpose: 'email_verify' })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'email_verify' })).toBe(0);
  });

  it('invalidates a replaced verification link and binds its replacement to the mailbox at issuance', async () => {
    const target = await fixture.createActor();
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const path = `/api/v1/internal/users/${target.user._id}/email-verification`;
    const users = fixture.database.collection('users');
    await users.updateOne({ _id: target.user._id }, { $unset: { emailVerifiedAt: '' } });
    await fixture.request('post', path, admin).send({}).expect(202);
    const first = await actionMail(fixture, 'email_verify', '/verify-email');
    await fixture.request('post', path, admin).send({}).expect(202);
    const second = await actionMail(fixture, 'email_verify', '/verify-email', [first.job._id]);
    await browser.request('post', '/api/v1/email/verify', Object.fromEntries(first.url.searchParams)).expect(410);
    const newEmail = email();
    await users.updateOne({ _id: target.user._id }, { $set: { email: newEmail, emailNormalized: newEmail } });
    await browser.request('post', '/api/v1/email/verify', Object.fromEntries(second.url.searchParams)).expect(410);
    expect((await users.findOne({ _id: target.user._id }))?.emailVerifiedAt).toBeUndefined();
    expect((await actionRecord(second.token)).consumedAt).toBeUndefined();
  });

  it('accepts an earlier verification token that has account versions and no mailbox payload', async () => {
    const target = await fixture.createActor();
    await fixture.database.collection('users').updateOne({ _id: target.user._id }, { $unset: { emailVerifiedAt: '' } });
    const token = await issue(target.user, 'email_verify');
    const record = await actionRecord(token);
    await fixture.database.collection('action_tokens').updateOne({ _id: record._id }, { $unset: { payload: '' } });
    await browser.request('post', '/api/v1/email/verify', { purpose: 'email_verify', token }).expect(204);
    expect((await actionRecord(token)).consumedAt).toBeInstanceOf(Date);
  });

  it('preserves the outstanding verification link when auditing a replacement fails', async () => {
    const target = await fixture.createActor();
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const path = `/api/v1/internal/users/${target.user._id}/email-verification`;
    const db = fixture.database;
    await db.collection('users').updateOne({ _id: target.user._id }, { $unset: { emailVerifiedAt: '' } });
    await fixture.request('post', path, admin).send({}).expect(202);
    const first = await actionMail(fixture, 'email_verify', '/verify-email');
    const failure = failCompletion('audit', 'account.email_verification_requested');
    try { await fixture.request('post', path, admin).send({}).expect(500); }
    finally { failure.mockRestore(); }
    expect(await db.collection('action_tokens').countDocuments({ purpose: 'email_verify', userId: target.user._id })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'email_verify' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.email_verification_requested', target: target.user._id })).toBe(1);
    await browser.request('post', '/api/v1/email/verify', Object.fromEntries(first.url.searchParams)).expect(204);
  });

  it('checks email-change freshness before reporting availability of a normalized address', async () => {
    const fresh = await fixture.createActor();
    const stale = await fixture.createActor({ authAgeSeconds: fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') + 60 });
    const occupied = fresh.user.email.toUpperCase();
    for (const target of [occupied, email()]) {
      const result = await fixture.request('post', '/api/v1/me/email-change', stale).send({ email: target }).expect(403);
      expect(result.body.error.code).toBe('step_up_required');
    }
    const conflict = await fixture.request('post', '/api/v1/me/email-change', fresh).send({ email: occupied }).expect(409);
    expect(conflict.body.error.code).toBe('email_unavailable');
    expect(await fixture.database.collection('action_tokens').countDocuments({ purpose: 'email_change' })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  it('keeps an email change pending until verification, then preserves subject and revokes old authorization', async () => {
    const actor = await fixture.createActor();
    const nextEmail = email();
    await fixture.request('post', '/api/v1/me/email-change', actor).send({ email: nextEmail.toUpperCase() }).expect(202);
    const message = await actionMail(fixture, 'email_change', '/verify-email');
    expect(message.payload.to).toBe(nextEmail.toUpperCase());
    expect((await fixture.app.get(UsersService).active(actor.user._id)).email).toBe(actor.user.email);
    const response = await browser.request('post', '/api/v1/email/verify', Object.fromEntries(message.url.searchParams)).expect(204);
    expectNoLogin(response);
    const user = await fixture.app.get(UsersService).active(actor.user._id);
    expect(user.subject).toBe(actor.user.subject);
    expect(user.emailNormalized).toBe(nextEmail);
    expect(user.sessionVersion).toBe(actor.user.sessionVersion + 1);
    expect(await fixture.app.get(UsersService).findByEmail(actor.user.email)).toBeNull();
    await fixture.request('get', '/api/v1/portal/session', actor).expect(401);
    await browser.request('post', '/api/v1/email/verify', { token: message.token, purpose: 'email_change' }).expect(410);
    const notices = await fixture.database.collection('mail_outbox').find({ type: 'security_notification' }).toArray();
    expect(notices).toHaveLength(2);
    for (const notice of notices) expect(fixture.app.get(KeyringService).open<MailPayload>(notice.payload, `mail:${notice._id}`).to).toBe(actor.user.email);
  });

  it.each(['missing', 'invalid_address', 'mismatched_normalization', 'extra_fields'] as const)('rejects %s email-change payload without consuming the token or changing the account', async (kind) => {
    const actor = await fixture.createActor();
    const nextEmail = email();
    const payload = kind === 'missing' ? undefined
      : kind === 'invalid_address' ? { email: 'not-an-address', emailNormalized: 'not-an-address' }
      : kind === 'mismatched_normalization' ? { email: nextEmail, emailNormalized: email() }
      : { email: nextEmail, emailNormalized: nextEmail, status: 'suspended', credentialVersion: 100 };
    const token = await issue(actor.user, 'email_change', payload);
    const before = await fixture.database.collection('users').findOne({ _id: actor.user._id });
    const response = await browser.request('post', '/api/v1/email/verify', { token, purpose: 'email_change' }).expect(410);
    expect(response.body.error.code).toBe('invalid_action');
    expectNoLogin(response);
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(before);
    expect((await actionRecord(token)).consumedAt).toBeUndefined();
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.email_change' })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
  });

  it('rolls back email verification when the target address has acquired another account', async () => {
    const actor = await fixture.createActor();
    const nextEmail = email();
    await fixture.request('post', '/api/v1/me/email-change', actor).send({ email: nextEmail }).expect(202);
    const { token } = await actionMail(fixture, 'email_change', '/verify-email');
    const other = await fixture.database.transaction((session) => fixture.app.get(UsersService).create({
      email: nextEmail.toUpperCase(), name: 'Competing account', roles: [], actor: 'operator:fixture',
    }, session));
    await browser.request('post', '/api/v1/email/verify', { token, purpose: 'email_change' }).expect(410);
    expect((await actionRecord(token)).consumedAt).toBeUndefined();
    expect((await fixture.app.get(UsersService).active(actor.user._id)).email).toBe(actor.user.email);
    expect((await fixture.app.get(UsersService).active(other._id)).subject).toBe(other.subject);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.email_change' })).toBe(0);
    await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
  });
});
