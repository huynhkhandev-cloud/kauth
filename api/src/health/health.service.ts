import { Injectable, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { ConnectionCheckedOutEvent, ConnectionCheckOutFailedEvent, MongoClient } from 'mongodb';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import { ProviderService } from '../oidc/provider.service.js';
import { ClientsService } from '../clients/clients.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { assertMigrated } from '../database/migrations.js';
import { ApiError } from '../common/errors.js';
import { assertRuntimeAvailable } from '../database/restore-state.js';

@Injectable()
export class HealthService implements OnModuleInit, OnModuleDestroy {
  private validUntil = 0;
  private readinessCheck?: Promise<void>;
  private queueRead?: ReturnType<HealthService['readQueues']>;
  private monitoredClient?: MongoClient;
  private readonly pool = { acquired: 0, failed: 0, timeouts: 0, waitSeconds: 0 };
  private readonly onCheckout = (event: ConnectionCheckedOutEvent) => {
    this.pool.acquired++;
    this.pool.waitSeconds += event.durationMS / 1000;
  };
  private readonly onCheckoutFailure = (event: ConnectionCheckOutFailedEvent) => {
    this.pool.failed++;
    if (event.reason === 'timeout') this.pool.timeouts++;
    this.pool.waitSeconds += event.durationMS / 1000;
  };
  constructor(private readonly db: Database, private readonly oidc: ProviderService, private readonly clients: ClientsService, private readonly keys: KeyringService) {}

  onModuleInit(): void {
    if (this.monitoredClient) return;
    this.monitoredClient = this.db.connection.getClient();
    this.monitoredClient.on('connectionCheckedOut', this.onCheckout);
    this.monitoredClient.on('connectionCheckOutFailed', this.onCheckoutFailure);
  }

  onModuleDestroy(): void {
    this.monitoredClient?.off('connectionCheckedOut', this.onCheckout);
    this.monitoredClient?.off('connectionCheckOutFailed', this.onCheckoutFailure);
    this.monitoredClient = undefined;
  }
  async ready(): Promise<{ status: string }> {
    this.readinessCheck ??= this.checkReadiness().finally(() => { this.readinessCheck = undefined; });
    try { await this.readinessCheck; }
    catch {
      this.validUntil = 0;
      throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    }
    return { status: 'ready' };
  }

  private async checkReadiness(): Promise<void> {
    const db = this.db.connection.db!;
    const signal = AbortSignal.timeout(10000);
    await this.db.writablePrimary(signal);
    await assertRuntimeAvailable(db, undefined, signal);
    if (performance.now() < this.validUntil) return;
    await assertMigrated(db, signal);
    if (!this.oidc.provider || !this.keys.signingJwks.keys.length) throw new Error();
    await this.clients.assertPortalConfiguration(undefined, signal);
    // Maintenance may have started while this replica was reading the catalog.
    await assertRuntimeAvailable(db, undefined, signal);
    this.validUntil = performance.now() + 5000;
  }
  private async mailQueue(signal: AbortSignal) {
    const mail = await this.db.collection('mail_outbox').aggregate<{ _id: string; count: number; previouslyAttempted: number; expiredLeases: number; ageMs: number }>([
      { $match: { status: { $in: ['pending', 'processing', 'dead'] }, ...retained } },
      { $group: {
        _id: '$status', count: { $sum: 1 }, oldest: { $min: '$createdAt' },
        previouslyAttempted: { $sum: { $cond: [{ $gt: ['$attempts', 0] }, 1, 0] } },
        expiredLeases: { $sum: { $cond: [{ $and: [
          { $eq: [{ $type: '$leaseUntil' }, 'date'] }, { $lte: ['$leaseUntil', '$$NOW'] },
        ] }, 1, 0] } },
      } },
      { $project: { count: 1, previouslyAttempted: 1, expiredLeases: 1, ageMs: { $subtract: ['$$NOW', '$oldest'] } } },
    ], { maxTimeMS: 2000, signal }).toArray();
    const active = mail.filter((group) => group._id !== 'dead');
    return {
      pending: active.reduce((sum, group) => sum + group.count, 0),
      awaitingRetry: mail.find((group) => group._id === 'pending')?.previouslyAttempted ?? 0,
      expiredLeases: mail.find((group) => group._id === 'processing')?.expiredLeases ?? 0,
      dead: mail.find((group) => group._id === 'dead')?.count ?? 0,
      oldestAgeSeconds: Math.floor(Math.max(0, ...active.map((group) => group.ageMs)) / 1000),
    };
  }

  private async grantAuditQueue(signal: AbortSignal) {
    const audit = await this.db.collection('grant_revocation_outbox').aggregate<{ count: number; ageMs: number }>([
      { $match: retained },
      { $group: { _id: null, count: { $sum: 1 }, oldest: { $min: '$at' } } },
      { $project: { count: 1, ageMs: { $subtract: ['$$NOW', '$oldest'] } } },
    ], { maxTimeMS: 2000, signal }).next();
    return { pending: audit?.count ?? 0, oldestAgeSeconds: Math.floor(Math.max(0, audit?.ageMs ?? 0) / 1000) };
  }

  private async readQueues() {
    const signal = AbortSignal.timeout(2000);
    const [mail, grantRevocationAudit] = await Promise.all([
      this.mailQueue(signal).catch(() => undefined),
      this.grantAuditQueue(signal).catch(() => undefined),
    ]);
    return { mail, grantRevocationAudit };
  }

  private queues() {
    this.queueRead ??= this.readQueues().finally(() => { this.queueRead = undefined; });
    return this.queueRead;
  }

  private async primarySample() {
    const start = performance.now();
    const wallTime = Date.now();
    const hello = await this.db.writablePrimary(AbortSignal.timeout(1500));
    const durationMs = performance.now() - start;
    const write = hello.lastWrite;
    return {
      roundTripSeconds: durationMs / 1000,
      clockOffsetSeconds: hello.localTime instanceof Date ? (hello.localTime.getTime() - wallTime - durationMs / 2) / 1000 : undefined,
      majorityCommitGapSeconds: write?.lastWriteDate instanceof Date && write.majorityWriteDate instanceof Date
        ? Math.max(0, (write.lastWriteDate.getTime() - write.majorityWriteDate.getTime()) / 1000) : undefined,
    };
  }

  async measurements() {
    const [queues, primary] = await Promise.all([
      this.queues(),
      this.primarySample().catch(() => undefined),
    ]);
    return { queues, primary, pool: { ...this.pool }, signing: { published: this.keys.signingKeys.length, ...this.keys.signingSchedule } };
  }

  async diagnostics() {
    const { mail, grantRevocationAudit } = await this.queues();
    if (!mail || !grantRevocationAudit) throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    return {
      databaseConnected: this.db.connection.readyState === 1, providerInitialized: Boolean(this.oidc.provider),
      mail, grantRevocationAudit,
      activeSigningKid: this.keys.activeSigningKid, signingKeyIds: this.keys.signingJwks.keys.map((key) => key.kid),
      signingSchedule: this.keys.signingSchedule,
    };
  }
}
