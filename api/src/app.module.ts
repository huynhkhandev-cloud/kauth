import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ConfigurationModule } from './config/configuration.module.js';
import { DatabaseModule } from './database/database.module.js';
import { SecurityModule } from './security/security.module.js';
import { IdentityModule } from './identity.module.js';
import { AccessGuard } from './authorization/access.guard.js';
import { ApiExceptionFilter } from './common/exception.filter.js';

@Module({
  imports: [ConfigurationModule, DatabaseModule, SecurityModule, IdentityModule],
  providers: [{ provide: APP_GUARD, useClass: AccessGuard }, { provide: APP_FILTER, useClass: ApiExceptionFilter }],
})
export class AppModule {}
