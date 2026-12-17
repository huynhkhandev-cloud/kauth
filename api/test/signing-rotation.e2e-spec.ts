import { dirname, join } from 'node:path';
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from 'jose';
import { expect, it } from 'vitest';
import { signingCommand } from '../src/operator/signing-command.js';
import { createHttpFixture, type HttpFixture } from './support/http-fixture.js';
import { withKeyReplica } from './support/replica-cluster.js';
import {
  authorization, authorizationCode, beginInteraction, createPasswordIdentity, createProtocolClient,
  exchangeCode, ProtocolBrowser, submitConsent, submitPassword, type Authorization,
} from './support/oidc-flow.js';

async function cachedJwks(api: HttpFixture, kids: string[]) {
  const discovery = await api.request('get', '/oidc/.well-known/openid-configuration').expect(200);
  expect(discovery.body.jwks_uri).toBe(`${api.settings.issuer}/jwks`);
  const response = await api.request('get', new URL(discovery.body.jwks_uri).pathname)
    .expect(200).expect('Cache-Control', 'public, max-age=60');
  const keyset: JSONWebKeySet = response.body;
  expect(keyset.keys.map((key) => key.kid).sort()).toEqual([...kids].sort());
  for (const key of keyset.keys) {
    expect(Object.keys(key).sort()).toEqual(['alg', 'e', 'kid', 'kty', 'n', 'use']);
  }
  return createLocalJWKSet(keyset);
}

function verify(token: string, jwks: ReturnType<typeof createLocalJWKSet>, auth: Authorization) {
  return jwtVerify(token, jwks, {
    issuer: auth.issuer, audience: auth.client.clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'exp', 'iat', 'nonce'],
  });
}

it('serves staged JWKS across processes and verifies old and new ID Tokens through rolling activation', async () => {
  const fixture = await createHttpFixture();
  try {
    const original = fixture.replicaConfig.environment.KSSO_SIGNING_JWKS_FILE;
    const candidate = (name: string) => join(dirname(original), name);
    const staged = candidate('staged.json');
    const active = candidate('active.json');
    const retired = candidate('retired.json');
    const start = signingCommand(['signing:stage', '--input', original, '--output', staged]);
    if (typeof start === 'string') throw new Error('Expected signing key IDs.');
    const oldKid = start.activeSigningKid;
    const newKid = start.keyId;
    const staleCache = await cachedJwks(fixture, [oldKid]);
    const client = await createProtocolClient(fixture);
    const identity = await createPasswordIdentity(fixture);

    const issued = await withKeyReplica(fixture, { KSSO_SIGNING_JWKS_FILE: staged }, async (first) => {
      const cache = await cachedJwks(first, [oldKid, newKid]);
      const otherCache = await withKeyReplica(fixture, { KSSO_SIGNING_JWKS_FILE: staged }, (second) => cachedJwks(second, [oldKid, newKid]));
      const publishedAt = new Date();
      // Advance only the offline operator clock. Provider and RP token clocks stay real.
      signingCommand(['signing:activate', '--input', staged, '--output', active, '--kid', newKid,
        '--published-at', publishedAt.toISOString()], new Date(publishedAt.getTime() + 300000));
      return withKeyReplica(fixture, { KSSO_SIGNING_JWKS_FILE: active }, async (second) => {
        const afterActivation = await cachedJwks(second, [oldKid, newKid]);
        const browser = new ProtocolBrowser(first);
        const auth = authorization(first, client);
        const { uid } = await beginInteraction(browser, auth);
        await submitPassword(browser, uid, identity).expect(200);
        const code = authorizationCode(await submitConsent(browser, uid), auth);
        const oldToken: string = (await exchangeCode(first, auth, code).expect(200)).body.id_token;
        const next = authorization(first, client, { prompt: 'none' });
        const nextCode = authorizationCode(await browser.request('get', next.path), next);
        const newToken: string = (await exchangeCode(second, next, nextCode).expect(200)).body.id_token;
        for (const keys of [cache, otherCache, afterActivation]) {
          const old = await verify(oldToken, keys, auth);
          const current = await verify(newToken, keys, next);
          expect(old.protectedHeader.kid).toBe(oldKid);
          expect(current.protectedHeader.kid).toBe(newKid);
          expect(old.payload).toMatchObject({ sub: identity.user.subject, nonce: auth.nonce });
          expect(current.payload).toMatchObject({ sub: identity.user.subject, nonce: next.nonce });
        }
        await expect(verify(oldToken, staleCache, auth)).resolves.toHaveProperty('protectedHeader.kid', oldKid);
        await expect(verify(newToken, staleCache, next)).rejects.toMatchObject({ code: 'ERR_JWKS_NO_MATCHING_KEY' });
        return { oldToken, newToken, auth, next };
      });
    });

    // Both serving peers have exited. The fixture owner only supplies isolated setup and storage.
    const lastIssuedAt = new Date();
    signingCommand(['signing:retire', '--input', active, '--output', retired, '--kid', oldKid,
      '--last-issued-at', lastIssuedAt.toISOString()], new Date(lastIssuedAt.getTime() + 9 * 86400000));
    await withKeyReplica(fixture, { KSSO_SIGNING_JWKS_FILE: retired }, async (reloaded) => {
      const keys = await cachedJwks(reloaded, [newKid]);
      await expect(verify(issued.oldToken, keys, issued.auth)).rejects.toMatchObject({ code: 'ERR_JWKS_NO_MATCHING_KEY' });
      await expect(verify(issued.newToken, keys, issued.next)).resolves.toHaveProperty('payload.nonce', issued.next.nonce);
    });
  } finally { await fixture.close(); }
}, 180000);
