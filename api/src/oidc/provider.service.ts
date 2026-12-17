import { Injectable, type OnModuleInit } from '@nestjs/common';
import Provider, { errors, interactionPolicy, type Configuration, type KoaContextWithOIDC } from 'oidc-provider';
import type { ClientSession } from 'mongodb';
import { ApiError } from '../common/errors.js';
import { Settings } from '../config/settings.js';
import { KeyringService } from '../security/keyring.service.js';
import { SecurityContext } from '../security/security-context.js';
import { MongoAdapterService } from './mongo-adapter.service.js';
import { authenticationAgeDeadline, isAuthenticationTime } from './authentication-age.js';
import { UsersService } from '../users/users.service.js';
import { hasVerifiedEmail } from '../users/email-verification.js';
import { ClientsService } from '../clients/clients.service.js';
import { AuditService } from '../audit/audit.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { MetricsService } from '../health/metrics.service.js';
import { Database } from '../database/database.service.js';
import { assertMigrated } from '../database/migrations.js';
import { ManagedSigningKey } from './signing-key.js';
import { assertRuntimeAvailable } from '../database/restore-state.js';
import { assertAuthorizationRequest, assertTokenRequest, configureProtocolHttp } from './protocol-http.js';

export const PASSWORD_ACR = 'urn:k-sso:acr:password';
export const MFA_ACR = 'urn:k-sso:acr:mfa';
const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

@Injectable()
export class ProviderService implements OnModuleInit {
  provider!: Provider;
  constructor(private readonly settings: Settings, private readonly keys: KeyringService, private readonly adapter: MongoAdapterService, private readonly users: UsersService, private readonly clients: ClientsService, private readonly audit: AuditService, private readonly limits: RateLimitService, private readonly db: Database, private readonly security: SecurityContext, private readonly metrics: MetricsService) {}

  async mfaRequired(clientId: string, userId?: string, session?: ClientSession): Promise<boolean> {
    const policy = await this.clients.active(clientId, session);
    if (policy.requireMfa) return true;
    if (!userId) return false;
    if ((await this.users.active(userId, session)).requireMfaEnrollment) return true;
    if ((await this.users.roles(userId, session)).some((role) => role !== 'user')) return true;
    // Apply enrolled-factor policy to SSO and final consent as well as fresh login.
    // The WebAuthn feature switch controls ceremony availability, not this policy.
    if (await this.db.collection('mfa_factors').findOne({ userId, type: 'totp', status: 'active' }, { session })) return true;
    return Boolean(await this.db.collection('webauthn_credentials').findOne({ userId }, { session }));
  }

