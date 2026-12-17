import { ConfigService } from '@nestjs/config';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import type { Environment } from '../src/config/environment.js';
import { Settings } from '../src/config/settings.js';
import { keyringCommand } from '../src/operator/keyring-command.js';
import { KeyringService } from '../src/security/keyring.service.js';
import { createHttpFixture } from './support/http-fixture.js';
import { authorization, createPasswordIdentity, createProtocolClient, ProtocolBrowser, requestInteraction, submitPassword } from './support/oidc-flow.js';
import { withKeyReplica } from './support/replica-cluster.js';

it('enforces one password budget for concurrent requests during lookup-key activation', async () => {
  const owner = await createHttpFixture();
  try {
    const environment = owner.replicaConfig.environment;
    const original = environment.KSSO_LOOKUP_KEYS_FILE;
    const staged = join(dirname(original), 'lookup.staged.json');
    const active = join(dirname(original), 'lookup.active.json');
    const result = keyringCommand(['ring:stage', '--input', original, '--output', staged]);
    if (typeof result === 'string' || !('keyId' in result) || !result.keyId) throw new Error('Missing staged lookup key ID.');
    keyringCommand(['ring:activate', '--input', staged, '--output', active, '--kid', result.keyId]);
    const keys = new KeyringService(new Settings(new ConfigService<Environment, true>({ ...environment, KSSO_LOOKUP_KEYS_FILE: active })));
    const client = await createProtocolClient(owner);
    const identity = await createPasswordIdentity(owner);
    const ip = '192.0.2.36';
    await withKeyReplica(owner, { KSSO_LOOKUP_KEYS_FILE: staged }, async (first) => {
      await withKeyReplica(owner, { KSSO_LOOKUP_KEYS_FILE: active }, async (second) => {
        const replicas = [first, second];
        let target = first;
        const browser = new ProtocolBrowser({ ...owner, request: (...args) => target.request(...args) });
        await browser.initializeCsrf();
        const uid = await requestInteraction(browser, authorization(first, client));
        const contextPath = `/interaction/${uid}/context`;
        const open = (replica: typeof first) => { target = replica; return browser.request('get', contextPath); };
        const opened = await Promise.all(replicas.map((replica) => open(replica).expect(200)));
        expect(opened[0].body).toEqual(opened[1].body);
        const interactions = owner.database.collection('authentication_transactions');
        const filter = { uidDigest: { $in: keys.digests('interaction', uid) } };
        expect(await interactions.countDocuments(filter)).toBe(1);
        const responses = await Promise.all(Array.from({ length: 12 }, (_, index) => {
          target = replicas[index % 2];
          return submitPassword(browser, uid, { ...identity, password: 'incorrect' }).set('X-Forwarded-For', ip);
        }));
        for (const response of responses) {
          expect([401, 429]).toContain(response.status);
          expect(response.body.error.code).toBe(response.status === 401 ? 'invalid_credentials' : 'rate_limited');
        }
        const failures = responses.filter((response) => response.status === 401).length;
        // A short burst may cross one natural fifteen-minute boundary.
        expect(failures).toBeGreaterThanOrEqual(5);
        expect(failures).toBeLessThanOrEqual(10);
        expect(await owner.database.collection('audit_events').countDocuments({ action: 'authentication.password_failed' })).toBe(failures);
        const rows = owner.database.collection('rate_limit_buckets');
        const email = identity.user.emailNormalized;
        for (const [scope, value, total] of [
          ['login-pair', email + '\0' + ip, failures], ['login-account', email, 12],
        ] as const) {
          const trackers = keys.digests('rate:' + scope, value);
          expect(trackers).toHaveLength(2);
          const counts = await Promise.all(trackers.map((tracker) => rows.find({ tracker }, {
            projection: { _id: 0, window: 1, count: 1 },
          }).sort({ window: 1 }).toArray()));
          expect(counts[0]).toEqual(counts[1]);
          expect(counts[0].reduce((sum, row) => sum + row.count, 0)).toBe(total);
          if (scope === 'login-pair') expect(Math.max(...counts[0].map((row) => row.count))).toBe(5);
        }
        // A provider cookie can still be live after the application row is removed.
        // Both replicas must direct the browser to start a fresh authorization.
        expect((await interactions.deleteOne(filter)).deletedCount).toBe(1);
        for (const replica of replicas) await open(replica).expect(410);
        expect(await interactions.countDocuments(filter)).toBe(0);
      });
    });
  } finally { await owner.close(); }
}, 120000);
