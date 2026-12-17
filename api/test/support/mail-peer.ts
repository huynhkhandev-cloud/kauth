import 'reflect-metadata';
import { Module, type DynamicModule } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import type { Environment } from '../../src/config/environment.js';
import { Settings } from '../../src/config/settings.js';
import { DatabaseModule } from '../../src/database/database.module.js';
import { Database } from '../../src/database/database.service.js';
import { MailDispatchModule } from '../../src/mail/mail-dispatch.module.js';
import { MailWorkerService } from '../../src/mail/mail-worker.service.js';
import { SecurityModule } from '../../src/security/security.module.js';
import { assertReplicaOwner } from './database-fixture.js';
import { testDatabaseTarget } from './database-target.js';

export interface MailPeerConfig {
  kind: 'mail';
  runId: string;
  environment: Environment;
  smtpPort: number;
  tlsMode?: Environment['KSSO_SMTP_TLS_MODE'];
  trustedCertificate?: string;
  auth?: { user: string; pass: string };
}

@Module({})
class FixtureConfiguration {}

export async function openMailPeer({ runId, environment, smtpPort, tlsMode, trustedCertificate, auth }: MailPeerConfig) {
  const target = testDatabaseTarget(process.env);
  if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535 || environment.NODE_ENV !== 'test') {
    throw new Error('Invalid isolated SMTP configuration.');
  }
  if (trustedCertificate) setDefaultCACertificates([...getCACertificates('default'), trustedCertificate]);
  const config = new ConfigService<Environment, true>({
    ...environment, MONGODB_URI: target.uri, MONGODB_NAME: target.name,
    MONGODB_USERNAME: '', MONGODB_PASSWORD: '', KSSO_MAIL_WORKER: true,
    KSSO_SMTP_HOST: '127.0.0.1', KSSO_SMTP_PORT: smtpPort,
    KSSO_SMTP_TLS_MODE: tlsMode ?? 'none',
    KSSO_MAIL_FROM: 'worker@example.test', KSSO_SMTP_USERNAME: auth?.user ?? '', KSSO_SMTP_PASSWORD: auth?.pass ?? '',
  });
  const infrastructure: DynamicModule = {
    module: FixtureConfiguration, global: true,
    providers: [{ provide: ConfigService, useValue: config }, { provide: Settings, useValue: new Settings(config) }],
    exports: [ConfigService, Settings],
  };
  @Module({ imports: [infrastructure, DatabaseModule, SecurityModule, MailDispatchModule] })
  class IsolatedMailWorker {}
  const app = await NestFactory.createApplicationContext(IsolatedMailWorker, { abortOnError: false, logger: false });
  try {
    await assertReplicaOwner(app.get(Database).connection, runId);
    app.enableShutdownHooks(['SIGTERM', 'SIGINT']);
    if (!await app.get(MailWorkerService).start()) return;
    return { close: () => app.close() };
  } catch (error) { await app.close(); throw error; }
}
