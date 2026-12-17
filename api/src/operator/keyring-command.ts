// Offline candidate-file generation. Existing key files and running services are never modified.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { readProtectedFile } from '../security/protected-file.js';
import { cookieKeySchema, parseSymmetricKeys } from '../security/symmetric-keys.js';
import { pastUtcTimestamp } from './rotation-time.js';
import { writeKeyCandidate } from './key-candidate.js';

export class KeyringOperationError extends Error {}

function cookieKeyId(key: string): string {
  return createHash('sha256').update(key, 'ascii').digest('base64url');
}

export function keyringCommand(args: string[], now = Date.now()) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      input: { type: 'string' }, output: { type: 'string' }, kid: { type: 'string' },
      keep: { type: 'string' }, 'last-issued-at': { type: 'string' }, help: { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (values.help || !command) return 'Offline commands: ring:stage, ring:activate --kid ID, cookie:stage, cookie:activate --kid ID, cookie:rotate, cookie:retire --keep COUNT --last-issued-at ISO_TIMESTAMP. Require --input /absolute/current.json --output /absolute/new.json. portal:generate requires only --output /absolute/new-secret.txt. Database-backed key retirement uses the operator keys:retire-* commands.';
  if (positionals.length !== 1 || !['ring:stage', 'ring:activate', 'cookie:stage', 'cookie:activate', 'cookie:rotate', 'cookie:retire', 'portal:generate'].includes(command)) throw new KeyringOperationError('Unknown keyring command.');
  if (command === 'portal:generate') {
    if (values.input || !values.output || !isAbsolute(values.output)) throw new KeyringOperationError('Use a new absolute --output path and no input for portal secret generation.');
    writeKeyCandidate(values.output, `${randomBytes(32).toString('base64url')}\n`);
    return { operation: command, databaseCutoverRequired: true, deploymentRequired: true };
  }
  if (!values.input || !isAbsolute(values.input) || !values.output || !isAbsolute(values.output)) throw new KeyringOperationError('Use absolute input and new output paths.');
  const input: unknown = JSON.parse(readProtectedFile(values.input));
  let result: unknown; let keyId: string | undefined;
  if (command.startsWith('ring:')) {
    const ring = parseSymmetricKeys(input);
    if (command === 'ring:stage') {
      if (Object.keys(ring.keys).length >= 10) throw new KeyringOperationError('Retire eligible historical keys before staging another.');
      keyId = randomUUID();
      result = parseSymmetricKeys({ active: ring.active, keys: { ...ring.keys, [keyId]: randomBytes(32).toString('base64url') } });
    } else {
      keyId = values.kid;
      if (!keyId || keyId === ring.active || !Object.hasOwn(ring.keys, keyId)) throw new KeyringOperationError('Select an existing inactive key with --kid.');
      result = parseSymmetricKeys({ ...ring, active: keyId });
    }
  } else {
    const keys = cookieKeySchema.parse(input);
    if (command === 'cookie:stage' || command === 'cookie:rotate') {
      if (keys.length >= 10) throw new KeyringOperationError('Retire eligible cookie keys before rotating again.');
      const fresh = randomBytes(32).toString('base64url');
      if (command === 'cookie:stage') keyId = cookieKeyId(fresh);
      result = cookieKeySchema.parse(command === 'cookie:stage' ? [...keys, fresh] : [fresh, ...keys]);
    } else if (command === 'cookie:activate') {
      const selected = keys.find((key) => cookieKeyId(key) === values.kid);
      if (!selected || selected === keys[0]) throw new KeyringOperationError('Select the staged cookie key using its reported --kid.');
      keyId = values.kid;
      result = [selected, ...keys.filter((key) => key !== selected)];
    } else {
      const keep = Number(values.keep);
      const lastIssuedAt = pastUtcTimestamp(values['last-issued-at'], now);
      if (!Number.isInteger(keep) || keep < 1 || keep >= keys.length) throw new KeyringOperationError('--keep must retain the active key and remove at least one older key.');
      if (lastIssuedAt === undefined || lastIssuedAt + 8 * 86400000 > now) throw new KeyringOperationError('Use a valid reviewed UTC timestamp and wait at least eight days after confirmed final issuance by all keys being removed.');
      result = keys.slice(0, keep);
    }
  }
  writeKeyCandidate(values.output, `${JSON.stringify(result, null, 2)}\n`);
  return { operation: command, keyId, deploymentRequired: true };
}
