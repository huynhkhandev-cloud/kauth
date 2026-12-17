import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ClientSession, Filter } from 'mongodb';
import type { Adapter, AdapterPayload } from 'oidc-provider';
import Provider, { errors } from 'oidc-provider';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { Settings } from '../config/settings.js';
import { RevocationService } from './revocation.service.js';
import type { OidcObject } from '../database/entities.js';
import { findLiveGrant, grantDenialDigests, grantExpiry, liveGrantFilter, matchesGrantOwner, type GrantBinding } from './stored-grant.js';
import { isDuplicate } from '../common/errors.js';
import { SecurityContext } from '../security/security-context.js';
import { isAccountSwitch, rememberLogoutReturn } from './logout-return.js';
import { registerReplay } from './replay-detection.js';
import { authenticationAgeDeadline, isAuthenticationTime } from './authentication-age.js';
import { assertRegisteredClientAuth } from './protocol-http.js';
import { hasVerifiedEmail } from '../users/email-verification.js';

function modelClientId(kind: string, payload: AdapterPayload): string | undefined {
  const clientId = kind === 'Interaction' ? payload.params?.client_id : payload.clientId;
  return typeof clientId === 'string' ? clientId : undefined;
}

// All three credentials in the supported code/refresh profile belong to a user grant.
const grantCredentials = new Set(['AuthorizationCode', 'AccessToken', 'RefreshToken']);

function grantReference(kind: string, payload: AdapterPayload, id?: string): string | undefined {
  if (kind === 'Interaction' && payload.result?.consent?.grantId) return payload.result.consent.grantId;
  return kind === 'Grant' ? id ?? payload.jti : payload.grantId;
}

// For refresh tokens purgeAt is the persisted family deadline, independent of idle expiry.
function recordedRefreshDeadline(row: Pick<OidcObject, 'purgeAt' | 'expiresAt'>): Date | undefined {
  const deadline = row.purgeAt ?? row.expiresAt;
  return deadline instanceof Date && Number.isFinite(deadline.getTime()) ? deadline : undefined;
}

function absoluteSessionDeadline(payload: AdapterPayload, createdAt: Date, lifetime: number, now: Date): Date {
  // Older rows may lack loginTs. Preserve the original issuance time on ID rotation.
  const timestamp = payload.loginTs === undefined ? payload.iat : payload.loginTs;
  if (timestamp !== undefined && !Number.isFinite(timestamp)) return new Date(0);
  const issued = timestamp === undefined ? createdAt.getTime() : timestamp * 1000;
  const started = payload.loginTs === undefined ? Math.min(createdAt.getTime(), issued) : issued;
  return new Date(Number.isFinite(started) && started > 0 && started <= now.getTime() + 30_000 ? started + lifetime : 0);
}

function matchesSessionOwner(row: OidcObject, payload: AdapterPayload): boolean {
  if (payload.accountId == null) return row.accountId == null && row.accountVersion == null;
  return typeof payload.accountId === 'string' && payload.accountId.length > 0 &&
    row.accountId === payload.accountId && Number.isSafeInteger(row.accountVersion);
}

function sessionOwnerFilter(row: OidcObject): Filter<OidcObject> {
  return {
    accountId: row.accountId === undefined ? { $exists: false } : row.accountId,
    accountVersion: row.accountVersion === undefined ? { $exists: false } : row.accountVersion,
  };
}

function liveSession(original: OidcObject, deadline: Date, idle: number): Filter<OidcObject> {
  // Check persisted activity and expiry together using the MongoDB operation time.
  const expiry = unexpired(original.expiresAt);
  return { ...sessionOwnerFilter(original), expiresAt: expiry.expiresAt, $expr: { $and: [
    expiry.$expr,
    { $gt: [deadline, '$$NOW'] },
    { $gt: [{ $ifNull: ['$lastSeenAt', '$createdAt'] }, { $subtract: ['$$NOW', idle] }] },
  ] } };
}

@Injectable()
export class MongoAdapterService {
  private readonly grantTransactions = new AsyncLocalStorage<ClientSession>();

