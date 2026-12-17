import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import { z } from 'zod';
import { auditMetadata, readAuditPage } from '../audit/audit-query.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthorizationService } from '../authorization/authorization.service.js';
import { roleSchema } from '../common/api-input.js';
import { ApiError } from '../common/errors.js';
import { normalizeEmail } from '../common/validation.js';
import { Settings } from '../config/settings.js';
import { ResetRequestsService } from '../credentials/reset-requests.service.js';
import { Database } from '../database/database.service.js';
import { retained } from '../database/deadline.js';
import type { AuditEvent, Role, TelegramBotConfig, User } from '../database/entities.js';
import { HealthService } from '../health/health.service.js';
import { OutboxService } from '../mail/mail.service.js';
import { RevocationService } from '../oidc/revocation.service.js';
import type { Principal } from '../portal/sessions.service.js';
import { KeyringService } from '../security/keyring.service.js';
import { AdminConsoleService } from '../users/admin-console.service.js';
import { AdminService } from '../users/admin.service.js';
import { hasVerifiedEmail, verifiedEmailFilter } from '../users/email-verification.js';
import { UsersService } from '../users/users.service.js';
import { ClientsService } from '../clients/clients.service.js';
import { AiAssistantService } from '../ai/ai-assistant.service.js';
import {
  escapeTelegramHtml,
  maskBotToken,
  telegramAnswerCallback,
  telegramDeleteWebhook,
  telegramGetMe,
  telegramGetUpdates,
  telegramSendMessage,
  telegramSetMyCommands,
  telegramSetWebhook,
  type InlineKeyboardMarkup,
  type TelegramUpdate,
} from './telegram-api.client.js';

const CONFIG_ID = 'default';
const BOT_TOKEN_AAD = 'telegram:bot_token';
const WEBHOOK_SECRET_AAD = 'telegram:webhook_secret';
const WEBHOOK_SECRET_PURPOSE = 'telegram_webhook_secret';

export const TELEGRAM_COMMANDS: ReadonlyArray<{ command: string; description: string; usage: string }> = [
  { command: 'start', description: 'Bảng điều khiển Super Admin & menu nút nhanh', usage: '/start' },
  { command: 'overview', description: 'Tổng quan IAM, 2FA, phiên live & cảnh báo 24h', usage: '/overview' },
  { command: 'users', description: 'Tìm kiếm danh bạ thành viên', usage: '/users [từ khóa]' },
  { command: 'user', description: 'Xem hồ sơ Identity 360° & thao tác nhanh', usage: '/user <email|userId>' },
  { command: 'invite', description: 'Mời thành viên mới trực tiếp từ Telegram', usage: '/invite <email> <role> <Tên>' },
  { command: 'suspend', description: 'Tạm khóa tài khoản & ngắt mọi phiên', usage: '/suspend <email|userId>' },
  { command: 'unsuspend', description: 'Mở khóa lại tài khoản', usage: '/unsuspend <email|userId>' },
  { command: 'role', description: 'Gán hoặc gỡ vai trò RBAC (kể cả super_admin)', usage: '/role <email> <add|remove> <role>' },
  { command: 'sessions', description: 'Xem phiên trình duyệt toàn tổ chức', usage: '/sessions [từ khóa]' },
  { command: 'revoke_session', description: 'Ngắt ngay một phiên trình duyệt', usage: '/revoke_session <sessionId>' },
  { command: 'clients', description: 'Danh sách ứng dụng OIDC & bật/tắt nhanh', usage: '/clients' },
  { command: 'recoveries', description: 'Yêu cầu khôi phục 2FA & duyệt khẩn cấp', usage: '/recoveries' },
  { command: 'approve', description: 'Phê duyệt khẩn cấp khôi phục 2FA (Super Admin)', usage: '/approve <recoveryId>' },
  { command: 'mcp', description: 'Quản lý & thu hồi MCP Access Tokens', usage: '/mcp' },
  { command: 'ai', description: 'Trạng thái AI Chatbot, endpoint, model & token hôm nay', usage: '/ai' },
  { command: 'ai_stats', description: 'Thống kê token AI (khách ẩn danh vs user hệ thống)', usage: '/ai_stats [today|7d|30d|all]' },
  { command: 'ai_on', description: 'Bật trợ lý AI Chatbot toàn trang', usage: '/ai_on' },
  { command: 'ai_off', description: 'Tắt tạm trợ lý AI Chatbot', usage: '/ai_off' },
  { command: 'ai_url', description: 'Đổi OpenAI HTTP/HTTPS /v1 Endpoint URL', usage: '/ai_url <http(s)://.../v1>' },
  { command: 'ai_model', description: 'Đổi tên Model AI đang dùng', usage: '/ai_model <model>' },
  { command: 'ai_key', description: 'Cập nhật API Key Bearer Token (hoặc "clear")', usage: '/ai_key <api_key|clear>' },
  { command: 'ai_quota', description: 'Đặt hạn mức token/ngày: khách ẩn danh, user, tổng', usage: '/ai_quota <anon> <user> [global]' },
  { command: 'ai_test', description: 'Kiểm tra kết nối trực tiếp tới AI endpoint', usage: '/ai_test' },
  { command: 'ai_reset', description: 'Đặt lại hạn mức AI hôm nay cho user/khách', usage: '/ai_reset <email|guest_...>' },
  { command: 'ai_block', description: 'Chặn dùng AI cho user hoặc khách ẩn danh', usage: '/ai_block <email|guest_...>' },
  { command: 'ai_unblock', description: 'Bỏ chặn dùng AI cho user hoặc khách ẩn danh', usage: '/ai_unblock <email|guest_...>' },
  { command: 'audit', description: 'Nhật ký kiểm toán bảo mật mới nhất', usage: '/audit [số dòng]' },
  { command: 'health', description: 'Tình trạng MongoDB, OIDC, Outbox & JWKS', usage: '/health' },
  { command: 'whoami', description: 'Xem Chat ID và danh tính Super Admin gắn kết', usage: '/whoami' },
];

export const telegramAlertsSchema = z.object({
  enabled: z.boolean().default(true),
  authFailures: z.boolean().default(true),
  recoveryRequests: z.boolean().default(true),
  adminChanges: z.boolean().default(true),
  mcpEvents: z.boolean().default(true),
}).strict();

export const saveTelegramConfigSchema = z.object({
  enabled: z.boolean(),
  mode: z.enum(['polling', 'webhook']).default('polling'),
  botToken: z.string().trim().max(200).optional(),
  superAdminUserId: z.uuid().optional(),
  allowedChatIds: z.array(z.string().trim().regex(/^-?\d{3,20}$/, 'Telegram Chat ID must be numeric.')).max(20),
  alerts: telegramAlertsSchema,
}).strict();

export const verifyTelegramTokenSchema = z.object({
  botToken: z.string().trim().min(15).max(200),
}).strict();

export const testTelegramMessageSchema = z.object({
  chatId: z.string().trim().regex(/^-?\d{3,20}$/).optional(),
}).strict();

const AUTH_FAILURE_ACTIONS = new Set([
  'authentication.password_failed',
  'authentication.mfa_failed',
  'authentication.recovery_failed',
  'authentication.google_failed',
]);

const RECOVERY_ACTIONS = new Set([
  'recovery.requested',
  'recovery.reviewed',
  'recovery.completed',
  'recovery.emergency_completed',
  'recovery.cancelled',
]);

const ADMIN_CHANGE_ACTIONS = new Set([
  'admin.account_suspended',
  'admin.account_active',
  'admin.role_assigned',
  'admin.role_revoked',
  'admin.invitation_revoked',
  'client.disabled',
  'client.secret_rotated',
  'account.invited',
  'telegram.unauthorized_access',
  'ai.config_updated',
  'ai.subject_updated',
  'ai.quota_alert',
]);

const MCP_ALERT_ACTIONS = new Set([
  'mcp.token_created',
  'mcp.token_revoked',
  'mcp.oauth_authorized',
]);

function mainMenuKeyboard(): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: '📊 Tổng quan IAM', callback_data: 'nav:overview' },
        { text: '🩺 Sức khỏe hệ thống', callback_data: 'nav:health' },
      ],
      [
        { text: '👥 Danh bạ Users', callback_data: 'nav:users' },
        { text: '🖥 Phiên Live', callback_data: 'nav:sessions' },
      ],
      [
        { text: '🔑 Khôi phục 2FA', callback_data: 'nav:recoveries' },
        { text: '🧩 Ứng dụng OIDC', callback_data: 'nav:clients' },
      ],
      [
        { text: '🤖 MCP Tokens', callback_data: 'nav:mcp' },
        { text: '🧠 AI & Token', callback_data: 'nav:ai' },
      ],
      [
        { text: '📜 Audit 10 dòng', callback_data: 'nav:audit' },
      ],
    ],
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

