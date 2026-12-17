import { Catch, HttpException, Logger, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { ApiError, isDependencyUnavailable, isDuplicate, retryAfterSeconds } from './errors.js';
import { AccessAuditService } from '../authorization/access-audit.service.js';

export function writeApiError(error: unknown, res: Response): void {
  if (res.headersSent) { res.end(); return; }
  let status = 500; let code = 'internal_error'; let message = 'The request could not be completed.';
  if (error instanceof ApiError) { status = error.getStatus(); code = error.code; message = error.publicMessage; }
  else if (error instanceof HttpException) {
    status = error.getStatus();
    const known: Record<number, [string, string]> = { 400: ['invalid_input', 'The request contains invalid fields.'], 401: ['unauthenticated', 'Sign in to continue.'], 403: ['forbidden', 'This request is not allowed.'], 404: ['not_found', 'This endpoint was not found.'], 413: ['body_too_large', 'The request body is too large.'], 429: ['rate_limited', 'Too many attempts. Try again later.'] };
    [code, message] = known[status] ?? ['request_failed', 'The request could not be completed.'];
  } else if (isDuplicate(error)) { status = 409; code = 'conflict'; message = 'The request conflicts with existing data.'; }
  else if (error && typeof error === 'object') {
    if ('type' in error && error.type === 'entity.too.large') { status = 413; code = 'body_too_large'; message = 'The request body is too large.'; }
    else if ('type' in error && ['entity.parse.failed', 'encoding.unsupported', 'charset.unsupported', 'request.size.invalid'].includes(String(error.type))) { status = 400; code = 'invalid_input'; message = 'The request body is invalid.'; }
    else if (isDependencyUnavailable(error)) {
      status = 503; code = 'unavailable'; message = 'The service is temporarily unavailable.';
    }
  }
  const requestId = typeof res.locals.requestId === 'string' ? res.locals.requestId : randomUUID();
  const retry = retryAfterSeconds(status, error);
  if (retry !== undefined) res.setHeader('Retry-After', String(retry));
  res.setHeader('Cache-Control', 'no-store');
  const errorPayload: Record<string, unknown> = { code, message, requestId };
  if (error instanceof ApiError && error.details) Object.assign(errorPayload, error.details);
  res.status(status).json({ error: errorPayload });
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(ApiExceptionFilter.name);

  constructor(private readonly accessAudit: AccessAuditService) {}

  async catch(error: unknown, host: ArgumentsHost): Promise<void> {
    const http = host.switchToHttp();
    try { await this.accessAudit.rejected(http.getRequest<object>(), error); }
    catch {
      // Nest does not route an async filter rejection through another filter.
      // Handle audit failure here without logging any request or error content.
      this.logger.error('Authorization rejection audit could not be persisted.');
      error = new ApiError('unavailable', 'The service is temporarily unavailable.', 503);
    }
    writeApiError(error, http.getResponse<Response>());
  }
}
