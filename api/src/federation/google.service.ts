import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { ClientSession, UpdateFilter } from 'mongodb';
import * as oidc from 'openid-client';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { Settings } from '../config/settings.js';
import { KeyringService } from '../security/keyring.service.js';
import { BrowserService } from '../security/browser.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { UsersService } from '../users/users.service.js';
import { PasswordService } from '../credentials/password.service.js';
import { AccountService } from '../users/account.service.js';
import { SessionsService, type Principal } from '../portal/sessions.service.js';
import { AuditService } from '../audit/audit.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { ApiError, expiredAction, isDuplicate } from '../common/errors.js';
import { emailSchema, normalizeEmail, unpairedSurrogate } from '../common/validation.js';
import type { AuthenticationTransaction, ExternalIdentity, GoogleLogin, User } from '../database/entities.js';
import { MongoAdapterService } from '../oidc/mongo-adapter.service.js';
import { isAuthenticationTime } from '../oidc/authentication-age.js';
import { authorizationCallbackUrl, fetchOidc, idTokenClaimsForClient, isAuthorizationDenied, isOidcSubject, isOidcUnavailable, rejectedClientAuthentication } from '../oidc/client.js';
import { googleFreshness, googleProofDeadline, type GoogleFreshness } from './google-freshness.js';

export const GOOGLE_ISSUER = 'https://accounts.google.com';
export const GOOGLE_AMR = 'urn:k-sso:amr:google';
export const GOOGLE_ACR = 'urn:k-sso:acr:federated';
interface GoogleState {
  nonce: string; verifier: string; uid?: string; interactionId?: string; interactionVersion?: number;
  freshness?: GoogleFreshness | null;
  userId?: string; portalSessionId?: string; credentialVersion?: number; sessionVersion?: number;
}
interface GoogleCompletion {
  uid: string; interactionId: string; interactionVersion: number;
  verifiedAt?: number; upstreamAuthTime?: number;
}
interface VerifiedIdentity { subject: string; email: string; name: string }
function profileName(value: unknown): string {
  // An unmatched surrogate cannot round-trip through BSON UTF-8.
  if (typeof value !== 'string' || unpairedSurrogate.test(value)) return '';
  return value.trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
}
type GoogleOwner = Pick<ExternalIdentity, '_id' | 'userId'>;
class ConcurrentGoogleSignup extends Error {}
const localLoginDenials = new Set([
  'account_unavailable', 'recovery_password_required', 'registration_unavailable',
  'google_link_required', 'google_link_conflict', 'invalid_input',
]);
const localLinkDenials = new Set([
  'google_link_conflict', 'invalid_action', 'invalid_browser', 'unauthenticated',
  'account_unavailable', 'recovery_restricted', 'step_up_required', 'password_step_up_required',
]);

const linkConflict = () => new ApiError('google_link_conflict', 'This Google account cannot be linked.', 409);
const changedMapping = () => new ApiError('google_link_conflict', 'This Google link changed during sign-in. Start again.', 409);
const googleUnavailable = () => new ApiError('google_unavailable', 'Google sign-in is temporarily unavailable. Start a new sign-in and try again.', 503);

@Injectable()
export class GoogleService {
  private config?: Promise<oidc.Configuration>;
  constructor(private readonly db: Database, private readonly settings: Settings, private readonly keys: KeyringService, private readonly browser: BrowserService, private readonly limits: RateLimitService, private readonly users: UsersService, private readonly account: AccountService, private readonly sessions: SessionsService, private readonly audit: AuditService, private readonly outbox: OutboxService, private readonly adapter: MongoAdapterService, private readonly passwords: PasswordService) {}

