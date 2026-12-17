import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { ClientSession } from 'mongodb';
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
  type RegistrationResponseJSON, type AuthenticationResponseJSON, type AuthenticatorTransportFuture,
} from '@simplewebauthn/server';
import { decodeClientDataJSON } from '@simplewebauthn/server/helpers';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { UsersService } from '../users/users.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ApiError, expiredAction, invalidCredentials } from '../common/errors.js';
import type { User, WebauthnChallenge } from '../database/entities.js';
import { AccountService } from '../users/account.service.js';
import type { Principal } from '../portal/sessions.service.js';

@Injectable()
export class WebauthnService {
  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings, private readonly users: UsersService, private readonly audit: AuditService, private readonly account: AccountService) {}
  private enabled(): void { if (!this.settings.get('KSSO_WEBAUTHN_ENABLED')) throw new ApiError('not_enabled', 'Security keys are not enabled.', 404); }
  private get rpID(): string { return new URL(this.settings.origin).hostname; }

  private assertSameOriginCeremony(encoded: string): void {
    const data: unknown = decodeClientDataJSON(encoded);
    // K-SSO does not authorize embedded cross-origin ceremonies. Preserve
    // compatibility with older clients that omit crossOrigin entirely.
    if (!data || typeof data !== 'object' || Array.isArray(data)
      || ('crossOrigin' in data && data.crossOrigin !== false) || 'topOrigin' in data) throw invalidCredentials();
  }

  private async challenge(user: User, binding: string, purpose: 'registration' | 'authentication', challenge: string, session: ClientSession, deadline?: Date): Promise<string> {
    const owner = await this.db.collection('users').findOne<{ expiresAt: Date }>({
      _id: user._id, status: 'active', credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { session, projection: { _id: 0, expiresAt: { $add: ['$$NOW', 5 * 60_000] } } });
    if (!owner) throw invalidCredentials();
    const expiresAt = deadline && deadline < owner.expiresAt ? deadline : owner.expiresAt;
    const raw = this.keys.random(); const id = randomUUID();
    await this.db.collection('webauthn_challenges').insertOne({ _id: id, digest: this.keys.digest('webauthn', raw), userId: user._id, binding, purpose, challenge: this.keys.seal({ challenge, sessionVersion: user.sessionVersion, credentialVersion: user.credentialVersion }, `webauthn:${id}`), attempts: 0, expiresAt, purgeAt: expiresAt }, { session });
    this.db.checkCommitTime(session, (now) => { if (now >= expiresAt) throw expiredAction(); });
    return raw;
  }

  private async consume(user: User, binding: string, raw: string, purpose: 'registration' | 'authentication') {
    const record = await this.db.collection('webauthn_challenges').findOneAndUpdate({
      digest: { $in: this.keys.digests('webauthn', raw) }, userId: user._id, binding, purpose,
      ...unexpired(), consumedAt: { $exists: false },
    }, { $currentDate: { consumedAt: true }, $inc: { attempts: 1 } }, { returnDocument: 'after' });
    if (!record) throw invalidCredentials();
    const data = this.keys.open<{ challenge: string; sessionVersion: number; credentialVersion: number }>(record.challenge, `webauthn:${record._id}`);
    if (data.sessionVersion !== user.sessionVersion || data.credentialVersion !== user.credentialVersion) throw invalidCredentials();
    return { record, expectedChallenge: data.challenge };
  }

  private async completeChallenge(record: WebauthnChallenge, session: ClientSession): Promise<Date> {
    if (!record.consumedAt) throw invalidCredentials();
    const completed = await this.db.collection('webauthn_challenges').findOneAndUpdate({
      _id: record._id, userId: record.userId, binding: record.binding, purpose: record.purpose,
      consumedAt: record.consumedAt, completedAt: { $exists: false }, ...unexpired(record.expiresAt),
    }, { $currentDate: { completedAt: true } }, { session, returnDocument: 'after', projection: { completedAt: 1, expiresAt: 1 } });
    if (!completed?.completedAt) throw invalidCredentials();
    this.db.checkCommitTime(session, (now) => {
      if (now >= record.expiresAt || now >= completed.expiresAt) throw invalidCredentials();
    });
    return completed.completedAt;
  }

  private async registrationOptions(user: User, binding: string, session: ClientSession) {
    this.enabled();
    const existing = await this.db.collection('webauthn_credentials').find({ userId: user._id }, { session }).toArray();
    if (existing.length >= 10) throw new ApiError('factor_limit', 'Remove an unused security key before adding another.');
    const options = await generateRegistrationOptions({ rpName: 'K-SSO', rpID: this.rpID, userName: user.email, userDisplayName: user.name || user.email, userID: new Uint8Array(Buffer.from(user.subject)), attestationType: 'none', authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' }, excludeCredentials: existing.map((credential) => ({ id: credential.credentialId, transports: credential.transports as AuthenticatorTransportFuture[] })) });
    return { challengeToken: await this.challenge(user, binding, 'registration', options.challenge, session), options };
  }

  async portalRegistrationOptions(principal: Principal) {
    return this.db.transaction(async (session) => {
      const current = await this.account.sensitive(principal, session);
      return this.registrationOptions(current.user, current.session._id, session);
    });
  }

  async finishRegistration(principal: Principal, challengeToken: string, response: RegistrationResponseJSON, name: string): Promise<void> {
    this.enabled();
    const user = principal.user;
    const { record, expectedChallenge } = await this.consume(user, principal.session._id, challengeToken, 'registration');
    let result;
    try {
      this.assertSameOriginCeremony(response.response.clientDataJSON);
      result = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: this.settings.origin, expectedRPID: this.rpID, requireUserVerification: true });
    }
    catch { throw invalidCredentials(); }
    if (!result.verified) throw invalidCredentials();
    const info = result.registrationInfo;
    if (!info.userVerified || !info.rpID || info.credential.id !== response.id) throw invalidCredentials();
    const enrollment = { origin: info.origin, rpId: info.rpID, userVerified: info.userVerified, attestationFormat: info.fmt };
    await this.db.transaction(async (session) => {
      const { user: current } = await this.account.sensitive(principal, session);
      if (current.sessionVersion !== user.sessionVersion || current.credentialVersion !== user.credentialVersion) throw invalidCredentials();
      if (await this.db.collection('webauthn_credentials').countDocuments({ userId: user._id }, { session }) >= 10) throw new ApiError('factor_limit', 'Remove an unused security key before adding another.');
      await this.db.collection('webauthn_credentials').insertOne({
        _id: randomUUID(), userId: user._id, name, createdAt: new Date(), enrollment,
        credentialId: info.credential.id, publicKey: Buffer.from(info.credential.publicKey).toString('base64url'),
        counter: info.credential.counter, transports: info.credential.transports ?? [],
        deviceType: info.credentialDeviceType, backedUp: info.credentialBackedUp,
      }, { session });
      await this.audit.record({ actor: user._id, target: user._id, action: 'mfa.webauthn_enrolled' }, session);
      await this.account.factorChanged(principal, 'Security key enrolled', session);
      await this.completeChallenge(record, session);
      return true;
    });
  }

  async authenticationOptions(user: User, binding: string, session: ClientSession, deadline: Date) {
    this.enabled();
    const credentials = await this.db.collection('webauthn_credentials').find({ userId: user._id }, { session }).toArray();
    if (!credentials.length) throw invalidCredentials();
    const options = await generateAuthenticationOptions({ rpID: this.rpID, userVerification: 'required', allowCredentials: credentials.map((credential) => ({ id: credential.credentialId, transports: credential.transports as AuthenticatorTransportFuture[] })) });
    return { challengeToken: await this.challenge(user, binding, 'authentication', options.challenge, session, deadline), options };
  }

  async authenticate(user: User, binding: string, challengeToken: string, response: AuthenticationResponseJSON): Promise<Date> {
    this.enabled(); const { record, expectedChallenge } = await this.consume(user, binding, challengeToken, 'authentication');
    const stored = await this.db.collection('webauthn_credentials').findOne({ credentialId: response.id, userId: user._id });
    if (!stored) throw invalidCredentials();
    const handle = response.response.userHandle;
    if (handle !== undefined && handle !== Buffer.from(user.subject).toString('base64url')) throw invalidCredentials();
    let result;
    try {
      this.assertSameOriginCeremony(response.response.clientDataJSON);
      result = await verifyAuthenticationResponse({ response, expectedChallenge, expectedOrigin: this.settings.origin, expectedRPID: this.rpID, requireUserVerification: true, credential: { id: stored.credentialId, publicKey: new Uint8Array(Buffer.from(stored.publicKey, 'base64url')), counter: stored.counter, transports: stored.transports as AuthenticatorTransportFuture[] } });
    }
    catch { throw invalidCredentials(); }
    if (!result.verified || !result.authenticationInfo.userVerified) throw invalidCredentials();
    const info = result.authenticationInfo;
    if (info.credentialDeviceType !== stored.deviceType) throw invalidCredentials();
    return this.db.transaction(async (session) => {
      const current = await this.users.active(user._id, session);
      if (current.sessionVersion !== user.sessionVersion || current.credentialVersion !== user.credentialVersion) throw invalidCredentials();
      const account = await this.db.collection('users').updateOne({ _id: user._id, status: 'active', sessionVersion: user.sessionVersion, credentialVersion: user.credentialVersion }, { $inc: { writeVersion: 1 } }, { session });
      if (account.modifiedCount !== 1) throw invalidCredentials();
      const updated = await this.db.collection('webauthn_credentials').updateOne({ _id: stored._id, userId: user._id, publicKey: stored.publicKey, counter: stored.counter, deviceType: stored.deviceType }, { $set: { counter: info.newCounter, backedUp: info.credentialBackedUp }, $currentDate: { lastUsedAt: true } }, { session });
      if (!updated.matchedCount) throw invalidCredentials();
      return this.completeChallenge(record, session);
    });
  }
}
