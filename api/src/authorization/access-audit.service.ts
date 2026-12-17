import { Injectable } from '@nestjs/common';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';

interface AccessAttempt { operation: string; actor?: string }
const denialReasons = new Set([
  'forbidden', 'unauthenticated', 'account_unavailable', 'invalid_browser',
  'invalid_origin', 'invalid_csrf', 'step_up_required', 'password_step_up_required',
  'recovery_restricted', 'last_security_admin', 'last_super_admin', 'last_org_owner',
  'base_role', 'independent_review', 'separation_of_duties',
  'review_expired', 'recovery_unavailable', 'factor_required', 'password_required',
  'portal_client', 'recovery_changed',
]);

@Injectable()
export class AccessAuditService {
  private readonly attempts = new WeakMap<object, AccessAttempt>();

  constructor(private readonly audit: AuditService) {}

  begin(request: object, operation: string): void {
    // Operation names come from controller/handler metadata, never the URL or body.
    this.attempts.set(request, { operation: operation.replace(/[^A-Za-z0-9_.]/g, '').slice(0, 128) });
  }

  identify(request: object, actor: string): void {
    const attempt = this.attempts.get(request);
    if (attempt) attempt.actor = actor;
  }

  async rejected(request: object, error: unknown): Promise<void> {
    const attempt = this.attempts.get(request);
    this.attempts.delete(request);
    if (!attempt || !(error instanceof ApiError) || !denialReasons.has(error.code)) return;
    // The HTTP exception boundary runs after a rejected service transaction has
    // rolled back. This event must not be rolled back with the denied mutation.
    await this.audit.record({
      actor: attempt.actor, target: attempt.operation, action: 'authorization.rejected',
      outcome: 'failure', metadata: { reason: error.code },
    });
  }
}
