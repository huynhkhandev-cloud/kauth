import { Injectable, Optional } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { errors, type Interaction, type InteractionResults } from 'oidc-provider';
import type { ClientSession } from 'mongodb';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { ProviderService, MFA_ACR, PASSWORD_ACR } from '../oidc/provider.service.js';
import { MongoAdapterService } from '../oidc/mongo-adapter.service.js';
import { authenticationAgeDeadline, isAuthenticationTime } from '../oidc/authentication-age.js';
import { BrowserService, type PreparedBrowser } from '../security/browser.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { SecurityContext } from '../security/security-context.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { CredentialsService } from '../credentials/credentials.service.js';
import { UsersService } from '../users/users.service.js';
import { ClientsService } from '../clients/clients.service.js';
import { TotpService } from '../mfa/totp.service.js';
import { RecoveryCodesService } from '../mfa/recovery-codes.service.js';
import { WebauthnService } from '../mfa/webauthn.service.js';
import type { AuthenticationResponseJSON } from '@simplewebauthn/server';
import { RECOVERY_AMR, SessionsService } from '../portal/sessions.service.js';
import { AuditService, type AuditInput } from '../audit/audit.service.js';
import { Settings } from '../config/settings.js';
import { ApiError, expiredAction, invalidCredentials, isDuplicate } from '../common/errors.js';
import type { AuthenticationTransaction, Assurance, BrowserBinding, ClientPolicy, User } from '../database/entities.js';
import { GoogleService, GOOGLE_AMR, GOOGLE_ACR } from '../federation/google.service.js';
import { googleFreshness, googleProofDeadline } from '../federation/google-freshness.js';
import { OutboxService } from '../mail/mail.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { ENTERPRISE_OIDC_ACR, ENTERPRISE_OIDC_AMR, EnterpriseIdpService } from '../organizations/enterprise-idp.service.js';

interface Context { details: Interaction; transaction: AuthenticationTransaction; binding: BrowserBinding; csrf: string }

@Injectable()
export class InteractionsService {
  constructor(private readonly db: Database, private readonly oidc: ProviderService, private readonly browser: BrowserService, private readonly keys: KeyringService, private readonly security: SecurityContext, private readonly limits: RateLimitService, private readonly credentials: CredentialsService, private readonly users: UsersService, private readonly clients: ClientsService, private readonly totp: TotpService, private readonly recoveryCodes: RecoveryCodesService, private readonly sessions: SessionsService, private readonly audit: AuditService, private readonly settings: Settings, private readonly webauthn: WebauthnService, private readonly google: GoogleService, private readonly outbox: OutboxService, private readonly adapter: MongoAdapterService, @Optional() private readonly quotas?: QuotaService, @Optional() private readonly enterpriseIdp?: EnterpriseIdpService) {}

  async context(uid: string, req: Request, res: Response, mode: 'view' | 'mutation' | 'callback' = 'view'): Promise<Context> {
    let details: Interaction;
    try { details = await this.oidc.provider.interactionDetails(req, res); }
    catch (error) {
      if (error instanceof errors.SessionNotFound) throw expiredAction();
      throw error;
    }
    if (details.uid !== uid) throw expiredAction();
    // Express can mount the provider under a case variant of /oidc. Preserve that spelling
    // for the path-scoped resume cookie, while matching the provider route and UID exactly.
    const resumePath = this.oidc.provider.pathFor('resume', { uid, mountPath: '' });
    const returnTo = details.returnTo;
    if (typeof returnTo !== 'string' || !returnTo.endsWith(resumePath)
      || returnTo.slice(0, -resumePath.length).toLowerCase() !== this.settings.issuer.toLowerCase()) throw expiredAction();
    const browser: PreparedBrowser = mode === 'mutation' ? await this.browser.assertMutation(req) : await this.browser.prepare(req, mode === 'view' ? 'create' : 'existing');
    const clientId = String(details.params.client_id);
    const client = await this.clients.active(clientId);
    const contextHash = createHash('sha256').update(JSON.stringify(details.params)).digest('base64url');
    const digests = this.keys.digests('interaction', uid);
    const live = { uidDigest: { $in: digests }, ...unexpired() };
    const rows = this.db.collection('authentication_transactions');
    let transaction = await rows.findOne(live);
    if (!transaction && mode === 'view' && !details.result) {
      await this.openInteraction(details, digests, browser.binding, client, contextHash);
      transaction = await rows.findOne(live);
    }
    if (!transaction || transaction.stage === 'aborted' || transaction.stage === 'complete' || transaction.stage === 'recovery' || transaction.contextHash !== contextHash || transaction.policyVersion !== client.version || !this.keys.equal(transaction.browserDigest, browser.binding.digest)) throw expiredAction();
    // Older transactions can have a later deadline than their browser binding.
    if (browser.binding.expiresAt < transaction.expiresAt) {
      const deadline = browser.binding.expiresAt;
      transaction = await rows.findOneAndUpdate({
        _id: transaction._id, browserDigest: browser.binding.digest, stage: transaction.stage, version: transaction.version, ...unexpired(deadline),
      }, { $min: { expiresAt: deadline, purgeAt: deadline } }, { returnDocument: 'after' });
      if (!transaction) throw expiredAction();
    }
    if (!transaction.providerId) await this.bindLegacyInteraction(uid, transaction);
    // Concurrent first reads can propose different bindings. Only the winner may set the cookie.
    browser.issueCookie?.(res);
    return { details, transaction, binding: browser.binding, csrf: browser.csrf };
  }

