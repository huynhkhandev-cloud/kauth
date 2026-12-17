import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { isoCBOR } from '@simplewebauthn/server/helpers';

interface CeremonyFields {
  clientData?: Record<string, unknown>;
  rpId?: string;
  flags?: number;
  counter?: number;
  id?: string;
  rawId?: string;
}
interface AssertionFields extends CeremonyFields { userHandle?: string | null }

/** Synthetic ES256/none-attestation bytes, not a browser or hardware authenticator. */
export class SoftwareAuthenticator {
  readonly credentialId: string;
  readonly publicKey: string;
  private readonly privateKey: KeyObject;

  constructor(private readonly origin: string, private readonly subject: string) {
    // Nothing generates keys until an explicitly executed test constructs this helper.
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    this.privateKey = pair.privateKey;
    this.credentialId = randomBytes(32).toString('base64url');
    const jwk = pair.publicKey.export({ format: 'jwk' });
    if (!jwk.x || !jwk.y) throw new Error('The fixture EC public key is incomplete.');
    const cose = new Map<number, number | Uint8Array>([
      [1, 2], [3, -7], [-1, 1],
      [-2, new Uint8Array(Buffer.from(jwk.x, 'base64url'))],
      [-3, new Uint8Array(Buffer.from(jwk.y, 'base64url'))],
    ]);
    this.publicKey = Buffer.from(isoCBOR.encode(cose)).toString('base64url');
  }

  private clientData(type: 'webauthn.create' | 'webauthn.get', challenge: string, fields: CeremonyFields): Buffer {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false, ...fields.clientData }));
  }

  private authenticatorData(fields: CeremonyFields, registration: boolean): Buffer {
    const prefix = Buffer.alloc(37);
    createHash('sha256').update(fields.rpId ?? new URL(this.origin).hostname).digest().copy(prefix, 0);
    prefix[32] = fields.flags ?? (registration ? 0x45 : 0x05); // UP + UV, plus AT on registration.
    prefix.writeUInt32BE(fields.counter ?? (registration ? 0 : 1), 33);
    if (!registration) return prefix;
    const id = Buffer.from(this.credentialId, 'base64url');
    const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
    return Buffer.concat([prefix, Buffer.alloc(16), length, id, Buffer.from(this.publicKey, 'base64url')]);
  }

  registration(challenge: string, fields: CeremonyFields = {}): RegistrationResponseJSON {
    const attestation = new Map<string, string | Uint8Array | Map<string, never>>([
      ['fmt', 'none'], ['attStmt', new Map<string, never>()],
      ['authData', new Uint8Array(this.authenticatorData(fields, true))],
    ]);
    return {
      id: fields.id ?? this.credentialId, rawId: fields.rawId ?? fields.id ?? this.credentialId,
      type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: this.clientData('webauthn.create', challenge, fields).toString('base64url'),
        attestationObject: Buffer.from(isoCBOR.encode(attestation)).toString('base64url'), transports: ['internal'],
      },
    };
  }

  authentication(challenge: string, fields: AssertionFields = {}): AuthenticationResponseJSON {
    const clientData = this.clientData('webauthn.get', challenge, fields);
    const authData = this.authenticatorData(fields, false);
    const signed = Buffer.concat([authData, createHash('sha256').update(clientData).digest()]);
    return {
      id: fields.id ?? this.credentialId, rawId: fields.rawId ?? fields.id ?? this.credentialId,
      type: 'public-key', authenticatorAttachment: 'platform', clientExtensionResults: {},
      response: {
        clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'),
        signature: sign('sha256', signed, { key: this.privateKey, dsaEncoding: 'der' }).toString('base64url'),
        ...(fields.userHandle === null ? {} : { userHandle: fields.userHandle ?? Buffer.from(this.subject).toString('base64url') }),
      },
    };
  }
}
