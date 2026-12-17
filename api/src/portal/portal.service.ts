import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import * as oidc from 'openid-client';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import { KeyringService } from '../security/keyring.service.js';
import { BrowserService } from '../security/browser.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { UsersService } from '../users/users.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { RECOVERY_AMR, SessionsService, type Principal } from './sessions.service.js';
import { ProviderService, MFA_ACR, PASSWORD_ACR } from '../oidc/provider.service.js';
import { authenticationAgeDeadline, isAuthenticationTime } from '../oidc/authentication-age.js';
import { authorizationCallbackUrl, fetchOidc, idTokenClaimsForClient, isAuthorizationDenied, isOidcSubject, isOidcUnavailable, rejectedClientAuthentication } from '../oidc/client.js';
import { RevocationService } from '../oidc/revocation.service.js';
import { AuditService } from '../audit/audit.service.js';
import { effectivePermissions } from '../authorization/access.guard.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { ApiError, expiredAction } from '../common/errors.js';
import { GOOGLE_AMR, GOOGLE_ACR } from '../federation/google.service.js';

const returnPaths = { account: '/account', notifications: '/account/notifications', billing: '/account/billing', orgs: '/orgs', wallet: '/account/wallet', applications: '/account/applications', security: '/account/security', internal: '/internal', internalBilling: '/internal/billing', internalSettings: '/internal/settings/general', internalClients: '/internal/clients', mcpAuthorize: '/account/mcp/authorize' } as const;
interface LoginData { nonce: string; verifier: string; startedAt: number; previousSessionId?: string; sessionVersion?: number; credentialVersion?: number; clientSaveId?: string; mcpRequestId?: string }

@Injectable()
export class PortalService {
  private readonly client: oidc.Configuration;

  constructor(private readonly settings: Settings, private readonly db: Database, private readonly keys: KeyringService, private readonly browser: BrowserService, private readonly limits: RateLimitService, private readonly users: UsersService, private readonly sessions: SessionsService, private readonly provider: ProviderService, private readonly revocations: RevocationService, private readonly audit: AuditService, private readonly authorization: AuthorizationService) {
    const issuer = settings.issuer;
    this.client = new oidc.Configuration({
      issuer, authorization_endpoint: `${issuer}/auth`, token_endpoint: `${issuer}/token`,
      userinfo_endpoint: `${issuer}/me`, jwks_uri: `${issuer}/jwks`, end_session_endpoint: `${issuer}/session/end`,
      response_types_supported: ['code'], authorization_response_iss_parameter_supported: true,
      id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_basic'],
      code_challenge_methods_supported: ['S256'],
    }, settings.get('KSSO_PORTAL_CLIENT_ID'), {
      client_secret: keys.portalSecret, id_token_signed_response_alg: 'RS256', require_auth_time: true,
    }, oidc.ClientSecretBasic(keys.portalSecret));
    this.client.timeout = 10;
    this.client[oidc.customFetch] = fetchOidc;
    oidc.enableNonRepudiationChecks(this.client);
    if (!settings.secure) oidc.allowInsecureRequests(this.client);
  }

