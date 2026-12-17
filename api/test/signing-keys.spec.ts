import { generateKeyPairSync, randomBytes, verify as verifyRsa } from 'node:crypto';
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify } from 'jose';
import Provider from 'oidc-provider';
import { beforeAll, describe, expect, it } from 'vitest';
import { ManagedSigningKey } from '../src/oidc/signing-key.js';
import { parseSigningDocument, publicSigningKey, signingDocumentSchema, type SigningDocument } from '../src/security/signing-keys.js';

type SigningJwk = SigningDocument['keys'][number];
const privateFields = ['d', 'p', 'q', 'dp', 'dq', 'qi', 'oth', 'k'] as const;

function generated(kid: string, bits = 2048): SigningJwk {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: bits });
  return signingDocumentSchema.parse({ active: kid, keys: [{ ...privateKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' }] }).keys[0];
}

describe('explicit signing-key selection and pinned provider compatibility', () => {
  let active: SigningJwk;
  let staged: SigningJwk;
  let retired: SigningJwk;
  let clientSecret: string;
  let cookieSecret: string;
  const issuer = 'https://signing-fixture.example.test/oidc';
  const clientId = 'synthetic-signing-rp';
  beforeAll(() => {
    // Generated only when this suite is explicitly executed; no file is read or written.
    active = generated('z-active-key'); staged = generated('a-staged-key'); retired = publicSigningKey(generated('old-public-key'));
    clientSecret = randomBytes(32).toString('base64url'); cookieSecret = randomBytes(32).toString('base64url');
  }, 30000);

  function document() { return { active: active.kid, keys: [staged, retired, active], lifecycle: {} }; }

  it('derives canonical order from the active ID without changing the input document', () => {
    const input = document(); const before = structuredClone(input);
    const parsed = parseSigningDocument(input);
    expect(parsed.keys.map((key) => key.kid)).toEqual([active.kid, staged.kid, retired.kid]);
    expect(parsed.keys[0].privateKey?.type).toBe('private');
    expect(parsed.keys[1].privateKey?.type).toBe('private');
    expect(parsed.keys[2].privateKey).toBeUndefined();
    expect(input).toEqual(before);
  });

  it('accepts an unambiguous legacy single key and refuses an ambiguous multi-key document', () => {
    expect(parseSigningDocument({ keys: [active] }).document.active).toBe(active.kid);
    expect(() => parseSigningDocument({ keys: [active, staged] })).toThrow('requires an explicit active key ID');
  });

  it.each(['missing-active', 'public-active', 'duplicate-id', 'incomplete-private', 'unknown-history', 'oversized'] as const)('rejects %s signing metadata', (kind) => {
    const input = document();
    if (kind === 'missing-active') input.active = 'absent-key';
    if (kind === 'public-active') input.keys = input.keys.map((key) => publicSigningKey(key));
    if (kind === 'duplicate-id') input.keys = [active, { ...staged, kid: active.kid }];
    if (kind === 'incomplete-private') input.keys = [{ ...active, p: undefined }];
    if (kind === 'unknown-history') input.lifecycle = { 'absent-key': { publishedAt: '2026-01-01T00:00:00Z' } };
    if (kind === 'oversized') input.keys = [active, ...Array.from({ length: 10 }, (_, index) => ({ ...staged, kid: `synthetic-key-${index}` }))];
    expect(() => parseSigningDocument(input)).toThrow();
  });

  it('rejects RSA modulus sizes below the configured minimum', () => {
    const weak = generated('weak-synthetic-key', 1024);
    expect(() => parseSigningDocument({ active: weak.kid, keys: [weak] })).toThrow('at least 2048 bits');
  });

  it.each(['active', 'staged'])('rejects inconsistent public and private components in the %s key', (which) => {
    const input = document();
    const selected = which === 'active' ? active : staged;
    const other = which === 'active' ? staged : active;
    input.keys = input.keys.map(key => key.kid === selected.kid ? { ...key, n: other.n } : key);
    expect(() => parseSigningDocument(input)).toThrow();
  });

  it('projects verification-only public material and signs only with the active wrapper', async () => {
    const parsed = parseSigningDocument(document());
    const message = Buffer.from('synthetic-signature-contract');
    for (const key of parsed.keys) {
      const wrapper = new ManagedSigningKey(key, parsed.document.active);
      expect(wrapper.alg).toBe('RS256'); expect(wrapper.kid).toBe(key.kid);
      // The pinned provider rejects key_ops on external keys during initialization.
      expect(wrapper.key_ops).toBeUndefined();
      expect(wrapper.keyObject().type).toBe('public');
      const projected = publicSigningKey(parsed.document.keys.find((entry) => entry.kid === key.kid)!);
      for (const field of privateFields) {
        expect(projected).not.toHaveProperty(field);
        expect(wrapper.keyObject().export({ format: 'jwk' })).not.toHaveProperty(field);
      }
      if (key.kid === parsed.document.active) {
        const signature = await wrapper.sign(message);
        expect(verifyRsa('RSA-SHA256', message, key.publicKey, signature)).toBe(true);
        expect(verifyRsa('RSA-SHA256', Buffer.from('different-message'), key.publicKey, signature)).toBe(false);
      } else await expect(wrapper.sign(message)).rejects.toThrow('The selected signing key is not active.');
    }
  });

  async function modelProvider(input: unknown) {
    const loaded = parseSigningDocument(input);
    // Direct model compatibility probe: no Nest app, HTTP listener, MongoDB,
    // application environment, discovery fetch, or authorization ceremony.
    const provider = new Provider(issuer, {
      jwks: { keys: loaded.keys.map((key) => new ManagedSigningKey(key, loaded.document.active)) },
      clients: [{ client_id: clientId, client_secret: clientSecret, redirect_uris: ['https://rp.example.test/callback'],
        grant_types: ['authorization_code'], response_types: ['code'], token_endpoint_auth_method: 'client_secret_basic', id_token_signed_response_alg: 'RS256' }],
      cookies: { keys: [cookieSecret] },
      features: { devInteractions: { enabled: false }, externalSigningSupport: { enabled: true, ack: 'experimental-01' } },
      enabledJWA: { idTokenSigningAlgValues: ['RS256'] }, ttl: { IdToken: 300 },
    });
    const client = await provider.Client.find(clientId);
    if (!client) throw new Error('Synthetic static signing client was not available.');
    return { provider, client, jwks: { keys: loaded.document.keys.map(publicSigningKey) } };
  }

  async function issued(model: Awaited<ReturnType<typeof modelProvider>>) {
    const token = new model.provider.IdToken({ sub: 'synthetic-signing-subject' }, { client: model.client });
    token.set('sub', 'synthetic-signing-subject');
    return token.issue({ use: 'idtoken' });
  }

  it('selects the explicit active signer for provider-model ID Tokens and projects staged verification keys', async () => {
    const model = await modelProvider(document());
    const token = await issued(model);
    expect(decodeProtectedHeader(token)).toMatchObject({ alg: 'RS256', kid: active.kid });
    const verified = await jwtVerify(token, createLocalJWKSet(model.jwks), { issuer, audience: clientId, algorithms: ['RS256'], requiredClaims: ['sub', 'iat', 'exp'] });
    expect(verified.payload.sub).toBe('synthetic-signing-subject');
    expect(model.jwks.keys.map((key) => key.kid)).toEqual([staged.kid, retired.kid, active.kid]);
    for (const key of model.jwks.keys) for (const field of privateFields) expect(key).not.toHaveProperty(field);
    await expect(model.provider.IdToken.validate(token, model.client)).resolves.toMatchObject({ header: { kid: active.kid } });
  });

  it('verifies old signatures during public-key overlap and stops accepting them after retirement', async () => {
    const previous = await modelProvider({ active: active.kid, keys: [staged, active] });
    const oldToken = await issued(previous);
    const activated = await modelProvider({ active: staged.kid, keys: [publicSigningKey(active), staged] });
    const newToken = await issued(activated);
    expect(decodeProtectedHeader(oldToken).kid).toBe(active.kid);
    expect(decodeProtectedHeader(newToken).kid).toBe(staged.kid);
    const publicKeys = createLocalJWKSet(activated.jwks);
    for (const token of [oldToken, newToken]) {
      await expect(jwtVerify(token, publicKeys, { issuer, audience: clientId, algorithms: ['RS256'] })).resolves.toMatchObject({ payload: { sub: 'synthetic-signing-subject' } });
      // Provider validation is its ID Token Hint path (which intentionally ignores
      // expiry); the independent verifier above checks the current token lifetime.
      await expect(activated.provider.IdToken.validate(token, activated.client)).resolves.toMatchObject({ payload: { sub: 'synthetic-signing-subject' } });
    }
    const retiredModel = await modelProvider({ active: staged.kid, keys: [staged] });
    await expect(retiredModel.provider.IdToken.validate(oldToken, retiredModel.client)).rejects.toThrow();
    await expect(jwtVerify(oldToken, createLocalJWKSet(retiredModel.jwks), { issuer, audience: clientId, algorithms: ['RS256'] })).rejects.toThrow();
    await expect(retiredModel.provider.IdToken.validate(newToken, retiredModel.client)).resolves.toMatchObject({ header: { kid: staged.kid } });
    // An existing instance retains its configured signer; this does not reload or
    // distribute a key file to a running replica.
    expect(decodeProtectedHeader(await issued(previous)).kid).toBe(active.kid);
  });
});
