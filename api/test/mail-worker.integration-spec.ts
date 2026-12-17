import { Logger } from '@nestjs/common';
import { MailConnectionError, MailRecipientsRejectedError, MailSmtpError, MailTimeoutError } from '@nestjs/mail';
import { MongoServerError, type Abortable, type Collection } from 'mongodb';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MailJob, SystemState, User } from '../src/database/entities.js';
import { MIGRATIONS } from '../src/database/migrations.js';
import { RESTORE_STATE_ID, type RestoreState } from '../src/database/restore-state.js';
import type { MailWorkerService } from '../src/mail/mail-worker.service.js';
import { UsersService } from '../src/users/users.service.js';
import { createMailWorkerFixture, deferred, type MailWorkerFixture } from './support/mail-worker-fixture.js';

describe('durable mail dispatch, leasing and reset transactions', () => {
  let fixture: MailWorkerFixture;
  beforeAll(async () => { fixture = await createMailWorkerFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(async () => { await fixture.stopWorkers(); });
  afterAll(async () => { await fixture?.close(); });

  async function seedJob(patch: Partial<MailJob> = {}, payload: unknown = { to: 'recipient@example.test', subject: 'Synthetic message', text: 'Synthetic queue contents' }) {
    const id = randomUUID(); const now = new Date();
    const job: MailJob = {
      _id: id, eventId: id, type: 'security_notification', payload: fixture.keys.seal(payload, `mail:${id}`),
      status: 'pending', attempts: 0, nextAttemptAt: now, createdAt: now, purgeAt: new Date(Date.now() + 86400000), ...patch,
    };
    await fixture.database.collection('mail_outbox').insertOne(job);
    return job;
  }
  function stored(job: MailJob) { return fixture.database.collection('mail_outbox').findOne({ _id: job._id }); }
  async function databaseTime(): Promise<number> {
    const hello = await fixture.connection.db!.admin().command({ hello: 1 });
    if (!(hello.localTime instanceof Date)) throw new Error('The test database clock is unavailable.');
    return hello.localTime.getTime();
  }
  async function worker() {
    const entry = fixture.createWorker(); expect(await entry.worker.start()).toBe(true);
    expect(entry.polling.pending.map((poll) => poll.delay)).toEqual([0]);
    return entry;
  }
  async function seedUser(): Promise<User> {
    return fixture.database.transaction((session) => new UsersService(fixture.database).create({ email: `${randomUUID()}@example.test`, name: 'Synthetic mail account', roles: [], actor: 'operator:fixture' }, session));
  }
  async function maintenance() {
    const now = new Date();
    await fixture.connection.db!.collection<RestoreState>('system_state').insertOne({
      _id: RESTORE_STATE_ID, format: 1, version: 1, operationId: randomUUID(), status: 'invalidating',
      factorPolicy: 'reenroll', phase: 0, processed: {}, startedAt: now, updatedAt: now,
    });
  }
  async function makeDue(job: MailJob) {
    await fixture.database.collection('mail_outbox').updateOne({ _id: job._id }, { $set: { nextAttemptAt: new Date(Date.now() - 1000) } });
  }
  function beforeDispatch(worker: MailWorkerService, change: (job: MailJob) => Promise<void>) {
    const probe = worker as unknown as { dispatch(job: MailJob): Promise<void> };
    const dispatch = probe.dispatch.bind(worker);
    return vi.spyOn(probe, 'dispatch').mockImplementationOnce(async (job) => {
      await change(job);
      return dispatch(job);
    });
  }

  it('starts only one polling chain when start is invoked concurrently', async () => {
    const entry = fixture.createWorker();
    const starts = await Promise.allSettled([entry.worker.start(), entry.worker.start()]);
    expect(starts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const rejected = starts.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' ? rejected.reason.code : undefined).toBe('mail_worker_lifecycle');
    expect(entry.polling.pending.map((poll) => poll.delay)).toEqual([0]);
    await expect(entry.worker.start()).rejects.toMatchObject({ code: 'mail_worker_lifecycle' });
  });

  it('clears an idle poll and rejects restart after shutdown', async () => {
    const entry = await worker(); const timer = entry.polling.pending[0]!.timer;
    const cleared = vi.spyOn(globalThis, 'clearTimeout');
    await entry.worker.onModuleDestroy();
    expect(cleared).toHaveBeenCalledWith(timer); expect(fixture.transport.calls).toHaveLength(0);
    await expect(entry.worker.start()).rejects.toMatchObject({ code: 'mail_worker_lifecycle' });
  });

  it.each(['migration catalog', 'restore state'] as const)('drains a cancelled %s read before shutdown completes', async (stage) => {
    const job = await seedJob();
    const entry = fixture.createWorker();
    const prototype = Object.getPrototypeOf(fixture.database.collection('system_state')) as Collection<SystemState>;
    const entered = deferred();
    const release = deferred();
    let observed: AbortSignal | undefined;
    const hold = async (signal?: AbortSignal): Promise<never> => {
      observed = signal;
      entered.resolve();
      await release.promise;
      throw new Error('Interrupted fixture database read.');
    };
    const read = stage === 'migration catalog'
      ? vi.spyOn(prototype, 'indexes').mockImplementationOnce((options) => hold((options as Abortable | undefined)?.signal))
      : vi.spyOn(prototype, 'findOne').mockImplementationOnce((_filter, options) => hold(options?.signal));
    const starting = entry.worker.start();
    let stopped = false;
    let drain: Promise<void> | undefined;
    try {
      await Promise.race([entered.promise, starting.then(() => { throw new Error('Expected an in-flight startup read.'); })]);
      drain = entry.worker.onModuleDestroy().then(() => { stopped = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(observed?.aborted).toBe(true);
      expect(stopped).toBe(false);
    } finally {
      release.resolve();
      read.mockRestore();
      await Promise.allSettled([starting, drain]);
    }
    expect(await starting).toBe(false);
    expect(stopped).toBe(true);
    expect(entry.polling.pending).toHaveLength(0);
    expect(await stored(job)).toEqual(job);
    await expect(entry.worker.start()).rejects.toMatchObject({ code: 'mail_worker_lifecycle' });
  });

  it('rejects missing migrations, then permits startup once the original record is restored', async () => {
    const migration = await fixture.database.collection('migrations').findOne({ _id: MIGRATIONS[0]!.id });
    if (!migration) throw new Error('The fixture migration is missing.');
    const entry = fixture.createWorker();
    await fixture.database.collection('migrations').deleteOne({ _id: migration._id });
    try {
      await expect(entry.worker.start()).rejects.toMatchObject({ code: 'database_migrations_required' });
      expect(entry.polling.pending).toHaveLength(0); expect(fixture.transport.calls).toHaveLength(0);
    } finally { await fixture.database.collection('migrations').insertOne(migration); }
    await entry.worker.start(); expect(entry.polling.pending).toHaveLength(1);
  });

  it('rejects startup during restore maintenance without claiming jobs', async () => {
    const job = await seedJob(); await maintenance(); const entry = fixture.createWorker();
    await expect(entry.worker.start()).rejects.toMatchObject({ code: 'restore_reconciliation_required' });
    expect(entry.polling.pending).toHaveLength(0); expect(await stored(job)).toEqual(job); expect(fixture.transport.calls).toHaveLength(0);
  });

  it('sends one encrypted notification and acknowledges only its current lease', async () => {
    const job = await seedJob(); const entry = await worker();
    await entry.polling.runNext();
    expect(await stored(job)).toMatchObject({ status: 'sent', attempts: 1, eventId: job.eventId });
    expect((await stored(job))?.sentAt).toBeInstanceOf(Date); expect((await stored(job))?.leaseOwner).toBeUndefined();
    const sent = fixture.transport.calls[0]!;
    expect(fixture.transport.calls).toHaveLength(1);
    expect(sent.message.envelope.to).toEqual(['recipient@example.test']); expect(sent.message.text).toBe('Synthetic queue contents');
    expect(sent.options.idempotencyKey).toBe(job.eventId); expect(sent.options.attempt).toBe(1); expect(sent.options.signal).toBeInstanceOf(AbortSignal);
    expect(entry.polling.pending.map((poll) => poll.delay)).toEqual([1000]);
    await entry.polling.runNext(); expect(fixture.transport.calls).toHaveLength(1);
  });

  it.each(['future-retry', 'live-lease', 'expired-retention', 'sent', 'dead'] as const)('does not dispatch %s jobs', async (state) => {
    const patch: Partial<MailJob> = state === 'future-retry' ? { nextAttemptAt: new Date(Date.now() + 60000) }
      : state === 'live-lease' ? { status: 'processing', attempts: 1, leaseOwner: 'fixture-other', leaseUntil: new Date(Date.now() + 60000) }
      : state === 'expired-retention' ? { purgeAt: new Date(Date.now() - 60000) }
      : { status: state };
    const job = await seedJob(patch); const entry = await worker(); await entry.polling.runNext();
    expect(fixture.transport.calls).toHaveLength(0);
    // The real TTL monitor may remove an expired-retention row during this case.
    if (state !== 'expired-retention') expect(await stored(job)).toEqual(job);
  });

  it.each([1, 7, 8])('records attempt %s with durable backoff and no library-level retry', async (attempt) => {
    fixture.transport.handle = async () => { throw new Error('Synthetic SMTP secret-bearing failure'); };
    const job = await seedJob({ attempts: attempt - 1 }); const entry = await worker(); const before = await databaseTime();
    await entry.polling.runNext(); const result = (await stored(job))!;
    expect(result.status).toBe(attempt === 8 ? 'dead' : 'pending'); expect(result.attempts).toBe(attempt);
    const delay = Math.min(3600000, 10000 * 2 ** attempt);
    expect(result.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + delay);
    expect(result.nextAttemptAt.getTime()).toBeLessThanOrEqual(await databaseTime() + delay);
    expect(result.leaseOwner).toBeUndefined(); expect(result.leaseUntil).toBeUndefined();
    expect(fixture.transport.calls).toHaveLength(1); expect(fixture.transport.calls[0]!.options.attempt).toBe(1);
    expect(JSON.stringify(vi.mocked(Logger.prototype.warn).mock.calls)).not.toContain('secret-bearing');
    await entry.polling.runNext(); expect(fixture.transport.calls).toHaveLength(1);
  });

  it.each(['lease', 'retention', 'takeover'] as const)('skips SMTP when %s changes after claiming a notification', async (change) => {
    const job = await seedJob();
    const entry = await worker();
    const dispatch = beforeDispatch(entry.worker, async (claimed) => {
      const expired = new Date(Date.now() - 1000);
      const update = change === 'takeover' ? { $set: { leaseOwner: 'replacement' }, $inc: { attempts: 1 } }
        : { $set: change === 'lease' ? { leaseUntil: expired } : { purgeAt: expired } };
      const result = await fixture.database.collection('mail_outbox').updateOne({ _id: claimed._id }, update);
      expect(result.modifiedCount).toBe(1);
    });
    await entry.polling.runNext();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(fixture.transport.calls).toHaveLength(0);
    const current = await stored(job);
    if (change !== 'retention' || current) {
      expect(current).toMatchObject({ status: 'processing', attempts: change === 'takeover' ? 2 : 1 });
      expect(current?.sentAt).toBeUndefined();
    }
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
  });

  it('reports the overall SMTP timeout and retries the same event and Message-ID', async () => {
    const job = await seedJob(); const entry = await worker();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    const delivery = new AbortController();
    const clock = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 30000 ? delivery.signal : timeout(ms));
    fixture.transport.handle = async (_message, { signal }) => {
      expect(signal).toBe(delivery.signal);
      delivery.abort(new DOMException('Synthetic private delivery detail', 'TimeoutError'));
      signal.throwIfAborted();
      return {};
    };
    try { await entry.polling.runNext(); }
    finally { clock.mockRestore(); }
    expect(vi.mocked(Logger.prototype.warn).mock.calls).toEqual([['Mail job scheduled for retry (SMTP timeout).']]);
    expect(await stored(job)).toMatchObject({ status: 'pending', attempts: 1 });
    await makeDue(job);
    fixture.transport.handle = async () => ({}); await entry.polling.runNext();
    expect((await stored(job))?.status).toBe('sent'); expect((await stored(job))?.attempts).toBe(2);
    expect(fixture.transport.calls).toHaveLength(2);
    expect(fixture.transport.calls.map(({ options }) => options.idempotencyKey)).toEqual([job.eventId, job.eventId]);
    expect(fixture.transport.calls[0]!.message.messageId).toBe(fixture.transport.calls[1]!.message.messageId);
  });

  const privateReply = 'private SMTP detail';
  const recipientFailure = (code: number, enhancedCode?: string) => new MailRecipientsRejectedError([
    { address: 'fixture@example.test', code, enhancedCode, response: privateReply },
  ]);
  it.each([
    { diagnostic: 'SMTP RCPT TO 550', error: recipientFailure(550), permanent: true },
    { diagnostic: 'SMTP RCPT TO 450', error: recipientFailure(450), permanent: false },
    { diagnostic: 'SMTP RCPT TO 550 5.4.5', error: recipientFailure(550, '5.4.5'), permanent: false },
    { diagnostic: 'SMTP RCPT TO 550 5.7.26', error: recipientFailure(550, '5.7.26'), permanent: false },
    { diagnostic: 'SMTP MAIL FROM 552 5.3.4', error: new MailSmtpError('MAIL FROM', { code: 552, enhancedCode: '5.3.4', text: privateReply }), permanent: true },
    { diagnostic: 'SMTP MAIL FROM 550 5.7.1', error: new MailSmtpError('MAIL FROM', { code: 550, enhancedCode: '5.7.1', text: privateReply }), permanent: false },
    { diagnostic: 'SMTP AUTH 535', error: new MailSmtpError('AUTH', { code: 535, text: privateReply }), permanent: false },
    { diagnostic: 'SMTP reply 451', error: new MailSmtpError(privateReply, { code: 451, enhancedCode: privateReply, text: privateReply }), permanent: false },
    { diagnostic: 'SMTP connection', error: new MailConnectionError(privateReply, { permanent: false }), permanent: false },
    { diagnostic: 'SMTP timeout', error: new MailTimeoutError('greeting', 5000, privateReply), permanent: false },
  ])(
    'records the queue outcome and bounded diagnostic for $diagnostic', async ({ diagnostic, error, permanent }) => {
      const job = await seedJob();
      const entry = await worker();
      fixture.transport.handle = async () => { throw error; };
      await entry.polling.runNext();
      expect(await stored(job)).toMatchObject({ attempts: 1, status: permanent ? 'dead' : 'pending' });
      expect(fixture.transport.calls).toHaveLength(1);
      const outcome = permanent ? 'marked dead' : 'scheduled for retry';
      expect(vi.mocked(Logger.prototype.warn).mock.calls).toEqual([[`Mail job ${outcome} (${diagnostic}).`]]);
      if (permanent) {
        await makeDue(job);
        await entry.polling.runNext();
        expect((await stored(job))?.attempts).toBe(1);
      }
    },
  );

  it.each([
    { host: 'SMTP.GMAIL.COM.', enhancedCode: '5.7.27', status: 'pending' },
    { host: 'smtp-relay.gmail.com', enhancedCode: '5.7.30', status: 'pending' },
    { host: 'smtp.example.test', enhancedCode: '5.7.27', status: 'dead' },
    { host: 'smtp.gmail.com.example.test', enhancedCode: '5.7.30', status: 'dead' },
    { host: 'smtp.gmail.com', enhancedCode: '5.1.1', status: 'dead' },
  ])('handles DATA 550 $enhancedCode from $host as $status', async ({ host, enhancedCode, status }) => {
    const job = await seedJob();
    const entry = await worker();
    const get = fixture.settings.get.bind(fixture.settings);
    const settings = vi.spyOn(fixture.settings, 'get').mockImplementation((key) => key === 'KSSO_SMTP_HOST' ? host : get(key));
    try {
      fixture.transport.handle = async () => { throw new MailSmtpError('DATA', { code: 550, enhancedCode, text: privateReply }); };
      await entry.polling.runNext();
      expect(await stored(job)).toMatchObject({ attempts: 1, status });
    } finally { settings.mockRestore(); }
  });

  it.each([
    { type: 'security_notification', payload: { to: 'missing-domain', subject: 'Fixture mail', text: 'Fixture' } },
    { type: 'security_notification', payload: { to: ['first@example.test', 'second@example.test'], subject: 'Fixture', text: 'Private queue contents' } },
    { type: 'security_notification', payload: null },
    { type: 'password_reset_request', payload: { to: 'missing-domain', subject: '', text: '' } },
    { type: 'password_reset_request', payload: { to: 'a'.repeat(65) + '@example.test', subject: '', text: '' } },
    { type: 'password_reset_request', payload: { to: 'first@example.test', subject: '', text: 42 } },
  ])('marks a malformed $type dead before processing', async ({ type, payload }) => {
    const job = await seedJob({ type }, payload);
    const processReset = vi.spyOn(fixture.resets, 'process');
    const entry = await worker();
    await entry.polling.runNext();
    await entry.polling.runNext();
    const record = await stored(job);
    expect(record).toMatchObject({ status: 'dead', attempts: 1 });
    expect(record?.sentAt).toBeUndefined();
    expect(record?.leaseOwner).toBeUndefined();
    expect(processReset).not.toHaveBeenCalled();
    expect(fixture.transport.calls).toHaveLength(0);
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(0);
    expect(Logger.prototype.warn).toHaveBeenCalledWith('Mail job marked dead (invalid message).');
    expect(JSON.stringify(vi.mocked(Logger.prototype.warn).mock.calls)).not.toMatch(/example\.test|missing-domain|Private queue contents/);
  });

  it('retries an unreadable envelope and sends once its key is available', async () => {
    const job = await seedJob();
    const open = vi.spyOn(fixture.keys, 'open').mockImplementationOnce(() => { throw new Error('Protected data could not be authenticated.'); });
    const entry = await worker();
    try {
      await entry.polling.runNext();
      expect(await stored(job)).toMatchObject({ status: 'pending', attempts: 1 });
      expect(fixture.transport.calls).toHaveLength(0);
    } finally { open.mockRestore(); }
    await makeDue(job);
    await entry.polling.runNext();
    expect(await stored(job)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(fixture.transport.calls).toHaveLength(1);
  });

  it.each([false, true])('preserves the lease or sent state when the SMTP acknowledgement write committed=%s but raised an error', async (committed) => {
    const job = await seedJob();
    const first = await worker();
    const second = await worker();
    const jobs = fixture.database.collection('mail_outbox');
    const prototype = Object.getPrototypeOf(jobs) as Collection<MailJob>;
    const update = prototype.updateOne;
    const fault = vi.spyOn(prototype, 'updateOne').mockImplementation(async function (this: Collection<MailJob>, filter, changes, options) {
      if (this.namespace === jobs.namespace && filter._id === job._id && !Array.isArray(changes) && changes.$set?.status === 'sent') {
        if (committed) await update.call(this, filter, changes, options);
        throw new Error('Private database acknowledgement detail');
      }
      return update.call(this, filter, changes, options);
    });
    try { await first.polling.runNext(); } finally { fault.mockRestore(); }
    const after = await stored(job);
    expect(after).toMatchObject({ status: committed ? 'sent' : 'processing', attempts: 1 });
    if (committed) expect(after?.sentAt).toBeInstanceOf(Date);
    else expect(after?.leaseUntil?.getTime()).toBeGreaterThan(Date.now());
    expect(Logger.prototype.error).toHaveBeenCalledWith('SMTP accepted a message but its queue acknowledgement could not be confirmed.');
    expect(Logger.prototype.warn).not.toHaveBeenCalled();
    await second.polling.runNext();
    expect(fixture.transport.calls).toHaveLength(1);
    if (!committed) {
      await jobs.updateOne({ _id: job._id }, { $set: { leaseUntil: new Date(0) } });
      await second.polling.runNext();
      expect((await stored(job))?.status).toBe('sent');
      expect(fixture.transport.calls.map(({ options }) => options.idempotencyKey)).toEqual([job.eventId, job.eventId]);
    }
  });

  it('reclaims an expired lease and prevents a worker with a fast clock from taking the new claim', async () => {
    const job = await seedJob({ status: 'processing', attempts: 2, leaseOwner: 'fixture-crashed', leaseUntil: new Date(Date.now() - 1000) });
    const first = await worker(); const second = await worker(); const entered = deferred(); const release = deferred();
    fixture.transport.handle = async () => {
      if (fixture.transport.calls.length === 1) { entered.resolve(); await release.promise; }
      return {};
    };
    const sending = first.polling.runNext();
    try {
      await entered.promise;
      const ahead = await databaseTime() + 600000;
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(ahead);
      try { await second.polling.runNext(); } finally { vi.useRealTimers(); }
      expect(fixture.transport.calls).toHaveLength(1); expect((await stored(job))?.attempts).toBe(3);
      expect((await stored(job))?.leaseOwner).not.toBe('fixture-crashed');
    } finally { release.resolve(); await sending; }
    expect((await stored(job))?.status).toBe('sent');
  });

  it('delivers a new job when the producer clock is fast and the worker clock is slow', async () => {
    const entry = await worker();
    const now = await databaseTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now + 600000);
      await fixture.database.transaction(async (session) => {
        await fixture.outbox.notify('recipient@example.test', 'Account update', 'Fixture message.', session);
        return true;
      });
      const guard = await fixture.database.collection('system_state').findOne({ _id: 'mail-admission' });
      const job = await fixture.database.collection('mail_outbox').findOne({});
      if (!job || !guard) throw new Error('The fixture notification was not queued.');
      expect(job.createdAt).toEqual(guard.updatedAt);
      expect(job.nextAttemptAt).toEqual(guard.updatedAt);
      expect(job.purgeAt.getTime() - job.createdAt.getTime()).toBe(fixture.settings.get('KSSO_MAIL_RETENTION_DAYS') * 86400000);
      vi.setSystemTime(now - 600000);
      await entry.polling.runNext();
      expect(await stored(job)).toMatchObject({ status: 'sent', attempts: 1 });
      expect(fixture.transport.calls).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });

  it.each(['success', 'failure'] as const)('does not overwrite a replacement lease after an old attempt returns %s', async (outcome) => {
    const job = await seedJob(); const entry = await worker(); const newerDeadline = new Date(Date.now() + 60000);
    fixture.transport.handle = async () => {
      await fixture.database.collection('mail_outbox').updateOne({ _id: job._id }, { $set: { leaseOwner: 'fixture-new-owner', leaseUntil: newerDeadline }, $inc: { attempts: 1 } });
      if (outcome === 'failure') throw new Error('Synthetic old-attempt failure');
      return {};
    };
    await entry.polling.runNext();
    expect(await stored(job)).toMatchObject({ status: 'processing', attempts: 2, leaseOwner: 'fixture-new-owner', leaseUntil: newerDeadline });
    expect((await stored(job))?.sentAt).toBeUndefined();
    if (outcome === 'failure') expect(Logger.prototype.warn).toHaveBeenCalledWith('A mail attempt failed after its lease changed or expired; queue state was not changed.');
  });

  it('allows duplicate delivery after accepted mail loses its acknowledgement, without inventing exactly-once semantics', async () => {
    const job = await seedJob(); const first = await worker(); const second = await worker();
    fixture.transport.handle = async () => {
      await fixture.database.collection('mail_outbox').updateOne({ _id: job._id }, { $set: { leaseUntil: new Date(Date.now() - 1000) } });
      return {};
    };
    await first.polling.runNext(); expect((await stored(job))?.status).toBe('processing');
    fixture.transport.handle = async () => ({}); await second.polling.runNext();
    expect((await stored(job))?.status).toBe('sent'); expect((await stored(job))?.attempts).toBe(2);
    expect(fixture.transport.calls).toHaveLength(2);
    expect(fixture.transport.calls[0]!.message.messageId).toBe(fixture.transport.calls[1]!.message.messageId);
  });

  it('cleans at most 100 exhausted jobs per tick and preserves a live final attempt', async () => {
    for (let index = 0; index < 101; index++) await seedJob({ attempts: 8, status: index % 2 ? 'processing' : 'pending', leaseOwner: 'fixture-crashed', leaseUntil: new Date(Date.now() - 1000) });
    const live = await seedJob({ attempts: 8, status: 'processing', leaseOwner: 'fixture-live', leaseUntil: new Date(Date.now() + 60000) });
    const entry = await worker(); await entry.polling.runNext();
    expect(await fixture.database.collection('mail_outbox').countDocuments({ status: 'dead' })).toBe(100);
    expect(await stored(live)).toEqual(live); expect(fixture.transport.calls).toHaveLength(0);
    await entry.polling.runNext(); expect(await fixture.database.collection('mail_outbox').countDocuments({ status: 'dead' })).toBe(101);
    expect(await stored(live)).toEqual(live);
  });

  it('stops claiming jobs during maintenance and resumes only after the gate is removed', async () => {
    const job = await seedJob(); const entry = await worker(); await maintenance();
    await entry.polling.runNext(); expect(await stored(job)).toEqual(job); expect(fixture.transport.calls).toHaveLength(0);
    expect(Logger.prototype.error).toHaveBeenCalledWith('Mail queue processing failed.');
    await fixture.database.collection('system_state').deleteOne({ _id: RESTORE_STATE_ID });
    await entry.polling.runNext(); expect((await stored(job))?.status).toBe('sent');
  });

  it.each(['security_notification', 'password_reset_request'])('stops a claimed %s when restore starts before dispatch', async (type) => {
    const user = await seedUser();
    const job = await seedJob({ type }, { to: user.email, subject: 'Fixture', text: 'Fixture' });
    const entry = await worker();
    const dispatch = beforeDispatch(entry.worker, maintenance);
    await entry.polling.runNext();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(await stored(job)).toMatchObject({ status: 'processing', attempts: 1 });
    expect(Logger.prototype.error).toHaveBeenCalledWith('Mail queue processing failed.');
    expect(fixture.transport.calls).toHaveLength(0);
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(0);
  });

  it('leaves a due job for the next worker when shutdown begins during queue cleanup', async () => {
    const job = await seedJob();
    const exhausted = await seedJob({ attempts: 8 });
    const entry = await worker();
    const prototype = Object.getPrototypeOf(fixture.database.collection('mail_outbox')) as Collection<MailJob>;
    const update = prototype.updateMany;
    let drain: Promise<void> | undefined;
    const cleanup = vi.spyOn(prototype, 'updateMany').mockImplementationOnce(async function (this: Collection<MailJob>, ...args) {
      drain = entry.worker.onModuleDestroy();
      return update.apply(this, args);
    });
    try {
      await entry.polling.runNext();
      expect(cleanup).toHaveBeenCalledOnce();
      await drain;
    } finally { cleanup.mockRestore(); }
    expect((await stored(exhausted))?.status).toBe('dead');
    expect(await stored(job)).toEqual(job);
    expect(fixture.transport.calls).toHaveLength(0);
    expect(entry.polling.pending).toHaveLength(0);
    const replacement = await worker();
    await replacement.polling.runNext();
    expect(await stored(job)).toMatchObject({ status: 'sent', attempts: 1 });
  });

  it.each(['system_state', 'mail_outbox'] as const)('cancels the pre-claim read on %s during shutdown', async (collection) => {
    const job = await seedJob();
    const exhausted = await seedJob({ attempts: 8 });
    const entry = await worker();
    const prototype = Object.getPrototypeOf(fixture.database.collection('mail_outbox')) as Collection<MailJob>;
    const originalFind = prototype.find;
    const reading = deferred();
    const release = deferred();
    let signal: AbortSignal | undefined;
    const find = vi.spyOn(prototype, 'find').mockImplementation(function (this: Collection<MailJob>, filter, options) {
      const cursor = originalFind.call(this, filter, options);
      if (this.collectionName === collection) {
        signal = options?.signal;
        const read = collection === 'system_state' ? 'next' : 'toArray';
        vi.spyOn(cursor, read).mockImplementationOnce(async () => {
          reading.resolve();
          await release.promise;
          signal?.throwIfAborted();
          throw new Error('Expected the worker to cancel its pending read.');
        });
      }
      return cursor;
    });
    const poll = entry.polling.runNext();
    let drain: Promise<void> | undefined;
    try {
      await Promise.race([reading.promise, poll.then(() => { throw new Error('Expected a pending poll read.'); })]);
      drain = entry.worker.onModuleDestroy();
      expect(signal?.aborted).toBe(true);
    } finally {
      release.resolve();
      await Promise.all([poll, drain]);
      find.mockRestore();
    }
    expect(entry.polling.pending).toHaveLength(0);
    expect(fixture.transport.calls).toHaveLength(0);
    expect(Logger.prototype.error).not.toHaveBeenCalled();
    expect(await stored(job)).toEqual(job);
    expect(await stored(exhausted)).toEqual(exhausted);
  });

  it('drains an in-flight send before shutdown resolves and schedules no next poll', async () => {
    const job = await seedJob(); const entry = await worker(); const entered = deferred(); const release = deferred();
    fixture.transport.handle = async () => { entered.resolve(); await release.promise; return {}; };
    const sending = entry.polling.runNext(); let stopped = false;
    try {
      await entered.promise;
      const shutdown = entry.worker.onModuleDestroy().then(() => { stopped = true; });
      await Promise.resolve(); expect(stopped).toBe(false);
      release.resolve(); await shutdown;
      expect(stopped).toBe(true); expect(entry.polling.pending).toHaveLength(0);
      expect((await stored(job))?.status).toBe('sent');
    } finally { release.resolve(); await sending; }
  });

  it('finishes a claimed password reset during shutdown and leaves its email for a replacement worker', async () => {
    const user = await seedUser();
    const source = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' });
    const entry = await worker();
    let drain: Promise<void> | undefined;
    const dispatch = beforeDispatch(entry.worker, async () => { drain = entry.worker.onModuleDestroy(); });
    try {
      await entry.polling.runNext();
      expect(dispatch).toHaveBeenCalledOnce();
      await drain;
    } finally { dispatch.mockRestore(); }
    expect(await stored(source)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(entry.polling.pending).toHaveLength(0);
    expect(fixture.transport.calls).toHaveLength(0);
    const mail = await fixture.database.collection('mail_outbox').findOne({ type: 'password_reset' });
    expect(mail).toMatchObject({ status: 'pending', attempts: 0 });
    const replacement = await worker();
    await replacement.polling.runNext();
    expect(await stored(mail!)).toMatchObject({ status: 'sent', attempts: 1 });
    expect(fixture.transport.calls).toHaveLength(1);
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id, purpose: 'password_reset' })).toBe(1);
    expect(await fixture.database.collection('audit_events').countDocuments({ target: user._id, action: 'account.password_reset_requested' })).toBe(1);
  });

  it('acknowledges a reset request with its token, email and audit in one transaction', async () => {
    const user = await seedUser();
    const job = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' }); const entry = await worker();
    await entry.polling.runNext();
    expect((await stored(job))?.status).toBe('sent'); expect(fixture.transport.calls).toHaveLength(0);
    const token = await fixture.database.collection('action_tokens').findOne({ userId: user._id, purpose: 'password_reset' });
    const mail = await fixture.database.collection('mail_outbox').findOne({ type: 'password_reset' });
    expect(token).not.toBeNull(); expect(mail?.status).toBe('pending');
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested', actor: 'anonymous', target: user._id })).toBe(1);
    expect(await fixture.database.collection('users').findOne({ _id: user._id })).toMatchObject({ credentialVersion: 1, sessionVersion: 1, actionTokenVersion: 1 });
    await entry.polling.runNext(); expect((await stored(mail!))?.status).toBe('sent'); expect(fixture.transport.calls).toHaveLength(1);
    const link = new URL(fixture.transport.calls[0]!.message.text!.match(/https:\/\/\S+/)![0]);
    expect(link.origin).toBe(fixture.settings.origin); expect(link.pathname).toBe('/reset-password');
    expect(fixture.keys.digest('action', link.searchParams.get('token')!)).toBe(token!.digest);
    await entry.polling.runNext(); expect(fixture.transport.calls).toHaveLength(1);
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id })).toBe(1);
  });

  it('keeps one current reset link when two workers process the same verified address', async () => {
    const user = await seedUser();
    const payload = { to: user.email, subject: '', text: '' };
    const firstJob = await seedJob({ type: 'password_reset_request', nextAttemptAt: new Date(0) }, payload);
    const secondJob = await seedJob({ type: 'password_reset_request', nextAttemptAt: new Date(1) }, payload);
    const first = await worker();
    const second = await worker();
    const entered = deferred();
    const resume = deferred();
    const issue = fixture.resets.issueForAccount.bind(fixture.resets);
    const hook = vi.spyOn(fixture.resets, 'issueForAccount').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      await issue(...args);
    });
    const tokens = fixture.database.collection('action_tokens');
    const account = { userId: user._id, purpose: 'password_reset' as const };
    const firstPoll = first.polling.runNext();
    try {
      await Promise.race([entered.promise, firstPoll.then(() => { throw new Error('First worker finished before reading the reset account.'); })]);
      await second.polling.runNext();
      expect((await stored(secondJob))?.status).toBe('sent');
      const peerToken = await tokens.findOne({ ...account, consumedAt: { $exists: false } });
      if (!peerToken) throw new Error('Second worker did not issue its reset token.');
      resume.resolve();
      await firstPoll;
      expect((await stored(firstJob))?.status).toBe('sent');
      expect((await tokens.findOne({ _id: peerToken._id }))?.consumedAt).toBeInstanceOf(Date);
      expect(await tokens.countDocuments(account)).toBe(2);
      expect(await tokens.countDocuments({ ...account, consumedAt: { $exists: false } })).toBe(1);
      expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(2);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested', target: user._id })).toBe(2);
      expect(fixture.transport.calls).toHaveLength(0);
    } finally { resume.resolve(); await firstPoll; hook.mockRestore(); }
  });

  it.each(['unknown', 'suspended', 'unverified', 'non_date_verification'] as const)('acknowledges an ineligible %s reset request without issuing a token or mail', async (kind) => {
    const user = kind === 'unknown' ? undefined : await seedUser();
    if (user && kind === 'suspended') await fixture.database.collection('users').updateOne({ _id: user._id }, { $set: { status: 'suspended' } });
    if (user && kind === 'unverified') await fixture.database.collection('users').updateOne({ _id: user._id }, { $unset: { emailVerifiedAt: '' } });
    if (user && kind === 'non_date_verification') {
      const accounts = fixture.database.connection.db!.collection<{ _id: string; emailVerifiedAt: string }>('users');
      await accounts.updateOne({ _id: user._id }, { $set: { emailVerifiedAt: 'unverified' } });
    }
    const job = await seedJob({ type: 'password_reset_request' }, { to: user?.email ?? 'unknown@example.test', subject: '', text: '' }); const entry = await worker();
    await entry.polling.runNext(); expect((await stored(job))?.status).toBe('sent');
    expect(await fixture.database.collection('action_tokens').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(0);
    expect(fixture.transport.calls).toHaveLength(0);
  });

  it.each(['audit', 'enqueue'] as const)('rolls back source acknowledgement and reset issuance on %s failure, then retries once', async (effect) => {
    const user = await seedUser();
    await fixture.database.transaction((session) => fixture.actions.issue(user, 'password_reset', session));
    const prior = (await fixture.database.collection('action_tokens').findOne({ userId: user._id }))!;
    const job = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' }); const entry = await worker();
    const failure = effect === 'audit' ? vi.spyOn(fixture.audit, 'record').mockRejectedValue(new Error('Synthetic reset audit failure'))
      : vi.spyOn(fixture.outbox, 'action').mockRejectedValue(new Error('Synthetic reset enqueue failure'));
    try {
      await entry.polling.runNext(); expect((await stored(job))?.status).toBe('pending'); expect((await stored(job))?.sentAt).toBeUndefined();
      expect(await fixture.database.collection('action_tokens').find({ userId: user._id }).toArray()).toEqual([prior]);
      expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
      expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested' })).toBe(0);
      expect((await fixture.database.collection('users').findOne({ _id: user._id }))?.actionTokenVersion).toBe(1);
    } finally { failure.mockRestore(); }
    await makeDue(job); await entry.polling.runNext();
    expect((await stored(job))?.status).toBe('sent'); expect((await stored(job))?.attempts).toBe(2);
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id, consumedAt: { $exists: false } })).toBe(1);
    expect((await fixture.database.collection('action_tokens').findOne({ _id: prior._id }))?.consumedAt).toBeInstanceOf(Date);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(1);
    expect(fixture.transport.calls).toHaveLength(0);
  });

  it.each(['leaseUntil', 'purgeAt'] as const)('rolls back reset effects if %s expires before acknowledgement', async (deadline) => {
    const user = await seedUser();
    const job = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' });
    const entry = await worker();
    const process = fixture.resets.process.bind(fixture.resets);
    let expired = false;
    vi.spyOn(fixture.resets, 'process').mockImplementationOnce(async (email, session) => {
      await process(email, session);
      const changed = await fixture.database.collection('mail_outbox').updateOne({ _id: job._id }, { $set: { [deadline]: new Date(0) } }, { session });
      expired = changed.modifiedCount === 1;
    });
    await entry.polling.runNext();
    expect(expired).toBe(true);
    expect(await stored(job)).toMatchObject({ status: 'pending', attempts: 1, purgeAt: job.purgeAt });
    expect((await stored(job))?.sentAt).toBeUndefined();
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested' })).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(0);
  });

  it.each(['leaseUntil', 'purgeAt'] as const)('preserves the existing reset link when %s is reached after acknowledgement and before commit', async (field) => {
    const user = await seedUser();
    const previous = await fixture.database.transaction((session) => fixture.actions.issue(user, 'password_reset', session));
    const job = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' });
    const jobs = fixture.database.collection('mail_outbox');
    const entry = await worker();
    let deadline: Date;
    beforeDispatch(entry.worker, async () => {
      deadline = new Date(await databaseTime() + 5000);
      await jobs.updateOne({ _id: job._id }, { $set: { [field]: deadline } });
    });
    const primaryTime = fixture.database.primaryTime.bind(fixture.database);
    let checkedAcknowledgement = false;
    const clock = vi.spyOn(fixture.database, 'primaryTime').mockImplementation(async (session) => {
      if (session && await jobs.findOne({ _id: job._id, status: 'sent', sentAt: { $exists: true } }, { session, projection: { _id: 1 } })) {
        checkedAcknowledgement = true;
        const remaining = deadline.getTime() - await databaseTime();
        if (remaining > 0) await delay(remaining + 1);
      }
      return primaryTime(session);
    });
    try { await entry.polling.runNext(); } finally { clock.mockRestore(); }
    expect(checkedAcknowledgement).toBe(true);
    const source = await stored(job);
    // The TTL monitor may already have removed a retention-expired source.
    if (field === 'leaseUntil' || source) expect(source).toMatchObject({ status: 'processing', attempts: 1 });
    expect(source?.sentAt).toBeUndefined();
    expect(await fixture.actions.find(previous, 'password_reset')).toMatchObject({ userId: user._id });
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id })).toBe(1);
    expect(await jobs.countDocuments({ type: 'password_reset' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'account.password_reset_requested' })).toBe(0);
    expect(fixture.transport.calls).toHaveLength(0);
    const replacement = await worker();
    await replacement.polling.runNext();
    if (field === 'leaseUntil') {
      expect(await stored(job)).toMatchObject({ status: 'sent', attempts: 2 });
      expect(await jobs.countDocuments({ type: 'password_reset' })).toBe(1);
      await expect(fixture.actions.find(previous, 'password_reset')).rejects.toMatchObject({ code: 'invalid_action' });
    } else {
      expect(await jobs.countDocuments({ type: 'password_reset' })).toBe(0);
      expect(await fixture.actions.find(previous, 'password_reset')).toMatchObject({ userId: user._id });
    }
  });

  it('retries the entire account transaction after a first-insert collision on the queue guard', async () => {
    const user = await seedUser();
    const states = fixture.database.collection('system_state');
    const prototype = Object.getPrototypeOf(states) as Collection<SystemState>;
    const fault = vi.spyOn(prototype, 'findOneAndUpdate').mockRejectedValueOnce(
      new MongoServerError({ message: 'Fixture guard collision', code: 11000, keyValue: { _id: 'mail-admission' } }),
    );
    let runs = 0;
    try {
      await fixture.database.transaction(async (session) => {
        runs++;
        await fixture.database.collection('users').updateOne({ _id: user._id }, { $inc: { writeVersion: 1 } }, { session });
        await fixture.outbox.notify(user.email, 'Synthetic change', 'Fixture notification.', session);
        return true;
      });
      expect(fault.mock.calls[0]?.[0]).toEqual({ _id: 'mail-admission' });
    } finally { fault.mockRestore(); }
    expect(runs).toBeGreaterThanOrEqual(2);
    expect((await fixture.database.collection('users').findOne({ _id: user._id }))?.writeVersion).toBe(1);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(1);
    expect((await states.findOne({ _id: 'mail-admission' }))?.version).toBe(1);
  });

  it('serializes concurrent queue admission and rolls back a dependent account mutation at capacity', async () => {
    const user = await seedUser();
    // Leave one queue slot and let the two transactions race to create the first guard.
    await seedJob(); await seedJob();
    const attempts = await Promise.allSettled([1, 2].map((number) => fixture.database.transaction(async (session) => {
      await fixture.outbox.notify(user.email, `Competing ${number}`, 'Synthetic capacity request', session);
      return true;
    })));
    expect(attempts.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const failed = attempts.find((result) => result.status === 'rejected');
    expect(failed?.status === 'rejected' ? failed.reason.code : undefined).toBe('mail_queue_full');
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(3);
    await expect(fixture.database.transaction(async (session) => {
      await fixture.database.collection('users').updateOne({ _id: user._id }, { $set: { name: 'Must roll back' } }, { session });
      await fixture.outbox.notify(user.email, 'Required notification', 'Synthetic content', session); return true;
    })).rejects.toMatchObject({ code: 'mail_queue_full' });
    expect((await fixture.database.collection('users').findOne({ _id: user._id }))?.name).toBe(user.name);
  });

  it('uses the reset source job slot for its replacement email when the queue is full', async () => {
    const user = await seedUser();
    const job = await seedJob({ type: 'password_reset_request' }, { to: user.email, subject: '', text: '' });
    await seedJob({ nextAttemptAt: new Date(Date.now() + 60000) }); await seedJob({ nextAttemptAt: new Date(Date.now() + 60000) });
    const entry = await worker(); await entry.polling.runNext();
    expect((await stored(job))?.status).toBe('sent');
    expect(await fixture.database.collection('mail_outbox').countDocuments({ status: 'pending' })).toBe(3);
    expect(await fixture.database.collection('mail_outbox').countDocuments({ type: 'password_reset' })).toBe(1);
    expect(await fixture.database.collection('action_tokens').countDocuments({ userId: user._id })).toBe(1);
  });
});

describe('mail worker explicit enablement', () => {
  let fixture: MailWorkerFixture;
  beforeAll(async () => { fixture = await createMailWorkerFixture({ enabled: false }); });
  afterAll(async () => { await fixture?.close(); });

  it('refuses to schedule or send with the worker disabled', async () => {
    const entry = fixture.createWorker();
    await expect(entry.worker.start()).rejects.toMatchObject({ code: 'mail_worker_disabled' });
    expect(entry.polling.pending).toHaveLength(0);
    expect(fixture.transport.calls).toHaveLength(0);
  });
});