  async onModuleInit(): Promise<void> {
    await assertMigrated(this.db.connection.db!);
    await assertRuntimeAvailable(this.db.connection.db!);
    await this.clients.assertPortalConfiguration();
    const policy = interactionPolicy.base();
    const loginChecks = policy.get('login')!.checks;
    // The standard check uses the current Node process clock and skips a resumed login.
    loginChecks.remove('max_age');
    loginChecks.add(new interactionPolicy.Check('max_age', 'Recent authentication is required.', 'login_required', async (ctx) => {
      const { params, session } = ctx.oidc;
      if (params?.max_age === undefined) return false;
      if (!session?.accountId) return true;
      if (Number(params.max_age) === 0 && !ctx.oidc.result?.login) return true;
      const deadline = authenticationAgeDeadline(params.max_age, session.authTime());
      return deadline <= (await this.db.primaryTime()).getTime();
    }));
    loginChecks.add(new interactionPolicy.Check('ksso_assurance', 'The application requires stronger authentication.', 'login_required', async (ctx) => {
      const { session, client, params } = ctx.oidc;
      if (!session?.accountId) return false;
      const authTime = session.authTime();
      if (!isAuthenticationTime(authTime)) return true;
      if (!client) throw new errors.InvalidRequest('The authorization client is missing.');
      const requested = String(params?.acr_values ?? '').split(' ').includes(MFA_ACR);
      if (client.clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID')) {
        // An explicit portal MFA request needs a login completed in this interaction.
        // Ordinary portal sign-in can reuse a recent K-SSO session.
        if (requested && !ctx.oidc.result?.login) return true;
        const deadline = authenticationAgeDeadline(this.settings.get('KSSO_STEP_UP_MAX_AGE_SECONDS'), authTime);
        if (deadline <= (await this.db.primaryTime()).getTime()) return true;
      }
      const requireMfa = await this.mfaRequired(client.clientId, session.accountId);
      return (requireMfa || requested) && (!session.amr?.includes('mfa') || session.acr !== MFA_ACR);
    }));
    const configuration: Configuration = {
      adapter: this.adapter.factory(),
      jwks: { keys: this.keys.signingKeys.map((key) => new ManagedSigningKey(key, this.keys.activeSigningKid)) },
      responseTypes: ['code'], subjectTypes: ['public'], scopes: ['openid', 'profile', 'email', 'offline_access'],
      allowOmittingSingleRegisteredRedirectUri: false,
      enableHttpPostMethods: false,
      acrValues: [PASSWORD_ACR, MFA_ACR, 'urn:k-sso:acr:federated'], clientAuthMethods: ['client_secret_basic', 'client_secret_post'],
      // Merely listing amr/acr as supported does not include them in an ID Token.
      // Every openid flow carries the assurance captured by the provider source,
      // including refresh; account profile claims never manufacture these values.
      claims: { openid: ['sub', 'amr', 'acr', 'auth_time'], profile: ['name'], email: ['email', 'email_verified'], sid: null },
      conformIdTokenClaims: false,
      pkce: { required: () => true },
      // Validators run even when nonce is absent, after core client/redirect checks.
      extraParams: { nonce: (ctx) => assertAuthorizationRequest(ctx, this.clients) },
      cookies: {
        keys: this.keys.cookieKeys,
        names: { session: this.settings.cookie('sso', false), interaction: this.settings.cookie('interaction', false), resume: this.settings.cookie('resume', false) },
        long: { httpOnly: true, secure: this.settings.secure, sameSite: 'lax' },
        short: { httpOnly: true, secure: this.settings.secure, sameSite: 'lax' },
      },
      interactions: { policy, url: (_ctx, interaction) => `${this.settings.origin}/interaction/${interaction.uid}` },
      routes: { authorization: '/auth', token: '/token', userinfo: '/me', jwks: '/jwks', revocation: '/token/revocation', introspection: '/token/introspection', end_session: '/session/end' },
      features: {
        externalSigningSupport: { enabled: true, ack: 'experimental-01' },
        devInteractions: { enabled: false }, registration: { enabled: false },
        registrationManagement: { enabled: false },
        clientCredentials: { enabled: false }, deviceFlow: { enabled: false },
        // These defaults can change independently of this application's supported protocol profile.
        dPoP: { enabled: false }, pushedAuthorizationRequests: { enabled: false },
        resourceIndicators: { enabled: false }, requestObjects: { enabled: false },
        jwtResponseModes: { enabled: false }, jwtIntrospection: { enabled: false },
        jwtUserinfo: { enabled: false }, backchannelLogout: { enabled: false },
        userinfo: { enabled: true }, claimsParameter: { enabled: false },
        introspection: { enabled: true, allowedPolicy: (_ctx, client, token) => client.clientId === token.clientId },
        revocation: { enabled: true, allowedPolicy: (_ctx, client, token) => client.clientId === token.clientId },
        rpInitiatedLogout: {
          enabled: true,
          logoutSource: (ctx, form) => { ctx.type = 'html'; ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Sign out</title><body><main><h1>Sign out of K-SSO?</h1>${form}<button form="op.logoutForm" name="logout" value="yes" type="submit">Sign out of K-SSO</button><button form="op.logoutForm" type="submit">Stay signed in to K-SSO</button></main></body></html>`; },
          postLogoutSuccessSource: (ctx) => { ctx.type = 'html'; ctx.body = '<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign-out request complete</title><body><p>Your sign-out request is complete.</p></body></html>'; },
        },
      },
      clientBasedCORS: () => false,
      enabledJWA: { idTokenSigningAlgValues: ['RS256'] },
      ttl: {
        AuthorizationCode: this.settings.get('KSSO_CODE_TTL_SECONDS'),
        AccessToken: this.settings.get('KSSO_ACCESS_TOKEN_TTL_SECONDS'),
        IdToken: this.settings.get('KSSO_ID_TOKEN_TTL_SECONDS'),
        Interaction: this.settings.get('KSSO_INTERACTION_TTL_SECONDS'),
        Session: this.settings.get('KSSO_SESSION_ABSOLUTE_SECONDS'),
        Grant: this.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS'),
        RefreshToken: (_ctx, token) => {
          const issuedAt = token.iiat;
          if (typeof issuedAt !== 'number' || !Number.isFinite(issuedAt) || issuedAt <= 0) throw new errors.InvalidGrant('The refresh token issuance time is invalid.');
          const remaining = issuedAt + this.settings.get('KSSO_REFRESH_ABSOLUTE_SECONDS') - Math.floor(Date.now() / 1000);
          if (remaining <= 0) throw new errors.InvalidGrant('The refresh token absolute lifetime has expired.');
          return Math.min(this.settings.get('KSSO_REFRESH_IDLE_SECONDS'), remaining);
        },
      },
      rotateRefreshToken: true,
      loadExistingGrant: async (ctx) => {
        const { client, provider, result, session } = ctx.oidc;
        const approved = result?.consent?.grantId;
        const id = approved ?? (client && session?.grantIdFor(client.clientId));
        if (!id) return undefined;
        const grant = await provider.Grant.find(id);
        if (approved && !grant) throw new errors.AccessDenied('The interaction approval has expired or changed.');
        if (grant && client) {
          let policy;
          try {
            policy = await this.clients.active(client.clientId);
          } catch (error) {
            if (error instanceof ApiError) {
              throw new errors.InvalidClient('The application client is no longer active.');
            }
            throw error;
          }
          if (policy.orgId && (!grant.accountId || !(await this.clients.hasOrgClientAccess(policy, grant.accountId)))) {
            if (approved) throw new errors.AccessDenied('Organization membership or application access is no longer active.');
            return undefined;
          }
        }
        return grant;
      },
      issueRefreshToken: async (ctx, client, source) => {
        const policy = await this.clients.active(client.clientId);
        if (policy.orgId && (!source.accountId || !(await this.clients.hasOrgClientAccess(policy, source.accountId)))) return false;
        return client.grantTypeAllowed('refresh_token') && policy.consent === 'explicit'
          && policy.scopes.includes('offline_access') && source.scopes.has('offline_access')
          && ctx.oidc.grant?.getOIDCScopeFiltered(['offline_access']) === 'offline_access';
      },
      findAccount: async (ctx, accountId) => {
        assertTokenRequest(ctx);
        const user = await this.users.active(accountId);
        if (!this.security.remember(user._id, user.sessionVersion)) throw new errors.LoginRequired('Authentication changed.');
        const clientId = ctx.oidc.client?.clientId;
        if (clientId) {
          let policy;
          try {
            policy = await this.clients.active(clientId);
          } catch (error) {
            if (error instanceof ApiError) {
              if (ctx.oidc.route === 'token') {
                throw new errors.InvalidClient('The application client is no longer active.');
              }
              throw new errors.AccessDenied('The application client is no longer active.');
            }
            throw error;
          }
          if (policy.orgId && !(await this.clients.hasOrgClientAccess(policy, user._id))) {
            if (ctx.oidc.route === 'token') {
              throw new errors.InvalidGrant('Organization membership or application access is no longer active.');
            }
            throw new errors.AccessDenied('Organization membership or application access is no longer active.');
          }
        }
        return {
          accountId: user._id,
          claims: (_use, scope) => {
            const subject = { sub: user.subject };
            // Both ID Token and UserInfo include granted profile and email claims.
            const scopes = new Set(scope.split(' '));
            return {
              ...subject,
              ...(scopes.has('email') && { email: user.email, email_verified: hasVerifiedEmail(user) }),
              ...(scopes.has('profile') && { name: user.name }),
            };
          },
        };
      },
      renderError: (ctx, output) => { ctx.type = 'html'; ctx.body = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Sign-in error</title><body><h1>Sign-in could not be completed</h1><p>${escapeHtml(String(output.error ?? 'invalid_request'))}</p><p>Return to your application and start again.</p></body></html>`; },
    };
    this.provider = new Provider(this.settings.issuer, configuration);
    // Express validates forwarding/host headers before this callback; Koa only sees the normalized values.
    this.provider.proxy = true;
    configureProtocolHttp(this.provider, { audit: this.audit, limits: this.limits, metrics: this.metrics });
  }

  async assertContext(ctx: KoaContextWithOIDC): Promise<void> {
    const accountId = ctx.oidc.session?.accountId;
    if (accountId) await this.users.active(accountId);
  }
}
