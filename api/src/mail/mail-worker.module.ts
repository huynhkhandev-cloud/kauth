import { Module } from '@nestjs/common';
import { ConfigurationModule } from '../config/configuration.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { SecurityModule } from '../security/security.module.js';
import { MailDispatchModule } from './mail-dispatch.module.js';

@Module({ imports: [ConfigurationModule, DatabaseModule, SecurityModule, MailDispatchModule] })
export class MailWorkerModule {}
