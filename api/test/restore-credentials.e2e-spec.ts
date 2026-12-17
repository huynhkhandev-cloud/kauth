import { expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AuditService } from '../src/audit/audit.service.js';
import { ResetRequestsService } from '../src/credentials/reset-requests.service.js';
import { assertMigrated } from '../src/database/migrations.js';
import { RESTORE_PHASES } from '../src/database/restore-state.js';
import { RestoreService } from '../src/operator/restore.service.js';
import { writeKeyCandidate } from '../src/operator/key-candidate.js';
import { readProtectedFile } from '../src/security/protected-file.js';
import { createHttpFixture } from './support/http-fixture.js';
import {
  authorization, authorizationCode, beginInteraction, callbackParameters, createPasswordIdentity,
  createProtocolClient, enrollExistingTotp, exchangeCode, ProtocolBrowser, submitConsent, submitPassword, tokenRequest, totpCode, verifiedIdentityToken,
} from './support/oidc-flow.js';
import { preparePortalCallback, routePortalFetch, type PortalTransport } from './support/portal-flow.js';
import { withKeyReplica } from './support/replica-cluster.js';
import { captureRestoreArchive } from './support/restore-archive.js';
import { actionMail } from './support/action-mail.js';

it.each(['preserve-verified', 'reenroll'] as const)('invalidates restored credentials and restores administrator access under %s', async policy => {
  const fixture = await createHttpFixture();
  let transport: PortalTransport | undefined;
  try {
    transport = routePortalFetch(fixture);
    const db = fixture.database;
    const restore = new RestoreService(db, fixture.app.get(AuditService));
    const identity = await createPasswordIdentity(fixture, ['security_admin']);
    const updatedIdentity = { ...identity, password: randomBytes(32).toString('base64url') };
    const userId = identity.user._id;
    const secret = await enrollExistingTotp(fixture, identity.user);
    const client = await createProtocolClient(fixture, { offline: true });
    // Keep the browser cookies across the process replacement at the same issuer.
    let serving = fixture;
    const browser = new ProtocolBrowser({ ...fixture, request: (...args) => serving.request(...args) });
    const portal = await preparePortalCallback(fixture, browser, identity, secret);
    await browser.request('get', portal.callback).expect(303);
    await browser.request('get', '/api/v1/portal/session').expect(200);
    const auth = authorization(fixture, client, { scope: 'openid offline_access', prompt: 'consent' });
    const consent = await beginInteraction(browser, auth);
    expect(consent.stage).toBe('consent');
    const code = authorizationCode(await submitConsent(browser, consent.uid), auth);
    const tokens = await exchangeCode(fixture, auth, code).expect(200);
    const access: string = tokens.body.access_token;
    const refresh: string = tokens.body.refresh_token;
    expect(typeof access).toBe('string');
    expect(typeof refresh).toBe('string');
    const inspect = () => tokenRequest(serving, client, { token: access }, '/oidc/token/introspection');
    expect((await inspect().expect(200)).body.active).toBe(true);
    const invitedEmail = 'restore-invited@example.test';
    await browser.initializeCsrf();
    await browser.request('post', '/api/v1/internal/users/invitations', {
      email: invitedEmail, name: 'Restore invitee', roles: ['user'],
    }).expect(202);
    const invitation = await actionMail(fixture, 'invitation', '/invite');
    await db.transaction(async session => {
      await fixture.app.get(ResetRequestsService).issueForAccount(identity.user, session);
      return true;
    });
    const resetMail = await actionMail(fixture, 'password_reset', '/reset-password');

    // Save all five synthetic key files before the state change. The replacement
    // process reads these owner-only copies from a separate fixture directory.
    const sourceFiles = fixture.replicaConfig.environment;
    const directory = mkdtempSync(join(dirname(sourceFiles.KSSO_SIGNING_JWKS_FILE), 'backed-up-keys-'));
    const restoredFiles: Parameters<typeof withKeyReplica>[1] = {};
    for (const field of ['KSSO_SIGNING_JWKS_FILE', 'KSSO_COOKIE_KEYS_FILE', 'KSSO_ENCRYPTION_KEYS_FILE', 'KSSO_LOOKUP_KEYS_FILE', 'KSSO_PORTAL_CLIENT_SECRET_FILE'] as const) {
      const path = join(directory, field);
      writeKeyCandidate(path, readProtectedFile(sourceFiles[field]));
      restoredFiles[field] = path;
    }
    transport.restore();
    transport = undefined;
    await fixture.stopApi();
    const restoreArchive = await captureRestoreArchive(fixture, directory);
    const owner = { accountId: userId, clientId: client.clientId };
    const accessRow = await db.collection('oidc_objects').findOne({ ...owner, kind: 'AccessToken' });
    const refreshRow = await db.collection('oidc_objects').findOne({ ...owner, kind: 'RefreshToken' });
    if (!accessRow || !refreshRow) throw new Error('The archived account is missing an issued credential.');
    const reviewedCredential = await withKeyReplica(fixture, {}, async replica => {
      serving = replica;
      const resetting = new ProtocolBrowser(replica);
      await resetting.initializeCsrf();
      await resetting.request('post', '/api/v1/password/reset', { token: resetMail.token, password: updatedIdentity.password }).expect(204);
      expect((await inspect().expect(200)).body.active).toBe(false);
      await browser.request('get', '/api/v1/portal/session').expect(401);
      const changed = await db.collection('password_credentials').findOne({ userId });
      if (!changed) throw new Error('Expected the post-backup password change.');
      return changed;
    });
    // The isolated operator retains the reviewed credential outside the database being restored.
    await db.transaction(async session => {
      expect((await db.collection('password_credentials').deleteOne({ userId }, { session })).deletedCount).toBe(1);
      expect((await db.collection('mfa_factors').deleteOne({ userId, status: 'active' }, { session })).deletedCount).toBe(1);
      return true;
    });
    await db.collection('password_credentials').dropIndex('user_unique');
    await expect(assertMigrated(db.connection.db!)).rejects.toMatchObject({ code: 'database_index_mismatch' });

    await restoreArchive();
    await assertMigrated(db.connection.db!);
    const restoredCredential = await db.collection('password_credentials').findOne({ userId });
    if (!restoredCredential) throw new Error('Expected the backed-up password credential.');
    expect(restoredCredential.hash === reviewedCredential.hash).toBe(false);
    const restoredAction = await db.collection('action_tokens').findOne({ userId, purpose: 'password_reset', consumedAt: { $exists: false } });
    if (!restoredAction) throw new Error('Expected the previously consumed reset to be pending in the snapshot.');
    expect(await db.collection('mfa_factors').countDocuments({ userId, status: 'active' })).toBe(1);
    expect(await db.collection('invitations').countDocuments({ emailNormalized: invitedEmail, status: 'pending' })).toBe(1);
    expect(await db.collection('mail_outbox').countDocuments({ _id: invitation.job._id, status: 'pending' })).toBe(1);
    expect(await db.collection('portal_sessions').countDocuments({ userId, revokedAt: { $exists: false } })).toBe(1);
    expect(await db.collection('oidc_objects').countDocuments({ _id: { $in: [accessRow._id, refreshRow._id] }, destroyedAt: { $exists: false } })).toBe(2);

    const { operationId } = await restore.start(policy, true, policy === 'preserve-verified');
    for (const phase of RESTORE_PHASES) {
      const batch = await restore.batch(operationId, '500', true);
      expect(batch.processedThisBatch).toBeLessThan(500);
      expect(batch.processed[phase]).toBe(batch.processedThisBatch);
    }
    expect(await restore.status()).toMatchObject({ status: 'reconciling', completedPhases: RESTORE_PHASES.length });
    const repaired = await db.collection('password_credentials').updateOne({
      _id: reviewedCredential._id, userId, hash: restoredCredential.hash,
    }, { $set: { hash: reviewedCredential.hash, changedAt: reviewedCredential.changedAt } });
    expect(repaired.modifiedCount).toBe(1);
    await restore.complete(operationId, true, true, true, 'SYNTHETIC-MATCHING-KEY-RESTORE');

    await withKeyReplica(fixture, restoredFiles, async replica => {
      serving = replica;
      await replica.request('get', '/api/v1/health/ready').expect(200);
      await browser.request('get', '/api/v1/portal/session').expect(401);
      await browser.request('get', '/api/v1/internal/health').expect(401);
      expect(await db.collection('mail_outbox').countDocuments({ _id: invitation.job._id, status: 'dead' })).toBe(1);
      const invitee = new ProtocolBrowser(replica);
      await invitee.initializeCsrf();
      await invitee.request('post', '/api/v1/invitations/accept', { token: invitation.token, password: identity.password }).expect(410);
      expect(await db.collection('users').countDocuments({ emailNormalized: invitedEmail })).toBe(0);
      await invitee.request('post', '/api/v1/password/reset', { token: resetMail.token, password: identity.password }).expect(410);
      expect(restoredAction.expiresAt.getTime()).toBeGreaterThan((await db.primaryTime()).getTime());
      expect(await db.collection('mail_outbox').countDocuments({ _id: resetMail.job._id, status: 'dead' })).toBe(1);
      const signingIn = new ProtocolBrowser(replica);
      const { uid: passwordUid } = await beginInteraction(signingIn, authorization(replica, client));
      await submitPassword(signingIn, passwordUid, identity).expect(401);
      expect((await inspect().expect(200)).body.active).toBe(false);
      const denied = await tokenRequest(replica, client, { grant_type: 'refresh_token', refresh_token: refresh }).expect(400);
      expect(denied.body.error).toBe('invalid_grant');
      expect(denied.body.access_token).toBeUndefined();
      // The original credential lifetimes must still be open for this to exercise restore invalidation.
      expect(accessRow.expiresAt?.getTime()).toBeGreaterThan(Date.now());
      expect(refreshRow.expiresAt?.getTime()).toBeGreaterThan(Date.now());
      const silent = authorization(replica, client, { scope: 'openid', prompt: 'none' });
      expect(callbackParameters(await browser.request('get', silent.path), silent).get('error')).toBe('login_required');

      let activeSecret = secret;
      if (policy === 'reenroll') {
        const enrolling = new ProtocolBrowser(replica);
        const request = authorization(replica, client, { scope: 'openid', prompt: 'consent' });
        const { uid } = await beginInteraction(enrolling, request);
        const password = await submitPassword(enrolling, uid, updatedIdentity).expect(200);
        expect(password.body.stage).toBe('enroll');
        const path = `/interaction/${uid}/totp`;
        await enrolling.request('post', path + '/verify', { code: totpCode(secret) }).expect(409);
        await enrolling.request('get', '/api/v1/internal/health').expect(401);
        const enrollment = await enrolling.request('post', path + '/enroll', {}).expect(200);
        activeSecret = enrollment.body.secret;
        expect(typeof activeSecret).toBe('string');
        expect(activeSecret === secret).toBe(false);
        const confirmed = await enrolling.request('post', path + '/confirm', {
          factorId: enrollment.body.factorId, code: totpCode(activeSecret),
        }).expect(200);
        expect(confirmed.body.stage).toBe('consent');
        expect(confirmed.body.recoveryCodes).toHaveLength(10);
        const newCode = authorizationCode(await submitConsent(enrolling, uid), request);
        const tokens = await exchangeCode(replica, request, newCode).expect(200);
        const claims = await verifiedIdentityToken(replica, tokens.body.id_token, request);
        expect(claims).toMatchObject({ sub: identity.user.subject, amr: ['pwd', 'otp', 'mfa'] });
      }

      const freshBrowser = new ProtocolBrowser(replica);
      const fresh = await preparePortalCallback(replica, freshBrowser, updatedIdentity, activeSecret, { destination: 'internal', otpOffsetMs: 30000 });
      await freshBrowser.request('get', fresh.callback).expect(303);
      const current = await freshBrowser.request('get', '/api/v1/portal/session').expect(200);
      expect(current.body.user.subject).toBe(identity.user.subject);
      expect(current.body.assurance.amr).toEqual(['pwd', 'otp', 'mfa']);
      expect(current.body.roles).toContain('security_admin');
      await freshBrowser.request('get', '/api/v1/internal/health').expect(200);
    });
  } finally {
    transport?.restore();
    await fixture.close();
  }
}, 240000);
