import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { GOOGLE_ISSUER } from '../src/federation/google.service.js';
import { PasswordService } from '../src/credentials/password.service.js';
import { UsersService } from '../src/users/users.service.js';
import { actionMail } from './support/action-mail.js';
import { createGoogleSigningMaterial, routeGoogleFetch, type GoogleIdentity, type GoogleTransport } from './support/google-flow.js';
import { serveGoogleFixture } from './support/google-loopback.js';
import type { HttpActor, HttpFixture } from './support/http-fixture.js';
import { ProtocolBrowser, authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient, exchangeCode, submitConsent, submitPassword, verifiedIdentityToken } from './support/oidc-flow.js';
import { createReplicaCluster } from './support/replica-cluster.js';

describe('Google ownership across independent API processes', () => {
  let cluster: Awaited<ReturnType<typeof createReplicaCluster>>;
  let upstream: Awaited<ReturnType<typeof serveGoogleFixture>>;
  let signing: ReturnType<typeof createGoogleSigningMaterial>;
  let transport: GoogleTransport;
  beforeAll(async () => {
    signing = createGoogleSigningMaterial();
    upstream = await serveGoogleFixture((input, init) => transport.respond(input, init));
    cluster = await createReplicaCluster({ googleFixturePort: upstream.port });
  });
  beforeEach(async () => {
    await cluster.shared.reset();
    transport = routeGoogleFetch(cluster.owner, signing);
  });
  afterEach(() => { transport?.restore(); });
  afterAll(async () => { try { await cluster?.close(); } finally { await upstream?.close(); } });

  function identity(): GoogleIdentity { return { sub: randomUUID(), email: `${randomUUID()}@example.test`, name: 'Fixture member' }; }

  async function login(replica: HttpFixture, google: GoogleIdentity) {
    // Different RPs give the transactions independent client-policy guards.
    const request = authorization(replica, await createProtocolClient(replica));
    const browser = new ProtocolBrowser(replica);
    const { uid } = await beginInteraction(browser, request);
    const start = await browser.request('post', `/interaction/${uid}/google/start`, {}).expect(200);
    const remote = transport.authorize(start.body.redirectTo, { identity: google });
    return {
      claim: () => browser.request('get', remote.callback),
      async finish(location: string) {
        await browser.request('get', location).expect(303);
        const code = authorizationCode(await submitConsent(browser, uid), request);
        const tokens = await exchangeCode(replica, request, code).expect(200);
        return (await verifiedIdentityToken(replica, tokens.body.id_token, request)).sub;
      },
    };
  }

  async function link(replica: HttpFixture, actor: HttpActor, google: GoogleIdentity) {
    const start = await replica.request('post', '/api/v1/me/identities/google', actor).send({}).expect(200);
    const url = new URL(transport.authorize(start.body.redirectTo, { identity: google }).callback);
    return () => replica.request('get', url.pathname + url.search, actor);
  }

  // Let the peer commit after this API has read the mapping in its transaction
  // but before its first account insert. The real unique indexes decide the result.
  function beforeAccountInsert(work: () => Promise<void>) {
    const users = cluster.owner.app.get(UsersService);
    const create = users.create.bind(users);
    vi.spyOn(users, 'create').mockImplementationOnce(async (input, session) => {
      await work();
      return create(input, session);
    });
  }

  it.each([true, false])('resolves first sign-ins with the same normalized email (same Google subject=%s)', async (sameSubject) => {
    const google = identity();
    const left = await login(cluster.owner, google);
    const right = await login(cluster.peer, { ...google, sub: sameSubject ? google.sub : randomUUID(), email: google.email.toUpperCase() });
    let winnerLocation = '';
    beforeAccountInsert(async () => { winnerLocation = (await right.claim().expect(303)).headers.location; });
    const result = await left.claim().expect(sameSubject ? 303 : 409);
    const db = cluster.shared.database;
    const users = await db.collection('users').find({}).toArray();
    expect(users).toHaveLength(1);
    expect(users[0].emailNormalized).toBe(google.email);
    expect(await right.finish(winnerLocation)).toBe(users[0].subject);
    if (sameSubject) expect(await left.finish(result.headers.location)).toBe(users[0].subject);
    else expect(result.body.error.code).toBe('google_link_required');
    const mappings = await db.collection('external_identities').find({ issuer: GOOGLE_ISSUER }).toArray();
    expect(mappings).toHaveLength(1);
    expect(mappings[0].userId).toBe(users[0]._id);
    expect(await cluster.owner.app.get(UsersService).roles(users[0]._id)).toEqual(['user']);
    expect(await db.collection('mail_outbox').countDocuments()).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ action: 'authentication.google_failed' })).toBe(sameSubject ? 0 : 1);
    expect(transport.calls.filter((call) => call.path === '/fixture/token')).toHaveLength(2);
  });

  it.each(['Google', 'invitation'] as const)('keeps the winning %s account when Google signup overlaps invitation acceptance', async (winner) => {
    const google = identity();
    const admin = await cluster.shared.createActor({ roles: ['security_admin'] });
    await cluster.owner.request('post', '/api/v1/internal/users/invitations', admin).send({
      email: google.email.toUpperCase(), name: 'Invited member', roles: ['client_admin'],
    }).expect(202);
    const { token } = await actionMail(cluster.shared, 'invitation', '/invite');
    const googleWins = winner === 'Google';
    const first = await login(googleWins ? cluster.peer : cluster.owner, google);
    const invited = new ProtocolBrowser(googleWins ? cluster.owner : cluster.peer);
    await invited.initializeCsrf();
    const password = randomUUID();
    const accept = () => invited.request('post', '/api/v1/invitations/accept', { token, password });
    let location = '';
    if (googleWins) {
      beforeAccountInsert(async () => { location = (await first.claim().expect(303)).headers.location; });
      await accept().expect(410);
    } else {
      beforeAccountInsert(async () => { await accept().expect(204); });
      expect((await first.claim().expect(409)).body.error.code).toBe('google_link_required');
    }
    const db = cluster.shared.database;
    const [user, ...extra] = await db.collection('users').find({ emailNormalized: google.email }).toArray();
    if (!user || extra.length) throw new Error('Expected one account for the fixture address.');
    expect(user.name).toBe(googleWins ? google.name : 'Invited member');
    expect((await cluster.shared.app.get(UsersService).roles(user._id)).sort()).toEqual(googleWins ? ['user'] : ['client_admin', 'user']);
    expect(await db.collection('password_credentials').countDocuments({ userId: user._id })).toBe(googleWins ? 0 : 1);
    expect(await db.collection('external_identities').countDocuments({ issuer: GOOGLE_ISSUER, subject: google.sub, userId: user._id })).toBe(googleWins ? 1 : 0);
    expect(await db.collection('invitations').findOne({ emailNormalized: google.email })).toMatchObject({ status: googleWins ? 'pending' : 'accepted' });
    expect(await db.collection('mail_outbox').countDocuments({ type: 'security_notification' })).toBe(1);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(googleWins ? 1 : 0);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.invitation_accepted' })).toBe(googleWins ? 0 : 1);
    if (googleWins) expect(await first.finish(location)).toBe(user.subject);
  });

  it('uses the explicit link committed during first sign-in and preserves the existing local profile', async () => {
    const google = identity();
    const actor = await cluster.shared.createActor();
    const first = await login(cluster.owner, google);
    const claimLink = await link(cluster.peer, actor, google);
    beforeAccountInsert(async () => { await claimLink().expect(303); });
    const result = await first.claim().expect(303);
    expect(await first.finish(result.headers.location)).toBe(actor.user.subject);
    const db = cluster.shared.database;
    expect(await db.collection('users').countDocuments({})).toBe(1);
    expect((await db.collection('users').findOne({ _id: actor.user._id }))?.email).toBe(actor.user.email);
    expect(await db.collection('external_identities').findOne({ subject: google.sub })).toMatchObject({ userId: actor.user._id, manifestId: 'google-explicit-link' });
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(0);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_linked' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments()).toBe(1);
  });

  it('allows one of two signed-in users to link the same Google identity', async () => {
    const google = identity();
    const actors = [await cluster.shared.createActor(), await cluster.shared.createActor()];
    const left = await link(cluster.owner, actors[0], google);
    const right = await link(cluster.peer, actors[1], google);
    const results = await Promise.all([left(), right()]);
    const winner = results.findIndex((response) => response.status === 303);
    expect([0, 1]).toContain(winner);
    expect(results[1 - winner].status).toBe(409);
    expect(results[1 - winner].body.error.code).toBe('google_link_conflict');
    const db = cluster.shared.database;
    const mappings = await db.collection('external_identities').find({ issuer: GOOGLE_ISSUER, subject: google.sub }).toArray();
    expect(mappings.map((mapping) => mapping.userId)).toEqual([actors[winner].user._id]);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_linked' })).toBe(1);
    const denials = await db.collection('audit_events').find({ action: 'authentication.google_failed' }).toArray();
    expect(denials).toMatchObject([{
      actor: actors[1 - winner].user._id, requestId: results[1 - winner].headers['x-request-id'],
      outcome: 'failure', metadata: { method: 'link', reason: 'google_link_conflict' },
    }]);
    expect(await db.collection('mail_outbox').countDocuments()).toBe(1);
    await cluster.peer.request('get', '/api/v1/me/identities', actors[1 - winner]).expect(200);
  });

  it.each(['password', 'abort'] as const)('retains the %s transition completed on the other replica during Google sign-in', async (choice) => {
    const localUser = choice === 'password' ? await createPasswordIdentity(cluster.shared) : undefined;
    const client = await createProtocolClient(cluster.shared);
    const browser = new ProtocolBrowser(cluster.shared);
    const { uid } = await beginInteraction(browser, authorization(cluster.shared, client));
    const start = await browser.request('post', `/interaction/${uid}/google/start`, {}).expect(200);
    const remote = transport.authorize(start.body.redirectTo);
    transport.setAfterUserInfo(async () => {
      const request = localUser ? submitPassword(browser, uid, localUser) : browser.request('post', `/interaction/${uid}/abort`, {});
      await request.set('X-KSSO-Test-Replica', 'peer').expect('X-KSSO-Test-Replica', 'peer').expect(200);
    });
    await browser.request('get', remote.callback).set('X-KSSO-Test-Replica', 'owner').expect('X-KSSO-Test-Replica', 'owner').expect(410);
    const db = cluster.shared.database;
    const interaction = await db.collection('authentication_transactions').findOne({ clientId: client.clientId });
    expect(interaction?.stage).toBe(localUser ? 'consent' : 'aborted');
    expect(interaction?.userId).toBe(localUser?.user._id);
    expect(await db.collection('users').countDocuments()).toBe(localUser ? 1 : 0);
    expect(await db.collection('external_identities').countDocuments()).toBe(0);
    expect(await db.collection('mail_outbox').countDocuments()).toBe(0);
  });

  it('requires a new sign-in after another process unlinks the observed mapping and links a new owner', async () => {
    const google = identity();
    const db = cluster.owner.database;
    const old = await cluster.shared.createActor();
    const next = await cluster.shared.createActor();
    const hash = await cluster.owner.app.get(PasswordService).hash(randomUUID());
    await db.collection('password_credentials').insertOne({ _id: randomUUID(), userId: old.user._id, hash, changedAt: new Date() });
    await db.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject: google.sub, userId: old.user._id, manifestId: 'fixture', createdAt: new Date() });
    const first = await login(cluster.owner, google);
    const claimLink = await link(cluster.peer, next, google);
    // The owner's next transaction starts after its initial mapping lookup.
    const transaction = db.transaction.bind(db);
    vi.spyOn(db, 'transaction').mockImplementationOnce(async (work) => {
      await cluster.peer.request('delete', '/api/v1/me/identities/google', old).send({}).expect(204);
      await claimLink().expect(303);
      return transaction(work);
    });
    expect((await first.claim().expect(409)).body.error.code).toBe('google_link_conflict');
    expect(await db.collection('google_login_transactions').countDocuments({ purpose: 'login', status: 'verified' })).toBe(0);
    const fresh = await login(cluster.owner, google);
    const approved = await fresh.claim().expect(303);
    expect(await fresh.finish(approved.headers.location)).toBe(next.user.subject);
    expect(await db.collection('users').countDocuments()).toBe(2);
    expect(await db.collection('audit_events').countDocuments({ action: 'account.google_registered' })).toBe(0);
  });
});
