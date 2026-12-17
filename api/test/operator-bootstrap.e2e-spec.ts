import { randomUUID } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ClientSession, Collection, MongoErrorLabel, MongoServerError } from 'mongodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { ProtocolBrowser, submitConsent, totpCode } from './support/oidc-flow.js';
import { configureOperatorFixture, invokeOperator, restoreOperatorEnvironment } from './support/operator-cli.js';
import { beginPortalLogin, routePortalFetch } from './support/portal-flow.js';
import { UsersService } from '../src/users/users.service.js';

describe('first administrator from the operator CLI through portal MFA', () => {
  let fixture: HttpFixture;
  let directory: string;
  let databaseName: string;

  beforeAll(async () => {
    fixture = await createHttpFixture();
    ({ directory, databaseName } = configureOperatorFixture(fixture));
  });
  beforeEach(async () => { await fixture.reset(); });
  afterAll(async () => {
    restoreOperatorEnvironment();
    await fixture?.close();
  });

  async function inputFile(email = `${randomUUID()}@example.test`) {
    const path = join(directory, `bootstrap-${randomUUID()}.json`);
    const input = { email, name: 'Fixture administrator', password: randomUUID() };
    await writeFile(path, JSON.stringify(input), { flag: 'wx', mode: 0o600 });
    return { path, input };
  }
  const bootstrap = (path: string, name = databaseName) =>
    invokeOperator('admin:bootstrap', '--confirm-database', name, '--input', path);

  it.each([false, true])('reconciles an unconfirmed bootstrap with the original input (committed=%s)', async (committed) => {
    const { path, input } = await inputFile();
    const commit = ClientSession.prototype.commitTransaction;
    const interrupted = vi.spyOn(ClientSession.prototype, 'commitTransaction').mockImplementationOnce(async function (this: ClientSession, options) {
      if (committed) await commit.call(this, options);
      else await this.abortTransaction();
      throw new MongoServerError({
        code: 50, errmsg: 'private fixture commit detail', errorLabels: [MongoErrorLabel.UnknownTransactionCommitResult],
      });
    });
    try {
      const result = await bootstrap(path);
      expect(result.code).toBe(1);
      expect(result.error).toContain('[operator_commit_unknown]');
      expect(result.error).toContain('same database and protected input file');
      for (const value of [path, input.email, input.password, 'private fixture commit detail']) {
        expect((result.output + result.error).includes(value)).toBe(false);
      }
    } finally { interrupted.mockRestore(); }

    const db = fixture.database;
    const previous = await db.collection('users').findOne({ emailNormalized: input.email });
    expect(Boolean(previous)).toBe(committed);
    const result = await bootstrap(path);
    expect(result.code).toBe(0);
    const retried = JSON.parse(result.output);
    expect(retried.created).toBe(!committed);
    if (previous) expect(retried.userId).toBe(previous._id);
    expect(await db.collection('users').countDocuments()).toBe(1);
    expect(await db.collection('password_credentials').countDocuments({ userId: retried.userId })).toBe(1);
    expect(await db.collection('role_assignments').countDocuments({ userId: retried.userId, role: 'security_admin', scope: 'global' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ target: retried.userId, action: 'operator.admin_bootstrapped' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
  });

  it('reports a database outage during account creation and rolls back the bootstrap', async () => {
    const { path } = await inputFile();
    const write = vi.spyOn(Collection.prototype, 'insertOne').mockRejectedValueOnce(new MongoServerError({
      code: 91, errmsg: 'private fixture server detail',
    }));
    try {
      const result = await bootstrap(path);
      expect(result.code).toBe(1);
      expect(result.error).toContain('[operator_database_unavailable]');
      expect(result.error).toContain('admin:bootstrap');
      expect(result.error).not.toContain('private fixture server detail');
    } finally { write.mockRestore(); }
    expect(await fixture.database.collection('users').countDocuments()).toBe(0);
    expect(await fixture.database.collection('role_assignments').countDocuments()).toBe(0);
  });

  it.each([15, 64])('rejects a bootstrap password below the configured minimum of %i before reserving the role', async (minimum) => {
    const { path, input } = await inputFile();
    const password = 'x'.repeat(minimum - 1);
    await writeFile(path, JSON.stringify({ ...input, password }));
    const previousMinimum = process.env.KSSO_PASSWORD_MIN_LENGTH;
    vi.stubEnv('KSSO_PASSWORD_MIN_LENGTH', String(minimum));
    try {
      const result = await bootstrap(path);
      expect(result.code).toBe(1);
      expect(result.error).toContain('[weak_password]');
      expect((result.output + result.error).includes(password)).toBe(false);
    } finally { vi.stubEnv('KSSO_PASSWORD_MIN_LENGTH', previousMinimum); }
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('role_assignments').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('password_credentials').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ action: 'operator.admin_bootstrapped' })).toBe(0);
  });

  it('accepts a confirmed protected input and admits the first administrator after enrollment', async () => {
    const { path, input } = await inputFile();
    const wrongDatabase = await bootstrap(path, 'different-database');
    expect(wrongDatabase.code).toBe(1);
    expect(wrongDatabase.error).toContain('[operator_database_confirmation]');
    await chmod(path, 0o644);
    const unsafeInput = await bootstrap(path);
    expect(unsafeInput.code).toBe(1);
    expect(unsafeInput.error).toContain('[operator_input]');
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    await chmod(path, 0o600);
    await writeFile(path, JSON.stringify({ ...input, name: 'Fixture \uD800' }));
    const invalidName = await bootstrap(path);
    expect(invalidName.code).toBe(1);
    expect(invalidName.error).toContain('[operator_input]');
    expect(await fixture.database.collection('users').countDocuments({})).toBe(0);
    await writeFile(path, JSON.stringify(input));
    const created = await bootstrap(path);
    expect(created.code).toBe(0);
    expect(created.error).toBe('');
    const registration = JSON.parse(created.output);
    expect(registration).toEqual({ created: true, userId: expect.any(String), mfaEnrollmentRequired: true });
    const userId: string = registration.userId;
    const db = fixture.database;
    expect(await db.collection('users').findOne({ _id: userId })).toMatchObject({ status: 'active', requireMfaEnrollment: true });
    const credential = await db.collection('password_credentials').findOne({ userId });
    if (!credential) throw new Error('Bootstrap did not persist the fixture credential.');
    const changed = await inputFile(input.email);
    // A retry of an older input does not write its name or password again.
    await writeFile(changed.path, JSON.stringify({ ...changed.input, name: 'Fixture \uD800' }));
    const previousMinimum = process.env.KSSO_PASSWORD_MIN_LENGTH;
    vi.stubEnv('KSSO_PASSWORD_MIN_LENGTH', '64');
    try {
      const repeat = await bootstrap(changed.path);
      expect(repeat.code).toBe(0);
      expect(JSON.parse(repeat.output)).toMatchObject({ created: false, userId });
    } finally { vi.stubEnv('KSSO_PASSWORD_MIN_LENGTH', previousMinimum); }
    expect((await db.collection('password_credentials').findOne({ userId }))?.hash === credential.hash).toBe(true);
    expect(await db.collection('audit_events').countDocuments({ action: 'operator.admin_bootstrapped', target: userId })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    const another = await bootstrap((await inputFile()).path);
    expect(another.code).toBe(1);
    expect(another.error).toContain('[bootstrap_unavailable]');
    expect(await db.collection('users').countDocuments({})).toBe(1);

    const transport = routePortalFetch(fixture);
    try {
      const browser = new ProtocolBrowser(fixture);
      const { uid, state } = await beginPortalLogin(fixture, browser, { destination: 'internal' });
      const login = await browser.request('post', `/interaction/${uid}/password`, { email: input.email, password: input.password }).expect(200);
      expect(login.body.stage).toBe('enroll');
      await browser.request('get', '/api/v1/internal/users').expect(401);
      const enrollment = await browser.request('post', `/interaction/${uid}/totp/enroll`, {}).expect(200);
      const confirmed = await browser.request('post', `/interaction/${uid}/totp/confirm`, {
        factorId: enrollment.body.factorId, code: totpCode(enrollment.body.secret),
      }).expect(200);
      expect(confirmed.body.recoveryCodes).toHaveLength(10);
      const resume = await submitConsent(browser, uid);
      expect(resume.status).toBe(303);
      const callback = new URL(resume.headers.location);
      expect(callback.origin).toBe(fixture.settings.origin);
      expect(callback.pathname).toBe('/api/v1/portal/auth/callback');
      expect(callback.searchParams.get('state') === state).toBe(true);
      const finish = await browser.request('get', callback.href).expect(303);
      expect(finish.headers.location).toBe('/internal');
      const list = await browser.request('get', '/api/v1/internal/users').expect(200);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0]).toMatchObject({ id: userId, roles: expect.arrayContaining(['user', 'security_admin']) });
    } finally { transport.restore(); }
  }, 90000);

  it('preserves an ordinary account when its address is submitted for bootstrap', async () => {
    const actor = await fixture.createActor();
    const file = await inputFile(actor.user.email);
    const denied = await bootstrap(file.path);
    expect(denied.code).toBe(1);
    expect(denied.error).toContain('[bootstrap_unavailable]');
    expect(await fixture.database.collection('role_assignments').countDocuments({ role: 'security_admin' })).toBe(0);
    expect(await fixture.database.collection('password_credentials').countDocuments({ userId: actor.user._id })).toBe(0);
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(actor.user);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    await fixture.request('get', '/api/v1/me', actor).expect(200);
  });

  it('confirms the administrator only while the stored address matches the requested email', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const file = await inputFile(actor.user.email.toUpperCase());
    const original = await bootstrap(file.path);
    expect(original.code).toBe(0);
    expect(JSON.parse(original.output)).toMatchObject({ created: false, userId: actor.user._id });

    const db = fixture.database;
    const users = db.collection('users');
    await users.updateOne({ _id: actor.user._id }, { $set: { email: 'another-mailbox@example.test' } });
    const before = await users.findOne({ _id: actor.user._id });
    const result = await bootstrap(file.path);
    expect(result.code).toBe(1);
    expect(result.error).toContain('[bootstrap_unavailable]');
    expect(await users.findOne({ _id: actor.user._id })).toEqual(before);
    expect(await db.collection('audit_events').countDocuments({ action: 'operator.admin_bootstrapped' })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  it.each([false, true])('rechecks the account that acquired the address during bootstrap (administrator=%s)', async (administrator) => {
    const { path, input } = await inputFile();
    const db = fixture.database;
    const users = fixture.app.get(UsersService);
    let winnerId: string | undefined;
    const insert = Collection.prototype.insertOne;
    // Commit on the fixture connection after the operator has checked the email in its own transaction.
    const overlap = vi.spyOn(Collection.prototype, 'insertOne').mockImplementationOnce(async function (this: Collection, document, options) {
      expect(this.collectionName).toBe('users');
      const winner = await db.transaction((session) => users.create({
        email: input.email, name: 'Concurrent account', roles: administrator ? ['security_admin'] : [], actor: 'operator:fixture',
      }, session));
      winnerId = winner._id;
      return insert.call(this, document, options);
    });
    try {
      const result = await bootstrap(path);
      expect(winnerId).toBeTypeOf('string');
      if (administrator) {
        expect(result.code).toBe(0);
        expect(JSON.parse(result.output)).toMatchObject({ created: false, userId: winnerId });
      } else {
        expect(result.code).toBe(1);
        expect(result.error).toContain('[bootstrap_unavailable]');
      }
    } finally { overlap.mockRestore(); }
    expect(await db.collection('users').countDocuments({})).toBe(1);
    expect(await db.collection('users').findOne({ emailNormalized: input.email })).toMatchObject({ _id: winnerId, name: 'Concurrent account' });
    expect(await db.collection('role_assignments').countDocuments({ role: 'security_admin' })).toBe(administrator ? 1 : 0);
    expect(await db.collection('password_credentials').countDocuments({})).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ action: 'operator.admin_bootstrapped' })).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments({})).toBe(0);
  });
});
