import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ConsoleLogger, Logger, type INestApplicationContext } from '@nestjs/common';
import { MailMessageError } from '@nestjs/mail';
import { MailWorkerService } from './mail-worker.service.js';
import { startupDiagnostic } from '../common/startup-error.js';

let application: INestApplicationContext | undefined;
try {
  const { MailWorkerModule } = await import('./mail-worker.module.js');
  // Initialize without accepting jobs so every startup failure precedes delivery.
  application = await NestFactory.createApplicationContext(MailWorkerModule, { logger: false, abortOnError: false });
  application.enableShutdownHooks(['SIGINT', 'SIGTERM']);
  // Setting levels alone does not restore the logger instance disabled during initialization.
  Logger.overrideLogger(new ConsoleLogger({ logLevels: ['log', 'warn', 'error'] }));
  if (await application.get(MailWorkerService).start()) {
    console.info('K-SSO mail worker ready. No HTTP listener is opened.');
  }
} catch (error) {
  // The mailer validates its default sender in its constructor. Its raw error may include the address.
  const diagnostic = error instanceof MailMessageError && error.field === 'from'
    ? '[invalid_configuration] KSSO_MAIL_FROM must specify one valid sender mailbox.'
    : startupDiagnostic(error, 'mail_worker_initialization');
  console.error(`K-SSO mail worker startup failed: ${diagnostic}`);
  await application?.close().catch(() => undefined);
  process.exitCode = 1;
  // Nest may reject before returning its context; no dispatch has started, but partially
  // initialized connection handles must not leave a failed worker alive indefinitely.
  if (!application) process.exit(1);
}