  async start(req: Request, res: Response, destination: keyof typeof returnPaths, stepUp: boolean, clientSaveId?: string, mcpRequestId?: string, forceLogin = false): Promise<string> {
    if (clientSaveId && (!stepUp || (destination !== 'applications' && destination !== 'internalClients'))) throw new ApiError('invalid_input', 'An application save requires verification on the applications page.');
    if (mcpRequestId && destination !== 'mcpAuthorize') throw new ApiError('invalid_input', 'Invalid MCP authorization return destination.');
    await this.limits.take('portal-start-ip', req.ip ?? 'unknown', 30, 60);
    const principal = stepUp ? await this.sessions.require(req) : undefined;
    const bound = await this.browser.get(req, res, 'create');
    const state = this.keys.random(); const nonce = this.keys.random(); const verifier = oidc.randomPKCECodeVerifier(); const id = randomUUID();
    const now = await this.db.primaryTime();
    const data: LoginData = { nonce, verifier, clientSaveId, mcpRequestId, startedAt: Math.floor(now.getTime() / 1000), ...(principal ? { previousSessionId: principal.session._id, sessionVersion: principal.user.sessionVersion, credentialVersion: principal.user.credentialVersion } : {}) };
    const expiresAt = new Date(Math.min(now.getTime() + 600000, bound.binding.expiresAt.getTime()));
    if (!(expiresAt > now)) throw expiredAction();
    await this.db.collection('portal_login_transactions').insertOne({ _id: id, digest: this.keys.digest('portal-state', state), browserDigest: bound.binding.digest, data: this.keys.seal(data, `portal-login:${id}`), returnPath: returnPaths[destination], expectedUserId: principal?.user._id, stepUp, expiresAt, purgeAt: expiresAt });
    // Personal application saves require fresh K-SSO MFA. Google can establish
    // identity in that interaction, followed by a new local factor verification.
    const personalSave = clientSaveId && destination === 'applications' && principal?.roles.every((role) => role === 'user');
    return oidc.buildAuthorizationUrl(this.client, {
      redirect_uri: this.settings.portalRedirectUri, response_type: 'code', scope: 'openid profile email',
      state, nonce, code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
      ...(stepUp && { acr_values: MFA_ACR }),
      ...(((stepUp && !personalSave) || forceLogin) && { prompt: 'login', max_age: '0' }),
    }).href;
  }

