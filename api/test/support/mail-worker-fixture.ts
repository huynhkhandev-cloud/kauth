import 'reflect-metadata';
import { Mailer, MailModule, MailTransport, type MailMessage, type MailTransportResult, type MailTransportSendOptions } from '@nestjs/mail';
import { Test, type TestingModule } from '@nestjs/testing';
import { vi } from 'vitest';
import { AuditService } from '../../src/audit/audit.service.js';
import { ActionTokensService } from '../../src/credentials/action-tokens.service.js';
import { ResetRequestsService } from '../../src/credentials/reset-requests.service.js';
import { MetricsService } from '../../src/health/metrics.service.js';
import { OutboxService } from '../../src/mail/mail.service.js';
import { MailWorkerService } from '../../src/mail/mail-worker.service.js';
import { SecurityContext } from '../../src/security/security-context.js';
import { createDatabaseFixture } from './database-fixture.js';
import { createKeyFixture, type KeyFixture } from './key-fixture.js';

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** The real Mailer validates messages and invokes this non-network transport. */
export class ControlledMailTransport extends MailTransport {
  readonly calls: Array<{ message: MailMessage; options: MailTransportSendOptions }> = [];
  handle: (message: MailMessage, options: MailTransportSendOptions) => Promise<MailTransportResult> = async () => ({});
  async send(message: MailMessage, options: MailTransportSendOptions): Promise<MailTransportResult> {
    this.calls.push({ message, options });
    return this.handle(message, options);
  }
}

interface PollingInternals { schedule(delay: number): void; inFlight?: Promise<void> }

/**
 * Capture only this worker's synchronous timer registration. MongoDB timers and
 * Date remain real. Running a captured callback executes production tick/catch/
 * finally/drain behavior, without waiting for an autonomous background poll.
 * The narrow private-method probe is test instrumentation, not a worker API.
 */
function manualPolling(worker: MailWorkerService) {
  const probe = worker as unknown as PollingInternals;
  const original = probe.schedule.bind(worker);
  const nativeSet = globalThis.setTimeout;
  const nativeClear = globalThis.clearTimeout;
  const pending: Array<{ callback: () => void; timer: ReturnType<typeof setTimeout>; delay: number }> = [];
  const registration = vi.spyOn(probe, 'schedule').mockImplementation((delay) => {
    const capture = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, _delay, ...args) => {
      if (typeof callback !== 'function') throw new Error('The worker scheduled an invalid callback.');
      const timer = nativeSet(() => undefined, 2147483647);
      timer.unref();
      pending.push({ callback: () => { Reflect.apply(callback, undefined, args); }, timer, delay });
      return timer;
    });
    try { original(delay); } finally { capture.mockRestore(); }
  });
  return {
    pending,
    runNext(): Promise<void> {
      const next = pending.shift();
      if (!next) throw new Error('No worker poll is scheduled.');
      nativeClear(next.timer);
      next.callback();
      if (!probe.inFlight) throw new Error('The worker did not track its scheduled tick.');
      return probe.inFlight;
    },
    clear() { for (const next of pending.splice(0)) nativeClear(next.timer); registration.mockRestore(); },
  };
}

/** Opens only the explicitly owned test database; no SMTP, HTTP or AppModule. */
export async function createMailWorkerFixture(options: { enabled?: boolean; queueMax?: number } = {}) {
  const fixture = await createDatabaseFixture();
  let keyFixture: KeyFixture | undefined;
  let mailModule: TestingModule | undefined;
  const workers: Array<{ worker: MailWorkerService; polling: ReturnType<typeof manualPolling> }> = [];
  let closed = false;
  async function stopWorkers() {
    try { await Promise.all(workers.map(({ worker }) => worker.onModuleDestroy())); }
    finally { for (const { polling } of workers.splice(0)) polling.clear(); }
  }
  async function close() {
    if (closed) return;
    closed = true;
    let failed = false;
    try { await stopWorkers(); } catch { failed = true; }
    try { await mailModule?.close(); } catch { failed = true; }
    try { await fixture.close(); } catch { failed = true; }
    try { keyFixture?.close(); } catch { failed = true; }
    if (failed) throw new Error('Mail fixture cleanup failed; inspect only the owned test resources.');
  }
  try {
    keyFixture = createKeyFixture({ mailWorker: options.enabled ?? true, mailQueueMax: options.queueMax ?? 3 });
    const { settings, keys } = keyFixture;
    const transport = new ControlledMailTransport();
    mailModule = await Test.createTestingModule({ imports: [MailModule.forRoot({ from: 'fixture@example.test', retry: false, transport })] }).compile();
    await mailModule.init();
    const mailer = mailModule.get(Mailer);
    const { database } = fixture;
    const audit = new AuditService(database, settings, new SecurityContext(), new MetricsService());
    const actions = new ActionTokensService(database, keys);
    const outbox = new OutboxService(database, keys, settings);
    const resets = new ResetRequestsService(database, actions, outbox, audit);
    function createWorker() {
      const worker = new MailWorkerService(database, keys, settings, resets, mailer);
      const polling = manualPolling(worker);
      const entry = { worker, polling };
      workers.push(entry);
      return entry;
    }
    async function reset() {
      await stopWorkers(); await fixture.reset(); transport.calls.splice(0); transport.handle = async () => ({});
    }
    return { ...fixture, database, keys, settings, transport, mailer, audit, actions, outbox, resets, createWorker, reset, stopWorkers, close };
  } catch {
    try { await close(); } catch { /* Preserve redacted setup failure. */ }
    throw new Error('Isolated mail fixture setup failed. No application configuration or SMTP transport was loaded.');
  }
}

export type MailWorkerFixture = Awaited<ReturnType<typeof createMailWorkerFixture>>;
