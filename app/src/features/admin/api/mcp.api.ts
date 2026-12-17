import { apiRequest } from '@/platform/http/api-client.ts'
import type { AdminRecentAuditEvent } from './admin.api.ts'

export type McpAudience = 'personal' | 'internal'

export type McpScope =
  | 'mcp:me:profile:read'
  | 'mcp:me:sessions:read'
  | 'mcp:me:sessions:write'
  | 'mcp:me:apps:read'
  | 'mcp:me:apps:write'
  | 'mcp:overview:read'
  | 'mcp:users:read'
  | 'mcp:sessions:read'
  | 'mcp:sessions:write'
  | 'mcp:clients:read'
  | 'mcp:clients:write'
  | 'mcp:policies:read'
  | 'mcp:audit:read'

export interface McpTokenView {
  id: string
  prefix: string
  name: string
  description: string
  ownerId: string
  ownerEmail: string | null
  ownerName: string | null
  scopes: McpScope[]
  status: 'active' | 'revoked' | 'expired'
  usageCount: number
  lastUsedAt: string | null
  expiresAt: string
  revokedAt: string | null
  createdAt: string
}

export interface McpScopeInfo {
  scope: McpScope
  audience: McpAudience
  category: 'read' | 'write'
  labelEn: string
  labelVi: string
  descriptionEn: string
  descriptionVi: string
  permitted: boolean
}

export interface McpToolInfo {
  name: string
  title: string
  description: string
  audience: McpAudience
  scope: McpScope
  readOnly: boolean
  destructive: boolean
  inputSchema: Record<string, unknown>
  sampleArgs: Record<string, unknown>
  permitted: boolean
}

export interface McpResourceInfo {
  uri: string
  name: string
  description: string
  mimeType: string
  audience: McpAudience
  scope: McpScope
  permitted: boolean
}

export interface McpPromptInfo {
  name: string
  title: string
  description: string
  audience: McpAudience
  scope: McpScope
  arguments: Array<{ name: string; description: string; required: boolean }>
  permitted: boolean
}

export interface McpInfoResponse {
  endpoints: {
    mcpEndpoint: string
    protectedResourceMetadataUrl: string
    oidcIssuer: string
    protocolVersion: string
    serverInfo: {
      name: string
      title: string
      version: string
    }
  }
  stats: {
    activeTokens: number
    revokedTokens: number
    expiredTokens: number
    totalTokens: number
    totalInvocations: number
    calls24h: number
  }
  availableScopes: McpScopeInfo[]
  tools: McpToolInfo[]
  resources: McpResourceInfo[]
  prompts: McpPromptInfo[]
  recentActivity: AdminRecentAuditEvent[]
}

function mcpBase(personal: boolean): string {
  return personal ? '/me/mcp' : '/internal/mcp'
}

export function getMcpInfo(personal = false, signal?: AbortSignal) {
  return apiRequest<McpInfoResponse>(`${mcpBase(personal)}/info`, { signal })
}

export function listMcpTokens(personal = false, signal?: AbortSignal) {
  return apiRequest<{ items: McpTokenView[] }>(`${mcpBase(personal)}/tokens`, { signal })
}

export function createMcpToken(
  input: {
    name: string
    description?: string
    scopes: McpScope[]
    expiresInDays: number
  },
  personal = false,
) {
  return apiRequest<{ token: string; record: McpTokenView }>(`${mcpBase(personal)}/tokens`, {
    method: 'POST',
    body: input,
  })
}

export function revokeMcpToken(id: string, personal = false) {
  return apiRequest<void>(`${mcpBase(personal)}/tokens/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export interface McpOAuthRequestDetails {
  requestId: string
  clientId: string
  clientName: string
  redirectUri: string
  resource: string
  expiresAt: string
  requestedScopes: McpScope[]
  defaultScopes: McpScope[]
  availableScopes: McpScopeInfo[]
}

export function getMcpOAuthRequest(requestId: string, signal?: AbortSignal) {
  return apiRequest<McpOAuthRequestDetails>(
    `/me/mcp/oauth/requests/${encodeURIComponent(requestId)}`,
    { signal },
  )
}

export function submitMcpOAuthDecision(input: {
  requestId: string
  approve: boolean
  scopes?: McpScope[]
}) {
  return apiRequest<{ redirectUrl: string }>('/me/mcp/oauth/decision', {
    method: 'POST',
    body: input,
  })
}

export function runMcpPlayground(
  tool: string,
  args: Record<string, unknown>,
  personal = false,
) {
  return apiRequest<{ tool: string; durationMs: number; result: unknown }>(
    `${mcpBase(personal)}/playground`,
    {
      method: 'POST',
      body: { tool, arguments: args },
    },
  )
}