  async callback(req: Request, res: Response): Promise<string> {
    await this.limits.take('portal-callback-ip', req.ip ?? 'unknown', 60, 60);
    const url = authorizationCallbackUrl(this.settings.portalRedirectUri, req.originalUrl);
    const state = url.searchParams.get('state');
    if (!state || state.length > 128 || url.searchParams.getAll('state').length !== 1) throw expiredAction();
    const bound = await this.browser.get(req);
    const login = await this.db.collection('portal_login_transactions').findOneAndUpdate({ digest: { $in: this.keys.digests('portal-state', state) }, browserDigest: bound.binding.digest, consumedAt: { $exists: false }, ...unexpired(bound.binding.expiresAt) }, { $currentDate: { consumedAt: true } }, { returnDocument: 'after' });
    if (!login?.consumedAt) throw expiredAction();
    // In-flight logins created before route renames used /admin or /account/orgs.
    const returnPath =
      login.returnPath === '/admin'
        ? returnPaths.internal
        : login.returnPath === '/account/orgs'
          ? returnPaths.orgs
          : login.returnPath;
    if (!Object.values(returnPaths).some((path) => path === returnPath)) throw expiredAction();
    const data = this.keys.open<LoginData>(login.data, `portal-login:${login._id}`);
    const priorSession = login.stepUp ? await this.stepUpSession(req, data.previousSessionId, bound.binding.digest) : undefined;
    const maxAge = login.stepUp ? this.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS') : undefined;
    let tokens: Awaited<ReturnType<typeof oidc.authorizationCodeGrant>>;
    let claims: ReturnType<typeof idTokenClaimsForClient>;
    try {
      tokens = await oidc.authorizationCodeGrant(this.client, url, { expectedState: state, expectedNonce: data.nonce, pkceCodeVerifier: data.verifier, idTokenExpected: true, maxAge });
      claims = idTokenClaimsForClient(tokens, this.settings.get('KSSO_PORTAL_CLIENT_ID'));
    } catch (error) {
      if (isAuthorizationDenied(error, url)) {
        await this.audit.record({ action: 'portal.callback_failed', outcome: 'failure', metadata: { reason: 'access_denied' } });
        return login.stepUp ? returnPath : '/login';
      }
      return this.rejectCallback(error, 'code_exchange');
    }
    const latestAcceptedTime = Math.floor(Date.now() / 1000) + 30;
    // The client validates expiry and claim types, but does not bound future iat.
    if (!claims || !isOidcSubject(claims.sub)
      || !Number.isFinite(claims.iat) || claims.iat <= 0 || claims.iat > latestAcceptedTime
      || !Number.isFinite(claims.exp)
      || !isAuthenticationTime(claims.auth_time) || claims.auth_time > latestAcceptedTime
      || !Array.isArray(claims.amr) || !claims.amr.every((value) => typeof value === 'string')
      || claims.amr.includes(RECOVERY_AMR)
      || (!claims.amr.includes('pwd') && !claims.amr.includes(GOOGLE_AMR))) {
      await this.audit.record({ action: 'portal.callback_failed', outcome: 'failure', metadata: { reason: 'identity_claims' } });
      throw expiredAction();
    }
    const authTime = claims.auth_time;
    const identityDeadline = new Date(Math.min(login.expiresAt.getTime(), claims.exp * 1000));
    const mfaDeadline = login.stepUp ? new Date(authenticationAgeDeadline(maxAge, authTime)) : undefined;
    const amr = claims.amr as string[]; const acr = typeof claims.acr === 'string' ? claims.acr : amr.includes('pwd') ? PASSWORD_ACR : GOOGLE_ACR;
    if (login.stepUp && (authTime < data.startedAt - 5 || acr !== MFA_ACR || !amr.includes('mfa'))) throw new ApiError('step_up_required', 'Complete fresh multi-factor authentication.', 403);
    try { await oidc.fetchUserInfo(this.client, tokens.access_token, claims.sub); }
    catch (error) { return this.rejectCallback(error, 'userinfo'); }
    const user = await this.users.findBySubject(claims.sub);
    if (!user || user.status !== 'active' || !hasVerifiedEmail(user) || (login.expectedUserId && user._id !== login.expectedUserId)) throw expiredAction();
    // Consult the authoritative token record as well as cryptographic ID Token checks.
    const access = await this.provider.provider.AccessToken.find(tokens.access_token);
    if (!access || access.accountId !== user._id || access.clientId !== this.settings.get('KSSO_PORTAL_CLIENT_ID') || !access.grantId) throw expiredAction();
    const result = await this.db.transaction(async (session) => {
      const current = await this.users.active(user._id, session);
      if (current.sessionVersion !== user.sessionVersion || current.credentialVersion !== user.credentialVersion || (login.stepUp && (data.sessionVersion !== current.sessionVersion || data.credentialVersion !== current.credentialVersion))) throw expiredAction();
      // Writing the account serializes session creation with suspension/revocation.
      const account = await this.db.collection('users').updateOne({ _id: user._id, status: 'active', sessionVersion: user.sessionVersion, credentialVersion: user.credentialVersion }, { $inc: { writeVersion: 1 }, $currentDate: { updatedAt: true } }, { session });
      if (account.modifiedCount !== 1) throw expiredAction();
      const issued = await this.sessions.create(current, { amr, acr, authTime }, bound.binding.digest, req.get('user-agent') ?? '', session, {
        tokens, sid: typeof claims.sid === 'string' ? claims.sid : undefined, grantIds: [access.grantId!],
      });
      await this.audit.record({ actor: user._id, action: login.stepUp ? 'portal.step_up_completed' : 'portal.signed_in' }, session);
      let actionDeadline = identityDeadline;
      if (priorSession) {
        const roles = await this.users.roles(current._id, session);
        const predecessor = {
          _id: priorSession._id, digest: priorSession.digest, userId: current._id, browserDigest: bound.binding.digest,
          sessionVersion: current.sessionVersion, credentialVersion: current.credentialVersion,
          ...this.sessions.live(roles, 'full'),
        };
        const stored = await this.db.collection('portal_sessions').findOneAndUpdate(predecessor,
          { $currentDate: { revokedAt: true } }, { session, returnDocument: 'before' });
        if (!stored) throw expiredAction();
        await this.sessions.authorityDeadline(stored, current, roles, session);
        // Replacing a session does not renew its last activity.
        actionDeadline = new Date(Math.min(identityDeadline.getTime(), this.sessions.idleExpiry(stored, roles).getTime()));
      }
      // The state claim stays consumed even if the deadline passes while creating the session.
      const deadline = await this.browser.callbackDeadline(bound.binding, actionDeadline, session);
      const completed = await this.db.collection('portal_login_transactions').findOneAndUpdate({
        _id: login._id, browserDigest: bound.binding.digest, consumedAt: login.consumedAt, completedAt: { $exists: false }, ...unexpired(deadline),
      }, { $currentDate: { completedAt: true } }, { session, returnDocument: 'after', projection: { expiresAt: 1 } });
      if (!completed) throw expiredAction();
      this.db.checkCommitTime(session, (now) => {
        if (now >= deadline || now >= completed.expiresAt) throw expiredAction();
        if (mfaDeadline && now >= mfaDeadline) throw new ApiError('step_up_required', 'Complete fresh multi-factor authentication.', 403);
      });
      return issued;
    });
    this.sessions.issueCookie(res, result);
    if (returnPath === returnPaths.mcpAuthorize && data.mcpRequestId) {
      return `${returnPath}?request_id=${encodeURIComponent(data.mcpRequestId)}`;
    }
    return login.stepUp && data.clientSaveId ? `${returnPath}#client-save=${encodeURIComponent(data.clientSaveId)}` : returnPath;
  }

