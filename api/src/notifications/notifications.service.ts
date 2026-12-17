import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Filter } from 'mongodb';
import { z } from 'zod';
import { ApiError, isDuplicate } from '../common/errors.js';
import { idSchema, paginationSchema } from '../common/validation.js';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import type { NotificationOutboxRecord, NotificationRecipient, NotificationRecord } from '../database/entities.js';

const INBOX_RETENTION_DAYS = 90;
const MAX_SSE_CONNECTIONS_PER_USER = 5;

function inboxActionPath(doc: Pick<NotificationRecord, 'type' | 'actionPath' | 'billingAccountId' | 'category' | 'metadata' | 'scope' | 'orgId'>): string | null {
  const path = doc.actionPath;
  const orgBase = doc.scope === 'org' && doc.orgId ? `/orgs/${encodeURIComponent(doc.orgId)}` : null;
  if (doc.type === 'quota.warning' || doc.type === 'quota.exhausted') {
    if (orgBase) return `${orgBase}/billing`;
    return doc.billingAccountId ? '/account/billing?account=' + encodeURIComponent(doc.billingAccountId) : null;
  }
  if (path === '/account/orgs') return '/orgs';
  if (orgBase && path && (path.startsWith('/account/billing') || path.startsWith('/account/wallet'))) {
    const [pathname, search = ''] = path.split('?');
    const query = new URLSearchParams(search);
    query.delete('account');
    const qs = query.toString();
    const target = pathname === '/account/wallet' ? `${orgBase}/wallet` : `${orgBase}/billing`;
    return qs ? `${target}?${qs}` : target;
  }
  // Bring older inbox items to the corresponding account and receipt.
  if (path === '/account' && doc.billingAccountId && ['billing','quota','withdrawal','refund'].includes(doc.category)) {
    const query = new URLSearchParams();
    if (!orgBase) query.set('account', doc.billingAccountId);
    for (const [key, field] of [['order','orderId'], ['refund','refundId'], ['withdrawal','withdrawalId'], ['case','caseId']] as const) {
      const value = doc.metadata?.[field];
      if (typeof value === 'string') query.set(key, value);
    }
    const base = orgBase
      ? (doc.category === 'withdrawal' ? `${orgBase}/wallet` : `${orgBase}/billing`)
      : (doc.category === 'withdrawal' ? '/account/wallet' : '/account/billing');
    const qs = query.toString();
    return qs ? `${base}?${qs}` : base;
  }
  return path ?? null;
}

export interface NotificationEventInput {
  eventId?: string;
  type: string;
  category: NotificationRecord['category'];
  scope: NotificationRecord['scope'];
  orgId?: string;
  billingAccountId?: string;
  recipientUserIds: string[];
  title: { vi: string; en: string };
  body: { vi: string; en: string };
  actionPath?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface MinimalSseNotificationPayload {
  id: string;
  eventId: string;
  sequence: number;
  type: string;
  category: NotificationRecord['category'];
  scope: NotificationRecord['scope'];
  orgId?: string;
  createdAt: string;
}

export const listNotificationsQuerySchema = paginationSchema.extend({
  scope: z.enum(['personal', 'org', 'internal']).optional(),
  orgId: idSchema.optional(),
  category: z.enum(['quota', 'billing', 'refund', 'withdrawal', 'security', 'system']).optional(),
  unreadOnly: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
}).strict();

export const readThroughInputSchema = z.object({
  sequence: z.number().int().positive(),
}).strict();

type StreamListener = (payload: MinimalSseNotificationPayload) => void;

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly listeners = new Map<string, Set<StreamListener>>();

  constructor(private readonly db: Database) {}

  /**
   * Write a durable notification event into notification_outbox inside the caller's transaction.
   * After commit, dispatches to notifications + notification_recipients and wakes SSE clients.
   */
  async enqueue(input: NotificationEventInput, session?: ClientSession): Promise<string> {
    const uniqueRecipients = [...new Set(input.recipientUserIds.filter((id) => id.trim().length > 0))];
    const eventId = input.eventId ?? randomUUID();
    if (!uniqueRecipients.length) return eventId;

    const now = await this.db.primaryTime(session);
    const purgeAt = new Date(now.getTime() + INBOX_RETENTION_DAYS * 86_400_000);
    const outboxDoc: NotificationOutboxRecord = {
      _id: randomUUID(),
      eventId,
      type: input.type,
      category: input.category,
      scope: input.scope,
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(input.billingAccountId ? { billingAccountId: input.billingAccountId } : {}),
      recipientUserIds: uniqueRecipients,
      title: input.title,
      body: input.body,
      ...(input.actionPath ? { actionPath: input.actionPath } : {}),
      metadata: input.metadata ?? {},
      status: 'pending',
      createdAt: now,
      purgeAt,
    };

    // Use idempotent upsert ($setOnInsert) so duplicate eventIds never trigger E11000 and abort a caller's MongoDB transaction.
    const outboxRes = await this.db.collection('notification_outbox').updateOne(
      { eventId },
      { $setOnInsert: outboxDoc },
      { upsert: true, session },
    );
    if (!outboxRes.upsertedCount) return eventId;

    const triggerDispatch = () => {
      void this.dispatchOutboxEvent(eventId).catch(() => {
        this.logger.warn(`Deferred notification dispatch for event ${eventId}.`);
      });
    };
    if (session?.inTransaction()) this.db.observeCommit(session, triggerDispatch);
    else triggerDispatch();
    return eventId;
  }

