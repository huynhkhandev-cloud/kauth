import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Request, Response } from 'express';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import { AuditService } from '../audit/audit.service.js';
import { ApiError } from '../common/errors.js';
import { normalizeEmail } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { Database } from '../database/database.service.js';
import type {
  AiAssistantConfig,
  AiAssistantQuotas,
  AiSubjectControl,
  AiUsageEvent,
  Role,
} from '../database/entities.js';
import { SessionsService, type Principal } from '../portal/sessions.service.js';
import { BrowserService } from '../security/browser.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { RateLimitService } from '../security/rate-limit.service.js';
import { UsersService } from '../users/users.service.js';
import {
  getSuggestionsForRoute,
  KNOWLEDGE_BASE_CATALOG,
  normalizeRouteKey,
} from './knowledge-base.js';
import {
  maskApiKey,
  normalizeOpenAiBaseUrl,
  openAiChatCompletions,
  openAiChatCompletionsStream,
  openAiListModels,
  type OpenAiChatMessage,
} from './openai-http.client.js';
import { buildSystemPrompt, extractQuickLinks, type QuickLink } from './prompt-builder.js';

const CONFIG_ID = 'default';
const API_KEY_AAD = 'ai:api_key';

export const aiQuotasSchema = z
  .object({
    anonymousDailyTokens: z.coerce.number().int().min(0).max(100_000_000),
    anonymousDailyRequests: z.coerce.number().int().min(0).max(100_000),
    userDailyTokens: z.coerce.number().int().min(0).max(100_000_000),
    userDailyRequests: z.coerce.number().int().min(0).max(100_000),
    globalDailyTokens: z.coerce.number().int().min(0).max(1_000_000_000),
    adminExempt: z.boolean().default(true),
  })
  .strict();

export const saveAiConfigSchema = z
  .object({
    enabled: z.boolean(),
    baseUrl: z.string().trim().max(500),
    apiKey: z.string().trim().max(512).optional(),
    clearApiKey: z.boolean().optional(),
    model: z.string().trim().min(1).max(160),
    temperature: z.coerce.number().min(0).max(2),
    maxTokens: z.coerce.number().int().min(128).max(8192),
    timeoutMs: z.coerce.number().int().min(5000).max(60000),
    customInstructions: z.string().max(4000).default(''),
    quotas: aiQuotasSchema,
  })
  .strict();

export const testAiConnectionSchema = z
  .object({
    baseUrl: z.string().trim().max(500).optional(),
    apiKey: z.string().trim().max(512).optional(),
    model: z.string().trim().max(160).optional(),
  })
  .strict();

export const listAiModelsSchema = z
  .object({
    baseUrl: z.string().trim().max(500).optional(),
    apiKey: z.string().trim().max(512).optional(),
  })
  .strict();

export const aiSubjectControlSchema = z
  .object({
    actorKey: z.string().trim().min(3).max(160),
    actorType: z.enum(['anonymous', 'user']),
    blocked: z.boolean().optional(),
    customDailyTokens: z.union([z.coerce.number().int().min(0).max(100_000_000), z.null()]).optional(),
    resetTodayQuota: z.boolean().optional(),
    note: z.string().trim().max(300).optional(),
  })
  .strict();

export const aiChatInputSchema = z
  .object({
    message: z.string().trim().min(1).max(2000),
    currentPath: z.string().trim().max(256).default('/'),
    locale: z.enum(['vi', 'en']).default('vi'),
    history: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            content: z.string().trim().min(1).max(2500),
          })
          .strict(),
      )
      .max(10)
      .default([]),
  })
  .strict();

export interface QuotaSnapshot {
  usedTokens: number;
  limitTokens: number;
  remainingTokens: number;
  usedRequests: number;
  limitRequests: number;
  remainingRequests: number;
  unlimited: boolean;
  blocked: boolean;
}

export interface UsagePeriodSummary {
  totalTokens: number;
  promptTokens: number;
  completionTokens: number;
  requests: number;
  anonymousTokens: number;
  anonymousRequests: number;
  userTokens: number;
  userRequests: number;
  errorCount: number;
  quotaBlockedCount: number;
  avgLatencyMs: number;
}

function utcDayKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function daysAgoUtc(now: Date, days: number): Date {
  const base = startOfUtcDay(now);
  base.setUTCDate(base.getUTCDate() - days);
  return base;
}

function sanitizePreview(input: string): string {
  return input
    .replace(/\s+/g, ' ')
    .replace(/sk-[A-Za-z0-9_-]{12,}/g, 'sk-***')
    .replace(/ksso_mcp[a-z]?_[A-Za-z0-9_-]{8,}/g, 'ksso_mcp_***')
    .trim()
    .slice(0, 140);
}

