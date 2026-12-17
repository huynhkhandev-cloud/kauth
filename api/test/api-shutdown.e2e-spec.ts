import { expect, it, vi } from 'vitest';
import { GrantAuditRecoveryService } from '../src/audit/grant-audit-recovery.service.js';
import { HealthService } from '../src/health/health.service.js';
import { createHttpFixture } from './support/http-fixture.js';

it('finishes an admitted readiness check and rejects new work while the API shuts down', async () => {
  const fixture = await createHttpFixture();
  try {
    const bindings = fixture.database.collection('browser_bindings');
    const before = await bindings.countDocuments();
    const health = fixture.app.get(HealthService);
    const ready = health.ready.bind(health);
    const recovery = fixture.app.get(GrantAuditRecoveryService);
    const stopRecovery = recovery.onModuleDestroy.bind(recovery);
    let resume!: () => void;
    const checkedDuringShutdown = new Promise<void>((resolve) => { resume = resolve; });
    let closing: Promise<void> | undefined;
    const late: { status: number; connection: string | undefined }[] = [];
    vi.spyOn(recovery, 'onModuleDestroy').mockImplementationOnce(async () => {
      try {
        for (const path of ['/api/v1/health/ready', '/api/v1/security/csrf']) {
          const response = await fixture.request('get', path);
          late.push({ status: response.status, connection: response.headers.connection });
        }
      } finally {
        resume();
        await stopRecovery();
      }
    });
    vi.spyOn(health, 'ready').mockImplementationOnce(async () => {
      closing = fixture.stopApi();
      await Promise.race([checkedDuringShutdown, closing]);
      return ready();
    });
    const admitted = await fixture.request('get', '/api/v1/health/ready').expect(200);
    expect(admitted.body).toEqual({ status: 'ready' });
    await closing;
    expect(late).toEqual([{ status: 503, connection: 'close' }, { status: 503, connection: 'close' }]);
    expect(await bindings.countDocuments()).toBe(before);
    expect(fixture.app.getHttpServer().listening).toBe(false);
  } finally { await fixture.close(); }
});