  constructor(private readonly db: Database, private readonly keys: KeyringService, private readonly settings: Settings, private readonly revocations: RevocationService, private readonly context: SecurityContext) {}

  /** Bind the provider's Grant.find/save calls to an existing application transaction. */
  withGrantTransaction<T>(session: ClientSession, work: () => Promise<T>): Promise<T> {
    if (!session.inTransaction() || this.grantTransactions.getStore()) throw new Error('An active, non-nested grant transaction is required.');
    return this.grantTransactions.run(session, work);
  }

  private grantSession(kind: string): ClientSession | undefined {
    const session = this.grantTransactions.getStore();
    if (session && (kind !== 'Grant' || !session.inTransaction())) throw new Error('Only grant reads and saves are allowed in this transaction.');
    return session;
  }

  private assertOutsideGrantTransaction(): void {
    if (this.grantTransactions.getStore()) throw new Error('Token consumption and revocation must not run in a grant transaction.');
  }

  private async revokeGrant(id: string): Promise<void> {
    this.assertOutsideGrantTransaction();
    await this.revocations.grant(id, 'provider_revocation');
  }

  factory(): new (name: string) => Adapter {
    const service = this;
    return class MongoAdapter implements Adapter {
      constructor(private readonly name: string) {}
      upsert(id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> { return service.upsert(this.name, id, payload, expiresIn); }
      find(id: string): Promise<AdapterPayload | undefined> { return service.find(this.name, id); }
      findByUid(uid: string): Promise<AdapterPayload | undefined> { return service.findReference(this.name, 'uidDigest', 'uid', uid); }
      findByUserCode(code: string): Promise<AdapterPayload | undefined> { return service.findReference(this.name, 'userCodeDigest', 'userCode', code); }
      consume(id: string): Promise<void> { return service.consume(this.name, id); }
      destroy(id: string): Promise<void> { return service.destroy(this.name, id); }
      revokeByGrantId(id: string): Promise<void> { return service.revokeGrant(id); }
    };
  }

  private async currentInteractionApproval(payload: AdapterPayload): Promise<boolean> {
    const result = payload.result;
    if (!result?.login && !result?.consent) return true;
    const accountId = result.login?.accountId ?? payload.session?.accountId;
    const clientId = payload.params?.client_id;
    const grantId = result.consent?.grantId;
    if (!accountId || typeof clientId !== 'string' || !grantId) return false;
    if (result.login && !isAuthenticationTime(result.login.ts)) return false;
    // On resume the provider trusts a previous login result without checking its age again.
    if (result.login && payload.params?.max_age !== undefined) {
      const deadline = authenticationAgeDeadline(payload.params.max_age, result.login.ts);
      if (deadline <= (await this.db.primaryTime()).getTime()) return false;
    }
    // A completed result can outlive its K-SSO transaction. Load the approved
    // grant through its normal expiry, account, policy and revocation checks.
    const grant = await this.find('Grant', grantId);
    return Boolean(grant && grant.accountId === accountId && grant.clientId === clientId);
  }

  private async storedClientVersion(document: OidcObject, clientId: string, uid?: string): Promise<number | undefined> {
    if (document.clientId === clientId) return document.clientVersion;
    if (document.kind !== 'Interaction' || document.clientId !== undefined) return undefined;
    // Earlier interactions can carry the originating grant's version or a
    // browser-bound transaction created when the sign-in page was opened.
    if (document.clientVersion !== undefined || !uid) return document.clientVersion;
    const transaction = await this.db.collection('authentication_transactions').findOne({
      clientId, uidDigest: { $in: this.keys.digests('interaction', uid) }, ...unexpired(),
    }, { projection: { policyVersion: 1 } });
    return transaction?.policyVersion;
  }

  private async sessionLimits(accountId: string, session?: ClientSession) {
    const privileged = await this.db.collection('role_assignments').findOne({ userId: accountId, scope: 'global', role: { $ne: 'user' } }, { projection: { _id: 1 }, session });
    return {
      idle: this.settings.get(privileged ? 'KSSO_ADMIN_IDLE_SECONDS' : 'KSSO_SESSION_IDLE_SECONDS') * 1000,
      absolute: this.settings.get(privileged ? 'KSSO_ADMIN_ABSOLUTE_SECONDS' : 'KSSO_SESSION_ABSOLUTE_SECONDS') * 1000,
    };
  }

  private async usable(document: OidcObject | null, session?: ClientSession, browserActivity = false) {
    // Callers select live rows using MongoDB time. Retained replay evidence is
    // handled before this point and never returned as a live credential.
    if (!document) return undefined;
    const payload = this.keys.open<AdapterPayload>(document.payload, `oidc:${document.kind}:${document._id}`);
    if (document.kind === 'Session' && !matchesSessionOwner(document, payload)) return undefined;
    const grantId = grantReference(document.kind, payload);
    const grantDigests = grantDenialDigests(this.keys, grantId, document.grantIdDigest);
    if (grantDigests.length && await this.db.collection('revoked_grants').findOne({ grantIdDigest: { $in: grantDigests } }, { session, projection: { _id: 1 } })) return undefined;
    const credential = grantCredentials.has(document.kind);
    if ((credential || document.kind === 'Grant') && !matchesGrantOwner(document, payload)) return undefined;
    let expiresAt = document.expiresAt;
    if (document.kind === 'Grant') {
      const deadline = grantExpiry(expiresAt, payload);
      // The initial query checked the stored expiry. Older grants may have a shorter encrypted lifetime.
      if (deadline.getTime() !== expiresAt?.getTime() && !(deadline > await this.db.primaryTime(session))) return undefined;
      expiresAt = deadline;
    }
    if (credential) {
      if (!grantId) return undefined;
      const parent = await findLiveGrant(this.db, this.keys, grantId, session, document);
      if (!parent || !expiresAt) return undefined;
      if (document.kind === 'RefreshToken' && !parent.offlineAccess) return undefined;
      expiresAt = new Date(Math.min(expiresAt.getTime(), parent.expiresAt.getTime()));
      if (payload.exp !== undefined && (document.kind === 'RefreshToken' || Provider.ctx?.oidc.route === 'introspection')) {
        // Introspection reports how long the credential can be used under its current grant.
        payload.exp = Math.min(payload.exp, Math.floor(expiresAt.getTime() / 1000));
      }
    }
    if (document.accountId) {
      const user = await this.db.collection('users').findOne({ _id: document.accountId }, { session });
      if (!user || user.status !== 'active' || !hasVerifiedEmail(user) || document.accountVersion !== user.sessionVersion) return undefined;
      if (!this.context.remember(user._id, user.sessionVersion)) return undefined;
    }
    if (document.kind === 'Interaction' && !(await this.currentInteractionApproval(payload))) return undefined;
    const clientId = modelClientId(document.kind, payload);
    if (document.kind === 'Interaction' && !clientId) return undefined;
    if (clientId) {
      const version = await this.storedClientVersion(document, clientId, payload.jti);
      const client = await this.db.collection('client_policies').findOne({ clientId, status: 'active' }, { session });
      // A policy edit, disable/re-enable, or secret cutover must not revive an older authorization.
      if (!client || version !== client.version || !this.context.rememberClient(clientId, client.version)) return undefined;
    }
    if (document.kind === 'Session' && document.accountId) {
      const limits = await this.sessionLimits(document.accountId, session);
      const deadline = absoluteSessionDeadline(payload, document.createdAt, limits.absolute, await this.db.primaryTime(session));
      const match = { _id: document._id, destroyedAt: { $exists: false }, ...liveSession(document, deadline, limits.idle) };
      const objects = this.db.collection('oidc_objects');
      if (browserActivity) {
        const touched = await objects.updateOne(match, [{ $set: { lastSeenAt: { $max: ['$lastSeenAt', '$$NOW'] } } }], { session });
        if (!touched.matchedCount) return undefined;
      } else if (!(await objects.findOne(match, { session, projection: { _id: 1 } }))) return undefined;
      if (payload.loginTs === undefined && (payload.iat === undefined || payload.iat * 1000 > document.createdAt.getTime())) {
        // Preserve the legacy creation anchor when the provider next saves a rotated ID.
        payload.iat = Math.floor(document.createdAt.getTime() / 1000);
      }
    }
    if (document.consumedAt) payload.consumed = document.consumedAt;
    if (document.kind === 'Session') rememberLogoutReturn(payload, document.accountSwitch === true);
    return { payload, expiresAt };
  }

  async find(kind: string, id: string): Promise<AdapterPayload | undefined> {
    const session = this.grantSession(kind);
    if (kind === 'Client') {
      const client = await this.db.collection('client_policies').findOne({ clientId: id, status: 'active' }, { session });
      if (!client || !this.context.rememberClient(id, client.version)) return undefined;
      const metadata = this.keys.open<AdapterPayload>(client.metadata, `client:${client._id}`);
      assertRegisteredClientAuth(Provider.ctx, metadata.token_endpoint_auth_method);
      return metadata;
    }
    const oidc = kind === 'RefreshToken' ? Provider.ctx?.oidc : undefined;
    // Only the authenticated owning client exchanging this exact token may
    // retrieve a consumed row past idle expiry. Introspection is a live read.
    const replayClient = oidc?.route === 'token' && oidc.params?.grant_type === 'refresh_token' &&
      oidc.params.refresh_token === id ? oidc.client?.clientId : undefined;
    const stored = await this.db.collection('oidc_objects').findOne({
      kind, idDigest: { $in: this.keys.digests(`oidc:${kind}`, id) },
      destroyedAt: { $exists: false },
      ...(replayClient ? { $or: [unexpired(), { clientId: replayClient, consumedAt: { $exists: true } }] } : unexpired()),
    }, { session });
    if (stored && replayClient && stored.clientId === replayClient && stored.consumedAt !== undefined) {
      await this.revokeConsumedGrant(stored, id);
      return undefined;
    }
    // The provider loads the browser cookie by ID. UID lookups also serve
    // server-to-server token binding checks and must leave idle time untouched.
    return (await this.usable(stored, session, kind === 'Session'))?.payload;
  }

  private async findReference(kind: string, field: 'uidDigest' | 'userCodeDigest', purpose: string, value: string): Promise<AdapterPayload | undefined> {
    const session = this.grantSession(kind);
    const stored = await this.db.collection('oidc_objects').findOne({
      kind, [field]: { $in: this.keys.digests(purpose, value) }, destroyedAt: { $exists: false }, ...unexpired(),
    }, { session });
    return (await this.usable(stored, session))?.payload;
  }

  async upsert(kind: string, id: string, payload: AdapterPayload, expiresIn?: number): Promise<void> {
    const session = this.grantSession(kind);
    if (kind === 'ReplayDetection') return registerReplay(this.db, this.keys, id, payload, expiresIn);
    if (grantCredentials.has(kind)) {
      const grantId = payload.grantId;
      if (!grantId || !payload.accountId || !payload.clientId) throw new errors.InvalidGrant('The authorization binding is missing.');
      await this.db.transaction(async (transaction) => {
        const credential = await this.save(kind, id, payload, expiresIn, transaction);
        await this.lockGrant(grantId, transaction, credential);
        return true;
      });
      return;
    }
    await this.save(kind, id, payload, expiresIn, session);
  }

  private async lockGrant(id: string, session: ClientSession, credential: GrantBinding): Promise<void> {
    const { clientId, clientVersion } = credential;
    if (!clientId || clientVersion === undefined) throw new errors.InvalidGrant('The application authorization has changed.');
    // A policy change can commit without modifying this grant. Include the policy
    // in the write set so issuance and consumption cannot commit from a stale snapshot.
    const policy = await this.db.collection('client_policies').updateOne(
      { clientId, status: 'active', version: clientVersion }, { $inc: { writeVersion: 1 } }, { session },
    );
    if (policy.modifiedCount !== 1) throw new errors.InvalidGrant('The application authorization has changed.');
    // Revocation writes the same parent. A stale snapshot must retry the child write
    // and its tombstone check together or roll them both back.
    const result = await this.db.collection('oidc_objects').updateOne(liveGrantFilter(this.keys, id, credential), { $inc: { writeVersion: 1 } }, { session });
    if (result.modifiedCount !== 1) throw new errors.InvalidGrant('The authorization has expired or been revoked.');
  }

  private async save(kind: string, id: string, payload: AdapterPayload, expiresIn?: number, session?: ClientSession): Promise<GrantBinding> {
    if (kind === 'Client') throw new errors.InvalidClientMetadata('Clients are provisioned by the administrator API.');
    const idDigests = this.keys.digests(`oidc:${kind}`, id);
    const collection = this.db.collection('oidc_objects');
    const existing = await collection.findOne({ kind, idDigest: { $in: idDigests } }, { session });
    const now = await this.db.primaryTime(session);
    const documentId = existing?._id ?? randomUUID();
    if (existing?.destroyedAt) throw new errors.InvalidGrant('The authorization has been revoked.');
    if (kind === 'Interaction' && payload.result && !existing) throw new errors.InvalidGrant('The original interaction is no longer available.');
    if (kind === 'Interaction' && !(await this.currentInteractionApproval(payload))) throw new errors.InvalidGrant('The interaction approval has expired or changed.');
    // Keep the provider payload intact. On an account switch its original
    // grantId and the newly approved consent.grantId have different owners.
    const grantId = grantReference(kind, payload, id);
    if (grantId && await this.db.collection('revoked_grants').findOne({ grantIdDigest: { $in: this.keys.digests('grant', grantId) } }, { session })) throw new errors.InvalidGrant('The authorization has been revoked.');
    if (kind === 'Grant' && (!payload.accountId || !payload.clientId)) throw new errors.InvalidGrant('The grant owner is missing.');
    let priorExpiry = existing?.expiresAt;
    if (existing && (kind === 'Grant' || grantCredentials.has(kind))) {
      const original = this.keys.open<AdapterPayload>(existing.payload, `oidc:${kind}:${existing._id}`);
      if (kind === 'Grant') priorExpiry = grantExpiry(existing.expiresAt, original);
      if (!matchesGrantOwner(existing, original) || original.accountId !== payload.accountId || original.clientId !== payload.clientId ||
          (kind !== 'Grant' && original.grantId !== grantId)) {
        throw new errors.InvalidGrant('The authorization binding has changed.');
      }
      if (kind === 'RefreshToken' && original.iiat !== payload.iiat) throw new errors.InvalidGrant('The refresh token issuance time has changed.');
    }
    let accountVersion = existing?.accountVersion ?? (payload.accountId ? this.context.version(payload.accountId) : undefined);
    const clientId = modelClientId(kind, payload);
    if (kind === 'Interaction' && !clientId) throw new errors.InvalidGrant('The interaction client is missing.');
    let clientVersion = clientId ? this.context.clientVersion(clientId) : undefined;
    if (clientId && existing) {
      clientVersion = await this.storedClientVersion(existing, clientId, id);
      if (clientVersion === undefined) throw new errors.InvalidGrant('The application authorization has changed.');
    }
    let parentExpiry: Date | undefined;
    if (payload.grantId && (!existing || grantCredentials.has(kind))) {
      const parent = await findLiveGrant(this.db, this.keys, payload.grantId, session);
      if (!parent) throw new errors.InvalidGrant('The authorization has expired or been revoked.');
      if (kind === 'RefreshToken' && !parent.offlineAccess) throw new errors.InvalidGrant('Offline access is no longer approved.');
      parentExpiry = parent.expiresAt;
      if (payload.accountId && (parent.accountId !== payload.accountId || parent.accountVersion === undefined || (accountVersion !== undefined && accountVersion !== parent.accountVersion))) {
        throw new errors.InvalidGrant('The account authorization has changed.');
      }
      accountVersion ??= parent.accountVersion;
      if (clientId && (parent.clientId !== clientId || parent.clientVersion === undefined)) throw new errors.InvalidGrant('The application authorization has changed.');
      clientVersion ??= parent.clientVersion;
      if (parent.clientVersion !== clientVersion) throw new errors.InvalidGrant('The application authorization has changed.');
    }
    if (clientId) {
      const client = await this.db.collection('client_policies').findOne({ clientId, status: 'active' }, { session });
      if (!client || (clientVersion !== undefined && clientVersion !== client.version) || !this.context.rememberClient(client.clientId, client.version)) throw new errors.InvalidGrant('The application authorization has changed.');
      clientVersion ??= client.version;
    }
    if (payload.accountId) {
      const user = await this.db.collection('users').findOne({ _id: payload.accountId }, { session });
      if (!user || user.status !== 'active' || !hasVerifiedEmail(user) || (accountVersion !== undefined && accountVersion !== user.sessionVersion)) throw new errors.InvalidGrant('The account is unavailable.');
      accountVersion ??= user.sessionVersion;
      if (!this.context.remember(user._id, accountVersion)) throw new errors.InvalidGrant('The authentication has changed.');
    }
    const seconds = Number(expiresIn);
    if (!Number.isFinite(seconds) || seconds <= 0) throw new errors.InvalidGrant('The authorization lifetime is invalid.');
    let expiresAt = new Date(now.getTime() + seconds * 1000);
    let refreshPurgeAt: Date | undefined;
    if (grantCredentials.has(kind)) {
      let deadline = Math.min(expiresAt.getTime(), existing?.expiresAt?.getTime() ?? Infinity,
        payload.exp === undefined ? Infinity : payload.exp * 1000);
      if (kind === 'RefreshToken') {
        refreshPurgeAt = await this.refreshWriteDeadline(payload, existing, now, session);
        deadline = Math.min(deadline, refreshPurgeAt.getTime());
      }
      expiresAt = new Date(deadline);
      if (!(expiresAt > now)) throw new errors.InvalidGrant('The authorization credential has expired.');
    }
    if (kind === 'Interaction' || kind === 'Grant') {
      // Updating consent or resuming on another API preserves the original absolute deadline.
      expiresAt = new Date(Math.min(expiresAt.getTime(), priorExpiry?.getTime() ?? Infinity,
        payload.exp === undefined ? Infinity : payload.exp * 1000));
      if (!(expiresAt > now)) throw new errors.InvalidGrant(kind === 'Grant' ? 'The grant has expired.' : 'The interaction has expired.');
    }
    let sessionMatch: Filter<OidcObject> | undefined;
    if (kind === 'Session') {
      const previous = existing && this.keys.open<AdapterPayload>(existing.payload, `oidc:Session:${existing._id}`);
      if (existing) {
        if (!previous || !matchesSessionOwner(existing, previous) || (previous.accountId && previous.accountId !== payload.accountId)) {
          throw new errors.InvalidGrant('The session account has changed.');
        }
        // Two requests may load the same anonymous session before either signs in.
        sessionMatch = { ...sessionOwnerFilter(existing), ...unexpired(existing.expiresAt) };
      }
      if (payload.accountId) {
        const limits = await this.sessionLimits(payload.accountId, session);
        const createdAt = existing?.createdAt ?? now;
        const deadline = absoluteSessionDeadline(payload, createdAt, limits.absolute, now);
        expiresAt = new Date(Math.min(expiresAt.getTime(), deadline.getTime()));
        if (!(expiresAt > now)) throw new errors.InvalidGrant('The session has expired.');
        if (existing && previous?.accountId) {
          sessionMatch = liveSession(existing, absoluteSessionDeadline(previous, createdAt, limits.absolute, now), limits.idle);
        }
      }
    }
    const fields = {
      payload: this.keys.seal(payload, `oidc:${kind}:${documentId}`), expiresAt, purgeAt: refreshPurgeAt ?? expiresAt,
      ...(kind === 'Session' ? { accountSwitch: isAccountSwitch(payload) } : {}),
      ...(grantId ? { grantIdDigest: this.keys.digest('grant', grantId) } : {}),
      ...(payload.accountId ? { accountId: payload.accountId } : {}),
      ...(accountVersion !== undefined ? { accountVersion } : {}),
      ...(clientId ? { clientId, clientVersion } : {}),
      ...(payload.uid ? { uidDigest: this.keys.digest('uid', payload.uid) } : {}),
      ...(payload.userCode ? { userCodeDigest: this.keys.digest('userCode', payload.userCode) } : {}),
    };
    if (existing) {
      const result = await collection.updateOne({ _id: documentId, destroyedAt: { $exists: false }, ...(sessionMatch ?? unexpired(kind === 'Grant' ? expiresAt : existing.expiresAt)) }, {
        $set: fields, ...(kind === 'Session' ? { $max: { lastSeenAt: now } } : {}),
      }, { session });
      if (!result.matchedCount) throw new errors.InvalidGrant('The authorization has expired or been revoked.');
    } else {
      // Never replace a concurrent insert: its consumption/version is authoritative.
      try { await collection.insertOne({ _id: documentId, kind, idDigest: idDigests[0], createdAt: now, accountVersion, ...fields, ...(kind === 'Session' ? { lastSeenAt: now } : {}) }, { session }); }
      catch (error) { if (isDuplicate(error)) throw new errors.InvalidGrant('Concurrent authorization update.'); throw error; }
    }
    // The child retains its own cleanup schedule. Its final transactional guard also checks the parent deadline.
    const usableUntil = parentExpiry && parentExpiry < expiresAt ? parentExpiry : expiresAt;
    return { accountId: payload.accountId, accountVersion, clientId, clientVersion, expiresAt: usableUntil };
  }

  private async refreshWriteDeadline(payload: AdapterPayload, existing: OidcObject | null, now: Date, session?: ClientSession): Promise<Date> {
    if (typeof payload.iiat !== 'number' || !Number.isSafeInteger(payload.iiat) || payload.iiat <= 0) {
      throw new errors.InvalidGrant('The refresh token issuance time is invalid.');
    }
    const start = Math.min(payload.iiat, Math.floor(now.getTime() / 1000));
    const configured = (start + this.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS')) * 1000;
    if (existing) {
      // A stale save of a consumed token must preserve evidence for children already issued.
      const deadline = recordedRefreshDeadline(existing);
      if (!deadline) throw new errors.InvalidGrant('The refresh token deadline is unavailable.');
      return deadline;
    }
    if (payload.rotations) {
      // The provider sets this entity after consuming the old token, before saving its replacement.
      const previous = Provider.ctx?.oidc.entities.RotatedRefreshToken;
      if (!previous?.jti || previous.iiat !== payload.iiat || previous.grantId !== payload.grantId ||
          previous.accountId !== payload.accountId || previous.clientId !== payload.clientId) {
        throw new errors.InvalidGrant('The refresh token predecessor is unavailable.');
      }
      const source = await this.db.collection('oidc_objects').findOne({
        kind: 'RefreshToken', idDigest: { $in: this.keys.digests('oidc:RefreshToken', previous.jti) },
        consumedAt: { $gt: 0 }, destroyedAt: { $exists: false },
      }, { session, projection: { purgeAt: 1, expiresAt: 1 } });
      const inherited = source && recordedRefreshDeadline(source);
      if (!inherited) throw new errors.InvalidGrant('The refresh token predecessor is unavailable.');
      return new Date(Math.min(configured, inherited.getTime()));
    }
    return new Date(configured);
  }

  private async revokeConsumedGrant(stored: OidcObject, id: string): Promise<void> {
    const payload = this.keys.open<AdapterPayload>(stored.payload, `oidc:${stored.kind}:${stored._id}`);
    if (!payload.grantId) return;
    if (stored.kind === 'RefreshToken') {
      if (payload.jti !== id || payload.clientId !== stored.clientId || typeof payload.iiat !== 'number' || !Number.isSafeInteger(payload.iiat) || payload.iiat <= 0) return;
      const familyDeadline = recordedRefreshDeadline(stored);
      if (!familyDeadline || familyDeadline <= await this.db.primaryTime()) return;
    }
    await this.revocations.grant(payload.grantId, stored.kind === 'RefreshToken' ? 'refresh_reuse' : 'concurrent_reuse');
  }

  async consume(kind: string, id: string): Promise<void> {
    this.assertOutsideGrantTransaction();
    const collection = this.db.collection('oidc_objects');
    const filter = { kind, idDigest: { $in: this.keys.digests(`oidc:${kind}`, id) } };
    const denied = () => new errors.InvalidGrant('The authorization credential is no longer usable.');
    const replay = await this.db.transaction(async (session) => {
      const stored = await collection.findOne({
        ...filter, destroyedAt: { $exists: false }, $or: [unexpired(), { consumedAt: { $exists: true } }],
      }, { session });
      if (!stored) throw denied();
      if (stored.consumedAt !== undefined) return stored;
      const usable = await this.usable(stored, session);
      if (!usable) throw denied();
      const result = await collection.updateOne({
        _id: stored._id, consumedAt: { $exists: false }, destroyedAt: { $exists: false }, ...unexpired(usable.expiresAt),
      }, [{ $set: { consumedAt: { $floor: { $divide: [{ $toLong: '$$NOW' }, 1000] } } } }], { session });
      if (result.modifiedCount !== 1) throw denied();
      if (usable.payload.grantId) await this.lockGrant(usable.payload.grantId, session, { ...stored, expiresAt: usable.expiresAt });
      return null;
    });
    if (replay) {
      await this.revokeConsumedGrant(replay, id);
      throw denied();
    }
  }

  async destroy(kind: string, id: string): Promise<void> {
    this.assertOutsideGrantTransaction();
    if (kind === 'Grant') {
      await this.revocations.grant(id, 'grant_destroyed');
      return;
    }
    const filter = { kind, idDigest: { $in: this.keys.digests(`oidc:${kind}`, id) } };
    const objects = this.db.collection('oidc_objects');
    const now = await this.db.primaryTime();
    if (kind === 'ReplayDetection') {
      await objects.updateMany({ ...filter, destroyedAt: { $exists: false } }, { $set: { destroyedAt: now } });
      return;
    }
    if (kind === 'Session') {
      // The pinned provider calls destroy(oldId) from Session.save while the
      // request session already holds the replacement ID. Only that rotation
      // needs exclusive ownership. Ordinary destruction is idempotent.
      const current = Provider.ctx?.oidc.session;
      const rotating = current && 'oldId' in current && current.oldId === id && current.jti !== id;
      let rotationMatch: Filter<OidcObject> | undefined;
      if (rotating) {
        const original = await objects.findOne({ ...filter, destroyedAt: { $exists: false } });
        if (!original) throw new errors.InvalidGrant('The session has expired or changed.');
        const payload = this.keys.open<AdapterPayload>(original.payload, `oidc:Session:${original._id}`);
        if (!matchesSessionOwner(original, payload)) throw new errors.InvalidGrant('The session account has changed.');
        rotationMatch = { _id: original._id, ...sessionOwnerFilter(original), ...unexpired(original.expiresAt) };
        if (original.accountId) {
          const limits = await this.sessionLimits(original.accountId);
          Object.assign(rotationMatch, liveSession(original, absoluteSessionDeadline(payload, original.createdAt, limits.absolute, now), limits.idle));
        }
      }
      const retired = await objects.updateOne({ ...filter, destroyedAt: { $exists: false }, ...rotationMatch }, {
        $set: { destroyedAt: now }, $unset: { uidDigest: '' },
      });
      if (rotating && retired.modifiedCount !== 1) throw new errors.InvalidGrant('The session has expired or changed.');
      return;
    }
    await objects.updateOne({ ...filter, destroyedAt: { $exists: false } }, { $set: { destroyedAt: now } });
  }
}
