import { BadRequestException, Injectable, type PipeTransform } from '@nestjs/common';
import { z } from 'zod';

@Injectable()
export class SchemaPipe<T> implements PipeTransform<unknown, T> {
  constructor(private readonly schema: z.ZodType<T>) {}

  transform(value: unknown): T {
    const result = this.schema.safeParse(value);
    if (!result.success) {
      // Never include submitted values, password content, or schema internals.
      throw new BadRequestException({ code: 'invalid_input', message: 'The request contains invalid fields.' });
    }
    return result.data;
  }
}

// Under the Unicode flag a valid surrogate pair is one code point outside this range.
export const unpairedSurrogate = /[\uD800-\uDFFF]/u;
export const displayNameSchema = z.string().trim().min(1).max(100)
  .refine((name) => !unpairedSurrogate.test(name), 'Enter a valid Unicode name.');
export const emailSchema = z.string().trim().email().max(254);
// emailSchema accepts ASCII mailboxes. The SMTP transport also limits the local
// part to 64 bytes and each domain label to 63 bytes, ending in a letter or digit.
export const mailboxSchema = emailSchema.refine((email) => {
  const at = email.indexOf('@');
  return at > 0 && at <= 64 && email.slice(at + 1).split('.').every((label) => label.length <= 63 && !label.endsWith('-'));
}, 'Enter an email address suitable for delivery.')
  .describe('ASCII email address with a local part of up to 64 bytes and domain labels of up to 63 bytes ending in a letter or digit.');
export const passwordSchema = z.string().min(1).max(256).refine((value) => [...value].length <= 128 && Buffer.byteLength(value, 'utf8') <= 512);
export const tokenSchema = z.string().min(20).max(512).regex(/^[A-Za-z0-9_.-]+$/);
export const idSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
export const recoveryEvidenceSchema = z.string().trim().min(5).max(200).regex(/^[A-Za-z0-9_:/ .-]+$/);
export const otpSchema = z.string().regex(/^\d{6}$/);
export const paginationSchema = z.object({
  cursor: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
}).strict();

export function normalizeEmail(email: string): string {
  return emailSchema.parse(email).toLowerCase();
}
