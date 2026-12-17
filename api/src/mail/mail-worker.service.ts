import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { MailConnectionError, Mailer, MailMessageError, MailSmtpError, MailTimeoutError } from '@nestjs/mail';
import { randomUUID } from 'node:crypto';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { ResetRequestsService } from '../credentials/reset-requests.service.js';
import { mailPayloadSchema, type MailPayload } from './mail.service.js';
import { assertRuntimeAvailable } from '../database/restore-state.js';
import { assertMigrated } from '../database/migrations.js';
import { StartupError } from '../common/startup-error.js';
import type { Filter } from 'mongodb';
import type { MailJob } from '../database/entities.js';

// MongoDB decides when a claim or a retry is due, whichever worker polls it.
const expiredLease: Filter<MailJob> = {
  status: 'processing', leaseUntil: { $type: 'date' }, $expr: { $lte: ['$leaseUntil', '$$NOW'] },
};

const smtpCommands = new Set(['greeting', 'EHLO', 'HELO', 'STARTTLS', 'AUTH', 'MAIL FROM', 'RCPT TO', 'DATA']);

function mailFailureDiagnostic(error: unknown): string {
  if (error instanceof MailMessageError) return 'invalid message';
  if (error instanceof MailTimeoutError) return 'SMTP timeout';
  if (error instanceof MailConnectionError) return 'SMTP connection';
  if (!(error instanceof MailSmtpError)) return 'job processing';
  // The server reply text and the library error message can both contain mailbox addresses.
  const command = smtpCommands.has(error.command) ? error.command : 'reply';
  const code = Number.isInteger(error.code) && error.code >= 400 && error.code <= 599 ? error.code : undefined;
  const enhanced = error.enhancedCode?.match(/^[245]\.\d{1,3}\.\d{1,3}$/u)?.[0];
  return ['SMTP', command, code, enhanced].filter((part) => part !== undefined).join(' ');
}

function isPermanentMessageFailure(error: unknown, relayHost: string): boolean {
  if (error instanceof MailMessageError) return true;
  if (!(error instanceof MailSmtpError) || !error.permanent) return false;
  // RFC 4954 allows a relay to require sender authentication at RCPT TO or DATA.
  if (error.code === 530) return false;
  if (error.code === 550) {
    // Sending quota or failed domain authentication can be corrected before a queued retry.
    if (error.enhancedCode === '5.4.5' || error.enhancedCode === '5.7.26') return false;
    // Google uses these replies for SPF and DKIM. Other relays can assign different meanings.
    if ((error.enhancedCode === '5.7.27' || error.enhancedCode === '5.7.30')
      && /^smtp(?:-relay)?\.gmail\.com\.?$/i.test(relayHost)) return false;
  }
  // A negative DATA reply is definitive. Connection loss after DATA has an unknown outcome.
  return error.command === 'RCPT TO' || error.command === 'DATA' ||
    (error.command === 'MAIL FROM' && error.enhancedCode === '5.3.4');
}