  /** Idempotent fan-out from notification_outbox to notifications + notification_recipients. */
  async dispatchOutboxEvent(eventId: string): Promise<number> {
    const outbox = await this.db.collection('notification_outbox').findOne({ eventId, ...retained });
    if (!outbox) return 0;

    const now = await this.db.primaryTime();
    const notificationId = outbox._id;
    const notifDoc: NotificationRecord = {
      _id: notificationId,
      eventId: outbox.eventId,
      type: outbox.type,
      category: outbox.category,
      scope: outbox.scope,
      ...(outbox.orgId ? { orgId: outbox.orgId } : {}),
      ...(outbox.billingAccountId ? { billingAccountId: outbox.billingAccountId } : {}),
      title: outbox.title,
      body: outbox.body,
      ...(outbox.actionPath ? { actionPath: outbox.actionPath } : {}),
      metadata: outbox.metadata,
      createdAt: outbox.createdAt,
      purgeAt: outbox.purgeAt,
    };

    try {
      await this.db.collection('notifications').insertOne(notifDoc);
    } catch (error) {
      if (!isDuplicate(error)) throw error;
    }

    let delivered = 0;
    for (const recipientId of outbox.recipientUserIds) {
      // Allocate the per-recipient sequence AND insert the inbox record inside ONE atomic transaction!
      // Because nextSequence mutates system_state._id = notif-seq:${recipientId}, concurrent dispatches for the
      // same user serialize on that document so sequence N always commits before sequence N+1 becomes visible.
      const committed = await this.db.transaction(async (session) => {
        const existing = await this.db.collection('notification_recipients').findOne(
          { eventId: outbox.eventId, recipientId, channel: 'in_app' },
          { projection: { _id: 1 }, session },
        );
        if (existing) return { inserted: false as const };

        const sequence = await this.db.nextSequence(`notif-seq:${recipientId}`, session);
        const recipientDoc: NotificationRecipient = {
          _id: randomUUID(),
          eventId: outbox.eventId,
          notificationId,
          recipientId,
          channel: 'in_app',
          sequence,
          ...(outbox.orgId ? { orgId: outbox.orgId } : {}),
          category: outbox.category,
          createdAt: outbox.createdAt,
          purgeAt: outbox.purgeAt,
        };
        try {
          await this.db.collection('notification_recipients').insertOne(recipientDoc, { session });
          return { inserted: true as const, sequence };
        } catch (error) {
          if (isDuplicate(error)) return { inserted: false as const };
          throw error;
        }
      });

      if (committed.inserted) {
        delivered += 1;
        this.emitToUser(recipientId, {
          id: notificationId,
          eventId: outbox.eventId,
          sequence: committed.sequence,
          type: outbox.type,
          category: outbox.category,
          scope: outbox.scope,
          ...(outbox.orgId ? { orgId: outbox.orgId } : {}),
          createdAt: outbox.createdAt.toISOString(),
        });
      }
    }

    await this.db.collection('notification_outbox').updateOne(
      { _id: outbox._id, status: 'pending' },
      { $set: { status: 'dispatched', dispatchedAt: now } },
    );
    return delivered;
  }

  /** Process pending outbox events (for worker / multi-replica recovery). */
  async processPendingOutbox(limit = 50): Promise<number> {
    const pending = await this.db.collection('notification_outbox')
      .find({ status: 'pending', ...retained })
      .sort({ createdAt: 1 })
      .limit(limit)
      .toArray();
    let count = 0;
    for (const item of pending) {
      count += await this.dispatchOutboxEvent(item.eventId);
    }
    return count;
  }

  /** Active organization IDs for a user — enforced on every read & SSE frame. */
  async activeOrgIds(userId: string, session?: ClientSession): Promise<Set<string>> {
    const rows = await this.db.collection('org_memberships').find(
      { userId, status: 'active' },
      { projection: { _id: 0, orgId: 1 }, session },
    ).toArray();
    return new Set(rows.map((r) => r.orgId));
  }

