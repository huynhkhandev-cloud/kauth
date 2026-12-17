import 'reflect-metadata';
import { ConfigService } from '@nestjs/config';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { TestingModule } from '@nestjs/testing';
import type { Server } from 'node:http';
import { Settings } from '../../src/config/settings.js';
import type { Environment } from '../../src/config/environment.js';
import { KeyringService } from '../../src/security/keyring.service.js';
import { MongoAdapterService } from '../../src/oidc/mongo-adapter.service.js';
import { RateLimitService } from '../../src/security/rate-limit.service.js';
import { attachDatabaseReplica } from './database-fixture.js';
import { loopbackGoogleFetch } from './google-loopback.js';
import { loopbackPortalFetch } from './portal-loopback.js';
import { compileFixtureModule, listenFixtureApi, type HttpFixture } from './http-fixture.js';
import { apiHttpOptions } from '../../src/security/http.js';

export type PeerConfig = HttpFixture['replicaConfig'] & {
  interruptAfter?: 'AuthorizationCode' | 'RefreshToken' | 'password-reservation';
  googleFixturePort?: number;
};

export async function openPeer({ runId, environment, interruptAfter, googleFixturePort }: PeerConfig, interrupt: () => never) {
  const attached = await attachDatabaseReplica(runId);
  let testing: TestingModule | undefined;
  let app: NestExpressApplication | undefined;
  async function close(): Promise<void> {
    try {
      if (app) await app.close(); else await testing?.close();
    } finally { await attached.close(); }
  }
  try {
    const settings = new Settings(new ConfigService<Environment, true>(environment));
    if (settings.get('KSSO_GOOGLE_ENABLED')) {
      if (googleFixturePort === undefined) throw new Error('Google-enabled replicas require the isolated fixture.');
      globalThis.fetch = loopbackGoogleFetch(googleFixturePort);
    }
    testing = await compileFixtureModule(settings, attached.database, new KeyringService(settings));
    app = testing.createNestApplication<NestExpressApplication>({ ...apiHttpOptions, logger: false });
    if (interruptAfter === 'password-reservation') {
      const limits = app.get(RateLimitService);
      const reserve = limits.password.bind(limits);
      limits.password = async (email, ip) => {
        await reserve(email, ip);
        return interrupt();
      };
    } else if (interruptAfter) {
      const adapter = app.get(MongoAdapterService);
      const consume = adapter.consume.bind(adapter);
      adapter.consume = async (kind, id) => {
        await consume(kind, id);
        if (kind === interruptAfter) interrupt();
      };
    }
    await listenFixtureApi(app);
    const address = (app.getHttpServer() as Server).address();
    if (!address || typeof address === 'string' || address.address !== '127.0.0.1') throw new Error('Expected a loopback listener.');
    if (!settings.get('KSSO_GOOGLE_ENABLED')) globalThis.fetch = loopbackPortalFetch(settings.origin, address.port);
    return { port: address.port, close };
  } catch (error) { await close(); throw error; }
}
