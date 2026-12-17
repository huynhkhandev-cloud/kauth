import { Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { readRestoreState } from '../database/restore-state.js';
import { NotificationsService } from '../notifications/notifications.service.js';
import { CommerceService } from './commerce.service.js';
import { SepayService } from './sepay.service.js';

const FAST_TICK_MS = 30_000;
const LIFECYCLE_INTERVAL_MS = 60_000;
const SEPAY_SYNC_INTERVAL_MS = 15 * 60_000;

/**
 * Replica-safe periodic background maintenance runner (docs/21 & docs/24):
 * - Recovers pending Notification Hub outbox events after crashes or partial fan-out.
 * - Retries saved SePay webhook events stuck in `received` or `failed`.
 * - Expires unpaid orders (releasing wallet & coupon holds), executes wallet auto-renewals & grace downgrades.
 * - Polls SePay Transactions API v2 with persistent checkpoints to recover missed callbacks.
 */
@Injectable()
export class PlatformMaintenanceService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(PlatformMaintenanceService.name);
  private readonly ownerId = randomUUID();
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly notifications: NotificationsService,
    private readonly commerce: CommerceService,
    private readonly sepay: SepayService,
  ) {}

  onApplicationBootstrap(): void {
    if (this.settings.get('NODE_ENV') === 'test') return;
    this.timer = setInterval(() => {
      if (this.shutdown.signal.aborted || this.active) return;
      this.active = this.runScheduledTick()
        .then(() => undefined)
        .catch((error: unknown) => {
          if (this.shutdown.signal.aborted && error === this.shutdown.signal.reason) return;
          this.logger.error('Platform maintenance tick failed; pending tasks will retry on next cycle.');
        })
        .finally(() => {
          this.active = undefined;
        });
    }, FAST_TICK_MS);
    this.timer.unref();
  }

  async onModuleDestroy(): Promise<void> {
    this.shutdown.abort();
    if (this.timer) clearInterval(this.timer);
    await this.active;
  }

  /** Acquire a time-fenced MongoDB lease in `system_state` so only one replica executes a given job window. */
  private async tryAcquireLease(jobId: `job:${string}`, leaseMs: number): Promise<boolean> {
    const now = await this.db.primaryTime();
    const leaseUntil = new Date(now.getTime() + leaseMs);
    const col = this.db.collection('system_state') as unknown as {
      findOneAndUpdate: (
        filter: Record<string, unknown>,
        update: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => Promise<unknown>;
    };
    try {
      const claimed = await col.findOneAndUpdate(
        {
          _id: jobId,
          $or: [
            { leaseUntil: { $exists: false } },
            { leaseUntil: { $lte: now } },
          ],
        },
        {
          $set: { leaseOwner: this.ownerId, leaseUntil, updatedAt: now },
          $inc: { version: 1 },
        },
        { upsert: true, returnDocument: 'after' },
      );
      return Boolean(claimed);
    } catch {
      return false;
    }
  }

  /** Execute one full maintenance pass (safe to invoke directly in tests or operator triggers). */
  async runScheduledTick(): Promise<{
    notificationsDispatched: number;
    webhooksProcessed: number;
    lifecycleRan: boolean;
    sepaySyncRan: boolean;
  }> {
    const { signal } = this.shutdown;
    if (signal.aborted) {
      return { notificationsDispatched: 0, webhooksProcessed: 0, lifecycleRan: false, sepaySyncRan: false };
    }
    const restore = await readRestoreState(this.db.connection.db!, undefined, signal);
    if (restore && restore.status !== 'complete') {
      return { notificationsDispatched: 0, webhooksProcessed: 0, lifecycleRan: false, sepaySyncRan: false };
    }

    let notificationsDispatched = 0;
    let webhooksProcessed = 0;
    let lifecycleRan = false;
    let sepaySyncRan = false;

    if (await this.tryAcquireLease('job:notifications-outbox', 25_000)) {
      notificationsDispatched = await this.notifications.processPendingOutbox(50).catch(() => 0);
    }

    if (this.settings.get('KSSO_SEPAY_ENABLED') && await this.tryAcquireLease('job:sepay-webhooks', 25_000)) {
      const res = await this.sepay.processPendingWebhookEvents(50, { deadline: performance.now() + 10_000, signal }).catch(() => ({ processed: 0, failed: 0 }));
      webhooksProcessed = res.processed;
    }

    if (await this.tryAcquireLease('job:billing-lifecycle', LIFECYCLE_INTERVAL_MS)) {
      await this.commerce.runLifecycleMaintenance().catch((err: unknown) => {
        this.logger.warn(`Billing lifecycle maintenance error: ${err instanceof Error ? err.name : 'unknown'}`);
      });
      lifecycleRan = true;
    }

    if (
      this.settings.get('KSSO_SEPAY_ENABLED')
      && this.settings.get('KSSO_SEPAY_API_TOKEN').trim().length > 0
      && await this.tryAcquireLease('job:sepay-tx-sync', SEPAY_SYNC_INTERVAL_MS)
    ) {
      await this.sepay.syncTransactionsApi().catch((err: unknown) => {
        this.logger.warn(`SePay Transactions API v2 sync error: ${err instanceof Error ? err.name : 'unknown'}`);
      });
      sepaySyncRan = true;
    }

    return { notificationsDispatched, webhooksProcessed, lifecycleRan, sepaySyncRan };
  }
}
