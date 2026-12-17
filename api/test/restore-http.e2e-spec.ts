import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClientsService } from '../src/clients/clients.service.js';
import { RESTORE_PHASES, RESTORE_STATE_ID, type RestoreState } from '../src/database/restore-state.js';
import { HealthService } from '../src/health/health.service.js';
import { ProviderService } from '../src/oidc/provider.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';

describe('restore maintenance at the running HTTP boundary', () => {
  let fixture: HttpFixture;
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => { await fixture.reset(); });
  afterAll(async () => { await fixture?.close(); });

  // State is deliberately injected to isolate the runtime gate. This does not run
  // a restore or attest to a completed reconciliation; the integration suite exercises phases.
  async function maintenance(status: RestoreState['status']) {
    const now = new Date();
    const record: RestoreState = {
      _id: RESTORE_STATE_ID, format: 1, version: 1, operationId: randomUUID(), status,
      factorPolicy: 'reenroll', phase: status === 'invalidating' ? 0 : RESTORE_PHASES.length,
      processed: status === 'invalidating' ? {} : Object.fromEntries(RESTORE_PHASES.map(phase => [phase, 0])),
      startedAt: now, updatedAt: now,
      ...(status === 'complete' ? { completedAt: now, reviewReference: 'SYNTHETIC-HTTP-REVIEW' } : {}),
    };
    await fixture.database.connection.db!.collection<RestoreState>('system_state').insertOne(record);
    return record;
  }

  function coldReadiness() {
    return new HealthService(fixture.database, fixture.app.get(ProviderService), fixture.app.get(ClientsService), fixture.app.get(KeyringService));
  }

  it.each([
    { ok: 1, isWritablePrimary: true },
    { ok: 1, setName: 'fixture', isWritablePrimary: false },
  ])('checks the writable replica-set primary even after a successful readiness probe (%j)', async (reply) => {
    const path = '/api/v1/health/ready';
    await fixture.request('get', path).expect(200);
    const command = vi.spyOn(fixture.database.connection.db!, 'command').mockResolvedValueOnce(reply);
    try {
      await fixture.request('get', '/api/v1/health/live').expect(200);
      expect(command).not.toHaveBeenCalled();
      const failure = await fixture.request('get', path).expect(503).expect('Retry-After', '5');
      expect(failure.body.error).toEqual({
        code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: failure.headers['x-request-id'],
      });
      expect(command).toHaveBeenCalledWith({ hello: 1 }, { readPreference: 'primary', signal: expect.any(AbortSignal) });
    } finally { command.mockRestore(); }
    await fixture.request('get', path).expect(200);
  });

  it('shares the catalog scan and rejects all waiters if restore starts during validation', async () => {
    const health = coldReadiness();
    const clients = fixture.app.get(ClientsService);
    const check = clients.assertPortalConfiguration.bind(clients);
    const portal = vi.spyOn(clients, 'assertPortalConfiguration').mockImplementationOnce(async (...args) => {
      await check(...args);
      await maintenance('reconciling');
    });
    try {
      const results = await Promise.allSettled(Array.from({ length: 8 }, () => health.ready()));
      for (const result of results) expect(result).toMatchObject({ status: 'rejected', reason: { code: 'unavailable', status: 503 } });
      expect(portal).toHaveBeenCalledTimes(1);
      // An offline operator completed reconciliation in this isolated database.
      await fixture.database.connection.db!.collection<RestoreState>('system_state').updateOne({ _id: RESTORE_STATE_ID }, {
        $set: { status: 'complete', completedAt: new Date(), reviewReference: 'SYNTHETIC-READINESS-REVIEW' },
      });
      await expect(health.ready()).resolves.toEqual({ status: 'ready' });
      await expect(health.ready()).resolves.toEqual({ status: 'ready' });
      expect(portal).toHaveBeenCalledTimes(2);
    } finally { portal.mockRestore(); }
  });

  it('returns a bounded failure when the readiness budget expires and allows a fresh check', async () => {
    const health = coldReadiness();
    const clients = fixture.app.get(ClientsService);
    const check = clients.assertPortalConfiguration.bind(clients);
    const deadline = new AbortController();
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => ms === 10000 ? deadline.signal : originalTimeout(ms));
    const portal = vi.spyOn(clients, 'assertPortalConfiguration').mockImplementationOnce((session, signal) => {
      expect(signal).toBe(deadline.signal);
      deadline.abort(new Error('Synthetic private dependency detail'));
      return check(session, signal);
    });
    try {
      await expect(health.ready()).rejects.toMatchObject({ code: 'unavailable', status: 503, publicMessage: 'The service is temporarily unavailable.' });
      expect(portal).toHaveBeenCalledTimes(1);
      expect(deadline.signal.aborted).toBe(true);
    } finally { portal.mockRestore(); timeout.mockRestore(); }
    await expect(health.ready()).resolves.toEqual({ status: 'ready' });
  });

  it.each(['invalidating', 'reconciling', 'invalid-record', 'incomplete-history'] as const)('blocks dynamic routes and warm readiness during %s while retaining liveness', async (condition) => {
    const health = fixture.app.get(HealthService);
    await expect(health.ready()).resolves.toEqual({ status: 'ready' });
    await fixture.request('get', '/api/v1/health/ready').expect(200);
    if (condition === 'incomplete-history') {
      await maintenance('complete');
      await fixture.database.connection.db!.collection<RestoreState>('system_state').updateOne({ _id: RESTORE_STATE_ID }, { $unset: { 'processed.users': '' } });
    } else if (condition === 'invalid-record') {
      await maintenance('invalidating');
      await fixture.database.connection.db!.collection<{ _id: string; format: number }>('system_state').updateOne({ _id: RESTORE_STATE_ID }, { $set: { format: 2 } });
    } else await maintenance(condition);
    const expectedCode = condition === 'invalid-record' || condition === 'incomplete-history' ? 'restore_state_invalid' : 'restore_reconciliation_required';
    await expect(fixture.app.get(ProviderService).onModuleInit()).rejects.toMatchObject({ code: expectedCode });
    // The direct call checks the same warm cache that HTTP readiness uses.
    await expect(health.ready()).rejects.toMatchObject({ code: 'unavailable' });
    for (const path of [
      '/api/v1/health/ready', '/API/V1/HEALTH/READY/', '/api/v1/security/csrf',
      '/api/v1/internal/users', '/API/V1/INTERNAL/USERS/', '/api/v1/internal/openapi.json',
      '/api/v1/portal/auth/start?destination=internal',
      '/interaction/synthetic/context', '/INTERACTION/synthetic/context/',
    ]) {
      const response = await fixture.request('get', path).expect(503);
      expect(response.body).toEqual({ error: { code: 'unavailable', message: 'The service is temporarily unavailable.', requestId: response.headers['x-request-id'] } });
      expect(response.headers['retry-after']).toBe('5'); expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    // Maintenance precedes body parsing, protocol processing and authorization.
    const mutation = await fixture.request('post', '/API/V1/INTERNAL/USERS/INVITATIONS/').set('Content-Type', 'application/json').send('{').expect(503);
    expect(mutation.body.error.code).toBe('unavailable');
    for (const [method, path] of [
      ['get', '/oidc/.well-known/openid-configuration'], ['get', '/.WELL-KNOWN/OAUTH-AUTHORIZATION-SERVER/OIDC/'],
      ['get', '/oidc/jwks'], ['post', '/OIDC/TOKEN/'], ['post', '/oidc/token/revocation'], ['post', '/oidc/token/introspection'],
    ] as const) {
      const request = fixture.request(method, path);
      if (method === 'post') request.type('form').send({ grant_type: 'authorization_code' });
      const response = await request.expect(503).expect('Retry-After', '5').expect('Cache-Control', 'no-store').expect('Content-Type', /json/);
      expect(response.body).toEqual({ error: 'temporarily_unavailable', error_description: expect.any(String) });
      expect(response.headers['x-request-id']).toBeTruthy();
      expect(response.headers.location).toBeUndefined();
      expect(response.headers['set-cookie']).toBeUndefined();
    }
    const auth = await fixture.request('get', '/OIDC/AUTH/?state=private-fixture-value').expect(503).expect('Content-Type', /html/);
    expect(auth.text).toContain('temporarily_unavailable');
    expect(auth.text).not.toContain('private-fixture-value');
    expect(auth.headers.location).toBeUndefined();
    await fixture.request('head', '/OIDC/AUTH/').expect(503).expect('Retry-After', '5').expect('Content-Type', /html/);
    for (const path of ['/api/v1/health/live', '/API/V1/HEALTH/LIVE/']) {
      const response = await fixture.request('get', path).expect(200);
      expect(response.body).toEqual({ status: 'alive' });
      await fixture.request('head', path).expect(200);
    }
    expect(await fixture.database.collection('browser_bindings').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('portal_login_transactions').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('invitations').countDocuments({})).toBe(0);
  }, 60000);

  it('reopens dynamic requests after completed state is visible without bypassing normal authorization', async () => {
    const record = await maintenance('reconciling');
    await fixture.request('get', '/api/v1/security/csrf').expect(503);
    // Only this owned fixture record is changed; no operator command or real review is implied.
    await fixture.database.connection.db!.collection<RestoreState>('system_state').updateOne({ _id: record._id }, {
      $set: { status: 'complete', completedAt: new Date(), reviewReference: 'SYNTHETIC-HTTP-REVIEW' }, $inc: { version: 1 },
    });
    await fixture.request('get', '/api/v1/health/ready').expect(200);
    const discovery = await fixture.request('get', '/oidc/.well-known/openid-configuration').expect(200);
    expect(discovery.body.issuer).toBe(fixture.settings.issuer);
    const browser = await fixture.request('get', '/api/v1/security/csrf').expect(200);
    expect(browser.body.csrfToken).toEqual(expect.any(String));
    const protectedResponse = await fixture.request('get', '/api/v1/internal/users').expect(401);
    expect(protectedResponse.body.error.code).toBe('unauthenticated');
  });
});
