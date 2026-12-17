import 'reflect-metadata';
import { Logger, type ArgumentsHost } from '@nestjs/common';
import { MongoError, MongoErrorLabel, MongoWriteConcernError } from 'mongodb';
import { describe, expect, it, vi } from 'vitest';
import type { AuditService } from '../src/audit/audit.service.js';
import { AccessAuditService } from '../src/authorization/access-audit.service.js';
import { ApiError } from '../src/common/errors.js';
import { ApiExceptionFilter } from '../src/common/exception.filter.js';

function fixture() {
  const record = vi.fn<AuditService['record']>().mockResolvedValue('test-event');
  const access = new AccessAuditService({ record } as unknown as AuditService);
  const request = { body: { password: 'synthetic-password' }, headers: { cookie: 'synthetic-cookie' }, url: '/path?token=synthetic-token' };
  const response = { locals: { requestId: 'test-request' }, headersSent: false, setHeader: vi.fn(), status: vi.fn(), json: vi.fn(), end: vi.fn() };
  response.status.mockReturnValue(response);
  const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as unknown as ArgumentsHost;
  return { record, access, request, response, host };
}

describe('protected-route denial audit', () => {
  it.each([
    { name: 'MongoWaitQueueTimeoutError' }, { name: 'MongoPoolClearedError' }, { name: 'TimeoutError' },
    { name: 'MongoServerError', code: 50 }, { name: 'MongoServerError', code: 189 }, { name: 'MongoServerError', code: 11602 },
    { name: 'MongoServerError', code: 239 }, { name: 'MongoServerError', code: 246 },
  ])('returns a bounded 503 on $name (case %#)', async (cause) => {
    const { access, response, host } = fixture();
    await new ApiExceptionFilter(access).catch({ ...cause, message: 'private connection details' }, host);
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(response.json).toHaveBeenCalledWith({ error: { code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: 'test-request' } });
  });
  it.each([[13, 500], [11000, 409]])('preserves the HTTP status for MongoDB code %i', async (code, status) => {
    const { access, response, host } = fixture();
    await new ApiExceptionFilter(access).catch({ name: 'MongoServerError', code, message: 'private detail' }, host);
    expect(response.status).toHaveBeenCalledWith(status);
    expect(response.setHeader).not.toHaveBeenCalledWith('Retry-After', expect.anything());
  });
  it.each([MongoErrorLabel.UnknownTransactionCommitResult, MongoErrorLabel.TransientTransactionError])(
    'returns 503 when the driver propagates %s without a numeric code', async (label) => {
      const { access, response, host } = fixture();
      const error = new MongoError('private transaction details');
      error.addErrorLabel(label);
      await new ApiExceptionFilter(access).catch(error, host);
      expect(response.status).toHaveBeenCalledWith(503);
      expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '5');
      expect(response.json).toHaveBeenCalledWith({ error: { code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: 'test-request' } });
    },
  );
  it.each([[64, 503], [100, 500]])('classifies write concern code %i by its cause', async (code, status) => {
    const { access, response, host } = fixture();
    const error = new MongoWriteConcernError({ ok: 1, writeConcernError: { code, errmsg: 'private write details' } });
    await new ApiExceptionFilter(access).catch(error, host);
    expect(response.status).toHaveBeenCalledWith(status);
    expect(JSON.stringify(response.json.mock.calls)).not.toContain('private write details');
  });
  it.each(['last_security_admin', 'forbidden', 'step_up_required', 'invalid_csrf', 'recovery_changed'])('records %s once without request content', async (reason) => {
    const { access, request, record } = fixture();
    access.begin(request, 'AdminController.status');
    access.identify(request, 'synthetic-user-id');
    const error = new ApiError(reason, 'synthetic-error-detail', 403);
    await access.rejected(request, error);
    await access.rejected(request, error);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith({ actor: 'synthetic-user-id', target: 'AdminController.status', action: 'authorization.rejected', outcome: 'failure', metadata: { reason } });
    expect(JSON.stringify(record.mock.calls)).not.toMatch(/synthetic-password|synthetic-cookie|synthetic-token|synthetic-error-detail/);
  });

  it('does not attribute an invalid session to a submitted actor', async () => {
    const { access, request, record } = fixture();
    Object.assign(request.body, { actor: 'forged-actor' });
    access.begin(request, 'AdminController.users');
    await access.rejected(request, new ApiError('unauthenticated', 'Sign in.', 401));
    expect(record.mock.calls[0][0].actor).toBeUndefined();
    expect(JSON.stringify(record.mock.calls)).not.toContain('forged-actor');
  });

  it('leaves public-route and ordinary validation failures to their own audit paths', async () => {
    const { access, request, record } = fixture();
    await access.rejected(request, new ApiError('forbidden', 'Denied.', 403));
    access.begin(request, 'AccountController.profile');
    await access.rejected(request, new ApiError('invalid_input', 'Invalid.', 400));
    expect(record).not.toHaveBeenCalled();
  });

  it('waits for audit persistence before sending the denial response', async () => {
    const { access, request, record, response, host } = fixture();
    let resolve!: (id: string) => void;
    record.mockReturnValueOnce(new Promise<string>((done) => { resolve = done; }));
    access.begin(request, 'AdminController.status');
    const handling = new ApiExceptionFilter(access).catch(new ApiError('last_security_admin', 'Denied.', 409), host);
    expect(response.json).not.toHaveBeenCalled();
    resolve('persisted-event');
    await handling;
    expect(response.status).toHaveBeenCalledWith(409);
    expect(response.json).toHaveBeenCalledTimes(1);
  });

  it('returns a bounded 503 and fixed log message when audit persistence fails', async () => {
    const { access, request, record, response, host } = fixture();
    const log = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    record.mockRejectedValueOnce(new Error('synthetic-secret-from-database'));
    access.begin(request, 'AdminController.status');
    await new ApiExceptionFilter(access).catch(new ApiError('last_security_admin', 'Denied.', 409), host);
    expect(response.status).toHaveBeenCalledWith(503);
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '5');
    expect(response.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(response.json).toHaveBeenCalledWith({ error: { code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: 'test-request' } });
    expect(log).toHaveBeenCalledWith('Authorization rejection audit could not be persisted.');
    expect(JSON.stringify([response.json.mock.calls, log.mock.calls])).not.toContain('synthetic-secret-from-database');
  });
});
