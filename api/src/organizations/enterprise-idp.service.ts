import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request } from 'express';
import type { ClientSession } from 'mongodb';
import * as oidc from 'openid-client';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { QuotaService } from '../billing/quota.service.js';
import { ApiError, expiredAction, isDuplicate } from '../common/errors.js';
import { emailSchema, normalizeEmail, unpairedSurrogate } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import { unexpired } from '../database/deadline.js';
import type {
  AuthenticationTransaction,
  EnterpriseIdpTransaction,
  OrgIdentityConnection,
  User,
} from '../database/entities.js';
import { authorizationCallbackUrl, fetchOidc, idTokenClaimsForClient, isAuthorizationDenied, isOidcSubject, isOidcUnavailable } from '../oidc/client.js';
import { isAuthenticationTime } from '../oidc/authentication-age.js';
import type { Principal } from '../portal/sessions.service.js';
import { BrowserService } from '../security/browser.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { UsersService } from '../users/users.service.js';
import { idpConnectionInputSchema, OrganizationsService } from './organizations.service.js';

export const ENTERPRISE_OIDC_AMR = 'urn:k-sso:amr:enterprise_oidc';
export const ENTERPRISE_OIDC_ACR = 'urn:k-sso:acr:federated';

type IdpConfigPayload = z.infer<typeof idpConnectionInputSchema>;

interface EnterpriseTxState {
  nonce: string;
  verifier: string;
  actorUserId?: string;
  uid?: string;
  interactionId?: string;
  interactionVersion?: number;
}

interface EnterpriseCompletion {
  uid: string;
  interactionId: string;
  interactionVersion: number;
  orgId: string;
  connectionId: string;
  verifiedAt: number;
  upstreamAuthTime?: number;
}

function profileName(value: unknown): string {
  if (typeof value !== 'string' || unpairedSurrogate.test(value)) return '';
  return value.trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/u, '').trimEnd();
}

const idpUnavailable = () => new ApiError('enterprise_idp_unavailable', 'The organization identity provider is temporarily unavailable. Start again.', 503);

