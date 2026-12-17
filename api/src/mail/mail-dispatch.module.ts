import { Module } from '@nestjs/common';
import { MailModule, SmtpTransport, type MailModuleOptions } from '@nestjs/mail';
import { Settings } from '../config/settings.js';
import { ActionTokensService } from '../credentials/action-tokens.service.js';
import { ResetRequestsService } from '../credentials/reset-requests.service.js';
import { StartupError } from '../common/startup-error.js';
import { OutboxService } from './mail.service.js';
import { MailWorkerService } from './mail-worker.service.js';

@Module({
  imports: [MailModule.forRootAsync({
    inject: [Settings],
    useFactory: (settings: Settings): MailModuleOptions => {
      if (!settings.get('KSSO_MAIL_WORKER')) throw new StartupError('mail_worker_disabled', 'Enable KSSO_MAIL_WORKER explicitly for the dedicated worker after reviewing SMTP configuration and queued messages.');
      return {
        from: settings.get('KSSO_MAIL_FROM'), retry: false,
        transport: new SmtpTransport({
          host: settings.get('KSSO_SMTP_HOST'), port: settings.get('KSSO_SMTP_PORT'),
          secure: settings.get('KSSO_SMTP_TLS_MODE') === 'implicit_tls',
          startTls: settings.get('KSSO_SMTP_TLS_MODE') === 'starttls_required' ? 'required' : 'never',
          tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
          ...(settings.get('KSSO_SMTP_USERNAME') ? { auth: { user: settings.get('KSSO_SMTP_USERNAME'), pass: settings.get('KSSO_SMTP_PASSWORD') } } : {}),
          timeouts: { connect: '5s', greeting: '5s', command: '10s', data: '20s' },
          pool: { maxConnections: 2, maxMessages: 100, idleTimeout: '30s' },
        }),
      };
    },
  })],
  providers: [ActionTokensService, ResetRequestsService, OutboxService, MailWorkerService],
  exports: [MailWorkerService],
})
export class MailDispatchModule {}
