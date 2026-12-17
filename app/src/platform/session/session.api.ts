import { API_BASE_PATH } from '@/platform/config/env.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { clearCsrfToken } from '@/platform/http/csrf.ts'
import { isApiError } from '@/platform/http/api-error.ts'
import type { Assurance, Permission, PublicProfile, Role } from '@/platform/http/types.ts'

export interface AuthMethods {
  password: boolean
  google: boolean
  googleSignupAllowed: boolean
}

export interface PortalSession {
  user: PublicProfile
  roles: Role[]
  permissions: Permission[]
  assurance: Assurance
  kind: 'full' | 'recovery'
  csrfToken: string
  expiresAt: string
}

export type PortalDestination =
  | 'account'
  | 'orgs'
  | 'billing'
  | 'wallet'
  | 'notifications'
  | 'security'
  | 'internalBilling'
  | 'internalSettings'
  | 'internal'
  | 'applications'
  | 'internalClients'
  | 'mcpAuthorize'

export function getAuthMethods(signal?: AbortSignal) {
  return apiRequest<AuthMethods>('/auth/methods', { signal })
}

export async function fetchPortalSession(signal?: AbortSignal): Promise<PortalSession> {
  return apiRequest<PortalSession>('/portal/session', { signal })
}

export async function signOutPortal(scope: 'portal' | 'all' = 'portal'): Promise<void> {
  try {
    await apiRequest<void>('/portal/logout', { method: 'POST', body: { scope } })
  } catch (err) {
    if (scope !== 'portal' || !isApiError(err) || err.status !== 401 || err.code !== 'unauthenticated') throw err
  }
  clearCsrfToken()
}

export function portalSignInUrl(
  destination: PortalDestination = 'account',
  stepUp = false,
  clientSaveId?: string,
  mcpRequestId?: string,
  forceLogin = !stepUp,
): string {
  const params = new URLSearchParams({
    destination,
    stepUp: stepUp ? 'true' : 'false',
  })
  if (clientSaveId) params.set('clientSaveId', clientSaveId)
  if (mcpRequestId) params.set('mcpRequestId', mcpRequestId)
  if (forceLogin) params.set('prompt', 'login')
  return `${API_BASE_PATH}/portal/auth/start?${params.toString()}`
}
