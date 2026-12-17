import { apiRequest } from '@/platform/http/api-client.ts'
import type { CursorPage, UserStatus } from '@/platform/http/types.ts'

export type ClientScope = 'openid' | 'profile' | 'email' | 'offline_access'

export interface ClientMetadataPublic {
  client_id?: string
  client_name?: string
  application_type?: string
  redirect_uris?: string[]
  post_logout_redirect_uris?: string[]
  response_types?: string[]
  grant_types?: string[]
  token_endpoint_auth_method?: 'client_secret_basic' | 'client_secret_post'
  id_token_signed_response_alg?: string
  scope?: string
  require_auth_time?: boolean
}

export interface RegisteredClient {
  personal?: boolean
  workspaceId?: string
  disabledByAdmin?: boolean
  id: string
  clientId: string
  name: string
  status: 'active' | 'disabled'
  scopes: ClientScope[]
  requireMfa: boolean
  consent: 'explicit' | 'trusted'
  version: number
  metadata: ClientMetadataPublic
}

export interface ClientInputPayload {
  clientId: string
  name: string
  redirectUris: string[]
  postLogoutRedirectUris: string[]
  scopes: ClientScope[]
  requireMfa: boolean
  consent: 'explicit' | 'trusted'
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post'
}

export interface ClientSummary {
  activeUsers: number
  activeGrants: number
  offlineAccessUsers: number
  signIns24h: number
  signIns7d: number
  failedSignIns7d: number
  lastSignInAt: string | null
  createdAt: string
  updatedAt: string
}

export interface ClientAuthorizedUser {
  userId: string
  subject: string
  name: string
  email: string
  emailVerified: boolean
  status: UserStatus
  scopes: string[]
  offlineAccess: boolean
  grantCount: number
  firstAuthorizedAt: string
  lastAuthorizedAt: string
  expiresAt: string
}

export interface ClientActivityItem {
  eventId: string
  at: string
  actor: string
  actorName?: string
  actorEmail?: string
  target: string
  action: string
  outcome: 'success' | 'failure'
  requestId?: string
  metadata: Record<string, string | number | boolean>
}

export interface Workspace {
  id: string
  name: string
}

export function listWorkspaces(cursor?: string, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: '100' })
  if (cursor) params.set('cursor', cursor)
  return apiRequest<CursorPage<Workspace>>(`/me/workspaces?${params}`, { signal })
}

export function createWorkspace(name: string) {
  return apiRequest<Workspace>('/me/workspaces', { method: 'POST', body: { name } })
}

function clientsApi(base: '/me/clients' | '/internal/clients') {
  const path = (id: string) => `${base}/${encodeURIComponent(id)}`
  return {
    list(cursor?: string, workspaceId?: string, signal?: AbortSignal) {
      const params = new URLSearchParams({ limit: '25' })
      if (cursor) params.set('cursor', cursor)
      if (workspaceId) params.set('workspaceId', workspaceId)
      return apiRequest<CursorPage<RegisteredClient>>(`${base}?${params}`, { signal })
    },
    get(id: string, signal?: AbortSignal) {
      return apiRequest<RegisteredClient>(path(id), { signal })
    },
    summary(id: string, signal?: AbortSignal) {
      return apiRequest<ClientSummary>(`${path(id)}/summary`, { signal })
    },
    listUsers(
      id: string,
      options: { cursor?: string; limit?: number; search?: string } = {},
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams({ limit: String(options.limit ?? 25) })
      if (options.cursor) params.set('cursor', options.cursor)
      if (options.search?.trim()) params.set('search', options.search.trim())
      return apiRequest<CursorPage<ClientAuthorizedUser>>(`${path(id)}/users?${params}`, { signal })
    },
    revokeUser(id: string, userId: string) {
      return apiRequest<{ revokedGrants: number }>(
        `${path(id)}/users/${encodeURIComponent(userId)}`,
        { method: 'DELETE', body: {} },
      )
    },
    revokeAll(id: string) {
      return apiRequest<{ revokedGrants: number }>(`${path(id)}/revoke-all`, {
        method: 'POST',
        body: {},
      })
    },
    listActivity(
      id: string,
      options: { cursor?: string; limit?: number; outcome?: 'success' | 'failure' } = {},
      signal?: AbortSignal,
    ) {
      const params = new URLSearchParams({ limit: String(options.limit ?? 25) })
      if (options.cursor) params.set('cursor', options.cursor)
      if (options.outcome) params.set('outcome', options.outcome)
      return apiRequest<CursorPage<ClientActivityItem>>(`${path(id)}/activity?${params}`, {
        signal,
      })
    },
    create(input: ClientInputPayload, expectedUserId: string, workspaceId?: string) {
      return apiRequest<{ client: RegisteredClient; clientSecret: string }>(base, {
        method: 'POST',
        expectedUserId,
        body: { ...input, ...(workspaceId ? { workspaceId } : {}) },
      })
    },
    update(id: string, input: ClientInputPayload & { version: number }, expectedUserId: string) {
      return apiRequest<{ client: RegisteredClient }>(path(id), {
        method: 'PUT',
        body: input,
        expectedUserId,
      })
    },
    setStatus(id: string, status: 'active' | 'disabled') {
      return apiRequest<void>(`${path(id)}/status`, { method: 'PATCH', body: { status } })
    },
    rotate(id: string) {
      return apiRequest<{ clientSecret: string }>(`${path(id)}/secret`, {
        method: 'POST',
        body: {},
      })
    },
  }
}

export const personalClients = clientsApi('/me/clients')
export const internalClients = clientsApi('/internal/clients')
