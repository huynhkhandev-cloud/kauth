import { Body, Controller, Get, HttpCode, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { Access, Public, type AuthenticatedRequest } from '../authorization/access.guard.js';
import { ApiInput } from '../common/api-input.js';
import { SchemaPipe } from '../common/validation.js';
import { BrowserService } from '../security/browser.service.js';
import {
  AiAssistantService,
  aiChatInputSchema,
  aiQuotasSchema,
  aiSubjectControlSchema,
  listAiModelsSchema,
  saveAiConfigSchema,
  testAiConnectionSchema,
} from './ai-assistant.service.js';

const quotaSnapshotSchema = z.object({
  usedTokens: z.int(),
  limitTokens: z.int(),
  remainingTokens: z.int(),
  usedRequests: z.int(),
  limitRequests: z.int(),
  remainingRequests: z.int(),
  unlimited: z.boolean(),
  blocked: z.boolean(),
});

const statusQuerySchema = z.object({
  path: z.string().max(256).optional(),
  locale: z.enum(['vi', 'en']).default('vi'),
});

const publicStatusResponseSchema = z.object({
  enabled: z.boolean(),
  configured: z.boolean(),
  model: z.string().nullable(),
  actorType: z.enum(['anonymous', 'user']),
  isAdmin: z.boolean(),
  quota: quotaSnapshotSchema,
  globalExhausted: z.boolean(),
  suggestions: z.array(z.string()),
});

const chatResponseSchema = z.object({
  reply: z.string(),
  model: z.string(),
  actorType: z.enum(['anonymous', 'user']),
  usage: z.object({
    promptTokens: z.int(),
    completionTokens: z.int(),
    totalTokens: z.int(),
    estimated: z.boolean(),
    latencyMs: z.int(),
  }),
  quota: quotaSnapshotSchema,
  quickLinks: z.array(z.object({ path: z.string(), label: z.string() })),
});

const periodSummarySchema = z.object({
  totalTokens: z.int(),
  promptTokens: z.int(),
  completionTokens: z.int(),
  requests: z.int(),
  anonymousTokens: z.int(),
  anonymousRequests: z.int(),
  userTokens: z.int(),
  userRequests: z.int(),
  errorCount: z.int(),
  quotaBlockedCount: z.int(),
  avgLatencyMs: z.int(),
});

const adminDashboardResponseSchema = z.object({
  canManage: z.boolean(),
  config: z.object({
    enabled: z.boolean(),
    baseUrl: z.string(),
    hasApiKey: z.boolean(),
    apiKeyMask: z.string().nullable(),
    model: z.string(),
    temperature: z.number(),
    maxTokens: z.int(),
    timeoutMs: z.int(),
    customInstructions: z.string(),
    quotas: aiQuotasSchema,
    lastTestedAt: z.iso.datetime().nullable(),
    lastTestOk: z.boolean().nullable(),
    lastError: z.string().nullable(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string(),
  }),
  summary: z.object({
    today: periodSummarySchema,
    range7d: periodSummarySchema,
    range30d: periodSummarySchema,
    allTime: periodSummarySchema,
  }),
  dailySeries: z.array(
    z.object({
      dayKey: z.string(),
      anonymousTokens: z.int(),
      userTokens: z.int(),
      totalTokens: z.int(),
      requests: z.int(),
    }),
  ),
  users: z.array(
    z.object({
      actorKey: z.string(),
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      todayTokens: z.int(),
      todayRequests: z.int(),
      totalTokens: z.int(),
      promptTokens: z.int(),
      completionTokens: z.int(),
      totalRequests: z.int(),
      lastUsedAt: z.iso.datetime(),
      blocked: z.boolean(),
      customDailyTokens: z.int().nullable(),
      effectiveDailyLimit: z.int(),
      quotaResetAt: z.iso.datetime().nullable(),
      note: z.string(),
    }),
  ),
  anonymous: z.array(
    z.object({
      actorKey: z.string(),
      visitorLabel: z.string(),
      todayTokens: z.int(),
      todayRequests: z.int(),
      totalTokens: z.int(),
      promptTokens: z.int(),
      completionTokens: z.int(),
      totalRequests: z.int(),
      lastUsedAt: z.iso.datetime(),
      blocked: z.boolean(),
      customDailyTokens: z.int().nullable(),
      effectiveDailyLimit: z.int(),
      quotaResetAt: z.iso.datetime().nullable(),
      note: z.string(),
    }),
  ),
  recentLogs: z.array(
    z.object({
      id: z.string(),
      actorType: z.enum(['anonymous', 'user']),
      actorKey: z.string(),
      actorLabel: z.string(),
      userEmail: z.string().nullable(),
      routePath: z.string(),
      locale: z.enum(['vi', 'en']),
      model: z.string(),
      promptTokens: z.int(),
      completionTokens: z.int(),
      totalTokens: z.int(),
      estimated: z.boolean(),
      latencyMs: z.int(),
      status: z.enum(['ok', 'error', 'quota_exceeded']),
      errorCode: z.string().nullable(),
      questionPreview: z.string(),
      createdAt: z.iso.datetime(),
    }),
  ),
  knowledgeBase: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      category: z.enum(['product', 'public', 'account', 'admin', 'protocol', 'support']),
      routes: z.array(z.string()),
      adminOnly: z.boolean(),
      charCount: z.int(),
    }),
  ),
});

