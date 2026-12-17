import { apiRequest } from '@/platform/http/api-client.ts'
import type { CursorPage, PublicProfile } from '@/platform/http/types.ts'
import type { RegistrationPayload } from '@/platform/security/webauthn.ts'

export interface LinkedApplication {
  clientId: string
  name: string
}

export interface SecurityKeySummary {
  _id: string
  name: string
  createdAt: string
  lastUsedAt?: string
  deviceType: string
  backedUp: boolean
}

export interface MfaFactorsStatus {
  totp: { id: string; createdAt: string } | null
  securityKeys: SecurityKeySummary[]
  remainingRecoveryCodes: number
}

export interface TotpEnrollment {
  factorId: string
  secret: string
  uri: string
}

export interface PortalSessionItem {
  id: string
  current: boolean
  kind: 'full' | 'recovery'
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  userAgent: string
}

export interface LinkedIdentities {
  google: { linked: boolean; linkedAt?: string }
  hasPassword: boolean
}

export function listLinkedApplications(cursor?: string, limit = 25, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  return apiRequest<CursorPage<LinkedApplication>>(`/me/applications?${params.toString()}`, {
    signal,
  })
}

export function updateProfile(name: string) {
  return apiRequest<PublicProfile>('/me', { method: 'PATCH', body: { name } })
}

export function changePassword(currentPassword: string, password: string) {
  return apiRequest<void>('/me/password', {
    method: 'POST',
    body: { currentPassword, password },
  })
}

export function requestEmailChange(email: string) {
  return apiRequest<{ message: string }>('/me/email-change', {
    method: 'POST',
    body: { email },
  })
}

export function getMfaStatus(signal?: AbortSignal) {
  return apiRequest<MfaFactorsStatus>('/me/mfa', { signal })
}

export function startPortalTotpEnroll() {
  return apiRequest<TotpEnrollment>('/me/mfa/totp/enroll', { method: 'POST', body: {} })
}

export function confirmPortalTotpEnroll(factorId: string, code: string) {
  return apiRequest<{ recoveryCodes: string[]; signInRequired: true }>('/me/mfa/totp/confirm', {
    method: 'POST',
    body: { factorId, code },
  })
}

export function removePortalTotp() {
  return apiRequest<void>('/me/mfa/totp', { method: 'DELETE', body: {} })
}

export function requestWebAuthnRegistrationOptions() {
  return apiRequest<{ challengeToken: string; options: Record<string, unknown> }>(
    '/me/mfa/webauthn/options',
    { method: 'POST', body: {} },
  )
}

export function confirmWebAuthnRegistration(
  challengeToken: string,
  name: string,
  response: RegistrationPayload,
) {
  return apiRequest<{ signInRequired: true }>('/me/mfa/webauthn/confirm', {
    method: 'POST',
    body: { challengeToken, name, response },
  })
}

export function removeSecurityKey(id: string) {
  return apiRequest<void>(`/me/mfa/webauthn/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export function regenerateRecoveryCodes() {
  return apiRequest<{ recoveryCodes: string[] }>('/me/recovery-codes', {
    method: 'POST',
    body: {},
  })
}

export function listSessions(cursor?: string, limit = 25, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  return apiRequest<CursorPage<PortalSessionItem>>(`/me/sessions?${params.toString()}`, { signal })
}

export function revokeSession(id: string) {
  return apiRequest<void>(`/me/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export function revokeAllSessions() {
  return apiRequest<void>('/me/sessions', { method: 'DELETE', body: {} })
}

export function getLinkedIdentities(signal?: AbortSignal) {
  return apiRequest<LinkedIdentities>('/me/identities', { signal })
}

export function startGoogleLink() {
  return apiRequest<{ redirectTo: string }>('/me/identities/google', {
    method: 'POST',
    body: {},
  })
}

export function unlinkGoogle() {
  return apiRequest<void>('/me/identities/google', { method: 'DELETE', body: {} })
}
