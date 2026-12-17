import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClientSession, MongoServerError } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { tokenRequest } from './support/oidc-flow.js';
import { configureOperatorFixture, invokeOperator, restoreOperatorEnvironment } from './support/operator-cli.js';

describe('operator client credentials and protected result files', () => {
  let fixture: HttpFixture;
  let directory: string;
  let databaseName: string;
  let clientId: string;
  let input: string;
  const redirectUri = 'https://client.example.test/callback';
  const newPath = () => join(directory, `${randomUUID()}.json`);
  const create = (path: string) => invokeOperator('client:create', '--confirm-database', databaseName, '--input', input, '--output', path);
  const rotate = (path: string) => invokeOperator('client:rotate', '--confirm-database', databaseName, '--client-id', clientId, '--output', path);
  const policy = () => fixture.database.collection('client_policies').findOne({ clientId });
  const audits = (action: string) => fixture.database.collection('audit_events').countDocuments({ target: clientId, actor: 'operator:cli', action });

  beforeAll(async () => {
    fixture = await createHttpFixture();
    ({ directory, databaseName } = configureOperatorFixture(fixture));
  });
  beforeEach(async () => {
    await fixture.reset();
    clientId = `fixture-${randomUUID()}`;
    input = newPath();
    await writeFile(input, JSON.stringify({ clientId, name: 'Fixture relying party', redirectUris: [redirectUri], scopes: ['openid'] }), { flag: 'wx', mode: 0o600 });
  });
  afterAll(async () => {
    restoreOperatorEnvironment();
    await fixture?.close();
  });

  async function credential(path: string, invocation: Awaited<ReturnType<typeof invokeOperator>>) {
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const result = JSON.parse(await readFile(path, 'utf8'));
    const secret: unknown = result.clientSecret;
    if (typeof secret !== 'string' || !secret.length) throw new Error('Missing synthetic client secret in the protected result.');
    expect((invocation.output + invocation.error).includes(secret)).toBe(false);
    return { result, secret };
  }

  async function authenticate(secret: string, accepted: boolean) {
    const response = await tokenRequest(fixture, { clientId, secret, redirectUri }, {
      grant_type: 'authorization_code', code: randomUUID(), code_verifier: randomBytes(32).toString('base64url'), redirect_uri: redirectUri,
    }).expect(accepted ? 400 : 401);
    expect(response.body.error).toBe(accepted ? 'invalid_grant' : 'invalid_client');
  }

  // Intercept the first commit after publication. Abort its real transaction and
  // give withTransaction the driver's retry label so it executes the body again.
  function retryFirstCommit(afterPublication: () => Promise<void>) {
    return vi.spyOn(ClientSession.prototype, 'commitTransaction').mockImplementationOnce(async function (this: ClientSession) {
      try { await afterPublication(); } finally { await this.abortTransaction(); }
      throw new MongoServerError({ message: 'Fixture retry after publication', errorLabels: ['TransientTransactionError'] });
    });
  }

  it('rolls back on an occupied path and publishes stable credentials across retries', async () => {
    const occupied = newPath();
    await writeFile(occupied, 'existing bytes', { flag: 'wx', mode: 0o600 });
    expect((await create(occupied)).error).toContain('[operator_output]');
    expect(await readFile(occupied, 'utf8')).toBe('existing bytes');
    expect(await policy()).toBeNull();
    expect(await audits('client.created')).toBe(0);

    const registration = newPath();
    let firstResult = '';
    const creation = retryFirstCommit(async () => { firstResult = await readFile(registration, 'utf8'); });
    let created: Awaited<ReturnType<typeof invokeOperator>>;
    try {
      created = await create(registration);
      expect(created).toMatchObject({ code: 0, error: '' });
      expect(creation.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally { creation.mockRestore(); }
    const original = await credential(registration, created);
    expect(firstResult === await readFile(registration, 'utf8')).toBe(true);
    expect(original.result.client).toMatchObject({ clientId, id: (await policy())?._id, version: 1 });
    expect(original.result.client.metadata.client_secret).toBeUndefined();
    expect(await audits('client.created')).toBe(1);
    const duplicateOutput = newPath();
    expect((await create(duplicateOutput)).error).toContain('[client_conflict]');
    await expect(stat(duplicateOutput)).rejects.toMatchObject({ code: 'ENOENT' });

    expect((await rotate(occupied)).error).toContain('[operator_output]');
    expect(await readFile(occupied, 'utf8')).toBe('existing bytes');
    expect((await policy())?.version).toBe(1);
    expect(await audits('client.secret_rotated')).toBe(0);
    await authenticate(original.secret, true);

    const replacement = newPath();
    const rotation = retryFirstCommit(async () => { firstResult = await readFile(replacement, 'utf8'); });
    let rotated: Awaited<ReturnType<typeof invokeOperator>>;
    try {
      rotated = await rotate(replacement);
      expect(rotated).toMatchObject({ code: 0, error: '' });
      expect(rotation.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally { rotation.mockRestore(); }
    const next = await credential(replacement, rotated);
    expect(next.result.clientId).toBe(clientId);
    expect(firstResult === await readFile(replacement, 'utf8')).toBe(true);
    expect((await policy())?.version).toBe(2);
    expect(await audits('client.secret_rotated')).toBe(1);
    await authenticate(original.secret, false);
    await authenticate(next.secret, true);
  }, 90000);

  it('requires identical result bytes when retrying a client registration', async () => {
    await writeFile(input, JSON.stringify({ clientId, name: 'Fixture \uFFFD', redirectUris: [redirectUri], scopes: ['openid'] }));
    const path = newPath();
    const retry = retryFirstCommit(async () => {
      const original = await readFile(path);
      const marker = Buffer.from('\uFFFD', 'utf8');
      const offset = original.indexOf(marker);
      if (offset < 0) throw new Error('Missing Unicode marker in the client name.');
      const damaged = Buffer.concat([original.subarray(0, offset), Buffer.from([0xff]), original.subarray(offset + marker.length)]);
      await writeFile(path, damaged);
    });
    try {
      const failed = await create(path);
      expect(failed.code).toBe(1);
      expect(failed.error).toContain('[operator_output]');
      expect(failed.error).toContain('Confirm the active credential');
    } finally { retry.mockRestore(); }
    expect((await readFile(path)).includes(0xff)).toBe(true);
    expect(await policy()).toBeNull();
    expect(await audits('client.created')).toBe(0);
  });

  it('aborts a retried rotation if the candidate file changed', async () => {
    const registration = newPath();
    const created = await create(registration);
    expect(created.code).toBe(0);
    const original = await credential(registration, created);
    const path = newPath();
    let candidate = '';
    const retry = retryFirstCommit(async () => {
      candidate = JSON.parse(await readFile(path, 'utf8')).clientSecret;
      await writeFile(path, 'changed fixture output');
    });
    try {
      const failed = await rotate(path);
      expect(failed.code).toBe(1);
      expect(failed.error).toContain('[operator_output]');
      expect(failed.error).toContain('Confirm the active credential');
      expect(candidate.length).toBeGreaterThan(0);
      expect((failed.output + failed.error).includes(candidate)).toBe(false);
    } finally { retry.mockRestore(); }
    expect((await policy())?.version).toBe(1);
    expect(await audits('client.secret_rotated')).toBe(0);
    await authenticate(original.secret, true);
    await authenticate(candidate, false);
  });

  it('leaves a private but inactive candidate if syncing its directory fails', async () => {
    const path = newPath();
    vi.doMock('node:fs', async (original) => {
      const fs = await original<typeof import('node:fs')>();
      return { ...fs, fsyncSync(fd: number) {
        if (fs.fstatSync(fd).isDirectory()) throw new Error('Fixture directory sync failure');
        fs.fsyncSync(fd);
      } };
    });
    try {
      const failed = await create(path);
      expect(failed.code).toBe(1);
      expect(failed.error).toContain('[operator_output]');
      const candidate = await credential(path, failed);
      expect(candidate.result.client.clientId).toBe(clientId);
      expect(await policy()).toBeNull();
      expect(await audits('client.created')).toBe(0);
    } finally { vi.doUnmock('node:fs'); }
  });

  it('retains the credential if the commit succeeds but its caller receives an error', async () => {
    const path = newPath();
    const commit = ClientSession.prototype.commitTransaction;
    const acknowledgment = vi.spyOn(ClientSession.prototype, 'commitTransaction').mockImplementationOnce(async function (this: ClientSession, options) {
      await commit.call(this, options);
      throw new MongoServerError({ message: 'Fixture lost final acknowledgment' });
    });
    let failed: Awaited<ReturnType<typeof invokeOperator>>;
    try { failed = await create(path); } finally { acknowledgment.mockRestore(); }
    expect(failed.code).toBe(1);
    expect(failed.error).toContain('Confirm the active credential');
    const candidate = await credential(path, failed);
    expect((await policy())?._id).toBe(candidate.result.client.id);
    expect(await audits('client.created')).toBe(1);
    await authenticate(candidate.secret, true);
  });

  it('reserves first portal registration for provisioning and validates later policy edits before commit', async () => {
    clientId = fixture.settings.get('KSSO_PORTAL_CLIENT_ID');
    const portalInput = {
      clientId, name: 'Reviewed portal name', scopes: ['openid', 'profile', 'email'],
      requireMfa: true, consent: 'trusted', tokenEndpointAuthMethod: 'client_secret_basic',
      redirectUris: [`${fixture.settings.origin}/api/v1/portal/auth/callback`],
      postLogoutRedirectUris: [`${fixture.settings.origin}/signed-out`],
    };
    await fixture.database.collection('client_policies').deleteOne({ clientId });
    const originalAuditCount = await audits('client.created');
    await writeFile(input, JSON.stringify(portalInput));
    const path = newPath();
    expect((await create(path)).error).toContain('[portal_client]');
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await policy()).toBeNull();
    expect(await audits('client.created')).toBe(originalAuditCount);

    const provision = () => invokeOperator('portal:provision', '--confirm-database', databaseName);
    const first = await provision();
    const again = await provision();
    expect(JSON.parse(first.output)).toMatchObject({ created: true, clientId });
    expect(JSON.parse(again.output)).toEqual({ created: false, clientId });
    expect(await audits('client.created')).toBe(originalAuditCount + 1);
    const initial = await policy();
    expect(initial?.version).toBe(1);

    const update = () => invokeOperator('client:update', '--input', input, '--confirm-database', databaseName);
    for (const change of [{ requireMfa: false }, { redirectUris: [redirectUri] }, { tokenEndpointAuthMethod: 'client_secret_post' }]) {
      await writeFile(input, JSON.stringify({ ...portalInput, version: 1, ...change }));
      const rejected = await update();
      expect(rejected.code).toBe(1);
      expect(rejected.error).toContain('[portal_client]');
    }
    expect(await policy()).toEqual(initial);
    expect(await audits('client.updated')).toBe(0);
    await writeFile(input, JSON.stringify({ ...portalInput, version: 1 }));
    const edited = await update();
    expect(edited.code).toBe(0);
    expect(JSON.parse(edited.output).client).toMatchObject({ name: portalInput.name, version: 2 });
    expect(await audits('client.updated')).toBe(1);
  }, 90000);
});
