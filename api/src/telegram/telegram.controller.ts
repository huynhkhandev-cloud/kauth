import { Body, Controller, Get, HttpCode, Post, Put, Req } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput, emptyBody } from '../common/api-input.js';
import { SchemaPipe } from '../common/validation.js';
import { adminRecentAuditSchema } from '../users/admin-console.service.js';
import {
  saveTelegramConfigSchema,
  TelegramBotService,
  telegramAlertsSchema,
  testTelegramMessageSchema,
  verifyTelegramTokenSchema,
} from './telegram-bot.service.js';

const telegramAdminViewSchema = z.object({
  superAdminStatus: z.object({
    hasSuperAdmin: z.boolean(),
    isSuperAdmin: z.boolean(),
    canBootstrap: z.boolean(),
    superAdmins: z.array(z.object({ id: z.string(), name: z.string(), email: z.string() })),
  }),
  webhookUrl: z.string(),
  httpsOriginReady: z.boolean(),
  commands: z.array(z.object({
    command: z.string(),
    description: z.string(),
    usage: z.string(),
  })),
  config: z.object({
    enabled: z.boolean(),
    mode: z.enum(['polling', 'webhook']),
    hasBotToken: z.boolean(),
    botTokenMask: z.string().nullable(),
    botId: z.string().nullable(),
    botUsername: z.string().nullable(),
    botName: z.string().nullable(),
    hasWebhookSecret: z.boolean(),
    superAdminUserId: z.string(),
    superAdminEmail: z.string().nullable(),
    superAdminName: z.string().nullable(),
    allowedChatIds: z.array(z.string()),
    alerts: telegramAlertsSchema,
    pollingActive: z.boolean(),
    lastConnectedAt: z.iso.datetime().nullable(),
    lastError: z.string().nullable(),
    commandsHandled: z.int(),
    alertsSent: z.int(),
    updatedAt: z.iso.datetime().nullable(),
  }).nullable(),
  recentActivity: z.array(adminRecentAuditSchema),
});

@ApiTags('Telegram Webhook')
@Controller('api/v1/telegram')
export class TelegramWebhookController {
  constructor(private readonly telegram: TelegramBotService) {}

  @Public()
  @Post('webhook')
  @HttpCode(200)
  async webhook(@Req() req: Request) {
    await this.telegram.handleWebhookUpdate(
      req.get('x-telegram-bot-api-secret-token'),
      req.body,
    );
    return { ok: true };
  }
}

@ApiTags('Telegram Super Admin')
@Controller('api/v1/internal/telegram')
export class TelegramAdminController {
  constructor(private readonly telegram: TelegramBotService) {}

  @Access({ mfa: true })
  @Get('config')
  @ApiOkResponse({ standardSchema: telegramAdminViewSchema })
  getConfig(@Req() req: AuthenticatedRequest) {
    return this.telegram.getAdminView(req.principal);
  }

  @Access({ permission: 'system:super_admin' })
  @Post('verify-token')
  @HttpCode(200)
  @ApiInput(verifyTelegramTokenSchema)
  @ApiOkResponse({
    standardSchema: z.object({
      id: z.string(),
      username: z.string(),
      firstName: z.string(),
    }),
  })
  verifyToken(@Body(new SchemaPipe(verifyTelegramTokenSchema)) body: z.infer<typeof verifyTelegramTokenSchema>) {
    return this.telegram.verifyToken(body.botToken);
  }

  @Access({ permission: 'system:super_admin' })
  @Put('config')
  @ApiInput(saveTelegramConfigSchema)
  @ApiOkResponse({ standardSchema: telegramAdminViewSchema })
  saveConfig(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(saveTelegramConfigSchema)) body: z.infer<typeof saveTelegramConfigSchema>,
  ) {
    return this.telegram.saveConfig(req.principal, body);
  }

  @Access({ permission: 'system:super_admin' })
  @Post('test-message')
  @HttpCode(200)
  @ApiInput(testTelegramMessageSchema)
  @ApiOkResponse({
    standardSchema: z.object({
      delivered: z.int(),
      total: z.int(),
      errors: z.array(z.string()),
    }),
  })
  testMessage(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(testTelegramMessageSchema)) body: z.infer<typeof testTelegramMessageSchema>,
  ) {
    return this.telegram.sendTestMessage(req.principal, body.chatId);
  }

  @Access({ permission: 'system:super_admin' })
  @Post('rotate-secret')
  @HttpCode(200)
  @ApiInput(emptyBody)
  @ApiOkResponse({ standardSchema: z.object({ rotated: z.literal(true) }) })
  rotateSecret(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(emptyBody)) _body: z.infer<typeof emptyBody>,
  ) {
    return this.telegram.rotateWebhookSecret(req.principal);
  }
}
