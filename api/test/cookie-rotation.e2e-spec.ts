import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { keyringCommand } from '../src/operator/keyring-command.js';
import { createHttpFixture } from './support/http-fixture.js';
import { withKeyReplica } from './support/replica-cluster.js';
import {
  authorization, authorizationCode, beginInteraction, callbackParameters, createPasswordIdentity, createProtocolClient,
  exchangeCode, ProtocolBrowser, submitConsent, submitPassword, verifiedIdentityToken,
} from './support/oidc-flow.js';

it('continues signed browser sessions across a staged cookie rotation and retires the old signer', async () => {
  const owner = await createHttpFixture();
  try {
    const input = owner.replicaConfig.environment.KSSO_COOKIE_KEYS_FILE;
    const file = (name: string) => join(dirname(input), name);
    const staged = file('cookies.staged.json');
    const active = file('cookies.active.json');
    const retired = file('cookies.retired.json');
    const claim = keyringCommand(['cookie:stage', '--input', input, '--output', staged]);
    if (typeof claim === 'string' || !('keyId' in claim) || !claim.keyId) throw new Error('Missing staged key ID.');
    const activate = ['cookie:activate', '--input', staged, '--output', active, '--kid'];
    expect(() => keyringCommand([...activate, 'unknown'])).toThrow('staged cookie key');
    keyringCommand([...activate, claim.keyId]);
    const client = await createProtocolClient(owner);
    const identity = await createPasswordIdentity(owner);
    let target = owner;
    const routed = { ...owner, request: (...args: Parameters<typeof owner.request>) => target.request(...args) };
    const retained = new ProtocolBrowser(routed);
    const dormant = new ProtocolBrowser(routed);

    async function login(browser: ProtocolBrowser) {
      const auth = authorization(routed, client);
      const { uid } = await beginInteraction(browser, auth);
      await submitPassword(browser, uid, identity).expect(200);
      const resume = await submitConsent(browser, uid);
      const headers: unknown = resume.headers['set-cookie'];
      const signature = owner.settings.cookie('sso', false) + '.sig=';
      expect(Array.isArray(headers) && headers.some((header: string) => header.startsWith(signature))).toBe(true);
      const code = authorizationCode(resume, auth);
      const tokens = await exchangeCode(routed, auth, code).expect(200);
      expect((await verifiedIdentityToken(routed, tokens.body.id_token, auth)).sub).toBe(identity.user.subject);
    }
    async function resume(browser: ProtocolBrowser) {
      const auth = authorization(routed, client, { prompt: 'none' });
      const code = authorizationCode(await browser.request('get', auth.path), auth);
      const tokens = await exchangeCode(routed, auth, code).expect(200);
      expect((await verifiedIdentityToken(routed, tokens.body.id_token, auth)).sub).toBe(identity.user.subject);
    }

    await login(dormant);
    await login(retained);
    await withKeyReplica(owner, { KSSO_COOKIE_KEYS_FILE: staged }, async (first) => {
      target = first;
      await resume(retained);
      await withKeyReplica(owner, { KSSO_COOKIE_KEYS_FILE: active }, async (second) => {
        target = second;
        await resume(retained);
        target = first;
        await resume(retained);
        target = second;
        await resume(retained);
      });
    });
    const lastIssued = Date.now();
    const retire = ['cookie:retire', '--input', active, '--output', retired, '--keep', '1', '--last-issued-at', new Date(lastIssued).toISOString()];
    const deadline = lastIssued + 8 * 86400000;
    expect(() => keyringCommand(retire, deadline - 1)).toThrow('eight days');
    keyringCommand(retire, deadline);
    await withKeyReplica(owner, { KSSO_COOKIE_KEYS_FILE: retired }, async (last) => {
      target = last;
      await resume(retained);
      const auth = authorization(routed, client, { prompt: 'none' });
      expect(callbackParameters(await dormant.request('get', auth.path), auth).get('error')).toBe('login_required');
    });
  } finally { await owner.close(); }
}, 180000);