@Injectable()
export class TelegramBotService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TelegramBotService.name);
  private collectionReady = false;
  private pollAbort: AbortController | null = null;
  private pollingActive = false;
  private unsubscribeAudit: (() => void) | null = null;
  private readonly alertTimestamps: number[] = [];
  private cachedAlertConfig: { expiresAt: number; doc: TelegramBotConfig | null } = {
    expiresAt: 0,
    doc: null,
  };

  constructor(
    private readonly db: Database,
    private readonly settings: Settings,
    private readonly keys: KeyringService,
    private readonly auth: AuthorizationService,
    private readonly users: UsersService,
    private readonly admin: AdminService,
    private readonly adminConsole: AdminConsoleService,
    private readonly clients: ClientsService,
    private readonly health: HealthService,
    private readonly revocations: RevocationService,
    private readonly resets: ResetRequestsService,
    private readonly outbox: OutboxService,
    private readonly audit: AuditService,
    private readonly ai: AiAssistantService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.unsubscribeAudit = this.audit.onEvent((event) => {
      void this.dispatchRealtimeAlert(event);
    });
    if (this.settings.get('NODE_ENV') === 'test') return;
    void this.syncRuntimeFromDb().catch((err: unknown) => {
      this.logger.warn(`Telegram bot startup sync skipped: ${err instanceof Error ? err.message : 'unknown'}`);
    });
  }

  onModuleDestroy(): void {
    this.stopPolling();
    this.unsubscribeAudit?.();
    this.unsubscribeAudit = null;
  }

  private async ensureCollection(): Promise<void> {
    if (this.collectionReady || !this.db.connection.db) return;
    try {
      await this.db.connection.db.createCollection('telegram_bot_config');
    } catch (err) {
      if (!(err instanceof MongoServerError && err.code === 48)) {
        // Ignore NamespaceExists (48) or restricted createCollection.
      }
    }
    this.collectionReady = true;
  }

  private async loadConfigDoc(): Promise<TelegramBotConfig | null> {
    await this.ensureCollection();
    return this.db.collection('telegram_bot_config').findOne({ _id: CONFIG_ID });
  }

  private invalidateConfigCache(): void {
    this.cachedAlertConfig = { expiresAt: 0, doc: null };
  }

  private unsealBotToken(doc: TelegramBotConfig): string | null {
    if (!doc.botTokenSealed) return null;
    try {
      return this.keys.open<string>(doc.botTokenSealed, BOT_TOKEN_AAD);
    } catch {
      return null;
    }
  }

  private get webhookUrl(): string {
    return `${this.settings.origin.replace(/\/$/, '')}/api/v1/telegram/webhook`;
  }

  private isHttpsPublicOrigin(): boolean {
    try {
      const u = new URL(this.settings.origin);
      return u.protocol === 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    } catch {
      return false;
    }
  }

  private async bootstrapConfigFromEnvIfAbsent(): Promise<TelegramBotConfig | null> {
    const rawToken = this.settings.get('KSSO_TELEGRAM_BOT_TOKEN').trim();
    if (!rawToken) return null;

    const superEmail = this.settings.get('KSSO_TELEGRAM_SUPER_ADMIN_EMAIL').trim();
    let superAdminUser = superEmail ? await this.users.findByEmail(normalizeEmail(superEmail)) : null;
    if (!superAdminUser) {
      const [firstSuper] = await this.db.collection('role_assignments').aggregate<{ userId: string }>([
        { $match: { role: 'super_admin', scope: 'global' } },
        { $limit: 1 },
        { $project: { _id: 0, userId: 1 } },
      ]).toArray();
      if (firstSuper) superAdminUser = await this.users.findById(firstSuper.userId);
    }
    if (!superAdminUser) return null;

    const allowedChatIds = [
      ...new Set(
        this.settings
          .get('KSSO_TELEGRAM_ALLOWED_CHAT_IDS')
          .split(/[\s,;]+/)
          .map((s) => s.trim())
          .filter((id) => /^-?\d{3,20}$/.test(id)),
      ),
    ];
    const secretRaw = this.settings.get('KSSO_TELEGRAM_WEBHOOK_SECRET').trim() || this.keys.random(32);
    const verifiedBot = await telegramGetMe(rawToken).catch(() => null);
    const now = new Date();
    const alertsEnabled = this.settings.get('KSSO_TELEGRAM_ALERTS_ENABLED');

    const seeded: TelegramBotConfig = {
      _id: CONFIG_ID,
      enabled: this.settings.get('KSSO_TELEGRAM_ENABLED'),
      mode: this.settings.get('KSSO_TELEGRAM_MODE'),
      botTokenSealed: this.keys.seal(rawToken, BOT_TOKEN_AAD),
      botTokenMask: maskBotToken(rawToken),
      botId: verifiedBot?.id,
      botUsername: verifiedBot?.username,
      botName: verifiedBot?.firstName,
      webhookSecretSealed: this.keys.seal(secretRaw, WEBHOOK_SECRET_AAD),
      webhookSecretDigest: this.keys.digest(WEBHOOK_SECRET_PURPOSE, secretRaw),
      superAdminUserId: superAdminUser._id,
      allowedChatIds,
      alerts: {
        enabled: alertsEnabled,
        authFailures: alertsEnabled,
        recoveryRequests: alertsEnabled,
        adminChanges: alertsEnabled,
        mcpEvents: alertsEnabled,
      },
      commandsHandled: 0,
      alertsSent: 0,
      updatedAt: now,
      updatedBy: 'env:bootstrap',
    };

    await this.db.collection('telegram_bot_config').updateOne(
      { _id: CONFIG_ID },
      { $setOnInsert: seeded },
      { upsert: true },
    );
    return this.db.collection('telegram_bot_config').findOne({ _id: CONFIG_ID });
  }

  private async syncRuntimeFromDb(): Promise<void> {
    this.stopPolling();
    let doc = await this.loadConfigDoc();
    if (!doc) {
      doc = await this.bootstrapConfigFromEnvIfAbsent();
    }
    this.invalidateConfigCache();
    if (!doc || !doc.enabled) return;
    const token = this.unsealBotToken(doc);
    if (!token) return;

    await telegramSetMyCommands(
      token,
      TELEGRAM_COMMANDS.map((c) => ({ command: c.command, description: c.description })),
    ).catch(() => undefined);

    if (doc.mode === 'polling') {
      await telegramDeleteWebhook(token).catch(() => undefined);
      this.startPollingLoop(token, doc.lastPollOffset);
    }
  }

  private stopPolling(): void {
    if (this.pollAbort) {
      this.pollAbort.abort();
      this.pollAbort = null;
    }
    this.pollingActive = false;
  }

  private startPollingLoop(token: string, initialOffset?: number): void {
    this.stopPolling();
    const abort = new AbortController();
    this.pollAbort = abort;
    this.pollingActive = true;

    void (async () => {
      let offset = initialOffset;
      let backoffMs = 2000;
      while (!abort.signal.aborted) {
        try {
          const updates = await telegramGetUpdates(token, offset, 25, abort.signal);
          backoffMs = 2000;
          const now = new Date();
          await this.db.collection('telegram_bot_config').updateOne(
            { _id: CONFIG_ID },
            { $set: { lastConnectedAt: now }, $unset: { lastError: '' } },
          ).catch(() => undefined);

          for (const upd of updates) {
            offset = upd.update_id + 1;
            await this.db.collection('telegram_bot_config').updateOne(
              { _id: CONFIG_ID },
              { $set: { lastPollOffset: offset } },
            ).catch(() => undefined);
            await this.processUpdate(token, upd);
          }
        } catch (err) {
          if (abort.signal.aborted) break;
          const message = err instanceof Error ? err.message : 'Telegram polling error';
          await this.db.collection('telegram_bot_config').updateOne(
            { _id: CONFIG_ID },
            { $set: { lastError: message.slice(0, 240) } },
          ).catch(() => undefined);
          await sleep(backoffMs, abort.signal);
          backoffMs = Math.min(backoffMs * 2, 30_000);
        }
      }
      if (this.pollAbort === abort) {
        this.pollingActive = false;
      }
    })();
  }

  async getAdminView(principal: Principal) {
    const superAdminStatus = await this.admin.getSuperAdminStatus(principal);
    if (!superAdminStatus.isSuperAdmin) {
      return {
        superAdminStatus,
        config: null,
        webhookUrl: this.webhookUrl,
        httpsOriginReady: this.isHttpsPublicOrigin(),
        commands: TELEGRAM_COMMANDS,
        recentActivity: [],
      };
    }

    const doc = await this.loadConfigDoc();
    const [boundUser, recentAudit] = await Promise.all([
      doc?.superAdminUserId ? this.users.findById(doc.superAdminUserId) : Promise.resolve(null),
      this.db
        .collection('audit_events')
        .find(
          { ...retained, action: { $regex: '^telegram\\.' } },
          {
            projection: {
              eventId: 1,
              at: 1,
              actor: 1,
              target: 1,
              action: 1,
              outcome: 1,
              requestId: 1,
              metadata: 1,
            },
          },
        )
        .sort({ at: -1, _id: -1 })
        .limit(25)
        .toArray(),
    ]);

    return {
      superAdminStatus,
      webhookUrl: this.webhookUrl,
      httpsOriginReady: this.isHttpsPublicOrigin(),
      commands: TELEGRAM_COMMANDS,
      config: doc
        ? {
            enabled: doc.enabled,
            mode: doc.mode,
            hasBotToken: Boolean(doc.botTokenSealed),
            botTokenMask: doc.botTokenMask ?? null,
            botId: doc.botId ?? null,
            botUsername: doc.botUsername ?? null,
            botName: doc.botName ?? null,
            hasWebhookSecret: Boolean(doc.webhookSecretDigest),
            superAdminUserId: doc.superAdminUserId,
            superAdminEmail: boundUser?.email ?? null,
            superAdminName: boundUser?.name ?? null,
            allowedChatIds: doc.allowedChatIds,
            alerts: doc.alerts,
            pollingActive: this.pollingActive,
            lastConnectedAt: doc.lastConnectedAt instanceof Date ? doc.lastConnectedAt.toISOString() : null,
            lastError: doc.lastError ?? null,
            commandsHandled: doc.commandsHandled ?? 0,
            alertsSent: doc.alertsSent ?? 0,
            updatedAt: doc.updatedAt.toISOString(),
          }
        : {
            enabled: false,
            mode: 'polling' as const,
            hasBotToken: false,
            botTokenMask: null,
            botId: null,
            botUsername: null,
            botName: null,
            hasWebhookSecret: false,
            superAdminUserId: principal.user._id,
            superAdminEmail: principal.user.email,
            superAdminName: principal.user.name,
            allowedChatIds: [],
            alerts: {
              enabled: true,
              authFailures: true,
              recoveryRequests: true,
              adminChanges: true,
              mcpEvents: true,
            },
            pollingActive: false,
            lastConnectedAt: null,
            lastError: null,
            commandsHandled: 0,
            alertsSent: 0,
            updatedAt: null,
          },
      recentActivity: recentAudit.map((row) => ({
        eventId: row.eventId,
        at: row.at instanceof Date ? row.at.toISOString() : new Date().toISOString(),
        actor: row.actor,
        target: row.target,
        action: row.action,
        outcome: row.outcome,
        requestId: row.requestId ?? undefined,
        metadata: auditMetadata(row.metadata, row.action),
      })),
    };
  }

  async verifyToken(rawToken: string) {
    try {
      return await telegramGetMe(rawToken);
    } catch (err) {
      throw new ApiError(
        'invalid_input',
        `Telegram Bot Token không hợp lệ hoặc không kết nối được: ${err instanceof Error ? err.message : 'unknown error'}`,
        400,
      );
    }
  }

  async saveConfig(principal: Principal, input: z.infer<typeof saveTelegramConfigSchema>) {
    await this.ensureCollection();
    const existing = await this.loadConfigDoc();

    const newRawToken = input.botToken?.trim() || undefined;
    let verifiedBot: { id: string; username: string; firstName: string } | null = null;
    if (newRawToken) {
      verifiedBot = await this.verifyToken(newRawToken);
    }

    const effectiveToken = newRawToken ?? (existing ? this.unsealBotToken(existing) : null);
    if (input.enabled && !effectiveToken) {
      throw new ApiError('invalid_input', 'Bot Token is required before enabling Telegram Super Admin Bot.', 400);
    }
    if (input.enabled && input.mode === 'webhook' && !this.isHttpsPublicOrigin()) {
      throw new ApiError(
        'invalid_input',
        'Telegram Webhook requires a public HTTPS KSSO_PUBLIC_ORIGIN. Use Long Polling mode on localhost.',
        400,
      );
    }

    const uniqueChatIds = [...new Set(input.allowedChatIds)];
    let webhookSecretRaw = existing?.webhookSecretSealed
      ? this.keys.open<string>(existing.webhookSecretSealed, WEBHOOK_SECRET_AAD)
      : undefined;
    let webhookSecretSealed = existing?.webhookSecretSealed;
    let webhookSecretDigest = existing?.webhookSecretDigest;
    if (!webhookSecretRaw || !webhookSecretSealed || !webhookSecretDigest) {
      webhookSecretRaw = this.settings.get('KSSO_TELEGRAM_WEBHOOK_SECRET').trim() || this.keys.random(32);
      webhookSecretSealed = this.keys.seal(webhookSecretRaw, WEBHOOK_SECRET_AAD);
      webhookSecretDigest = this.keys.digest(WEBHOOK_SECRET_PURPOSE, webhookSecretRaw);
    }

    const targetSuperAdminId = input.superAdminUserId ?? existing?.superAdminUserId ?? principal.user._id;

    await this.db.transaction(async (session) => {
      const current = await this.auth.lock(principal, session, {
        permission: 'system:super_admin',
        fresh: true,
        mfa: true,
      });
      const boundUser = await this.users.active(targetSuperAdminId, session);
      const boundRoles = await this.users.roles(boundUser._id, session);
      if (!boundRoles.includes('super_admin')) {
        throw new ApiError('invalid_input', 'The bound Telegram bot account must hold the super_admin role.', 400);
      }

      const now = await this.db.primaryTime(session);
      const nextDoc: TelegramBotConfig = {
        _id: CONFIG_ID,
        enabled: input.enabled,
        mode: input.mode,
        botTokenSealed: newRawToken ? this.keys.seal(newRawToken, BOT_TOKEN_AAD) : existing?.botTokenSealed,
        botTokenMask: newRawToken ? maskBotToken(newRawToken) : existing?.botTokenMask,
        botId: verifiedBot?.id ?? existing?.botId,
        botUsername: verifiedBot?.username ?? existing?.botUsername,
        botName: verifiedBot?.firstName ?? existing?.botName,
        webhookSecretSealed,
        webhookSecretDigest,
        superAdminUserId: boundUser._id,
        allowedChatIds: uniqueChatIds,
        alerts: input.alerts,
        lastPollOffset: existing?.lastPollOffset,
        lastConnectedAt: existing?.lastConnectedAt,
        commandsHandled: existing?.commandsHandled ?? 0,
        alertsSent: existing?.alertsSent ?? 0,
        updatedAt: now,
        updatedBy: current.user._id,
      };

      await this.db.collection('telegram_bot_config').replaceOne(
        { _id: CONFIG_ID },
        nextDoc,
        { upsert: true, session },
      );

      await this.audit.record(
        {
          actor: current.user._id,
          target: boundUser._id,
          action: 'telegram.config_updated',
          metadata: { method: input.mode, count: uniqueChatIds.length },
        },
        session,
      );
      return true;
    });

    this.invalidateConfigCache();

    // Apply Telegram transport immediately after transaction commits.
    this.stopPolling();
    if (input.enabled && effectiveToken) {
      await telegramSetMyCommands(
        effectiveToken,
        TELEGRAM_COMMANDS.map((c) => ({ command: c.command, description: c.description })),
      ).catch(() => undefined);

      if (input.mode === 'webhook') {
        try {
          await telegramSetWebhook(effectiveToken, this.webhookUrl, webhookSecretRaw);
          await this.db.collection('telegram_bot_config').updateOne(
            { _id: CONFIG_ID },
            { $set: { lastConnectedAt: new Date() }, $unset: { lastError: '' } },
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'setWebhook failed';
          await this.db.collection('telegram_bot_config').updateOne(
            { _id: CONFIG_ID },
            { $set: { lastError: msg.slice(0, 240) } },
          );
          throw new ApiError('unavailable', `Không thể đăng ký Telegram Webhook: ${msg}`, 502);
        }
      } else {
        await telegramDeleteWebhook(effectiveToken).catch(() => undefined);
        this.startPollingLoop(effectiveToken, existing?.lastPollOffset);
      }
    }

    return this.getAdminView(principal);
  }

  async rotateWebhookSecret(principal: Principal) {
    await this.ensureCollection();
    const existing = await this.loadConfigDoc();
    if (!existing) throw new ApiError('not_found', 'Telegram bot is not configured yet.', 404);

    const newSecret = this.keys.random(32);
    const sealed = this.keys.seal(newSecret, WEBHOOK_SECRET_AAD);
    const digest = this.keys.digest(WEBHOOK_SECRET_PURPOSE, newSecret);

    await this.db.transaction(async (session) => {
      const current = await this.auth.lock(principal, session, {
        permission: 'system:super_admin',
        fresh: true,
        mfa: true,
      });
      const now = await this.db.primaryTime(session);
      await this.db.collection('telegram_bot_config').updateOne(
        { _id: CONFIG_ID },
        { $set: { webhookSecretSealed: sealed, webhookSecretDigest: digest, updatedAt: now, updatedBy: current.user._id } },
        { session },
      );
      await this.audit.record(
        { actor: current.user._id, target: CONFIG_ID, action: 'telegram.secret_rotated' },
        session,
      );
      return true;
    });

    this.invalidateConfigCache();
    const token = this.unsealBotToken(existing);
    if (existing.enabled && existing.mode === 'webhook' && token && this.isHttpsPublicOrigin()) {
      await telegramSetWebhook(token, this.webhookUrl, newSecret);
    }
    return { rotated: true };
  }

  async sendTestMessage(principal: Principal, chatIdOverride?: string) {
    const doc = await this.loadConfigDoc();
    if (!doc) throw new ApiError('not_found', 'Save your Telegram Bot configuration first.', 404);
    const token = this.unsealBotToken(doc);
    if (!token) throw new ApiError('invalid_input', 'Bot Token is missing.', 400);

    const targets = chatIdOverride ? [chatIdOverride] : doc.allowedChatIds;
    if (targets.length === 0) {
      throw new ApiError('invalid_input', 'Add at least one allowed Super Admin Telegram Chat ID first.', 400);
    }

    const text = [
      '👑 <b>K-SSO Super Admin Bot — Kết nối thành công!</b>',
      '',
      `• Tài khoản kiểm thử: <b>${escapeTelegramHtml(principal.user.name)}</b> (<code>${escapeTelegramHtml(principal.user.email)}</code>)`,
      `• Chế độ: <code>${doc.mode.toUpperCase()}</code> · Trạng thái: <b>${doc.enabled ? 'Đang bật' : 'Đang tắt'}</b>`,
      `• Thời gian UTC: <code>${new Date().toISOString()}</code>`,
      '',
      'Chọn nút bên dưới hoặc gõ /start để mở bảng điều khiển Super Admin.',
    ].join('\n');

    let delivered = 0;
    const errors: string[] = [];
    for (const chatId of targets) {
      try {
        await telegramSendMessage(token, chatId, text, mainMenuKeyboard());
        delivered += 1;
      } catch (err) {
        errors.push(`Chat ${chatId}: ${err instanceof Error ? err.message : 'failed'}`);
      }
    }

    if (delivered === 0) {
      throw new ApiError('unavailable', `Không gửi được tin nhắn tới Telegram: ${errors.join('; ')}`, 502);
    }
    await this.db.collection('telegram_bot_config').updateOne(
      { _id: CONFIG_ID },
      { $set: { lastConnectedAt: new Date() }, $unset: { lastError: '' } },
    ).catch(() => undefined);

    return { delivered, total: targets.length, errors };
  }

  async handleWebhookUpdate(secretHeader: string | undefined, body: unknown): Promise<void> {
    const doc = await this.loadConfigDoc();
    if (!doc || !doc.enabled || doc.mode !== 'webhook' || !doc.webhookSecretDigest) {
      throw new ApiError('forbidden', 'Telegram webhook is not enabled.', 403);
    }
    if (!secretHeader) {
      throw new ApiError('unauthenticated', 'Missing Telegram webhook secret header.', 401);
    }
    const candidates = this.keys.digests(WEBHOOK_SECRET_PURPOSE, secretHeader);
    if (!candidates.some((d) => this.keys.equal(d, doc.webhookSecretDigest!))) {
      throw new ApiError('unauthenticated', 'Invalid Telegram webhook secret.', 401);
    }
    const token = this.unsealBotToken(doc);
    if (!token || !body || typeof body !== 'object') return;
    const update = body as TelegramUpdate;
    void this.processUpdate(token, update).catch((err: unknown) => {
      this.logger.warn(`Telegram webhook processing error: ${err instanceof Error ? err.message : 'unknown'}`);
    });
  }

  private async resolveBoundSuperAdmin(doc: TelegramBotConfig): Promise<{ user: User; roles: Role[]; readPrincipal: Principal } | null> {
    const user = await this.users.findById(doc.superAdminUserId);
    if (!user || user.status !== 'active' || !hasVerifiedEmail(user)) return null;
    const roles = await this.users.roles(user._id);
    if (!roles.includes('super_admin')) return null;
    return {
      user,
      roles,
      readPrincipal: {
        user,
        roles,
        session: { _id: '' } as Principal['session'],
        binding: { digest: '' } as Principal['binding'],
      },
    };
  }

  private async processUpdate(token: string, update: TelegramUpdate): Promise<void> {
    const doc = await this.loadConfigDoc();
    if (!doc || !doc.enabled) return;

    const msg = update.message;
    const cb = update.callback_query;
    const chatId = msg ? String(msg.chat.id) : cb?.message ? String(cb.message.chat.id) : '';
    const fromId = msg?.from ? String(msg.from.id) : cb?.from ? String(cb.from.id) : '';
    if (!chatId) return;

    const allowed = doc.allowedChatIds.includes(chatId) || (Boolean(fromId) && doc.allowedChatIds.includes(fromId));
    if (!allowed) {
      if (cb) await telegramAnswerCallback(token, cb.id, 'Không có quyền Super Admin.', true);
      await telegramSendMessage(
        token,
        chatId,
        [
          '⛔ <b>Truy cập bị từ chối</b>',
          '',
          `Chat ID của bạn: <code>${escapeTelegramHtml(chatId)}</code>`,
          'Hãy thêm Chat ID này vào danh sách <b>Super Admin Whitelist</b> tại mục <code>/internal/telegram</code> trên K-SSO.',
        ].join('\n'),
      ).catch(() => undefined);
      await this.audit.record({
        actor: 'telegram',
        target: chatId,
        action: 'telegram.unauthorized_access',
        outcome: 'failure',
        metadata: { reason: 'unauthorized_chat' },
      }).catch(() => undefined);
      return;
    }

    const actor = await this.resolveBoundSuperAdmin(doc);
    if (!actor) {
      if (cb) await telegramAnswerCallback(token, cb.id, 'Tài khoản Super Admin gắn với Bot không còn hợp lệ.', true);
      await telegramSendMessage(
        token,
        chatId,
        '⚠️ Tài khoản K-SSO Super Admin gắn với Bot không còn hoạt động hoặc đã bị gỡ quyền <code>super_admin</code>.',
      ).catch(() => undefined);
      return;
    }

    try {
      if (cb?.data) {
        await this.handleCallback(token, chatId, cb.id, cb.data, actor);
      } else if (msg?.text) {
        await this.handleCommand(token, chatId, msg.text.trim(), actor, doc);
      }
    } catch (err) {
      const errMsg = err instanceof ApiError ? err.message : err instanceof Error ? err.message : 'Lỗi thực thi lệnh.';
      if (cb) await telegramAnswerCallback(token, cb.id, errMsg, true);
      await telegramSendMessage(token, chatId, `❌ <b>Lỗi:</b> ${escapeTelegramHtml(errMsg)}`).catch(() => undefined);
    }
  }

  private async recordBotCommand(actorId: string, commandName: string): Promise<void> {
    await Promise.all([
      this.db.collection('telegram_bot_config').updateOne(
        { _id: CONFIG_ID },
        { $inc: { commandsHandled: 1 }, $set: { lastConnectedAt: new Date() } },
      ).catch(() => undefined),
      this.audit.record({
        actor: actorId,
        target: CONFIG_ID,
        action: 'telegram.command_executed',
        metadata: { method: commandName.slice(0, 60) },
      }).catch(() => undefined),
    ]);
  }

  private async findUserByIdentifier(identifier: string): Promise<User | null> {
    const clean = identifier.trim();
    if (!clean) return null;
    if (clean.includes('@')) return this.users.findByEmail(normalizeEmail(clean));
    return this.users.findById(clean);
  }

  private async handleCallback(
    token: string,
    chatId: string,
    callbackId: string,
    data: string,
    actor: { user: User; roles: Role[]; readPrincipal: Principal },
  ): Promise<void> {
    const [prefix, action, arg] = data.split(':');

    if (prefix === 'nav') {
      await telegramAnswerCallback(token, callbackId);
      await this.recordBotCommand(actor.user._id, `nav:${action}`);
      if (action === 'overview') return this.sendOverview(token, chatId, actor.readPrincipal);
      if (action === 'health') return this.sendHealth(token, chatId);
      if (action === 'users') return this.sendUsersList(token, chatId);
      if (action === 'sessions') return this.sendSessionsList(token, chatId, actor.readPrincipal);
      if (action === 'recoveries') return this.sendRecoveriesList(token, chatId);
      if (action === 'clients') return this.sendClientsList(token, chatId);
      if (action === 'mcp') return this.sendMcpTokensList(token, chatId);
      if (action === 'ai') return this.sendAiOverview(token, chatId);
      if (action === 'audit') return this.sendAuditList(token, chatId, 10);
      return;
    }

    if (prefix === 'ai' && action) {
      if (action === 'on' || action === 'off') {
        await this.ai.updateConfigFieldByTelegram(actor.user._id, { enabled: action === 'on' });
        await telegramAnswerCallback(token, callbackId, action === 'on' ? 'Đã bật AI Chatbot' : 'Đã tắt AI Chatbot');
        await this.recordBotCommand(actor.user._id, `cb:ai_${action}`);
        return this.sendAiOverview(token, chatId);
      }
      if (action === 'test') {
        await telegramAnswerCallback(token, callbackId, 'Đang kiểm tra kết nối AI...');
        await this.recordBotCommand(actor.user._id, 'cb:ai_test');
        return this.sendAiTestResult(token, chatId, actor.user._id);
      }
      if (action === 's7' || action === 's30' || action === 'stoday') {
        await telegramAnswerCallback(token, callbackId);
        await this.recordBotCommand(actor.user._id, `cb:ai_${action}`);
        const period = action === 's7' ? '7d' : action === 's30' ? '30d' : 'today';
        return this.sendAiStats(token, chatId, period);
      }
    }

    if (prefix === 'u' && action) {
      await telegramAnswerCallback(token, callbackId);
      await this.recordBotCommand(actor.user._id, 'cb:user_360');
      return this.sendUser360(token, chatId, action, actor.readPrincipal);
    }

    if (prefix === 'act' && action && arg) {
      if (action === 'susp' || action === 'unsusp') {
        const nextStatus = action === 'susp' ? 'suspended' : 'active';
        await this.botSetUserStatus(actor.user._id, arg, nextStatus);
        await telegramAnswerCallback(token, callbackId, nextStatus === 'suspended' ? 'Đã tạm khóa tài khoản' : 'Đã mở khóa tài khoản');
        await this.recordBotCommand(actor.user._id, `cb:${action}`);
        return this.sendUser360(token, chatId, arg, actor.readPrincipal);
      }
      if (action === 'ksess') {
        const count = await this.botRevokeUserSessions(actor.user._id, arg);
        await telegramAnswerCallback(token, callbackId, `Đã ngắt phiên (${count})`);
        await this.recordBotCommand(actor.user._id, 'cb:revoke_user_sessions');
        await telegramSendMessage(token, chatId, `🚪 Đã ngắt toàn bộ phiên đăng nhập của user <code>${escapeTelegramHtml(arg)}</code>.`);
        return;
      }
      if (action === 'pw') {
        const email = await this.botTriggerPasswordReset(actor.user._id, arg);
        await telegramAnswerCallback(token, callbackId, 'Đã xếp hàng gửi email đặt lại MK');
        await this.recordBotCommand(actor.user._id, 'cb:password_reset');
        await telegramSendMessage(token, chatId, `🔑 Đã gửi email đặt lại mật khẩu tới <code>${escapeTelegramHtml(email)}</code>.`);
        return;
      }
      if (action === 'sa_add' || action === 'sa_rm') {
        await this.botSetUserRole(actor.user._id, arg, 'super_admin', action === 'sa_add');
        await telegramAnswerCallback(token, callbackId, action === 'sa_add' ? 'Đã gán Super Admin' : 'Đã gỡ Super Admin');
        await this.recordBotCommand(actor.user._id, `cb:${action}`);
        return this.sendUser360(token, chatId, arg, actor.readPrincipal);
      }
      if (action === 'rs') {
        await this.botRevokeSingleSession(actor.user._id, arg);
        await telegramAnswerCallback(token, callbackId, 'Đã ngắt phiên');
        await this.recordBotCommand(actor.user._id, 'cb:revoke_session');
        await telegramSendMessage(token, chatId, `🚪 Đã ngắt phiên trình duyệt <code>${escapeTelegramHtml(arg)}</code> và thu hồi các OIDC grant liên kết.`);
        return;
      }
      if (action === 'cl_on' || action === 'cl_off') {
        const status = action === 'cl_on' ? 'active' : 'disabled';
        await this.botSetClientStatus(actor.user._id, arg, status);
        await telegramAnswerCallback(token, callbackId, status === 'active' ? 'Đã bật ứng dụng' : 'Đã tắt ứng dụng');
        await this.recordBotCommand(actor.user._id, `cb:${action}`);
        return this.sendClientsList(token, chatId);
      }
      if (action === 'rec_em') {
        const res = await this.admin.executeEmergencyRecoveryAsSuperAdmin(
          actor.user._id,
          arg,
          'telegram_super_admin_emergency',
        );
        await telegramAnswerCallback(token, callbackId, 'Đã hoàn tất khôi phục khẩn cấp!');
        await this.recordBotCommand(actor.user._id, 'cb:emergency_recovery');
        await telegramSendMessage(
          token,
          chatId,
          `⚡ <b>Phê duyệt khẩn cấp 2FA thành công!</b>\n• Tài khoản: <code>${escapeTelegramHtml(res.userEmail)}</code>\n• Toàn bộ 2FA/phiên cũ đã thu hồi và email đặt lại mật khẩu đã được gửi.`,
        );
        return;
      }
      if (action === 'rec_cx') {
        await this.botCancelRecovery(actor.user._id, arg);
        await telegramAnswerCallback(token, callbackId, 'Đã hủy yêu cầu khôi phục');
        await this.recordBotCommand(actor.user._id, 'cb:cancel_recovery');
        await telegramSendMessage(token, chatId, `❌ Đã hủy yêu cầu khôi phục <code>${escapeTelegramHtml(arg)}</code>.`);
        return;
      }
      if (action === 'mcp_rm') {
        await this.botRevokeMcpToken(actor.user._id, arg);
        await telegramAnswerCallback(token, callbackId, 'Đã thu hồi MCP Token');
        await this.recordBotCommand(actor.user._id, 'cb:revoke_mcp_token');
        await telegramSendMessage(token, chatId, `🗑 Đã thu hồi MCP Token <code>${escapeTelegramHtml(arg)}</code>.`);
        return;
      }
    }
    await telegramAnswerCallback(token, callbackId, 'Thao tác không hợp lệ.');
  }

  private async handleCommand(
    token: string,
    chatId: string,
    rawText: string,
    actor: { user: User; roles: Role[]; readPrincipal: Principal },
    doc: TelegramBotConfig,
  ): Promise<void> {
    const [firstToken, ...rest] = rawText.split(/\s+/);
    const cmd = firstToken.toLowerCase().replace(/@[a-z0-9_]+$/i, '');
    const argText = rest.join(' ').trim();

    await this.recordBotCommand(actor.user._id, cmd);

    switch (cmd) {
      case '/start':
      case '/menu':
      case '/help': {
        const lines = [
          '👑 <b>K-SSO Super Admin Bot</b>',
          `Danh tính quản trị: <b>${escapeTelegramHtml(actor.user.name)}</b> (<code>${escapeTelegramHtml(actor.user.email)}</code>)`,
          'Quyền hạn: <b>Toàn quyền tối cao (super_admin)</b>',
          '',
          '<b>Lệnh nhanh:</b>',
          ...TELEGRAM_COMMANDS.slice(1).map((c) => `• <code>${escapeTelegramHtml(c.usage)}</code> — ${escapeTelegramHtml(c.description)}`),
        ];
        await telegramSendMessage(token, chatId, lines.join('\n'), mainMenuKeyboard());
        return;
      }

      case '/whoami': {
        await telegramSendMessage(
          token,
          chatId,
          [
            '🪪 <b>Thông tin phiên Super Admin Bot</b>',
            `• Telegram Chat ID: <code>${escapeTelegramHtml(chatId)}</code>`,
            `• K-SSO Super Admin: <b>${escapeTelegramHtml(actor.user.name)}</b> (<code>${escapeTelegramHtml(actor.user.email)}</code>)`,
            `• Vai trò: <code>${actor.roles.join(', ')}</code>`,
            `• Chế độ nhận lệnh: <code>${doc.mode.toUpperCase()}</code>`,
            `• Cảnh báo realtime: <b>${doc.alerts.enabled ? 'Đang bật' : 'Đang tắt'}</b>`,
          ].join('\n'),
          mainMenuKeyboard(),
        );
        return;
      }

      case '/overview':
        return this.sendOverview(token, chatId, actor.readPrincipal);

      case '/health':
        return this.sendHealth(token, chatId);

      case '/users':
        return this.sendUsersList(token, chatId, argText || undefined);

      case '/user': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/user email@domain.com</code> hoặc <code>/user &lt;userId&gt;</code>');
          return;
        }
        const found = await this.findUserByIdentifier(argText);
        if (!found) {
          await telegramSendMessage(token, chatId, `Không tìm thấy tài khoản khớp với <code>${escapeTelegramHtml(argText)}</code>.`);
          return;
        }
        return this.sendUser360(token, chatId, found._id, actor.readPrincipal);
      }

      case '/invite': {
        const [email, roleRaw, ...nameParts] = rest;
        const name = nameParts.join(' ').trim();
        const roleParsed = roleSchema.safeParse(roleRaw);
        if (!email || !roleParsed.success || !name) {
          await telegramSendMessage(
            token,
            chatId,
            'Cách dùng: <code>/invite email@domain.com &lt;user|support|client_admin|security_admin|super_admin&gt; Tên hiển thị</code>',
          );
          return;
        }
        const roles: Role[] = roleParsed.data === 'user' ? ['user'] : ['user', roleParsed.data];
        await this.botInviteUser(actor.user._id, { email, name, roles });
        await telegramSendMessage(
          token,
          chatId,
          `📨 <b>Đã gửi lời mời thành công!</b>\n• Email: <code>${escapeTelegramHtml(email)}</code>\n• Tên: <b>${escapeTelegramHtml(name)}</b>\n• Vai trò: <code>${roles.join(', ')}</code>`,
        );
        return;
      }

      case '/suspend':
      case '/unsuspend': {
        if (!argText) {
          await telegramSendMessage(token, chatId, `Cách dùng: <code>${cmd} email@domain.com</code>`);
          return;
        }
        const found = await this.findUserByIdentifier(argText);
        if (!found) {
          await telegramSendMessage(token, chatId, `Không tìm thấy tài khoản <code>${escapeTelegramHtml(argText)}</code>.`);
          return;
        }
        const nextStatus = cmd === '/suspend' ? 'suspended' : 'active';
        await this.botSetUserStatus(actor.user._id, found._id, nextStatus);
        await telegramSendMessage(
          token,
          chatId,
          nextStatus === 'suspended'
            ? `🔒 Đã <b>tạm khóa</b> tài khoản <code>${escapeTelegramHtml(found.email)}</code> và ngắt toàn bộ phiên đăng nhập.`
            : `🔓 Đã <b>mở khóa</b> tài khoản <code>${escapeTelegramHtml(found.email)}</code>.`,
        );
        return;
      }

      case '/role': {
        const [identifier, op, roleRaw] = rest;
        const roleParsed = roleSchema.safeParse(roleRaw);
        if (!identifier || !['add', 'remove'].includes(op ?? '') || !roleParsed.success) {
          await telegramSendMessage(
            token,
            chatId,
            'Cách dùng: <code>/role email@domain.com add|remove &lt;user|support|client_admin|security_admin|super_admin&gt;</code>',
          );
          return;
        }
        const found = await this.findUserByIdentifier(identifier);
        if (!found) {
          await telegramSendMessage(token, chatId, `Không tìm thấy tài khoản <code>${escapeTelegramHtml(identifier)}</code>.`);
          return;
        }
        await this.botSetUserRole(actor.user._id, found._id, roleParsed.data, op === 'add');
        await telegramSendMessage(
          token,
          chatId,
          `👑 Đã <b>${op === 'add' ? 'gán' : 'gỡ'}</b> vai trò <code>${roleParsed.data}</code> cho <code>${escapeTelegramHtml(found.email)}</code>.`,
        );
        return;
      }

      case '/sessions':
        return this.sendSessionsList(token, chatId, actor.readPrincipal, argText || undefined);

      case '/revoke_session': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/revoke_session &lt;sessionId&gt;</code>');
          return;
        }
        await this.botRevokeSingleSession(actor.user._id, argText);
        await telegramSendMessage(token, chatId, `🚪 Đã ngắt phiên <code>${escapeTelegramHtml(argText)}</code>.`);
        return;
      }

      case '/clients':
        return this.sendClientsList(token, chatId);

      case '/recoveries':
        return this.sendRecoveriesList(token, chatId);

      case '/approve': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/approve &lt;recoveryId&gt;</code>');
          return;
        }
        const res = await this.admin.executeEmergencyRecoveryAsSuperAdmin(
          actor.user._id,
          argText,
          'telegram_super_admin_emergency',
        );
        await telegramSendMessage(
          token,
          chatId,
          `⚡ <b>Phê duyệt khẩn cấp 2FA hoàn tất!</b>\n• Tài khoản: <code>${escapeTelegramHtml(res.userEmail)}</code>\n• Đã thu hồi 2FA cũ và gửi link đặt lại mật khẩu.`,
        );
        return;
      }

      case '/mcp':
        return this.sendMcpTokensList(token, chatId);

      case '/ai':
        return this.sendAiOverview(token, chatId);

      case '/ai_stats': {
        const p = (rest[0] ?? 'today').toLowerCase();
        const period = p === '7d' || p === '30d' || p === 'all' ? p : 'today';
        return this.sendAiStats(token, chatId, period);
      }

      case '/ai_on':
      case '/ai_off': {
        const enable = cmd === '/ai_on';
        await this.ai.updateConfigFieldByTelegram(actor.user._id, { enabled: enable });
        await telegramSendMessage(
          token,
          chatId,
          enable
            ? '🟢 Đã <b>BẬT</b> trợ lý AI Chatbot toàn trang K-SSO.'
            : '🔴 Đã <b>TẮT</b> trợ lý AI Chatbot.',
        );
        return this.sendAiOverview(token, chatId);
      }

      case '/ai_url': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/ai_url http://host:port/v1</code> hoặc <code>/ai_url https://api.openai.com/v1</code>');
          return;
        }
        const cfg = await this.ai.updateConfigFieldByTelegram(actor.user._id, { baseUrl: argText });
        await telegramSendMessage(
          token,
          chatId,
          `🔗 Đã cập nhật AI Endpoint Base URL:\n<code>${escapeTelegramHtml(cfg.baseUrl)}</code>`,
        );
        return;
      }

      case '/ai_model': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/ai_model gpt-4o-mini</code>');
          return;
        }
        const cfg = await this.ai.updateConfigFieldByTelegram(actor.user._id, { model: argText });
        await telegramSendMessage(
          token,
          chatId,
          `🤖 Đã đổi Model AI sang: <code>${escapeTelegramHtml(cfg.model)}</code>`,
        );
        return;
      }

      case '/ai_key': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/ai_key sk-...</code> (hoặc <code>/ai_key clear</code> để xóa khóa).');
          return;
        }
        const cfg = await this.ai.updateConfigFieldByTelegram(actor.user._id, { apiKey: argText });
        await telegramSendMessage(
          token,
          chatId,
          cfg.hasApiKey
            ? `🔑 Đã cập nhật và mã hóa AES-256-GCM API Key (<code>${escapeTelegramHtml(cfg.apiKeyMask ?? '••••')}</code>).\n<i>Gợi ý: Bạn có thể xóa tin nhắn lệnh /ai_key vừa gửi trên Telegram để giữ an toàn lịch sử chat.</i>`
            : '🗑 Đã xóa Bearer API Key khỏi cấu hình AI.',
        );
        return;
      }

      case '/ai_quota': {
        const anonTokens = Number.parseInt(rest[0] ?? '', 10);
        const userTokens = Number.parseInt(rest[1] ?? '', 10);
        const globalTokens = rest[2] !== undefined ? Number.parseInt(rest[2], 10) : undefined;
        if (
          !Number.isFinite(anonTokens) || anonTokens < 0 ||
          !Number.isFinite(userTokens) || userTokens < 0 ||
          (globalTokens !== undefined && (!Number.isFinite(globalTokens) || globalTokens < 0))
        ) {
          await telegramSendMessage(
            token,
            chatId,
            'Cách dùng: <code>/ai_quota &lt;anon_daily_tokens&gt; &lt;user_daily_tokens&gt; [global_daily_tokens]</code>\nVí dụ: <code>/ai_quota 15000 100000 2000000</code>',
          );
          return;
        }
        const cfg = await this.ai.updateConfigFieldByTelegram(actor.user._id, {
          quotas: {
            anonymousDailyTokens: anonTokens,
            userDailyTokens: userTokens,
            ...(globalTokens !== undefined ? { globalDailyTokens: globalTokens } : {}),
          },
        });
        const fmtCap = (n: number) => (n > 0 ? `${n.toLocaleString('en-US')} tokens` : 'Không giới hạn');
        await telegramSendMessage(
          token,
          chatId,
          [
            '⚖️ <b>Đã cập nhật hạn mức Token AI/ngày (0 = không giới hạn):</b>',
            `• Khách ẩn danh: <b>${fmtCap(cfg.quotas.anonymousDailyTokens)}</b>`,
            `• User hệ thống: <b>${fmtCap(cfg.quotas.userDailyTokens)}</b>`,
            `• Ngân sách tổng ngày: <b>${fmtCap(cfg.quotas.globalDailyTokens)}</b>`,
          ].join('\n'),
        );
        return;
      }

      case '/ai_test':
        return this.sendAiTestResult(token, chatId, actor.user._id);

      case '/ai_reset': {
        if (!argText) {
          await telegramSendMessage(token, chatId, 'Cách dùng: <code>/ai_reset email@domain.com</code> hoặc <code>/ai_reset guest_xxxxxxxx</code>');
          return;
        }
        const subject = await this.ai.resolveSubjectKeyForTelegram(argText);
        await this.ai.updateSubjectControl(actor.user._id, {
          actorKey: subject.actorKey,
          actorType: subject.actorType,
          resetTodayQuota: true,
        });
        await telegramSendMessage(
          token,
          chatId,
          `♻️ Đã đặt lại hạn mức token AI hôm nay cho <b>${escapeTelegramHtml(subject.display)}</b>.`,
        );
        return;
      }

      case '/ai_block':
      case '/ai_unblock': {
        if (!argText) {
          await telegramSendMessage(token, chatId, `Cách dùng: <code>${cmd} email@domain.com</code> hoặc <code>${cmd} guest_xxxxxxxx</code>`);
          return;
        }
        const subject = await this.ai.resolveSubjectKeyForTelegram(argText);
        const blocked = cmd === '/ai_block';
        await this.ai.updateSubjectControl(actor.user._id, {
          actorKey: subject.actorKey,
          actorType: subject.actorType,
          blocked,
        });
        await telegramSendMessage(
          token,
          chatId,
          blocked
            ? `⛔ Đã <b>chặn</b> quyền dùng AI Chatbot của <b>${escapeTelegramHtml(subject.display)}</b>.`
            : `✅ Đã <b>mở lại</b> quyền dùng AI Chatbot cho <b>${escapeTelegramHtml(subject.display)}</b>.`,
        );
        return;
      }

      case '/audit': {
        const parsedLimit = Math.min(20, Math.max(1, Number.parseInt(argText || '10', 10) || 10));
        return this.sendAuditList(token, chatId, parsedLimit);
      }

      default:
        await telegramSendMessage(
          token,
          chatId,
          'Không nhận diện được lệnh. Gõ /start hoặc chọn thao tác từ menu bên dưới:',
          mainMenuKeyboard(),
        );
    }
  }

  private async sendOverview(token: string, chatId: string, readPrincipal: Principal): Promise<void> {
    const ov = await this.adminConsole.getOverview(readPrincipal);
    const mfaPct = ov.users && ov.users.active > 0
      ? Math.round((ov.users.mfaEnrolled / ov.users.active) * 100)
      : 0;
    const text = [
      '📊 <b>Tổng quan K-SSO IAM</b>',
      '',
      `👥 <b>Thành viên:</b> ${ov.users?.total ?? 0} tổng (${ov.users?.active ?? 0} hoạt động · ${ov.users?.suspended ?? 0} tạm khóa · ${ov.users?.invited ?? 0} đã mời)`,
      `👑 <b>Super Admin:</b> ${ov.users?.roleBreakdown.super_admin ?? 0} · <b>Security Admin:</b> ${ov.users?.roleBreakdown.security_admin ?? 0}`,
      `🛡 <b>Độ phủ 2FA:</b> ${ov.users?.mfaEnrolled ?? 0}/${ov.users?.active ?? 0} (${mfaPct}%)`,
      `🖥 <b>Phiên live:</b> ${ov.sessions?.activeTotal ?? 0} phiên (${ov.sessions?.uniqueActiveUsers ?? 0} người dùng)`,
      `🧩 <b>Ứng dụng OIDC:</b> ${ov.clients?.active ?? 0}/${ov.clients?.total ?? 0} hoạt động · ${ov.clients?.totalLiveGrants ?? 0} grants`,
      `🔑 <b>Khôi phục 2FA:</b> ${ov.recoveries?.pending ?? 0} chờ duyệt · ${ov.recoveries?.approved ?? 0} đã duyệt`,
      `📈 <b>24h qua:</b> ${ov.security24h?.signInSucceeded ?? 0} đăng nhập OK · ${ov.security24h?.signInFailed ?? 0} sai MK · ${ov.security24h?.mfaFailed ?? 0} sai 2FA`,
    ].join('\n');
    await telegramSendMessage(token, chatId, text, mainMenuKeyboard());
  }

  private async sendHealth(token: string, chatId: string): Promise<void> {
    const diag = await this.health.diagnostics();
    const text = [
      '🩺 <b>Sức khỏe hệ thống K-SSO</b>',
      '',
      `• MongoDB: <b>${diag.databaseConnected ? '🟢 Đã kết nối' : '🔴 Mất kết nối'}</b>`,
      `• OIDC Provider: <b>${diag.providerInitialized ? '🟢 Sẵn sàng' : '🔴 Chưa khởi tạo'}</b>`,
      `• Mail Outbox: <code>${diag.mail.pending} pending · ${diag.mail.dead} dead</code>`,
      `• Grant Audit Outbox: <code>${diag.grantRevocationAudit.pending} pending</code>`,
      `• Signing Key (JWKS): <code>${escapeTelegramHtml(diag.activeSigningKid)}</code> (${diag.signingKeyIds.length} khóa)`,
    ].join('\n');
    await telegramSendMessage(token, chatId, text, mainMenuKeyboard());
  }

  private async sendUsersList(token: string, chatId: string, search?: string): Promise<void> {
    const page = await this.admin.listUsers({ limit: 8, search });
    if (page.items.length === 0) {
      await telegramSendMessage(token, chatId, 'Không có thành viên nào khớp từ khóa.', mainMenuKeyboard());
      return;
    }
    const lines = [
      `👥 <b>Danh bạ thành viên</b>${search ? ` (tìm: "${escapeTelegramHtml(search)}")` : ''}`,
      '',
      ...page.items.map((u, idx) => {
        const icon = u.status === 'active' ? '🟢' : u.status === 'suspended' ? '🔴' : '🟡';
        const mfa = u.mfaEnabled ? '2FA' : 'No-2FA';
        return `${idx + 1}. ${icon} <b>${escapeTelegramHtml(u.name)}</b>\n   <code>${escapeTelegramHtml(u.email)}</code> · ${mfa} · [${u.roles.join(', ')}]`;
      }),
    ];
    const buttons = page.items.slice(0, 6).map((u) => [
      { text: `👤 360° ${u.name.slice(0, 22)} (${u.email.split('@')[0]})`, callback_data: `u:${u.id}` },
    ]);
    await telegramSendMessage(token, chatId, lines.join('\n'), { inline_keyboard: buttons });
  }

  private async sendUser360(token: string, chatId: string, userId: string, readPrincipal: Principal): Promise<void> {
    const d = await this.adminConsole.getUserDetail(readPrincipal, userId);
    const roleNames = d.roles.map((r) => r.role);
    const isSuper = roleNames.includes('super_admin');
    const lines = [
      `👤 <b>Hồ sơ Identity 360°</b>`,
      '',
      `• Tên: <b>${escapeTelegramHtml(d.user.name)}</b>`,
      `• Email: <code>${escapeTelegramHtml(d.user.email)}</code> (${d.user.emailVerified ? 'đã xác minh' : 'chưa xác minh'})`,
      `• User ID: <code>${escapeTelegramHtml(d.user.id)}</code>`,
      `• Trạng thái: <b>${escapeTelegramHtml(d.user.status)}</b>`,
      `• Vai trò: <code>${roleNames.join(', ')}</code>`,
      `• Bảo mật: Password ${d.credentials.hasPassword ? '✅' : '❌'} · TOTP ${d.credentials.totp ? '✅' : '❌'} · Passkey ${d.credentials.passkeys.length} · Google ${d.credentials.google.linked ? '✅' : '❌'}`,
      `• Phiên hoạt động: <b>${d.sessions.length}</b> · Ứng dụng SSO: <b>${d.applications.length}</b>`,
    ];
    const kb: InlineKeyboardMarkup = {
      inline_keyboard: [
        [
          d.user.status === 'suspended'
            ? { text: '🔓 Mở khóa tài khoản', callback_data: `act:unsusp:${d.user.id}` }
            : { text: '🔒 Tạm khóa tài khoản', callback_data: `act:susp:${d.user.id}` },
          { text: '🚪 Ngắt mọi phiên', callback_data: `act:ksess:${d.user.id}` },
        ],
        [
          { text: '🔑 Gửi đặt lại MK', callback_data: `act:pw:${d.user.id}` },
          isSuper
            ? { text: '⬇️ Gỡ Super Admin', callback_data: `act:sa_rm:${d.user.id}` }
            : { text: '👑 Gán Super Admin', callback_data: `act:sa_add:${d.user.id}` },
        ],
        [{ text: '⬅️ Quay lại danh bạ', callback_data: 'nav:users' }],
      ],
    };
    await telegramSendMessage(token, chatId, lines.join('\n'), kb);
  }

  private async sendSessionsList(token: string, chatId: string, readPrincipal: Principal, search?: string): Promise<void> {
    const page = await this.adminConsole.listGlobalSessions(readPrincipal, { limit: 6, search });
    if (page.items.length === 0) {
      await telegramSendMessage(token, chatId, 'Không có phiên đăng nhập nào đang hoạt động.', mainMenuKeyboard());
      return;
    }
    const lines = [
      `🖥 <b>Phiên đang hoạt động (${page.items.length})</b>`,
      '',
      ...page.items.map((s, idx) =>
        `${idx + 1}. <b>${escapeTelegramHtml(s.userName)}</b> (<code>${escapeTelegramHtml(s.userEmail)}</code>)\n   ID: <code>${escapeTelegramHtml(s.id)}</code> · AMR: [${s.amr.join(', ')}]`,
      ),
    ];
    const buttons = page.items.map((s) => [
      { text: `🚪 Ngắt phiên ${s.userEmail.split('@')[0]} (${s.id.slice(0, 8)})`, callback_data: `act:rs:${s.id}` },
    ]);
    await telegramSendMessage(token, chatId, lines.join('\n'), { inline_keyboard: buttons });
  }

  private async sendClientsList(token: string, chatId: string): Promise<void> {
    const page = await this.clients.list(undefined, 10);
    if (page.items.length === 0) {
      await telegramSendMessage(token, chatId, 'Chưa có ứng dụng OIDC nào.', mainMenuKeyboard());
      return;
    }
    const portalId = this.settings.get('KSSO_PORTAL_CLIENT_ID');
    const lines = [
      `🧩 <b>Ứng dụng OIDC (${page.items.length})</b>`,
      '',
      ...page.items.map((c, idx) => {
        const icon = c.status === 'active' ? '🟢' : '🔴';
        return `${idx + 1}. ${icon} <b>${escapeTelegramHtml(c.name)}</b> (<code>${escapeTelegramHtml(c.clientId)}</code>)\n   MFA: ${c.requireMfa ? 'Bắt buộc' : 'Tùy chọn'} · Scopes: ${c.scopes.join(', ')}`;
      }),
    ];
    const buttons = page.items
      .filter((c) => c.clientId !== portalId)
      .slice(0, 6)
      .map((c) => [
        c.status === 'active'
          ? { text: `⏸ Tắt ${c.name.slice(0, 24)}`, callback_data: `act:cl_off:${c.clientId}` }
          : { text: `▶️ Bật ${c.name.slice(0, 24)}`, callback_data: `act:cl_on:${c.clientId}` },
      ]);
    await telegramSendMessage(token, chatId, lines.join('\n'), buttons.length ? { inline_keyboard: buttons } : mainMenuKeyboard());
  }

  private async sendRecoveriesList(token: string, chatId: string): Promise<void> {
    const page = await this.admin.listRecoveries(undefined, 10);
    const active = page.items.filter((r) => r.status === 'pending' || r.status === 'approved');
    if (active.length === 0) {
      await telegramSendMessage(token, chatId, '✅ Không có yêu cầu khôi phục 2FA nào đang chờ xử lý.', mainMenuKeyboard());
      return;
    }
    const lines = [
      `🔑 <b>Yêu cầu khôi phục 2FA đang mở (${active.length})</b>`,
      '',
      ...active.map((r, idx) =>
        `${idx + 1}. <b>${escapeTelegramHtml(r.userEmail ?? r.userId)}</b> · Trạng thái: <code>${r.status}</code>\n   ID: <code>${escapeTelegramHtml(r._id)}</code>\n   Bằng chứng: ${escapeTelegramHtml(r.evidence)}`,
      ),
    ];
    const buttons = active.slice(0, 5).flatMap((r) => [
      [
        { text: `⚡ Duyệt khẩn cấp (${(r.userEmail ?? r.userId).split('@')[0]})`, callback_data: `act:rec_em:${r._id}` },
        { text: '❌ Hủy', callback_data: `act:rec_cx:${r._id}` },
      ],
    ]);
    await telegramSendMessage(token, chatId, lines.join('\n'), { inline_keyboard: buttons });
  }

  private async sendMcpTokensList(token: string, chatId: string): Promise<void> {
    const now = new Date();
    const rows = await this.db
      .collection('mcp_tokens')
      .find({ revokedAt: { $exists: false }, expiresAt: { $gt: now } })
      .sort({ createdAt: -1 })
      .limit(8)
      .toArray();
    if (rows.length === 0) {
      await telegramSendMessage(token, chatId, '🤖 Hiện không có MCP Token nào đang hoạt động.', mainMenuKeyboard());
      return;
    }
    const lines = [
      `🤖 <b>MCP Access Tokens đang hoạt động (${rows.length})</b>`,
      '',
      ...rows.map((tk, idx) =>
        `${idx + 1}. <b>${escapeTelegramHtml(tk.name)}</b> (<code>${escapeTelegramHtml(tk.prefix)}</code>)\n   Scopes: ${tk.scopes.length} · Lượt gọi: ${tk.usageCount}`,
      ),
    ];
    const buttons = rows.slice(0, 6).map((tk) => [
      { text: `🗑 Thu hồi "${tk.name.slice(0, 22)}"`, callback_data: `act:mcp_rm:${tk._id}` },
    ]);
    await telegramSendMessage(token, chatId, lines.join('\n'), { inline_keyboard: buttons });
  }

  private async sendAuditList(token: string, chatId: string, limit: number): Promise<void> {
    const page = await readAuditPage(this.db, { limit });
    if (page.items.length === 0) {
      await telegramSendMessage(token, chatId, 'Chưa có sự kiện kiểm toán nào.', mainMenuKeyboard());
      return;
    }
    const lines = [
      `📜 <b>Nhật ký kiểm toán (${page.items.length} sự kiện gần nhất)</b>`,
      '',
      ...page.items.map((ev) => {
        const icon = ev.outcome === 'success' ? '✅' : '⚠️';
        const time = ev.at.slice(11, 19);
        return `${icon} <code>${time}Z</code> <b>${escapeTelegramHtml(ev.action)}</b>`;
      }),
    ];
    await telegramSendMessage(token, chatId, lines.join('\n'), mainMenuKeyboard());
  }

  // ===== Direct Super Admin Transaction Operations Executed From Telegram =====

  private async assertActorIsSuperAdmin(actorId: string, session: Parameters<Parameters<Database['transaction']>[0]>[0]): Promise<void> {
    await this.users.active(actorId, session);
    const roles = await this.users.roles(actorId, session);
    if (!roles.includes('super_admin')) {
      throw new ApiError('forbidden', 'Super administrator privileges are required.', 403);
    }
  }

  private async countActiveSuperAdmins(session: Parameters<Parameters<Database['transaction']>[0]>[0]): Promise<number> {
    const [row] = await this.db.collection('role_assignments').aggregate<{ total: number }>([
      { $match: { role: 'super_admin', scope: 'global' } },
      { $group: { _id: '$userId' } },
      {
        $lookup: {
          from: 'users',
          localField: '_id',
          foreignField: '_id',
          as: 'account',
          pipeline: [{ $match: { status: 'active', ...verifiedEmailFilter } }, { $project: { _id: 1 } }],
        },
      },
      { $match: { 'account.0': { $exists: true } } },
      { $count: 'total' },
    ], { session }).toArray();
    return row?.total ?? 0;
  }

  private async botSetUserStatus(actorId: string, targetUserId: string, status: 'active' | 'suspended'): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.assertActorIsSuperAdmin(actorId, session);
      const target = await this.users.findById(targetUserId, session);
      if (!target || !['active', 'suspended'].includes(target.status)) throw new ApiError('not_found', 'Account not found.', 404);
      const change = await this.db.collection('users').updateOne(
        { _id: targetUserId, status: { $ne: status } },
        { $set: { status }, $currentDate: { updatedAt: true } },
        { session },
      );
      if ((await this.countActiveSuperAdmins(session)) < 1) {
        throw new ApiError('last_super_admin', 'Cannot suspend the last active super administrator.', 409);
      }
      if (!change.modifiedCount) return true;
      await this.revocations.account(targetUserId, 'telegram_account_status_change', session, actorId);
      await this.audit.record(
        { actor: actorId, target: targetUserId, action: `admin.account_${status}`, metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      await this.outbox.notify(
        target.email,
        'K-SSO account status changed',
        `A super administrator changed your account status to ${status}.`,
        session,
      );
      return true;
    });
  }

  private async botSetUserRole(actorId: string, targetUserId: string, role: Role, assign: boolean): Promise<void> {
    if (role === 'user' && !assign) throw new ApiError('base_role', 'The base user role cannot be removed.', 400);
    await this.db.transaction(async (session) => {
      await this.db.serializeAdministration(session);
      await this.assertActorIsSuperAdmin(actorId, session);
      const target = await this.users.findById(targetUserId, session);
      if (!target || target.status === 'deleted') throw new ApiError('not_found', 'Account not found.', 404);
      const roles = this.db.collection('role_assignments');
      const assignment = { userId: targetUserId, role, scope: 'global' as const };
      const changed = assign
        ? (await roles.updateOne(assignment, { $setOnInsert: { _id: randomUUID(), assignedBy: actorId, createdAt: new Date() } }, { upsert: true, session })).upsertedCount
        : (await roles.deleteOne(assignment, { session })).deletedCount;
      if ((await this.countActiveSuperAdmins(session)) < 1) {
        throw new ApiError('last_super_admin', 'Cannot revoke the last active super administrator.', 409);
      }
      if (!changed) return true;
      await this.revocations.account(targetUserId, 'telegram_role_change', session, actorId);
      await this.audit.record(
        { actor: actorId, target: targetUserId, action: assign ? 'admin.role_assigned' : 'admin.role_revoked', metadata: { role, reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async botInviteUser(actorId: string, input: { email: string; name: string; roles: Role[] }): Promise<void> {
    const raw = this.keys.random();
    const emailNormalized = normalizeEmail(input.email);
    await this.db.transaction(async (session) => {
      const now = await this.db.lockState('administration', session);
      await this.assertActorIsSuperAdmin(actorId, session);
      if (await this.db.collection('users').findOne({ emailNormalized }, { session })) {
        throw new ApiError('account_exists', 'An account already uses this email.', 409);
      }
      await this.db.collection('invitations').updateMany({ emailNormalized, status: 'pending' }, { $set: { status: 'revoked' } }, { session });
      const { insertedId } = await this.db.collection('invitations').insertOne(
        {
          _id: randomUUID(),
          digest: this.keys.digest('invitation', raw),
          email: input.email.trim(),
          emailNormalized,
          name: input.name,
          roles: [...new Set(input.roles)],
          invitedBy: actorId,
          status: 'pending',
          createdAt: now,
          expiresAt: new Date(now.getTime() + 86400000),
          purgeAt: new Date(now.getTime() + 604800000),
        },
        { session },
      );
      await this.outbox.action('invitation', input.email.trim(), '/invite', raw, session);
      await this.audit.record(
        { actor: actorId, target: insertedId, action: 'account.invited', metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async botRevokeUserSessions(actorId: string, targetUserId: string): Promise<number> {
    return this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const count = await this.db.collection('portal_sessions').countDocuments(
        { userId: targetUserId, revokedAt: { $exists: false } },
        { session },
      );
      await this.revocations.account(targetUserId, 'telegram_super_admin_session_revocation', session, actorId);
      await this.audit.record(
        { actor: actorId, target: targetUserId, action: 'account.sessions_revoked', metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return count;
    });
  }

  private async botRevokeSingleSession(actorId: string, sessionId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const target = await this.db.collection('portal_sessions').findOneAndUpdate(
        { _id: sessionId, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Active session not found.', 404);
      for (const grantId of target.grantIds) {
        await this.revocations.grant(grantId, 'telegram_session_revocation', session, actorId);
      }
      await this.audit.record(
        { actor: actorId, target: target.userId, action: 'account.session_revoked', metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async botTriggerPasswordReset(actorId: string, targetUserId: string): Promise<string> {
    return this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const target = await this.users.active(targetUserId, session);
      await this.resets.issueForAccount(target, session, actorId);
      return target.email;
    });
  }

  private async botSetClientStatus(actorId: string, clientId: string, status: 'active' | 'disabled'): Promise<void> {
    if (clientId === this.settings.get('KSSO_PORTAL_CLIENT_ID') && status === 'disabled') {
      throw new ApiError('portal_client', 'Cannot disable the internal portal client.', 400);
    }
    await this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const policy = await this.db.collection('client_policies').findOne({ clientId }, { session });
      if (!policy) throw new ApiError('not_found', 'Application not found.', 404);
      await this.db.collection('client_policies').updateOne(
        { _id: policy._id },
        { $set: { status }, $inc: { version: 1 }, $currentDate: { updatedAt: true } },
        { session },
      );
      await this.audit.record(
        { actor: actorId, target: clientId, action: `client.${status}`, metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async botCancelRecovery(actorId: string, id: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const result = await this.db.collection('recovery_requests').findOneAndUpdate(
        { _id: id, status: { $in: ['pending', 'approved'] } },
        { $set: { status: 'cancelled' } },
        { session, returnDocument: 'before' },
      );
      if (!result) throw new ApiError('not_found', 'Pending recovery request not found.', 404);
      await this.audit.record(
        { actor: actorId, target: result.userId, action: 'recovery.cancelled', metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async botRevokeMcpToken(actorId: string, tokenId: string): Promise<void> {
    await this.db.transaction(async (session) => {
      await this.assertActorIsSuperAdmin(actorId, session);
      const target = await this.db.collection('mcp_tokens').findOneAndUpdate(
        { _id: tokenId, revokedAt: { $exists: false } },
        { $currentDate: { revokedAt: true } },
        { session, returnDocument: 'before' },
      );
      if (!target) throw new ApiError('not_found', 'Active MCP token not found.', 404);
      await this.audit.record(
        { actor: actorId, target: tokenId, action: 'mcp.token_revoked', metadata: { reason: 'telegram_super_admin' } },
        session,
      );
      return true;
    });
  }

  private async sendAiOverview(token: string, chatId: string): Promise<void> {
    const ov = await this.ai.getTelegramAiOverview();
    const cfg = ov.config;
    const fmt = (n: number) => n.toLocaleString('en-US');
    const fmtCap = (n: number) => (n > 0 ? fmt(n) : 'Không giới hạn');
    const lines = [
      '🧠 <b>Quản trị AI Chatbot &amp; Token Used</b>',
      '',
      `• Trạng thái: <b>${cfg.enabled ? '🟢 Đang bật' : '🔴 Đang tắt'}</b>`,
      `• Endpoint URL: <code>${escapeTelegramHtml(cfg.baseUrl || '(chưa cấu hình)')}</code>`,
      `• Model: <code>${escapeTelegramHtml(cfg.model)}</code>`,
      `• Bearer API Key: <code>${escapeTelegramHtml(cfg.hasApiKey ? (cfg.apiKeyMask ?? 'đã lưu') : '(chưa đặt)')}</code>`,
      '',
      '<b>Token đã dùng hôm nay (UTC):</b>',
      `• Tổng: <b>${fmt(ov.today.totalTokens)}</b>${cfg.quotas.globalDailyTokens > 0 ? ` / ${fmt(cfg.quotas.globalDailyTokens)}` : ''} tokens (${ov.today.requests} lượt · ~${ov.today.avgLatencyMs}ms)`,
      `• 👤 User hệ thống: <b>${fmt(ov.today.userTokens)}</b> tokens (${ov.today.userRequests} lượt · hạn mức: ${fmtCap(cfg.quotas.userDailyTokens)})`,
      `• 🕵️ Khách ẩn danh: <b>${fmt(ov.today.anonymousTokens)}</b> tokens (${ov.today.anonymousRequests} lượt · hạn mức: ${fmtCap(cfg.quotas.anonymousDailyTokens)})`,
      `• 7 ngày: <b>${fmt(ov.range7d.totalTokens)}</b> · Tổng tích lũy: <b>${fmt(ov.allTime.totalTokens)}</b> tokens`,
      '',
      '<i>Lệnh sửa nhanh: /ai_url, /ai_model, /ai_key, /ai_quota, /ai_stats, /ai_test</i>',
    ];
    const kb: InlineKeyboardMarkup = {
      inline_keyboard: [
        [
          cfg.enabled
            ? { text: '🔴 Tắt AI', callback_data: 'ai:off' }
            : { text: '🟢 Bật AI', callback_data: 'ai:on' },
          { text: '🧪 Test kết nối', callback_data: 'ai:test' },
        ],
        [
          { text: '📊 Top 7 ngày', callback_data: 'ai:s7' },
          { text: '📈 Top 30 ngày', callback_data: 'ai:s30' },
        ],
        [{ text: '⬅️ Menu chính', callback_data: 'nav:overview' }],
      ],
    };
    await telegramSendMessage(token, chatId, lines.join('\n'), kb);
  }

  private async sendAiStats(
    token: string,
    chatId: string,
    period: 'today' | '7d' | '30d' | 'all',
  ): Promise<void> {
    const { summary, topUsers, topGuests } = await this.ai.getTelegramTopConsumers(period);
    const fmt = (n: number) => n.toLocaleString('en-US');
    const label =
      period === 'today' ? 'Hôm nay' : period === '7d' ? '7 ngày' : period === '30d' ? '30 ngày' : 'Toàn thời gian';
    const lines = [
      `📊 <b>Báo cáo AI Token (${label})</b>`,
      '',
      `• Tổng token: <b>${fmt(summary.totalTokens)}</b> (In: ${fmt(summary.promptTokens)} · Out: ${fmt(summary.completionTokens)})`,
      `• Thành công: <b>${summary.requests}</b> lượt · Lỗi: ${summary.errorCount} · Chặn quota: ${summary.quotaBlockedCount}`,
      `• 👤 User hệ thống: <b>${fmt(summary.userTokens)}</b> (${summary.userRequests} lượt)`,
      `• 🕵️ Khách ẩn danh: <b>${fmt(summary.anonymousTokens)}</b> (${summary.anonymousRequests} lượt)`,
    ];
    if (topUsers.length > 0) {
      lines.push('', '<b>Top User hệ thống:</b>');
      topUsers.forEach((u, i) => {
        lines.push(`${i + 1}. <code>${escapeTelegramHtml(u.userEmail || u._id)}</code> — <b>${fmt(u.tokens)}</b> tokens (${u.requests} lượt)`);
      });
    }
    if (topGuests.length > 0) {
      lines.push('', '<b>Top Khách ẩn danh:</b>');
      topGuests.forEach((g, i) => {
        lines.push(`${i + 1}. <code>${escapeTelegramHtml(g.visitorLabel || g._id)}</code> — <b>${fmt(g.tokens)}</b> tokens (${g.requests} lượt)`);
      });
    }
    await telegramSendMessage(token, chatId, lines.join('\n'), {
      inline_keyboard: [
        [
          { text: 'Hôm nay', callback_data: 'ai:stoday' },
          { text: '7 ngày', callback_data: 'ai:s7' },
          { text: '30 ngày', callback_data: 'ai:s30' },
        ],
        [{ text: '🧠 Bảng điều khiển AI', callback_data: 'nav:ai' }],
      ],
    });
  }

  private async sendAiTestResult(token: string, chatId: string, actorId: string): Promise<void> {
    const res = await this.ai.testConnection(actorId, {});
    const text = res.ok
      ? [
          '✅ <b>Kết nối AI Endpoint thành công!</b>',
          `• Model trả về: <code>${escapeTelegramHtml(res.model)}</code>`,
          `• Độ trễ: <b>${res.latencyMs}ms</b>`,
          `• Tokens thử: ${res.promptTokens} in / ${res.completionTokens} out`,
          `• Phản hồi: <code>${escapeTelegramHtml(res.replyPreview)}</code>`,
        ].join('\n')
      : [
          '❌ <b>Kiểm tra AI Endpoint thất bại</b>',
          `• Model: <code>${escapeTelegramHtml(res.model)}</code>`,
          `• Lỗi: <code>${escapeTelegramHtml(res.error ?? 'Unknown error')}</code>`,
        ].join('\n');
    await telegramSendMessage(token, chatId, text, {
      inline_keyboard: [[{ text: '🧠 Quay lại AI & Token', callback_data: 'nav:ai' }]],
    });
  }

  // ===== Real-Time Security Alert Push Engine =====

  private async getCachedConfigForAlerts(): Promise<TelegramBotConfig | null> {
    const now = Date.now();
    if (this.cachedAlertConfig.expiresAt > now) return this.cachedAlertConfig.doc;
    const doc = await this.loadConfigDoc().catch(() => null);
    this.cachedAlertConfig = { expiresAt: now + 10_000, doc };
    return doc;
  }

  private allowAlertBurst(): boolean {
    const now = Date.now();
    while (this.alertTimestamps.length > 0 && this.alertTimestamps[0] < now - 60_000) {
      this.alertTimestamps.shift();
    }
    if (this.alertTimestamps.length >= 20) return false;
    this.alertTimestamps.push(now);
    return true;
  }

  private async dispatchRealtimeAlert(event: AuditEvent): Promise<void> {
    if (this.settings.get('NODE_ENV') === 'test') return;
    if (event.action.startsWith('telegram.') && event.action !== 'telegram.unauthorized_access') return;
    if (event.action === 'mcp.tool_called') return;

    const doc = await this.getCachedConfigForAlerts();
    if (!doc || !doc.enabled || !doc.alerts.enabled || doc.allowedChatIds.length === 0) return;

    const match =
      (doc.alerts.authFailures && AUTH_FAILURE_ACTIONS.has(event.action)) ||
      (doc.alerts.recoveryRequests && RECOVERY_ACTIONS.has(event.action)) ||
      (doc.alerts.adminChanges && ADMIN_CHANGE_ACTIONS.has(event.action)) ||
      (doc.alerts.mcpEvents && MCP_ALERT_ACTIONS.has(event.action));
    if (!match || !this.allowAlertBurst()) return;

    const token = this.unsealBotToken(doc);
    if (!token) return;

    const severity = event.outcome === 'failure' || event.action === 'recovery.requested' ? '🚨' : '🔔';
    const metaEntries = Object.entries(event.metadata ?? {})
      .map(([k, v]) => `${k}=${String(v)}`)
      .join(', ');

    const lines = [
      `${severity} <b>Cảnh báo K-SSO: ${escapeTelegramHtml(event.action)}</b>`,
      `• Kết quả: <code>${escapeTelegramHtml(event.outcome)}</code>`,
      event.actor ? `• Actor: <code>${escapeTelegramHtml(event.actor)}</code>` : '',
      event.target ? `• Target: <code>${escapeTelegramHtml(event.target)}</code>` : '',
      metaEntries ? `• Chi tiết: <code>${escapeTelegramHtml(metaEntries)}</code>` : '',
      `• Thời gian UTC: <code>${event.at.toISOString()}</code>`,
    ].filter(Boolean);

    const kb: InlineKeyboardMarkup | undefined = event.action === 'recovery.requested'
      ? { inline_keyboard: [[{ text: '🔑 Mở danh sách khôi phục 2FA', callback_data: 'nav:recoveries' }]] }
      : event.action === 'ai.quota_alert'
        ? { inline_keyboard: [[{ text: '🧠 Xem AI & Token', callback_data: 'nav:ai' }]] }
        : undefined;

    let sent = 0;
    for (const chatId of doc.allowedChatIds) {
      try {
        await telegramSendMessage(token, chatId, lines.join('\n'), kb);
        sent += 1;
      } catch {
        // Ignore transient Telegram delivery errors so security events stay non-blocking.
      }
    }
    if (sent > 0) {
      await this.db.collection('telegram_bot_config').updateOne(
        { _id: CONFIG_ID },
        { $inc: { alertsSent: sent } },
      ).catch(() => undefined);
    }
  }
}
