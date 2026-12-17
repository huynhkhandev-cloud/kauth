import { mkdtemp, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Collection, Db, ListCollectionsCursor, MongoAPIError, MongoClient, MongoServerError } from 'mongodb';
import mongoose from 'mongoose';
import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { RESTORE_STATE_ID, type RestoreState } from '../src/database/restore-state.js';
import { MIGRATION_ID, assertMigrated } from '../src/database/migrations.js';
import { createDatabaseFixture } from './support/database-fixture.js';
import { testDatabaseTarget } from './support/database-target.js';
import { invokeOperator } from './support/operator-cli.js';

it('inspects and migrates an owned replica-set database with database-only configuration', async () => {
  const target = testDatabaseTarget(process.env);
  const fixture = await createDatabaseFixture();
  try {
    const directory = await mkdtemp(join(tmpdir(), 'ksso-migration-config-'));
    try {
      vi.doMock('../src/config/environment.js', async (original) => ({
        ...await original<typeof import('../src/config/environment.js')>(),
        ENV_FILE: join(directory, '.env'),
      }));
      vi.stubEnv('MONGODB_URI', target.uri);
      vi.stubEnv('MONGODB_NAME', target.name);
      vi.stubEnv('MONGODB_USERNAME', '');
      vi.stubEnv('MONGODB_PASSWORD', '');
      vi.stubEnv('MONGODB_MAX_POOL_SIZE', '2');
      // A full application bootstrap must fail before it can open any key file.
      vi.stubEnv('KSSO_PUBLIC_ORIGIN', '');
      const connect = vi.spyOn(MongoClient.prototype, 'connect');
      try {
        for (const query of ['fixtureUnknownOption=private-option', 'appName=', 'tlsInsecure=false&tlsAllowInvalidCertificates=false']) {
          vi.stubEnv('MONGODB_URI', `mongodb://fixture:private-password@127.0.0.1:1/test?tls=true&${query}`);
          const invalid = await invokeOperator('db:status');
          expect(invalid.code).toBe(1);
          expect(invalid.error).toContain('[invalid_configuration] The MongoDB driver rejected its connection settings.');
          expect(invalid.error + invalid.output).not.toMatch(/private-password|private-option|fixtureUnknownOption|127\.0\.0\.1/iu);
        }
        expect(connect).not.toHaveBeenCalled();
        vi.stubEnv('MONGODB_URI', target.uri);
        for (const [error, diagnostic] of [
          [new MongoServerError({ code: 18, errmsg: 'private-connection-detail' }), 'mongodb_authentication_failed'],
          [new MongoServerError({ code: 8000, errmsg: 'private-connection-detail' }), 'mongodb_connection_failed'],
          [new MongoAPIError('private-connection-detail'), 'mongodb_connection_failed'],
        ] as const) {
          connect.mockRejectedValueOnce(error);
          const rejected = await invokeOperator('db:status');
          expect(rejected.code).toBe(1);
          expect(rejected.error).toContain(`[${diagnostic}]`);
          expect(rejected.error + rejected.output).not.toContain('private-connection-detail');
        }
      } finally { connect.mockRestore(); }
      const hello = vi.spyOn(Db.prototype, 'command');
      const close = vi.spyOn(mongoose.Connection.prototype, 'close');
      try {
        hello.mockResolvedValueOnce({ ok: 1, isWritablePrimary: true });
        const standalone = await invokeOperator('db:status');
        expect(standalone.code).toBe(1);
        expect(standalone.error).toContain('[mongodb_replica_set_required]');
        hello.mockResolvedValueOnce({ ok: 1, setName: 'fixture', isWritablePrimary: false });
        const steppingDown = await invokeOperator('db:status');
        expect(steppingDown.code).toBe(1);
        expect(steppingDown.error).toContain('[mongodb_topology_unavailable]');
        hello.mockRejectedValueOnce(new Error('private topology detail'));
        const unavailable = await invokeOperator('db:status');
        expect(unavailable.code).toBe(1);
        expect(unavailable.error).toContain('[mongodb_topology_unavailable]');
        expect(unavailable.error).not.toContain('private topology detail');
        expect(close).toHaveBeenCalledTimes(3);
        expect(fixture.connection.readyState).toBe(1);
      } finally {
        close.mockRestore();
        hello.mockRestore();
      }
      const history = fixture.database.collection('migrations');
      await history.deleteOne({ _id: MIGRATION_ID });
      const incompleteExport = await invokeOperator('audit:export', '--output', directory);
      expect(incompleteExport.code).toBe(1);
      expect(incompleteExport.error).toContain('[database_migrations_required]');
      expect(incompleteExport.output).toBe('');
      const users = fixture.database.collection('users');
      await users.dropIndex('status_page');
      const inspectionStart = Date.now();
      const before = await invokeOperator('db:status');
      const inspectionEnd = Date.now();
      expect(before).toMatchObject({ code: 0, error: '' });
      const report = JSON.parse(before.output);
      expect(report).toMatchObject({
        databaseName: target.name, migrations: expect.arrayContaining([{ id: MIGRATION_ID, state: 'pending' }]),
        catalog: { ready: false, code: 'database_index_mismatch', message: expect.stringContaining('users.status_page') },
      });
      const checkedAt = new Date(report.checkedAt);
      expect(checkedAt.toISOString()).toBe(report.checkedAt);
      expect(checkedAt.getTime()).toBeGreaterThanOrEqual(inspectionStart);
      expect(checkedAt.getTime()).toBeLessThanOrEqual(inspectionEnd);
      expect(await users.indexExists('status_page')).toBe(false);
      // Inspect maintenance while keys are unavailable and migration history and indexes are incomplete.
      const checkpoints = fixture.connection.db!.collection<RestoreState>('system_state');
      const absent = await invokeOperator('auth:restore-status');
      expect(absent).toMatchObject({ code: 0, error: '' });
      expect(JSON.parse(absent.output)).toEqual({ status: 'not_started', trafficBlocked: false });
      const now = new Date();
      const checkpoint: RestoreState = {
        _id: RESTORE_STATE_ID, format: 1, version: 2, operationId: randomUUID(), status: 'invalidating',
        factorPolicy: 'reenroll', phase: 0, processed: { users: 1 }, afterId: 'synthetic-user',
        startedAt: now, updatedAt: now,
      };
      await checkpoints.insertOne(checkpoint);
      const active = await invokeOperator('auth:restore-status');
      expect(active).toMatchObject({ code: 0, error: '' });
      expect(JSON.parse(active.output)).toMatchObject({
        operationId: checkpoint.operationId, status: 'invalidating', phase: 'users', processed: { users: 1 }, trafficBlocked: true,
      });
      expect(await checkpoints.findOne({ _id: RESTORE_STATE_ID })).toEqual(checkpoint);
      await checkpoints.updateOne({ _id: RESTORE_STATE_ID }, { $set: { processed: {} } });
      const malformed = await invokeOperator('auth:restore-status');
      expect(malformed.code).toBe(1);
      expect(malformed.error).toContain('[restore_state_invalid]');
      expect(malformed.output).toBe('');
      await checkpoints.deleteOne({ _id: RESTORE_STATE_ID });
      expect(await history.findOne({ _id: MIGRATION_ID })).toBeNull();
      expect(await users.indexExists('status_page')).toBe(false);
      for (const args of [[], ['--confirm-database', 'wrong-name']]) {
        const denied = await invokeOperator('db:migrate', ...args);
        expect(denied.code).toBe(1);
        expect(denied.error).toContain('[operator_database_confirmation]');
        expect(await history.findOne({ _id: MIGRATION_ID })).toBeNull();
      }
      const deniedByServer = new MongoServerError({ code: 13, errmsg: 'fixture-private-command-details' });
      const catalogRead = vi.spyOn(ListCollectionsCursor.prototype, 'toArray').mockRejectedValueOnce(deniedByServer);
      try {
        const unreadable = await invokeOperator('db:status');
        expect(unreadable.code).toBe(1);
        expect(unreadable.error).toContain('[migration_permission_denied] Could not list the migration collections (MongoDB code 13)');
        expect(unreadable.output + unreadable.error).not.toContain('fixture-private-command-details');
      } finally { catalogRead.mockRestore(); }
      const indexBuild = vi.spyOn(Collection.prototype, 'createIndexes').mockRejectedValueOnce(deniedByServer);
      try {
        const failed = await invokeOperator('db:migrate', '--confirm-database', target.name);
        expect(failed.code).toBe(1);
        expect(failed.error).toContain(`[migration_permission_denied] Could not create indexes on users for ${MIGRATION_ID} (MongoDB code 13)`);
        expect(failed.output + failed.error).not.toContain('fixture-private-command-details');
        expect(await history.findOne({ _id: MIGRATION_ID })).toBeNull();
      } finally { indexBuild.mockRestore(); }
      const after = await invokeOperator('db:migrate', '--confirm-database', target.name);
      expect(after).toMatchObject({ code: 0, error: '' });
      expect(JSON.parse(after.output)).toMatchObject({ databaseName: target.name, catalog: { ready: true } });
      await assertMigrated(fixture.connection.db!);
    } finally {
      vi.doUnmock('../src/config/environment.js');
      vi.unstubAllEnvs();
      await rmdir(directory);
    }
  } finally { await fixture.close(); }
});
