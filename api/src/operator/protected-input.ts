import { z } from 'zod';
import { isAbsolute } from 'node:path';
import { readProtectedBytes } from '../security/protected-file.js';
import { ApiError } from '../common/errors.js';

export function protectedInput<T>(path: string | undefined, schema: z.ZodType<T>): T {
  if (!path) throw new ApiError('operator_input', 'A protected input file is required.');
  if (!isAbsolute(path)) throw new ApiError('operator_input', 'Use an absolute path to the protected input file.');
  try {
    // Preserve the JSON parser's existing BOM handling and reject encoding loss.
    const json = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readProtectedBytes(path));
    return schema.parse(JSON.parse(json));
  } catch {
    throw new ApiError('operator_input', 'The input file must contain UTF-8 JSON with the documented fields and owner-only permissions (0600).');
  }
}