@Injectable()
export class MailWorkerService implements OnModuleDestroy {
  private readonly owner = randomUUID();
  private readonly logger = new Logger(MailWorkerService.name);
  private timer?: ReturnType<typeof setTimeout>;
  private readonly shutdown = new AbortController();
  private startup?: Promise<void>;
  private inFlight?: Promise<void>;
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings, private readonly resets: ResetRequestsService, private readonly mailer: Mailer) {}

  /** False when shutdown cancels initialization before this worker can accept jobs. */
  async start(): Promise<boolean> {
    const { signal } = this.shutdown;
    if (this.startup || signal.aborted) throw new StartupError('mail_worker_lifecycle', 'The worker cannot start twice or during shutdown.');
    if (!this.settings.get('KSSO_MAIL_WORKER')) throw new StartupError('mail_worker_disabled', 'Enable KSSO_MAIL_WORKER explicitly after reviewing SMTP configuration and queued messages.');
    this.startup = this.checkDatabase(signal);
    try {
      await this.startup;
    } catch (error) {
      this.startup = undefined;
      if (!signal.aborted) throw error;
    }
    if (signal.aborted) return false;
    this.schedule(0);
    return true;
  }

  private async checkDatabase(signal: AbortSignal): Promise<void> {
    const db = this.db.connection.db!;
    await assertMigrated(db, signal);
    signal.throwIfAborted();
    await assertRuntimeAvailable(db, undefined, signal);
  }
  private schedule(delay: number): void {
    if (this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.inFlight = this.tick().catch((error: unknown) => {
        const { signal } = this.shutdown;
        if (signal.aborted && error === signal.reason) return;
        this.logger.error('Mail queue processing failed.');
      }).finally(() => this.schedule(1000));
    }, delay);
    // The dedicated worker owns this referenced timer even when there are no queued jobs.
  }

  private async tick(): Promise<void> {
    const { signal } = this.shutdown;
    await assertRuntimeAvailable(this.db.connection.db!, undefined, signal);
    if (signal.aborted) return;
    // A crash on the last attempt must not leave an unreclaimable processing row forever.
    const exhausted: Filter<MailJob> = { ...retained, attempts: { $gte: 8 }, $or: [{ status: 'pending' }, expiredLease] };
    const stale = await this.db.collection('mail_outbox').find(exhausted, { projection: { _id: 1 }, signal }).limit(100).toArray();
    if (signal.aborted) return;
    if (stale.length) await this.db.collection('mail_outbox').updateMany({ ...exhausted, _id: { $in: stale.map((job) => job._id) } }, { $set: { status: 'dead' }, $unset: { leaseOwner: '', leaseUntil: '' } });
    // Once a claim is submitted its outcome may already be durable. Drain it through dispatch.
    if (signal.aborted) return;
    const job = await this.db.collection('mail_outbox').findOneAndUpdate({
      ...retained, attempts: { $lt: 8 },
      $or: [{ status: 'pending', nextAttemptAt: { $type: 'date' }, $expr: { $lte: ['$nextAttemptAt', '$$NOW'] } }, expiredLease],
    }, [{ $set: {
      status: 'processing', leaseOwner: this.owner, leaseUntil: { $add: ['$$NOW', 120000] }, attempts: { $add: ['$attempts', 1] },
    } }], { sort: { nextAttemptAt: 1 }, returnDocument: 'after' });
    if (!job) return;
    try {
      await this.dispatch(job);
    } catch (error) {
      if (error instanceof StartupError) throw error;
      const dead = job.attempts >= 8 || isPermanentMessageFailure(error, this.settings.get('KSSO_SMTP_HOST'));
      const delay = Math.min(3600000, 10000 * 2 ** job.attempts);
      const recorded = await this.db.collection('mail_outbox').updateOne(this.liveClaim(job), [
        { $set: { status: dead ? 'dead' : 'pending', nextAttemptAt: { $add: ['$$NOW', delay] } } },
        { $unset: ['leaseOwner', 'leaseUntil'] },
      ]);
      if (!recorded.modifiedCount) {
        this.logger.warn('A mail attempt failed after its lease changed or expired; queue state was not changed.');
        return;
      }
      const outcome = dead ? 'marked dead' : 'scheduled for retry';
      this.logger.warn(`Mail job ${outcome} (${mailFailureDiagnostic(error)}).`);
    }
  }

  private liveClaim(job: MailJob): Filter<MailJob> {
    return {
      _id: job._id, status: 'processing', leaseOwner: this.owner, attempts: job.attempts,
      leaseUntil: { $type: 'date' }, purgeAt: { $type: 'date' },
      $expr: { $and: [{ $gt: ['$leaseUntil', '$$NOW'] }, { $gt: ['$purgeAt', '$$NOW'] }] },
    };
  }

  private readPayload(job: MailJob): MailPayload {
    const decoded = this.keys.open<unknown>(job.payload, `mail:${job._id}`);
    const result = mailPayloadSchema.safeParse(decoded);
    if (!result.success) throw new MailMessageError('payload', 'invalid outbox message');
    return result.data;
  }

  private async dispatch(job: MailJob): Promise<void> {
    const jobs = this.db.collection('mail_outbox');
    if (job.type === 'password_reset_request') {
      await this.db.transaction(async (session) => {
        await assertRuntimeAvailable(this.db.connection.db!, session);
        // Free the source slot for the replacement email, keeping both writes in this transaction.
        const reserved = await jobs.updateOne(this.liveClaim(job), { $set: { status: 'sent' } }, { session });
        if (!reserved.modifiedCount) return false;
        const { to } = this.readPayload(job);
        await this.resets.process(to, session);
        const claim = await jobs.findOneAndUpdate({ ...this.liveClaim(job), status: 'sent' }, {
          $currentDate: { sentAt: true }, $unset: { leaseOwner: '', leaseUntil: '' },
        }, { session, returnDocument: 'before', projection: { _id: 0, leaseUntil: 1, purgeAt: 1 } });
        if (!claim?.leaseUntil) throw new Error('Mail job expired during reset processing.');
        const deadline = Math.min(claim.leaseUntil.getTime(), claim.purgeAt.getTime());
        this.db.checkCommitTime(session, (now) => {
          if (!(now.getTime() < deadline)) throw new Error('Mail job expired during reset processing.');
        });
        return true;
      });
      return;
    }

    await assertRuntimeAvailable(this.db.connection.db!);
    const lookupStarted = performance.now();
    const claim = await jobs.findOne<{ remainingMs: number }>(this.liveClaim(job), {
      projection: { _id: 0, remainingMs: { $subtract: [{ $min: ['$leaseUntil', '$purgeAt'] }, '$$NOW'] } },
    });
    if (!claim) return;
    const { to, subject, text } = this.readPayload(job);
    const remaining = Math.floor(claim.remainingMs - (performance.now() - lookupStarted));
    if (!Number.isFinite(remaining) || remaining <= 0) return;
    const timeoutMs = Math.min(30000, remaining);
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      await this.mailer.send({ to, subject, text, idempotencyKey: job.eventId, retry: false, signal });
    } catch (error) {
      // The SMTP transport propagates the signal reason when the overall delivery deadline expires.
      if (signal.aborted && error === signal.reason) throw new MailTimeoutError('delivery', timeoutMs);
      throw error;
    }
    // Once SMTP has accepted the message, an uncertain database acknowledgement must
    // not release the lease early. A surviving claim can still be recovered after expiry.
    try {
      const ack = await jobs.updateOne(this.liveClaim(job), {
        $set: { status: 'sent' }, $currentDate: { sentAt: true }, $unset: { leaseOwner: '', leaseUntil: '' },
      });
      if (!ack.modifiedCount) this.logger.warn('SMTP accepted a message after its queue claim changed or expired.');
    } catch {
      this.logger.error('SMTP accepted a message but its queue acknowledgement could not be confirmed.');
    }
  }

  // Nest calls this before MailModule/Mongoose close their transports in onApplicationShutdown.
  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    if (this.timer) clearTimeout(this.timer);
    await this.startup?.catch(() => undefined);
    await this.inFlight;
  }
}
