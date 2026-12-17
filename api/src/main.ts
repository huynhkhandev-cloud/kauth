import { NestFactory } from '@nestjs/core';
import { ConsoleLogger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Settings } from './config/settings.js';
import { configureOpenApi } from './common/configure-openapi.js';
import { apiHttpOptions, configureHttp } from './security/http.js';
import { startupDiagnostic } from './common/startup-error.js';

let application: NestExpressApplication | undefined;
let stage = 'configuration';

async function bootstrap() {
  const { AppModule } = await import('./app.module.js');
  stage = 'dependency_initialization';
  // Nest/Mongoose can log a driver stack before connectionErrorFactory maps it.
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { ...apiHttpOptions, abortOnError: false, logger: false });
  application = app;
  const settings = app.get(Settings);
  stage = 'http_configuration';
  const bindProvider = configureHttp(app);
  app.enableShutdownHooks();
  stage = 'database_and_provider_initialization';
  await app.init();
  bindProvider();
  stage = 'openapi_generation';
  configureOpenApi(app);
  const server = app.getHttpServer() as import('node:http').Server;
  server.requestTimeout = 30000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
  stage = 'http_listen';
  await app.listen(settings.get('PORT'), settings.get('HOST'));
  const logger = new ConsoleLogger('NestApplication');
  app.useLogger(logger);
  logger.log('K-SSO API ready.');
}
try { await bootstrap(); }
catch (error) {
  console.error(`K-SSO startup failed: ${startupDiagnostic(error, stage)}`);
  await application?.close().catch(() => undefined);
  process.exitCode = 1;
  if (!application) process.exit(1);
}
