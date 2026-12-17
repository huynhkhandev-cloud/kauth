import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { Access, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput, ApiPagination, emptyBody } from '../common/api-input.js';
import { ApiError } from '../common/errors.js';
import { idSchema, SchemaPipe } from '../common/validation.js';
import { SessionsService } from '../portal/sessions.service.js';
import {
  listNotificationsQuerySchema,
  NotificationsService,
  readThroughInputSchema,
  type MinimalSseNotificationPayload,
} from './notifications.service.js';

const unreadQuerySchema = z.object({ orgId: idSchema.optional() }).strict();
const streamQuerySchema = z.object({ lastEventId: z.coerce.number().int().min(0).optional() }).strict();

@ApiTags('Notification Hub')
@Access()
@Controller('api/v1/me/notifications')
export class NotificationsController {
  constructor(
    private readonly notifications: NotificationsService,
    private readonly sessions: SessionsService,
  ) {}

  @Get()
  @Access({ passive: true })
  @ApiPagination()
  @ApiOkResponse({ description: 'Cursor-paginated user notification inbox.' })
  list(
    @Req() req: AuthenticatedRequest,
    @Query(new SchemaPipe(listNotificationsQuerySchema)) query: z.infer<typeof listNotificationsQuerySchema>,
  ) {
    return this.notifications.list(req.principal.user._id, query);
  }

  @Get('unread-count')
  @Access({ passive: true })
  unreadCount(
    @Req() req: AuthenticatedRequest,
    @Query(new SchemaPipe(unreadQuerySchema)) query: z.infer<typeof unreadQuerySchema>,
  ) {
    return this.notifications.unreadCount(req.principal.user._id, query.orgId);
  }

  @Get('stream')
  @Access({ passive: true })
  async stream(
    @Req() req: AuthenticatedRequest,
    @Res() res: Response,
    @Headers('last-event-id') lastEventIdHeader: string | undefined,
    @Query(new SchemaPipe(streamQuerySchema)) query: z.infer<typeof streamQuerySchema>,
  ) {
    const userId = req.principal.user._id;
    let lastSequence = query.lastEventId ?? 0;
    if (lastEventIdHeader && /^\d+$/.test(lastEventIdHeader.trim())) {
      lastSequence = Math.max(lastSequence, Number(lastEventIdHeader.trim()));
    }

    let closed = false;
    let draining = false;
    let drainQueued = false;
    let verifyQueued = false;
    let unsubscribe: () => void = () => {};
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (pollTimer) clearInterval(pollTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      unsubscribe();
      if (!res.writableEnded) res.end();
    };

    req.on('close', cleanup);
    res.on('close', cleanup);

    let allowedOrgIds = await this.notifications.activeOrgIds(userId);
    if (closed) return;

    const writeFrame = (eventName: string, data: unknown, id?: number) => {
      if (closed || res.writableEnded) return;
      if (id !== undefined) res.write(`id: ${id}\n`);
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const emitOrdered = (payload: MinimalSseNotificationPayload) => {
      if (payload.sequence <= lastSequence) return;
      if (payload.orgId && !allowedOrgIds.has(payload.orgId)) {
        lastSequence = payload.sequence;
        return;
      }
      lastSequence = payload.sequence;
      writeFrame('notification', payload, payload.sequence);
    };

    // Always drain strictly in ascending sequence order from durable storage so
    // local in-process wakeups can never jump past earlier sequences written by another replica!
    const drainFromInbox = async (verifySession: boolean): Promise<void> => {
      if (closed) return;
      if (draining) {
        drainQueued = true;
        if (verifySession) verifyQueued = true;
        return;
      }
      draining = true;
      let shouldVerify = verifySession;
      try {
        do {
          drainQueued = false;
          const verifyThisPass = shouldVerify || verifyQueued;
          shouldVerify = false;
          verifyQueued = false;
          if (verifyThisPass) {
            try {
              // Enforce idle/revocation expiry WITHOUT touching lastSeenAt so idle tabs still expire on schedule!
              await this.sessions.require(req, false, { touch: false });
            } catch (error) {
              if (error instanceof ApiError && (error.getStatus() === 401 || error.getStatus() === 403)) {
                writeFrame('session_expired', { reason: error.code });
                cleanup();
                return;
              }
              throw error;
            }
          }
          allowedOrgIds = await this.notifications.activeOrgIds(userId);
          const catchup = await this.notifications.fetchSinceSequence(userId, lastSequence, 50, allowedOrgIds);
          if (closed) return;
          if (catchup.resyncRequired) {
            const counts = await this.notifications.unreadCount(userId, undefined, allowedOrgIds);
            if (closed) return;
            lastSequence = counts.latestSequence;
            writeFrame('resync', { reason: 'cursor_expired', latestSequence: counts.latestSequence }, counts.latestSequence);
          } else {
            for (const ev of catchup.events) emitOrdered(ev);
          }
        } while ((drainQueued || verifyQueued) && !closed);
      } catch {
        // Transient inbox/DB read error: emit retryable stream error instead of falsely reporting session_expired
        writeFrame('stream_error', { reason: 'temporary_unavailable', retryable: true });
        cleanup();
      } finally {
        draining = false;
      }
    };

    // In-process listener acts purely as a low-latency wakeup for ordered durable drain
    unsubscribe = this.notifications.subscribe(userId, () => {
      void drainFromInbox(false);
    });

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();
    res.write('retry: 3000\n\n');

    // Initial catch-up if client reconnected with Last-Event-ID
    if (lastSequence > 0) {
      await drainFromInbox(false);
    } else {
      try {
        const counts = await this.notifications.unreadCount(userId);
        if (closed) return;
        lastSequence = counts.latestSequence;
        writeFrame('ready', { unreadCount: counts.unreadCount, latestSequence: counts.latestSequence });
      } catch {
        writeFrame('stream_error', { reason: 'temporary_unavailable', retryable: true });
        cleanup();
        return;
      }
    }

    if (closed) return;

    // Multi-replica tailing & live session/membership re-verification while stream stays open
    pollTimer = setInterval(() => {
      if (closed) return;
      void drainFromInbox(true);
    }, 3000);

    heartbeatTimer = setInterval(() => {
      if (!closed && !res.writableEnded) res.write(': ping\n\n');
    }, 20_000);
  }

  @Get(':id')
  @Access({ passive: true })
  detail(@Req() req: AuthenticatedRequest, @Param('id', new SchemaPipe(idSchema)) id: string) {
    return this.notifications.getDetail(req.principal.user._id, id);
  }

  @Post(':id/read')
  @HttpCode(200)
  @ApiInput(emptyBody)
  markRead(
    @Req() req: AuthenticatedRequest,
    @Param('id', new SchemaPipe(idSchema)) id: string,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.notifications.markRead(req.principal.user._id, id);
  }

  @Post('read-through')
  @HttpCode(200)
  @ApiInput(readThroughInputSchema)
  readThrough(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(readThroughInputSchema)) body: z.infer<typeof readThroughInputSchema>,
  ) {
    return this.notifications.readThrough(req.principal.user._id, body.sequence);
  }
}
