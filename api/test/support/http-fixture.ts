import 'reflect-metadata';
import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test, type TestingModule } from '@nestjs/testing';
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { parse, serialize } from 'cookie';
import supertest from 'supertest';
import { AccessGuard } from '../../src/authorization/access.guard.js';
import { ClientsService } from '../../src/clients/clients.service.js';
import { configureOpenApi } from '../../src/common/configure-openapi.js';
import { ApiExceptionFilter } from '../../src/common/exception.filter.js';
import { Settings } from '../../src/config/settings.js';
import { Database } from '../../src/database/database.service.js';
import type { PortalSession, Role, User } from '../../src/database/entities.js';
import { IdentityModule } from '../../src/identity.module.js';
import { MFA_ACR, ProviderService } from '../../src/oidc/provider.service.js';
import { SessionsService } from '../../src/portal/sessions.service.js';
import { apiHttpOptions, configureHttp } from '../../src/security/http.js';
import { KeyringService } from '../../src/security/keyring.service.js';
import { SecurityContext } from '../../src/security/security-context.js';
import { SecurityModule } from '../../src/security/security.module.js';
import { UsersService } from '../../src/users/users.service.js';
import { createDatabaseFixture } from './database-fixture.js';
import { createKeyFixture, type KeyFixture, type KeyFixtureOptions } from './key-fixture.js';

@Module({})
class FixtureInfrastructure {
  static provide(settings: Settings, database: Database): DynamicModule {
    return {
      module: FixtureInfrastructure, global: true,
      providers: [{ provide: Settings, useValue: settings }, { provide: Database, useValue: database }],
      exports: [Settings, Database],
    };
  }
}

export interface HttpActor { user: User; session: PortalSession; cookie: string; csrf: string; grantId: string }
type Method = 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete';

export function compileFixtureModule(settings: Settings, database: Database, keys: KeyringService) {
  return Test.createTestingModule({
    imports: [FixtureInfrastructure.provide(settings, database), SecurityModule, IdentityModule],
    providers: [{ provide: APP_GUARD, useClass: AccessGuard }, { provide: APP_FILTER, useClass: ApiExceptionFilter }],
  }).overrideProvider(KeyringService).useValue(keys).compile();
}

export async function listenFixtureApi(app: NestExpressApplication): Promise<void> {
  const bindProvider = configureHttp(app);
  await app.init();
  bindProvider();
  configureOpenApi(app);
  await app.listen(0, '127.0.0.1');
}

export function requestsTo(server: Server | string, settings: Settings) {
  return (method: Method, path: string, actor?: HttpActor): supertest.Test => {
    const req = supertest(server)[method](path)
      .set('Host', new URL(settings.origin).host).set('X-Forwarded-Proto', 'https')
      .set('User-Agent', 'K-SSO isolated HTTP acceptance')
      .timeout({ response: 25000, deadline: 28000 });
    if (actor) {
      req.set('Cookie', actor.cookie);
      if (!['get', 'head'].includes(method)) req.set('Origin', settings.origin).set('X-CSRF-Token', actor.csrf);
    }
    return req;
  };
}