  private async bindLegacyInteraction(uid: string, current: AuthenticationTransaction): Promise<void> {
    await this.db.transaction(async (session) => {
      const parent = await this.db.collection('oidc_objects').findOneAndUpdate({
        kind: 'Interaction', idDigest: { $in: this.keys.digests('oidc:Interaction', uid) }, destroyedAt: { $exists: false },
        $or: [{ interactionTransactionId: { $exists: false } }, { interactionTransactionId: current._id }], ...unexpired(current.expiresAt),
      }, { $set: { interactionTransactionId: current._id } }, { session, projection: { _id: 1 } });
      if (!parent) throw expiredAction();
      const bound = await this.db.collection('authentication_transactions').updateOne({
        _id: current._id, stage: current.stage, version: current.version, ...unexpired(current.expiresAt),
      }, { $set: { providerId: parent._id } }, { session });
      if (!bound.matchedCount) throw expiredAction();
      return true;
    });
  }

  private async openInteraction(details: Interaction, digests: string[], binding: BrowserBinding, client: ClientPolicy, contextHash: string): Promise<void> {
    let existing: User | undefined; let assurance: Assurance | undefined;
    if (details.prompt.name === 'consent' && details.session?.accountId) {
      existing = await this.users.active(details.session.accountId);
      const providerSession = details.session.uid ? await this.oidc.provider.Session.findByUid(details.session.uid) : undefined;
      if (!providerSession?.accountId || providerSession.accountId !== existing._id) throw expiredAction();
      const authTime = providerSession.authTime();
      if (!isAuthenticationTime(authTime)) throw expiredAction();
      assurance = { amr: providerSession.amr ?? [], acr: providerSession.acr ?? PASSWORD_ACR, authTime };
    }
    try {
      await this.db.transaction(async (session) => {
        const rows = this.db.collection('authentication_transactions');
        const retained = await rows.findOne({ uidDigest: { $in: digests } }, { session, projection: { _id: 1 } });
        // Preserve the ID of a pre-upgrade row, including a row awaiting TTL cleanup.
        const id = retained?._id ?? randomUUID();
        // Claim the original provider record once, even when replicas use different active lookup keys.
        const source = await this.db.collection('oidc_objects').findOneAndUpdate({
          kind: 'Interaction', idDigest: { $in: this.keys.digests('oidc:Interaction', details.uid) },
          clientVersion: client.version, destroyedAt: { $exists: false }, interactionTransactionId: { $exists: false }, ...unexpired(),
        }, { $set: { interactionTransactionId: id } }, { session, projection: { expiresAt: 1 } });
        if (!source || retained) return false;
        const now = await this.db.primaryTime(session);
        if (!source.expiresAt) throw expiredAction();
        const expiresAt = new Date(Math.min(
          source.expiresAt.getTime(), binding.expiresAt.getTime(), details.exp === undefined ? Infinity : details.exp * 1000,
          now.getTime() + this.settings.get('KSSO_INTERACTION_TTL_SECONDS') * 1000,
        ));
        if (!(expiresAt > now)) throw expiredAction();
        await rows.insertOne({
          _id: id, providerId: source._id, uidDigest: digests[0], browserDigest: binding.digest, clientId: client.clientId,
          contextHash, stage: existing ? 'consent' : 'password', attempts: 0, version: 1,
          policyVersion: client.version, createdAt: now, expiresAt, purgeAt: expiresAt,
          ...(existing ? { userId: existing._id, credentialVersion: existing.credentialVersion, sessionVersion: existing.sessionVersion, assurance } : {}),
        }, { session });
        return true;
      });
    } catch (error) {
      // A concurrent pre-upgrade writer may have inserted first. The caller rereads live state.
      if (!isDuplicate(error)) throw error;
    }
  }

