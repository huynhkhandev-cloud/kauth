import { Controller, Get, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { z } from 'zod';
import { Access, Public } from '../authorization/access.guard.js';
import { HealthService } from './health.service.js';
import { MetricsService } from './metrics.service.js';
import { PasswordService } from '../credentials/password.service.js';

@ApiTags('Operations')
@Controller('api/v1')
export class HealthController {
  constructor(private readonly health: HealthService, private readonly metrics: MetricsService, private readonly passwords: PasswordService) {}
  @Public() @Get('health/live')
  @ApiOkResponse({ standardSchema: z.object({ status: z.literal('alive') }) })
  live() { return { status: 'alive' }; }
  @Public() @Get('health/ready')
  @ApiOkResponse({ standardSchema: z.object({ status: z.literal('ready') }) })
  ready() { return this.health.ready(); }
  @Access({ permission: 'audit:read' }) @Get('internal/health')
  @ApiOkResponse({ standardSchema: z.object({
    databaseConnected: z.boolean(), providerInitialized: z.boolean(),
    mail: z.object({ pending: z.int(), awaitingRetry: z.int(), expiredLeases: z.int(), dead: z.int(), oldestAgeSeconds: z.int() }),
    grantRevocationAudit: z.object({ pending: z.int(), oldestAgeSeconds: z.int() }),
    activeSigningKid: z.string(), signingKeyIds: z.array(z.string()),
    signingSchedule: z.object({ activatedAtSeconds: z.number().optional(), earliestRetireAfterSeconds: z.number().optional() }),
  }) })
  diagnostics() { return this.health.diagnostics(); }
  @Access({ permission: 'audit:read' }) @Get('internal/metrics')
  @ApiOkResponse({ description: 'Prometheus text exposition, version 0.0.4.', content: { 'text/plain': { schema: { type: 'string' } } } })
  async metricsText(@Res() res: Response): Promise<void> {
    const operations = await this.health.measurements();
    res.type('text/plain; version=0.0.4; charset=utf-8').send(this.metrics.render(this.passwords.capacity(), operations));
  }
}