  enabled(): boolean { return this.settings.get('KSSO_GOOGLE_ENABLED'); }
  signupAllowed(): boolean { return this.enabled() && this.settings.get('KSSO_GOOGLE_ALLOW_SIGNUP'); }
  private assertEnabled(): void {
    if (!this.enabled()) throw new ApiError('google_not_configured', 'Google sign-in is not enabled.', 503);
  }
  private async discover(): Promise<oidc.Configuration> {
    const secret = this.settings.get('KSSO_GOOGLE_CLIENT_SECRET');
    const config = await oidc.discovery(new URL(GOOGLE_ISSUER), this.settings.get('KSSO_GOOGLE_CLIENT_ID'),
      { client_secret: secret, id_token_signed_response_alg: 'RS256' }, oidc.ClientSecretPost(secret),
      { timeout: 10, execute: [oidc.enableNonRepudiationChecks], [oidc.customFetch]: fetchOidc });
    const metadata = config.serverMetadata();
    for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri', 'userinfo_endpoint'] as const) {
      const endpoint = metadata[field];
      const url = typeof endpoint === 'string' ? URL.parse(endpoint) : null;
      if (url?.protocol !== 'https:' || url.username || url.password || url.href.includes('#')) throw googleUnavailable();
      if (field === 'authorization_endpoint' && url.origin !== GOOGLE_ISSUER) throw googleUnavailable();
    }
    return config;
  }

  private configuration(): Promise<oidc.Configuration> {
    this.config ??= this.discover().catch(() => {
      this.config = undefined;
      throw googleUnavailable();
    });
    return this.config;
  }

  private async begin(req: Request, purpose: 'login' | 'link', binding: string, deadline: Date, extra: Omit<GoogleState, 'nonce' | 'verifier'>) {
    this.assertEnabled();
    await this.limits.take('google-start-ip', req.ip ?? 'unknown', 30, 600);
    const config = await this.configuration();
    const raw = this.keys.random(); const id = randomUUID(); const nonce = this.keys.random(); const verifier = oidc.randomPKCECodeVerifier();
    const redirectTo = oidc.buildAuthorizationUrl(config, {
      redirect_uri: this.settings.googleRedirectUri, scope: 'openid email profile', response_type: 'code',
      state: raw, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      access_type: 'online', prompt: 'select_account',
      ...(extra.freshness && {
        ...(extra.freshness.maxAge !== undefined && { max_age: String(extra.freshness.maxAge) }),
        claims: JSON.stringify({ id_token: { auth_time: { essential: true } } }),
      }),
    }).href;
    const now = await this.db.primaryTime();
    const expiresAt = new Date(Math.min(now.getTime() + 600000, deadline.getTime()));
    if (!(expiresAt > now)) throw expiredAction();
    await this.db.collection('google_login_transactions').insertOne({ _id: id, digest: this.keys.digest('google-state', raw), browserDigest: binding, purpose, status: 'pending', data: this.keys.seal({ nonce, verifier, ...extra }, `google:${id}`), expiresAt, purgeAt: expiresAt });
    return { redirectTo };
  }

  async startLogin(req: Request, uid: string, interaction: AuthenticationTransaction, freshness?: GoogleFreshness) {
    if (interaction.stage !== 'password') throw new ApiError('invalid_step', 'Start a new sign-in request.', 409);
    return this.begin(req, 'login', interaction.browserDigest, interaction.expiresAt, { uid, interactionId: interaction._id, interactionVersion: interaction.version, freshness: freshness ?? null });
  }

  async startLink(req: Request, principal: Principal) {
    const bound = await this.browser.assertMutation(req);
    await this.db.transaction(async (session) => { await this.account.sensitive(principal, session); return true; });
    const deadline = new Date(Math.min(bound.binding.expiresAt.getTime(), principal.session.expiresAt.getTime()));
    return this.begin(req, 'link', principal.session.browserDigest, deadline, { userId: principal.user._id, portalSessionId: principal.session._id, credentialVersion: principal.user.credentialVersion, sessionVersion: principal.user.sessionVersion });
  }

  private async loginInteraction(data: GoogleState, binding: string, session?: ClientSession) {
    if (!data.uid || !data.interactionId || data.interactionVersion === undefined) throw expiredAction();
    const interaction = await this.db.collection('authentication_transactions').findOne({
      _id: data.interactionId, version: data.interactionVersion, stage: 'password',
      uidDigest: { $in: this.keys.digests('interaction', data.uid) }, browserDigest: binding, ...unexpired(),
    }, { session });
    if (!interaction) throw expiredAction();
    const policy = await this.db.collection('client_policies').findOne({ clientId: interaction.clientId, status: 'active', version: interaction.policyVersion }, { session });
    if (!policy) throw expiredAction();
    const parents = this.db.collection('oidc_objects');
    const match = {
      kind: 'Interaction', idDigest: { $in: this.keys.digests('oidc:Interaction', data.uid) },
      destroyedAt: { $exists: false }, ...unexpired(interaction.expiresAt),
      ...(interaction.providerId
        ? { _id: interaction.providerId, interactionTransactionId: interaction._id }
        : { $or: [{ interactionTransactionId: { $exists: false } }, { interactionTransactionId: interaction._id }] }),
    };
    const projection = { expiresAt: 1 };
    // Serialize signup with provider cancellation. Older pending rows acquire both
    // sides of the binding in the same transaction that reserves the Google proof.
    const parent = session
      ? await parents.findOneAndUpdate(match, {
        $set: { interactionTransactionId: interaction._id }, $inc: { writeVersion: 1 },
      }, { session, projection })
      : await parents.findOne(match, { projection });
    if (!parent?.expiresAt) throw expiredAction();
    return { interaction, policy, parentId: parent._id, expiresAt: new Date(Math.min(parent.expiresAt.getTime(), interaction.expiresAt.getTime())) };
  }

  private owner(subject: string, session?: ClientSession) {
    return this.db.collection('external_identities').findOne<GoogleOwner>({ issuer: GOOGLE_ISSUER, subject }, {
      session, projection: { _id: 1, userId: 1 },
    });
  }

  private async loginUser(identity: VerifiedIdentity, expected: GoogleOwner | null, allowCreation: boolean, session: ClientSession): Promise<User> {
    const mapping = await this.owner(identity.subject, session);
    if (expected && (!mapping || mapping._id !== expected._id || mapping.userId !== expected.userId)) throw changedMapping();
    if (mapping) {
      const user = await this.users.active(mapping.userId, session);
      if (user.recoveryEnrollmentRequiresPassword) {
        throw new ApiError('recovery_password_required', 'Sign in with your reset password and enroll an authenticator to finish account recovery.', 403);
      }
      return user;
    }
    if (!this.signupAllowed()) throw new ApiError('registration_unavailable', 'Link Google from your existing account before signing in.', 403);
    const collision = await this.db.collection('users').findOne({ emailNormalized: normalizeEmail(identity.email) }, { session, projection: { _id: 1 } });
    if (collision) throw new ApiError('google_link_required', 'Sign in to your existing account, then link Google from account settings.', 409);
    if (!allowCreation) throw changedMapping();
    let user: User;
    try {
      user = await this.users.create({ email: identity.email, name: identity.name, roles: ['user'], actor: 'google:self-signup' }, session);
      await this.db.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject: identity.subject, userId: user._id, manifestId: 'google-self-signup', createdAt: user.createdAt }, { session });
    } catch (error) {
      if (isDuplicate(error)) throw new ConcurrentGoogleSignup();
      throw error;
    }
    await this.audit.record({ actor: user._id, action: 'account.google_registered' }, session);
    await this.outbox.notify(user.email, 'Your K-SSO account is ready', 'Your account was created using Google sign-in. Complete any required authenticator enrollment. You can add an email/password credential using the password reset flow.', session);
    return user;
  }

  private async finishCallback(login: GoogleLogin, deadline: Date, update: UpdateFilter<GoogleLogin>, session: ClientSession): Promise<void> {
    const finished = await this.db.collection('google_login_transactions').findOneAndUpdate({
      _id: login._id, purpose: login.purpose, browserDigest: login.browserDigest, status: 'exchanging', ...unexpired(deadline),
    }, update, { session, returnDocument: 'after', projection: { expiresAt: 1 } });
    if (!finished) throw expiredAction();
    this.db.checkCommitTime(session, (now) => {
      if (now >= deadline || now >= finished.expiresAt) throw expiredAction();
    });
  }

  async callback(req: Request): Promise<string> {
    this.assertEnabled();
    await this.limits.take('google-callback-ip', req.ip ?? 'unknown', 60, 600);
    const url = authorizationCallbackUrl(this.settings.googleRedirectUri, req.originalUrl);
    const state = url.searchParams.get('state');
    if (!state || state.length > 128 || url.searchParams.getAll('state').length !== 1) throw expiredAction();
    const bound = await this.browser.get(req);
    const login = await this.db.collection('google_login_transactions').findOneAndUpdate({ digest: { $in: this.keys.digests('google-state', state) }, browserDigest: bound.binding.digest, status: 'pending', ...unexpired(bound.binding.expiresAt) }, { $set: { status: 'exchanging' } }, { returnDocument: 'before' });
    if (!login) throw expiredAction();
    const data = this.keys.open<GoogleState>(login.data, `google:${login._id}`);
    // Reject invalid local state before discovery, code exchange, or UserInfo requests.
    const linkingPrincipal = login.purpose === 'link' ? await this.sessions.require(req) : undefined;
    const initialLogin = login.purpose === 'login' ? await this.loginInteraction(data, bound.binding.digest) : undefined;
    if (linkingPrincipal) {
      if (linkingPrincipal.user._id !== data.userId || linkingPrincipal.session._id !== data.portalSessionId || linkingPrincipal.user.credentialVersion !== data.credentialVersion || linkingPrincipal.user.sessionVersion !== data.sessionVersion) throw expiredAction();
    } else {
      if (!initialLogin) throw expiredAction();
      // A pre-upgrade state omits the RP policy. Recover it before permitting signup.
      if (data.freshness === undefined) {
        const parent = await this.adapter.find('Interaction', data.uid!);
        if (!parent?.params || parent.params.client_id !== initialLogin.interaction.clientId) throw expiredAction();
        data.freshness = googleFreshness(parent.params, initialLogin.interaction.createdAt);
      }
    }
    // The callback has claimed the state and matched any linking session to its owner.
    const recordFailure = (reason: string, session?: ClientSession) => this.audit.record({
      actor: linkingPrincipal?.user._id, action: 'authentication.google_failed', outcome: 'failure',
      metadata: { method: login.purpose, reason },
    }, session);
    let claims: ReturnType<typeof idTokenClaimsForClient>;
    let identity: VerifiedIdentity;
    try {
      const config = await this.configuration();
      const tokens = await oidc.authorizationCodeGrant(config, url, { expectedState: state, expectedNonce: data.nonce, pkceCodeVerifier: data.verifier, idTokenExpected: true });
      claims = idTokenClaimsForClient(tokens, this.settings.get('KSSO_GOOGLE_CLIENT_ID'));
      // The client validates expiry and claim types, but does not bound future iat.
      if (!claims || !Number.isFinite(claims.iat) || claims.iat <= 0
        || claims.iat > Math.floor(Date.now() / 1000) + 30 || !Number.isFinite(claims.exp)) throw new Error();
      const email = emailSchema.safeParse(claims.email);
      if (claims.iss !== GOOGLE_ISSUER || !isOidcSubject(claims.sub) || claims.email_verified !== true || !email.success) {
        throw new ApiError('google_identity_invalid', 'A Google account with a verified email address is required.', 401);
      }
      const profile = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
      identity = { subject: claims.sub, email: email.data, name: profileName(claims.name) || profileName(profile.name) || email.data.slice(0, 100) };
      // Google tokens are used only for this exchange and are never persisted or sent to the browser.
    } catch (error) {
      if (isAuthorizationDenied(error, url)) {
        if (!linkingPrincipal && !data.uid) throw expiredAction();
        await this.db.transaction(async (session) => {
          await recordFailure('access_denied', session);
          await this.finishCallback(login, login.expiresAt, { $set: { status: 'consumed' } }, session);
          return true;
        });
        return linkingPrincipal ? '/account/security' : `/interaction/${encodeURIComponent(data.uid!)}`;
      }
      if (error instanceof ApiError && error.code === 'google_identity_invalid') {
        await recordFailure('identity_claims');
        throw error;
      }
      // After ID Token verification, UserInfo authenticates with the user's access token.
      if (!claims && rejectedClientAuthentication(error)) {
        await recordFailure('google_client_authentication');
        throw googleUnavailable();
      }
      const unavailable = isOidcUnavailable(error) || (error instanceof ApiError && error.code === 'google_unavailable');
      await recordFailure(unavailable ? 'upstream_unavailable' : 'verification_failed');
      if (unavailable) throw googleUnavailable();
      throw new ApiError('google_login_failed', 'Google sign-in could not be verified. Start again.', 401);
    }
    const identityDeadline = new Date(Math.min(login.expiresAt.getTime(), claims.exp * 1000));
    if (login.purpose === 'link') {
      if (!linkingPrincipal) throw expiredAction();
      await this.db.transaction(async (session) => {
        const deadline = await this.browser.callbackDeadline(bound.binding, identityDeadline, session);
        const principal = await this.account.sensitive(linkingPrincipal, session);
        const owner = await this.owner(identity.subject, session);
        const existing = await this.db.collection('external_identities').findOne({ issuer: GOOGLE_ISSUER, userId: principal.user._id }, { session });
        if ((owner && owner.userId !== principal.user._id) || (existing && existing.subject !== identity.subject)) throw linkConflict();
        if (!owner) {
          try {
            await this.db.collection('external_identities').insertOne({ _id: randomUUID(), issuer: GOOGLE_ISSUER, subject: identity.subject, userId: principal.user._id, manifestId: 'google-explicit-link', createdAt: new Date() }, { session });
          } catch (error) {
            if (isDuplicate(error)) throw linkConflict();
            throw error;
          }
          await this.account.factorChanged(principal, 'Google sign-in linked', session);
        }
        await this.audit.record({ actor: principal.user._id, action: 'account.google_linked' }, session);
        await this.finishCallback(login, deadline, { $set: { status: 'consumed' } }, session);
        return true;
      }).catch(async (error: unknown) => {
        if (error instanceof ApiError && localLinkDenials.has(error.code)) await recordFailure(error.code);
        throw error;
      });
      return '/account/security?google=linked';
    }
    const uid = data.uid;
    if (!uid || !initialLogin) throw expiredAction();
    const checkedAt = await this.db.primaryTime();
    if (identityDeadline <= checkedAt) throw expiredAction();
    const verifiedAt = Math.floor(checkedAt.getTime() / 1000);
    const rawUpstreamAuthTime = claims.auth_time;
    const requireUpstreamAuthTime = this.settings.get('KSSO_GOOGLE_REQUIRE_AUTH_TIME');
    let upstreamAuthTime = rawUpstreamAuthTime;
    let proofDeadline: Date;
    try {
      if (rawUpstreamAuthTime !== undefined && (!isAuthenticationTime(rawUpstreamAuthTime) || rawUpstreamAuthTime > verifiedAt + 30)) {
        throw new ApiError('google_login_failed', 'Google sign-in could not be verified. Start again.', 401);
      }
      if (data.freshness && !requireUpstreamAuthTime) {
        // Google OAuth clients in Testing mode or without Google Cloud "Session age claims"
        // either omit `auth_time` or reuse an older Google session (`prompt=none`).
        // After verifying this callback's per-request state, PKCE, nonce, and fresh ID token `iat`,
        // use the verified callback timestamp as the federated proof time and rely on K-SSO's
        // local MFA step-up when stronger assurance is required.
        const staleUpstream =
          upstreamAuthTime === undefined ||
          (data.freshness.loginSince !== undefined && upstreamAuthTime < data.freshness.loginSince - 5);
        if (staleUpstream) {
          upstreamAuthTime = verifiedAt;
        }
      }
      proofDeadline = googleProofDeadline(data.freshness ?? undefined, upstreamAuthTime, identityDeadline, checkedAt);
    } catch (error) {
      await recordFailure('authentication_time');
      throw error;
    }
    // Existing Google identities use the login budgets, not the new-account budget.
    // The transaction below rechecks ownership and creation policy authoritatively.
    const knownIdentity = await this.owner(identity.subject);
    if (!knownIdentity) await this.limits.take('google-signup-ip', req.ip ?? 'unknown', 10, 3600);
    const completion = this.keys.random();
    const finish = (allowCreation: boolean) => this.db.transaction(async (session) => {
      const { interaction, policy, parentId, expiresAt } = await this.loginInteraction(data, bound.binding.digest, session);
      if (parentId !== initialLogin.parentId) throw expiredAction();
      const currentPolicy = await this.db.collection('client_policies').updateOne({ _id: policy._id, status: 'active', version: policy.version }, { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } }, { session });
      if (currentPolicy.modifiedCount !== 1) throw expiredAction();
      const user = await this.loginUser(identity, knownIdentity, allowCreation, session);
      const account = await this.db.collection('users').updateOne({ _id: user._id, status: 'active', credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion }, { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } }, { session });
      if (account.modifiedCount !== 1) throw expiredAction();
      const reserved = await this.db.collection('authentication_transactions').findOneAndUpdate({
        _id: interaction._id, version: interaction.version, stage: 'password',
        browserDigest: bound.binding.digest, ...unexpired(interaction.expiresAt),
      }, { $inc: { version: 1 }, $set: { providerId: parentId } }, { session, returnDocument: 'after' });
      if (!reserved) throw expiredAction();
      const actionDeadline = new Date(Math.min(proofDeadline.getTime(), initialLogin.expiresAt.getTime(), expiresAt.getTime()));
      const deadline = await this.browser.callbackDeadline(bound.binding, actionDeadline, session);
      await this.finishCallback(login, deadline, { $min: { expiresAt: deadline, purgeAt: deadline }, $set: {
        status: 'verified', data: this.keys.seal({
          uid, interactionId: interaction._id, interactionVersion: reserved.version, verifiedAt, upstreamAuthTime,
        } satisfies GoogleCompletion, `google:${login._id}`),
        completionDigest: this.keys.digest('google-completion', completion), userId: user._id, sessionVersion: user.sessionVersion, credentialVersion: user.credentialVersion,
      } }, session);
      return true;
    }).catch(async (error: unknown) => {
      // The account transaction has rolled back. A signup retried after a unique
      // index collision has no final policy outcome yet.
      if (error instanceof ApiError && localLoginDenials.has(error.code)) await recordFailure(error.code);
      throw error;
    });
    try { await finish(true); }
    catch (error) {
      if (!(error instanceof ConcurrentGoogleSignup)) throw error;
      // A competing signup or explicit link may have won a unique index. Re-read
      // the committed owner once. The Google code was exchanged only once.
      await finish(false);
    }
    return `/interaction/${encodeURIComponent(uid)}/google/complete?completion=${encodeURIComponent(completion)}`;
  }

  async consumeCompletion(browserDigest: string, uid: string, completion: string) {
    this.assertEnabled();
    const rows = this.db.collection('google_login_transactions');
    const match = { completionDigest: { $in: this.keys.digests('google-completion', completion) }, browserDigest, purpose: 'login' as const, status: 'verified' as const };
    const login = await rows.findOne({ ...match, ...unexpired() });
    if (!login?.userId) throw expiredAction();
    const data = this.keys.open<GoogleCompletion>(login.data, `google:${login._id}`);
    if (data.uid !== uid || !data.interactionId || data.interactionVersion === undefined) throw expiredAction();
    const claimed = await rows.findOneAndUpdate({ _id: login._id, ...match, ...unexpired(login.expiresAt) },
      { $set: { status: 'consumed' } }, { returnDocument: 'after', projection: { expiresAt: 1 } });
    if (!claimed) throw expiredAction();
    const user = await this.users.active(login.userId);
    if (user.sessionVersion !== login.sessionVersion || user.credentialVersion !== login.credentialVersion) throw expiredAction();
    return { user, interactionId: data.interactionId, interactionVersion: data.interactionVersion,
      expiresAt: new Date(Math.min(login.expiresAt.getTime(), claimed.expiresAt.getTime())),
      verifiedAt: data.verifiedAt, upstreamAuthTime: data.upstreamAuthTime };
  }

  private async hasPassword(userId: string, session?: ClientSession): Promise<boolean> {
    const credential = await this.db.collection('password_credentials').findOne({ userId }, { session, projection: { _id: 0, hash: 1 } });
    return this.passwords.supportsHash(credential?.hash);
  }

  async linked(principal: Principal) {
    const userId = principal.user._id;
    const [link, hasPassword] = await Promise.all([
      this.db.collection('external_identities').findOne({ issuer: GOOGLE_ISSUER, userId }, { projection: { createdAt: 1 } }),
      this.hasPassword(userId),
    ]);
    return { google: { linked: Boolean(link), linkedAt: link?.createdAt }, hasPassword };
  }

  async unlink(principal: Principal): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.account.sensitive(principal, session);
      if (!await this.hasPassword(principal.user._id, session)) throw new ApiError('password_required', 'Set an email/password credential before disconnecting Google.', 409);
      const result = await this.db.collection('external_identities').deleteOne({ issuer: GOOGLE_ISSUER, userId: principal.user._id }, { session });
      if (!result.deletedCount) throw new ApiError('not_found', 'No Google account is linked.', 404);
      await this.account.factorChanged(principal, 'Google sign-in disconnected', session);
      await this.audit.record({ actor: principal.user._id, action: 'account.google_unlinked' }, session);
      return true;
    });
  }
}
