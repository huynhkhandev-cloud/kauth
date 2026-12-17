import { apiRequest } from '@/platform/http/api-client.ts'
import type { AdminRecentAuditEvent } from './admin.api.ts'

export interface SuperAdminStatus {
  hasSuperAdmin: boolean
  isSuperAdmin: boolean
  canBootstrap: boolean
  superAdmins: Array<{ id: string; name: string; email: string }>
}

export interface TelegramAlertsConfig {
  enabled: boolean
  authFailures: boolean
  recoveryRequests: boolean
  adminChanges: boolean
  mcpEvents: boolean
}

export interface TelegramCommandSpec {
  command: string
  description: string
  usage: string
}

export interface TelegramBotConfigView {
  enabled: boolean
  mode: 'polling' | 'webhook'
  hasBotToken: boolean
  botTokenMask: string | null
  botId: string | null
  botUsername: string | null
  botName: string | null
  hasWebhookSecret: boolean
  superAdminUserId: string
  superAdminEmail: string | null
  superAdminName: string | null
  allowedChatIds: string[]
  alerts: TelegramAlertsConfig
  pollingActive: boolean
  lastConnectedAt: string | null
  lastError: string | null
  commandsHandled: number
  alertsSent: number
  updatedAt: string | null
}

export interface TelegramAdminViewResponse {
  superAdminStatus: SuperAdminStatus
  webhookUrl: string
  httpsOriginReady: boolean
  commands: TelegramCommandSpec[]
  config: TelegramBotConfigView | null
  recentActivity: AdminRecentAuditEvent[]
}

export function getSuperAdminStatus(signal?: AbortSignal) {
  return apiRequest<SuperAdminStatus>('/internal/super-admin/status', { signal })
}

export function bootstrapSuperAdmin() {
  return apiRequest<{ assigned: true; userId: string }>('/internal/super-admin/bootstrap', {
    method: 'POST',
    body: {},
  })
}

export function emergencyCompleteRecovery(id: string) {
  return apiRequest<void>(`/internal/recoveries/${encodeURIComponent(id)}/emergency-complete`, {
    method: 'POST',
    body: {},
  })
}

export function getTelegramAdminConfig(signal?: AbortSignal) {
  return apiRequest<TelegramAdminViewResponse>('/internal/telegram/config', { signal })
}

export function verifyTelegramBotToken(botToken: string) {
  return apiRequest<{ id: string; username: string; firstName: string }>(
    '/internal/telegram/verify-token',
    {
      method: 'POST',
      body: { botToken },
    },
  )
}

export function saveTelegramAdminConfig(input: {
  enabled: boolean
  mode: 'polling' | 'webhook'
  botToken?: string
  superAdminUserId?: string
  allowedChatIds: string[]
  alerts: TelegramAlertsConfig
}) {
  return apiRequest<TelegramAdminViewResponse>('/internal/telegram/config', {
    method: 'PUT',
    body: input,
  })
}

export function sendTelegramTestMessage(chatId?: string) {
  return apiRequest<{ delivered: number; total: number; errors: string[] }>(
    '/internal/telegram/test-message',
    {
      method: 'POST',
      body: chatId ? { chatId } : {},
    },
  )
}

export function rotateTelegramWebhookSecret() {
  return apiRequest<{ rotated: true }>('/internal/telegram/rotate-secret', {
    method: 'POST',
    body: {},
  })
}
