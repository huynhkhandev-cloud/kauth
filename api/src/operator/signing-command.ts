// Offline file preparation only: no Nest application, MongoDB, provider, HTTP, or SMTP imports.
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { readProtectedFile } from '../security/protected-file.js';
import { maximumSigningWindowSeconds, minimumSigningOverlapSeconds, parseSigningDocument, publicSigningKey, type SigningDocument } from '../security/signing-keys.js';
import { pastUtcTimestamp } from './rotation-time.js';
import { writeKeyCandidate } from './key-candidate.js';

export class KeyOperationError extends Error {}

function dateArgument(value: string | undefined, name: string, now: number): number {
  const parsed = pastUtcTimestamp(value, now);
  if (parsed === undefined) throw new KeyOperationError(`${name} must be a valid reviewed UTC timestamp in the past.`);
  return parsed;
}

function secondsArgument(value: string | undefined, fallback: number, minimum: number): number {
  const seconds = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(seconds) || seconds < minimum || seconds > maximumSigningWindowSeconds) throw new KeyOperationError('The time window is outside the supported range.');
  return seconds;
}

export function signingCommand(args: string[], now = new Date()) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, strict: true,
    options: {
      input: { type: 'string' }, output: { type: 'string' }, kid: { type: 'string' },
      'published-at': { type: 'string' }, 'last-issued-at': { type: 'string' },
      'overlap-seconds': { type: 'string' }, 'propagation-seconds': { type: 'string' }, help: { type: 'boolean' },
    },
  });
  const command = positionals[0];
  if (values.help || !command) return 'Offline signing-key commands: signing:stage, signing:activate, signing:retire. Require --input /absolute/current.json --output /absolute/new.json. Activation requires --kid and --published-at (confirmed publication on every replica). Retirement requires --kid and --last-issued-at (confirmed final old-key issuance). Legacy retirement schedules also require --overlap-seconds.';
  if (positionals.length !== 1 || !['signing:stage', 'signing:activate', 'signing:retire'].includes(command)) throw new KeyOperationError('Unknown key command. Use --help.');
  if (!values.input || !isAbsolute(values.input) || !values.output || !isAbsolute(values.output)) throw new KeyOperationError('Input and new output paths must be absolute.');
  const { document } = parseSigningDocument(JSON.parse(readProtectedFile(values.input)));
  let result: SigningDocument;
  let affectedKid: string;
  if (command === 'signing:stage') {
    if (document.keys.length >= 10) throw new KeyOperationError('Retire eligible old keys before staging another key.');
    const kid = randomUUID();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    const jwk = { ...privateKey.export({ format: 'jwk' }), kty: 'RSA', kid, alg: 'RS256', use: 'sig' };
    result = parseSigningDocument({ ...document, keys: [...document.keys, jwk] }).document;
    affectedKid = kid;
  } else {
    const kid = values.kid;
    if (!kid || !document.keys.some((key) => key.kid === kid) || kid === document.active) throw new KeyOperationError('Select an existing inactive key with --kid.');
    affectedKid = kid;
    const overlap = secondsArgument(values['overlap-seconds'], minimumSigningOverlapSeconds, minimumSigningOverlapSeconds);
    if (command === 'signing:activate') {
      const publishedAt = dateArgument(values['published-at'], '--published-at', now.getTime());
      const propagation = secondsArgument(values['propagation-seconds'], 300, 60);
      if (publishedAt + propagation * 1000 > now.getTime()) throw new KeyOperationError('The publication propagation window has not elapsed.');
      if (!document.keys.find((key) => key.kid === kid)?.d) throw new KeyOperationError('Activation requires staged private key material; retired public-only keys cannot be reactivated.');
      result = {
        ...document, active: kid,
        keys: document.keys.map((key) => key.kid === document.active ? publicSigningKey(key) : key),
        lifecycle: {
          ...document.lifecycle,
          [kid]: { publishedAt: new Date(publishedAt).toISOString(), activatedAt: now.toISOString() },
          [document.active]: {
            ...document.lifecycle[document.active],
            retireAfter: new Date(now.getTime() + overlap * 1000).toISOString(),
            overlapSeconds: overlap,
          },
        },
      };
    } else {
      const lastIssuedAt = dateArgument(values['last-issued-at'], '--last-issued-at', now.getTime());
      const schedule = document.lifecycle[kid];
      if (!schedule?.retireAfter) throw new KeyOperationError('The selected key has no recorded retirement deadline.');
      if (schedule.overlapSeconds === undefined && values['overlap-seconds'] === undefined) {
        throw new KeyOperationError('For a legacy schedule, supply the reviewed activation window with --overlap-seconds.');
      }
      const effectiveOverlap = Math.max(overlap, schedule.overlapSeconds ?? minimumSigningOverlapSeconds);
      const deadline = Math.max(Date.parse(schedule.retireAfter), lastIssuedAt + effectiveOverlap * 1000);
      if (!Number.isFinite(deadline) || deadline > now.getTime()) throw new KeyOperationError('The verification overlap window has not elapsed since confirmed final issuance.');
      const history = { ...document.lifecycle }; delete history[kid];
      result = { ...document, keys: document.keys.filter((key) => key.kid !== kid), lifecycle: history };
    }
  }
  parseSigningDocument(result);
  writeKeyCandidate(values.output, `${JSON.stringify(result, null, 2)}\n`);
  return { operation: command, keyId: affectedKid, activeSigningKid: result.active, deploymentRequired: true };
}