  async describe(uid: string, req: Request, res: Response): Promise<Record<string, unknown>> {
    await this.limits.take('interaction-context-ip', req.ip ?? 'unknown', 120, 60);
    const context = await this.context(uid, req, res);
    const client = await this.clients.active(context.transaction.clientId);
    const redirectUri = context.details.params.redirect_uri;
    const redirectOrigin = client.ownerId && typeof redirectUri === 'string' ? URL.parse(redirectUri)?.origin : undefined;
    const enterpriseConnections = client.orgId && this.enterpriseIdp
      ? await this.enterpriseIdp.listActiveForOrg(client.orgId)
      : [];
    return { client: { name: client.name, ...(redirectOrigin ? { redirectOrigin } : {}) }, stage: context.transaction.stage, prompt: context.details.prompt.name, scopes: String(context.details.params.scope ?? '').split(' ').filter(Boolean), csrfToken: context.csrf, expiresAt: context.transaction.expiresAt, webauthnEnabled: this.settings.get('KSSO_WEBAUTHN_ENABLED'), methods: { password: true, google: this.google.enabled() }, googleSignupAllowed: this.google.signupAllowed(), enterpriseConnections };
  }

  private async transition(current: AuthenticationTransaction, changes: Partial<AuthenticationTransaction>, session?: ClientSession): Promise<AuthenticationTransaction> {
    const next = await this.db.collection('authentication_transactions').findOneAndUpdate({ _id: current._id, version: current.version, stage: current.stage, ...unexpired(current.expiresAt) }, { $set: changes, $inc: { version: 1 } }, { returnDocument: 'after', session });
    if (!next) throw new ApiError('interaction_conflict', 'Refresh this sign-in page before continuing.', 409);
    return next;
  }

  private async boundInteractionDeadline(context: Context, current: AuthenticationTransaction, session: ClientSession): Promise<Date> {
    if (!current.providerId || current.browserDigest !== context.binding.digest
      || (context.transaction.providerId && context.transaction.providerId !== current.providerId)) throw expiredAction();
    const parent = await this.db.collection('oidc_objects').findOneAndUpdate({
      _id: current.providerId, kind: 'Interaction', idDigest: { $in: this.keys.digests('oidc:Interaction', context.details.uid) },
      interactionTransactionId: current._id, destroyedAt: { $exists: false }, ...unexpired(),
    }, { $inc: { writeVersion: 1 } }, { session, projection: { expiresAt: 1 } });
    if (!parent?.expiresAt) throw expiredAction();
    const deadline = new Date(Math.min(
      context.transaction.expiresAt.getTime(), current.expiresAt.getTime(), parent.expiresAt.getTime(),
      context.details.exp === undefined ? Infinity : context.details.exp * 1000,
    ));
    return this.browser.callbackDeadline(context.binding, deadline, session);
  }

  private async boundTransition(context: Context, changes: Partial<AuthenticationTransaction>, session: ClientSession, current = context.transaction): Promise<AuthenticationTransaction> {
    const next = await this.transition(current, changes, session);
    const deadline = await this.boundInteractionDeadline(context, next, session);
    this.db.checkCommitTime(session, (now) => {
      // A proof or max_age can impose an earlier deadline than the stored interaction.
      if (now >= deadline || now >= current.expiresAt) throw expiredAction();
    });
    return next;
  }

  async boundUser(transaction: AuthenticationTransaction, session?: ClientSession): Promise<User> {
    if (!transaction.userId) throw invalidCredentials();
    const user = await this.users.active(transaction.userId, session);
    if (user.credentialVersion !== transaction.credentialVersion || user.sessionVersion !== transaction.sessionVersion || !this.security.remember(user._id, user.sessionVersion)) throw expiredAction();
    return user;
  }

  private async lockClientPolicy(transaction: AuthenticationTransaction, session: ClientSession) {
    const client = await this.clients.active(transaction.clientId, session);
    if (client.version !== transaction.policyVersion) throw expiredAction();
    const policy = await this.db.collection('client_policies').updateOne({
      _id: client._id, status: 'active', version: client.version,
    }, { $inc: { writeVersion: 1 } }, { session });
    if (policy.modifiedCount !== 1) throw expiredAction();
    return client;
  }

