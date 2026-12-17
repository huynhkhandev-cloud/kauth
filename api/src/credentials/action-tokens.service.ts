import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession, Filter } from 'mongodb';
import { Database } from '../database/database.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { expiredAction } from '../common/errors.js';
import type { ActionToken, User } from '../database/entities.js';
import { verifiedEmailFilter } from '../users/email-verification.js';

@Injectable()
export class ActionTokensService {
  constructor(private readonly db: Database, private readonly keys: KeyringService) {}

  async issue(user: User, purpose: ActionToken['purpose'], session: ClientSession, payload?: unknown): Promise<string> {
    // Serialize issuance even when no earlier token exists. This counter does not revoke
    // sessions or credentials: requesting a reset must not sign the account owner out.
    const account = await this.db.collection('users').findOneAndUpdate({
      _id: user._id, status: 'active', emailNormalized: user.emailNormalized,
      ...(purpose === 'email_verify' ? {} : verifiedEmailFilter),
      credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { $inc: { actionTokenVersion: 1 }, $currentDate: { updatedAt: true } }, {
      session, returnDocument: 'after', projection: { _id: 0, updatedAt: 1 },
    });
    if (!account) throw expiredAction();
    const raw = this.keys.random(); const id = randomUUID(); const now = account.updatedAt;
    const binding = purpose === 'email_verify' ? user.emailNormalized : payload;
    await this.db.collection('action_tokens').updateMany({ userId: user._id, purpose, consumedAt: { $exists: false } }, { $set: { consumedAt: now } }, { session });
    await this.db.collection('action_tokens').insertOne({
      _id: id, digest: this.keys.digest('action', raw), purpose, userId: user._id,
      credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
      ...(binding !== undefined ? { payload: this.keys.seal(binding, `action:${id}`) } : {}),
      createdAt: now, expiresAt: new Date(now.getTime() + 900000), purgeAt: new Date(now.getTime() + 86400000),
    }, { session });
    return raw;
  }

  private pending(filter: Filter<ActionToken>): Filter<ActionToken> {
    return { ...filter, consumedAt: { $exists: false }, $expr: { $gt: ['$expiresAt', '$$NOW'] } };
  }

  private binding(action: ActionToken): Filter<ActionToken> {
    return {
      _id: action._id, digest: action.digest, purpose: action.purpose, userId: action.userId,
      credentialVersion: action.credentialVersion, sessionVersion: action.sessionVersion, expiresAt: action.expiresAt,
    };
  }

  async find(raw: string, purpose: ActionToken['purpose'], session?: ClientSession): Promise<ActionToken> {
    const action = await this.db.collection('action_tokens').findOne(this.pending({
      digest: { $in: this.keys.digests('action', raw) }, purpose, expiresAt: { $type: 'date' },
    }), { session });
    if (!action) throw expiredAction();
    return action;
  }

  async assertPending(action: ActionToken, session: ClientSession): Promise<void> {
    const match = await this.db.collection('action_tokens').findOne(this.pending(this.binding(action)), { session, projection: { _id: 1 } });
    if (!match) throw expiredAction();
  }

  async consume(action: ActionToken, session: ClientSession): Promise<void> {
    const result = await this.db.collection('action_tokens').updateOne(this.pending(this.binding(action)), {
      $currentDate: { consumedAt: true },
    }, { session });
    if (result.modifiedCount !== 1) throw expiredAction();
    this.db.checkCommitTime(session, (now) => {
      if (now >= action.expiresAt) throw expiredAction();
    });
  }
}
