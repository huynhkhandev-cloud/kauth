import { randomUUID } from 'node:crypto';
import { chmodSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditService } from '../src/audit/audit.service.js';
import { AuthorizationService } from '../src/authorization/authorization.service.js';
import { ClientsService, clientInputSchema } from '../src/clients/clients.service.js';
import { HealthService } from '../src/health/health.service.js';
import { ProviderService } from '../src/oidc/provider.service.js';
import { PortalRotationService } from '../src/operator/portal-rotation.service.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { SecurityContext } from '../src/security/security-context.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { createPasswordIdentity, enrollExistingTotp, ProtocolBrowser } from './support/oidc-flow.js';
import { preparePortalCallback, routePortalFetch } from './support/portal-flow.js';

describe('portal secret cutover (isolated operator service and HTTP provider)', () => {
  let fixture: HttpFixture;
  let keys: KeyringService;
  let clients: ClientsService;
  let audit: AuditService;
  let rotation: PortalRotationService;
  let portalFile: string;

  beforeAll(async () => { fixture = await createHttpFixture(); });
  beforeEach(async () => {
    await fixture.reset();
    keys = fixture.app.get(KeyringService); clients = fixture.app.get(ClientsService); audit = fixture.app.get(AuditService);
    // This path belongs to createKeyFixture's disposable directory, never the application configuration.
    portalFile = fixture.settings.get('KSSO_PORTAL_CLIENT_SECRET_FILE');
    writeFileSync(portalFile, `${keys.portalSecret}\n`, { mode: 0o600 });
    rotation = new PortalRotationService(fixture.database, fixture.settings, clients, keys, audit);
  });
  afterAll(async () => { await fixture?.close(); });

  const clientId = () => fixture.settings.get('KSSO_PORTAL_CLIENT_ID');
  async function policy() {
    const record = await fixture.database.collection('client_policies').findOne({ clientId: clientId() });
    if (!record) throw new Error('The synthetic portal policy is missing.');
    return record;
  }
  function candidate(secret = keys.random()) {
    const path = join(dirname(portalFile), `portal-candidate-${randomUUID()}.txt`);
    writeFileSync(path, `${secret}\n`, { mode: 0o600, flag: 'wx' });
    return { path, secret };
  }
  const rotationEvents = () => fixture.database.collection('audit_events').find({ action: 'operator.portal_secret_rotated' }).toArray();
  const grant = (id: string) => fixture.app.get(SecurityContext).run(() => fixture.app.get(ProviderService).provider.Grant.find(id));
  function readiness(currentKeys = keys, currentClients = clients) {
    // A fresh HealthService avoids claiming instant invalidation of its five-second healthy cache.
    return new HealthService(fixture.database, fixture.app.get(ProviderService), currentClients, currentKeys);
  }
  function loadCandidate(secret: string) {
    writeFileSync(portalFile, `${secret}\n`, { mode: 0o600 });
    const nextKeys = new KeyringService(fixture.settings);
    const nextClients = new ClientsService(fixture.database, nextKeys, audit, fixture.settings, fixture.app.get(AuthorizationService), fixture.app.get(SecurityContext));
    return { keys: nextKeys, clients: nextClients, rotation: new PortalRotationService(fixture.database, fixture.settings, nextClients, nextKeys, audit) };
  }
  async function probeClient(secret: string, accepted: boolean) {
    const credentials = Buffer.from(`${encodeURIComponent(clientId())}:${encodeURIComponent(secret)}`).toString('base64');
    // A nonexistent code distinguishes accepted client authentication from invalid_client;
    // this probe intentionally cannot issue tokens and does not represent a portal login.
    const response = await fixture.request('post', '/oidc/token').set('Authorization', `Basic ${credentials}`).type('form').send({
      grant_type: 'authorization_code', code: keys.random(), code_verifier: keys.random(),
      redirect_uri: `${fixture.settings.origin}/api/v1/portal/auth/callback`,
    }).expect(accepted ? 400 : 401);
    expect(response.body.error).toBe(accepted ? 'invalid_grant' : 'invalid_client');
    expect(response.body.access_token).toBeUndefined(); expect(response.body.id_token).toBeUndefined();
    expect(JSON.stringify(response.body)).not.toContain(secret);
  }

  it('changes provider authentication, invalidates an old portal grant/session and requires the new local file', async () => {
    const actor = await fixture.createActor({ roles: ['user'] });
    await fixture.request('get', '/api/v1/me', actor).expect(200);
    expect(await grant(actor.grantId)).toBeDefined();
    await probeClient(keys.portalSecret, true); // Populate the installed provider's dynamic client cache.
    const before = await policy(); const metadata = clients.metadata(before); const next = candidate();
    const result = await rotation.rotate(next.path, String(before.version), true);
    expect(result).toEqual({ clientId: clientId(), version: before.version + 1, alreadyApplied: false, deployCandidateToEveryReplica: true, oldPortalGrantsInvalidated: true });
    const after = await policy();
    expect(after).toEqual({ ...before, version: before.version + 1, portalSecretRotationVersion: before.version + 1, metadata: expect.any(Object), updatedAt: expect.any(Date) });
    expect(clients.metadata(after)).toEqual({ ...metadata, client_secret: next.secret });
    expect(JSON.stringify(after)).not.toContain(next.secret);
    expect(readFileSync(portalFile, 'utf8').trim()).toBe(keys.portalSecret);
    expect(readFileSync(next.path, 'utf8').trim()).toBe(next.secret);
    expect(await grant(actor.grantId)).toBeUndefined();
    await fixture.request('get', '/api/v1/me', actor).expect(401);
    await probeClient(keys.portalSecret, false); await probeClient(next.secret, true);
    await expect(rotation.status()).resolves.toEqual({ clientId: clientId(), status: 'active', version: after.version, configuredSecretMatches: false });
    await expect(clients.assertPortalConfiguration()).rejects.toMatchObject({ code: 'portal_configuration_required' });
    await expect(readiness().ready()).rejects.toMatchObject({ code: 'unavailable' });
    const loaded = loadCandidate(next.secret);
    await expect(loaded.clients.assertPortalConfiguration()).resolves.toBeUndefined();
    await expect(readiness(loaded.keys, loaded.clients).ready()).resolves.toEqual({ status: 'ready' });
    const status = await loaded.rotation.status();
    expect(status.configuredSecretMatches).toBe(true);
    const events = await rotationEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor: 'operator:cli', target: clientId(), outcome: 'success', metadata: { version: after.version } });
    for (const secret of [keys.portalSecret, next.secret]) expect(JSON.stringify({ result, status, events })).not.toContain(secret);
  });

  it('reports a portal configuration failure if the secret changes between authorization and code exchange', async () => {
    const transport = routePortalFetch(fixture);
    try {
      const browser = new ProtocolBrowser(fixture);
      const identity = await createPasswordIdentity(fixture);
      const totp = await enrollExistingTotp(fixture, identity.user);
      const flow = await preparePortalCallback(fixture, browser, identity, totp);
      const before = await policy();
      await rotation.rotate(candidate().path, String(before.version), true);

      const failed = await browser.request('get', flow.callback).expect(503).expect('Retry-After', '5');
      expect(failed.body.error.code).toBe('unavailable');
      expect(transport.calls.map(call => call.path)).toEqual(['/oidc/token']);
      expect(await fixture.database.collection('portal_sessions').countDocuments({ userId: identity.user._id })).toBe(0);
      const events = await fixture.database.collection('audit_events').find({ action: 'portal.callback_failed' }).toArray();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ actor: 'anonymous', outcome: 'failure', metadata: { reason: 'portal_client_authentication' } });
      await browser.request('get', flow.callback).expect(410);
      expect(transport.calls).toHaveLength(1);
    } finally { transport.restore(); }
  });

  it('retries the same candidate and original version without another mutation or audit, before and after loading it', async () => {
    const before = await policy(); const next = candidate();
    await rotation.rotate(next.path, String(before.version), true);
    const committed = await policy(); const events = await rotationEvents();
    await expect(rotation.rotate(next.path, String(before.version), true)).resolves.toMatchObject({ alreadyApplied: true, version: committed.version });
    const loaded = loadCandidate(next.secret);
    await expect(loaded.rotation.rotate(next.path, String(before.version), true)).resolves.toMatchObject({ alreadyApplied: true, version: committed.version });
    expect(await policy()).toEqual(committed); expect(await rotationEvents()).toEqual(events);
    await expect(loaded.rotation.rotate(next.path, String(committed.version), true)).rejects.toMatchObject({ code: 'portal_secret_unchanged' });
  });

  it('rolls back the sealed secret, policy version and inserted audit after an audit failure', async () => {
    const actor = await fixture.createActor({ roles: ['user'] });
    const before = await policy(); const next = candidate();
    const record = audit.record.bind(audit);
    const fault = vi.spyOn(audit, 'record').mockImplementation(async (input, session) => {
      const id = await record(input, session);
      if (input.action === 'operator.portal_secret_rotated') throw new Error('Synthetic portal rotation audit failure');
      return id;
    });
    await expect(rotation.rotate(next.path, String(before.version), true)).rejects.toThrow('Synthetic portal rotation audit failure');
    expect(await policy()).toEqual(before); expect(await rotationEvents()).toEqual([]);
    expect(await grant(actor.grantId)).toBeDefined();
    await fixture.request('get', '/api/v1/me', actor).expect(200);
    await expect(clients.assertPortalConfiguration()).resolves.toBeUndefined();
    await probeClient(keys.portalSecret, true); await probeClient(next.secret, false);
    fault.mockRestore();
    await expect(rotation.rotate(next.path, String(before.version), true)).resolves.toMatchObject({ alreadyApplied: false, version: before.version + 1 });
    expect(await rotationEvents()).toHaveLength(1);
  });

  it.each(['same-candidate', 'different-candidates'] as const)('serializes %s callers from the first administration write', async (kind) => {
    const before = await policy(); const first = candidate(); const second = kind === 'same-candidate' ? first : candidate();
    const peer = new PortalRotationService(fixture.database, fixture.settings, clients, keys, audit);
    const outcomes = await Promise.allSettled([
      rotation.rotate(first.path, String(before.version), true), peer.rotate(second.path, String(before.version), true),
    ]);
    const fulfilled = outcomes.filter((outcome) => outcome.status === 'fulfilled');
    expect(fulfilled).toHaveLength(kind === 'same-candidate' ? 2 : 1);
    if (kind === 'same-candidate') expect(fulfilled.map((outcome) => outcome.value.alreadyApplied).sort()).toEqual([false, true]);
    else {
      const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
      expect(rejected?.status === 'rejected' ? rejected.reason.code : undefined).toBe('portal_conflict');
    }
    const after = await policy();
    expect(after.version).toBe(before.version + 1); expect(after.portalSecretRotationVersion).toBe(after.version);
    expect([first.secret, second.secret]).toContain(clients.metadata(after).client_secret);
    expect(await rotationEvents()).toHaveLength(1);
  });

  it('rejects missing offline attestation, invalid or stale versions, and an unchanged secret', async () => {
    const before = await policy(); const next = candidate();
    await expect(rotation.rotate(next.path, String(before.version), false)).rejects.toMatchObject({ code: 'portal_offline_required' });
    for (const version of [undefined, '', '0', '-1', '1.5', 'NaN', 'Infinity', String(Number.MAX_SAFE_INTEGER)]) {
      await expect(rotation.rotate(next.path, version, true)).rejects.toMatchObject({ code: 'portal_version' });
    }
    await expect(rotation.rotate(next.path, String(before.version + 1), true)).rejects.toMatchObject({ code: 'portal_conflict' });
    await expect(rotation.rotate(candidate(keys.portalSecret).path, String(before.version), true)).rejects.toMatchObject({ code: 'portal_secret_unchanged' });
    expect(await policy()).toEqual(before); expect(await rotationEvents()).toEqual([]);
  });

  it.each(['missing', 'relative', 'symlink', 'shared-permissions', 'short', 'bad-alphabet'] as const)('rejects %s candidate input without changing the portal', async (kind) => {
    const before = await policy(); const next = candidate(kind === 'short' ? 'short' : kind === 'bad-alphabet' ? '+'.repeat(43) : undefined);
    let path: string | undefined = next.path;
    if (kind === 'missing') path = undefined;
    if (kind === 'relative') path = relative(process.cwd(), next.path);
    if (kind === 'shared-permissions') chmodSync(path!, 0o644);
    if (kind === 'symlink') { path = `${next.path}.link`; symlinkSync(next.path, path); }
    await expect(rotation.rotate(path, String(before.version), true)).rejects.toMatchObject({
      code: 'portal_secret_input', publicMessage: 'Use --input with an absolute path to a protected plain-text secret file generated by keyring portal:generate.',
    });
    expect(await policy()).toEqual(before); expect(await rotationEvents()).toEqual([]);
  });

  it.each(['missing', 'disabled', 'wrong-secret', 'weaker-policy'] as const)('refuses a %s portal before any rotation write', async (kind) => {
    const before = await policy(); const next = candidate();
    if (kind === 'missing') await fixture.database.collection('client_policies').deleteOne({ _id: before._id });
    if (kind === 'disabled') await fixture.database.collection('client_policies').updateOne({ _id: before._id }, { $set: { status: 'disabled' } });
    if (kind === 'wrong-secret') await fixture.database.collection('client_policies').updateOne({ _id: before._id }, { $set: { metadata: keys.seal({ ...clients.metadata(before), client_secret: keys.random() }, `client:${before._id}`) } });
    if (kind === 'weaker-policy') await fixture.database.collection('client_policies').updateOne({ _id: before._id }, { $set: { requireMfa: false } });
    const changed = await fixture.database.collection('client_policies').findOne({ _id: before._id });
    const code = kind === 'missing' || kind === 'disabled' ? 'portal_missing' : kind === 'wrong-secret' ? 'portal_secret_mismatch' : 'portal_configuration_required';
    await expect(rotation.rotate(next.path, String(before.version), true)).rejects.toMatchObject({ code });
    expect(await fixture.database.collection('client_policies').findOne({ _id: before._id })).toEqual(changed);
    expect(await rotationEvents()).toEqual([]);
  });

  it('does not infer a completed rotation from matching version and secret without the rotation marker', async () => {
    const before = await policy(); const next = candidate();
    await fixture.database.collection('client_policies').updateOne({ _id: before._id }, {
      $set: { metadata: keys.seal({ ...clients.metadata(before), client_secret: next.secret }, `client:${before._id}`) }, $inc: { version: 1 },
    });
    const changed = await policy();
    await expect(rotation.rotate(next.path, String(before.version), true)).rejects.toMatchObject({ code: 'portal_conflict' });
    expect(await policy()).toEqual(changed); expect(await rotationEvents()).toEqual([]);
  });

  it('requires renewed review after a later client edit and current local secret for a subsequent rotation', async () => {
    const before = await policy(); const first = candidate(); const second = candidate();
    await rotation.rotate(first.path, String(before.version), true);
    await expect(rotation.rotate(second.path, String(before.version + 1), true)).rejects.toMatchObject({ code: 'portal_secret_mismatch' });
    const loaded = loadCandidate(first.secret);
    await loaded.clients.save(clientInputSchema.parse({
      clientId: clientId(), name: 'Reviewed portal edit', redirectUris: [`${fixture.settings.origin}/api/v1/portal/auth/callback`],
      postLogoutRedirectUris: [`${fixture.settings.origin}/signed-out`], scopes: ['openid', 'profile', 'email'], requireMfa: true,
      consent: 'trusted', tokenEndpointAuthMethod: 'client_secret_basic',
    }), 'operator:cli', { update: true, expectedVersion: before.version + 1 });
    const edited = await policy(); expect(edited.portalSecretRotationVersion).toBeUndefined();
    await expect(loaded.rotation.rotate(first.path, String(before.version), true)).rejects.toMatchObject({ code: 'portal_conflict' });
    await expect(loaded.rotation.rotate(second.path, String(edited.version), true)).resolves.toMatchObject({ alreadyApplied: false, version: edited.version + 1 });
    const final = await policy();
    expect(clients.metadata(final).client_secret).toBe(second.secret);
    expect(await rotationEvents()).toHaveLength(2);
  });
});