/** Never import AppModule: it loads the application's environment and database. */
export async function createHttpFixture(options: Omit<KeyFixtureOptions, 'trustProxy' | 'mailWorker'> = {}) {
  const fixture = await createDatabaseFixture();
  let keyFixture: KeyFixture | undefined;
  let testing: TestingModule | undefined;
  let app: NestExpressApplication | undefined;
  let apiShutdown: Promise<void> | undefined;
  let closed = false;
  let stage = 'temporary keys';

  function stopApi(): Promise<void> {
    return apiShutdown ??= app?.close() ?? testing?.close() ?? Promise.resolve();
  }

  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    let failed = false;
    try { await stopApi(); } catch { failed = true; }
    try { await fixture.close(); } catch { failed = true; }
    try { keyFixture?.close(); } catch { failed = true; }
    if (failed) throw new Error('HTTP fixture cleanup failed. Inspect only the isolated test resources.');
  }

  try {
    keyFixture = createKeyFixture({ trustProxy: 'loopback', ...options });
    const { settings, keys } = keyFixture;
    const { database } = fixture;
    stage = 'dependency injection';
    testing = await compileFixtureModule(settings, database, keys);
    app = testing.createNestApplication<NestExpressApplication>({ ...apiHttpOptions, logger: false });
    const application = app;
    const clients = app.get(ClientsService);
    async function provisionPortal(): Promise<void> {
      await clients.save({
        clientId: settings.get('KSSO_PORTAL_CLIENT_ID'), name: 'Synthetic test portal',
        redirectUris: [`${settings.origin}/api/v1/portal/auth/callback`],
        postLogoutRedirectUris: [`${settings.origin}/signed-out`],
        scopes: ['openid', 'profile', 'email'], requireMfa: true, consent: 'trusted',
        tokenEndpointAuthMethod: 'client_secret_basic',
      }, 'operator:cli', { suppliedSecret: keys.portalSecret });
    }
    stage = 'portal provisioning';
    await provisionPortal();
    stage = 'HTTP and provider initialization';
    await listenFixtureApi(app);
    const request = requestsTo(app.getHttpServer() as Server, settings);

    async function createActor(options: { roles?: Role[]; authAgeSeconds?: number; amr?: string[]; kind?: 'full' | 'recovery' } = {}): Promise<HttpActor> {
      const browser = await request('get', '/api/v1/security/csrf').expect(200);
      const setCookies: unknown = browser.headers['set-cookie'];
      const browserCookie = Array.isArray(setCookies)
        ? setCookies.find((cookie): cookie is string => typeof cookie === 'string' && cookie.startsWith(`${settings.cookie('browser')}=`))?.split(';')[0]
        : undefined;
      if (!browserCookie || typeof browser.body.csrfToken !== 'string') throw new Error('The fixture did not receive a browser binding.');
      const rawBrowser = parse(browserCookie)[settings.cookie('browser')];
      if (!rawBrowser) throw new Error('The fixture browser cookie is invalid.');
      const browserDigest = keys.digest('browser', rawBrowser);
      const user = await database.transaction((transaction) => application.get(UsersService).create({
        email: `${randomUUID()}@example.test`, name: 'Synthetic HTTP account', roles: options.roles ?? [], actor: 'operator:fixture',
      }, transaction));
      const grantId = await application.get(SecurityContext).run(async () => {
        const provider = application.get(ProviderService).provider;
        const grant = new provider.Grant({ accountId: user._id, clientId: settings.get('KSSO_PORTAL_CLIENT_ID') });
        grant.addOIDCScope('openid profile email');
        return grant.save();
      });
      const { raw, session } = await database.transaction((transaction) => application.get(SessionsService).create(user, {
        amr: options.amr ?? ['pwd', 'otp', 'mfa'], acr: MFA_ACR,
        authTime: Math.floor(Date.now() / 1000) - (options.authAgeSeconds ?? 0),
      }, browserDigest, 'Synthetic HTTP session', transaction, { grantIds: [grantId], kind: options.kind }));
      // Synthetic session seeding is not evidence of an OIDC login or browser cookie delivery.
      return { user, session, grantId, csrf: browser.body.csrfToken, cookie: `${browserCookie}; ${serialize(settings.cookie('portal'), raw)}` };
    }

    async function reset(): Promise<void> { await fixture.reset(); await provisionPortal(); }
    const replicaConfig = { runId: fixture.runId, environment: keyFixture.environment };
    return { app: application, database, settings, request, createActor, reset, stopApi, close, replicaConfig, ownedTarget: fixture.ownedTarget };
  } catch {
    try { await close(); } catch { /* Preserve a fixed setup error without connection strings or keys. */ }
    throw new Error(`Isolated HTTP fixture failed during ${stage}. No application environment was loaded; inspect the fixture configuration and source.`);
  }
}

export type HttpFixture = Awaited<ReturnType<typeof createHttpFixture>>;
