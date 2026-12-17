import { Injectable } from '@nestjs/common';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { normalizeEmail } from '../common/validation.js';
import { ActionTokensService } from './action-tokens.service.js';
import type { User } from '../database/entities.js';
import { hasVerifiedMailbox, verifiedEmailFilter } from '../users/email-verification.js';

/** Shared by the mail worker and reviewed account recovery; no HTTP/provider dependencies. */
@Injectable()
export class ResetRequestsService {
  constructor(private readonly db: Database, private readonly actions: ActionTokensService, private readonly outbox: OutboxService, private readonly audit: AuditService) {}

  async process(email: string, session: ClientSession): Promise<void> {
    const user = await this.db.collection('users').findOne({ emailNormalized: normalizeEmail(email), status: 'active', ...verifiedEmailFilter }, { session });
    if (user && hasVerifiedMailbox(user)) await this.issueForAccount(user, session);
  }

  async issueForAccount(user: User, session: ClientSession, actor?: string): Promise<void> {
    const token = await this.actions.issue(user, 'password_reset', session);
    await this.outbox.action('password_reset', user.email, '/reset-password', token, session);
    await this.audit.record({ action: 'account.password_reset_requested', actor, target: user._id }, session);
  }
}
