import { z } from 'zod';
import { displayNameSchema, tokenSchema } from '../common/validation.js';

const binary = z.string().min(1).max(16000).regex(/^[A-Za-z0-9_-]+$/);
const identity = {
  id: binary, rawId: binary, type: z.literal('public-key'),
  authenticatorAttachment: z.enum(['platform', 'cross-platform']).optional(),
  clientExtensionResults: z.record(z.string().max(100), z.unknown()),
};
export const registrationSchema = z.object({
  challengeToken: tokenSchema, name: displayNameSchema,
  response: z.object({ ...identity, response: z.object({ clientDataJSON: binary, attestationObject: binary, transports: z.array(z.enum(['usb', 'nfc', 'ble', 'cable', 'internal', 'hybrid', 'smart-card'])).max(7).optional(), publicKeyAlgorithm: z.number().int().optional(), publicKey: binary.optional(), authenticatorData: binary.optional() }).strict() }).strict(),
}).strict();
export const authenticationSchema = z.object({
  challengeToken: tokenSchema,
  response: z.object({ ...identity, response: z.object({ clientDataJSON: binary, authenticatorData: binary, signature: binary, userHandle: binary.optional() }).strict() }).strict(),
}).strict();
