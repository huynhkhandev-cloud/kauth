import { sign as signRsa, type KeyObject } from 'node:crypto';
import { ExternalSigningKey } from 'oidc-provider';
import type { LoadedSigningKey } from '../security/signing-keys.js';

/** Provider 9.15 selects equally scored keys in supplied order; only the explicit active key can sign. */
export class ManagedSigningKey extends ExternalSigningKey {
  private readonly verificationKey: KeyObject;
  private readonly signingKey?: KeyObject;
  private readonly identifier: string;

  constructor(key: LoadedSigningKey, active: string) {
    super();
    this.identifier = key.kid;
    this.verificationKey = key.publicKey;
    // Retired/staged keys expose verification capability only, even if their file still has a private key.
    if (key.kid === active) this.signingKey = key.privateKey;
  }

  override get kid(): string { return this.identifier; }
  override get alg(): string { return 'RS256'; }
  override keyObject(): KeyObject { return this.verificationKey; }

  override async sign(data: Uint8Array): Promise<Uint8Array> {
    const key = this.signingKey;
    if (!key) throw new Error('The selected signing key is not active.');
    return new Promise<Buffer>((resolve, reject) => signRsa('RSA-SHA256', data, key, (error, signature) => error ? reject(error) : resolve(signature)));
  }
}
