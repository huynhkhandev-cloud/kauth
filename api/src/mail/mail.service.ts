import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { z } from 'zod';
import { Database } from '../database/database.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { ApiError } from '../common/errors.js';
import { mailboxSchema } from '../common/validation.js';

export const mailPayloadSchema = z.object({ to: mailboxSchema, subject: z.string(), text: z.string() }).strict();
export type MailPayload = z.infer<typeof mailPayloadSchema>;

@Injectable()
export class OutboxService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings) {}

  async enqueue(type: string, payload: MailPayload, session: ClientSession): Promise<void> {
    // Serialize admission across replicas; counting alone would permit concurrent overfilling.
    const admittedAt = await this.db.lockState('mail-admission', session);
    const capacity = this.settings.get('KSSO_MAIL_QUEUE_MAX');
    const pending = await this.db.collection('mail_outbox').countDocuments({
      status: { $in: ['pending', 'processing'] }, purgeAt: { $gt: admittedAt },
    }, { session, limit: capacity });
    if (pending >= capacity) throw new ApiError('mail_queue_full', 'The service is temporarily busy. Try again later.', 503);
    const id = randomUUID();
    await this.db.collection('mail_outbox').insertOne({
      _id: id, eventId: id, type, payload: this.keys.seal(payload, `mail:${id}`), status: 'pending', attempts: 0,
      nextAttemptAt: admittedAt, createdAt: admittedAt, purgeAt: new Date(admittedAt.getTime() + this.settings.get('KSSO_MAIL_RETENTION_DAYS') * 86400000),
    }, { session });
  }

  async action(type: string, email: string, path: string, token: string, session: ClientSession): Promise<void> {
    const url = new URL(path, this.settings.origin); url.searchParams.set('token', token);
    if (type === 'email_change' || type === 'email_verify') url.searchParams.set('purpose', type);
    const titles: Record<string, string> = { password_reset: 'Reset your K-SSO password', invitation: 'Your K-SSO invitation', email_change: 'Confirm your new email address', email_verify: 'Verify your K-SSO email address' };
    await this.enqueue(type, { to: email, subject: titles[type] ?? 'Your K-SSO account action', text: `Open this link to continue:\n\n${url.toString()}\n\nThe link expires and can be used only once. If you did not request this action, ignore it and contact your administrator.` }, session);
  }

  async notify(email: string, subject: string, text: string, session: ClientSession): Promise<void> {
    await this.enqueue('security_notification', { to: email, subject, text }, session);
  }
}