@ApiTags('AI Assistant')
@Controller('api/v1/ai')
export class AiPublicController {
  constructor(
    private readonly ai: AiAssistantService,
    private readonly browser: BrowserService,
  ) {}

  @Public()
  @Get('status')
  @ApiOkResponse({ standardSchema: publicStatusResponseSchema })
  status(
    @Req() req: Request,
    @Query(new SchemaPipe(statusQuerySchema)) query: z.infer<typeof statusQuerySchema>,
  ) {
    return this.ai.getPublicStatus(req, query.path, query.locale);
  }

  @Public()
  @Post('chat')
  @HttpCode(200)
  @ApiInput(aiChatInputSchema)
  @ApiOkResponse({ standardSchema: chatResponseSchema })
  async chat(
    @Req() req: Request,
    @Body(new SchemaPipe(aiChatInputSchema)) body: z.infer<typeof aiChatInputSchema>,
  ) {
    req.setTimeout(65_000);
    await this.browser.assertMutation(req);
    return this.ai.chat(req, body);
  }

  @Public()
  @Post('chat/stream')
  @HttpCode(200)
  @ApiInput(aiChatInputSchema)
  async chatStream(
    @Req() req: Request,
    @Res() res: Response,
    @Body(new SchemaPipe(aiChatInputSchema)) body: z.infer<typeof aiChatInputSchema>,
  ) {
    req.setTimeout(90_000);
    await this.browser.assertMutation(req);
    await this.ai.chatStream(req, res, body);
  }
}

@ApiTags('AI Admin')
@Controller('api/v1/internal/ai')
export class AiAdminController {
  constructor(private readonly ai: AiAssistantService) {}

  @Access({ mfa: true })
  @Get('dashboard')
  @ApiOkResponse({ standardSchema: adminDashboardResponseSchema })
  dashboard(@Req() req: AuthenticatedRequest) {
    return this.ai.getAdminDashboard(req.principal);
  }

  @Access({ permission: 'roles:write' })
  @Put('config')
  @ApiInput(saveAiConfigSchema)
  @ApiOkResponse({ standardSchema: adminDashboardResponseSchema })
  saveConfig(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(saveAiConfigSchema)) body: z.infer<typeof saveAiConfigSchema>,
  ) {
    return this.ai.saveConfig(req.principal, body);
  }

  @Access({ permission: 'roles:write' })
  @Post('test')
  @HttpCode(200)
  @ApiInput(testAiConnectionSchema)
  @ApiOkResponse({
    standardSchema: z.object({
      ok: z.boolean(),
      model: z.string(),
      latencyMs: z.int(),
      replyPreview: z.string(),
      promptTokens: z.int(),
      completionTokens: z.int(),
      error: z.string().nullable(),
    }),
  })
  testConnection(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(testAiConnectionSchema)) body: z.infer<typeof testAiConnectionSchema>,
  ) {
    req.setTimeout(35_000);
    return this.ai.testConnection(req.principal.user._id, body);
  }

  @Access({ permission: 'roles:write' })
  @Post('models')
  @HttpCode(200)
  @ApiInput(listAiModelsSchema)
  @ApiOkResponse({ standardSchema: z.object({ models: z.array(z.string()) }) })
  listModels(
    @Body(new SchemaPipe(listAiModelsSchema)) body: z.infer<typeof listAiModelsSchema>,
  ) {
    return this.ai.fetchModels(body);
  }

  @Access({ permission: 'roles:write' })
  @Post('subjects/control')
  @HttpCode(200)
  @ApiInput(aiSubjectControlSchema)
  @ApiOkResponse({ standardSchema: z.object({ ok: z.literal(true) }) })
  updateSubjectControl(
    @Req() req: AuthenticatedRequest,
    @Body(new SchemaPipe(aiSubjectControlSchema)) body: z.infer<typeof aiSubjectControlSchema>,
  ) {
    return this.ai.updateSubjectControl(req.principal.user._id, body);
  }
}
