import { randomUUID } from 'node:crypto';
import { createConnection, type Connection } from 'mongoose';
import { Database } from '../../src/database/database.service.js';
import { MIGRATIONS, migrate } from '../../src/database/migrations.js';
import { testDatabaseTarget, type TestDatabaseTarget } from './database-target.js';

export const ownerCollection = '_ksso_test_owner';
interface Owner { _id: string; runId: string; createdAt: Date }

async function openTarget(connection: Connection, target: TestDatabaseTarget): Promise<void> {
  await connection.openUri(target.uri, {
    dbName: target.name, serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
    socketTimeoutMS: 15000, maxPoolSize: 8, autoCreate: false, autoIndex: false,
    bufferCommands: false, readPreference: 'primary', directConnection: false,
    writeConcern: { w: 'majority' },
  });
  if (!connection.db || connection.db.databaseName !== target.name) throw new Error('Wrong isolated database.');
}

export async function assertReplicaOwner(connection: Connection, runId: string) {
  const target = testDatabaseTarget(process.env);
  if (!runId || connection.db?.databaseName !== target.name
    || !await connection.db.collection<Owner>(ownerCollection).findOne({ _id: 'owner', runId })) {
    throw new Error('The test process could not confirm its database owner.');
  }
}

/** A peer may serve requests on the parent's owned database but cannot reset or drop it. */
export async function attachDatabaseReplica(runId: string) {
  if (typeof runId !== 'string' || !runId) throw new Error('Missing test fixture owner.');
  const target = testDatabaseTarget(process.env);
  const connection = createConnection();
  try {
    await openTarget(connection, target);
    await assertReplicaOwner(connection, runId);
    return { database: new Database(connection), close: () => connection.close() };
  } catch {
    await connection.close();
    throw new Error('The replica could not attach to its owned test database.');
  }
}

/** Called only by explicitly selected integration tests; never at import time. */
export async function createDatabaseFixture(env: Readonly<Record<string, string | undefined>> = process.env) {
  const target = testDatabaseTarget(env);
  const connection = createConnection();
  const database = new Database(connection);
  const runId = randomUUID();
  let owned = false;
  let closed = false;

  async function assertOwned(): Promise<void> {
    const db = connection.db;
    if (!db || db.databaseName !== target.name || !owned) throw new Error('The test fixture does not own this database.');
    const marker = await db.collection<Owner>(ownerCollection).findOne({ _id: 'owner', runId });
    if (!marker) throw new Error('The isolated database ownership marker changed; refusing cleanup.');
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    let failed = false;
    try {
      if (owned) {
        await assertOwned();
        await connection.db!.dropDatabase();
        owned = false;
      }
    } catch { failed = true; }
    try { await connection.close(); } catch { failed = true; }
    if (failed) throw new Error('Isolated test cleanup failed. Inspect the test database manually; no other database was selected.');
  }

  try {
    await openTarget(connection, target);
    await database.onModuleInit();
    if (!connection.db || connection.db.databaseName !== target.name) throw new Error('Wrong isolated database.');
    const collections = connection.db.listCollections({}, { nameOnly: true });
    try { if (await collections.hasNext()) throw new Error('The isolated database is not empty.'); }
    finally { await collections.close(); }
    // The unique owner insert is the ownership race: a second fixture cannot
    // overwrite this marker or delete a database claimed by the first fixture.
    await connection.db.createCollection(ownerCollection);
    await connection.db.collection<Owner>(ownerCollection).insertOne({ _id: 'owner', runId, createdAt: new Date() });
    owned = true;
    await migrate(connection.db);
  } catch {
    try { await close(); } catch { /* Leave uncertain ownership for manual inspection. */ }
    // Driver connection errors may include credentials. Never attach their cause.
    throw new Error('Isolated database setup failed. Use a reachable, empty replica-set test database and inspect any leftover test state manually.');
  }

  async function reset(): Promise<void> {
    await assertOwned();
    const names = new Set(MIGRATIONS.flatMap((migration) => Object.keys(migration.indexes)));
    for (const name of names) {
      if (name !== 'migrations') await connection.db!.collection(name).deleteMany({});
    }
  }

  async function ownedTarget(): Promise<TestDatabaseTarget> {
    await assertOwned();
    return { ...target };
  }

  return { database, connection, runId, ownedTarget, reset, close };
}

export type DatabaseFixture = Awaited<ReturnType<typeof createDatabaseFixture>>;