  private async lockUserAndClient(transaction: AuthenticationTransaction, session: ClientSession) {
    const user = await this.boundUser(transaction, session);
    // Make issuance conflict with revocations committed after the snapshot read.
    const account = await this.db.collection('users').updateOne({
      _id: user._id, status: 'active', credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion,
    }, { $inc: { writeVersion: 1 } }, { session });
    if (account.modifiedCount !== 1) throw expiredAction();
    const client = await this.lockClientPolicy(transaction, session);
    return { user, client };
  }

  private async authenticatedTransition(context: Context, changes: Partial<AuthenticationTransaction>, event: AuditInput, current = context.transaction): Promise<AuthenticationTransaction> {
    return this.db.transaction(async (session) => {
      await this.lockUserAndClient({ ...current, ...changes }, session);
      await this.audit.record(event, session);
      return this.boundTransition(context, changes, session, current);
    });
  }

  private secondFactorEvidence(interaction: AuthenticationTransaction, method: 'totp' | 'webauthn' | 'recovery', verifiedAt: Date) {
    const first = interaction.assurance;
    if (!first || !isAuthenticationTime(first.authTime) || first.amr.length !== 1) throw expiredAction();
    const [identityMethod] = first.amr;
    const password = identityMethod === 'pwd' && first.acr === PASSWORD_ACR;
    const google = identityMethod === GOOGLE_AMR && first.acr === GOOGLE_ACR;
    const enterprise = identityMethod === ENTERPRISE_OIDC_AMR && first.acr === ENTERPRISE_OIDC_ACR;
    if ((!password && !google && !enterprise) || (method === 'recovery' && !password)) throw expiredAction();
    const amr = [identityMethod];
    if (method === 'totp') amr.push('otp');
    amr.push(method === 'recovery' ? RECOVERY_AMR : 'mfa');
    const assurance: Assurance = {
      amr, acr: method === 'recovery' ? PASSWORD_ACR : MFA_ACR, authTime: Math.floor(verifiedAt.getTime() / 1000),
    };
    return { firstFactorAuthTime: first.authTime, assurance };
  }

