import { API_BASE_PATH } from '@/platform/config/env.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { AppApiError } from '@/platform/http/api-error.ts'
import { clearCsrfToken, ensureCsrfToken, getCsrfToken } from '@/platform/http/csrf.ts'
import type { ApiErrorEnvelope } from '@/platform/http/types.ts'

export interface AiQuotaSnapshot {
  usedTokens: number
  limitTokens: number
  remainingTokens: number
  usedRequests: number
  limitRequests: number
  remainingRequests: number
  unlimited: boolean
  blocked: boolean
}

export interface AiPublicStatusResponse {
  enabled: boolean
  configured: boolean
  model: string | null
  actorType: 'anonymous' | 'user'
  isAdmin: boolean
  quota: AiQuotaSnapshot
  globalExhausted: boolean
  suggestions: string[]
}

export interface AiQuickLink {
  path: string
  label: string
}

export interface AiChatResponse {
  reply: string
  model: string
  actorType: 'anonymous' | 'user'
  usage: {
    promptTokens: number
    completionTokens: number
    totalTokens: number
    estimated: boolean
    latencyMs: number
  }
  quota: AiQuotaSnapshot
  quickLinks: AiQuickLink[]
}

export interface AiQuotasConfig {
  anonymousDailyTokens: number
  anonymousDailyRequests: number
  userDailyTokens: number
  userDailyRequests: number
  globalDailyTokens: number
  adminExempt: boolean
}

export interface AiConfigView {
  enabled: boolean
  baseUrl: string
  hasApiKey: boolean
  apiKeyMask: string | null
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  customInstructions: string
  quotas: AiQuotasConfig
  lastTestedAt: string | null
  lastTestOk: boolean | null
  lastError: string | null
  updatedAt: string
  updatedBy: string
}

export interface AiPeriodSummary {
  totalTokens: number
  promptTokens: number
  completionTokens: number
  requests: number
  anonymousTokens: number
  anonymousRequests: number
  userTokens: number
  userRequests: number
  errorCount: number
  quotaBlockedCount: number
  avgLatencyMs: number
}

export interface AiUserUsageRow {
  actorKey: string
  userId: string
  name: string
  email: string
  todayTokens: number
  todayRequests: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  totalRequests: number
  lastUsedAt: string
  blocked: boolean
  customDailyTokens: number | null
  effectiveDailyLimit: number
  quotaResetAt: string | null
  note: string
}

export interface AiAnonymousUsageRow {
  actorKey: string
  visitorLabel: string
  todayTokens: number
  todayRequests: number
  totalTokens: number
  promptTokens: number
  completionTokens: number
  totalRequests: number
  lastUsedAt: string
  blocked: boolean
  customDailyTokens: number | null
  effectiveDailyLimit: number
  quotaResetAt: string | null
  note: string
}

export interface AiUsageLogRow {
  id: string
  actorType: 'anonymous' | 'user'
  actorKey: string
  actorLabel: string
  userEmail: string | null
  routePath: string
  locale: 'vi' | 'en'
  model: string
  promptTokens: number
  completionTokens: number
  totalTokens: number
  estimated: boolean
  latencyMs: number
  status: 'ok' | 'error' | 'quota_exceeded'
  errorCode: string | null
  questionPreview: string
  createdAt: string
}

export interface AiKnowledgeModuleInfo {
  id: string
  title: string
  category: 'product' | 'public' | 'account' | 'admin' | 'protocol' | 'support'
  routes: string[]
  adminOnly: boolean
  charCount: number
}

export interface AiAdminDashboardResponse {
  canManage: boolean
  config: AiConfigView
  summary: {
    today: AiPeriodSummary
    range7d: AiPeriodSummary
    range30d: AiPeriodSummary
    allTime: AiPeriodSummary
  }
  dailySeries: Array<{
    dayKey: string
    anonymousTokens: number
    userTokens: number
    totalTokens: number
    requests: number
  }>
  users: AiUserUsageRow[]
  anonymous: AiAnonymousUsageRow[]
  recentLogs: AiUsageLogRow[]
  knowledgeBase: AiKnowledgeModuleInfo[]
}

export function getAiPublicStatus(
  path: string,
  locale: 'vi' | 'en',
  signal?: AbortSignal,
) {
  const qs = new URLSearchParams({ path, locale }).toString()
  return apiRequest<AiPublicStatusResponse>(`/ai/status?${qs}`, { signal })
}

export function sendAiChatMessage(input: {
  message: string
  currentPath: string
  locale: 'vi' | 'en'
  history: Array<{ role: 'user' | 'assistant'; content: string }>
}) {
  return apiRequest<AiChatResponse>('/ai/chat', {
    method: 'POST',
    body: input,
  })
}

