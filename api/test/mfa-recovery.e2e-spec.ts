import { randomBytes, randomUUID } from 'node:crypto';
import { parseSetCookie } from 'cookie';
import type supertest from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import type { RecoveryRequest } from '../src/database/entities.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { RecoveryCodesService } from '../src/mfa/recovery-codes.service.js';
import { TotpService } from '../src/mfa/totp.service.js';
import { GOOGLE_AMR } from '../src/federation/google.service.js';
import { MongoAdapterService } from '../src/oidc/mongo-adapter.service.js';
import { MFA_ACR, PASSWORD_ACR } from '../src/oidc/provider.service.js';
import { SessionsService } from '../src/portal/sessions.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { RateLimitService } from '../src/security/rate-limit.service.js';
import { UsersService } from '../src/users/users.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { seedSecurityKey } from './support/webauthn-fixture.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, submitPassword, totpCode,
  verifiedIdentityToken, type PasswordIdentity, type ProtocolClient,
} from './support/oidc-flow.js';

describe('recovery-code authentication and restricted factor replacement over HTTP', () => {
  let fixture: HttpFixture;
  let identity: PasswordIdentity;
  let client: ProtocolClient;
  let codes: string[];
  let browser: ProtocolBrowser;

  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    identity = await createPasswordIdentity(fixture);
    await enrollExistingTotp(fixture, identity.user);
    await seedSecurityKey(fixture, identity.user);
    codes = await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(identity.user._id, session));
    client = await createProtocolClient(fixture, { requireMfa: true });
    browser = new ProtocolBrowser(fixture);
  });
  afterAll(async () => { await fixture?.close(); });

  async function startMfa(selectedBrowser = browser) {
    const request = authorization(fixture, client);
    const { uid } = await beginInteraction(selectedBrowser, request);
    const response = await submitPassword(selectedBrowser, uid, identity).expect(200);
    expect(response.body.stage).toBe('mfa');
    return { uid, request };
  }

  async function interaction(uid: string) {
    const uidDigest = fixture.app.get(KeyringService).digest('interaction', uid);
    const record = await fixture.database.collection('authentication_transactions').findOne({ uidDigest });
    if (!record) throw new Error('The fixture interaction record is missing.');
    return record;
  }

  async function recoveryRecord(code = codes[0]!) {
    const digest = fixture.app.get(KeyringService).digest('recovery', code);
    return fixture.database.collection('recovery_codes').findOne({ userId: identity.user._id, digest });
  }

  function portalCookies(response: supertest.Response) {
    const headers: unknown = response.headers['set-cookie'];
    return (Array.isArray(headers) ? headers : []).filter((header): header is string => typeof header === 'string')
      .map((header) => parseSetCookie(header)).filter((cookie) => cookie.name === fixture.settings.cookie('portal'));
  }

  async function enterRecovery(selectedBrowser = browser, code = codes[0]!) {
    const flow = await startMfa(selectedBrowser);
    const response = await selectedBrowser.request('post', `/interaction/${flow.uid}/recovery`, { code }).expect(200);
    expect(response.body).toEqual({ stage: 'recovery', redirectTo: '/account/recovery' });
    const cookie = portalCookies(response)[0];
    if (!cookie?.value) throw new Error('Recovery did not issue a portal cookie.');
    const digest = fixture.app.get(KeyringService).digest('portal', cookie.value);
    const session = await fixture.database.collection('portal_sessions').findOne({ digest });
    if (!session) throw new Error('The fixture recovery session is missing.');
    return { ...flow, response, session };
  }

  async function enrollReplacement(selectedBrowser = browser): Promise<{ factorId: string; secret: string; uri: string }> {
    const response = await selectedBrowser.request('post', '/api/v1/me/mfa/totp/enroll', {}).expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    if (typeof response.body.factorId !== 'string' || typeof response.body.secret !== 'string' || typeof response.body.uri !== 'string') {
      throw new Error('The fixture enrollment response is incomplete.');
    }
    return response.body;
  }

  async function activeFactor() {
    const factor = await fixture.app.get(TotpService).active(identity.user._id);
    if (!factor?.secret) throw new Error('The fixture active factor is missing.');
    return factor;
  }

  async function seedManualReview(status: 'pending' | 'approved'): Promise<RecoveryRequest> {
    // Seed only the invalidation target; this does not exercise manual review/approval.
    const now = Date.now();
    const review: RecoveryRequest = {
      _id: randomUUID(), userId: identity.user._id, requestedBy: randomUUID(), evidence: 'fixture-review-reference',
      credentialVersion: identity.user.credentialVersion, sessionVersion: identity.user.sessionVersion,
      approvals: status === 'approved' ? [randomUUID(), randomUUID()] : [], status,
      createdAt: new Date(now), notBefore: new Date(now + 86400000), expiresAt: new Date(now + 7 * 86400000),
    };
    await fixture.database.collection('recovery_requests').insertOne(review);
    return review;
  }

  function invalidTotp(secret: string): string {
    const now = Date.now();
    // Exclude adjacent steps too, avoiding a coincidental valid six-digit value.
    const live = new Set([-2, -1, 0, 1, 2].map((step) => totpCode(secret, now + step * 30000)));
    return ['000000', '000001', '000002', '000003', '000004', '000005'].find((code) => !live.has(code))!;
  }

  function failEffect(point: 'audit' | 'notification', action: string) {
    if (point === 'notification') return vi.spyOn(fixture.app.get(OutboxService), 'notify').mockRejectedValue(new Error('Synthetic recovery side-effect failure'));
    const audit = fixture.app.get(AuditService);
    const original = audit.record.bind(audit);
    return vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === action) throw new Error('Synthetic recovery side-effect failure');
      return original(input, session);
    });
  }

  async function expectFailureAudit(response: supertest.Response, submitted: string) {
    const events = await fixture.database.collection('audit_events').find({ action: 'authentication.recovery_failed', requestId: response.headers['x-request-id'] }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: identity.user._id, outcome: 'failure', metadata: {} });
    expect(JSON.stringify(events)).not.toContain(submitted);
    expect(JSON.stringify(events)).not.toContain(identity.password);
    expect(response.text).not.toContain('Synthetic recovery side-effect failure');
  }

  async function expectRecoveryRollback(response: supertest.Response) {
    expect(portalCookies(response)).toEqual([]);
    const record = await recoveryRecord();
    expect(record).toBeTruthy();
    expect(record?.usedAt).toBeUndefined();
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'mfa.recovery_code_consumed' })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(0);
    await expectFailureAudit(response, codes[0]!);
  }

  it('creates a restricted session without MFA claims or grants and rejects ordinary protected actions', async () => {
    const flow = await enterRecovery();
    expect(flow.session).toMatchObject({ userId: identity.user._id, kind: 'recovery', amr: ['pwd', 'urn:k-sso:amr:recovery'], acr: PASSWORD_ACR, grantIds: [] });
    expect(flow.session.tokens).toBeUndefined();
    expect(flow.session.expiresAt.getTime() - flow.session.createdAt.getTime()).toBe(600000);
    expect(portalCookies(flow.response)[0]).toMatchObject({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(portalCookies(flow.response)[0]?.maxAge).toBeGreaterThan(0);
    expect(portalCookies(flow.response)[0]?.maxAge).toBeLessThanOrEqual(600);
    const usedAt = (await recoveryRecord())?.usedAt;
    if (!usedAt) throw new Error('Expected a consumed recovery code.');
    const authTime = Math.floor(usedAt.getTime() / 1000);
    expect(flow.session.authTime).toBe(authTime);
    expect(await interaction(flow.uid)).toMatchObject({
      stage: 'recovery', firstFactorAuthTime: expect.any(Number), assurance: { authTime, amr: flow.session.amr, acr: PASSWORD_ACR },
    });
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    const profile = await browser.request('get', '/api/v1/portal/session').expect(200);
    expect(profile.body).toMatchObject({ kind: 'recovery', permissions: [], assurance: { amr: ['pwd', 'urn:k-sso:amr:recovery'], acr: PASSWORD_ACR } });
    for (const path of ['/api/v1/me', '/api/v1/me/mfa', '/api/v1/me/sessions', '/api/v1/internal/clients', '/api/v1/portal/auth/start?stepUp=true']) {
      const denied = await browser.request('get', path).expect(403);
      expect(denied.body.error.code).toBe('recovery_restricted');
    }
    for (const path of ['/api/v1/me/recovery-codes', '/api/v1/me/mfa/webauthn/options', '/api/v1/me/password', '/api/v1/me/email-change']) {
      const denied = await browser.request('post', path, {}).expect(403);
      expect(denied.body.error.code).toBe('recovery_restricted');
    }
    await browser.request('post', `/interaction/${flow.uid}/consent`, { approve: true }).expect(410);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'mfa.recovery_code_consumed', actor: identity.user._id })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('replaces the factor and recovery codes atomically, then requires fresh full authentication', async () => {
    const oldFactor = await activeFactor();
    const flow = await enterRecovery();
    const enrollment = await enrollReplacement();
    const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', {
      factorId: enrollment.factorId, code: totpCode(enrollment.secret),
    }).expect(200);
    expect(response.body.signInRequired).toBe(true);
    expect(portalCookies(response)).toEqual([]);
    const newCodes = response.body.recoveryCodes as string[];
    expect(newCodes).toHaveLength(10); expect(new Set(newCodes).size).toBe(10);
    for (const code of newCodes) expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const replacement = await activeFactor();
    expect(replacement._id).toBe(oldFactor._id);
    expect(replacement.secret).not.toEqual(oldFactor.secret);
    expect(fixture.app.get(KeyringService).open<string>(replacement.secret!, `totp:${replacement._id}`)).toBe(enrollment.secret);
    const consumed = await fixture.database.collection('mfa_factors').findOne({ _id: enrollment.factorId });
    expect(consumed?.status).toBe('revoked'); expect(consumed?.secret).toBeUndefined();
    expect(consumed?.enrollmentBinding).toBeUndefined(); expect(consumed?.expiresAt).toBeUndefined();
    const storedCodes = await fixture.database.collection('recovery_codes').find({ userId: identity.user._id }).toArray();
    expect(storedCodes).toHaveLength(10);
    for (const code of [...codes, ...newCodes]) expect(JSON.stringify(storedCodes)).not.toContain(code);
    expect(await recoveryRecord(codes[1])).toBeNull();
    const user = await fixture.app.get(UsersService).active(identity.user._id);
    expect(user.credentialVersion).toBe(identity.user.credentialVersion + 1);
    expect(user.sessionVersion).toBe(identity.user.sessionVersion + 1);
    expect(await fixture.database.collection('webauthn_credentials').countDocuments({ userId: user._id })).toBe(0);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: flow.session._id }))?.revokedAt).toBeInstanceOf(Date);
    await browser.request('get', '/api/v1/portal/session').expect(401);
    const fresh = await startMfa();
    await browser.request('post', `/interaction/${fresh.uid}/recovery`, { code: codes[1] }).expect(401);
    const verified = await browser.request('post', `/interaction/${fresh.uid}/totp/verify`, { code: totpCode(enrollment.secret, Date.now() + 30000) }).expect(200);
    expect(verified.body.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, fresh.uid), fresh.request);
    const tokens = await exchangeCode(fixture, fresh.request, code).expect(200);
    const claims = await verifiedIdentityToken(fixture, tokens.body.id_token, fresh.request);
    expect(claims.amr).toEqual(['pwd', 'otp', 'mfa']); expect(claims.acr).toBe(MFA_ACR);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.factor_changed', actor: identity.user._id })).toBe(1);
  });

  it('does not accept a recovery code before password verification or client-supplied assurance', async () => {
    const { uid } = await beginInteraction(browser, authorization(fixture, client));
    await browser.request('post', `/interaction/${uid}/recovery`, { code: codes[0] }).expect(409);
    await submitPassword(browser, uid, identity).expect(200);
    await browser.request('post', `/interaction/${uid}/recovery`, { code: codes[0], amr: ['pwd', 'mfa'], accountId: identity.user._id }).expect(400);
    expect((await recoveryRecord())?.usedAt).toBeUndefined();
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
    expect((await interaction(uid)).stage).toBe('mfa');
  });

  it.each(['replayed', 'other_account'] as const)('rejects a %s recovery code and records a sanitized failure', async (kind) => {
    let submitted: string;
    if (kind === 'replayed') { await enterRecovery(); submitted = codes[0]!; }
    else {
      const other = await createPasswordIdentity(fixture);
      const otherCodes = await fixture.database.transaction((session) => fixture.app.get(RecoveryCodesService).replace(other.user._id, session));
      submitted = otherCodes[0]!;
    }
    const otherBrowser = new ProtocolBrowser(fixture);
    const flow = await startMfa(otherBrowser);
    const response = await otherBrowser.request('post', `/interaction/${flow.uid}/recovery`, { code: submitted }).expect(401);
    expect(response.body.error.code).toBe('invalid_credentials');
    expect(portalCookies(response)).toEqual([]);
    expect((await interaction(flow.uid)).attempts).toBe(1);
    expect((await interaction(flow.uid)).stage).toBe('mfa');
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(kind === 'replayed' ? 1 : 0);
    await expectFailureAudit(response, submitted);
  });

  it('allows one recovery session when two browser interactions submit the same code', async () => {
    const other = new ProtocolBrowser(fixture);
    const first = await startMfa(); const second = await startMfa(other);
    const responses = await Promise.all([
      browser.request('post', `/interaction/${first.uid}/recovery`, { code: codes[0] }),
      other.request('post', `/interaction/${second.uid}/recovery`, { code: codes[0] }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 401]);
    expect(await fixture.database.collection('portal_sessions').countDocuments({ userId: identity.user._id, kind: 'recovery' })).toBe(1);
    expect(await fixture.database.collection('oidc_objects').countDocuments({ kind: 'Grant' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'mfa.recovery_code_consumed' })).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    await expectFailureAudit(responses.find((response) => response.status === 401)!, codes[0]!);
  });

  it.each(['audit', 'notification'] as const)('rolls back recovery-code consumption and session creation on %s failure', async (point) => {
    const flow = await startMfa();
    const failure = failEffect(point, 'mfa.recovery_code_consumed');
    try {
      const response = await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] }).expect(500);
      expect(await interaction(flow.uid)).toMatchObject({ stage: 'mfa', attempts: 1 });
      await expectRecoveryRollback(response);
    } finally { failure.mockRestore(); }
    await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] }).expect(200);
  });

  it('fails without granting a session when the recovery rejection audit cannot be persisted', async () => {
    const flow = await startMfa();
    const failure = failEffect('audit', 'authentication.recovery_failed');
    const invalid = randomBytes(32).toString('base64url');
    try {
      const response = await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: invalid }).expect(500);
      expect(response.body.error.code).toBe('internal_error');
      expect(response.text).not.toContain(invalid); expect(response.text).not.toContain('Synthetic recovery side-effect failure');
      expect(portalCookies(response)).toEqual([]);
      expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
      expect((await recoveryRecord())?.usedAt).toBeUndefined();
      expect((await interaction(flow.uid)).attempts).toBe(1);
    } finally { failure.mockRestore(); }
  });

  it('prevents recovery after five invalid attempts even when the next submitted code is valid', async () => {
    const flow = await startMfa();
    const invalid = randomBytes(32).toString('base64url');
    for (let attempt = 0; attempt < 5; attempt += 1) await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: invalid }).expect(401);
    await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] }).expect(410);
    expect((await interaction(flow.uid)).stage).toBe('aborted'); expect((await interaction(flow.uid)).attempts).toBe(5);
    expect((await recoveryRecord())?.usedAt).toBeUndefined();
    expect(await fixture.database.collection('portal_sessions').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'authentication.recovery_failed' })).toBe(5);
  });

  it.each(['expired', 'deleted'] as const)('rolls back recovery when the interaction is %s after code consumption', async (kind) => {
    const flow = await startMfa();
    const transaction = await interaction(flow.uid);
    const outbox = fixture.app.get(OutboxService); const original = outbox.notify.bind(outbox);
    let changed = false;
    const hook = vi.spyOn(outbox, 'notify').mockImplementation(async (email, subject, text, session) => {
      await original(email, subject, text, session);
      if (!changed && subject === 'K-SSO recovery code used') {
        if (kind === 'deleted') {
          const result = await fixture.database.collection('authentication_transactions').deleteOne({ _id: transaction._id });
          changed = result.deletedCount === 1;
        } else {
          const result = await fixture.database.collection('authentication_transactions').updateOne({ _id: transaction._id }, {
            $set: { expiresAt: new Date(Date.now() - 1000), purgeAt: new Date(Date.now() + 600000) },
          });
          changed = result.modifiedCount === 1;
        }
      }
    });
    try {
      const response = await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] }).expect(410);
      expect(changed).toBe(true);
      await expectRecoveryRollback(response);
    } finally { hook.mockRestore(); }
  });

  it.each(['credential change', 'client policy change', 'disabled client'] as const)('rejects restricted session issuance across a %s', async (change) => {
    const flow = await startMfa();
    const recovery = fixture.app.get(RecoveryCodesService);
    const consume = recovery.consume.bind(recovery);
    let changed = false;
    const hook = vi.spyOn(recovery, 'consume').mockImplementation(async (...args) => {
      const usedAt = await consume(...args);
      if (changed) return usedAt;
      // Commit an independent fixture update after the recovery snapshot is established.
      const result = change === 'credential change'
        ? await fixture.database.collection('users').updateOne({ _id: identity.user._id }, { $inc: { credentialVersion: 1 } })
        : await fixture.database.collection('client_policies').updateOne({ clientId: client.clientId },
          change === 'disabled client' ? { $set: { status: 'disabled' } } : { $inc: { version: 1 } });
      changed = result.modifiedCount === 1;
      return usedAt;
    });
    try {
      const response = await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] })
        .expect(change === 'credential change' ? 410 : 400);
      expect(changed).toBe(true);
      expect(await interaction(flow.uid)).toMatchObject({ stage: 'mfa', attempts: 1 });
      await expectRecoveryRollback(response);
    } finally { hook.mockRestore(); }
  });

  it('rechecks interaction expiry after inserting the recovery session', async () => {
    const flow = await startMfa();
    const record = await interaction(flow.uid);
    const sessions = fixture.app.get(SessionsService);
    const create = sessions.create.bind(sessions);
    const hook = vi.spyOn(sessions, 'create').mockImplementation(async (...args) => {
      const issued = await create(...args);
      await fixture.database.collection('authentication_transactions').updateOne({ _id: record._id },
        { $set: { expiresAt: new Date(0) } }, { session: args[4] });
      return issued;
    });
    try {
      const response = await browser.request('post', `/interaction/${flow.uid}/recovery`, { code: codes[0] }).expect(410);
      expect(hook).toHaveBeenCalled();
      expect(await interaction(flow.uid)).toMatchObject({ stage: 'mfa', attempts: 1, expiresAt: record.expiresAt });
      await expectRecoveryRollback(response);
    } finally { hook.mockRestore(); }
  });

  it.each(['browser binding', 'provider interaction'] as const)('keeps the recovery code usable when the %s disappears during issuance', async (source) => {
    const { uid } = await startMfa();
    const record = await interaction(uid);
    const sessions = fixture.app.get(SessionsService);
    const create = sessions.create.bind(sessions);
    const hook = vi.spyOn(sessions, 'create').mockImplementationOnce(async (...args) => {
      const issued = await create(...args);
      if (source === 'browser binding') {
        const removed = await fixture.database.collection('browser_bindings').deleteOne({ digest: record.browserDigest });
        expect(removed.deletedCount).toBe(1);
      } else {
        await fixture.app.get(MongoAdapterService).destroy('Interaction', uid);
      }
      return issued;
    });
    try {
      const response = await browser.request('post', `/interaction/${uid}/recovery`, { code: codes[0] }).expect(410);
      expect(hook).toHaveBeenCalled();
      expect(response.body.error.code).toBe('invalid_action');
      expect(await interaction(uid)).toMatchObject({ stage: 'mfa', attempts: 1 });
      await expectRecoveryRollback(response);
    } finally { hook.mockRestore(); }
    const fresh = await enterRecovery(new ProtocolBrowser(fixture));
    expect(fresh.session.kind).toBe('recovery');
  });

  it.each(['local interaction', 'provider interaction', 'browser binding'] as const)('checks the current %s deadline after staging recovery', async (source) => {
    const { uid } = await startMfa();
    const record = await interaction(uid);
    const db = fixture.database;
    const deadline = new Date((await db.primaryTime()).getTime() + 30000);
    expect(record.expiresAt.getTime()).toBeGreaterThan(deadline.getTime());
    const sessions = fixture.app.get(SessionsService);
    const create = sessions.create.bind(sessions);
    const hook = vi.spyOn(sessions, 'create').mockImplementationOnce(async (...args) => {
      const issued = await create(...args);
      const options = { session: args[4] };
      const expiry = { $set: { expiresAt: deadline } };
      const result = source === 'local interaction'
        ? await db.collection('authentication_transactions').updateOne({ _id: record._id }, expiry, options)
        : source === 'provider interaction'
          ? await db.collection('oidc_objects').updateOne({ _id: record.providerId, kind: 'Interaction' }, expiry, options)
          : await db.collection('browser_bindings').updateOne({ digest: record.browserDigest }, expiry, options);
      expect(result.modifiedCount).toBe(1);
      return issued;
    });
    const primaryTime = db.primaryTime.bind(db);
    let staged = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (session && await db.collection('authentication_transactions').findOne({
        _id: record._id, stage: 'recovery',
      }, { session, projection: { _id: 1 } })) {
        staged = true;
        return deadline;
      }
      return primaryTime(session);
    });
    try {
      const response = await browser.request('post', `/interaction/${uid}/recovery`, { code: codes[0] }).expect(410);
      expect(response.body.error.code).toBe('invalid_action');
      expect(staged).toBe(true);
      expect(await interaction(uid)).toMatchObject({ stage: 'mfa', attempts: 1, expiresAt: record.expiresAt });
      await expectRecoveryRollback(response);
    } finally { clock.mockRestore(); hook.mockRestore(); }
  });

  it('recovers through a pending interaction created before provider binding IDs were stored', async () => {
    const { uid } = await startMfa();
    const db = fixture.database;
    const record = await interaction(uid);
    if (!record.providerId) throw new Error('The fixture interaction has no provider binding.');
    await db.collection('oidc_objects').updateOne({ _id: record.providerId }, { $unset: { interactionTransactionId: '' } });
    await db.collection('authentication_transactions').updateOne({ _id: record._id }, { $unset: { providerId: '' } });
    const response = await browser.request('post', `/interaction/${uid}/recovery`, { code: codes[0] }).expect(200);
    expect(portalCookies(response)).toHaveLength(1);
    expect(await interaction(uid)).toMatchObject({ stage: 'recovery', providerId: record.providerId });
    expect(await db.collection('oidc_objects').findOne({ _id: record.providerId })).toMatchObject({ interactionTransactionId: record._id });
    expect((await recoveryRecord())?.usedAt).toBeInstanceOf(Date);
  });

  it('rejects enrollment after the recovery session expires without restoring its used recovery code', async () => {
    const flow = await enterRecovery();
    await fixture.database.collection('portal_sessions').updateOne({ _id: flow.session._id }, { $set: { expiresAt: new Date(Date.now() - 1000), purgeAt: new Date(Date.now() + 600000) } });
    await browser.request('post', '/api/v1/me/mfa/totp/enroll', {}).expect(401);
    expect(await fixture.database.collection('mfa_factors').countDocuments({ status: 'pending' })).toBe(0);
    expect((await recoveryRecord())?.usedAt).toBeInstanceOf(Date);
  });

  it('binds pending enrollment to the exact recovery session, including for the same account', async () => {
    await enterRecovery();
    const enrollment = await enrollReplacement();
    const other = new ProtocolBrowser(fixture);
    await enterRecovery(other, codes[1]);
    const response = await other.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(410);
    expect(response.body.error.code).toBe('invalid_enrollment');
    expect(await fixture.database.collection('mfa_factors').findOne({ _id: enrollment.factorId })).toMatchObject({ status: 'pending', confirmationFailures: 0 });
    expect((await fixture.app.get(UsersService).active(identity.user._id)).credentialVersion).toBe(identity.user.credentialVersion);
  });

  it('removes secret material from a superseded pending enrollment and rejects its confirmation', async () => {
    await enterRecovery();
    const first = await enrollReplacement();
    const replacement = await enrollReplacement();
    const stale = await fixture.database.collection('mfa_factors').findOne({ _id: first.factorId });
    expect(stale?.status).toBe('revoked'); expect(stale?.secret).toBeUndefined();
    expect(stale?.enrollmentBinding).toBeUndefined(); expect(stale?.expiresAt).toBeUndefined();
    await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: first.factorId, code: totpCode(first.secret) }).expect(410);
    await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: replacement.factorId, code: totpCode(replacement.secret) }).expect(200);
  });

  it('rejects expired pending enrollment and preserves the active factor', async () => {
    await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    await fixture.database.collection('mfa_factors').updateOne({ _id: enrollment.factorId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(410);
    expect(response.body.error.code).toBe('invalid_enrollment');
    expect(await activeFactor()).toEqual(old);
    await browser.request('get', '/api/v1/portal/session').expect(200);
  });

  it('rolls back a replacement if its pending enrollment expires during confirmation', async () => {
    const { session: recoverySession } = await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    const db = fixture.database;
    const recoveryCodes = db.collection('recovery_codes');
    const account = { userId: identity.user._id };
    const originalCodes = await recoveryCodes.find(account).sort({ _id: 1 }).toArray();
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    const expiry = vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      const id = await record(input, session);
      if (input.action === 'mfa.factor_replaced') {
        if (!session?.inTransaction()) throw new Error('Expected the factor replacement transaction.');
        await db.collection('mfa_factors').updateOne({ _id: enrollment.factorId, status: 'pending' }, { $set: { expiresAt: new Date(0) } }, { session });
      }
      return id;
    });
    try {
      const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', {
        factorId: enrollment.factorId, code: totpCode(enrollment.secret),
      }).expect(410);
      expect(response.body.error.code).toBe('invalid_enrollment');
      expect(Object.hasOwn(response.body, 'recoveryCodes')).toBe(false);
    } finally { expiry.mockRestore(); }

    expect(await activeFactor()).toEqual(old);
    expect(await recoveryCodes.find(account).sort({ _id: 1 }).toArray()).toEqual(originalCodes);
    expect((await db.collection('portal_sessions').findOne({ _id: recoverySession._id }))?.revokedAt).toBeUndefined();
    expect(await db.collection('audit_events').countDocuments({ action: 'mfa.factor_replaced' })).toBe(0);
    await browser.request('get', '/api/v1/portal/session').expect(200);
  });

  it('does not activate an enrollment on a wrong TOTP and retains the current factor and codes', async () => {
    await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    const before = await fixture.database.collection('recovery_codes').find({ userId: identity.user._id }).sort({ _id: 1 }).toArray();
    const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: invalidTotp(enrollment.secret) }).expect(401);
    expect(response.body.error.code).toBe('invalid_credentials');
    expect(await activeFactor()).toEqual(old);
    expect(await fixture.database.collection('recovery_codes').find({ userId: identity.user._id }).sort({ _id: 1 }).toArray()).toEqual(before);
    expect(await fixture.database.collection('mfa_factors').findOne({ _id: enrollment.factorId })).toMatchObject({ lastAcceptedStep: -1, confirmationFailures: 1 });
  });

  it.each(['TOTP and security key', 'security key only'] as const)('preserves the original factors at enrollment expiry before commit (%s)', async (factors) => {
    const db = fixture.database;
    const account = { userId: identity.user._id };
    const totp = db.collection('mfa_factors');
    if (factors === 'security key only') await totp.deleteMany(account);
    const { session: recoverySession } = await enterRecovery();
    const enrollment = await enrollReplacement();
    const deadline = new Date((await db.primaryTime()).getTime() + 30000);
    await totp.updateOne({ _id: enrollment.factorId }, { $set: { expiresAt: deadline } });
    const originalFactors = await totp.find(account).sort({ _id: 1 }).toArray();
    const originalKeys = await db.collection('webauthn_credentials').find(account).toArray();
    expect(originalKeys).toHaveLength(1);
    const codes = db.collection('recovery_codes');
    const originalCodes = await codes.find(account).sort({ _id: 1 }).toArray();
    const outbox = db.collection('mail_outbox');
    const previousMail = await outbox.distinct('_id', {});
    const primaryTime = db.primaryTime.bind(db);
    let observedNotice = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation(async (session) => {
      if (session && await outbox.findOne({ _id: { $nin: previousMail } }, { session, projection: { _id: 1 } })) {
        observedNotice = true;
        return deadline;
      }
      return primaryTime(session);
    });
    try {
      const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', {
        factorId: enrollment.factorId, code: totpCode(enrollment.secret),
      }).expect(410);
      expect(response.body.error.code).toBe('invalid_enrollment');
      expect(response.body).not.toHaveProperty('recoveryCodes');
      expect(observedNotice).toBe(true);
    } finally { clock.mockRestore(); }
    expect(await totp.find(account).sort({ _id: 1 }).toArray()).toEqual(originalFactors);
    expect(await db.collection('webauthn_credentials').find(account).toArray()).toEqual(originalKeys);
    expect(await codes.find(account).sort({ _id: 1 }).toArray()).toEqual(originalCodes);
    expect(await outbox.countDocuments({ _id: { $nin: previousMail } })).toBe(0);
    expect(await db.collection('portal_sessions').findOne({ _id: recoverySession._id })).not.toHaveProperty('revokedAt');
    await browser.request('get', '/api/v1/portal/session').expect(200);
  });

  it.each([true, false])('decides the final portal enrollment attempt using the pending factor (correct code=%s)', async (correct) => {
    await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    const path = '/api/v1/me/mfa/totp/confirm';
    const factors = fixture.database.collection('mfa_factors');
    for (let failures = 1; failures <= 4; failures++) {
      await browser.request('post', path, { factorId: enrollment.factorId, code: invalidTotp(enrollment.secret) }).expect(401);
      expect(await factors.findOne({ _id: enrollment.factorId })).toMatchObject({ status: 'pending', confirmationFailures: failures });
    }
    // Simulate cleanup of the previous implementation's per-enrollment rate buckets.
    const trackers = fixture.app.get(KeyringService).digests('rate:factor-confirmation', `${identity.user._id}:${enrollment.factorId}`);
    await fixture.database.collection('rate_limit_buckets').deleteMany({ tracker: { $in: trackers } });
    const response = await browser.request('post', path, {
      factorId: enrollment.factorId, code: correct ? totpCode(enrollment.secret) : invalidTotp(enrollment.secret),
    }).expect(correct ? 200 : 401);
    const retired = await factors.findOne({ _id: enrollment.factorId });
    expect(retired?.status).toBe('revoked');
    expect(retired?.secret).toBeUndefined();
    expect(retired?.confirmationFailures).toBeUndefined();
    if (correct) {
      expect(response.body.recoveryCodes).toHaveLength(10);
      expect((await activeFactor()).secret).not.toEqual(old.secret);
    } else {
      await browser.request('post', path, { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(410);
      expect(await activeFactor()).toEqual(old);
      const next = await enrollReplacement();
      await browser.request('post', path, { factorId: next.factorId, code: totpCode(next.secret) }).expect(200);
    }
  });

  it.each([true, false])('adopts retained failures on a pre-upgrade enrollment (correct fifth code=%s)', async (correct) => {
    await enterRecovery();
    const enrollment = await enrollReplacement();
    const factors = fixture.database.collection('mfa_factors');
    await factors.updateOne({ _id: enrollment.factorId }, { $unset: { confirmationFailures: '' } });
    const now = (await fixture.database.primaryTime()).getTime();
    const window = Math.floor(now / 900000);
    const expiresAt = new Date((window + 1) * 900000);
    const tracker = fixture.app.get(KeyringService).digest('rate:factor-confirmation', `${identity.user._id}:${enrollment.factorId}`);
    await fixture.database.collection('rate_limit_buckets').insertOne({
      _id: randomUUID(), tracker, window, count: 3, expiresAt, purgeAt: new Date(expiresAt.getTime() + 60000),
    });
    const path = '/api/v1/me/mfa/totp/confirm';
    await browser.request('post', path, { factorId: enrollment.factorId, code: invalidTotp(enrollment.secret) }).expect(401);
    expect(await factors.findOne({ _id: enrollment.factorId })).toMatchObject({ status: 'pending', confirmationFailures: 4 });
    await browser.request('post', path, { factorId: enrollment.factorId, code: correct ? totpCode(enrollment.secret) : invalidTotp(enrollment.secret) }).expect(correct ? 200 : 401);
    expect((await factors.findOne({ _id: enrollment.factorId }))?.status).toBe('revoked');
    if (!correct) await browser.request('post', path, { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(410);
  });

  it('requires a new QR when a pre-upgrade enrollment could have lost its old attempt history', async () => {
    await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    await fixture.database.collection('mfa_factors').updateOne({ _id: enrollment.factorId }, { $unset: { confirmationFailures: '' } });
    const limits = fixture.app.get(RateLimitService);
    const read = limits.legacyEnrollmentAttempts.bind(limits);
    // A ten-minute enrollment issued one minute before the bucket boundary is
    // still live two minutes after it, while its first bucket is eligible for TTL deletion.
    const boundary = Math.floor(Date.now() / 900000) * 900000;
    const clock = vi.spyOn(limits, 'legacyEnrollmentAttempts').mockImplementationOnce((userId, factorId, _created, _now, session) =>
      read(userId, factorId, new Date(boundary - 60000), new Date(boundary + 120000), session));
    const path = '/api/v1/me/mfa/totp/confirm';
    const expired = await browser.request('post', path, { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(410);
    expect(expired.body.error.code).toBe('invalid_enrollment');
    expect(clock).toHaveBeenCalledOnce();
    expect(await activeFactor()).toEqual(old);
    const next = await enrollReplacement();
    const confirmed = await browser.request('post', path, { factorId: next.factorId, code: totpCode(next.secret) }).expect(200);
    expect(confirmed.body.signInRequired).toBe(true);
  });

  it.each(['audit', 'notification'] as const)('rolls back factor replacement, regenerated codes and session revocation on %s failure', async (point) => {
    const flow = await enterRecovery();
    const old = await activeFactor();
    const enrollment = await enrollReplacement();
    const user = await fixture.app.get(UsersService).active(identity.user._id);
    const securityKeys = await fixture.database.collection('webauthn_credentials').find({ userId: user._id }).sort({ _id: 1 }).toArray();
    const before = await fixture.database.collection('recovery_codes').find({ userId: user._id }).sort({ _id: 1 }).toArray();
    const failure = failEffect(point, 'account.factor_changed');
    try {
      const response = await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(500);
      expect(response.text).not.toContain('Synthetic recovery side-effect failure');
      expect(response.body).not.toHaveProperty('recoveryCodes');
      expect(await activeFactor()).toEqual(old);
      expect(await fixture.app.get(UsersService).active(user._id)).toEqual(user);
      expect(await fixture.database.collection('webauthn_credentials').find({ userId: user._id }).sort({ _id: 1 }).toArray()).toEqual(securityKeys);
      expect(await fixture.database.collection('recovery_codes').find({ userId: user._id }).sort({ _id: 1 }).toArray()).toEqual(before);
      expect((await fixture.database.collection('mfa_factors').findOne({ _id: enrollment.factorId }))?.status).toBe('pending');
      expect((await fixture.database.collection('portal_sessions').findOne({ _id: flow.session._id }))?.revokedAt).toBeUndefined();
      expect(await fixture.database.collection('audit_events').countDocuments({ action: { $in: ['account.factor_changed', 'mfa.factor_replaced'] } })).toBe(0);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    } finally { failure.mockRestore(); }
    await browser.request('get', '/api/v1/portal/session').expect(200);
    await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(200);
  });

  it('allows first TOTP setup with federated MFA and requires local password assurance for replacement or removal', async () => {
    const actor = await fixture.createActor({ amr: [GOOGLE_AMR, 'mfa'] });
    await seedSecurityKey(fixture, actor.user);
    const start = () => fixture.request('post', '/api/v1/me/mfa/totp/enroll', actor).send({});
    const pending = await start().expect(200);
    // Another enrollment completes before this session confirms its pending factor.
    await enrollExistingTotp(fixture, actor.user);
    const factors = fixture.database.collection('mfa_factors');
    const active = await factors.findOne({ userId: actor.user._id, status: 'active' });
    expect(active).toBeTruthy();
    const confirm = await fixture.request('post', '/api/v1/me/mfa/totp/confirm', actor)
      .send({ factorId: pending.body.factorId, code: totpCode(pending.body.secret) }).expect(403);
    const restart = await start().expect(403);
    const remove = await fixture.request('delete', '/api/v1/me/mfa/totp', actor).send({}).expect(403);
    for (const response of [confirm, restart, remove]) expect(response.body.error.code).toBe('password_step_up_required');
    expect(await factors.findOne({ userId: actor.user._id, status: 'active' })).toEqual(active);
    expect(await factors.countDocuments({ _id: pending.body.factorId, status: 'pending' })).toBe(1);
  });

  it.each([601, -120, 0.5, Number.NaN])('requires a valid recent authentication time for replacement (age %s)', async (authAgeSeconds) => {
    const actor = await fixture.createActor({ authAgeSeconds });
    await enrollExistingTotp(fixture, actor.user);
    const response = await fixture.request('post', '/api/v1/me/mfa/totp/enroll', actor).send({}).expect(403);
    expect(response.body.error.code).toBe('step_up_required');
    expect(await fixture.database.collection('mfa_factors').countDocuments({ userId: actor.user._id, status: 'pending' })).toBe(0);
  });

  it.each(['pending', 'approved'] as const)('cancels a %s manual review only when factor replacement commits', async (status) => {
    await enterRecovery();
    const enrollment = await enrollReplacement();
    const review = await seedManualReview(status);
    const failure = failEffect('audit', 'account.factor_changed');
    try {
      await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(500);
      expect(await fixture.database.collection('recovery_requests').findOne({ _id: review._id })).toEqual(review);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'recovery.invalidated' })).toBe(0);
    } finally { failure.mockRestore(); }

    await browser.request('post', '/api/v1/me/mfa/totp/confirm', { factorId: enrollment.factorId, code: totpCode(enrollment.secret) }).expect(200);
    expect(await fixture.database.collection('recovery_requests').findOne({ _id: review._id })).toEqual({ ...review, status: 'cancelled' });
    const events = await fixture.database.collection('audit_events').find({ action: 'recovery.invalidated', actor: identity.user._id }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target: identity.user._id, outcome: 'success', metadata: { reason: 'recovery_codes_replaced', count: 1 } });
  });

  it('allows a recovery session to sign out without making its code reusable', async () => {
    const flow = await enterRecovery();
    const denied = await browser.request('post', '/api/v1/portal/logout', { scope: 'all' }).expect(403);
    expect(denied.body.error.code).toBe('recovery_restricted');
    expect(portalCookies(denied)).toHaveLength(0);
    expect((await browser.request('get', '/api/v1/portal/session').expect(200)).body.kind).toBe('recovery');
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: identity.user._id, action: 'portal.signed_out' })).toBe(0);
    const response = await browser.request('post', '/api/v1/portal/logout', { scope: 'portal' }).expect(204);
    expect(portalCookies(response)[0]?.maxAge).toBe(0);
    expect((await fixture.database.collection('portal_sessions').findOne({ _id: flow.session._id }))?.revokedAt).toBeInstanceOf(Date);
    expect((await recoveryRecord())?.usedAt).toBeInstanceOf(Date);
    await browser.request('get', '/api/v1/portal/session').expect(401);
  });
});