@Injectable()
export class EnterpriseIdpService {
  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly browser: BrowserService,
    private readonly limits: RateLimitService,
    private readonly users: UsersService,
    private readonly audit: AuditService,
    private readonly orgs: OrganizationsService,
    private readonly quotas: QuotaService,
  ) {}

  private async discoverOidcConfig(cfg: IdpConfigPayload): Promise<oidc.Configuration> {
    if (cfg.protocol !== 'oidc' || !cfg.clientId || !cfg.clientSecret || !cfg.issuer.startsWith('https://')) {
      throw new ApiError('invalid_idp_config', 'OIDC enterprise connection requires HTTPS issuer, clientId, and clientSecret.', 400);
    }
    const issuerUrl = URL.parse(cfg.issuer);
    if (!issuerUrl || issuerUrl.protocol !== 'https:' || issuerUrl.username || issuerUrl.password || issuerUrl.href.includes('#')) {
      throw new ApiError('invalid_idp_config', 'Enterprise IdP issuer must be a clean HTTPS URL.', 400);
    }
    try {
      const config = await oidc.discovery(
        issuerUrl,
        cfg.clientId,
        { client_secret: cfg.clientSecret, id_token_signed_response_alg: 'RS256' },
        oidc.ClientSecretPost(cfg.clientSecret),
        { timeout: 10, execute: [oidc.enableNonRepudiationChecks], [oidc.customFetch]: fetchOidc },
      );
      const metadata = config.serverMetadata();
      for (const field of ['authorization_endpoint', 'token_endpoint', 'jwks_uri'] as const) {
        const endpoint = metadata[field];
        const url = typeof endpoint === 'string' ? URL.parse(endpoint) : null;
        if (!url || url.protocol !== 'https:' || url.username || url.password || url.href.includes('#')) {
          throw idpUnavailable();
        }
      }
      return config;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw idpUnavailable();
    }
  }

  /** Discover whether an email address belongs to an organization with a verified domain and active IdP. */
  async discoverForEmail(email: string) {
    const normalized = normalizeEmail(email);
    const domain = normalized.split('@')[1]?.toLowerCase();
    if (!domain) return { enterpriseSso: false as const };
    const verifiedDomain = await this.db.collection('org_domains').findOne({
      domainNormalized: domain,
      status: 'verified',
    });
    if (!verifiedDomain) return { enterpriseSso: false as const };
    const [org, connection] = await Promise.all([
      this.db.collection('organizations').findOne({ _id: verifiedDomain.orgId, status: 'active' }),
      this.db.collection('org_identity_connections').findOne({
        orgId: verifiedDomain.orgId,
        status: 'active',
        activeConfig: { $exists: true },
      }),
    ]);
    if (!org || !connection) return { enterpriseSso: false as const };
    return {
      enterpriseSso: true as const,
      orgId: org._id,
      orgName: org.name,
      connectionId: connection._id,
      connectionName: connection.name,
      protocol: connection.protocol,
    };
  }

  async listActiveForOrg(orgId: string) {
    const rows = await this.db.collection('org_identity_connections').find(
      { orgId, status: 'active', activeConfig: { $exists: true } },
      { projection: { _id: 1, name: 1, protocol: 1 } },
    ).toArray();
    return rows.map((c) => ({ id: c._id, name: c.name, protocol: c.protocol }));
  }

  /**
   * Initiate a real OIDC test login against the connection's draft configuration.
   * Only completion of this callback verifies `draftVersion` for activation (docs/18).
   */
  async startDraftVerification(req: Request, principal: Principal, orgId: string, connectionId: string) {
    await this.limits.take('enterprise-idp-start-ip', req.ip ?? 'unknown', 30, 600);
    const bound = await this.browser.assertMutation(req);
    await this.orgs.requireMembership(orgId, principal.user._id, ['owner']);
    const conn = await this.db.collection('org_identity_connections').findOne({ _id: connectionId, orgId });
    if (!conn) throw new ApiError('not_found', 'Identity provider connection not found.', 404);
    const draft = this.keys.open<IdpConfigPayload>(conn.draftConfig, `idp:${orgId}:${conn._id}`);
    if (draft.protocol !== 'oidc') {
      throw new ApiError('saml_verification_unsupported', 'SAML SP assertion verification requires a configured SAML ACS pilot flow.', 501);
    }

    const oidcConfig = await this.discoverOidcConfig(draft);
    const rawState = this.keys.random();
    const id = randomUUID();
    const nonce = this.keys.random();
    const verifier = oidc.randomPKCECodeVerifier();
    const redirectTo = oidc.buildAuthorizationUrl(oidcConfig, {
      redirect_uri: this.settings.enterpriseIdpRedirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      state: rawState,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      prompt: 'login',
    }).href;

    const now = await this.db.primaryTime();
    const expiresAt = new Date(Math.min(now.getTime() + 600_000, bound.binding.expiresAt.getTime(), principal.session.expiresAt.getTime()));
    if (!(expiresAt > now)) throw expiredAction();

    const tx: EnterpriseIdpTransaction = {
      _id: id,
      orgId,
      connectionId: conn._id,
      connectionVersion: conn.version,
      draftVersion: conn.draftVersion ?? 1,
      digest: this.keys.digest('enterprise-idp-state', rawState),
      browserDigest: principal.session.browserDigest,
      purpose: 'verify_draft',
      status: 'pending',
      data: this.keys.seal({ nonce, verifier, actorUserId: principal.user._id } satisfies EnterpriseTxState, `enterprise-idp:${id}`),
      userId: principal.user._id,
      credentialVersion: principal.user.credentialVersion,
      sessionVersion: principal.user.sessionVersion,
      expiresAt,
      purgeAt: expiresAt,
      createdAt: now,
    };
    await this.db.collection('enterprise_idp_transactions').insertOne(tx);
    await this.audit.record({
      actor: principal.user._id,
      orgId,
      target: conn._id,
      action: 'org.idp_verification_started',
      metadata: { orgId, connectionId: conn._id, version: tx.draftVersion },
    });
    return { status: 'test_login_required', redirectTo, draftVersion: tx.draftVersion };
  }

  /** Initiate enterprise IdP login for an active OIDC interaction using the connection's `activeConfig`. */
  async startLogin(
    req: Request,
    uid: string,
    interaction: AuthenticationTransaction,
    selector: { connectionId?: string; email?: string },
  ) {
    if (interaction.stage !== 'password') throw new ApiError('invalid_step', 'Start a new sign-in request.', 409);
    await this.limits.take('enterprise-idp-start-ip', req.ip ?? 'unknown', 30, 600);

    let connectionId = selector.connectionId;
    if (!connectionId && selector.email) {
      const discovered = await this.discoverForEmail(selector.email);
      if (!discovered.enterpriseSso) {
        throw new ApiError('enterprise_sso_unavailable', 'No active enterprise identity provider is configured for this email domain.', 404);
      }
      connectionId = discovered.connectionId;
    }
    if (!connectionId) throw new ApiError('invalid_input', 'Provide connectionId or email to start enterprise sign-in.', 400);

    const conn = await this.db.collection('org_identity_connections').findOne({
      _id: connectionId,
      status: 'active',
      activeConfig: { $exists: true },
    });
    if (!conn || !conn.activeConfig) {
      throw new ApiError('enterprise_sso_unavailable', 'This enterprise identity provider is not active.', 404);
    }
    const org = await this.db.collection('organizations').findOne({ _id: conn.orgId, status: 'active' });
    if (!org) throw new ApiError('enterprise_sso_unavailable', 'The organization is not active.', 403);

    // If the OIDC interaction is for an org client, prevent cross-org IdP routing mismatch
    const client = await this.db.collection('client_policies').findOne({ clientId: interaction.clientId, status: 'active' });
    if (client?.orgId && client.orgId !== conn.orgId) {
      throw new ApiError('forbidden', 'This enterprise identity provider does not belong to the application organization.', 403);
    }

    const activeCfg = this.keys.open<IdpConfigPayload>(conn.activeConfig, `idp:${conn.orgId}:${conn._id}`);
    if (activeCfg.protocol !== 'oidc') {
      throw new ApiError('enterprise_sso_unavailable', 'Only active OIDC enterprise connections are supported for browser sign-in.', 501);
    }

    const oidcConfig = await this.discoverOidcConfig(activeCfg);
    const rawState = this.keys.random();
    const id = randomUUID();
    const nonce = this.keys.random();
    const verifier = oidc.randomPKCECodeVerifier();
    const redirectTo = oidc.buildAuthorizationUrl(oidcConfig, {
      redirect_uri: this.settings.enterpriseIdpRedirectUri,
      scope: 'openid email profile',
      response_type: 'code',
      state: rawState,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      ...(selector.email ? { login_hint: selector.email.trim() } : {}),
    }).href;

    const now = await this.db.primaryTime();
    const expiresAt = new Date(Math.min(now.getTime() + 600_000, interaction.expiresAt.getTime()));
    if (!(expiresAt > now)) throw expiredAction();

    const tx: EnterpriseIdpTransaction = {
      _id: id,
      orgId: conn.orgId,
      connectionId: conn._id,
      connectionVersion: conn.version,
      draftVersion: conn.activeConfigVersion ?? conn.draftVersion ?? 1,
      digest: this.keys.digest('enterprise-idp-state', rawState),
      browserDigest: interaction.browserDigest,
      purpose: 'login',
      status: 'pending',
      data: this.keys.seal(
        { nonce, verifier, uid, interactionId: interaction._id, interactionVersion: interaction.version } satisfies EnterpriseTxState,
        `enterprise-idp:${id}`,
      ),
      expiresAt,
      purgeAt: expiresAt,
      createdAt: now,
    };
    await this.db.collection('enterprise_idp_transactions').insertOne(tx);
    return { redirectTo };
  }

  /** Handle OIDC callback from a customer's enterprise IdP for both draft verification and member login. */
  async callback(req: Request): Promise<string> {
    await this.limits.take('enterprise-idp-callback-ip', req.ip ?? 'unknown', 60, 600);
    const url = authorizationCallbackUrl(this.settings.enterpriseIdpRedirectUri, req.originalUrl);
    const state = url.searchParams.get('state');
    if (!state || state.length > 128 || url.searchParams.getAll('state').length !== 1) throw expiredAction();
    const bound = await this.browser.get(req);

    const tx = await this.db.collection('enterprise_idp_transactions').findOneAndUpdate(
      {
        digest: { $in: this.keys.digests('enterprise-idp-state', state) },
        browserDigest: bound.binding.digest,
        status: 'pending',
        ...unexpired(bound.binding.expiresAt),
      },
      { $set: { status: 'exchanging' } },
      { returnDocument: 'before' },
    );
    if (!tx) throw expiredAction();
    const stateData = this.keys.open<EnterpriseTxState>(tx.data, `enterprise-idp:${tx._id}`);

    const conn = await this.db.collection('org_identity_connections').findOne({ _id: tx.connectionId, orgId: tx.orgId });
    if (!conn) throw expiredAction();

    const sealedCfg = tx.purpose === 'verify_draft' ? conn.draftConfig : conn.activeConfig;
    if (!sealedCfg || (tx.purpose === 'login' && conn.status !== 'active')) throw expiredAction();
    const cfg = this.keys.open<IdpConfigPayload>(sealedCfg, `idp:${conn.orgId}:${conn._id}`);

    let claims: ReturnType<typeof idTokenClaimsForClient>;
    let verifiedEmail: string;
    let verifiedName: string;
    try {
      const oidcConfig = await this.discoverOidcConfig(cfg);
      const tokens = await oidc.authorizationCodeGrant(oidcConfig, url, {
        expectedState: state,
        expectedNonce: stateData.nonce,
        pkceCodeVerifier: stateData.verifier,
        idTokenExpected: true,
      });
      claims = idTokenClaimsForClient(tokens, cfg.clientId!);
      if (
        !claims
        || !Number.isFinite(claims.iat)
        || claims.iat <= 0
        || claims.iat > Math.floor(Date.now() / 1000) + 30
        || !Number.isFinite(claims.exp)
      ) {
        throw new Error('Invalid ID Token timestamps.');
      }
      const parsedEmail = emailSchema.safeParse(claims.email);
      const expectedIssuer = cfg.issuer.replace(/\/+$/, '');
      const actualIssuer = typeof claims.iss === 'string' ? claims.iss.replace(/\/+$/, '') : '';
      if (actualIssuer !== expectedIssuer || !isOidcSubject(claims.sub) || !parsedEmail.success) {
        throw new ApiError('enterprise_identity_invalid', 'Enterprise identity provider returned invalid identity claims.', 401);
      }
      if (claims.email_verified === false) {
        throw new ApiError('enterprise_identity_invalid', 'Enterprise identity provider account email must be verified.', 401);
      }
      verifiedEmail = parsedEmail.data;
      verifiedName = profileName(claims.name) || verifiedEmail.split('@')[0]!;
    } catch (error) {
      if (isAuthorizationDenied(error, url)) {
        await this.db.collection('enterprise_idp_transactions').updateOne({ _id: tx._id }, { $set: { status: 'consumed' } });
        return tx.purpose === 'verify_draft'
          ? `/orgs/${encodeURIComponent(tx.orgId)}/sso?idpError=access_denied`
          : `/interaction/${encodeURIComponent(stateData.uid ?? '')}`;
      }
      await this.audit.record({
        actor: tx.userId ?? 'enterprise:idp',
        orgId: tx.orgId,
        target: tx.connectionId,
        action: 'org.idp_callback_failed',
        outcome: 'failure',
        metadata: { orgId: tx.orgId, connectionId: tx.connectionId, reason: isOidcUnavailable(error) ? 'upstream_unavailable' : 'verification_failed' },
      });
      if (error instanceof ApiError) throw error;
      if (isOidcUnavailable(error)) throw idpUnavailable();
      throw new ApiError('enterprise_login_failed', 'Enterprise identity verification failed. Start again.', 401);
    }

    const now = await this.db.primaryTime();

    // Branch 1: Complete draft verification test login (unlocks activateIdpConnection for this exact draftVersion!)
    if (tx.purpose === 'verify_draft') {
      await this.db.transaction(async (session) => {
        const currentConn = await this.db.collection('org_identity_connections').findOne(
          { _id: tx.connectionId, orgId: tx.orgId },
          { session },
        );
        if (!currentConn || (currentConn.draftVersion ?? 1) !== tx.draftVersion) {
          throw new ApiError('version_conflict', 'The IdP draft changed while verification was in progress. Restart verification.', 409);
        }
        const nextStatus: OrgIdentityConnection['status'] = currentConn.status === 'active' ? 'active' : 'verified';
        await this.db.collection('org_identity_connections').updateOne(
          { _id: currentConn._id, version: currentConn.version },
          {
            $set: {
              status: nextStatus,
              verifiedAt: now,
              verifiedDraftVersion: tx.draftVersion,
              lastTestSubject: claims!.sub,
              updatedAt: now,
            },
            $inc: { version: 1 },
          },
          { session },
        );
        await this.db.collection('enterprise_idp_transactions').updateOne(
          { _id: tx._id, status: 'exchanging' },
          { $set: { status: 'consumed' } },
          { session },
        );
        await this.audit.record(
          {
            actor: tx.userId ?? 'enterprise:idp',
            orgId: tx.orgId,
            target: currentConn._id,
            action: 'org.idp_verified',
            metadata: { orgId: tx.orgId, connectionId: currentConn._id, version: tx.draftVersion },
          },
          session,
        );
        return true;
      });
      return `/orgs/${encodeURIComponent(tx.orgId)}/sso?idpVerified=${encodeURIComponent(tx.connectionId)}`;
    }

    // Branch 2: Complete member SSO login for active OIDC interaction
    if (!stateData.uid || !stateData.interactionId || stateData.interactionVersion === undefined) throw expiredAction();
    const completion = this.keys.random();
    const issuerKey = `${conn.orgId}:${cfg.issuer.replace(/\/+$/, '')}`;
    const verifiedAt = Math.floor(now.getTime() / 1000);
    const upstreamAuthTime = isAuthenticationTime(claims.auth_time) ? claims.auth_time : undefined;

    await this.db.transaction(async (session) => {
      const interaction = await this.db.collection('authentication_transactions').findOne(
        {
          _id: stateData.interactionId,
          version: stateData.interactionVersion,
          stage: 'password',
          uidDigest: { $in: this.keys.digests('interaction', stateData.uid!) },
          browserDigest: bound.binding.digest,
          ...unexpired(),
        },
        { session },
      );
      if (!interaction) throw expiredAction();

      const user = await this.resolveEnterpriseUser({
        orgId: tx.orgId,
        connectionId: tx.connectionId,
        issuerKey,
        subject: claims!.sub,
        email: verifiedEmail,
        name: verifiedName,
        now,
        session,
      });

      const reserved = await this.db.collection('authentication_transactions').findOneAndUpdate(
        {
          _id: interaction._id,
          version: interaction.version,
          stage: 'password',
          browserDigest: bound.binding.digest,
          ...unexpired(interaction.expiresAt),
        },
        { $inc: { version: 1 } },
        { session, returnDocument: 'after' },
      );
      if (!reserved) throw expiredAction();

      const deadline = new Date(Math.min(tx.expiresAt.getTime(), interaction.expiresAt.getTime(), claims!.exp * 1000));
      if (!(deadline > now)) throw expiredAction();

      await this.db.collection('enterprise_idp_transactions').updateOne(
        { _id: tx._id, status: 'exchanging' },
        {
          $set: {
            status: 'verified',
            completionDigest: this.keys.digest('enterprise-idp-completion', completion),
            userId: user._id,
            credentialVersion: user.credentialVersion,
            sessionVersion: user.sessionVersion,
            data: this.keys.seal(
              {
                uid: stateData.uid!,
                interactionId: interaction._id,
                interactionVersion: reserved.version,
                orgId: tx.orgId,
                connectionId: tx.connectionId,
                verifiedAt,
                ...(upstreamAuthTime !== undefined ? { upstreamAuthTime } : {}),
              } satisfies EnterpriseCompletion,
              `enterprise-idp:${tx._id}`,
            ),
          },
          $min: { expiresAt: deadline, purgeAt: deadline },
        },
        { session },
      );
      return true;
    });

    return `/interaction/${encodeURIComponent(stateData.uid)}/enterprise/complete?completion=${encodeURIComponent(completion)}`;
  }

  private async resolveEnterpriseUser(params: {
    orgId: string;
    connectionId: string;
    issuerKey: string;
    subject: string;
    email: string;
    name: string;
    now: Date;
    session: ClientSession;
  }): Promise<User> {
    const { orgId, connectionId, issuerKey, subject, email, name, now, session } = params;
    const emailNormalized = normalizeEmail(email);
    const emailDomain = emailNormalized.split('@')[1]?.toLowerCase() ?? '';
    const verifiedDomain = await this.db.collection('org_domains').findOne(
      { orgId, domainNormalized: emailDomain, status: 'verified' },
      { session },
    );

    // 1. Existing explicit external identity link for this org connection + subject
    const existingLink = await this.db.collection('external_identities').findOne(
      { issuer: issuerKey, subject },
      { session },
    );
    if (existingLink) {
      const user = await this.users.active(existingLink.userId, session);
      const membership = await this.db.collection('org_memberships').findOne(
        { orgId, userId: user._id, status: 'active' },
        { session },
      );
      if (!membership) {
        throw new ApiError('org_membership_inactive', 'Your organization membership is not active.', 403);
      }
      return user;
    }

    // 2. Email matches an existing K-SSO user: require prior membership in this org (never hijack unrelated account!)
    const existingUser = await this.db.collection('users').findOne({ emailNormalized }, { session });
    if (existingUser) {
      const activeUser = await this.users.active(existingUser._id, session);
      const membership = await this.db.collection('org_memberships').findOne(
        { orgId, userId: activeUser._id, status: 'active' },
        { session },
      );
      if (!membership || !verifiedDomain) {
        throw new ApiError('enterprise_link_required', 'An existing account uses this email. Accept an organization invitation or link your identity first.', 409);
      }
      try {
        await this.db.collection('external_identities').insertOne(
          {
            _id: randomUUID(),
            issuer: issuerKey,
            subject,
            userId: activeUser._id,
            manifestId: `enterprise-idp:${connectionId}`,
            createdAt: now,
          },
          { session },
        );
      } catch (error) {
        if (!isDuplicate(error)) throw error;
      }
      return activeUser;
    }

    // 3. New user: only allowed if verified org domain explicitly enabled JIT provisioning
    if (!verifiedDomain?.jitEnabled) {
      throw new ApiError('jit_disabled', 'Your organization requires an invitation or SCIM provisioning before signing in.', 403);
    }
    const org = await this.db.collection('organizations').findOne({ _id: orgId, status: 'active' }, { session });
    if (!org) throw new ApiError('forbidden', 'Organization is not active.', 403);

    await this.quotas.assertAndConsumeSlot({
      ownerType: 'org',
      ownerId: orgId,
      displayName: org.name,
      bucket: 'org.members',
      operationKey: `org:jit:${orgId}:${emailNormalized}`,
      canPurchase: false,
      session,
    });

    const createdUser = await this.users.create(
      { email, name, roles: ['user'], actor: `enterprise-idp:${connectionId}` },
      session,
    );
    await this.db.collection('external_identities').insertOne(
      {
        _id: randomUUID(),
        issuer: issuerKey,
        subject,
        userId: createdUser._id,
        manifestId: `enterprise-idp:${connectionId}`,
        createdAt: now,
      },
      { session },
    );
    await this.db.collection('org_memberships').insertOne(
      {
        _id: randomUUID(),
        orgId,
        userId: createdUser._id,
        role: verifiedDomain.defaultRole,
        status: 'active',
        assignedClientIds: [],
        version: 1,
        createdAt: now,
        updatedAt: now,
      },
      { session },
    );
    await this.audit.record(
      {
        actor: createdUser._id,
        orgId,
        target: createdUser._id,
        action: 'org.jit_member_provisioned',
        metadata: { orgId, connectionId, role: verifiedDomain.defaultRole },
      },
      session,
    );
    return createdUser;
  }

  async consumeCompletion(browserDigest: string, uid: string, completion: string) {
    const rows = this.db.collection('enterprise_idp_transactions');
    const match = {
      completionDigest: { $in: this.keys.digests('enterprise-idp-completion', completion) },
      browserDigest,
      purpose: 'login' as const,
      status: 'verified' as const,
    };
    const tx = await rows.findOne({ ...match, ...unexpired() });
    if (!tx?.userId) throw expiredAction();
    const data = this.keys.open<EnterpriseCompletion>(tx.data, `enterprise-idp:${tx._id}`);
    if (data.uid !== uid || !data.interactionId || data.interactionVersion === undefined) throw expiredAction();
    const claimed = await rows.findOneAndUpdate(
      { _id: tx._id, ...match, ...unexpired(tx.expiresAt) },
      { $set: { status: 'consumed' } },
      { returnDocument: 'after', projection: { expiresAt: 1 } },
    );
    if (!claimed) throw expiredAction();
    const user = await this.users.active(tx.userId);
    if (user.sessionVersion !== tx.sessionVersion || user.credentialVersion !== tx.credentialVersion) throw expiredAction();
    return {
      user,
      orgId: data.orgId,
      connectionId: data.connectionId,
      interactionId: data.interactionId,
      interactionVersion: data.interactionVersion,
      expiresAt: new Date(Math.min(tx.expiresAt.getTime(), claimed.expiresAt.getTime())),
      verifiedAt: data.verifiedAt,
      upstreamAuthTime: data.upstreamAuthTime,
    };
  }
}
