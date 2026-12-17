import { Global, Module } from '@nestjs/common';
import { KeyringService } from './keyring.service.js';
import { BrowserService } from './browser.service.js';
import { RateLimitService } from './rate-limit.service.js';
import { AuditService } from '../audit/audit.service.js';
import { SecurityContext } from './security-context.js';
import { MetricsService } from '../health/metrics.service.js';
import { AccessAuditService } from '../authorization/access-audit.service.js';

@Global()
@Module({ providers: [KeyringService, BrowserService, RateLimitService, AuditService, AccessAuditService, SecurityContext, MetricsService], exports: [KeyringService, BrowserService, RateLimitService, AuditService, AccessAuditService, SecurityContext, MetricsService] })
export class SecurityModule {}
