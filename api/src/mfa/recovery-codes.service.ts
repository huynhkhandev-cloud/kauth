import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AuditService } from '../audit/audit.service.js';
import { invalidCredentials } from '../common/errors.js';

@Injectable()
export class RecoveryCodesService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly audit: AuditService) {}

  async replace(userId: string, session: ClientSession): Promise<string[]> {
    const codes = Array.from({ length: 10 }, () => this.keys.random(16)); const setId = randomUUID();
    await this.db.collection('recovery_codes').deleteMany({ userId }, { session });
    await this.db.collection('recovery_codes').insertMany(codes.map((code) => ({ _id: randomUUID(), userId, setId, digest: this.keys.digest('recovery', code), createdAt: new Date() })), { session });
    // This also covers first TOTP enrollment, which keeps the current sign-in's
    // credential version. An older manual review must not remove the new factor.
    const invalidated = await this.db.collection('recovery_requests').updateMany({ userId, status: { $in: ['pending', 'approved'] } }, { $set: { status: 'cancelled' } }, { session });
    if (invalidated.modifiedCount) await this.audit.record({ actor: userId, target: userId, action: 'recovery.invalidated', metadata: { reason: 'recovery_codes_replaced', count: invalidated.modifiedCount } }, session);
    await this.audit.record({ actor: userId, target: userId, action: 'mfa.recovery_codes_replaced' }, session);
    return codes;
  }

  async consume(userId: string, code: string, session: ClientSession): Promise<Date> {
    const used = await this.db.collection('recovery_codes').findOneAndUpdate({
      userId, digest: { $in: this.keys.digests('recovery', code) }, usedAt: { $exists: false },
    }, { $currentDate: { usedAt: true } }, { session, returnDocument: 'after', projection: { usedAt: 1 } });
    if (!used?.usedAt) throw invalidCredentials();
    await this.audit.record({ actor: userId, target: userId, action: 'mfa.recovery_code_consumed' }, session);
    return used.usedAt;
  }
}
