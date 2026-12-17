import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import type { Role } from '../src/database/entities.js';
import { RevocationService } from '../src/oidc/revocation.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { BrowserService } from '../src/security/browser.service.js';
import { SecurityContext } from '../src/security/security-context.js';
import { ProviderService } from '../src/oidc/provider.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { HealthService } from '../src/health/health.service.js';
import { MetricsService } from '../src/health/metrics.service.js';
import { OutboxService } from '../src/mail/mail.service.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { createProtocolClient } from './support/oidc-flow.js';
import type { OpenAPIObject } from '@nestjs/swagger';

describe('internal HTTP authorization and browser binding (isolated Nest/MongoDB)', () => {
  let fixture: HttpFixture;
  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => { await fixture.reset(); });
  afterAll(async () => { await fixture?.close(); });

  async function rejection(requestId: string, reason: string, actor = 'anonymous', target?: string) {
    const events = await fixture.database.collection('audit_events').find({ requestId }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ action: 'authorization.rejected', outcome: 'failure', actor, metadata: { reason } });
    if (target) expect(events[0].target).toBe(target);
    expect(Object.keys(events[0].metadata)).toEqual(['reason']);
  }

  describe('linked applications on the account page', () => {
    const path = '/api/v1/me/applications';

    function grant(accountId: string, clientId: string) {
      const provider = fixture.app.get(ProviderService).provider;
      return fixture.app.get(SecurityContext).run(async () => {
        const model = new provider.Grant({ accountId, clientId });
        model.addOIDCScope('openid');
        return model.save();
      });
    }

    it('requires a full session and takes the account from that session', async () => {
      await fixture.request('get', path).expect(401);
      const recovering = await fixture.createActor({ kind: 'recovery' });
      const restricted = await fixture.request('get', path, recovering).expect(403);
      expect(restricted.body.error.code).toBe('recovery_restricted');

      const owner = await fixture.createActor();
      await fixture.request('get', path, owner).query({ accountId: recovering.user._id }).expect(400);
      await fixture.request('get', path, owner).query({ limit: 101 }).expect(400);
      const external = await createProtocolClient(fixture);
      await grant(recovering.user._id, external.clientId);
      const empty = await fixture.request('get', path, owner).expect(200);
      expect(empty.body).toEqual({ items: [], nextCursor: null });
    });

    it('pages distinct clients and keeps an application visible while any grant remains live', async () => {
      const owner = await fixture.createActor();
      const clientIds = [(await createProtocolClient(fixture)).clientId, (await createProtocolClient(fixture)).clientId].sort();
      const [first, second] = clientIds;
      await grant(owner.user._id, second);
      await grant(owner.user._id, first);
      const revoked = await grant(owner.user._id, first);
      const view = (clientId: string) => ({ clientId, name: 'Synthetic protocol RP' });
      const page = await fixture.request('get', path, owner).query({ limit: 1 }).expect(200);
      expect(page.body).toEqual({ items: [view(first)], nextCursor: first });
      const next = await fixture.request('get', path, owner).query({ limit: 1, cursor: page.body.nextCursor }).expect(200);
      expect(next.body).toEqual({ items: [view(second)], nextCursor: null });

      await fixture.app.get(RevocationService).grant(revoked, 'user_session_revocation');
      const after = await fixture.request('get', path, owner).expect(200);
      expect(after.body).toEqual({ items: clientIds.map(view), nextCursor: null });
      await fixture.database.collection('client_policies').updateOne({ clientId: first }, { $inc: { version: 1 } });
      await fixture.database.collection('client_policies').updateOne({ clientId: second }, { $set: { status: 'disabled' } });
      const obsolete = await fixture.request('get', path, owner).expect(200);
      expect(obsolete.body).toEqual({ items: [], nextCursor: null });
    });

    it('filters retained but unusable grants before returning a page', async () => {
      const owner = await fixture.createActor();
      const client = await createProtocolClient(fixture);
      const id = await grant(owner.user._id, client.clientId);
      const keys = fixture.app.get(KeyringService);
      const objects = fixture.database.collection('oidc_objects');
      const row = await objects.findOne({ kind: 'Grant', idDigest: keys.digest('oidc:Grant', id) });
      if (!row?.expiresAt) throw new Error('Missing fixture grant or expiry.');

      const match = { _id: row._id };
      const context = `oidc:Grant:${row._id}`;
      const payload = keys.open<Record<string, unknown>>(row.payload, context);
      const empty = async () => {
        const response = await fixture.request('get', path, owner).expect(200);
        expect(response.body).toEqual({ items: [], nextCursor: null });
      };
      await objects.updateOne(match, { $set: { payload: keys.seal({ ...payload, exp: 1 }, context) } });
      await empty();
      await objects.updateOne(match, { $set: { payload: keys.seal({ ...payload, accountId: 'another-account' }, context) } });
      await empty();
      await objects.updateOne(match, { $set: { payload: row.payload, expiresAt: new Date(0) } });
      await empty();
      await objects.updateOne(match, { $set: { expiresAt: row.expiresAt, accountVersion: owner.user.sessionVersion - 1 } });
      await empty();
      await objects.updateOne(match, { $set: { accountVersion: owner.user.sessionVersion } });
      const live = await fixture.request('get', path, owner).expect(200);
      expect(live.body.items).toHaveLength(1);

      const grantIdDigest = keys.digest('grant', id);
      await fixture.database.collection('revoked_grants').insertOne({
        _id: 'fixture-denial', grantIdDigest, reason: 'provider_revocation', createdAt: new Date(), purgeAt: row.expiresAt,
      });
      await empty();
    });
  });

  it('requires authentication at the new internal route and records an anonymous denial', async () => {
    const response = await fixture.request('get', '/api/v1/internal/clients').expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    expect(response.body.error.requestId).toBe(response.headers['x-request-id']);
    await rejection(response.headers['x-request-id'], 'unauthenticated', 'anonymous', 'ClientsController.list');
  });

  it.each(['user', 'support'] as const)('denies client access to %s despite an authenticated MFA session', async (role) => {
    const actor = await fixture.createActor({ roles: [role] });
    const response = await fixture.request('get', '/api/v1/internal/clients', actor).expect(403);
    expect(response.body.error.code).toBe('forbidden');
    await rejection(response.headers['x-request-id'], 'forbidden', actor.user._id, 'ClientsController.list');
  });

  it.each(['user', 'support', 'client_admin'] as const)('denies role assignment by %s and preserves assignments', async (role) => {
    const actor = await fixture.createActor({ roles: [role] });
    const response = await fixture.request('put', `/api/v1/internal/roles/${actor.user._id}/security_admin`, actor).send({}).expect(403);
    expect(response.body.error.code).toBe('forbidden');
    expect(await fixture.database.collection('role_assignments').countDocuments({ role: 'security_admin' })).toBe(0);
    await rejection(response.headers['x-request-id'], 'forbidden', actor.user._id, 'AdminController.assign');
  });

  it.each([
    { role: 'support', path: '/api/v1/internal/users' },
    { role: 'client_admin', path: '/api/v1/internal/clients' },
    { role: 'security_admin', path: '/api/v1/internal/audit' },
  ] satisfies { role: Role; path: string }[])('permits $role to read $path', async ({ role, path }) => {
    const actor = await fixture.createActor({ roles: [role] });
    const response = await fixture.request('get', path, actor).expect(200);
    expect(Array.isArray(response.body.items)).toBe(true);
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('pages suspended users with their global roles, including accounts without an assignment', async () => {
    const reader = await fixture.createActor({ roles: ['support'] });
    const assigned = await fixture.createActor({ roles: ['client_admin'] });
    const unassigned = await fixture.createActor();
    const ids = [assigned.user._id, unassigned.user._id].sort();
    await fixture.database.collection('users').updateMany({ _id: { $in: ids } }, { $set: { status: 'suspended' } });
    await fixture.database.collection('role_assignments').deleteMany({ userId: unassigned.user._id });

    const path = '/api/v1/internal/users';
    const first = await fixture.request('get', path, reader).query({ status: 'suspended', limit: 1 }).expect(200);
    expect(first.body.nextCursor).toBe(ids[0]);
    const second = await fixture.request('get', path, reader).query({ status: 'suspended', limit: 1, cursor: first.body.nextCursor }).expect(200);
    expect(second.body.nextCursor).toBeNull();
    for (const [index, page] of [first, second].entries()) {
      expect(page.body.items).toHaveLength(1);
      const profile = page.body.items[0];
      expect(profile.id).toBe(ids[index]);
      expect(profile.roles.toSorted()).toEqual(profile.id === assigned.user._id ? ['client_admin', 'user'] : []);
      expect(Object.keys(profile).sort()).toEqual(['createdAt', 'email', 'emailVerified', 'id', 'name', 'roles', 'status', 'subject']);
    }

    const exact = await fixture.request('get', path, reader).query({ email: assigned.user.email.toUpperCase(), status: 'suspended' }).expect(200);
    expect(exact.body.items.map((item: { id: string }) => item.id)).toEqual([assigned.user._id]);
  });

  it('commits a permitted client creation and audit, but omits its secret from later reads', async () => {
    const actor = await fixture.createActor({ roles: ['client_admin'] });
    const response = await fixture.request('post', '/api/v1/internal/clients', actor).send({
      clientId: 'http-acceptance-rp', name: 'Synthetic relying party',
      redirectUris: ['https://rp.example.test/callback'], scopes: ['openid', 'email'],
    }).expect(201);
    expect(typeof response.body.clientSecret).toBe('string');
    expect(response.body.client.clientId).toBe('http-acceptance-rp');
    expect(await fixture.database.collection('client_policies').countDocuments({ clientId: 'http-acceptance-rp', status: 'active' })).toBe(1);
    const events = await fixture.database.collection('audit_events').find({ requestId: response.headers['x-request-id'] }).toArray();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: actor.user._id, target: 'http-acceptance-rp', action: 'client.created', outcome: 'success' });
    const read = await fixture.request('get', '/api/v1/internal/clients/http-acceptance-rp', actor).expect(200);
    expect(read.body.metadata).not.toHaveProperty('client_secret');
    expect(read.text).not.toContain(response.body.clientSecret);

    const policies = fixture.database.collection('client_policies');
    const stored = await policies.findOne({ clientId: read.body.clientId });
    if (!stored) throw new Error('Missing synthetic registration.');
    const keys = fixture.app.get(KeyringService);
    const context = `client:${stored._id}`;
    const metadata = keys.open<Record<string, unknown>>(stored.metadata, context);
    const saveMetadata = (fields: Record<string, unknown>) => policies.updateOne(
      { _id: stored._id }, { $set: { metadata: keys.seal(fields, context) } },
    );
    // Simulate a stored extension alongside a registration from before this optional field existed.
    delete metadata.post_logout_redirect_uris;
    await saveMetadata({ ...metadata, internalRegistration: { note: 'private-registration-detail' } });
    const detail = await fixture.request('get', '/api/v1/internal/clients/http-acceptance-rp', actor).expect(200);
    const page = await fixture.request('get', '/api/v1/internal/clients', actor).query({ limit: 1 }).expect(200);
    expect(page.body).toEqual({ items: [detail.body], nextCursor: stored.clientId });
    const next = await fixture.request('get', '/api/v1/internal/clients', actor).query({ limit: 1, cursor: page.body.nextCursor }).expect(200);
    expect(next.body).toMatchObject({ items: [{ clientId: fixture.settings.get('KSSO_PORTAL_CLIENT_ID') }], nextCursor: null });
    const expected = { ...response.body.client.metadata };
    delete expected.post_logout_redirect_uris;
    expect(detail.body.metadata).toEqual(expected);
    for (const reply of [detail, page]) {
      expect(reply.text).not.toContain('private-registration-detail');
      expect(reply.text).not.toContain(response.body.clientSecret);
    }

    await saveMetadata({ ...metadata, client_name: { note: 'private-registration-detail' } });
    const invalid = await fixture.request('get', '/api/v1/internal/clients/http-acceptance-rp', actor).expect(503);
    expect(invalid.body.error.code).toBe('client_metadata_invalid');
    expect(invalid.text).not.toContain('private-registration-detail');
  });

  it.each([
    { field: 'redirectUris', uri: ' https://rp.example.test/cb' },
    { field: 'postLogoutRedirectUris', uri: 'https://rp.example.test/done\n' },
    { field: 'redirectUris', uri: 'https://rp.exa\tmple.test/cb' },
    { field: 'postLogoutRedirectUris', uri: 'https://rp.example.test/signed\u00a0out' },
    { field: 'redirectUris', uri: 'https:rp.example.test/cb' },
    { field: 'postLogoutRedirectUris', uri: 'https:///rp.example.test/done' },
    { field: 'redirectUris', uri: 'https://rp.example.test\\cb' },
    { field: 'postLogoutRedirectUris', uri: 'https://@rp.example.test/done' },
  ])('rejects an invalid URI in $field on creation and update ($uri)', async ({ field, uri }) => {
    const actor = await fixture.createActor({ roles: ['client_admin'] });
    const path = '/api/v1/internal/clients';
    const input = {
      clientId: 'exact-callback', name: 'Exact callback', scopes: ['openid'],
      redirectUris: ['https://rp.example.test:443/Cb?name=a%20b'],
      postLogoutRedirectUris: ['https://rp.example.test/done?path=%2f'],
    };
    const invalid = { ...input, [field]: [uri] };
    const rejected = await fixture.request('post', path, actor).send(invalid).expect(400);
    expect(rejected.body.error.code).toBe('invalid_redirect');
    const created = await fixture.request('post', path, actor).send(input).expect(201);
    const before = created.body.client;
    expect(before.metadata).toMatchObject({ redirect_uris: input.redirectUris, post_logout_redirect_uris: input.postLogoutRedirectUris });
    const update = await fixture.request('put', `${path}/${input.clientId}`, actor).send({ ...invalid, version: before.version }).expect(400);
    expect(update.body.error.code).toBe('invalid_redirect');
    const read = await fixture.request('get', `${path}/${input.clientId}`, actor).expect(200);
    expect(read.body).toEqual(before);
  });

  const mutationCases = [
    { label: 'missing CSRF', header: 'X-CSRF-Token', value: undefined, reason: 'invalid_csrf' },
    { label: 'wrong CSRF', header: 'X-CSRF-Token', value: 'synthetic-wrong-csrf', reason: 'invalid_csrf' },
    { label: 'missing Origin', header: 'Origin', value: undefined, reason: 'invalid_origin' },
    { label: 'hostile Origin', header: 'Origin', value: 'https://attacker.example.test', reason: 'invalid_origin' },
    { label: 'cross-site Fetch Metadata', header: 'Sec-Fetch-Site', value: 'cross-site', reason: 'invalid_origin' },
  ];
  it.each(mutationCases)('rejects $label before changing a profile', async ({ header, value, reason }) => {
    const actor = await fixture.createActor();
    const request = fixture.request('patch', '/api/v1/me', actor).send({ name: 'Must not be stored' });
    if (value === undefined) request.unset(header); else request.set(header, value);
    const response = await request.expect(403);
    expect(response.body.error.code).toBe(reason);
    expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    await rejection(response.headers['x-request-id'], reason, actor.user._id, 'AccountController.update');
  });

  it('preserves the account display name across profile update and readback', async () => {
    const actor = await fixture.createActor();
    const path = '/api/v1/me';
    const name = 'Huỳnh Khánh 🌿';
    const saved = await fixture.request('patch', path, actor).send({ name: '  ' + name + '  ' }).expect(200);
    expect(saved.body.name).toBe(name);
    for (const malformed of [name + '\uD800', '\uDC00' + name]) {
      const rejected = await fixture.request('patch', path, actor).send({ name: malformed }).expect(400);
      expect(rejected.body.error.code).toBe('invalid_input');
    }
    const readback = await fixture.request('get', path, actor).expect(200);
    expect(readback.body.name).toBe(name);
    expect(await fixture.database.collection('audit_events').countDocuments({ actor: actor.user._id, action: 'account.profile_updated' })).toBe(1);
  });

  it('rejects a valid CSRF value copied from another browser', async () => {
    const actor = await fixture.createActor();
    const other = await fixture.createActor();
    const response = await fixture.request('patch', '/api/v1/me', actor).set('X-CSRF-Token', other.csrf).send({ name: 'Must not be stored' }).expect(403);
    expect(response.body.error.code).toBe('invalid_csrf');
    expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    await rejection(response.headers['x-request-id'], 'invalid_csrf', actor.user._id);
  });

  it('rejects a profile update if its browser binding is removed after the CSRF check', async () => {
    const actor = await fixture.createActor();
    const browser = fixture.app.get(BrowserService);
    const check = browser.assertMutation.bind(browser);
    const boundary = vi.spyOn(browser, 'assertMutation').mockImplementationOnce(async (req) => {
      const bound = await check(req);
      await fixture.database.collection('browser_bindings').deleteOne({ _id: bound.binding._id });
      return bound;
    });
    try {
      const response = await fixture.request('patch', '/api/v1/me', actor).send({ name: 'Updated name' }).expect(401);
      await rejection(response.headers['x-request-id'], 'invalid_browser', actor.user._id, 'AccountController.update');
      expect((await fixture.database.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    } finally { boundary.mockRestore(); }
  });

  it('rolls back the profile and its success audit when the observed browser deadline passes', async () => {
    const actor = await fixture.createActor();
    const db = fixture.database;
    const deadline = new Date((await db.primaryTime()).getTime() + 60_000);
    await db.collection('browser_bindings').updateOne({ digest: actor.session.browserDigest }, { $set: { expiresAt: deadline } });
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    let profileWritten = false;
    const auditHook = vi.spyOn(audit, 'record').mockImplementation(async (event, session) => {
      const id = await record(event, session);
      if (event.action === 'account.profile_updated') profileWritten = true;
      return id;
    });
    const readTime = db.primaryTime.bind(db);
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation((session) =>
      profileWritten && session ? Promise.resolve(deadline) : readTime(session));
    try {
      const response = await fixture.request('patch', '/api/v1/me', actor).send({ name: 'Updated name' }).expect(401);
      expect(profileWritten).toBe(true);
      await rejection(response.headers['x-request-id'], 'invalid_browser', actor.user._id, 'AccountController.update');
      expect((await db.collection('users').findOne({ _id: actor.user._id }))?.name).toBe(actor.user.name);
    } finally { clock.mockRestore(); auditHook.mockRestore(); }
  });

  it('rejects a portal cookie copied into another browser binding', async () => {
    const actor = await fixture.createActor();
    const other = await fixture.createActor();
    const portalCookie = actor.cookie.split('; ').find((cookie) => cookie.startsWith(`${fixture.settings.cookie('portal')}=`));
    const browserCookie = other.cookie.split('; ').find((cookie) => cookie.startsWith(`${fixture.settings.cookie('browser')}=`));
    expect(portalCookie).toBeDefined(); expect(browserCookie).toBeDefined();
    const response = await fixture.request('get', '/api/v1/me').set('Cookie', `${browserCookie}; ${portalCookie}`).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    await rejection(response.headers['x-request-id'], 'unauthenticated', 'anonymous', 'AccountController.profile');
  });

  it.each([
    { label: 'stale MFA', options: { authAgeSeconds: 601 }, code: 'step_up_required' },
    { label: 'federated MFA without password', options: { amr: ['federated', 'otp', 'mfa'] }, code: 'password_step_up_required' },
  ])('requires fresh password/MFA for an administrator mutation: $label', async ({ options, code }) => {
    const actor = await fixture.createActor({ roles: ['security_admin'], ...options });
    const response = await fixture.request('patch', `/api/v1/internal/users/${actor.user._id}/status`, actor).send({ status: 'suspended' }).expect(403);
    expect(response.body.error.code).toBe(code);
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(actor.user);
    await rejection(response.headers['x-request-id'], code, actor.user._id, 'AdminController.status');
  });

  it('requires a fresh proof on a slow API when the stored administrator session is still live', async () => {
    const maxAge = fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS');
    const actor = await fixture.createActor({ roles: ['security_admin'], authAgeSeconds: maxAge + 60 });
    const now = (await fixture.database.primaryTime()).getTime();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(now - 120000);
      const response = await fixture.request('patch', `/api/v1/internal/users/${actor.user._id}/status`, actor)
        .send({ status: 'suspended' }).expect(403);
      expect(response.body.error.code).toBe('step_up_required');
    } finally { vi.useRealTimers(); }
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(actor.user);
  });

  it('rolls back a suspension when the administrator proof expires after queuing the notice', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const target = await fixture.createActor();
    const db = fixture.database;
    const primaryTime = db.primaryTime.bind(db);
    const outbox = fixture.app.get(OutboxService);
    const notify = outbox.notify.bind(outbox);
    const staleAt = (actor.session.authTime + fixture.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') + 1) * 1000;
    let queued = false;
    const clock = vi.spyOn(db, 'primaryTime').mockImplementation((session) =>
      queued && session ? Promise.resolve(new Date(staleAt)) : primaryTime(session));
    const notice = vi.spyOn(outbox, 'notify').mockImplementationOnce(async (...args) => {
      await notify(...args);
      queued = true;
    });
    try {
      const response = await fixture.request('patch', `/api/v1/internal/users/${target.user._id}/status`, actor)
        .send({ status: 'suspended' }).expect(403);
      expect(queued).toBe(true);
      expect(response.body.error.code).toBe('step_up_required');
      await rejection(response.headers['x-request-id'], 'step_up_required', actor.user._id, 'AdminController.status');
      expect(await db.collection('users').findOne({ _id: target.user._id })).toMatchObject({
        status: 'active', sessionVersion: target.user.sessionVersion,
      });
      expect(await db.collection('mail_outbox').countDocuments({})).toBe(0);
      await fixture.request('get', '/api/v1/portal/session', target).expect(200);
    } finally { notice.mockRestore(); clock.mockRestore(); }
  });

  it.each(['suspension', 'role removal'] as const)('rolls back last-administrator %s and persists the rejection after rollback', async (operation) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const response = operation === 'suspension'
      ? await fixture.request('patch', `/api/v1/internal/users/${actor.user._id}/status`, actor).send({ status: 'suspended' }).expect(409)
      : await fixture.request('delete', `/api/v1/internal/roles/${actor.user._id}/security_admin`, actor).send({}).expect(409);
    expect(response.body.error.code).toBe('last_security_admin');
    expect(await fixture.database.collection('users').findOne({ _id: actor.user._id })).toEqual(actor.user);
    expect(await fixture.database.collection('role_assignments').countDocuments({ userId: actor.user._id, role: 'security_admin' })).toBe(1);
    expect(await fixture.database.collection('system_state').findOne({ _id: 'administration' })).toBeNull();
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
    expect(await fixture.database.collection('revoked_grants').countDocuments({})).toBe(0);
    await rejection(response.headers['x-request-id'], 'last_security_admin', actor.user._id, operation === 'suspension' ? 'AdminController.status' : 'AdminController.revoke');
    await fixture.request('get', '/api/v1/internal/users', actor).expect(200);
  });

  it.each(['unverified', 'invalid verification', 'suspended', 'missing scope'] as const)('does not count a second administrator who is %s', async (condition) => {
    const actor = await fixture.createActor({ roles: ['security_admin'] });
    const other = await fixture.createActor({ roles: ['security_admin'] });
    if (condition === 'unverified' || condition === 'invalid verification') {
      const users = fixture.database.connection.db!.collection<{ _id: string; emailVerifiedAt: Date[] | null }>('users');
      await users.updateOne({ _id: other.user._id }, { $set: { emailVerifiedAt: condition === 'unverified' ? null : [new Date()] } });
      await fixture.request('get', '/api/v1/portal/session', other).expect(401);
      const list = await fixture.request('get', '/api/v1/internal/users', actor).query({ email: other.user.email }).expect(200);
      expect(list.body.items).toMatchObject([{ emailVerified: false }]);
    } else if (condition === 'suspended') {
      await fixture.database.collection('users').updateOne({ _id: other.user._id }, { $set: { status: 'suspended' } });
    } else {
      await fixture.database.collection('role_assignments').updateOne({ userId: other.user._id, role: 'security_admin' }, { $unset: { scope: '' } });
      await fixture.request('get', '/api/v1/internal/users', other).expect(403);
      const list = await fixture.request('get', '/api/v1/internal/users', actor).query({ email: other.user.email }).expect(200);
      expect(list.body.items).toHaveLength(1);
      expect(list.body.items[0].roles).toEqual(['user']);
    }

    const response = await fixture.request('delete', `/api/v1/internal/roles/${actor.user._id}/security_admin`, actor).send({}).expect(409);
    expect(response.body.error.code).toBe('last_security_admin');
    await rejection(response.headers['x-request-id'], 'last_security_admin', actor.user._id, 'AdminController.revoke');
    await fixture.request('get', '/api/v1/internal/users', actor).expect(200);
    expect(await fixture.database.collection('mail_outbox').countDocuments({})).toBe(0);
  });

  it('returns a bounded 503 if recording a protected-route rejection fails', async () => {
    const actor = await fixture.createActor();
    const audit = fixture.app.get(AuditService);
    const record = audit.record.bind(audit);
    vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      if (input.action === 'authorization.rejected') throw new Error('Synthetic audit persistence failure');
      return record(input, session);
    });
    const response = await fixture.request('put', `/api/v1/internal/roles/${actor.user._id}/security_admin`, actor).send({}).expect(503);
    expect(response.body.error.code).toBe('unavailable');
    expect(response.headers['retry-after']).toBe('5');
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.text).not.toContain('Synthetic audit persistence failure');
    expect(await fixture.database.collection('role_assignments').countDocuments({ role: 'security_admin' })).toBe(0);
    expect(await fixture.database.collection('audit_events').countDocuments({ requestId: response.headers['x-request-id'] })).toBe(0);
  });

  it('rejects a physically retained but expired portal session', async () => {
    const actor = await fixture.createActor();
    await fixture.database.collection('portal_sessions').updateOne({ _id: actor.session._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    const response = await fixture.request('get', '/api/v1/me', actor).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
    expect(await fixture.database.collection('portal_sessions').countDocuments({ _id: actor.session._id })).toBe(1);
  });

  it('rejects an existing portal session after its central grant is revoked', async () => {
    const actor = await fixture.createActor();
    await fixture.request('get', '/api/v1/me', actor).expect(200);
    await fixture.app.get(RevocationService).grant(actor.grantId, 'http_acceptance');
    const response = await fixture.request('get', '/api/v1/me', actor).expect(401);
    expect(response.body.error.code).toBe('unauthenticated');
  });

  it('allows a recovery session to inspect itself but denies normal account and internal access', async () => {
    const actor = await fixture.createActor({ roles: ['security_admin'], kind: 'recovery' });
    const session = await fixture.request('get', '/api/v1/portal/session', actor).expect(200);
    expect(session.body.kind).toBe('recovery'); expect(session.body.permissions).toEqual([]);
    for (const path of ['/api/v1/me', '/api/v1/internal/users']) {
      const response = await fixture.request('get', path, actor).expect(403);
      expect(response.body.error.code).toBe('recovery_restricted');
    }
  });

  it('protects generated OpenAPI and exposes only the renamed internal routes', async () => {
    await fixture.request('get', '/api/v1/internal/openapi.json').expect(401);
    const ordinary = await fixture.createActor();
    await fixture.request('get', '/api/v1/internal/openapi.json', ordinary).expect(403);
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const response = await fixture.request('get', '/api/v1/internal/openapi.json', admin).expect(200);
    expect(response.body.openapi).toBe('3.1.0');
    expect(response.body.servers).toEqual([{ url: fixture.settings.origin }]);
    const paths = response.body.paths;
    expect(paths['/api/v1/internal/users']).toBeDefined();
    expect(paths['/api/v1/internal/clients']).toBeDefined();
    expect(Object.keys(paths).some((path) => path.startsWith('/api/v1/admin'))).toBe(false);
    expect(paths['/api/v1/internal/users'].get.security).toEqual([{ portalCookie: [], browserCookie: [] }]);
    expect(paths['/api/v1/internal/metrics'].get.responses['200'].content['text/plain'].schema.type).toBe('string');
    for (const path of ['/api/v1/internal/users', '/api/v1/internal/recoveries', '/api/v1/internal/clients', '/api/v1/me/sessions', '/api/v1/internal/audit']) {
      expect(paths[path].get.parameters).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'cursor', in: 'query', required: false }),
        expect.objectContaining({ name: 'limit', in: 'query', schema: expect.objectContaining({ default: 25, maximum: 100 }) }),
      ]));
    }
    expect(paths['/api/v1/internal/users'].get.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'email', in: 'query' }), expect.objectContaining({ name: 'status', in: 'query' }),
    ]));
    expect(paths['/api/v1/internal/clients'].post.parameters).toContainEqual(expect.objectContaining({ name: 'X-CSRF-Token', in: 'header', required: true }));
    expect(response.body.components.securitySchemes.portalCookie).toMatchObject({ type: 'apiKey', in: 'cookie', name: fixture.settings.cookie('portal') });
    const interactionName = fixture.settings.cookie('interaction', false);
    expect(response.body.components.securitySchemes).toMatchObject({
      browserCookie: { in: 'cookie', name: fixture.settings.cookie('browser') },
      interactionCookie: { in: 'cookie', name: interactionName }, interactionSignature: { in: 'cookie', name: interactionName + '.sig' },
    });
    const signedInteraction = { interactionCookie: [], interactionSignature: [] };
    expect(paths['/interaction/{uid}/context'].get.security).toEqual([signedInteraction]);
    expect(paths['/interaction/{uid}/google/complete'].get.security).toEqual([{ ...signedInteraction, browserCookie: [] }]);
    expect(paths['/api/v1/password/forgot'].post.security).toEqual([{ browserCookie: [] }]);
    expect(paths['/api/v1/security/csrf'].get.security).toBeUndefined();
    const start = paths['/api/v1/portal/auth/start'].get;
    expect(start.parameters).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'destination', in: 'query', required: false, schema: expect.objectContaining({ default: 'account' }) }),
      expect.objectContaining({ name: 'stepUp', in: 'query', required: false, schema: expect.objectContaining({ default: 'false' }) }),
    ]));
    for (const path of ['/api/v1/auth/google/callback', '/api/v1/portal/auth/callback']) {
      expect(paths[path].get.security).toEqual([{ browserCookie: [] }]);
      expect(paths[path].get.parameters).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'state', in: 'query', required: true }),
        expect.objectContaining({ name: 'iss', in: 'query', required: true }),
      ]));
    }
    for (const path of ['/api/v1/portal/auth/start', '/api/v1/portal/auth/callback', '/api/v1/auth/google/callback', '/interaction/{uid}/google/complete']) {
      expect(paths[path].get.responses['200']).toBeUndefined();
      expect(paths[path].get.responses['303'].headers.Location.schema.format).toBe('uri-reference');
      expect(paths[path].get.responses.default.$ref).toBe('#/components/responses/ApplicationError');
    }
    expect(paths['/api/v1/auth/methods'].get.responses['200'].content['application/json'].schema.required).toEqual(['password', 'google', 'googleSignupAllowed']);
    expect(paths['/api/v1/security/csrf'].get.responses['200'].content['application/json'].schema.required).toContain('csrfToken');
    expect(paths['/api/v1/password/forgot'].post.responses['202'].content['application/json'].schema.required).toContain('message');
    await fixture.request('get', '/api/v1/admin/users', admin).expect(404);
    await fixture.request('get', '/api/v1/portal/auth/start?destination=admin', admin).expect(400);
  });

  it('documents a success response for every application operation and matches the portal session payload', async () => {
    const admin = await fixture.createActor({ roles: ['security_admin'] });
    const specification = await fixture.request('get', '/api/v1/internal/openapi.json', admin).expect(200);
    const document: OpenAPIObject = specification.body;
    for (const [path, item] of Object.entries(document.paths)) {
      for (const method of ['get', 'post', 'put', 'patch', 'delete'] as const) {
        const operation = item?.[method];
        if (!operation) continue;
        const successes = Object.entries(operation.responses).filter(([code]) => /^[23]\d\d$/.test(code));
        const label = `${method.toUpperCase()} ${path}`;
        expect(successes, label).toHaveLength(1);
        const [status, response] = successes[0];
        if (!response || '$ref' in response) throw new Error(`Missing inline success response for ${label}`);
        if (status === '204') expect(response.content, label).toBeUndefined();
        else if (status === '303') expect(response.headers?.Location, label).toBeDefined();
        else {
          const mediaType = path === '/api/v1/internal/metrics' ? 'text/plain' : 'application/json';
          expect(response.content?.[mediaType]?.schema, label).toBeDefined();
        }
      }
    }
    const session = await fixture.request('get', '/api/v1/portal/session', admin).expect(200);
    const schema = specification.body.paths['/api/v1/portal/session'].get.responses['200'].content['application/json'].schema;
    expect(new Set(schema.required)).toEqual(new Set(Object.keys(session.body)));
    for (const key of ['user', 'assurance']) {
      expect(new Set(schema.properties[key].required)).toEqual(new Set(Object.keys(session.body[key])));
    }
    const clientView = specification.body.paths['/api/v1/internal/clients/{id}'].get.responses['200'].content['application/json'].schema;
    expect(clientView.properties).not.toHaveProperty('clientSecret');
    expect(clientView.properties.metadata.properties).not.toHaveProperty('client_secret');
  });

  it('reports process capacity and retained queue measurements only to audit readers', async () => {
    const path = '/api/v1/internal/metrics';
    await fixture.request('get', path).expect(401);
    const ordinary = await fixture.createActor();
    await fixture.request('get', path, ordinary).expect(403);
    const reader = await fixture.createActor({ roles: ['security_admin'] });
    const database = fixture.database.connection.db!;
    const now = (await database.command({ hello: 1 })).localTime.getTime();
    const live = new Date(now + 3600000);
    const expired = new Date(now - 1000);
    const keys = fixture.app.get(KeyringService);
    const rows = [
      ['pending', 30, live, 0], ['pending', 120, live, 2], ['processing', 360, live, 2, live],
      ['processing', 240, live, 1, expired], ['processing', 270, live, 8, expired],
      ['dead', 800, live, 8], ['sent', 900, live, 1], ['pending', 1000, expired, 2],
      ['dead', 1100, expired, 8], ['processing', 1200, expired, 1, expired],
    ] as const;
    await fixture.database.collection('mail_outbox').insertMany(rows.map(([status, age, purgeAt, attempts, leaseUntil], index) => {
      const id = `fixture-metrics-${index}`;
      return {
        _id: id, eventId: id, status, purgeAt, createdAt: new Date(now - age * 1000),
        nextAttemptAt: new Date(now), attempts, type: 'security_notification',
        ...(leaseUntil && { leaseUntil, leaseOwner: 'fixture-worker' }),
        payload: keys.seal({ to: reader.user.email, subject: 'private fixture subject', text: 'private fixture body' }, `mail:${id}`),
      };
    }));
    const response = await fixture.request('get', path, reader).expect(200);
    expect(response.headers['content-type']).toContain('text/plain');
    const body = response.text;
    expect(body).toMatch(/^ksso_queue_probe_success 1$/m);
    expect(body).toMatch(/^ksso_mail_jobs_pending 5$/m);
    expect(body).toMatch(/^ksso_mail_jobs_awaiting_retry 1$/m);
    expect(body).toMatch(/^ksso_mail_jobs_expired_leases 2$/m);
    expect(body).toMatch(/^ksso_mail_jobs_dead 1$/m);
    const diagnostics = await fixture.request('get', '/api/v1/internal/health', reader).expect(200);
    expect(diagnostics.body.mail).toMatchObject({ pending: 5, awaitingRetry: 1, expiredLeases: 2, dead: 1 });
    const oldest = Number(body.match(/^ksso_mail_oldest_pending_age_seconds (\d+)$/m)?.[1]);
    expect(oldest).toBeGreaterThanOrEqual(360);
    const observedAt = (await database.command({ hello: 1 })).localTime.getTime();
    expect(oldest).toBeLessThanOrEqual(360 + Math.ceil((observedAt - now) / 1000));
    expect(body).toMatch(/^ksso_mongodb_primary_probe_success 1$/m);
    expect(body).toMatch(/^ksso_mongodb_pool_checkouts_total\{outcome="acquired"\} [1-9]\d*$/m);
    expect(body).toMatch(/^ksso_password_hash_queued 0$/m);
    expect(body).toMatch(/^ksso_process_resident_memory_bytes [1-9]\d*$/m);
    expect(body).toMatch(/^ksso_process_peak_resident_memory_bytes [1-9]\d*$/m);
    const hashes = fixture.app.get(PasswordService).capacity();
    expect(body).toContain(`ksso_password_hash_operations_total ${hashes.completed}\n`);
    expect(body).toContain(`ksso_password_hash_failures_total ${hashes.nativeFailures}\n`);
    expect(body).toContain(`ksso_password_hash_execution_seconds_total ${hashes.executionSeconds}\n`);
    expect(body).toMatch(/^ksso_signing_keys_published 1$/m);
    expect(body).not.toContain('ksso_signing_key_activated_timestamp_seconds');
    expect(body).toContain(`ksso_password_hash_concurrency_limit ${fixture.settings.get('KSSO_HASH_CONCURRENCY')}\n`);
    for (const value of [reader.user.email, reader.user._id, reader.session._id, 'fixture-metrics-', 'private fixture']) expect(body).not.toContain(value);
  });

  it('omits unavailable samples and preserves process counters when monitoring reads fail', async () => {
    const queues = vi.spyOn(fixture.database, 'collection').mockImplementationOnce(() => { throw new Error('private queue failure'); });
    const primary = vi.spyOn(fixture.database.connection.db!, 'command').mockRejectedValueOnce(new Error('private primary failure'));
    try {
      const measurements = await fixture.app.get(HealthService).measurements();
      const body = fixture.app.get(MetricsService).render(fixture.app.get(PasswordService).capacity(), measurements);
      expect(body).toMatch(/^ksso_mongodb_primary_probe_success 0$/m);
      expect(body).toMatch(/^ksso_queue_probe_success 0$/m);
      expect(body).toMatch(/^ksso_grant_audits_pending 0$/m);
      expect(body).toContain('ksso_password_hash_active');
      expect(body).toContain('ksso_mongodb_pool_checkouts_total');
      expect(body).not.toMatch(/ksso_mail_jobs_|ksso_mongodb_primary_clock_offset_seconds|ksso_mongodb_majority_commit_gap_seconds|private (?:queue|primary) failure/);
    } finally { queues.mockRestore(); primary.mockRestore(); }
  });

  it('keeps mail gauges available during an audit queue failure and samples the queue again after recovery', async () => {
    const reader = await fixture.createActor({ roles: ['security_admin'] });
    const read = fixture.database.collection.bind(fixture.database);
    const outage = vi.spyOn(fixture.database, 'collection').mockImplementation((name) => {
      if (name === 'grant_revocation_outbox') throw new Error('private audit queue failure');
      return read(name);
    });
    try {
      const scrape = await fixture.request('get', '/api/v1/internal/metrics', reader).expect(200);
      expect(scrape.text).toMatch(/^ksso_queue_probe_success 0$/m);
      expect(scrape.text).toMatch(/^ksso_mail_jobs_pending 0$/m);
      expect(scrape.text).not.toContain('ksso_grant_audits_pending');
      expect(scrape.text).not.toContain('private audit queue failure');
      const response = await fixture.request('get', '/api/v1/internal/health', reader).expect(503);
      expect(response.body.error.code).toBe('unavailable');
      expect(response.text).not.toContain('private audit queue failure');
    } finally { outage.mockRestore(); }
    const scrape = await fixture.request('get', '/api/v1/internal/metrics', reader).expect(200);
    expect(scrape.text).toMatch(/^ksso_queue_probe_success 1$/m);
    expect(scrape.text).toMatch(/^ksso_grant_audits_pending 0$/m);
  });

  it('shares queue scans between overlapping health and metrics requests on the same API', async () => {
    const health = fixture.app.get(HealthService);
    const reads = vi.spyOn(fixture.database, 'collection');
    try {
      const overlapping = Promise.all([health.diagnostics(), health.measurements(), health.diagnostics()]);
      const started = reads.mock.calls.map(([name]) => name);
      const [details, measurements] = await overlapping;
      expect(started.filter(name => name === 'mail_outbox')).toHaveLength(1);
      expect(started.filter(name => name === 'grant_revocation_outbox')).toHaveLength(1);
      expect(measurements.queues).toEqual({ mail: details.mail, grantRevocationAudit: details.grantRevocationAudit });
      reads.mockClear();
      await health.diagnostics();
      expect(reads).toHaveBeenCalledWith('mail_outbox');
      expect(reads).toHaveBeenCalledWith('grant_revocation_outbox');
    } finally { reads.mockRestore(); }
  });

  it('sets browser-binding cookie and HTTP security headers using the canonical HTTPS origin', async () => {
    const response = await fixture.request('get', '/api/v1/security/csrf').expect(200);
    const cookies = response.headers['set-cookie'] as unknown as string[];
    expect(Array.isArray(cookies)).toBe(true);
    const binding = cookies.find((cookie) => cookie.startsWith('__Host-k_sso_browser='));
    expect(binding).toBeDefined();
    for (const attribute of ['HttpOnly', 'Secure', 'SameSite=Lax', 'Path=/']) expect(binding).toContain(attribute);
    expect(binding).not.toMatch(/Domain=/i);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['x-powered-by']).toBeUndefined();
    expect(typeof response.body.csrfToken).toBe('string');
  });

  it('rejects an unapproved request host before creating a browser binding', async () => {
    const response = await fixture.request('get', '/api/v1/security/csrf').set('Host', 'attacker.example.test').expect(400);
    expect(response.body.error.code).toBe('invalid_origin');
    const token = await fixture.request('post', '/OIDC/TOKEN/').set('Host', 'wrong.example.test').expect(400);
    expect(token.body).toEqual({ error: 'invalid_request', error_description: expect.any(String) });
    expect(token.headers.location).toBeUndefined();
    expect(token.text).not.toContain('wrong.example.test');
    expect(await fixture.database.collection('browser_bindings').countDocuments({})).toBe(0);
  });

  it('publishes canonical discovery endpoints and public-only signing keys', async () => {
    const response = await fixture.request('get', '/oidc/.well-known/openid-configuration').expect(200);
    expect(response.body).toMatchObject({
      issuer: fixture.settings.issuer, authorization_endpoint: `${fixture.settings.issuer}/auth`,
      token_endpoint: `${fixture.settings.issuer}/token`, userinfo_endpoint: `${fixture.settings.issuer}/me`, jwks_uri: `${fixture.settings.issuer}/jwks`,
    });
    expect(response.body.response_types_supported).toEqual(['code']);
    const jwks = await fixture.request('get', '/oidc/jwks').expect(200);
    expect(jwks.body.keys).toHaveLength(1);
    expect(jwks.body.keys[0]).toMatchObject({ kid: 'test-signing', kty: 'RSA', alg: 'RS256', use: 'sig' });
    for (const secret of ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k']) expect(jwks.body.keys[0]).not.toHaveProperty(secret);
    expect(typeof jwks.body.keys[0].n).toBe('string'); expect(typeof jwks.body.keys[0].e).toBe('string');
  });
});
