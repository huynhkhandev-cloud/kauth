import { createPrivateKey, createPublicKey, sign, verify, type JsonWebKey, type KeyObject } from 'node:crypto';
import { z } from 'zod';

export const signingKid = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const component = z.string().min(1).regex(/^[A-Za-z0-9_-]+$/);
const rsa = z.object({
  kty: z.literal('RSA'), alg: z.literal('RS256'), use: z.literal('sig'), kid: signingKid,
  n: component, e: component,
  d: component.optional(), p: component.optional(), q: component.optional(),
  dp: component.optional(), dq: component.optional(), qi: component.optional(),
}).strict();
export const minimumSigningOverlapSeconds = 8 * 24 * 60 * 60;
export const maximumSigningWindowSeconds = 365 * 24 * 60 * 60;
const lifecycle = z.object({
  publishedAt: z.iso.datetime().optional(),
  activatedAt: z.iso.datetime().optional(),
  retireAfter: z.iso.datetime().optional(),
  overlapSeconds: z.number().int().min(minimumSigningOverlapSeconds).max(maximumSigningWindowSeconds).optional(),
}).strict();
export const signingDocumentSchema = z.object({
  active: signingKid.optional(),
  keys: z.array(rsa).min(1).max(10),
  lifecycle: z.record(signingKid, lifecycle).default({}),
}).strict();
export type SigningDocument = z.infer<typeof signingDocumentSchema> & { active: string };
export interface LoadedSigningKey { kid: string; publicKey: KeyObject; privateKey?: KeyObject }

export function publicSigningKey(key: z.infer<typeof rsa>): z.infer<typeof rsa> {
  return { kty: 'RSA', alg: 'RS256', use: 'sig', kid: key.kid, n: key.n, e: key.e };
}

export function parseSigningDocument(input: unknown): { document: SigningDocument; keys: LoadedSigningKey[] } {
  const parsed = signingDocumentSchema.parse(input);
  // Backwards compatibility is unambiguous only for the initial single-key file.
  const active = parsed.active ?? (parsed.keys.length === 1 ? parsed.keys[0].kid : undefined);
  if (!active) throw new Error('A multi-key signing document requires an explicit active key ID.');
  const seen = new Set<string>();
  const keys = parsed.keys.map((key): LoadedSigningKey => {
    if (seen.has(key.kid)) throw new Error('Duplicate signing key ID.');
    seen.add(key.kid);
    const privateComponents = [key.d, key.p, key.q, key.dp, key.dq, key.qi];
    if (privateComponents.some(Boolean) && !privateComponents.every(Boolean)) throw new Error('Incomplete private signing key.');
    const publicKey = createPublicKey({ key: publicSigningKey(key) as JsonWebKey, format: 'jwk' });
    if ((publicKey.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw new Error('Signing keys must use RSA with at least 2048 bits.');
    const privateKey = key.d ? createPrivateKey({ key: key as JsonWebKey, format: 'jwk' }) : undefined;
    if (privateKey) {
      // Import can accept individually well-formed components from different key pairs.
      const probe = Buffer.from('K-SSO RS256 key check');
      if (!verify('RSA-SHA256', probe, publicKey, sign('RSA-SHA256', probe, privateKey))) {
        throw new Error('The RSA signing key does not match its public verification key.');
      }
    }
    return { kid: key.kid, publicKey, ...(privateKey ? { privateKey } : {}) };
  });
  if (!keys.some((key) => key.kid === active && key.privateKey)) throw new Error('The active signing key must have private key material.');
  if (Object.keys(parsed.lifecycle).some((kid) => !seen.has(kid))) throw new Error('Signing lifecycle refers to an absent key.');
  // Canonical order derives from the explicit identifier, not the input array's order.
  keys.sort((left, right) => Number(right.kid === active) - Number(left.kid === active) || left.kid.localeCompare(right.kid));
  return { document: { ...parsed, active }, keys };
}