  private buildAuthorizedRecipientFilter(
    userId: string,
    allowedOrgIds: Set<string>,
    opts: { scope?: 'personal' | 'org' | 'internal'; orgId?: string; category?: NotificationRecord['category']; unreadOnly?: boolean; cursorSeq?: number },
  ): Filter<NotificationRecipient> {
    const filter: Filter<NotificationRecipient> = {
      recipientId: userId,
      channel: 'in_app',
      ...retained,
    };
    if (opts.orgId) {
      if (!allowedOrgIds.has(opts.orgId)) {
        filter.orgId = '__unauthorized__';
      } else {
        filter.orgId = opts.orgId;
      }
    } else if (opts.scope === 'org') {
      filter.orgId = { $in: [...allowedOrgIds] };
    } else if (opts.scope === 'personal' || opts.scope === 'internal') {
      filter.orgId = { $exists: false };
    } else {
      filter.$or = [{ orgId: { $exists: false } }, { orgId: { $in: [...allowedOrgIds] } }];
    }
    if (opts.category) filter.category = opts.category;
    if (opts.unreadOnly) filter.readAt = { $exists: false };
    if (opts.cursorSeq !== undefined) filter.sequence = { $lt: opts.cursorSeq };
    return filter;
  }

  async list(userId: string, query: z.infer<typeof listNotificationsQuerySchema>) {
    const allowedOrgIds = await this.activeOrgIds(userId);
    let cursorSeq: number | undefined;
    if (query.cursor) {
      const parsed = Number(query.cursor);
      if (!Number.isSafeInteger(parsed) || parsed <= 0) {
        throw new ApiError('invalid_cursor', 'The pagination cursor is invalid.', 400);
      }
      cursorSeq = parsed;
    }

    const filter = this.buildAuthorizedRecipientFilter(userId, allowedOrgIds, {
      scope: query.scope,
      orgId: query.orgId,
      category: query.category,
      unreadOnly: query.unreadOnly,
      cursorSeq,
    });

    // Scope lives on the notification, including historical recipient rows. Filter before taking the page.
    const rows = await this.db.collection('notification_recipients')
      .aggregate<NotificationRecipient & { notification: NotificationRecord }>([
        { $match: filter },
        { $sort: { sequence: -1 } },
        { $lookup: { from: 'notifications', localField: 'notificationId', foreignField: '_id', as: 'notification' } },
        { $unwind: '$notification' },
        ...(query.scope ? [{ $match: { 'notification.scope': query.scope } }] : []),
        { $limit: query.limit + 1 },
      ]).toArray();

    const pageRows = rows.slice(0, query.limit);
    const items = pageRows.map(({ notification: doc, ...rec }) => {
        return {
          id: doc._id,
          eventId: doc.eventId,
          sequence: rec.sequence,
          type: doc.type,
          category: doc.category,
          scope: doc.scope,
          orgId: doc.orgId ?? null,
          billingAccountId: doc.billingAccountId ?? null,
          title: doc.title,
          body: doc.body,
          actionPath: inboxActionPath(doc),
          metadata: doc.metadata,
          readAt: rec.readAt?.toISOString() ?? null,
          createdAt: doc.createdAt.toISOString(),
        };
      });

    const last = pageRows.at(-1);
    const nextCursor = rows.length > query.limit && last ? String(last.sequence) : null;
    const latestSeq = items[0]?.sequence ?? null;
    return { items, nextCursor, latestSequence: latestSeq };
  }

  async getDetail(userId: string, notificationId: string) {
    const allowedOrgIds = await this.activeOrgIds(userId);
    const rec = await this.db.collection('notification_recipients').findOne({
      recipientId: userId,
      notificationId,
      channel: 'in_app',
      ...retained,
    });
    if (!rec) throw new ApiError('not_found', 'Notification not found.', 404);
    if (rec.orgId && !allowedOrgIds.has(rec.orgId)) {
      throw new ApiError('not_found', 'Notification not found.', 404);
    }
    const doc = await this.db.collection('notifications').findOne({ _id: notificationId, ...retained });
    if (!doc) throw new ApiError('not_found', 'Notification not found.', 404);
    return {
      id: doc._id,
      eventId: doc.eventId,
      sequence: rec.sequence,
      type: doc.type,
      category: doc.category,
      scope: doc.scope,
      orgId: doc.orgId ?? null,
      billingAccountId: doc.billingAccountId ?? null,
      title: doc.title,
      body: doc.body,
      actionPath: inboxActionPath(doc),
      metadata: doc.metadata,
      readAt: rec.readAt?.toISOString() ?? null,
      createdAt: doc.createdAt.toISOString(),
    };
  }

