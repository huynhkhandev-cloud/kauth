import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { MailJob } from '../src/database/entities.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { fixtureActionLink } from './support/action-mail.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { ProtocolBrowser } from './support/oidc-flow.js';
import { openSmtpReceiver } from './support/smtp-loopback.js';
import { loopbackTls } from './support/loopback-tls.js';
import type { MailPeerConfig } from './support/mail-peer.js';
import { startReplica } from './support/start-replica.js';

describe('dedicated mail worker with a loopback SMTP receiver', () => {
  let fixture: HttpFixture;
  let smtp: Awaited<ReturnType<typeof openSmtpReceiver>>;
  const peers = new Set<Awaited<ReturnType<typeof startReplica>>>();
  const poll = { timeout: 15000, interval: 100 };
  beforeAll(async () => { fixture = await createHttpFixture({ mailQueueMax: 3 }); });
  afterAll(async () => { await fixture?.close(); });
  beforeEach(async () => { await fixture.reset(); smtp = await openSmtpReceiver(); });
  afterEach(async () => {
    try {
      const exits = await Promise.all([...peers].map((peer) => peer.close()));
      for (const exit of exits) expect(exit).toEqual({ code: 0, signal: null });
    } finally { peers.clear(); await smtp?.close(); }
  });

  async function worker(options: Pick<MailPeerConfig, 'tlsMode' | 'trustedCertificate' | 'auth'> = {}) {
    const peer = await startReplica({ ...fixture.replicaConfig, kind: 'mail', smtpPort: smtp.port, ...options });
    peers.add(peer);
    expect(peer.port).toBeUndefined();
    return peer;
  }
  async function queueNotification(previous?: MailJob) {
    const type = 'security_notification';
    const address = `${randomUUID()}@example.test`;
    return fixture.database.transaction(async (session) => {
      await fixture.app.get(OutboxService).notify(address, 'Fixture notification', 'Synthetic content.', session);
      const job = await fixture.database.collection('mail_outbox').findOne({
        type, ...(previous && { _id: { $ne: previous._id } }),
      }, { session });
      if (!job) throw new Error('Missing fixture notification.');
      return job;
    });
  }
  async function waitForJob(id: string, status: MailJob['status'], attempts: number) {
    await expect.poll(() => fixture.database.collection('mail_outbox').findOne({ _id: id },
      { projection: { status: 1, attempts: 1 } }), poll).toMatchObject({ status, attempts });
  }
  async function expectSignalExit(peer: Awaited<ReturnType<typeof worker>>, signal: NodeJS.Signals) {
    await expect(peer.exited).resolves.toEqual({ code: null, signal });
    peers.delete(peer);
  }

  it('charges the IP at queue capacity and admits the next reset for both known and unknown addresses once space returns', async () => {
    const browser = new ProtocolBrowser(fixture);
    await browser.initializeCsrf();
    const { user } = await fixture.createActor();
    const addresses = [user.email, `${randomUUID()}@example.test`];
    const ip = '192.0.2.24';
    const requestReset = (email: string) => browser.request('post', '/api/v1/password/forgot', { email }).set('X-Forwarded-For', ip);
    const jobs = fixture.database.collection('mail_outbox');
    const buckets = fixture.database.collection('rate_limit_buckets');
    const keys = fixture.app.get(KeyringService);
    const accountTrackers = addresses.map(email => keys.digest('rate:reset-account', email.toLowerCase()));
    const outbox = fixture.app.get(OutboxService);
    await fixture.database.transaction(async session => {
      for (let i = 0; i < 3; i++) await outbox.notify('fixture@example.test', 'Queued notification', 'Synthetic content.', session);
      return true;
    });
    for (let attempt = 0; attempt < 3; attempt++) {
      for (const address of addresses) {
        const denied = await requestReset(address).expect(503).expect('Retry-After', '5');
        expect(denied.body.error.code).toBe('mail_queue_full');
      }
    }
    expect(await jobs.countDocuments({ type: 'password_reset_request' })).toBe(0);
    expect(await buckets.countDocuments({ tracker: { $in: accountTrackers } })).toBe(0);
    const ipBuckets = await buckets.find({ tracker: keys.digest('rate:reset-ip', ip) }).toArray();
    expect(ipBuckets.reduce((total, row) => total + row.count, 0)).toBe(6);

    await jobs.updateMany({ type: 'security_notification' }, { $set: { purgeAt: new Date(0) } });
    const known = await requestReset(addresses[0]).expect(202);
    const unknown = await requestReset(addresses[1]).expect(202);
    expect(known.body).toEqual(unknown.body);
    expect(await jobs.countDocuments({ type: 'password_reset_request', status: 'pending' })).toBe(2);
    for (const tracker of accountTrackers) expect(await buckets.findOne({ tracker })).toMatchObject({ count: 1 });
  });

  it('recovers a reset email after the real retry and lease deadlines and accepts its link once', async () => {
    smtp.control.recipientReply = 450;
    const browser = new ProtocolBrowser(fixture);
    await browser.initializeCsrf();
    const { user } = await fixture.createActor();
    const path = '/api/v1/password/forgot';
    const inconsistent = await fixture.createActor();
    await fixture.database.collection('users').updateOne({ _id: inconsistent.user._id }, { $set: { email: `${randomUUID()}@example.test` } });
    const known = await browser.request('post', path, { email: user.email }).expect(202);
    const unknown = await browser.request('post', path, { email: `${randomUUID()}@example.test` }).expect(202);
    const mismatched = await browser.request('post', path, { email: inconsistent.user.email }).expect(202);
    expect(known.body).toEqual(unknown.body);
    expect(mismatched.body).toEqual(unknown.body);
    expect(Object.keys(known.body)).toEqual(['message']);
    const beforeFirstAttempt = await fixture.database.primaryTime();
    const first = await worker();
    const jobs = fixture.database.collection('mail_outbox');
    await expect.poll(() => jobs.countDocuments({ type: 'password_reset_request', status: 'sent', attempts: 1 }), poll).toBe(3);
    await expect.poll(() => jobs.countDocuments({ type: 'password_reset', attempts: 1, status: 'pending' }), poll).toBe(1);
    const job = await jobs.findOne({ type: 'password_reset' });
    if (!job) throw new Error('Missing queued password reset.');
    expect(job.nextAttemptAt.getTime() - beforeFirstAttempt.getTime()).toBeGreaterThanOrEqual(20000);
    expect(smtp.observed.recipients).toBe(1);
    expect(smtp.observed.messageIds).toHaveLength(0);
    expect(first.child.kill('SIGTERM')).toBe(true);
    await expectSignalExit(first, 'SIGTERM');
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: inconsistent.user._id })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ target: inconsistent.user._id, action: 'account.password_reset_requested' })).toBe(0);
    smtp.control.recipientReply = 250;
    smtp.control.captureAddress = user.email;
    smtp.control.holdNextReply = true;
    const retry = await worker();
    await expect.poll(() => smtp.observed.messageIds.length, { timeout: 45000, interval: 250 }).toBe(1);
    const firstCopy = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password');
    expect(retry.child.kill('SIGKILL')).toBe(true);
    await expectSignalExit(retry, 'SIGKILL');
    const abandoned = await jobs.findOne({ _id: job._id, attempts: 2, status: 'processing' },
      { projection: { leaseUntil: 1, leaseOwner: 1 } });
    if (!abandoned?.leaseUntil || !abandoned.leaseOwner) throw new Error('Missing lease after the sender exited.');
    // Each claim sets leaseUntil to MongoDB time plus two minutes. Compare both claims
    // on that clock so a slow SMTP delivery cannot hide a worker taking a job early.
    const leaseMs = 120000;
    expect(abandoned.leaseUntil.getTime() - leaseMs).toBeGreaterThanOrEqual(job.nextAttemptAt.getTime());
    smtp.control.captureAddress = user.email;
    smtp.control.holdNextReply = true;
    await worker();
    await expect.poll(() => smtp.observed.messageIds.length, { timeout: leaseMs + 15000, interval: 250 }).toBe(2);
    try {
      const reclaimed = await jobs.findOne({ _id: job._id, attempts: 3, status: 'processing' },
        { projection: { leaseUntil: 1, leaseOwner: 1 } });
      if (!reclaimed?.leaseUntil || !reclaimed.leaseOwner) throw new Error('Missing replacement lease during SMTP delivery.');
      expect(reclaimed.leaseOwner).not.toBe(abandoned.leaseOwner);
      expect(reclaimed.leaseUntil.getTime() - leaseMs).toBeGreaterThanOrEqual(abandoned.leaseUntil.getTime());
    } finally { smtp.release(); }
    await waitForJob(job._id, 'sent', 3);
    expect(smtp.observed.messageIds).toHaveLength(2);
    expect(smtp.observed.messageIds[0]).toMatch(/^<[^<>\s]+>$/);
    expect(smtp.observed.messageIds[1]).toBe(smtp.observed.messageIds[0]);
    expect(await fixture.database.collection('action_tokens').countDocuments({ purpose: 'password_reset' })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested', target: user._id })).toBe(1);
    const secondCopy = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password');
    expect(secondCopy.token === firstCopy.token).toBe(true);
    const body = { token: secondCopy.token, password: randomUUID() };
    await browser.request('post', '/api/v1/password/reset', body).expect(204);
    await browser.request('post', '/api/v1/password/reset', { ...body, token: firstCopy.token }).expect(410);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset', actor: user._id })).toBe(1);
  }, 300000);

  it('accepts only the newer reset request when the older email arrives last after a retry', async () => {
    const browser = new ProtocolBrowser(fixture);
    await browser.initializeCsrf();
    const { user } = await fixture.createActor();
    const jobs = fixture.database.collection('mail_outbox');
    const audit = fixture.database.collection('audit_events');
    const requestReset = () => browser.request('post', '/api/v1/password/forgot', { email: user.email }).expect(202);
    const submit = (token: string) => browser.request('post', '/api/v1/password/reset', { token, password: randomUUID() });

    smtp.control.recipientReply = 450;
    await requestReset();
    const first = await worker();
    const failed = { type: 'password_reset', status: 'pending' as const, attempts: 1 };
    await expect.poll(() => jobs.countDocuments(failed), poll).toBe(1);
    const delayed = await jobs.findOneAndUpdate(failed, [
      { $set: { nextAttemptAt: { $add: ['$$NOW', 300000] } } },
    ]);
    if (!delayed) throw new Error('Missing the delayed reset email.');
    expect(first.child.kill('SIGTERM')).toBe(true);
    await expectSignalExit(first, 'SIGTERM');

    await requestReset();
    smtp.control.recipientReply = 250;
    smtp.control.captureAddress = user.email;
    await worker();
    await expect.poll(() => jobs.countDocuments({
      _id: { $ne: delayed._id }, type: 'password_reset', status: 'sent', attempts: 1,
    }), poll).toBe(1);
    const current = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password');
    smtp.control.captureAddress = user.email;
    const due = await jobs.updateOne({ _id: delayed._id, ...failed }, { $set: { nextAttemptAt: new Date(0) } });
    expect(due.modifiedCount).toBe(1);
    await waitForJob(delayed._id, 'sent', 2);
    const superseded = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password');
    expect(current.token === superseded.token).toBe(false);
    expect(new Set(smtp.observed.messageIds).size).toBe(2);
    const resets = { userId: user._id, purpose: 'password_reset' as const };
    expect(await fixture.database.collection('action_tokens').countDocuments(resets)).toBe(2);
    expect(await audit.countDocuments({ target: user._id, action: 'account.password_reset_requested' })).toBe(2);
    await submit(superseded.token).expect(410);
    expect(await audit.countDocuments({ target: user._id, action: 'account.password_reset' })).toBe(0);
    await submit(current.token).expect(204);
    await submit(current.token).expect(410);
    expect(await audit.countDocuments({ target: user._id, action: 'account.password_reset' })).toBe(1);
  }, 90000);

  it.each([451, 554, '550 5.4.5', '550 5.7.26', 'disconnect'] as const)('handles a final SMTP reply of %s for a password reset', async (reply) => {
    const browser = new ProtocolBrowser(fixture);
    await browser.initializeCsrf();
    const { user } = await fixture.createActor();
    const jobs = fixture.database.collection('mail_outbox');
    const tokens = fixture.database.collection('action_tokens');
    smtp.control.captureAddress = user.email;
    smtp.control.finalDataReply = reply;
    await browser.request('post', '/api/v1/password/forgot', { email: user.email }).expect(202);
    await worker();

    const status = reply === 554 ? 'dead' : 'pending';
    await expect.poll(() => jobs.countDocuments({ type: 'password_reset', attempts: 1, status }), poll).toBe(1);
    const job = await jobs.findOne({ type: 'password_reset' }, { projection: { _id: 1, nextAttemptAt: 1, sentAt: 1, leaseOwner: 1, leaseUntil: 1 } });
    if (!job) throw new Error('Missing reset email after SMTP submission.');
    expect(job.sentAt).toBeUndefined();
    expect(job.leaseOwner).toBeUndefined();
    expect(job.leaseUntil).toBeUndefined();
    expect(smtp.observed.dataSubmissions).toBe(1);
    expect(smtp.observed.messageIds.length).toBe(reply === 'disconnect' ? 1 : 0);
    expect(await tokens.countDocuments({ purpose: 'password_reset', userId: user._id })).toBe(1);
    if (status === 'dead') return;

    const firstCopy = reply === 'disconnect' ? fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password') : undefined;
    smtp.control.captureAddress = user.email;
    smtp.control.finalDataReply = 250;
    // Let the same worker pick up the persisted retry when its real backoff expires.
    await expect.poll(() => jobs.countDocuments({
      _id: job._id, attempts: 2, status: 'sent', sentAt: { $gte: job.nextAttemptAt },
    }), { timeout: 45000, interval: 250 }).toBe(1);
    expect(smtp.observed.dataSubmissions).toBe(2);
    expect(smtp.observed.messageIds.length).toBe(firstCopy ? 2 : 1);
    expect(new Set(smtp.observed.messageIds).size).toBe(1);
    const delivered = fixtureActionLink(smtp.takeText(), fixture.settings.origin, '/reset-password');
    if (firstCopy) expect(delivered.token === firstCopy.token).toBe(true);
    const body = { token: delivered.token, password: randomUUID() };
    await browser.request('post', '/api/v1/password/reset', body).expect(204);
    await browser.request('post', '/api/v1/password/reset', body).expect(410);
    expect(await tokens.countDocuments({ purpose: 'password_reset', userId: user._id })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested', target: user._id })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset', target: user._id })).toBe(1);
  }, 90000);

  it.each([1, 8])('recovers a killed sender after attempt %i reaches the receiver', async (attempt) => {
    const job = await queueNotification();
    const jobs = fixture.database.collection('mail_outbox');
    await jobs.updateOne({ _id: job._id }, { $set: { attempts: attempt - 1 } });
    smtp.control.holdNextReply = true;
    const first = await worker();
    await expect.poll(() => smtp.observed.messageIds.length, poll).toBe(1);
    const originalId = smtp.observed.messageIds[0];
    expect(originalId).toMatch(/^<[^<>\s]+>$/);
    expect(first.child.kill('SIGKILL')).toBe(true);
    await expectSignalExit(first, 'SIGKILL');
    // The replacement must serve other work while the dead process still owns this lease.
    const other = await queueNotification(job);
    await worker();
    await waitForJob(other._id, 'sent', 1);
    const claim = await jobs.findOne({ _id: job._id, status: 'processing', attempts: attempt });
    expect(claim?.leaseUntil?.getTime()).toBeGreaterThan(Date.now());
    expect(smtp.observed.messageIds.filter((id) => id === originalId)).toHaveLength(1);
    const expired = await jobs.updateOne({ _id: job._id, status: 'processing', attempts: attempt, leaseOwner: claim!.leaseOwner },
      { $set: { leaseUntil: new Date(0) } });
    expect(expired.modifiedCount).toBe(1);
    if (attempt < 8) {
      await waitForJob(job._id, 'sent', attempt + 1);
      expect(smtp.observed.messageIds.filter((id) => id === originalId)).toHaveLength(2);
    } else {
      await waitForJob(job._id, 'dead', 8);
      expect(smtp.observed.messageIds.filter((id) => id === originalId)).toHaveLength(1);
    }
    const final = await jobs.findOne({ _id: job._id });
    expect(final?.leaseOwner).toBeUndefined();
    expect(final?.leaseUntil).toBeUndefined();
  }, 90000);

  it('lets another live worker deliver the next job while the first awaits its SMTP reply', async () => {
    await worker();
    await worker();
    smtp.control.holdNextReply = true;
    const first = await queueNotification();
    await expect.poll(() => smtp.observed.messageIds.length, poll).toBe(1);
    const second = await queueNotification(first);
    await waitForJob(second._id, 'sent', 1);
    await waitForJob(first._id, 'processing', 1);
    smtp.release();
    await waitForJob(first._id, 'sent', 1);
    expect(smtp.observed.messageIds).toHaveLength(2);
    expect(new Set(smtp.observed.messageIds).size).toBe(2);
  }, 90000);

  it('drains an in-flight SMTP transaction on SIGTERM and leaves the next job pending', async () => {
    const job = await queueNotification();
    smtp.control.holdNextReply = true;
    const peer = await worker();
    await expect.poll(() => smtp.observed.messageIds.length, poll).toBe(1);
    const next = await queueNotification(job);
    let received = false;
    peer.child.once('message', (message: unknown) => {
      received = !!message && typeof message === 'object' && 'type' in message && message.type === 'sigterm';
    });
    expect(peer.child.kill('SIGTERM')).toBe(true);
    await expect.poll(() => received, poll).toBe(true);
    await waitForJob(job._id, 'processing', 1);
    smtp.release();
    await expectSignalExit(peer, 'SIGTERM');
    await waitForJob(job._id, 'sent', 1);
    await waitForJob(next._id, 'pending', 0);
    expect(smtp.observed.messageIds).toHaveLength(1);
    expect(smtp.observed.quits).toBe(1);
  }, 60000);

  it.each(['greeting timeout', 'missing STARTTLS', 'recipient rejection'] as const)('handles %s on the SMTP connection', async (fault) => {
    smtp.control.greet = fault !== 'greeting timeout';
    if (fault === 'recipient rejection') smtp.control.recipientReply = 550;
    const job = await queueNotification();
    await worker({ tlsMode: fault === 'missing STARTTLS' ? 'starttls_required' : 'none' });
    await waitForJob(job._id, fault === 'recipient rejection' ? 'dead' : 'pending', 1);
    expect(smtp.observed.connections).toBeGreaterThan(0);
    expect(smtp.observed.greetings).toBe(fault === 'greeting timeout' ? 0 : 1);
    expect(smtp.observed.envelopes).toBe(fault === 'recipient rejection' ? 1 : 0);
    expect(smtp.observed.messageIds).toHaveLength(0);
  }, 60000);

  it.each([
    { problem: 'advertised size limit', size: 1, reply: '250 ok', envelopes: 0, status: 'dead' },
    { problem: 'size rejection at MAIL FROM', size: 0, reply: '552 5.3.4 Message too large', envelopes: 1, status: 'dead' },
    { problem: 'sender policy rejection', size: 0, reply: '550 5.7.1 Sender denied', envelopes: 1, status: 'pending' },
  ] as const)('handles a $problem before sending to a recipient', async ({ size, reply, envelopes, status }) => {
    smtp.control.advertisedSize = size;
    smtp.control.senderReply = reply;
    const job = await queueNotification();
    await worker();
    await waitForJob(job._id, status, 1);
    expect(smtp.observed.greetings).toBeGreaterThan(0);
    expect(smtp.observed.envelopes).toBe(envelopes);
    expect(smtp.observed.recipients).toBe(0);
    expect(smtp.observed.dataSubmissions).toBe(0);
    if (status === 'pending') {
      smtp.control.senderReply = '250 ok';
      const due = await fixture.database.collection('mail_outbox').updateOne({
        _id: job._id, status, attempts: 1,
      }, { $set: { nextAttemptAt: new Date(0) } });
      expect(due.modifiedCount).toBe(1);
      await waitForJob(job._id, 'sent', 2);
      expect(smtp.observed.messageIds).toHaveLength(1);
    }
  }, 60000);

  it.each(['RCPT', 'DATA'] as const)('retains a notification when the relay requires sender authentication at %s', async (command) => {
    const { key, cert } = loopbackTls(true);
    const auth = { user: 'worker@example.test', pass: randomUUID() };
    await smtp.close();
    smtp = await openSmtpReceiver({ mode: 'starttls_required', key, cert, auth });
    smtp.control.requireAuthAt = command;
    const options = { tlsMode: 'starttls_required', trustedCertificate: cert.toString() } as const;
    const job = await queueNotification();
    const first = await worker(options);
    await waitForJob(job._id, 'pending', 1);
    expect(smtp.observed.envelopes).toBe(1);
    expect(smtp.observed.recipients).toBe(command === 'DATA' ? 1 : 0);
    expect(smtp.observed.authAttempts).toBe(0);
    expect(smtp.observed.dataSubmissions).toBe(0);
    expect(await first.close()).toEqual({ code: 0, signal: null });
    peers.delete(first);

    const due = await fixture.database.collection('mail_outbox').updateOne({ _id: job._id, status: 'pending', attempts: 1 },
      { $set: { nextAttemptAt: new Date(0) } });
    expect(due.modifiedCount).toBe(1);
    await worker({ ...options, auth });
    await waitForJob(job._id, 'sent', 2);
    expect(smtp.observed.authentications).toBe(1);
    expect(smtp.observed.messageIds).toHaveLength(1);
  }, 60000);

  describe.each(['starttls_required', 'implicit_tls'] as const)('authenticated delivery with %s', (tlsMode) => {
    it.each(['valid', 'untrusted certificate', 'wrong hostname', 'wrong password'] as const)(
      'handles %s before acknowledging a notification', async (condition) => {
        const { key, cert } = loopbackTls(condition !== 'wrong hostname');
        const auth = { user: 'worker@example.test', pass: randomUUID() };
        await smtp.close();
        smtp = await openSmtpReceiver({ mode: tlsMode, key, cert, auth });
        const job = await queueNotification();
        await worker({
          tlsMode, auth: condition === 'wrong password' ? { ...auth, pass: randomUUID() } : auth,
          trustedCertificate: condition === 'untrusted certificate' ? undefined : cert.toString(),
        });
        const delivered = condition === 'valid';
        const verifiedCertificate = delivered || condition === 'wrong password';
        await waitForJob(job._id, delivered ? 'sent' : 'pending', 1);
        expect(smtp.observed.plaintextAuthAttempts).toBe(0);
        expect(smtp.observed.tlsUpgrades).toBe(tlsMode === 'starttls_required' ? 1 : 0);
        expect(smtp.observed.secureGreetings).toBe(verifiedCertificate ? 1 : 0);
        expect(smtp.observed.authAttempts).toBe(verifiedCertificate ? 1 : 0);
        expect(smtp.observed.authentications).toBe(delivered ? 1 : 0);
        expect(smtp.observed.envelopes).toBe(delivered ? 1 : 0);
        expect(smtp.observed.messageIds).toHaveLength(delivered ? 1 : 0);
      }, 60000,
    );
  });
});
