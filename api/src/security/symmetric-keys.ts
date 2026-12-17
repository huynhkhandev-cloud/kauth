import { z } from 'zod';

const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const encodedKey = z.string().refine((value) => {
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === 32 && decoded.toString('base64url') === value;
});
const ringSchema = z.object({ active: identifier, keys: z.record(identifier, encodedKey).refine((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 10) }).strict();
export type SymmetricKeyDocument = z.infer<typeof ringSchema>;

export function parseSymmetricKeys(input: unknown): SymmetricKeyDocument {
  const ring = ringSchema.parse(input);
  if (!Object.hasOwn(ring.keys, ring.active)) throw new Error('The active key is absent.');
  return ring;
}

const cookieKey = z.string().refine((value) => {
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length >= 32 && decoded.length <= 128 && decoded.toString('base64url') === value;
});
export const cookieKeySchema = z.array(cookieKey).min(1).max(10).refine((keys) => new Set(keys).size === keys.length);
