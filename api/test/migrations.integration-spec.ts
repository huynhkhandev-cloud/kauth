import { Collection, MongoServerError, type Db } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MigrationRecord } from '../src/database/entities.js';
import { assertMigrated, migrate, migrationStatus, MIGRATIONS } from '../src/database/migrations.js';
import { createDatabaseFixture, type DatabaseFixture } from './support/database-fixture.js';

describe('database migration history, preflight and readiness', () => {
  let fixture: DatabaseFixture | undefined;
  let db: Db;

  // Each case changes the index catalog in its own explicitly owned database.
  beforeEach(async () => {
    fixture = await createDatabaseFixture();
    db = fixture.connection.db!;
  });
  afterEach(async () => {
    try { await fixture?.close(); } finally { fixture = undefined; }
  });

  it('interrupts the index scan when the caller cancels the shared catalog deadline', async () => {
    const controller = new AbortController();
    const reason = new Error('Synthetic readiness deadline');
    const collection = db.collection.bind(db);
    const lookup = vi.spyOn(db, 'collection').mockImplementation((name, options) => {
      if (name === 'users') controller.abort(reason);
      return collection(name, options);
    });
    try {
      await expect(assertMigrated(db, controller.signal)).rejects.toBe(reason);
      expect(lookup).toHaveBeenCalledWith('users');
      expect(lookup).not.toHaveBeenCalledWith('password_credentials');
    } finally { lookup.mockRestore(); }
    await assertMigrated(db);
  });

  it('reports the selected database and preserves data and history on a repeat migration', async () => {
    const state = fixture!.database.collection('system_state');
    const sentinel = { _id: 'fixture-sentinel', version: 2, updatedAt: new Date() };
    await state.insertOne(sentinel);
    const before = await migrationStatus(db);
    expect(before).toEqual({
      databaseName: db.databaseName,
      migrations: MIGRATIONS.map(({ id }) => ({ id, state: 'applied', appliedAt: expect.any(Date) })),
      catalog: { ready: true },
    });
    const createIndexes = vi.spyOn(Collection.prototype, 'createIndexes');
    const writeReceipt = vi.spyOn(Collection.prototype, 'findOneAndUpdate');
    try {
      expect(await migrate(db)).toEqual(before);
      expect(createIndexes).not.toHaveBeenCalled();
      expect(writeReceipt).not.toHaveBeenCalled();
      await db.collection('users').dropIndex('status_page');
      expect(await migrate(db)).toEqual(before);
      expect(createIndexes).toHaveBeenCalledTimes(1);
      expect(createIndexes).toHaveBeenCalledWith([{ key: { status: 1, _id: 1 }, name: 'status_page' }]);
      expect(writeReceipt).not.toHaveBeenCalled();
    } finally { createIndexes.mockRestore(); writeReceipt.mockRestore(); }
    expect(await migrationStatus(db)).toEqual(before);
    expect(await state.findOne({ _id: sentinel._id })).toEqual(sentinel);
    await assertMigrated(db);
  });

  it('reports missing history without treating live indexes as proof of application', async () => {
    const { id } = MIGRATIONS[0];
    await db.collection<MigrationRecord>('migrations').deleteOne({ _id: id });
    const report = await migrationStatus(db);
    expect(report.migrations[0]).toMatchObject({ id, state: 'pending' });
    expect(report.catalog).toEqual({ ready: true });
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_migrations_required' });
    await migrate(db);
    await assertMigrated(db);
  });

  it('stops before repairing an early index if a later migration checksum differs', async () => {
    const { id } = MIGRATIONS[MIGRATIONS.length - 1];
    await db.collection('users').dropIndex('status_page');
    await db.collection<MigrationRecord>('migrations').updateOne({ _id: id }, { $set: { checksum: 'changed' } });
    expect((await migrationStatus(db)).migrations.at(-1)).toMatchObject({ id, state: 'checksum_mismatch' });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'migration_checksum_mismatch' });
    expect(await db.collection('users').indexExists('status_page')).toBe(false);
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'migration_checksum_mismatch' });
  });

  it('checks a collection that requires only its implicit index and can recreate it', async () => {
    await db.dropCollection('system_state');
    const report = await migrationStatus(db);
    expect(report.migrations.every(({ state }) => state === 'applied')).toBe(true);
    expect(report.catalog).toMatchObject({ ready: false, code: 'database_collection_missing' });
    expect(await db.listCollections({ name: 'system_state' }).hasNext()).toBe(false);
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_collection_missing' });
    await migrate(db);
    await assertMigrated(db);
  });

  it('lists the catalog without a name expression and ignores unrelated collections', async () => {
    await db.createCollection('fixture_unmanaged', { capped: true, size: 4096 });
    const listing = vi.spyOn(db, 'listCollections');
    try {
      expect((await migrationStatus(db)).catalog).toEqual({ ready: true });
      expect(listing).toHaveBeenCalledWith({}, expect.objectContaining({ nameOnly: false }));
    } finally { listing.mockRestore(); }
  });

  it.each(['success', 'namespace exists'])('validates an identity collection created after preflight when create returns %s', async (reply) => {
    await db.dropCollection('external_identities');
    const create = db.createCollection.bind(db);
    const concurrentCreate = vi.spyOn(db, 'createCollection').mockImplementationOnce(async (name, options) => {
      const collection = await create(name, options);
      await db.collection(name).insertOne({ issuer: 'fixture-issuer', subject: ['fixture-subject'] });
      if (reply === 'namespace exists') throw new MongoServerError({ code: 48, errmsg: 'NamespaceExists' });
      return collection;
    });
    try {
      await expect(migrate(db)).rejects.toMatchObject({ code: 'migration_unique_conflict' });
      expect(concurrentCreate).toHaveBeenCalledWith('external_identities');
      expect(await db.collection('external_identities').indexExists('issuer_subject_unique')).toBe(false);
      await db.collection('external_identities').updateOne({}, { $set: { subject: 'fixture-subject' } });
      expect((await migrate(db)).catalog).toEqual({ ready: true });
    } finally { concurrentCreate.mockRestore(); }
  });

  it('detects catalog drift during migration before reporting success', async () => {
    await db.dropCollection('system_state');
    const create = db.createCollection.bind(db);
    const recreate = vi.spyOn(db, 'createCollection').mockImplementationOnce(async (name, options) => {
      const collection = await create(name, options);
      await db.collection('users').dropIndex('status_page');
      return collection;
    });
    try {
      await expect(migrate(db)).rejects.toMatchObject({ code: 'database_index_mismatch' });
      expect(recreate).toHaveBeenCalledWith('system_state');
      const status = await migrationStatus(db);
      expect(status.catalog).toMatchObject({ ready: false, code: 'database_index_mismatch', message: expect.stringContaining('users.status_page') });
      expect(await db.collection('users').indexExists('status_page')).toBe(false);
    } finally { recreate.mockRestore(); }
    expect((await migrate(db)).catalog).toEqual({ ready: true });
  });

  it.each(['client_policies', 'mfa_factors', 'oidc_objects'])('rejects unreviewed expiry on %s before any index repairs', async (name) => {
    const collection = db.collection(name);
    const extra = await collection.createIndex({ createdAt: 1 }, { expireAfterSeconds: 86400, name: 'fixture_extra_ttl' });
    const report = await migrationStatus(db);
    expect(report.catalog).toMatchObject({ ready: false, code: 'database_retention_mismatch', message: expect.stringContaining(name) });
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_retention_mismatch' });
    await db.collection('users').dropIndex('status_page');
    await expect(migrate(db)).rejects.toMatchObject({ code: 'database_retention_mismatch' });
    expect(await db.collection('users').indexExists('status_page')).toBe(false);
    expect(await collection.indexExists(extra)).toBe(true);
    await collection.dropIndex(extra);
    const lookup = await collection.createIndex({ createdAt: 1 }, { name: 'fixture_lookup' });
    expect((await migrate(db)).catalog).toEqual({ ready: true });
    expect(await collection.indexExists(lookup)).toBe(true);
  });

  it('rejects changed collection collation even when it has no explicit indexes', async () => {
    await db.dropCollection('system_state');
    await db.createCollection('system_state', { collation: { locale: 'en', strength: 2 } });
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_collection_mismatch' });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'database_collection_mismatch' });
  });

  it('rejects a capped state collection before changing other indexes', async () => {
    await db.dropCollection('system_state');
    await db.createCollection('system_state', { capped: true, size: 65536 });
    const users = db.collection('users');
    await users.dropIndex('status_page');
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_collection_mismatch' });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'database_collection_mismatch' });
    expect(await users.indexExists('status_page')).toBe(false);
  });

  it('rejects a same-name index with different options and leaves it for review', async () => {
    const users = db.collection('users');
    await users.dropIndex('status_page');
    await users.createIndex({ status: 1, _id: 1 }, { name: 'status_page', sparse: true });
    await expect(assertMigrated(db)).rejects.toMatchObject({ code: 'database_index_mismatch' });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'database_index_mismatch' });
    expect((await users.indexes()).find(({ name }) => name === 'status_page')?.sparse).toBe(true);
  });

  it('identifies a required index under another name before applying earlier repairs', async () => {
    const identities = db.collection('external_identities');
    await identities.dropIndex('issuer_subject_unique');
    const alias = await identities.createIndex({ issuer: 1, subject: 1 }, { name: 'fixture_subject', unique: true });
    const error = { code: 'database_index_mismatch', message: expect.stringContaining('external_identities.issuer_subject_unique exists under a different name') };
    expect((await migrationStatus(db)).catalog).toMatchObject({ ready: false, ...error });
    await db.collection('users').dropIndex('status_page');
    await expect(migrate(db)).rejects.toMatchObject(error);
    expect(await db.collection('users').indexExists('status_page')).toBe(false);
    expect(await identities.indexExists(alias)).toBe(true);
  });

  it('checks compound uniqueness within the partial filter before any index repairs', async () => {
    const factors = db.collection('mfa_factors');
    const users = db.collection('users');
    await users.dropIndex('status_page');
    await factors.dropIndex('active_totp_unique');
    const key = { userId: 'fixture-owner', type: 'totp' };
    const active = { ...key, status: 'active' };
    const { insertedId } = await factors.insertOne({ ...active });
    await factors.insertMany([active, { ...key, status: 'revoked' }, { ...key, status: 'pending' }]);
    await expect(migrate(db)).rejects.toMatchObject({
      code: 'migration_unique_conflict',
      message: 'Review duplicate or array-valued keys for mfa_factors.active_totp_unique before applying migrations.',
    });
    expect(await users.indexExists('status_page')).toBe(false);
    expect(await factors.indexExists('active_totp_unique')).toBe(false);
    await factors.deleteOne({ _id: insertedId });
    await migrate(db);
    await assertMigrated(db);
    expect(await factors.countDocuments()).toBe(3);
  });

  it('treats missing and null values as one index key and rejects array-valued identity keys', async () => {
    const mappings = db.collection('external_identities');
    await mappings.dropIndex('issuer_subject_unique');
    const issuer = 'fixture-issuer';
    const { insertedId } = await mappings.insertOne({ issuer, subject: null });
    await mappings.insertOne({ issuer });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'migration_unique_conflict' });
    await mappings.updateOne({ _id: insertedId }, { $set: { subject: ['fixture-subject'] } });
    await expect(migrate(db)).rejects.toMatchObject({ code: 'migration_unique_conflict' });
    await mappings.updateOne({ _id: insertedId }, { $set: { subject: 'fixture-subject' } });
    await migrate(db);
    await assertMigrated(db);
  });
});
