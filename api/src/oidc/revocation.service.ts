import { Injectable } from '@nestjs/common';
import { MongoServerError, type ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';

@Injectable()
export class RevocationService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings, private readonly audit: AuditService) {}

  async grant(grantId: string, reason: string, session?: ClientSession, actor = 'system:oidc'): Promise<void> {
    if (session) {
      await this.invalidateGrant(grantId, reason, actor, session, false);
      return;
    }
    // Replay detection has to survive an audit sink outage or a process exit.
    // Commit a durable event with the denial before publishing it to the audit log.
    const eventId = await this.db.transaction((transaction) => this.invalidateGrant(grantId, reason, actor, transaction, true));
    if (eventId) {
      try { await this.audit.publishGrantRevocation(eventId); }
      catch { throw new ApiError('unavailable', 'The service is temporarily unavailable.', 503); }
    }
  }

  private async invalidateGrant(grantId: string, reason: string, actor: string, session: ClientSession, deferAudit: boolean): Promise<string | null> {
    const now = await this.db.primaryTime(session);
    const digests = this.keys.digests('grant', grantId).sort();
    const objects = this.db.collection('oidc_objects');
    const markers = this.db.collection('revoked_grants');
    const grant = await objects.findOneAndUpdate({
      kind: 'Grant', idDigest: { $in: this.keys.digests('oidc:Grant', grantId) },
    }, { $min: { destroyedAt: now } }, { session, returnDocument: 'after', projection: { _id: 1, clientId: 1 } });
    const prior = await markers.findOne({ grantIdDigest: { $in: digests } }, { session, sort: { auditEventId: -1 } });
    const event = prior ? undefined : this.audit.prepare({
      actor, target: grant?._id, action: 'oidc.grant_revoked',
      metadata: { reason, ...(grant?.clientId ? { clientId: grant.clientId } : {}) },
    }, now);
    const eventId = prior?.auditEventId ?? event?.eventId;
    const purgeAt = new Date(now.getTime() + (this.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS') + 86400) * 1000);
    for (const grantIdDigest of digests) {
      try {
        await markers.updateOne({ grantIdDigest }, {
          $setOnInsert: { _id: grantIdDigest, createdAt: prior?.createdAt ?? now, reason: prior?.reason ?? reason, ...(eventId ? { auditEventId: eventId } : {}) },
          $max: { purgeAt },
        }, { upsert: true, session });
      } catch (error) {
        // Concurrent first inserts for an already purged Grant can race on either
        // unique tombstone key. Repeat the entire transaction on a fresh snapshot.
        if (error instanceof MongoServerError && error.code === 11000 &&
          (error.keyValue?._id === grantIdDigest || error.keyValue?.grantIdDigest === grantIdDigest)) {
          error.addErrorLabel('TransientTransactionError');
        }
        throw error;
      }
    }
    // Children keep their individual purgeAt deadlines, including retained replay
    // evidence. Grant denial never needs to scan or update the token family.
    await this.db.collection('portal_sessions').updateMany({ grantIds: grantId, revokedAt: { $exists: false } }, { $set: { revokedAt: now } }, { session });
    if (event) {
      if (deferAudit) await this.db.collection('grant_revocation_outbox').insertOne(event, { session });
      else await this.audit.append(event, session);
    }
    return eventId ?? null;
  }

  async account(userId: string, reason: string, session: ClientSession, actor = userId): Promise<void> {
    await this.db.collection('users').updateOne({ _id: userId }, { $inc: { sessionVersion: 1 }, $currentDate: { updatedAt: true } }, { session });
    await this.db.collection('portal_sessions').updateMany({ userId, revokedAt: { $exists: false } }, { $currentDate: { revokedAt: true } }, { session });
    await this.db.collection('authentication_transactions').updateMany({ userId }, { $set: { stage: 'aborted' }, $inc: { version: 1 } }, { session });
    // OIDC objects capture the account version when first created; a racing old write cannot refresh it.
    await this.db.collection('oidc_objects').updateMany({ accountId: userId, destroyedAt: { $exists: false } }, { $currentDate: { destroyedAt: true } }, { session });
    await this.audit.record({ actor, target: userId, action: 'account.sessions_revoked', metadata: { reason } }, session);
  }
}
