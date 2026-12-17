import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import { Settings } from '../config/settings.js';
import type { AuditEvent } from '../database/entities.js';
import { SecurityContext } from '../security/security-context.js';
import { MetricsService } from '../health/metrics.service.js';
import { auditMetadata } from './audit-query.js';

export interface AuditInput {
  actor?: string; actorType?: 'user' | 'service' | 'system'; target?: string; action: string;
  outcome?: 'success' | 'failure'; requestId?: string; orgId?: string;
  metadata?: Record<string, string | number | boolean>;
}

@Injectable()
export class AuditService {
  private readonly listeners = new Set<(event: AuditEvent) => void>();

  constructor(private readonly db: Database, private readonly settings: Settings, private readonly context: SecurityContext, private readonly metrics: MetricsService) {}

  onEvent(listener: (event: AuditEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  prepare(input: AuditInput, at: Date, orgSeq?: number): AuditEvent {
    const id = randomUUID();
    return {
      _id: id, eventId: id, at, actor: input.actor ?? 'anonymous',
      ...(input.actorType ? { actorType: input.actorType } : {}),
      ...(input.orgId ? { orgId: input.orgId } : {}),
      ...(orgSeq !== undefined ? { orgSeq } : {}),
      target: input.target ?? '',
      action: input.action, outcome: input.outcome ?? 'success', requestId: input.requestId ?? this.context.requestId(),
      metadata: auditMetadata(input.metadata, input.action), purgeAt: new Date(at.getTime() + this.settings.get('KSSO_AUDIT_RETENTION_DAYS') * 86400000),
    };
  }

  async append(event: AuditEvent, session?: ClientSession): Promise<string> {
    await this.db.collection('audit_events').insertOne(event, { session });
    const { action, outcome } = event;
    const reason = event.metadata?.reason;
    const observe = () => {
      this.metrics.security(action, outcome, reason);
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Never let an external alert observer disrupt audit logging.
        }
      }
    };
    if (session?.inTransaction()) this.db.observeCommit(session, observe);
    else observe();
    return event.eventId;
  }

  async record(input: AuditInput, session?: ClientSession): Promise<string> {
    const at = await this.db.primaryTime(session);
    const orgSeq = input.orgId ? await this.db.nextSequence(`org-audit-seq:${input.orgId}`, session) : undefined;
    return this.append(this.prepare(input, at, orgSeq), session);
  }

  async publishGrantRevocation(eventId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      // Dequeue and append share a commit. A publisher that loses the race has no event to copy.
      const event = await this.db.collection('grant_revocation_outbox').findOneAndDelete({ _id: eventId, ...retained }, { session });
      if (event) await this.append(event, session);
      return true;
    });
  }
}
