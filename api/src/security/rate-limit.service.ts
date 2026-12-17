import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MongoServerError, type ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { KeyringService } from './keyring.service.js';
import { ApiError, isDuplicate, RateLimitError } from '../common/errors.js';

@Injectable()
export class RateLimitService {
  constructor(private readonly db: Database, private readonly keys: KeyringService) {}

  private bucketWindow(seconds: number, now: Date) {
    const duration = seconds * 1000;
    const window = Math.floor(now.getTime() / duration);
    const expiresAt = new Date((window + 1) * duration);
    const retryAfterSeconds = Math.ceil((expiresAt.getTime() - now.getTime()) / 1000);
    return { window, expiresAt, purgeAt: new Date(expiresAt.getTime() + 60000), retryAfterSeconds };
  }

  async take(scope: string, identity: string, limit: number, seconds: number, session?: ClientSession): Promise<void> {
    await this.charge(scope, identity, limit, seconds, await this.db.primaryTime(session), session);
  }

  /** Recover a pre-upgrade portal enrollment's attempt count only while its full history is retained. */
  async legacyEnrollmentAttempts(userId: string, factorId: string, createdAt: Date, now: Date, session: ClientSession): Promise<number | undefined> {
    if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime()) || createdAt > now) return undefined;
    const first = this.bucketWindow(900, createdAt);
    if (first.purgeAt <= now) return undefined;
    const last = this.bucketWindow(900, now);
    const trackers = this.keys.digests('rate:factor-confirmation', `${userId}:${factorId}`);
    const records = await this.db.collection('rate_limit_buckets').find({
      tracker: { $in: trackers }, window: { $gte: first.window, $lte: last.window },
    }, { session, projection: { count: 1 } }).toArray();
    // During key rotation the same attempt may have charged two trackers. Count
    // both when their overlap cannot be determined from the historical buckets.
    return records.reduce((count, record) => count + record.count, 0);
  }

  private async charge(scope: string, identity: string, limit: number, seconds: number, now: Date, session?: ClientSession): Promise<void> {
    const { window, expiresAt, purgeAt, retryAfterSeconds } = this.bucketWindow(seconds, now);
    const trackers = this.keys.digests(`rate:${scope}`, identity).sort();
    try {
      // Charge every retained key version so an active-key cutover cannot reset a live bucket.
      let overLimit = false;
      for (const tracker of trackers) {
        let bucket;
        try {
          bucket = await this.db.collection('rate_limit_buckets').findOneAndUpdate({ tracker, window }, {
            $inc: { count: 1 }, $setOnInsert: { _id: randomUUID(), expiresAt, purgeAt },
          }, { upsert: true, returnDocument: 'after', session });
        } catch (error) {
          if (!isDuplicate(error)) throw error;
          if (session) {
            // A competing first insert aborts the transaction. Retry from a fresh snapshot.
            if (error instanceof MongoServerError && error.keyValue?.tracker === tracker && error.keyValue.window === window) {
              error.addErrorLabel('TransientTransactionError');
            }
            throw error;
          }
          bucket = await this.db.collection('rate_limit_buckets').findOneAndUpdate({ tracker, window }, { $inc: { count: 1 } }, { returnDocument: 'after' });
        }
        if (!bucket) throw new Error('Missing limiter state.');
        if (bucket.count > limit) overLimit = true;
      }
      if (overLimit) throw new RateLimitError(retryAfterSeconds);
    } catch (error) {
      if (session || error instanceof ApiError) throw error;
      throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    }
  }

  async password(email: string, ip: string): Promise<() => Promise<void>> {
    // Bound tracker creation and total hashing work before reserving a pair slot.
    const now = await this.db.primaryTime();
    await this.charge('login-global', 'global', 2000, 60, now);
    await this.charge('login-ip', ip, 100, 900, now);
    await this.charge('login-account', email, 100, 3600, now);
    // Replicas with different active keys must take transactional writes in the same order.
    const trackers = this.keys.digests('rate:login-pair', `${email}\0${ip}`).sort();
    const reserve = () => this.db.transaction(async (session) => {
      const { window, expiresAt, purgeAt, retryAfterSeconds } = this.bucketWindow(900, await this.db.primaryTime(session));
      const ids: string[] = [];
      for (const tracker of trackers) {
        const bucket = await this.db.collection('rate_limit_buckets').findOneAndUpdate({ tracker, window }, {
          $inc: { count: 1 }, $setOnInsert: { _id: randomUUID(), expiresAt, purgeAt },
        }, { upsert: true, returnDocument: 'after', session });
        if (!bucket) throw new Error('Missing limiter state.');
        // Failed and in-flight attempts share this budget across replicas.
        if (bucket.count > 5) throw new RateLimitError(retryAfterSeconds);
        ids.push(bucket._id);
      }
      return ids;
    });
    let ids: string[];
    try {
      try { ids = await reserve(); }
      catch (error) {
        // A concurrent first insert can fail its unique index without a retry label.
        // Retry the whole transaction once, with a fresh snapshot.
        if (!isDuplicate(error)) throw error;
        ids = await reserve();
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    }
    let released = false;
    return async () => {
      if (released) return;
      released = true;
      try {
        await this.db.transaction(async (session) => {
          for (const id of ids) {
            // Use the captured IDs: window/key changes must not refund another bucket.
            // An expired bucket may already have been removed by TTL cleanup.
            await this.db.collection('rate_limit_buckets').updateOne({ _id: id, count: { $gt: 0 } }, { $inc: { count: -1 } }, { session });
          }
          return true;
        });
      } catch { throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503); }
    };
  }
}
