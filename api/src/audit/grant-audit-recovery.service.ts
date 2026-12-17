import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import { readRestoreState } from '../database/restore-state.js';
import { AuditService } from './audit.service.js';

/** API replicas recover revocation events committed before the publishing process stopped. */
@Injectable()
export class GrantAuditRecoveryService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(GrantAuditRecoveryService.name);
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private readonly shutdown = new AbortController();

  constructor(private readonly db: Database, private readonly audit: AuditService) {}

  async drainBatch(): Promise<void> {
    const { signal } = this.shutdown;
    if (signal.aborted) return;
    const pending = await this.db.collection('grant_revocation_outbox').find(retained, { projection: { _id: 1 }, signal })
      .sort({ at: 1, _id: 1 }).limit(50).toArray();
    if (signal.aborted || !pending.length) return;
    const restore = await readRestoreState(this.db.connection.db!, undefined, signal);
    if (restore && restore.status !== 'complete') return;
    for (const event of pending) {
      if (signal.aborted) return;
      // Let a submitted dequeue-and-append transaction resolve before closing MongoDB.
      await this.audit.publishGrantRevocation(event._id);
    }
  }

  onApplicationBootstrap(): void {
    this.timer = setInterval(() => {
      const { signal } = this.shutdown;
      if (signal.aborted || this.active) return;
      this.active = this.drainBatch()
        .catch((error: unknown) => {
          if (signal.aborted && signal.reason === error) return;
          this.logger.error('Grant revocation audit delivery failed. Pending events will be retried.');
        })
        .finally(() => { this.active = undefined; });
    }, 30000);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    clearInterval(this.timer);
    await this.active;
  }
}