  async password(uid: string, req: Request, res: Response, email: string, password: string): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'password') throw new ApiError('invalid_step', 'Refresh this sign-in page.', 409);
    const { user, verifiedAt } = await this.credentials.verify(email, password, req.ip ?? 'unknown');
    const assurance = { amr: ['pwd'], acr: PASSWORD_ACR, authTime: Math.floor(verifiedAt.getTime() / 1000) };
    return this.verifiedIdentity(context, user, assurance, req, res);
  }

  async googleStart(uid: string, req: Request, res: Response) {
    const context = await this.context(uid, req, res, 'mutation');
    return this.google.startLogin(req, uid, context.transaction, googleFreshness(context.details.params, context.transaction.createdAt));
  }

  async googleComplete(uid: string, req: Request, res: Response, completion: string) {
    const context = await this.context(uid, req, res, 'callback');
    const verified = await this.google.consumeCompletion(context.transaction.browserDigest, uid, completion);
    if (context.transaction._id !== verified.interactionId || context.transaction.version !== verified.interactionVersion || context.transaction.stage !== 'password') throw expiredAction();
    // The one-time Google proof must still be live when the local identity stage commits.
    let expiresAt = new Date(Math.min(verified.expiresAt.getTime(), context.transaction.expiresAt.getTime()));
    const freshness = googleFreshness(context.details.params, context.transaction.createdAt);
    if (freshness) expiresAt = googleProofDeadline(freshness, verified.upstreamAuthTime, expiresAt, await this.db.primaryTime());
    // Older verified completions have no timestamp. The original interaction start
    // is a conservative lower bound for ordinary federated sign-in.
    const authTime = verified.upstreamAuthTime ?? verified.verifiedAt ?? Math.floor(context.transaction.createdAt.getTime() / 1000);
    return this.verifiedIdentity({ ...context, transaction: { ...context.transaction, expiresAt } }, verified.user,
      { amr: [GOOGLE_AMR], acr: GOOGLE_ACR, authTime }, req, res);
  }

  async enterpriseDiscover(uid: string, req: Request, res: Response, email: string) {
    await this.context(uid, req, res, 'mutation');
    if (!this.enterpriseIdp) return { enterpriseSso: false as const };
    return this.enterpriseIdp.discoverForEmail(email);
  }

  async enterpriseStart(uid: string, req: Request, res: Response, selector: { connectionId?: string; email?: string }) {
    const context = await this.context(uid, req, res, 'mutation');
    if (!this.enterpriseIdp) throw new ApiError('enterprise_sso_unavailable', 'Enterprise SSO is not configured.', 503);
    return this.enterpriseIdp.startLogin(req, uid, context.transaction, selector);
  }

  async enterpriseComplete(uid: string, req: Request, res: Response, completion: string) {
    const context = await this.context(uid, req, res, 'callback');
    if (!this.enterpriseIdp) throw new ApiError('enterprise_sso_unavailable', 'Enterprise SSO is not configured.', 503);
    const verified = await this.enterpriseIdp.consumeCompletion(context.transaction.browserDigest, uid, completion);
    if (context.transaction._id !== verified.interactionId || context.transaction.version !== verified.interactionVersion || context.transaction.stage !== 'password') {
      throw expiredAction();
    }
    const expiresAt = new Date(Math.min(verified.expiresAt.getTime(), context.transaction.expiresAt.getTime()));
    const authTime = verified.upstreamAuthTime ?? verified.verifiedAt ?? Math.floor(context.transaction.createdAt.getTime() / 1000);
    return this.verifiedIdentity(
      { ...context, transaction: { ...context.transaction, expiresAt } },
      verified.user,
      { amr: [ENTERPRISE_OIDC_AMR], acr: ENTERPRISE_OIDC_ACR, authTime },
      req,
      res,
    );
  }

  private async verifiedIdentity(context: Context, user: User, assurance: Assurance, req: Request, res: Response): Promise<Record<string, unknown>> {
    const existingFactor = await this.totp.active(user._id);
    // Disabling the verifier must not disable an account's enrolled MFA policy.
    const hasWebauthn = Boolean(await this.db.collection('webauthn_credentials').findOne({ userId: user._id }));
    const requireMfa = await this.oidc.mfaRequired(context.transaction.clientId, user._id) || String(context.details.params.acr_values ?? '').split(' ').includes(MFA_ACR);
    // Enrolled factors are always honored, even for a low-assurance client.
    const stage = existingFactor || hasWebauthn ? 'mfa' : requireMfa ? 'enroll' : 'consent';
    const transaction = await this.authenticatedTransition(context, { userId: user._id, credentialVersion: user.credentialVersion, sessionVersion: user.sessionVersion, stage, attempts: 0, assurance }, { actor: user._id, target: context.transaction.clientId, action: assurance.amr.includes('pwd') ? 'authentication.password_verified' : 'authentication.google_verified' });
    return this.next({ ...context, transaction }, req, res);
  }

  async enroll(uid: string, req: Request, res: Response) {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'enroll') throw new ApiError('invalid_step', 'Authenticator enrollment is not available.', 409);
    const user = await this.boundUser(context.transaction);
    await this.limits.take('totp-enrollment', user._id, 5, 600);
    return this.db.transaction(async (session) => {
      const { user: current } = await this.lockUserAndClient(context.transaction, session);
      const enrollment = await this.totp.enroll(current, context.transaction._id, session);
      // Commit the pending factor only if this enrollment stage is still current.
      await this.boundTransition(context, { stage: 'enroll' }, session);
      return enrollment;
    });
  }

  private async reserveAttempt(context: Context): Promise<AuthenticationTransaction> {
    if (context.transaction.attempts >= 5) { await this.transition(context.transaction, { stage: 'aborted' }); throw expiredAction(); }
    return this.transition(context.transaction, { attempts: context.transaction.attempts + 1 });
  }

  async verifyTotp(uid: string, req: Request, res: Response, code: string, factorId?: string): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    const requiredStage = factorId ? 'enroll' : 'mfa';
    if (context.transaction.stage !== requiredStage) throw new ApiError('invalid_step', 'Refresh this sign-in page.', 409);
    const user = await this.boundUser(context.transaction);
    await this.limits.take('factor-account', user._id, 30, 900);
    const reserved = await this.reserveAttempt(context);
    let codes: string[] | undefined;
    let transaction: AuthenticationTransaction;
    try {
      if (factorId) {
        const confirmed = await this.db.transaction(async (session) => {
          const active = await this.boundUser(reserved, session);
          if (active.recoveryEnrollmentRequiresPassword && !reserved.assurance?.amr.includes('pwd')) throw expiredAction();
          const verifiedAt = await this.totp.confirm(user._id, factorId, reserved._id, code, false, session);
          if (!verifiedAt) throw invalidCredentials();
          const evidence = this.secondFactorEvidence(reserved, 'totp', verifiedAt);
          const enrolled = await this.db.collection('users').updateOne({
            _id: user._id, status: 'active', credentialVersion: active.credentialVersion, sessionVersion: active.sessionVersion,
          }, {
            $inc: { writeVersion: 1 },
            $set: { requireMfaEnrollment: false },
            $unset: { recoveryEnrollmentRequiresPassword: '' },
          }, { session });
          if (enrolled.modifiedCount !== 1) throw expiredAction();
          await this.lockClientPolicy(reserved, session);
          await this.outbox.notify(active.email, 'K-SSO authenticator enrolled', 'An authenticator was enrolled and recovery codes were generated for your account. Contact your administrator immediately if you did not make this change.', session);
          const recoveryCodes = await this.recoveryCodes.replace(user._id, session);
          await this.audit.record({ actor: user._id, action: 'authentication.mfa_verified', metadata: { method: 'totp' } }, session);
          const next = await this.boundTransition(context, { stage: 'consent', ...evidence }, session, reserved);
          return { recoveryCodes, transaction: next };
        });
        codes = confirmed.recoveryCodes;
        transaction = confirmed.transaction;
      } else {
        const verifiedAt = await this.totp.verify(user._id, code);
        const evidence = this.secondFactorEvidence(reserved, 'totp', verifiedAt);
        transaction = await this.authenticatedTransition(context, { stage: 'consent', ...evidence }, { actor: user._id, action: 'authentication.mfa_verified', metadata: { method: 'totp' } }, reserved);
      }
    } catch (error) { await this.audit.record({ actor: user._id, action: 'authentication.mfa_failed', outcome: 'failure' }); throw error; }
    await this.boundUser(transaction);
    // One-time recovery codes must be acknowledged by the UI before submitting consent.
    if (codes) return { stage: 'consent', recoveryCodes: codes };
    return this.next({ ...context, transaction }, req, res);
  }

  async webauthnOptions(uid: string, req: Request, res: Response) {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'mfa') throw new ApiError('invalid_step', 'Security key verification is unavailable at this sign-in step.', 409);
    const user = await this.boundUser(context.transaction);
    await this.limits.take('webauthn-challenge', user._id, 10, 600);
    return this.db.transaction(async (session) => {
      const { user: owner } = await this.lockUserAndClient(context.transaction, session);
      // Issuing another challenge must not invalidate a proof already in progress.
      const current = await this.db.collection('authentication_transactions').findOneAndUpdate({
        _id: context.transaction._id, stage: 'mfa', version: context.transaction.version,
        browserDigest: context.binding.digest, ...unexpired(context.transaction.expiresAt),
      }, { $inc: { writeVersion: 1 } }, { session, returnDocument: 'after' });
      if (!current) throw expiredAction();
      const deadline = await this.boundInteractionDeadline(context, current, session);
      return this.webauthn.authenticationOptions(owner, current._id, session, deadline);
    });
  }

  async verifyWebauthn(uid: string, req: Request, res: Response, challengeToken: string, response: AuthenticationResponseJSON): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'mfa') throw new ApiError('invalid_step', 'Security key verification is unavailable at this sign-in step.', 409);
    const user = await this.boundUser(context.transaction);
    await this.limits.take('factor-account', user._id, 30, 900);
    const reserved = await this.reserveAttempt(context);
    let verifiedAt: Date;
    try { verifiedAt = await this.webauthn.authenticate(user, reserved._id, challengeToken, response); }
    catch (error) { await this.audit.record({ actor: user._id, action: 'authentication.mfa_failed', outcome: 'failure' }); throw error; }
    const evidence = this.secondFactorEvidence(reserved, 'webauthn', verifiedAt);
    const transaction = await this.authenticatedTransition(context, { stage: 'consent', ...evidence }, { actor: user._id, action: 'authentication.mfa_verified', metadata: { method: 'webauthn' } }, reserved);
    return this.next({ ...context, transaction }, req, res);
  }

  async recovery(uid: string, req: Request, res: Response, code: string): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'mfa') throw new ApiError('invalid_step', 'Recovery is not available at this step.', 409);
    if (!context.transaction.assurance?.amr.includes('pwd')) throw new ApiError('password_required', 'Recovery codes require your local account password. Restart using email/password.', 403);
    const user = await this.boundUser(context.transaction); const reserved = await this.reserveAttempt(context);
    await this.limits.take('factor-account', user._id, 30, 900);
    const result = await this.db.transaction(async (session) => {
      const usedAt = await this.recoveryCodes.consume(user._id, code, session);
      const evidence = this.secondFactorEvidence(reserved, 'recovery', usedAt);
      const { user: current } = await this.lockUserAndClient(reserved, session);
      await this.outbox.notify(current.email, 'K-SSO recovery code used', 'A recovery code was used to open a restricted recovery session for your account. Contact your administrator immediately if this was not you.', session);
      const issued = await this.sessions.create(current, evidence.assurance, reserved.browserDigest, req.get('user-agent') ?? '', session, { kind: 'recovery' });
      const deadline = await this.boundInteractionDeadline(context, reserved, session);
      const updated = await this.db.collection('authentication_transactions').findOneAndUpdate({
        _id: reserved._id, version: reserved.version, stage: 'mfa', providerId: reserved.providerId,
        browserDigest: context.binding.digest, ...unexpired(deadline),
      }, { $set: { stage: 'recovery', ...evidence }, $inc: { version: 1 } }, { session, projection: { expiresAt: 1 } });
      if (!updated) throw expiredAction();
      this.db.checkCommitTime(session, (now) => {
        if (now >= deadline || now >= updated.expiresAt) throw expiredAction();
      });
      return issued;
    }).catch(async (error: unknown) => {
      // Record rejection after rollback; neither the code nor request content belongs in audit.
      await this.audit.record({ actor: user._id, action: 'authentication.recovery_failed', outcome: 'failure' });
      throw error;
    });
    this.sessions.issueCookie(res, result);
    return { stage: 'recovery', redirectTo: '/account/recovery' };
  }

  private async next(context: Context, req: Request, res: Response): Promise<Record<string, unknown>> {
    if (context.transaction.stage !== 'consent') return { stage: context.transaction.stage };
    const policy = await this.clients.active(context.transaction.clientId);
    const prompts = String(context.details.params.prompt ?? '').split(' ');
    if (policy.consent === 'trusted' && !prompts.includes('consent')) return this.finish(context, req, res);
    return { stage: 'consent' };
  }

  async consent(uid: string, req: Request, res: Response, approve: boolean): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    if (context.transaction.stage !== 'consent') throw new ApiError('invalid_step', 'Authentication must finish first.', 409);
    return approve ? this.finish(context, req, res) : this.cancel(context, req, res, 'consent_denied');
  }

  private async finish(context: Context, req: Request, res: Response): Promise<Record<string, unknown>> {
    const assurance = context.transaction.assurance;
    if (!assurance || !isAuthenticationTime(assurance.authTime) || context.transaction.stage !== 'consent') throw expiredAction();
    const ageDeadline = authenticationAgeDeadline(context.details.params.max_age, assurance.authTime);
    const expiresAt = new Date(Math.min(context.transaction.expiresAt.getTime(), ageDeadline));
    const provider = this.oidc.provider;
    const completed = await this.db.transaction((session) => this.adapter.withGrantTransaction(session, async () => {
      if (ageDeadline < context.transaction.expiresAt.getTime() && (await this.db.primaryTime(session)).getTime() >= ageDeadline) {
        throw new ApiError('reauthentication_required', 'Your sign-in has expired. Return to the application and start a new sign-in.', 403);
      }
      const { user, client } = await this.lockUserAndClient(context.transaction, session);
      const requireMfa = await this.oidc.mfaRequired(client.clientId, user._id, session) || String(context.details.params.acr_values ?? '').split(' ').includes(MFA_ACR);
      if (requireMfa && (!assurance.amr.includes('mfa') || assurance.acr !== MFA_ACR)) throw new ApiError('mfa_required', 'Multi-factor authentication is required.', 403);

      // Authoritative organization membership & app-assignment check (docs/18 offboarding guarantee)
      if (client.orgId && !(await this.clients.hasOrgClientAccess(client, user._id, session))) {
        await this.audit.record(
          {
            actor: user._id,
            orgId: client.orgId,
            target: client.clientId,
            action: 'authentication.org_access_denied',
            outcome: 'failure',
            metadata: { clientId: client.clientId, orgId: client.orgId, reason: 'org_membership_or_assignment' },
          },
          session,
        );
        await this.boundTransition(context, { stage: 'aborted' }, session, { ...context.transaction, expiresAt });
        return { deniedByOrgAccess: true as const, deniedByQuota: false as const, grantId: '', accountId: user._id };
      }

      // MAU quota admission for non-portal personal/org apps (docs/20 & docs/24).
      const isPortalClient = client.clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID');
      if (!isPortalClient && this.quotas && (client.ownerId || client.orgId)) {
        try {
          const admission = await this.quotas.recordMauAdmission({
            ownerType: client.orgId ? 'org' : 'user',
            ownerId: client.orgId ?? client.ownerId!,
            displayName: client.name,
            clientId: client.clientId,
            userId: user._id,
            session,
          });
          if (!admission.admitted) {
            await this.boundTransition(context, { stage: 'aborted' }, session, { ...context.transaction, expiresAt });
            return { deniedByOrgAccess: false as const, deniedByQuota: true as const, grantId: '', accountId: user._id };
          }
        } catch {
          // Never block authentication if billing/quota telemetry is temporarily degraded (docs/20).
        }
      }

      // Recreate the provider object on every transaction retry. Its Grant adapter
      // reads and writes join this transaction without changing the provider API.
      const existingGrant = context.details.grantId ? await provider.Grant.find(context.details.grantId) : undefined;
      if (context.details.grantId && !existingGrant) throw expiredAction();
      // The provider looked up the grant for the browser's preceding SSO account.
      // A fresh login can authenticate another user to the same client.
      const originalAccount = context.details.session?.accountId;
      const switching = context.details.prompt.name === 'login' && originalAccount !== undefined && originalAccount !== user._id;
      if (existingGrant && (existingGrant.accountId !== (switching ? originalAccount : user._id) || existingGrant.clientId !== client.clientId)) throw expiredAction();
      const grant = existingGrant && !switching ? existingGrant : new provider.Grant({ accountId: user._id, clientId: client.clientId });
      const scopes = String(context.details.params.scope ?? '').split(' ').filter(Boolean);
      if (scopes.some((scope) => !client.scopes.includes(scope))) throw expiredAction();
      grant.addOIDCScope(scopes.join(' '));
      const claims = context.details.prompt.details.missingOIDCClaims;
      if (Array.isArray(claims)) grant.addOIDCClaims(claims.filter((claim): claim is string => typeof claim === 'string' && ['sub', 'name', 'email', 'email_verified', 'amr', 'acr', 'auth_time', 'sid'].includes(claim)));
      const grantId = await grant.save();
      await this.audit.record({ actor: user._id, ...(client.orgId ? { orgId: client.orgId } : {}), target: client.clientId, action: 'authentication.completed', metadata: { clientId: client.clientId, ...(client.orgId ? { orgId: client.orgId } : {}) } }, session);
      // Check the interaction's original deadline and version after grant/audit
      // work; failure also rolls back newly approved scopes on an existing grant.
      await this.boundTransition(context, { stage: 'complete' }, session, { ...context.transaction, expiresAt });
      return { deniedByOrgAccess: false as const, deniedByQuota: false as const, grantId, accountId: user._id };
    }));
    if (completed.deniedByOrgAccess) {
      return this.resume(context, req, res, {
        error: 'access_denied',
        error_description: 'Your organization membership or application access is no longer active.',
      });
    }
    if (completed.deniedByQuota) {
      return this.resume(context, req, res, {
        error: 'access_denied',
        error_description: 'This application is temporarily unable to issue authorization grants. Contact the application administrator.',
      });
    }
    const result = { consent: { grantId: completed.grantId }, ...(context.details.prompt.name === 'login' ? { login: { accountId: completed.accountId, amr: assurance.amr, acr: assurance.acr, ts: assurance.authTime, remember: false } } : {}) };
    return this.resume(context, req, res, result);
  }

  async abort(uid: string, req: Request, res: Response): Promise<Record<string, unknown>> {
    const context = await this.context(uid, req, res, 'mutation');
    return this.cancel(context, req, res, 'user_cancelled');
  }

  private async cancel(context: Context, req: Request, res: Response, reason: 'consent_denied' | 'user_cancelled'): Promise<Record<string, unknown>> {
    await this.db.transaction(async (session) => {
      await this.audit.record({
        actor: context.transaction.userId, target: context.transaction.clientId,
        action: 'authentication.cancelled', outcome: 'failure',
        metadata: { reason },
      }, session);
      await this.boundTransition(context, { stage: 'aborted' }, session);
      return true;
    });
    return this.resume(context, req, res, { error: 'access_denied', error_description: 'The sign-in request was cancelled.' });
  }

  private async resume(context: Context, req: Request, res: Response, result: InteractionResults) {
    // interactionResult reads the provider row again after the decision has committed.
    const redirectTo = await this.oidc.provider.interactionResult(req, res, result, { mergeWithLastSubmission: !('error' in result) });
    if (redirectTo !== context.details.returnTo) throw expiredAction();
    return { redirectTo };
  }
}
