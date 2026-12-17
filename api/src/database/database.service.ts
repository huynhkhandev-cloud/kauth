import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import type { Connection } from 'mongoose';
import { MongoServerError, type ClientSession, type Collection } from 'mongodb';
import type { Collections } from './entities.js';
import { MIGRATION_ID } from './migrations.js';
import { ApiError } from '../common/errors.js';
import { StartupError } from '../common/startup-error.js';

@Injectable()
export class Database implements OnModuleInit {
  private readonly transactionHooks = new WeakMap<ClientSession, {
    checks: Array<(now: Date) => void>;
    observers: Array<() => void>;
  }>();
  constructor(@InjectConnection() readonly connection: Connection) {}

  collection<K extends keyof Collections>(name: K): Collection<Collections[K]> {
    if (!this.connection.db) throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    return this.connection.db.collection<Collections[K]>(name);
  }

  async primaryTime(session?: ClientSession): Promise<Date> {
    try {
      // The foundation migration is required at startup and has an indexed, immutable ID.
      const clock = await this.collection('migrations').findOne<{ now: Date }>({ _id: MIGRATION_ID }, {
        projection: { _id: 0, now: '$$NOW' }, readPreference: 'primary', session,
      });
      if (!clock || !Number.isFinite(clock.now.getTime())) throw new Error('Missing database time.');
      return clock.now;
    } catch (error) {
      // withTransaction needs the original driver's retry labels.
      if (session) throw error;
      throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    }
  }

  async writablePrimary(signal?: AbortSignal) {
    const hello = await this.connection.db!.command({ hello: 1 }, { readPreference: 'primary', signal });
    if (!hello.setName) throw new StartupError('mongodb_replica_set_required', 'K-SSO requires a MongoDB replica set for transactions. Configure a replica set or use an Atlas replica-set deployment; a standalone server is unsupported.');
    if (hello.isWritablePrimary !== true) throw new StartupError('mongodb_topology_unavailable', 'MongoDB has no confirmed writable primary. Retry when the replica set has elected a primary.');
    return hello;
  }

  async onModuleInit(): Promise<void> {
    try {
      await this.writablePrimary();
    } catch (error) {
      // createApplicationContext rejects before the operator can close its MongoDB pool.
      await this.connection.close().catch(() => undefined);
      if (error instanceof StartupError) throw error;
      throw new StartupError('mongodb_topology_unavailable', 'Could not inspect MongoDB topology. Check connectivity and database permissions.');
    }
  }

  async transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const deadline = performance.now() + 20000;
    const checkDeadline = () => {
      if (performance.now() >= deadline) throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    };
    const session = await this.connection.startSession();
    const checks: Array<(now: Date) => void> = [];
    const observers: Array<() => void> = [];
    this.transactionHooks.set(session, { checks, observers });
    try {
      const result = await session.withTransaction(async () => {
        // The driver can rerun the entire callback after aborting a transiently failed attempt.
        checks.length = 0;
        observers.length = 0;
        checkDeadline();
        const value = await work(session);
        if (value === undefined) throw new Error('Transaction did not produce a result.');
        if (session.inTransaction()) {
          if (checks.length) {
            const now = await this.primaryTime(session);
            for (const check of checks) check(now);
          }
        } else observers.length = 0;
        checkDeadline();
        return value;
      }, {
        readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority', wtimeoutMS: 10000 },
        readPreference: 'primary', maxCommitTimeMS: 10000,
      });
      if (result === undefined) throw new Error('Transaction did not commit a result.');
      for (const observe of observers) {
        try { observe(); } catch { Logger.warn('Could not record a committed transaction measurement.', Database.name); }
      }
      return result;
    } finally {
      this.transactionHooks.delete(session);
      await session.endSession();
    }
  }

  /** Evaluate deadlines against one primary clock sample after this attempt's writes. */
  checkCommitTime(session: ClientSession, check: (now: Date) => void): void {
    const hooks = this.transactionHooks.get(session);
    if (!hooks || !session.inTransaction()) throw new Error('A managed transaction is required.');
    hooks.checks.push(check);
  }

  /** In-process telemetry only. Durable effects belong in the transaction or outbox. */
  observeCommit(session: ClientSession, observe: () => void): void {
    this.transactionHooks.get(session)?.observers.push(observe);
  }

  async lockState(
    id:
      | 'administration'
      | 'mail-admission'
      | `oidc-replay:${number}`
      | `org:${string}`
      | `billing:${string}`
      | `wallet:${string}`
      | `quota:${string}`
      | `coupon:${string}`
      | `withdrawal:${string}`
      | `refund:${string}`
      | `movement:${string}`
      | `job:${string}`
      | 'settings:general'
      | `notif-seq:${string}`
      | `org-audit-seq:${string}`,
    session: ClientSession,
  ): Promise<Date> {
    try {
      const lock = await this.collection('system_state').findOneAndUpdate({ _id: id }, {
        $inc: { version: 1 }, $currentDate: { updatedAt: true },
      }, { upsert: true, returnDocument: 'after', projection: { _id: 0, updatedAt: 1 }, session });
      if (!lock) throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
      return lock.updatedAt;
    } catch (error) {
      // Concurrent first upserts can abort on the guard's unique key. The driver
      // must retry the entire transaction so dependent reads get a fresh snapshot.
      if (error instanceof MongoServerError && error.code === 11000 && error.keyValue?._id === id) {
        error.addErrorLabel('TransientTransactionError');
      }
      throw error;
    }
  }

  async nextSequence(id: `notif-seq:${string}` | `org-audit-seq:${string}`, session?: ClientSession): Promise<number> {
    try {
      const row = await this.collection('system_state').findOneAndUpdate(
        { _id: id },
        { $inc: { version: 1 }, $currentDate: { updatedAt: true } },
        { upsert: true, returnDocument: 'after', projection: { _id: 0, version: 1 }, session },
      );
      if (!row || typeof row.version !== 'number') throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
      return row.version;
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000 && error.keyValue?._id === id) {
        if (session) {
          error.addErrorLabel('TransientTransactionError');
          throw error;
        }
        return this.nextSequence(id);
      }
      throw error;
    }
  }

  async serializeAdministration(session: ClientSession): Promise<void> {
    await this.lockState('administration', session);
  }
}