  private async stepUpSession(req: Request, sessionId: string | undefined, browserDigest: string) {
    const cookie = this.browser.cookie(req, 'portal');
    if (!sessionId || !cookie || cookie.length > 128) throw expiredAction();
    const session = await this.db.collection('portal_sessions').findOne({
      _id: sessionId, browserDigest, digest: { $in: this.keys.digests('portal', cookie) }, revokedAt: { $exists: false },
    }, { projection: { _id: 1, digest: 1 } });
    if (!session) throw expiredAction();
    return { _id: session._id, digest: session.digest };
  }

  private async rejectCallback(error: unknown, stage: 'code_exchange' | 'userinfo'): Promise<never> {
    const unavailable = isOidcUnavailable(error);
    const clientRejected = stage === 'code_exchange' && rejectedClientAuthentication(error);
    const reason = clientRejected ? 'portal_client_authentication' : unavailable ? 'upstream_unavailable' : stage;
    await this.audit.record({ action: 'portal.callback_failed', outcome: 'failure', metadata: { reason } });
    if (unavailable || clientRejected) throw new ApiError('unavailable', 'Sign-in is temporarily unavailable. Start a new sign-in and try again.', 503);
    if (stage === 'userinfo') throw expiredAction();
    throw new ApiError('login_failed', 'Sign-in could not be completed. Start again.', 401);
  }

  async describe(req: Request, principal: Principal) {
    const browser = await this.browser.get(req);
    return { user: this.users.publicProfile(principal.user), roles: principal.roles, permissions: principal.session.kind === 'recovery' ? [] : effectivePermissions(principal.roles), assurance: { amr: principal.session.amr, acr: principal.session.acr, authTime: principal.session.authTime }, kind: principal.session.kind, csrfToken: browser.csrf, expiresAt: this.sessions.absoluteExpiry(principal.session, principal.roles) };
  }

  async logout(principal: Principal, res: Response, scope: 'portal' | 'all'): Promise<void> {
    await this.db.transaction(async (session) => {
      const current = await this.authorization.lock(principal, session, { recovery: scope === 'portal' });
      if (scope === 'all') await this.revocations.account(current.user._id, 'user_logout_all', session);
      else {
        await this.db.collection('portal_sessions').updateOne({ _id: current.session._id }, { $currentDate: { revokedAt: true } }, { session });
        for (const grantId of current.session.grantIds) await this.revocations.grant(grantId, 'portal_logout', session, current.user._id);
      }
      await this.audit.record({ actor: current.user._id, action: 'portal.signed_out', metadata: { reason: scope } }, session);
      return true;
    });
    this.browser.clearCookie(res, 'portal');
  }
}