export async function streamAiChatMessage(
  input: {
    message: string
    currentPath: string
    locale: 'vi' | 'en'
    history: Array<{ role: 'user' | 'assistant'; content: string }>
  },
  handlers: {
    onDelta: (text: string) => void
    onDone: (res: AiChatResponse) => void
  },
  signal?: AbortSignal,
): Promise<void> {
  const csrf = getCsrfToken() || (await ensureCsrfToken())
  const response = await fetch(`${API_BASE_PATH}/ai/chat/stream`, {
    method: 'POST',
    credentials: 'same-origin',
    cache: 'no-store',
    headers: {
      Accept: 'text/event-stream',
      'Content-Type': 'application/json',
      'X-CSRF-Token': csrf,
    },
    body: JSON.stringify(input),
    signal,
  })

  if (!response.ok) {
    let payload: ApiErrorEnvelope | undefined
    try {
      payload = (await response.json()) as ApiErrorEnvelope
    } catch {
      payload = undefined
    }
    const code = payload?.error?.code ?? 'request_failed'
    if (code === 'invalid_csrf' || code === 'invalid_browser' || response.status === 401) {
      clearCsrfToken()
    }
    throw new AppApiError(
      response.status,
      code,
      payload?.error?.message ?? 'Your request could not be completed. Please try again.',
      payload?.error?.requestId ?? response.headers.get('X-Request-Id') ?? undefined,
    )
  }

  if (!response.body) {
    throw new AppApiError(502, 'ai_upstream_error', 'Streaming response body unavailable.')
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let receivedDone = false

  const dispatchBlock = (block: string) => {
    const lines = block.split('\n')
    let eventName = 'message'
    const dataLines: string[] = []
    for (const rawLine of lines) {
      const line = rawLine.replace(/\r$/, '')
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim())
      }
    }
    if (dataLines.length === 0) return
    const rawData = dataLines.join('\n')
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(rawData) as Record<string, unknown>
    } catch {
      return
    }
    if (eventName === 'delta' && typeof parsed.text === 'string') {
      handlers.onDelta(parsed.text)
    } else if (eventName === 'done') {
      receivedDone = true
      handlers.onDone(parsed as unknown as AiChatResponse)
    } else if (eventName === 'error') {
      throw new AppApiError(
        502,
        typeof parsed.code === 'string' ? parsed.code : 'ai_upstream_error',
        typeof parsed.message === 'string' ? parsed.message : 'AI stream failed.',
      )
    }
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let sep = buffer.indexOf('\n\n')
      while (sep !== -1) {
        const block = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        if (block.trim()) dispatchBlock(block)
        sep = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode()
    if (buffer.trim()) {
      for (const block of buffer.split('\n\n')) {
        if (block.trim()) dispatchBlock(block)
      }
    }
  } finally {
    reader.releaseLock()
  }

  if (!receivedDone && !signal?.aborted) {
    throw new AppApiError(502, 'ai_upstream_error', 'AI stream closed before completing.')
  }
}

export function getAiAdminDashboard(signal?: AbortSignal) {
  return apiRequest<AiAdminDashboardResponse>('/internal/ai/dashboard', { signal })
}

export function saveAiAdminConfig(input: {
  enabled: boolean
  baseUrl: string
  apiKey?: string
  clearApiKey?: boolean
  model: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  customInstructions: string
  quotas: AiQuotasConfig
}) {
  return apiRequest<AiAdminDashboardResponse>('/internal/ai/config', {
    method: 'PUT',
    body: input,
  })
}

export function testAiAdminConnection(input: {
  baseUrl?: string
  apiKey?: string
  model?: string
}) {
  return apiRequest<{
    ok: boolean
    model: string
    latencyMs: number
    replyPreview: string
    promptTokens: number
    completionTokens: number
    error: string | null
  }>('/internal/ai/test', {
    method: 'POST',
    body: input,
  })
}

export function listAiAdminModels(input: { baseUrl?: string; apiKey?: string }) {
  return apiRequest<{ models: string[] }>('/internal/ai/models', {
    method: 'POST',
    body: input,
  })
}

export function updateAiSubjectControl(input: {
  actorKey: string
  actorType: 'anonymous' | 'user'
  blocked?: boolean
  customDailyTokens?: number | null
  resetTodayQuota?: boolean
  note?: string
}) {
  return apiRequest<{ ok: true }>('/internal/ai/subjects/control', {
    method: 'POST',
    body: input,
  })
}
