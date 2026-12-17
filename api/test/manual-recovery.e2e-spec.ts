import { randomBytes, randomUUID } from 'node:crypto';
import type supertest from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import type { RecoveryRequest, Role } from '../src/database/entities.js';
import { GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { MFA_ACR } from '../src/oidc/provider.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { UsersService } from '../src/users/users.service.js';
import { actionMail } from './support/action-mail.js';
import { createGoogleSigningMaterial, routeGoogleFetch, type GoogleTransport } from './support/google-flow.js';
import { createHttpFixture, type HttpActor, type HttpFixture } from './support/http-fixture.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';
import {
  authorization, authorizationCode, beginInteraction, createProtocolClient, enrollExistingTotp,
  exchangeCode, ProtocolBrowser, submitConsent, submitPassword, totpCode, verifiedIdentityToken,
} from './support/oidc-flow.js';

describe('manual factor recovery: independent review, delay and transactional completion', () => {
  let fixture: HttpFixture;
  let target: HttpActor;
  let requester: HttpActor;
  let first: HttpActor;
  let second: HttpActor;
  let oldHash: string;
  let google: GoogleTransport | undefined;
  const oldPassword = randomBytes(32).toString('base64url');
  const evidence = 'fixture-case/manual-recovery';

  beforeAll(async () => {
    fixture = await createHttpFixture({ google: true });
    oldHash = await fixture.app.get(PasswordService).hash(oldPassword);
  });
  beforeEach(async () => {
    await fixture.reset();
    target = await fixture.createActor();
    requester = await fixture.createActor({ roles: ['support'] });
    first = await fixture.createActor({ roles: ['security_admin'] });
    second = await fixture.createActor({ roles: ['security_admin'] });
    await enrollExistingTotp(fixture, target.user);
    await seedSecurityKey(fixture, target.user);
    await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(target.user._id, session));
  });
  afterEach(() => { google?.restore(); google = undefined; });
  afterAll(async () => { await fixture?.close(); });

  function seedOldPassword() {
    return fixture.database.collection('password_credentials').insertOne({
      _id: randomUUID(), userId: target.user._id, hash: oldHash, changedAt: new Date(),
    });
  }

  async function review(id: string): Promise<RecoveryRequest> {
    const record = await fixture.database.collection('recovery_requests').findOne({ _id: id });
    if (!record) throw new Error('The isolated manual-review record is missing.');
    return record;
  }

  async function requestReview(actor = requester, userId = target.user._id): Promise<RecoveryRequest> {
    const response = await fixture.request('post', `/api/v1/internal/users/${userId}/recovery`, actor).send({ evidenceReference: evidence }).expect(201);
    if (typeof response.body.id !== 'string') throw new Error('Manual recovery did not return its identifier.');
    const record = await review(response.body.id);
    expect(response.body).toEqual({ id: record._id, status: 'pending', expiresAt: record.expiresAt.toISOString() });
    return record;
  }

  function approve(id: string, actor: HttpActor) {
    return fixture.request('post', `/api/v1/internal/recoveries/${id}/approvals`, actor).send({});
  }

  function complete(id: string, actor = second) {
    return fixture.request('post', `/api/v1/internal/recoveries/${id}/complete`, actor).send({});
  }

  function cancel(id: string, actor = requester) {
    return fixture.request('delete', `/api/v1/internal/recoveries/${id}`, actor).send({});
  }

  async function approvedReview(): Promise<RecoveryRequest> {
    const record = await requestReview();
    await approve(record._id, first).expect(200);
    await approve(record._id, second).expect(200);
    return review(record._id);
  }

  async function mature(id: string): Promise<void> {
    // Only change owned fixture data; do not sleep a day or change the process clock.
    const result = await fixture.database.collection('recovery_requests').updateOne({ _id: id, status: 'approved' }, [{ $set: { notBefore: { $subtract: ['$$NOW', 1000] } } }]);
    expect(result.modifiedCount).toBe(1);
  }

  async function targetState() {
    const userId = target.user._id;
    const [user, password, factors, securityKeys, codes, sessions, objects, tokens, mail, audit] = await Promise.all([
      fixture.database.collection('users').findOne({ _id: userId }),
      fixture.database.collection('password_credentials').findOne({ userId }),
      fixture.database.collection('mfa_factors').find({ userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('webauthn_credentials').find({ userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('recovery_codes').find({ userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('portal_sessions').find({ userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('oidc_objects').find({ accountId: userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('action_tokens').find({ userId }).sort({ _id: 1 }).toArray(),
      fixture.database.collection('mail_outbox').find({}).sort({ _id: 1 }).toArray(),
      fixture.database.collection('audit_events').find({ target: userId }).sort({ _id: 1 }).toArray(),
    ]);
    return { user, password, factors, securityKeys, codes, sessions, objects, tokens, mail, audit };
  }

  async function expectDenial(response: supertest.Response, actor: HttpActor, reason: string) {
    expect(response.body.error.code).toBe(reason);
    const events = await fixture.database.collection('audit_events').find({ action: 'authorization.rejected', requestId: response.headers['x-request-id'] }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: actor.user._id, outcome: 'failure', metadata: { reason } });
    expect(JSON.stringify(events)).not.toContain(evidence);
    expect(response.text).not.toContain('Synthetic manual recovery failure');
  }

  function failEffect(point: 'audit' | 'notification' | 'reset_mail', action: string) {
    if (point === 'notification') return vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic manual recovery failure'));
    if (point === 'reset_mail') return vi.spyOn(fixture.app.get(OutboxService), 'action').mockRejectedValue(new Error('Synthetic manual recovery failure'));
    const audit = fixture.app.get(AuditService); const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic manual recovery failure');
      return original(input, session);
    });
  }

  it.each([
    { stage: 'request', condition: 'invalid mailbox' }, { stage: 'complete', condition: 'invalid mailbox' },
    { stage: 'request', condition: 'unverified mailbox' }, { stage: 'approve', condition: 'unverified mailbox' },
    { stage: 'complete', condition: 'unverified mailbox' }, { stage: 'request', condition: 'missing session version' },
    { stage: 'approve', condition: 'missing session version' }, { stage: 'complete', condition: 'missing session version' },
  ] as const)('preserves credentials for a target with $condition at $stage', async ({ stage, condition }) => {
    await seedOldPassword();
    const record = stage === 'complete' ? await approvedReview() : stage === 'approve' ? await requestReview() : undefined;
    if (stage === 'complete' && record) await mature(record._id);
    const users = fixture.database.collection('users');
    const id = { _id: target.user._id };
    if (condition === 'invalid mailbox') {
      const email = 'a'.repeat(65) + '@example.test';
      await users.updateOne(id, { $set: { email, emailNormalized: email } });
    } else if (condition === 'unverified mailbox') await users.updateOne(id, { $unset: { emailVerifiedAt: '' } });
    else await users.updateOne(id, { $unset: { sessionVersion: '' } });
    const before = await targetState();
    if (!record) {
      const response = await fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, requester).send({ evidenceReference: evidence }).expect(409);
      await expectDenial(response, requester, 'recovery_unavailable');
      expect(await fixture.database.collection('recovery_requests').countDocuments({ userId: target.user._id })).toBe(0);
    } else {
      const unchanged = await review(record._id);
      if (stage === 'approve') await expectDenial(await approve(record._id, first).expect(409), first, 'recovery_unavailable');
      else await expectDenial(await complete(record._id).expect(409), second, 'recovery_unavailable');
      expect(await review(record._id)).toEqual(unchanged);
    }
    expect(await targetState()).toEqual(before);
  });

  it('refuses approval and completion while the recovery address disagrees with the sign-in address', async () => {
    await seedOldPassword();
    const record = await requestReview();
    const users = fixture.database.collection('users');
    const changeAddress = (email: string) => users.updateOne({ _id: target.user._id }, { $set: { email } });
    const otherMailbox = `${randomUUID()}@example.test`;
    await changeAddress(otherMailbox);
    const pendingState = await targetState();
    await expectDenial(await approve(record._id, first).expect(409), first, 'recovery_unavailable');
    expect((await review(record._id)).approvals).toEqual([]);
    expect(await targetState()).toEqual(pendingState);

    await changeAddress(target.user.email.toUpperCase());
    await approve(record._id, first).expect(200);
    await approve(record._id, second).expect(200);
    await mature(record._id);
    await changeAddress(otherMailbox);
    const approvedState = await targetState();
    await expectDenial(await complete(record._id).expect(409), second, 'recovery_unavailable');
    expect((await review(record._id)).status).toBe('approved');
    expect(await targetState()).toEqual(approvedState);
  });

  it('requires two independent approvals and a delay, then resets credentials and requires new MFA enrollment', async () => {
    await seedOldPassword();
    const identity = { sub: randomUUID(), email: target.user.email, name: target.user.name };
    await fixture.database.collection('external_identities').insertOne({
      _id: randomUUID(), userId: target.user._id, issuer: GOOGLE_ISSUER, subject: identity.sub,
      manifestId: 'fixture', createdAt: new Date(),
    });
    const transport = routeGoogleFetch(fixture, createGoogleSigningMaterial());
    google = transport;
    const client = await createProtocolClient(fixture, { requireMfa: false });
    async function googleLogin() {
      const browser = new ProtocolBrowser(fixture);
      const { uid } = await beginInteraction(browser, authorization(fixture, client));
      const start = await browser.request('post', `/interaction/${uid}/google/start`, {}).expect(200);
      const remote = transport.authorize(start.body.redirectTo, { identity });
      return { browser, uid, callback: remote.callback };
    }
    async function expectGoogleBlocked() {
      const flow = await googleLogin();
      const response = await flow.browser.request('get', flow.callback).expect(403);
      expect(response.body.error.code).toBe('recovery_password_required');
      expect((await flow.browser.context(flow.uid)).stage).toBe('password');
    }
    const request = await requestReview();
    expect(request).toMatchObject({ userId: target.user._id, requestedBy: requester.user._id, approvals: [], credentialVersion: target.user.credentialVersion, sessionVersion: target.user.sessionVersion });
    expect(request.expiresAt.getTime() - request.createdAt.getTime()).toBeGreaterThanOrEqual(604800000);
    expect(request.expiresAt.getTime() - request.createdAt.getTime()).toBeLessThan(604801000);
    await complete(request._id).expect(409);
    const firstApproval = await approve(request._id, first).expect(200);
    expect(firstApproval.body).toMatchObject({ status: 'pending', approvals: [first.user._id] });
    await complete(request._id).expect(409);
    const beforeApproval = (await fixture.database.primaryTime()).getTime();
    const secondApproval = await approve(request._id, second).expect(200);
    expect(secondApproval.body).toMatchObject({ status: 'approved', approvals: [first.user._id, second.user._id] });
    const approved = await review(request._id);
    expect(approved.notBefore.getTime()).toBeGreaterThanOrEqual(beforeApproval + 86400000);
    expect(approved.expiresAt).toEqual(request.expiresAt);
    const tooSoon = await complete(request._id).expect(409);
    await expectDenial(tooSoon, second, 'recovery_unavailable');

    await mature(request._id);
    const response = await complete(request._id).expect(204);
    expect(response.headers['set-cookie']).toBeUndefined();
    const changed = await fixture.app.get(UsersService).active(target.user._id);
    expect(changed).toMatchObject({ credentialVersion: target.user.credentialVersion + 1, sessionVersion: target.user.sessionVersion + 1, requireMfaEnrollment: true, recoveryEnrollmentRequiresPassword: true });
    expect(await fixture.database.collection('password_credentials').findOne({ userId: target.user._id })).toBeNull();
    const factors = await fixture.database.collection('mfa_factors').find({ userId: target.user._id }).toArray();
    expect(factors).toHaveLength(1);
    for (const factor of factors) {
      expect(factor.status).toBe('revoked'); expect(factor.secret).toBeUndefined();
      expect(factor.enrollmentBinding).toBeUndefined(); expect(factor.expiresAt).toBeUndefined();
    }
    expect(await fixture.database.collection('recovery_codes').countDocuments({ userId: target.user._id })).toBe(0);
    expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: target.user._id })).toBe(0);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: target.session._id }))?.revokedAt).toBeInstanceOf(Date);
    const grant = await fixture.database.collection('oidc_objects').findOne({ kind: 'Grant', idDigest: fixture.app.get(KeyringService).digest('oidc:Grant', target.grantId) });
    expect(grant?.destroyedAt).toBeInstanceOf(Date);
    expect((await review(request._id)).status).toBe('completed');
    expect(await fixture.database.collection('audit_events').findOne({ action: 'account.sessions_revoked', requestId: response.headers['x-request-id'] }))
      .toMatchObject({ actor: second.user._id, target: target.user._id, metadata: { reason: 'reviewed_factor_recovery' } });
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.completed', target: target.user._id })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(3);
    await fixture.request('get', '/api/v1/portal/session', target).expect(401);
    await complete(request._id).expect(409);

    const mail = await actionMail(fixture, 'password_reset', '/reset-password');
    expect(mail.payload.to).toBe(target.user.email);
    const token = await fixture.database.collection('action_tokens').findOne({ digest: fixture.app.get(KeyringService).digest('action', mail.token) });
    expect(token).toMatchObject({ purpose: 'password_reset', userId: target.user._id, credentialVersion: changed.credentialVersion, sessionVersion: changed.sessionVersion });
    expect(await fixture.database.collection('audit_events').findOne({ action: 'account.password_reset_requested', requestId: response.headers['x-request-id'] }))
      .toMatchObject({ actor: second.user._id, target: target.user._id });
    const browser = new ProtocolBrowser(fixture);
    const auth = authorization(fixture, client);
    const { uid } = await beginInteraction(browser, auth);
    const rejected = await submitPassword(browser, uid, { user: target.user, password: oldPassword }).expect(401);
    expect(rejected.body.error.code).toBe('invalid_credentials');
    expect((await browser.context(uid)).stage).toBe('password');
    await expectGoogleBlocked();
    const password = randomBytes(32).toString('base64url');
    const reset = await browser.request('post', '/api/v1/password/reset', { token: mail.token, password }).expect(204);
    expect(reset.headers['set-cookie']).toBeUndefined();
    await browser.request('get', '/api/v1/portal/session').expect(401);
    await expectGoogleBlocked();
    const login = await submitPassword(browser, uid, { user: target.user, password }).expect(200);
    expect(login.body.stage).toBe('enroll');
    await browser.request('post', `/interaction/${uid}/consent`, { approve: true }).expect(409);
    const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
    if (typeof enrollment.body.secret !== 'string' || typeof enrollment.body.factorId !== 'string') throw new Error('The new authenticator enrollment is incomplete.');
    const confirmFactor = () => browser.request('post', `/interaction/${uid}/totp/confirm`, { factorId: enrollment.body.factorId, code: totpCode(enrollment.body.secret) });
    const failedAudit = failEffect('audit', 'authentication.mfa_verified');
    try { await confirmFactor().expect(500); } finally { failedAudit.mockRestore(); }
    expect((await fixture.app.get(UsersService).active(target.user._id)).recoveryEnrollmentRequiresPassword).toBe(true);
    await expectGoogleBlocked();
    const confirmed = await confirmFactor().expect(200);
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    const code = authorizationCode(await submitConsent(browser, uid), auth);
    const tokens = await exchangeCode(fixture, auth, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, auth);
    expect(claims.sub).toBe(target.user.subject);
    expect(claims.amr).toEqual(['pwd', 'otp', 'mfa']); expect(claims.acr).toBe(MFA_ACR);
    expect((await fixture.app.get(UsersService).active(target.user._id)).requireMfaEnrollment).toBe(false);
    const linked = await googleLogin();
    const verified = await linked.browser.request('get', linked.callback).expect(303);
    await linked.browser.request('get', verified.headers.location).expect(303);
    expect((await linked.browser.context(linked.uid)).stage).toBe('mfa');
  });

  it.each(['user', 'client_admin'] satisfies Role[])('denies %s direct access to the entire recovery workflow', async (role) => {
    const actor = role === 'user' ? target : await fixture.createActor({ roles: [role] });
    const record = await approvedReview(); await mature(record._id);
    const before = await targetState();
    const responses = [
      await fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, actor).send({ evidenceReference: evidence }).expect(403),
      await fixture.request('get', '/api/v1/internal/recoveries', actor).expect(403),
      await approve(record._id, actor).expect(403),
      await complete(record._id, actor).expect(403),
      await cancel(record._id, actor).expect(403),
    ];
    for (const response of responses) await expectDenial(response, actor, 'forbidden');
    // The user's HTTP guard may touch only their session's lastSeenAt.
    const after = await targetState();
    expect({ ...after, sessions: after.sessions.map((session) => ({ ...session, lastSeenAt: null })) })
      .toEqual({ ...before, sessions: before.sessions.map((session) => ({ ...session, lastSeenAt: null })) });
    expect((await review(record._id)).status).toBe('approved');
  });

  it('lets support request/list/cancel recovery but not approve or complete it', async () => {
    const record = await requestReview();
    const listed = await fixture.request('get', '/api/v1/internal/recoveries', requester).expect(200);
    expect(listed.body.items).toContainEqual(expect.objectContaining({ _id: record._id, userId: target.user._id }));
    await expectDenial(await approve(record._id, requester).expect(403), requester, 'forbidden');
    await approve(record._id, first).expect(200); await approve(record._id, second).expect(200); await mature(record._id);
    await expectDenial(await complete(record._id, requester).expect(403), requester, 'forbidden');
    await cancel(record._id).expect(204);
    expect((await review(record._id)).status).toBe('cancelled');
  });

  it('pages through review fields for current and historical recovery records', async () => {
    const pending = await requestReview();
    const archived = {
      ...pending, _id: randomUUID(), status: 'cancelled' as const, approvedBy: first.user._id,
      privateNotes: 'synthetic-internal-case-notes',
    };
    await fixture.database.collection('recovery_requests').insertOne(archived);
    const path = '/api/v1/internal/recoveries';
    const page = await fixture.request('get', path, requester).query({ limit: 1 }).expect(200);
    expect(page.body.items).toHaveLength(1);
    expect(page.body.nextCursor).toBe(page.body.items[0]._id);
    const next = await fixture.request('get', path, requester).query({ limit: 1, cursor: page.body.nextCursor }).expect(200);
    expect(next.body.items).toHaveLength(1);
    expect(next.body.nextCursor).toBeNull();
    const items = [...page.body.items, ...next.body.items];
    expect(items.map((item) => item._id)).toEqual([pending._id, archived._id].sort());
    for (const item of items) {
      expect(item).toMatchObject({ userId: pending.userId, requestedBy: pending.requestedBy, evidence, approvals: [] });
      expect(item).not.toHaveProperty('credentialVersion');
      expect(item).not.toHaveProperty('sessionVersion');
      expect(item).not.toHaveProperty('privateNotes');
    }
    expect(items.find((item) => item._id === archived._id)).toMatchObject({ status: 'cancelled', approvedBy: first.user._id });
  });

  it('rejects self-request, requester approval and repeated approval even for security administrators', async () => {
    const self = await fixture.request('post', `/api/v1/internal/users/${first.user._id}/recovery`, first).send({ evidenceReference: evidence }).expect(403);
    await expectDenial(self, first, 'independent_review');
    const record = await requestReview(first);
    await expectDenial(await approve(record._id, first).expect(403), first, 'independent_review');
    await approve(record._id, second).expect(200);
    await expectDenial(await approve(record._id, second).expect(403), second, 'independent_review');
    expect((await review(record._id)).approvals).toEqual([second.user._id]);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.reviewed' })).toBe(1);
  });

  it('does not allow a security-administrator target to approve or complete their own recovery', async () => {
    const owner = await fixture.createActor({ roles: ['security_admin'] });
    const record = await requestReview(requester, owner.user._id);
    await expectDenial(await approve(record._id, owner).expect(403), owner, 'independent_review');
    await approve(record._id, first).expect(200); await approve(record._id, second).expect(200); await mature(record._id);
    await expectDenial(await complete(record._id, owner).expect(409), owner, 'recovery_unavailable');
    expect((await fixture.app.get(UsersService).active(owner.user._id)).credentialVersion).toBe(owner.user.credentialVersion);
  });

  it.each(['stale', 'passwordless'] as const)('requires fresh password and MFA from a %s recovery operator', async (kind) => {
    const actor = await fixture.createActor({ roles: ['security_admin'], ...(kind === 'stale' ? { authAgeSeconds: 601 } : { amr: ['urn:k-sso:amr:google', 'otp', 'mfa'] }) });
    const response = await fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, actor).send({ evidenceReference: evidence }).expect(403);
    await expectDenial(response, actor, kind === 'stale' ? 'step_up_required' : 'password_step_up_required');
    expect(await fixture.database.collection('recovery_requests').countDocuments({})).toBe(0);
  });

  it('does not accept browser-supplied approvals, status or waiting periods', async () => {
    await fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, requester).send({ evidenceReference: evidence, status: 'approved', approvals: [first.user._id, second.user._id] }).expect(400);
    expect(await fixture.database.collection('recovery_requests').countDocuments({})).toBe(0);
    const record = await requestReview();
    await fixture.request('post', `/api/v1/internal/recoveries/${record._id}/approvals`, first).send({ approvedBy: second.user._id, notBefore: new Date(0).toISOString() }).expect(400);
    await fixture.request('post', `/api/v1/internal/recoveries/${record._id}/complete`, second).send({ bypassDelay: true }).expect(400);
    expect(await review(record._id)).toEqual(record);
  });

  it('measures request expiry and the second approval delay on the database clock', async () => {
    const db = fixture.database;
    const requests = db.collection('recovery_requests');
    const start = (await db.primaryTime()).getTime();
    const day = 24 * 60 * 60 * 1000;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(start - 120_000);
      const record = await requestReview();
      expect(record.createdAt.getTime()).toBeGreaterThanOrEqual(start);
      expect(record.createdAt.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime());
      expect(record.expiresAt.getTime()).toBe(record.createdAt.getTime() + 7 * day);
      await approve(record._id, first).expect(200);
      const beforeApproval = (await db.primaryTime()).getTime();
      const response = await approve(record._id, second).expect(200);
      const approved = await review(record._id);
      expect(approved.notBefore.toISOString()).toBe(response.body.notBefore);
      expect(approved.notBefore.getTime()).toBeGreaterThanOrEqual(beforeApproval + day);
      expect(approved.notBefore.getTime()).toBeLessThanOrEqual((await db.primaryTime()).getTime() + day);
      expect(approved.expiresAt).toEqual(record.expiresAt);

      // Move the isolated request near the end of its wait, with time still left on the primary.
      await requests.updateOne({ _id: record._id }, [{ $set: { notBefore: { $add: ['$$NOW', 60_000] } } }]);
      const before = await targetState();
      vi.setSystemTime(start + 120_000);
      await expectDenial(await complete(record._id).expect(409), second, 'recovery_unavailable');
      expect(await targetState()).toEqual(before);
      expect((await review(record._id)).status).toBe('approved');
      await mature(record._id);
      vi.setSystemTime(start - 120_000);
      await complete(record._id).expect(204);
      expect((await review(record._id)).status).toBe('completed');
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { stage: 'approval', boundary: 'expiry' },
    { stage: 'completion', boundary: 'expiry' },
    { stage: 'completion', boundary: 'waiting period' },
  ] as const)('rolls back $stage when the $boundary check fails after the final write', async ({ stage, boundary }) => {
    await seedOldPassword();
    const db = fixture.database;
    const record = await requestReview();
    await approve(record._id, first).expect(200);
    if (stage === 'completion') await approve(record._id, second).expect(200);
    const requests = db.collection('recovery_requests');
    const baseline = (await db.primaryTime()).getTime();
    const expiresAt = new Date(baseline + 60_000);
    const notBefore = new Date(baseline - 1000);
    await requests.updateOne({ _id: record._id }, { $set: { expiresAt, notBefore } });
    const unchanged = await review(record._id);
    const before = await targetState();
    const finalStatus = stage === 'approval' ? 'approved' : 'completed';
    const primaryTime = db.primaryTime.bind(db);
    let observedWrite = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (session && await requests.findOne({ _id: record._id, status: finalStatus }, { session, projection: { _id: 1 } })) {
        observedWrite = true;
        return boundary === 'expiry' ? expiresAt : new Date(notBefore.getTime() - 1);
      }
      return primaryTime(session);
    });
    try {
      const request = stage === 'approval' ? approve(record._id, second) : complete(record._id);
      await expectDenial(await request.expect(409), second, 'recovery_unavailable');
      expect(observedWrite).toBe(true);
    } finally { clock.mockRestore(); }
    expect(await review(record._id)).toEqual(unchanged);
    expect(await targetState()).toEqual(before);
  });

  it('allows only one live request when operators initiate recovery concurrently', async () => {
    const responses = await Promise.all([requester, first].map((actor) => fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, actor).send({ evidenceReference: evidence })));
    expect(responses.map((response) => response.status).sort((a, b) => a - b)).toEqual([201, 409]);
    expect(await fixture.database.collection('recovery_requests').countDocuments({ userId: target.user._id })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.requested' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('retains two distinct concurrent approvals and completes only once under competing requests', async () => {
    const record = await requestReview();
    const approved = await Promise.all([approve(record._id, first), approve(record._id, second)]);
    expect(approved.map((response) => response.status)).toEqual([200, 200]);
    expect(new Set((await review(record._id)).approvals)).toEqual(new Set([first.user._id, second.user._id]));
    expect((await review(record._id)).status).toBe('approved');
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(2);
    await mature(record._id);
    const completed = await Promise.all([complete(record._id, first), complete(record._id, second)]);
    expect(completed.map((response) => response.status).sort((a, b) => a - b)).toEqual([204, 409]);
    expect((await fixture.app.get(UsersService).active(target.user._id)).credentialVersion).toBe(target.user.credentialVersion + 1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.completed' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(1);
  });

  it.each(['pending', 'approved'] as const)('cancels a %s review without changing factors or consuming approvals again', async (status) => {
    const record = status === 'approved' ? await approvedReview() : await requestReview();
    const before = await targetState();
    await cancel(record._id).expect(204);
    expect((await review(record._id)).status).toBe('cancelled');
    await approve(record._id, first).expect(404); await complete(record._id).expect(409); await cancel(record._id).expect(404);
    const after = await targetState();
    expect({ ...after, audit: [] }).toEqual({ ...before, audit: [] });
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.cancelled', target: target.user._id })).toBe(1);
  });

  it.each(['approval', 'completion'] as const)('rejects an expired record retained in storage before %s', async (stage) => {
    const record = stage === 'approval' ? await requestReview() : await approvedReview();
    const now = (await fixture.database.primaryTime()).getTime();
    await fixture.database.collection('recovery_requests').updateOne({ _id: record._id }, { $set: { expiresAt: new Date(now - 1000), notBefore: new Date(0) } });
    const before = await targetState();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now - 120_000);
      if (stage === 'approval') await approve(record._id, first).expect(404);
      else await complete(record._id).expect(409);
      expect(await targetState()).toEqual(before);
      expect((await review(record._id)).status).toBe(record.status);
      const replacement = await requestReview();
      expect(replacement._id).not.toBe(record._id); expect(replacement.approvals).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    { stage: 'approval', change: 'credential' }, { stage: 'approval', change: 'session' }, { stage: 'approval', change: 'legacy' },
    { stage: 'completion', change: 'credential' }, { stage: 'completion', change: 'session' }, { stage: 'completion', change: 'legacy' },
  ] as const)('rejects $stage for a $change account snapshot and requires a new review', async ({ stage, change }) => {
    const record = stage === 'approval' ? await requestReview() : await approvedReview();
    if (stage === 'completion') await mature(record._id);
    if (change === 'legacy') await fixture.database.collection('recovery_requests').updateOne({ _id: record._id }, { $unset: { credentialVersion: '', sessionVersion: '' } });
    else await fixture.database.collection('users').updateOne({ _id: target.user._id }, { $inc: change === 'credential' ? { credentialVersion: 1 } : { sessionVersion: 1 } });
    const before = await targetState(); const unchanged = await review(record._id);
    const response = stage === 'approval' ? await approve(record._id, first).expect(409) : await complete(record._id).expect(409);
    await expectDenial(response, stage === 'approval' ? first : second, 'recovery_changed');
    expect(await targetState()).toEqual(before); expect(await review(record._id)).toEqual(unchanged);
    await cancel(record._id).expect(204);
    const fresh = await requestReview();
    const user = await fixture.app.get(UsersService).active(target.user._id);
    expect(fresh).toMatchObject({ status: 'pending', approvals: [], credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion });
    expect(fresh._id).not.toBe(record._id);
  });

  it.each(['suspended', 'role_removed'] as const)('rejects completion after an independent reviewer is %s', async (change) => {
    const record = await approvedReview(); await mature(record._id);
    const mutation = change === 'suspended'
      ? await fixture.request('patch', `/api/v1/internal/users/${first.user._id}/status`, second).send({ status: 'suspended' }).expect(204)
      : await fixture.request('delete', `/api/v1/internal/roles/${first.user._id}/security_admin`, second).send({}).expect(204);
    expect(await fixture.database.collection('audit_events').findOne({ action: 'account.sessions_revoked', requestId: mutation.headers['x-request-id'] }))
      .toMatchObject({ actor: second.user._id, target: first.user._id, metadata: { reason: change === 'suspended' ? 'account_status_change' : 'role_change' } });
    const before = await targetState(); const unchanged = await review(record._id);
    const response = await complete(record._id).expect(change === 'suspended' ? 401 : 409);
    await expectDenial(response, second, change === 'suspended' ? 'account_unavailable' : 'review_expired');
    expect(await targetState()).toEqual(before); expect(await review(record._id)).toEqual(unchanged);
  });

  it.each(['pending', 'approved'] as const)('requires a complete stored review before advancing a %s recovery', async (status) => {
    const record = status === 'pending' ? await requestReview() : await approvedReview();
    if (status === 'approved') await mature(record._id);
    const records = fixture.database.collection('recovery_requests');
    const original = await review(record._id);
    const before = await targetState();
    for (const field of ['approvals', 'requestedBy', 'evidence'] as const) {
      await records.updateOne({ _id: record._id }, { $unset: { [field]: '' } });
      const unchanged = await review(record._id);
      if (status === 'pending') await expectDenial(await approve(record._id, first).expect(409), first, 'review_expired');
      else await expectDenial(await complete(record._id).expect(409), second, 'recovery_unavailable');
      expect(await review(record._id)).toEqual(unchanged);
      expect(await targetState()).toEqual(before);
      await records.updateOne({ _id: record._id }, { $set: { [field]: original[field] } });
    }
    await records.updateOne({ _id: record._id }, { $unset: { approvals: '' } });
    await cancel(record._id).expect(204);
    expect((await review(record._id)).status).toBe('cancelled');
  });

  it.each(['duplicate', 'requester', 'target', 'one'] as const)('does not accept a persisted %s approval list', async (kind) => {
    const record = await approvedReview(); await mature(record._id);
    const approvals = kind === 'duplicate' ? [first.user._id, first.user._id]
      : kind === 'requester' ? [requester.user._id, first.user._id]
      : kind === 'target' ? [target.user._id, first.user._id] : [first.user._id];
    await fixture.database.collection('recovery_requests').updateOne({ _id: record._id }, { $set: { approvals } });
    const before = await targetState();
    await expectDenial(await complete(record._id).expect(409), second, 'recovery_unavailable');
    expect(await targetState()).toEqual(before); expect((await review(record._id)).status).toBe('approved');
  });

  it.each(['audit', 'notification'] as const)('rolls back request creation on %s failure', async (point) => {
    const before = await targetState(); const failure = failEffect(point, 'recovery.requested');
    try {
      const response = await fixture.request('post', `/api/v1/internal/users/${target.user._id}/recovery`, requester).send({ evidenceReference: evidence }).expect(500);
      expect(response.text).not.toContain('Synthetic manual recovery failure');
      expect(await targetState()).toEqual(before);
      expect(await fixture.database.collection('recovery_requests').countDocuments({})).toBe(0);
    } finally { failure.mockRestore(); }
    await requestReview();
  });

  it.each(['audit', 'notification'] as const)('rolls back the second approval and its delay on %s failure', async (point) => {
    const record = await requestReview(); await approve(record._id, first).expect(200);
    const before = await targetState(); const unchanged = await review(record._id);
    const failure = failEffect(point, 'recovery.reviewed');
    try {
      await approve(record._id, second).expect(500);
      expect(await targetState()).toEqual(before); expect(await review(record._id)).toEqual(unchanged);
    } finally { failure.mockRestore(); }
    await approve(record._id, second).expect(200);
    expect((await review(record._id)).status).toBe('approved');
  });

  it.each(['audit', 'notification', 'reset_mail'] as const)('rolls back factor/session revocation, reset delivery and completion on %s failure', async (point) => {
    await seedOldPassword();
    const record = await approvedReview(); await mature(record._id);
    const before = await targetState(); const unchanged = await review(record._id);
    const failure = failEffect(point, 'recovery.completed');
    try {
      const response = await complete(record._id).expect(500);
      expect(response.body.error.code).toBe('internal_error');
      expect(response.text).not.toContain('Synthetic manual recovery failure');
      expect(await targetState()).toEqual(before); expect(await review(record._id)).toEqual(unchanged);
    } finally { failure.mockRestore(); }
    await fixture.request('get', '/api/v1/portal/session', target).expect(200);
    await complete(record._id).expect(204);
  });

  it.each([
    { stage: 'approval', change: 'expiry' }, { stage: 'approval', change: 'deletion' },
    { stage: 'completion', change: 'expiry' }, { stage: 'completion', change: 'deletion' },
  ] as const)('rolls back $stage when $change occurs after its success audit but before the final write', async ({ stage, change }) => {
    const record = stage === 'approval' ? await requestReview() : await approvedReview();
    if (stage === 'completion') await mature(record._id);
    const before = await targetState();
    const audit = fixture.app.get(AuditService); const original = audit.record.bind(audit);
    let changed = false;
    const hook = vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      const id = await original(input, session);
      if (!changed && input.action === (stage === 'approval' ? 'recovery.reviewed' : 'recovery.completed')) {
        // This external fixture write can make MongoDB retry; change only once.
        if (change === 'deletion') {
          const result = await fixture.database.collection('recovery_requests').deleteOne({ _id: record._id });
          changed = result.deletedCount === 1;
        } else {
          const result = await fixture.database.collection('recovery_requests').updateOne({ _id: record._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
          changed = result.modifiedCount === 1;
        }
      }
      return id;
    });
    try {
      if (stage === 'approval') await approve(record._id, first).expect(404);
      else await complete(record._id).expect(409);
      expect(changed).toBe(true); expect(await targetState()).toEqual(before);
      if (change === 'deletion') expect(await fixture.database.collection('recovery_requests').findOne({ _id: record._id })).toBeNull();
      else expect((await review(record._id)).status).toBe(record.status);
    } finally { hook.mockRestore(); }
  });
});