  async unreadCount(userId: string, orgId?: string, preloadedAllowedOrgIds?: Set<string>) {
    const allowedOrgIds = preloadedAllowedOrgIds ?? await this.activeOrgIds(userId);
    const filter = this.buildAuthorizedRecipientFilter(userId, allowedOrgIds, { orgId, unreadOnly: true });
    const count = await this.db.collection('notification_recipients').countDocuments(filter);
    const latest = await this.db.collection('notification_recipients')
      .find(this.buildAuthorizedRecipientFilter(userId, allowedOrgIds, { orgId }), { projection: { sequence: 1 } })
      .sort({ sequence: -1 })
      .limit(1)
      .toArray();
    return { unreadCount: count, latestSequence: latest[0]?.sequence ?? 0 };
  }

  async markRead(userId: string, notificationId: string) {
    const allowedOrgIds = await this.activeOrgIds(userId);
    const rec = await this.db.collection('notification_recipients').findOne({
      recipientId: userId,
      notificationId,
      channel: 'in_app',
      ...retained,
    });
    if (!rec || (rec.orgId && !allowedOrgIds.has(rec.orgId))) {
      throw new ApiError('not_found', 'Notification not found.', 404);
    }
    const now = await this.db.primaryTime();
    if (!rec.readAt) {
      await this.db.collection('notification_recipients').updateOne(
        { _id: rec._id, readAt: { $exists: false } },
        { $set: { readAt: now } },
      );
    }
    return { id: notificationId, sequence: rec.sequence, readAt: (rec.readAt ?? now).toISOString() };
  }

  async readThrough(userId: string, sequence: number) {
    const allowedOrgIds = await this.activeOrgIds(userId);
    const now = await this.db.primaryTime();
    const filter: Filter<NotificationRecipient> = {
      ...this.buildAuthorizedRecipientFilter(userId, allowedOrgIds, { unreadOnly: true }),
      sequence: { $lte: sequence },
    };
    const res = await this.db.collection('notification_recipients').updateMany(filter, { $set: { readAt: now } });
    return { readThroughSequence: sequence, updatedCount: res.modifiedCount };
  }

  /** Fetch minimal SSE events strictly newer than lastSequence for reconnect/multi-replica tailing. */
  async fetchSinceSequence(
    userId: string,
    lastSequence: number,
    limit = 50,
    preloadedAllowedOrgIds?: Set<string>,
  ): Promise<{ resyncRequired: boolean; events: MinimalSseNotificationPayload[] }> {
    const allowedOrgIds = preloadedAllowedOrgIds ?? await this.activeOrgIds(userId);
    const filter = this.buildAuthorizedRecipientFilter(userId, allowedOrgIds, {});
    const earliest = await this.db.collection('notification_recipients')
      .find(filter, { projection: { sequence: 1 } })
      .sort({ sequence: 1 })
      .limit(1)
      .toArray();
    if (lastSequence > 0 && earliest[0] && earliest[0].sequence > lastSequence + 1) {
      return { resyncRequired: true, events: [] };
    }
    const rows = await this.db.collection('notification_recipients')
      .find({ ...filter, sequence: { $gt: lastSequence } })
      .sort({ sequence: 1 })
      .limit(limit)
      .toArray();
    if (!rows.length) return { resyncRequired: false, events: [] };
    const notifDocs = await this.db.collection('notifications')
      .find({ _id: { $in: rows.map((r) => r.notificationId) } }, { projection: { _id: 1, type: 1, scope: 1 } })
      .toArray();
    const docMap = new Map(notifDocs.map((d) => [d._id, d]));
    const events: MinimalSseNotificationPayload[] = [];
    for (const r of rows) {
      const doc = docMap.get(r.notificationId);
      if (!doc) continue;
      events.push({
        id: r.notificationId,
        eventId: r.eventId,
        sequence: r.sequence,
        type: doc.type,
        category: r.category,
        scope: doc.scope,
        ...(r.orgId ? { orgId: r.orgId } : {}),
        createdAt: r.createdAt.toISOString(),
      });
    }
    return { resyncRequired: false, events };
  }

  subscribe(userId: string, listener: StreamListener): () => void {
    let set = this.listeners.get(userId);
    if (!set) {
      set = new Set();
      this.listeners.set(userId, set);
    }
    if (set.size >= MAX_SSE_CONNECTIONS_PER_USER) {
      throw new ApiError('too_many_streams', 'Too many open notification streams for this account.', 429);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(userId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) this.listeners.delete(userId);
    };
  }

  private emitToUser(userId: string, payload: MinimalSseNotificationPayload): void {
    const set = this.listeners.get(userId);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(payload);
      } catch {
        // Ignore broken listener errors.
      }
    }
  }
}