@Injectable()
export class AiAssistantService {
  private readonly logger = new Logger(AiAssistantService.name);
  private collectionsReady = false;

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly browser: BrowserService,
    private readonly sessions: SessionsService,
    private readonly users: UsersService,
    private readonly rateLimit: RateLimitService,
    private readonly audit: AuditService,
  ) {}

  private async ensureCollections(): Promise<void> {
    if (this.collectionsReady || !this.db.connection.db) return;
    const rawDb = this.db.connection.db;
    for (const name of ['ai_assistant_config', 'ai_usage_events', 'ai_subject_controls'] as const) {
      try {
        await rawDb.createCollection(name);
      } catch (err) {
        if (!(err instanceof MongoServerError && err.code === 48)) {
          // Ignore NamespaceExists or restricted createCollection.
        }
      }
    }
    try {
      await Promise.all([
        rawDb.collection('ai_usage_events').createIndex({ actorKey: 1, dayKey: 1, createdAt: -1 }),
        rawDb.collection('ai_usage_events').createIndex({ dayKey: 1, actorType: 1 }),
        rawDb.collection('ai_usage_events').createIndex({ createdAt: -1 }),
        rawDb.collection('ai_subject_controls').createIndex({ actorType: 1, updatedAt: -1 }),
      ]);
    } catch (err) {
      this.logger.warn(`AI index ensure skipped: ${err instanceof Error ? err.message : 'unknown'}`);
    }
    this.collectionsReady = true;
  }

  private defaultQuotasFromEnv(): AiAssistantQuotas {
    return {
      anonymousDailyTokens: this.settings.get('KSSO_AI_ANON_DAILY_TOKENS'),
      anonymousDailyRequests: this.settings.get('KSSO_AI_ANON_DAILY_REQUESTS'),
      userDailyTokens: this.settings.get('KSSO_AI_USER_DAILY_TOKENS'),
      userDailyRequests: this.settings.get('KSSO_AI_USER_DAILY_REQUESTS'),
      globalDailyTokens: this.settings.get('KSSO_AI_GLOBAL_DAILY_TOKENS'),
      adminExempt: true,
    };
  }

  async getOrBootstrapConfig(): Promise<AiAssistantConfig> {
    await this.ensureCollections();
    const existing = await this.db.collection('ai_assistant_config').findOne({ _id: CONFIG_ID });
    if (existing) return existing;

    const rawUrl = this.settings.get('KSSO_AI_BASE_URL').trim();
    let normalizedUrl = '';
    if (rawUrl) {
      try {
        normalizedUrl = normalizeOpenAiBaseUrl(rawUrl);
      } catch {
        normalizedUrl = '';
      }
    }
    const rawKey = this.settings.get('KSSO_AI_API_KEY').trim();
    const now = new Date();
    const seeded: AiAssistantConfig = {
      _id: CONFIG_ID,
      enabled: this.settings.get('KSSO_AI_ENABLED') && Boolean(normalizedUrl),
      baseUrl: normalizedUrl,
      ...(rawKey ? { apiKeySealed: this.keys.seal(rawKey, API_KEY_AAD), apiKeyMask: maskApiKey(rawKey) } : {}),
      model: this.settings.get('KSSO_AI_MODEL').trim() || 'gpt-4o-mini',
      temperature: this.settings.get('KSSO_AI_TEMPERATURE'),
      maxTokens: this.settings.get('KSSO_AI_MAX_TOKENS'),
      timeoutMs: Math.min(60000, this.settings.get('KSSO_AI_TIMEOUT_MS')),
      customInstructions: '',
      quotas: this.defaultQuotasFromEnv(),
      updatedAt: now,
      updatedBy: 'env:bootstrap',
    };

    await this.db.collection('ai_assistant_config').updateOne(
      { _id: CONFIG_ID },
      { $setOnInsert: seeded },
      { upsert: true },
    );
    return (await this.db.collection('ai_assistant_config').findOne({ _id: CONFIG_ID })) ?? seeded;
  }

  private unsealApiKey(doc: AiAssistantConfig): string {
    if (!doc.apiKeySealed) return '';
    try {
      return this.keys.open<string>(doc.apiKeySealed, API_KEY_AAD);
    } catch {
      return '';
    }
  }

  private async resolveOptionalPrincipal(req: Request): Promise<Principal | null> {
    if (!this.browser.cookie(req, 'portal')) return null;
    try {
      return await this.sessions.require(req, false);
    } catch {
      return null;
    }
  }

  private resolveActor(req: Request, principal: Principal | null): {
    actorType: 'anonymous' | 'user';
    actorKey: string;
    userId?: string;
    userEmail?: string;
    userName?: string;
    visitorLabel?: string;
    roles: Role[];
  } {
    if (principal) {
      return {
        actorType: 'user',
        actorKey: `user:${principal.user._id}`,
        userId: principal.user._id,
        userEmail: principal.user.email,
        userName: principal.user.name,
        roles: principal.roles,
      };
    }
    const browserRaw = this.browser.cookie(req, 'browser');
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const seed = browserRaw ? `b:${browserRaw}` : `ip:${ip}`;
    const digest = this.keys.digest('ai:visitor', seed);
    const shortId = digest.replace(/[^a-zA-Z0-9]/g, '').slice(-10).toLowerCase();
    return {
      actorType: 'anonymous',
      actorKey: `anon:${shortId}`,
      visitorLabel: `guest_${shortId.slice(0, 8)}`,
      roles: [],
    };
  }

  private async computeSubjectQuota(
    config: AiAssistantConfig,
    actor: ReturnType<AiAssistantService['resolveActor']>,
    now: Date,
  ): Promise<{ quota: QuotaSnapshot; globalUsedTokens: number; globalRemainingTokens: number }> {
    const dayKey = utcDayKey(now);
    const dayStart = startOfUtcDay(now);
    const isAdmin = actor.roles.some((r) => r !== 'user');
    const control = await this.db.collection('ai_subject_controls').findOne({ _id: actor.actorKey });

    const effectiveSince =
      control?.quotaResetAt && control.quotaResetAt > dayStart ? control.quotaResetAt : dayStart;

    const [subjectAgg, globalAgg] = await Promise.all([
      this.db
        .collection('ai_usage_events')
        .aggregate<{ tokens: number; requests: number }>([
          {
            $match: {
              actorKey: actor.actorKey,
              status: 'ok',
              createdAt: { $gte: effectiveSince },
            },
          },
          {
            $group: {
              _id: null,
              tokens: { $sum: '$totalTokens' },
              requests: { $sum: 1 },
            },
          },
        ])
        .toArray(),
      this.db
        .collection('ai_usage_events')
        .aggregate<{ tokens: number }>([
          {
            $match: {
              dayKey,
              status: 'ok',
            },
          },
          {
            $group: {
              _id: null,
              tokens: { $sum: '$totalTokens' },
            },
          },
        ])
        .toArray(),
    ]);

    const usedTokens = subjectAgg[0]?.tokens ?? 0;
    const usedRequests = subjectAgg[0]?.requests ?? 0;
    const globalUsedTokens = globalAgg[0]?.tokens ?? 0;
    const globalLimit = config.quotas.globalDailyTokens;
    const globalRemainingTokens = globalLimit > 0 ? Math.max(0, globalLimit - globalUsedTokens) : Number.MAX_SAFE_INTEGER;

    const adminFree = Boolean(isAdmin && config.quotas.adminExempt && control?.customDailyTokens == null);
    const baseTokenLimit =
      actor.actorType === 'user' ? config.quotas.userDailyTokens : config.quotas.anonymousDailyTokens;
    const rawLimitTokens =
      control?.customDailyTokens !== undefined && control.customDailyTokens !== null
        ? control.customDailyTokens
        : baseTokenLimit;
    const rawLimitRequests =
      actor.actorType === 'user' ? config.quotas.userDailyRequests : config.quotas.anonymousDailyRequests;

    const limitTokens = adminFree ? 0 : rawLimitTokens;
    const limitRequests = adminFree ? 0 : rawLimitRequests;
    const unlimited = limitTokens === 0 && limitRequests === 0;

    const remainingTokens = limitTokens > 0 ? Math.max(0, limitTokens - usedTokens) : 0;
    const remainingRequests = limitRequests > 0 ? Math.max(0, limitRequests - usedRequests) : 0;

    return {
      quota: {
        usedTokens,
        limitTokens,
        remainingTokens,
        usedRequests,
        limitRequests,
        remainingRequests,
        unlimited,
        blocked: Boolean(control?.blocked),
      },
      globalUsedTokens,
      globalRemainingTokens,
    };
  }

  async getPublicStatus(req: Request, rawPath: string | undefined, locale: 'vi' | 'en') {
    const config = await this.getOrBootstrapConfig();
    const principal = await this.resolveOptionalPrincipal(req);
    const actor = this.resolveActor(req, principal);
    const now = new Date();
    const { quota, globalRemainingTokens } = await this.computeSubjectQuota(config, actor, now);
    const configured = Boolean(config.baseUrl.trim() && config.model.trim());

    return {
      enabled: config.enabled && configured,
      configured,
      model: config.enabled && configured ? config.model : null,
      actorType: actor.actorType,
      isAdmin: actor.roles.some((r) => r !== 'user'),
      quota,
      globalExhausted: config.quotas.globalDailyTokens > 0 && globalRemainingTokens <= 0,
      suggestions: getSuggestionsForRoute(rawPath, locale),
    };
  }

  async chat(
    req: Request,
    input: z.infer<typeof aiChatInputSchema>,
  ): Promise<{
    reply: string;
    model: string;
    actorType: 'anonymous' | 'user';
    usage: {
      promptTokens: number;
      completionTokens: number;
      totalTokens: number;
      estimated: boolean;
      latencyMs: number;
    };
    quota: QuotaSnapshot;
    quickLinks: QuickLink[];
  }> {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    await this.rateLimit.take('ai-chat-ip', ip, 30, 60);

    const config = await this.getOrBootstrapConfig();
    if (!config.enabled || !config.baseUrl.trim()) {
      throw new ApiError(
        'ai_disabled',
        'Trợ lý AI hiện đang tạm tắt hoặc chưa cấu hình kết nối. Quản trị viên có thể bật tại /internal/ai.',
        503,
      );
    }

    const principal = await this.resolveOptionalPrincipal(req);
    const actor = this.resolveActor(req, principal);
    const now = new Date();
    const dayKey = utcDayKey(now);
    const { quota, globalUsedTokens, globalRemainingTokens } = await this.computeSubjectQuota(
      config,
      actor,
      now,
    );

    if (quota.blocked) {
      throw new ApiError(
        'ai_blocked',
        'Quyền sử dụng Trợ lý AI của phiên/tài khoản này đang bị tạm khóa bởi quản trị viên.',
        403,
      );
    }

    if (config.quotas.globalDailyTokens > 0 && globalRemainingTokens <= 0) {
      await this.recordUsageEvent({
        actor,
        routePath: normalizeRouteKey(input.currentPath),
        locale: input.locale,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'quota_exceeded',
        errorCode: 'global_daily_budget',
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: now,
      });
      throw new ApiError(
        'ai_quota_exceeded',
        'Hệ thống đã chạm ngân sách token AI trong ngày. Vui lòng thử lại vào ngày mai hoặc liên hệ quản trị viên.',
        429,
      );
    }

    if (
      !quota.unlimited &&
      ((quota.limitTokens > 0 && quota.remainingTokens <= 0) ||
        (quota.limitRequests > 0 && quota.remainingRequests <= 0))
    ) {
      await this.recordUsageEvent({
        actor,
        routePath: normalizeRouteKey(input.currentPath),
        locale: input.locale,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'quota_exceeded',
        errorCode: actor.actorType === 'anonymous' ? 'anonymous_quota_exceeded' : 'user_quota_exceeded',
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: now,
      });
      throw new ApiError(
        'ai_quota_exceeded',
        actor.actorType === 'anonymous'
          ? 'Bạn đã dùng hết hạn mức trợ lý AI dành cho khách ẩn danh hôm nay. Hãy đăng nhập Tài khoản KWork để có hạn mức cao hơn.'
          : 'Bạn đã dùng hết hạn mức token AI hôm nay. Hạn mức sẽ tự đặt lại sang ngày mới (UTC) hoặc bạn có thể nhờ quản trị viên cấp thêm.',
        429,
      );
    }

    const recentUserTurns = input.history
      .filter((h) => h.role === 'user')
      .slice(-3)
      .map((h) => h.content);

    const { systemPrompt, activeRouteKey } = buildSystemPrompt({
      origin: this.settings.origin,
      routePath: input.currentPath,
      locale: input.locale,
      actorType: actor.actorType,
      userName: actor.userName,
      roles: actor.roles,
      query: input.message,
      recentUserTurns,
      customInstructions: config.customInstructions,
    });

    const messages: OpenAiChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...input.history.slice(-10).map((turn) => ({
        role: turn.role,
        content: turn.content,
      })),
      { role: 'user', content: input.message },
    ];

    const apiKey = this.unsealApiKey(config);
    let result;
    try {
      result = await openAiChatCompletions({
        baseUrl: config.baseUrl,
        apiKey,
        model: config.model,
        messages,
        temperature: config.temperature,
        maxTokens: config.maxTokens,
        timeoutMs: config.timeoutMs,
      });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'ai_upstream_error';
      await this.recordUsageEvent({
        actor,
        routePath: activeRouteKey,
        locale: input.locale,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'error',
        errorCode: code,
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: new Date(),
      });
      await this.db.collection('ai_assistant_config').updateOne(
        { _id: CONFIG_ID },
        { $set: { lastError: err instanceof Error ? err.message.slice(0, 240) : 'Upstream error' } },
      ).catch(() => undefined);
      throw err;
    }

    const finishedAt = new Date();
    await this.recordUsageEvent({
      actor,
      routePath: activeRouteKey,
      locale: input.locale,
      model: result.model,
      promptTokens: result.promptTokens,
      completionTokens: result.completionTokens,
      totalTokens: result.totalTokens,
      estimated: result.estimated,
      latencyMs: result.latencyMs,
      status: 'ok',
      questionPreview: sanitizePreview(input.message),
      dayKey,
      createdAt: finishedAt,
    });

    // Trigger one-time daily budget alert when global usage crosses 85%
    const nextGlobalUsed = globalUsedTokens + result.totalTokens;
    if (
      config.quotas.globalDailyTokens > 0 &&
      nextGlobalUsed >= config.quotas.globalDailyTokens * 0.85 &&
      config.lastBudgetAlertDay !== dayKey
    ) {
      await this.db.collection('ai_assistant_config').updateOne(
        { _id: CONFIG_ID },
        { $set: { lastBudgetAlertDay: dayKey } },
      ).catch(() => undefined);
      await this.audit
        .record({
          actor: actor.userId ?? 'anonymous',
          target: CONFIG_ID,
          action: 'ai.quota_alert',
          metadata: {
            dayKey,
            usedTokens: nextGlobalUsed,
            budgetTokens: config.quotas.globalDailyTokens,
          },
        })
        .catch(() => undefined);
    }

    const isAdmin = actor.roles.some((r) => r !== 'user');
    const { cleanReply, quickLinks } = extractQuickLinks(result.content, isAdmin);

    const updatedQuota: QuotaSnapshot = {
      ...quota,
      usedTokens: quota.usedTokens + result.totalTokens,
      remainingTokens:
        quota.limitTokens > 0
          ? Math.max(0, quota.limitTokens - (quota.usedTokens + result.totalTokens))
          : 0,
      usedRequests: quota.usedRequests + 1,
      remainingRequests:
        quota.limitRequests > 0
          ? Math.max(0, quota.limitRequests - (quota.usedRequests + 1))
          : 0,
    };

    return {
      reply: cleanReply,
      model: result.model,
      actorType: actor.actorType,
      usage: {
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
        estimated: result.estimated,
        latencyMs: result.latencyMs,
      },
      quota: updatedQuota,
      quickLinks,
    };
  }

  async chatStream(
    req: Request,
    res: Response,
    input: z.infer<typeof aiChatInputSchema>,
  ): Promise<void> {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    await this.rateLimit.take('ai-chat-ip', ip, 30, 60);

    const config = await this.getOrBootstrapConfig();
    if (!config.enabled || !config.baseUrl.trim()) {
      throw new ApiError(
        'ai_disabled',
        'Trợ lý AI hiện đang tạm tắt hoặc chưa cấu hình kết nối. Quản trị viên có thể bật tại /internal/ai.',
        503,
      );
    }

    const principal = await this.resolveOptionalPrincipal(req);
    const actor = this.resolveActor(req, principal);
    const now = new Date();
    const dayKey = utcDayKey(now);
    const { quota, globalUsedTokens, globalRemainingTokens } = await this.computeSubjectQuota(
      config,
      actor,
      now,
    );

    if (quota.blocked) {
      throw new ApiError(
        'ai_blocked',
        'Quyền sử dụng Trợ lý AI của phiên/tài khoản này đang bị tạm khóa bởi quản trị viên.',
        403,
      );
    }

    if (config.quotas.globalDailyTokens > 0 && globalRemainingTokens <= 0) {
      await this.recordUsageEvent({
        actor,
        routePath: normalizeRouteKey(input.currentPath),
        locale: input.locale,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'quota_exceeded',
        errorCode: 'global_daily_budget',
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: now,
      });
      throw new ApiError(
        'ai_quota_exceeded',
        'Hệ thống đã chạm ngân sách token AI trong ngày. Vui lòng thử lại vào ngày mai hoặc liên hệ quản trị viên.',
        429,
      );
    }

    if (
      !quota.unlimited &&
      ((quota.limitTokens > 0 && quota.remainingTokens <= 0) ||
        (quota.limitRequests > 0 && quota.remainingRequests <= 0))
    ) {
      await this.recordUsageEvent({
        actor,
        routePath: normalizeRouteKey(input.currentPath),
        locale: input.locale,
        model: config.model,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        estimated: false,
        latencyMs: 0,
        status: 'quota_exceeded',
        errorCode: actor.actorType === 'anonymous' ? 'anonymous_quota_exceeded' : 'user_quota_exceeded',
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: now,
      });
      throw new ApiError(
        'ai_quota_exceeded',
        'Bạn đã dùng hết hạn mức token AI hôm nay. Vui lòng thử lại vào ngày mai hoặc liên hệ quản trị viên.',
        429,
      );
    }

    const recentUserTurns = input.history
      .filter((h) => h.role === 'user')
      .slice(-3)
      .map((h) => h.content);

    const { systemPrompt, activeRouteKey } = buildSystemPrompt({
      origin: this.settings.origin,
      routePath: input.currentPath,
      locale: input.locale,
      actorType: actor.actorType,
      userName: actor.userName,
      roles: actor.roles,
      query: input.message,
      recentUserTurns,
      customInstructions: config.customInstructions,
    });

    const messages: OpenAiChatMessage[] = [
      { role: 'system', content: systemPrompt },
      ...input.history.slice(-10).map((turn) => ({
        role: turn.role,
        content: turn.content,
      })),
      { role: 'user', content: input.message },
    ];

    // Switch response into unbuffered SSE streaming mode now that all pre-flight guards passed.
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-store, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const writeEvent = (event: string, payload: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onClose);

    // Hold back any trailing partial `[[nav:...]]` tag so users never see raw token syntax flicker.
    let pendingTail = '';
    const flushCleanDelta = (incoming: string) => {
      pendingTail += incoming;
      // Strip complete [[nav:...]] tokens silently (they will be emitted cleanly as quickLinks in `done`)
      pendingTail = pendingTail.replace(/\[\[nav:\/[a-z0-9/_-]*\|[^\]]{1,60}\]\]/gi, '');
      const openIdx = pendingTail.lastIndexOf('[');
      if (openIdx !== -1) {
        const tail = pendingTail.slice(openIdx);
        const maybeNavTag =
          tail === '[' ||
          tail === '[[' ||
          tail.startsWith('[[n') ||
          tail.startsWith('[[N') ||
          tail.startsWith('[[nav:');
        if (maybeNavTag && tail.length < 96) {
          const safePrefix = pendingTail.slice(0, openIdx);
          if (safePrefix) writeEvent('delta', { text: safePrefix });
          pendingTail = tail;
          return;
        }
      }
      if (pendingTail) {
        writeEvent('delta', { text: pendingTail });
        pendingTail = '';
      }
    };

    const apiKey = this.unsealApiKey(config);
    try {
      const result = await openAiChatCompletionsStream(
        {
          baseUrl: config.baseUrl,
          apiKey,
          model: config.model,
          messages,
          temperature: config.temperature,
          maxTokens: config.maxTokens,
          timeoutMs: config.timeoutMs,
          signal: abortController.signal,
        },
        flushCleanDelta,
      );

      if (pendingTail) {
        const cleanedTail = pendingTail.replace(/\[\[nav:\/[a-z0-9/_-]*\|[^\]]{1,60}\]\]/gi, '');
        if (cleanedTail) writeEvent('delta', { text: cleanedTail });
        pendingTail = '';
      }

      const finishedAt = new Date();
      await this.recordUsageEvent({
        actor,
        routePath: activeRouteKey,
        locale: input.locale,
        model: result.model,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        totalTokens: result.totalTokens,
        estimated: result.estimated,
        latencyMs: result.latencyMs,
        status: 'ok',
        questionPreview: sanitizePreview(input.message),
        dayKey,
        createdAt: finishedAt,
      });

      const nextGlobalUsed = globalUsedTokens + result.totalTokens;
      if (
        config.quotas.globalDailyTokens > 0 &&
        nextGlobalUsed >= config.quotas.globalDailyTokens * 0.85 &&
        config.lastBudgetAlertDay !== dayKey
      ) {
        await this.db.collection('ai_assistant_config').updateOne(
          { _id: CONFIG_ID },
          { $set: { lastBudgetAlertDay: dayKey } },
        ).catch(() => undefined);
        await this.audit
          .record({
            actor: actor.userId ?? 'anonymous',
            target: CONFIG_ID,
            action: 'ai.quota_alert',
            metadata: {
              dayKey,
              usedTokens: nextGlobalUsed,
              budgetTokens: config.quotas.globalDailyTokens,
            },
          })
          .catch(() => undefined);
      }

      const isAdmin = actor.roles.some((r) => r !== 'user');
      const { cleanReply, quickLinks } = extractQuickLinks(result.content, isAdmin);
      const updatedQuota: QuotaSnapshot = {
        ...quota,
        usedTokens: quota.usedTokens + result.totalTokens,
        remainingTokens:
          quota.limitTokens > 0
            ? Math.max(0, quota.limitTokens - (quota.usedTokens + result.totalTokens))
            : 0,
        usedRequests: quota.usedRequests + 1,
        remainingRequests:
          quota.limitRequests > 0
            ? Math.max(0, quota.limitRequests - (quota.usedRequests + 1))
            : 0,
      };

      writeEvent('done', {
        reply: cleanReply,
        model: result.model,
        actorType: actor.actorType,
        usage: {
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
          totalTokens: result.totalTokens,
          estimated: result.estimated,
          latencyMs: result.latencyMs,
        },
        quota: updatedQuota,
        quickLinks,
      });
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'ai_upstream_error';
      if (code !== 'ai_aborted') {
        await this.recordUsageEvent({
          actor,
          routePath: activeRouteKey,
          locale: input.locale,
          model: config.model,
          promptTokens: 0,
          completionTokens: 0,
          totalTokens: 0,
          estimated: false,
          latencyMs: 0,
          status: 'error',
          errorCode: code,
          questionPreview: sanitizePreview(input.message),
          dayKey,
          createdAt: new Date(),
        });
        await this.db.collection('ai_assistant_config').updateOne(
          { _id: CONFIG_ID },
          { $set: { lastError: err instanceof Error ? err.message.slice(0, 240) : 'Upstream stream error' } },
        ).catch(() => undefined);
        writeEvent('error', {
          code,
          message: err instanceof Error ? err.message : 'AI stream failed.',
        });
      }
    } finally {
      res.off('close', onClose);
      if (!res.writableEnded) res.end();
    }
  }

  private async recordUsageEvent(input: {
    actor: ReturnType<AiAssistantService['resolveActor']>;
    routePath: string;
    locale: 'vi' | 'en';
    model: string;
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
    estimated: boolean;
    latencyMs: number;
    status: 'ok' | 'error' | 'quota_exceeded';
    errorCode?: string;
    questionPreview: string;
    dayKey: string;
    createdAt: Date;
  }): Promise<void> {
    const doc: AiUsageEvent = {
      _id: randomUUID(),
      actorType: input.actor.actorType,
      actorKey: input.actor.actorKey,
      ...(input.actor.userId ? { userId: input.actor.userId } : {}),
      ...(input.actor.userEmail ? { userEmail: input.actor.userEmail } : {}),
      ...(input.actor.userName ? { userName: input.actor.userName } : {}),
      ...(input.actor.visitorLabel ? { visitorLabel: input.actor.visitorLabel } : {}),
      routePath: input.routePath,
      locale: input.locale,
      model: input.model,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      totalTokens: input.totalTokens,
      estimated: input.estimated,
      latencyMs: input.latencyMs,
      status: input.status,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      questionPreview: input.questionPreview,
      dayKey: input.dayKey,
      createdAt: input.createdAt,
    };
    await this.db.collection('ai_usage_events').insertOne(doc).catch((err: unknown) => {
      this.logger.warn(`Failed to persist AI usage event: ${err instanceof Error ? err.message : 'unknown'}`);
    });
  }

  private serializeConfigView(doc: AiAssistantConfig) {
    return {
      enabled: doc.enabled,
      baseUrl: doc.baseUrl,
      hasApiKey: Boolean(doc.apiKeySealed),
      apiKeyMask: doc.apiKeyMask ?? null,
      model: doc.model,
      temperature: doc.temperature,
      maxTokens: doc.maxTokens,
      timeoutMs: doc.timeoutMs,
      customInstructions: doc.customInstructions ?? '',
      quotas: doc.quotas,
      lastTestedAt: doc.lastTestedAt ? doc.lastTestedAt.toISOString() : null,
      lastTestOk: doc.lastTestOk ?? null,
      lastError: doc.lastError ?? null,
      updatedAt: doc.updatedAt.toISOString(),
      updatedBy: doc.updatedBy,
    };
  }

  private async summarizeRange(since?: Date): Promise<UsagePeriodSummary> {
    const match = since ? { createdAt: { $gte: since } } : {};
    const rows = await this.db
      .collection('ai_usage_events')
      .aggregate<{
        _id: { actorType: 'anonymous' | 'user'; status: 'ok' | 'error' | 'quota_exceeded' };
        tokens: number;
        promptTokens: number;
        completionTokens: number;
        count: number;
        latencySum: number;
      }>([
        { $match: match },
        {
          $group: {
            _id: { actorType: '$actorType', status: '$status' },
            tokens: { $sum: '$totalTokens' },
            promptTokens: { $sum: '$promptTokens' },
            completionTokens: { $sum: '$completionTokens' },
            count: { $sum: 1 },
            latencySum: { $sum: '$latencyMs' },
          },
        },
      ])
      .toArray();

    const summary: UsagePeriodSummary = {
      totalTokens: 0,
      promptTokens: 0,
      completionTokens: 0,
      requests: 0,
      anonymousTokens: 0,
      anonymousRequests: 0,
      userTokens: 0,
      userRequests: 0,
      errorCount: 0,
      quotaBlockedCount: 0,
      avgLatencyMs: 0,
    };
    let okCount = 0;
    let okLatencySum = 0;

    for (const r of rows) {
      if (r._id.status === 'ok') {
        summary.totalTokens += r.tokens;
        summary.promptTokens += r.promptTokens;
        summary.completionTokens += r.completionTokens;
        summary.requests += r.count;
        okCount += r.count;
        okLatencySum += r.latencySum;
        if (r._id.actorType === 'anonymous') {
          summary.anonymousTokens += r.tokens;
          summary.anonymousRequests += r.count;
        } else {
          summary.userTokens += r.tokens;
          summary.userRequests += r.count;
        }
      } else if (r._id.status === 'error') {
        summary.errorCount += r.count;
      } else if (r._id.status === 'quota_exceeded') {
        summary.quotaBlockedCount += r.count;
      }
    }
    summary.avgLatencyMs = okCount > 0 ? Math.round(okLatencySum / okCount) : 0;
    return summary;
  }

  async getAdminDashboard(principal: Principal) {
    const isAdmin = principal.roles.some((r) => r !== 'user');
    if (!isAdmin) throw new ApiError('forbidden', 'Administrator access is required.', 403);
    const canManage =
      principal.roles.includes('security_admin') || principal.roles.includes('super_admin');

    const config = await this.getOrBootstrapConfig();
    const now = new Date();
    const todayStart = startOfUtcDay(now);
    const since7d = daysAgoUtc(now, 6);
    const since14d = daysAgoUtc(now, 13);
    const since30d = daysAgoUtc(now, 29);

    const [today, range7d, range30d, allTime, dailyRaw, subjectRaw, controls, recentRaw] =
      await Promise.all([
        this.summarizeRange(todayStart),
        this.summarizeRange(since7d),
        this.summarizeRange(since30d),
        this.summarizeRange(undefined),
        this.db
          .collection('ai_usage_events')
          .aggregate<{
            _id: { dayKey: string; actorType: 'anonymous' | 'user' };
            tokens: number;
            requests: number;
          }>([
            { $match: { status: 'ok', createdAt: { $gte: since14d } } },
            {
              $group: {
                _id: { dayKey: '$dayKey', actorType: '$actorType' },
                tokens: { $sum: '$totalTokens' },
                requests: { $sum: 1 },
              },
            },
          ])
          .toArray(),
        this.db
          .collection('ai_usage_events')
          .aggregate<{
            _id: string;
            actorType: 'anonymous' | 'user';
            userId?: string;
            userEmail?: string;
            userName?: string;
            visitorLabel?: string;
            totalTokens: number;
            promptTokens: number;
            completionTokens: number;
            totalRequests: number;
            todayTokens: number;
            todayRequests: number;
            lastUsedAt: Date;
          }>([
            { $match: { status: 'ok' } },
            {
              $group: {
                _id: '$actorKey',
                actorType: { $first: '$actorType' },
                userId: { $last: '$userId' },
                userEmail: { $last: '$userEmail' },
                userName: { $last: '$userName' },
                visitorLabel: { $last: '$visitorLabel' },
                totalTokens: { $sum: '$totalTokens' },
                promptTokens: { $sum: '$promptTokens' },
                completionTokens: { $sum: '$completionTokens' },
                totalRequests: { $sum: 1 },
                todayTokens: {
                  $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, '$totalTokens', 0] },
                },
                todayRequests: {
                  $sum: { $cond: [{ $gte: ['$createdAt', todayStart] }, 1, 0] },
                },
                lastUsedAt: { $max: '$createdAt' },
              },
            },
            { $sort: { todayTokens: -1, totalTokens: -1 } },
            { $limit: 120 },
          ])
          .toArray(),
        this.db.collection('ai_subject_controls').find({}).limit(200).toArray(),
        this.db.collection('ai_usage_events').find({}).sort({ createdAt: -1 }).limit(50).toArray(),
      ]);

    // Build continuous 14-day series
    const dayMap = new Map<string, { dayKey: string; anonymousTokens: number; userTokens: number; totalTokens: number; requests: number }>();
    for (let i = 13; i >= 0; i--) {
      const k = utcDayKey(daysAgoUtc(now, i));
      dayMap.set(k, { dayKey: k, anonymousTokens: 0, userTokens: 0, totalTokens: 0, requests: 0 });
    }
    for (const row of dailyRaw) {
      const slot = dayMap.get(row._id.dayKey);
      if (!slot) continue;
      if (row._id.actorType === 'anonymous') slot.anonymousTokens += row.tokens;
      else slot.userTokens += row.tokens;
      slot.totalTokens += row.tokens;
      slot.requests += row.requests;
    }

    const controlMap = new Map<string, AiSubjectControl>(controls.map((c) => [c._id, c]));
    const userIds = [
      ...new Set(
        [...subjectRaw.map((s) => s.userId), ...controls.map((c) => c.userId)].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ];
    const userDocs = userIds.length
      ? await this.db
          .collection('users')
          .find({ _id: { $in: userIds } }, { projection: { _id: 1, name: 1, email: 1 } })
          .toArray()
      : [];
    const userById = new Map(userDocs.map((u) => [u._id, u]));

    // Ensure subjects with active controls (blocked or custom limits) appear even if 0 usage yet
    const seenKeys = new Set(subjectRaw.map((s) => s._id));
    for (const ctrl of controls) {
      if (seenKeys.has(ctrl._id)) continue;
      subjectRaw.push({
        _id: ctrl._id,
        actorType: ctrl.actorType,
        userId: ctrl.userId,
        visitorLabel: ctrl.visitorLabel,
        totalTokens: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalRequests: 0,
        todayTokens: 0,
        todayRequests: 0,
        lastUsedAt: ctrl.updatedAt,
      });
    }

    const usersList = [];
    const anonymousList = [];
    for (const item of subjectRaw) {
      const ctrl = controlMap.get(item._id);
      const effectiveDailyLimit =
        ctrl?.customDailyTokens !== undefined && ctrl.customDailyTokens !== null
          ? ctrl.customDailyTokens
          : item.actorType === 'user'
            ? config.quotas.userDailyTokens
            : config.quotas.anonymousDailyTokens;

      if (item.actorType === 'user') {
        const liveUser = item.userId ? userById.get(item.userId) : undefined;
        usersList.push({
          actorKey: item._id,
          userId: item.userId ?? item._id.replace(/^user:/, ''),
          name: liveUser?.name ?? item.userName ?? 'Thành viên',
          email: liveUser?.email ?? item.userEmail ?? '',
          todayTokens: item.todayTokens,
          todayRequests: item.todayRequests,
          totalTokens: item.totalTokens,
          promptTokens: item.promptTokens,
          completionTokens: item.completionTokens,
          totalRequests: item.totalRequests,
          lastUsedAt: item.lastUsedAt.toISOString(),
          blocked: Boolean(ctrl?.blocked),
          customDailyTokens: ctrl?.customDailyTokens ?? null,
          effectiveDailyLimit,
          quotaResetAt: ctrl?.quotaResetAt ? ctrl.quotaResetAt.toISOString() : null,
          note: ctrl?.note ?? '',
        });
      } else {
        anonymousList.push({
          actorKey: item._id,
          visitorLabel: item.visitorLabel ?? ctrl?.visitorLabel ?? item._id.replace(/^anon:/, 'guest_'),
          todayTokens: item.todayTokens,
          todayRequests: item.todayRequests,
          totalTokens: item.totalTokens,
          promptTokens: item.promptTokens,
          completionTokens: item.completionTokens,
          totalRequests: item.totalRequests,
          lastUsedAt: item.lastUsedAt.toISOString(),
          blocked: Boolean(ctrl?.blocked),
          customDailyTokens: ctrl?.customDailyTokens ?? null,
          effectiveDailyLimit,
          quotaResetAt: ctrl?.quotaResetAt ? ctrl.quotaResetAt.toISOString() : null,
          note: ctrl?.note ?? '',
        });
      }
    }

    return {
      canManage,
      config: this.serializeConfigView(config),
      summary: { today, range7d, range30d, allTime },
      dailySeries: [...dayMap.values()],
      users: usersList,
      anonymous: anonymousList,
      recentLogs: recentRaw.map((ev) => ({
        id: ev._id,
        actorType: ev.actorType,
        actorKey: ev.actorKey,
        actorLabel:
          ev.actorType === 'user'
            ? ev.userName || ev.userEmail || ev.userId || ev.actorKey
            : ev.visitorLabel || ev.actorKey,
        userEmail: ev.userEmail ?? null,
        routePath: ev.routePath,
        locale: ev.locale,
        model: ev.model,
        promptTokens: ev.promptTokens,
        completionTokens: ev.completionTokens,
        totalTokens: ev.totalTokens,
        estimated: ev.estimated,
        latencyMs: ev.latencyMs,
        status: ev.status,
        errorCode: ev.errorCode ?? null,
        questionPreview: ev.questionPreview,
        createdAt: ev.createdAt.toISOString(),
      })),
      knowledgeBase: KNOWLEDGE_BASE_CATALOG,
    };
  }

  async saveConfig(principal: Principal, input: z.infer<typeof saveAiConfigSchema>) {
    const existing = await this.getOrBootstrapConfig();
    const normalizedUrl = input.baseUrl.trim() ? normalizeOpenAiBaseUrl(input.baseUrl) : '';
    if (input.enabled && !normalizedUrl) {
      throw new ApiError('invalid_input', 'Please provide a valid HTTP or HTTPS /v1 endpoint URL before enabling AI.', 400);
    }

    const now = new Date();
    const nextDoc: AiAssistantConfig = {
      ...existing,
      enabled: input.enabled,
      baseUrl: normalizedUrl,
      model: input.model.trim(),
      temperature: input.temperature,
      maxTokens: input.maxTokens,
      timeoutMs: input.timeoutMs,
      customInstructions: input.customInstructions.trim(),
      quotas: input.quotas,
      updatedAt: now,
      updatedBy: principal.user._id,
    };

    if (input.clearApiKey) {
      delete nextDoc.apiKeySealed;
      delete nextDoc.apiKeyMask;
    } else if (input.apiKey && input.apiKey.trim()) {
      const cleanKey = input.apiKey.trim();
      nextDoc.apiKeySealed = this.keys.seal(cleanKey, API_KEY_AAD);
      nextDoc.apiKeyMask = maskApiKey(cleanKey);
    }

    await this.db
      .collection('ai_assistant_config')
      .replaceOne({ _id: CONFIG_ID }, nextDoc, { upsert: true });

    await this.audit.record({
      actor: principal.user._id,
      target: CONFIG_ID,
      action: 'ai.config_updated',
      metadata: {
        enabled: nextDoc.enabled,
        model: nextDoc.model,
        hasBaseUrl: Boolean(nextDoc.baseUrl),
        apiKeyChanged: Boolean(input.clearApiKey || input.apiKey?.trim()),
      },
    });

    return this.getAdminDashboard(principal);
  }

  async testConnection(
    actorId: string,
    override: z.infer<typeof testAiConnectionSchema> = {},
  ): Promise<{
    ok: boolean;
    model: string;
    latencyMs: number;
    replyPreview: string;
    promptTokens: number;
    completionTokens: number;
    error: string | null;
  }> {
    const doc = await this.getOrBootstrapConfig();
    const baseUrl = override.baseUrl?.trim() ? normalizeOpenAiBaseUrl(override.baseUrl) : doc.baseUrl;
    const apiKey = override.apiKey?.trim() ? override.apiKey.trim() : this.unsealApiKey(doc);
    const model = override.model?.trim() || doc.model;

    if (!baseUrl) {
      throw new ApiError('ai_not_configured', 'Endpoint URL chưa được cấu hình.', 400);
    }

    const now = new Date();
    try {
      const res = await openAiChatCompletions({
        baseUrl,
        apiKey,
        model,
        messages: [
          { role: 'system', content: 'Reply concisely with OK.' },
          { role: 'user', content: 'Connection health check. Reply OK.' },
        ],
        temperature: 0,
        maxTokens: 24,
        timeoutMs: Math.min(doc.timeoutMs, 25_000),
      });

      await this.db.collection('ai_assistant_config').updateOne(
        { _id: CONFIG_ID },
        {
          $set: { lastTestedAt: now, lastTestOk: true },
          $unset: { lastError: '' },
        },
      );
      await this.audit
        .record({
          actor: actorId,
          target: CONFIG_ID,
          action: 'ai.connection_tested',
          metadata: { model: res.model, latencyMs: res.latencyMs },
        })
        .catch(() => undefined);

      return {
        ok: true,
        model: res.model,
        latencyMs: res.latencyMs,
        replyPreview: res.content.slice(0, 120),
        promptTokens: res.promptTokens,
        completionTokens: res.completionTokens,
        error: null,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Connection failed.';
      await this.db.collection('ai_assistant_config').updateOne(
        { _id: CONFIG_ID },
        { $set: { lastTestedAt: now, lastTestOk: false, lastError: message.slice(0, 240) } },
      );
      return {
        ok: false,
        model,
        latencyMs: 0,
        replyPreview: '',
        promptTokens: 0,
        completionTokens: 0,
        error: message,
      };
    }
  }

  async fetchModels(override: z.infer<typeof listAiModelsSchema> = {}): Promise<{ models: string[] }> {
    const doc = await this.getOrBootstrapConfig();
    const baseUrl = override.baseUrl?.trim() ? normalizeOpenAiBaseUrl(override.baseUrl) : doc.baseUrl;
    const apiKey = override.apiKey?.trim() ? override.apiKey.trim() : this.unsealApiKey(doc);
    if (!baseUrl) {
      throw new ApiError('ai_not_configured', 'Endpoint URL chưa được cấu hình.', 400);
    }
    const models = await openAiListModels({ baseUrl, apiKey, timeoutMs: 15_000 });
    return { models };
  }

  async updateSubjectControl(
    actorId: string,
    input: z.infer<typeof aiSubjectControlSchema>,
  ): Promise<{ ok: true }> {
    await this.ensureCollections();
    const now = new Date();
    const existing = await this.db.collection('ai_subject_controls').findOne({ _id: input.actorKey });

    const userId =
      input.actorType === 'user' ? input.actorKey.replace(/^user:/, '') : undefined;
    const visitorLabel =
      input.actorType === 'anonymous'
        ? existing?.visitorLabel ?? input.actorKey.replace(/^anon:/, 'guest_')
        : undefined;

    const nextControl: AiSubjectControl = {
      _id: input.actorKey,
      actorType: input.actorType,
      ...(userId ? { userId } : {}),
      ...(visitorLabel ? { visitorLabel } : {}),
      blocked: input.blocked !== undefined ? input.blocked : Boolean(existing?.blocked),
      customDailyTokens:
        input.customDailyTokens !== undefined
          ? input.customDailyTokens
          : existing?.customDailyTokens ?? null,
      quotaResetAt: input.resetTodayQuota ? now : existing?.quotaResetAt,
      note: input.note !== undefined ? input.note : existing?.note ?? '',
      updatedAt: now,
      updatedBy: actorId,
    };

    await this.db
      .collection('ai_subject_controls')
      .replaceOne({ _id: input.actorKey }, nextControl, { upsert: true });

    await this.audit.record({
      actor: actorId,
      target: input.actorKey,
      action: 'ai.subject_updated',
      metadata: {
        actorType: input.actorType,
        blocked: nextControl.blocked,
        resetTodayQuota: Boolean(input.resetTodayQuota),
        customDailyTokens: nextControl.customDailyTokens ?? -1,
      },
    });
    return { ok: true };
  }

  // ==================== Telegram Super Admin Helpers ====================

  async getTelegramAiOverview() {
    const config = await this.getOrBootstrapConfig();
    const now = new Date();
    const [today, range7d, range30d, allTime] = await Promise.all([
      this.summarizeRange(startOfUtcDay(now)),
      this.summarizeRange(daysAgoUtc(now, 6)),
      this.summarizeRange(daysAgoUtc(now, 29)),
      this.summarizeRange(undefined),
    ]);
    return {
      config: this.serializeConfigView(config),
      today,
      range7d,
      range30d,
      allTime,
    };
  }

  async getTelegramTopConsumers(period: 'today' | '7d' | '30d' | 'all') {
    await this.ensureCollections();
    const now = new Date();
    const since =
      period === 'today'
        ? startOfUtcDay(now)
        : period === '7d'
          ? daysAgoUtc(now, 6)
          : period === '30d'
            ? daysAgoUtc(now, 29)
            : undefined;
    const summary = await this.summarizeRange(since);
    const match = since ? { status: 'ok' as const, createdAt: { $gte: since } } : { status: 'ok' as const };

    const [topUsers, topGuests] = await Promise.all([
      this.db
        .collection('ai_usage_events')
        .aggregate<{
          _id: string;
          userEmail?: string;
          userName?: string;
          tokens: number;
          requests: number;
        }>([
          { $match: { ...match, actorType: 'user' } },
          {
            $group: {
              _id: '$actorKey',
              userEmail: { $last: '$userEmail' },
              userName: { $last: '$userName' },
              tokens: { $sum: '$totalTokens' },
              requests: { $sum: 1 },
            },
          },
          { $sort: { tokens: -1 } },
          { $limit: 5 },
        ])
        .toArray(),
      this.db
        .collection('ai_usage_events')
        .aggregate<{
          _id: string;
          visitorLabel?: string;
          tokens: number;
          requests: number;
        }>([
          { $match: { ...match, actorType: 'anonymous' } },
          {
            $group: {
              _id: '$actorKey',
              visitorLabel: { $last: '$visitorLabel' },
              tokens: { $sum: '$totalTokens' },
              requests: { $sum: 1 },
            },
          },
          { $sort: { tokens: -1 } },
          { $limit: 5 },
        ])
        .toArray(),
    ]);

    return { summary, topUsers, topGuests };
  }

  async updateConfigFieldByTelegram(
    actorId: string,
    patch: {
      enabled?: boolean;
      baseUrl?: string;
      model?: string;
      apiKey?: string;
      quotas?: Partial<AiAssistantQuotas>;
    },
  ) {
    const existing = await this.getOrBootstrapConfig();
    const nextUrl =
      patch.baseUrl !== undefined
        ? patch.baseUrl.trim()
          ? normalizeOpenAiBaseUrl(patch.baseUrl)
          : ''
        : existing.baseUrl;
    const nextEnabled = patch.enabled !== undefined ? patch.enabled : existing.enabled;
    if (nextEnabled && !nextUrl) {
      throw new ApiError('invalid_input', 'Chưa có Endpoint Base URL hợp lệ — dùng /ai_url <url> trước khi bật AI.', 400);
    }

    const nextDoc: AiAssistantConfig = {
      ...existing,
      enabled: nextEnabled,
      baseUrl: nextUrl,
      model: patch.model !== undefined ? patch.model.trim() : existing.model,
      quotas: patch.quotas ? { ...existing.quotas, ...patch.quotas } : existing.quotas,
      updatedAt: new Date(),
      updatedBy: `telegram:${actorId}`,
    };

    if (patch.apiKey !== undefined) {
      const cleanKey = patch.apiKey.trim();
      if (!cleanKey || cleanKey === 'clear') {
        delete nextDoc.apiKeySealed;
        delete nextDoc.apiKeyMask;
      } else {
        nextDoc.apiKeySealed = this.keys.seal(cleanKey, API_KEY_AAD);
        nextDoc.apiKeyMask = maskApiKey(cleanKey);
      }
    }

    await this.db
      .collection('ai_assistant_config')
      .replaceOne({ _id: CONFIG_ID }, nextDoc, { upsert: true });

    await this.audit.record({
      actor: actorId,
      target: CONFIG_ID,
      action: 'ai.config_updated',
      metadata: {
        via: 'telegram',
        enabled: nextDoc.enabled,
        model: nextDoc.model,
        apiKeyChanged: patch.apiKey !== undefined,
      },
    });
    return this.serializeConfigView(nextDoc);
  }

  async resolveSubjectKeyForTelegram(identifier: string): Promise<{
    actorKey: string;
    actorType: 'anonymous' | 'user';
    display: string;
  }> {
    const clean = identifier.trim();
    if (clean.startsWith('anon:') || clean.startsWith('guest_')) {
      const rawKey = clean.startsWith('anon:') ? clean : `anon:${clean.slice('guest_'.length)}`;
      // Match exact or prefix in usage/controls
      const event = await this.db
        .collection('ai_usage_events')
        .findOne({ actorType: 'anonymous', $or: [{ actorKey: rawKey }, { visitorLabel: clean }] });
      const resolvedKey = event?.actorKey ?? rawKey;
      return {
        actorKey: resolvedKey,
        actorType: 'anonymous',
        display: event?.visitorLabel ?? clean,
      };
    }
    const user = clean.includes('@')
      ? await this.users.findByEmail(normalizeEmail(clean))
      : await this.users.findById(clean.replace(/^user:/, ''));
    if (!user) {
      throw new ApiError('not_found', `Không tìm thấy tài khoản hoặc khách ẩn danh "${clean}".`, 404);
    }
    return {
      actorKey: `user:${user._id}`,
      actorType: 'user',
      display: `${user.name} (${user.email})`,
    };
  }
}
