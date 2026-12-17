import { randomUUID } from 'node:crypto';
import type { User, WebauthnCredential } from '../../src/database/entities.js';
import type { HttpFixture } from './http-fixture.js';
import { SoftwareAuthenticator } from './software-authenticator.js';

/** Seed an existing public credential only in the explicitly owned test database. */
export async function seedSecurityKey(fixture: HttpFixture, user: User) {
  const authenticator = new SoftwareAuthenticator(fixture.settings.origin, user.subject);
  const credential: WebauthnCredential = {
    _id: randomUUID(), userId: user._id, credentialId: authenticator.credentialId,
    publicKey: authenticator.publicKey, counter: 0, transports: ['internal'], deviceType: 'singleDevice',
    backedUp: false, name: 'Existing synthetic security key', createdAt: new Date(),
  };
  await fixture.database.collection('webauthn_credentials').insertOne(credential);
  return { authenticator, credential };
}
