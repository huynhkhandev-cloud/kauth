import { API_BASE_PATH } from '@/platform/config/env.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import type { CursorPage, PublicProfile, Role, UserStatus } from '@/platform/http/types.ts'

export interface AdminUser extends PublicProfile {
  roles: Role[]
  mfaEnabled?: boolean
  activeSessionCount?: number
}

export interface AdminRecentAuditEvent {
  eventId: string
  at: string
  actor: string
  target: string
  action: string
  outcome: 'success' | 'failure'
  requestId?: string
  metadata: Record<string, string | number | boolean>
}

export interface AdminOverviewData {
  permissions: string[]
  users: {
    total: number
    active: number
    invited: number
    suspended: number
    emailVerified: number
    mfaEnrolled: number
    totpEnrolled: number
    passkeyEnrolled: number
    googleLinked: number
    roleBreakdown: Record<Role, number>
  } | null
  invitations: {
    pending: number
    accepted: number
    revoked: number
    expired: number
  } | null
  sessions: {
    activeTotal: number
    fullSessions: number
    recoverySessions: number
    uniqueActiveUsers: number
  } | null
  clients: {
    total: number
    active: number
    disabled: number
    mfaRequired: number
    trusted: number
    totalLiveGrants: number
  } | null
  recoveries: {
    pending: number
    approved: number
    awaitingHold: number
    readyToComplete: number
  } | null
  security24h: {
    signInSucceeded: number
    signInFailed: number
    mfaFailed: number
    adminActions: number
    recentEvents: AdminRecentAuditEvent[]
  } | null
  system: {
    issuer: string
    discoveryUrl: string
    jwksUrl: string
    googleEnabled: boolean
    webauthnEnabled: boolean
    registrationMode: string
    signingKeyCount: number
    activeSigningKid: string
    health: {
      databaseConnected: boolean
      providerInitialized: boolean
      mailPending: number
      mailDead: number
      grantAuditPending: number
    } | null
  }
}

export interface AdminUserDetailData {
  user: {
    id: string
    subject: string
    email: string
    emailVerified: boolean
    emailVerifiedAt: string | null
    name: string
    status: UserStatus
    requireMfaEnrollment: boolean
    createdAt: string
    updatedAt: string
  }
  roles: Array<{
    role: Role
    assignedBy: string
    createdAt: string
  }>
  credentials: {
    hasPassword: boolean
    passwordChangedAt: string | null
    totp: { active: true; createdAt: string } | null
    passkeys: Array<{
      id: string
      name: string
      deviceType: string
      backedUp: boolean
      createdAt: string
      lastUsedAt: string | null
    }>
    remainingRecoveryCodes: number
    google: {
      linked: boolean
      linkedAt: string | null
    }
  }
  sessions: Array<{
    id: string
    current: boolean
    kind: 'full' | 'recovery'
    amr: string[]
    userAgent: string
    createdAt: string
    lastSeenAt: string
    expiresAt: string
  }>
  applications: Array<{
    clientId: string
    name: string
    scopes: string[]
    offlineAccess: boolean
    grantCount: number
    createdAt: string
    expiresAt: string
  }>
  recoveries: Array<{
    id: string
    status: 'pending' | 'approved' | 'completed' | 'cancelled'
    evidence: string
    approvalsCount: number
    notBefore: string
    expiresAt: string
    createdAt: string
  }>
  recentActivity: AdminRecentAuditEvent[]
}

export interface AdminInvitationItem {
  id: string
  email: string
  name: string
  roles: Role[]
  invitedBy: string
  invitedByEmail: string | null
  invitedByName: string | null
  status: 'pending' | 'accepted' | 'revoked'
  expired: boolean
  createdAt: string
  expiresAt: string
}

export interface AdminGlobalSessionItem {
  id: string
  current: boolean
  userId: string
  userName: string
  userEmail: string
  userStatus: UserStatus
  userRoles: Role[]
  kind: 'full' | 'recovery'
  amr: string[]
  userAgent: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
}

export interface AdminPoliciesData {
  oidc: {
    issuer: string
    discoveryUrl: string
    jwksUrl: string
    authorizationEndpoint: string
    tokenEndpoint: string
    userinfoEndpoint: string
    revocationEndpoint: string
    endSessionEndpoint: string
  }
  authentication: {
    registrationMode: string
    passwordMinLength: number
    passwordMaxLength: number
    googleEnabled: boolean
    googleAllowSignup: boolean
    webauthnEnabled: boolean
    stepUpMaxAgeSeconds: number
    recoveryApprovalsRequired: number
    recoveryHoldHours: number
  }
  lifetimes: {
    codeTtlSeconds: number
    accessTokenTtlSeconds: number
    idTokenTtlSeconds: number
    interactionTtlSeconds: number
    sessionIdleSeconds: number
    sessionAbsoluteSeconds: number
    adminIdleSeconds: number
    adminAbsoluteSeconds: number
    refreshIdleSeconds: number
    refreshAbsoluteSeconds: number
    auditRetentionDays: number
    mailRetentionDays: number
  }
  signing: {
    activeSigningKid: string
    signingKeyIds: string[]
    activatedAtSeconds?: number
    earliestRetireAfterSeconds?: number
  }
  roles: Array<{
    role: Role
    permissions: string[]
    memberCount: number | null
  }>
}

export interface RecoveryRequestItem {
  _id: string
  userId: string
  requestedBy: string
  approvedBy?: string
  evidence: string
  approvals: string[]
  status: 'pending' | 'approved' | 'completed' | 'cancelled'
  notBefore: string
  expiresAt: string
  createdAt: string
  userEmail?: string
  userName?: string
  requestedByEmail?: string
}

export interface AuditEventItem {
  _id: string
  eventId: string
  at: string
  actor: string
  target: string
  action: string
  outcome: 'success' | 'failure'
  requestId?: string
  metadata: Record<string, string | number | boolean>
}

export interface AuditFilter {
  cursor?: string
  limit?: number
  actor?: string
  action?: string
  from?: string
  to?: string
}

export interface SystemHealthDiagnostics {
  databaseConnected: boolean
  providerInitialized: boolean
  mail: {
    pending: number
    awaitingRetry: number
    expiredLeases: number
    dead: number
    oldestAgeSeconds: number
  }
  grantRevocationAudit: {
    pending: number
    oldestAgeSeconds: number
  }
  activeSigningKid: string
  signingKeyIds: string[]
  signingSchedule: {
    activatedAtSeconds?: number
    earliestRetireAfterSeconds?: number
  }
}

export function getAdminOverview(signal?: AbortSignal) {
  return apiRequest<AdminOverviewData>('/internal/overview', { signal })
}

export function getAdminPolicies(signal?: AbortSignal) {
  return apiRequest<AdminPoliciesData>('/internal/policies', { signal })
}

export function listUsers(
  query: { cursor?: string; limit?: number; email?: string; search?: string; status?: UserStatus },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ limit: String(query.limit ?? 25) })
  if (query.cursor) params.set('cursor', query.cursor)
  if (query.email) params.set('email', query.email)
  if (query.search) params.set('search', query.search)
  if (query.status) params.set('status', query.status)
  return apiRequest<CursorPage<AdminUser>>(`/internal/users?${params.toString()}`, { signal })
}

export function getAdminUserDetail(userId: string, signal?: AbortSignal) {
  return apiRequest<AdminUserDetailData>(`/internal/users/${encodeURIComponent(userId)}`, {
    signal,
  })
}

export function revokeAdminUserAllSessions(userId: string) {
  return apiRequest<void>(`/internal/users/${encodeURIComponent(userId)}/sessions`, {
    method: 'DELETE',
    body: {},
  })
}

export function revokeAdminUserSession(userId: string, sessionId: string) {
  return apiRequest<void>(
    `/internal/users/${encodeURIComponent(userId)}/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE', body: {} },
  )
}

export function revokeAdminUserApplication(userId: string, clientId: string) {
  return apiRequest<void>(
    `/internal/users/${encodeURIComponent(userId)}/applications/${encodeURIComponent(clientId)}`,
    { method: 'DELETE', body: {} },
  )
}

export function triggerAdminPasswordReset(userId: string) {
  return apiRequest<{ message: string }>(
    `/internal/users/${encodeURIComponent(userId)}/password-reset`,
    { method: 'POST', body: {} },
  )
}

export function inviteMember(input: { email: string; name: string; roles: Role[] }) {
  return apiRequest<{ message: string }>('/internal/users/invitations', {
    method: 'POST',
    body: input,
  })
}

export function listAdminInvitations(
  query: { cursor?: string; limit?: number; status?: 'pending' | 'accepted' | 'revoked'; search?: string },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ limit: String(query.limit ?? 25) })
  if (query.cursor) params.set('cursor', query.cursor)
  if (query.status) params.set('status', query.status)
  if (query.search) params.set('search', query.search)
  return apiRequest<CursorPage<AdminInvitationItem>>(
    `/internal/invitations?${params.toString()}`,
    { signal },
  )
}

export function revokeAdminInvitation(id: string) {
  return apiRequest<void>(`/internal/invitations/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export function resendAdminInvitation(id: string) {
  return apiRequest<{ message: string }>(`/internal/invitations/${encodeURIComponent(id)}/resend`, {
    method: 'POST',
    body: {},
  })
}

export function listAdminSessions(
  query: { cursor?: string; limit?: number; kind?: 'full' | 'recovery'; search?: string },
  signal?: AbortSignal,
) {
  const params = new URLSearchParams({ limit: String(query.limit ?? 25) })
  if (query.cursor) params.set('cursor', query.cursor)
  if (query.kind) params.set('kind', query.kind)
  if (query.search) params.set('search', query.search)
  return apiRequest<CursorPage<AdminGlobalSessionItem>>(
    `/internal/sessions?${params.toString()}`,
    { signal },
  )
}

export function revokeAdminSession(id: string) {
  return apiRequest<void>(`/internal/sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export function requestUserEmailVerification(userId: string) {
  return apiRequest<{ message: string }>(
    `/internal/users/${encodeURIComponent(userId)}/email-verification`,
    { method: 'POST', body: {} },
  )
}

export function setMemberStatus(userId: string, status: 'active' | 'suspended') {
  return apiRequest<void>(`/internal/users/${encodeURIComponent(userId)}/status`, {
    method: 'PATCH',
    body: { status },
  })
}

export function assignMemberRole(userId: string, role: Role) {
  return apiRequest<void>(
    `/internal/roles/${encodeURIComponent(userId)}/${encodeURIComponent(role)}`,
    { method: 'PUT', body: {} },
  )
}

export function revokeMemberRole(userId: string, role: Role) {
  return apiRequest<void>(
    `/internal/roles/${encodeURIComponent(userId)}/${encodeURIComponent(role)}`,
    { method: 'DELETE', body: {} },
  )
}

export function requestManualRecovery(userId: string, evidenceReference: string) {
  return apiRequest<{ id: string; status: string; expiresAt: string }>(
    `/internal/users/${encodeURIComponent(userId)}/recovery`,
    { method: 'POST', body: { evidenceReference } },
  )
}

export function listRecoveries(cursor?: string, limit = 25, signal?: AbortSignal) {
  const params = new URLSearchParams({ limit: String(limit) })
  if (cursor) params.set('cursor', cursor)
  return apiRequest<CursorPage<RecoveryRequestItem>>(`/internal/recoveries?${params.toString()}`, {
    signal,
  })
}

export function approveRecoveryRequest(id: string) {
  return apiRequest<{ id: string; status: string; notBefore: string; approvals: string[] }>(
    `/internal/recoveries/${encodeURIComponent(id)}/approvals`,
    { method: 'POST', body: {} },
  )
}

export function cancelRecoveryRequest(id: string) {
  return apiRequest<void>(`/internal/recoveries/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    body: {},
  })
}

export function completeRecoveryRequest(id: string) {
  return apiRequest<void>(`/internal/recoveries/${encodeURIComponent(id)}/complete`, {
    method: 'POST',
    body: {},
  })
}

function buildAuditParams(filter: AuditFilter): URLSearchParams {
  const params = new URLSearchParams({ limit: String(filter.limit ?? 25) })
  if (filter.cursor) params.set('cursor', filter.cursor)
  if (filter.actor) params.set('actor', filter.actor)
  if (filter.action) params.set('action', filter.action)
  if (filter.from) params.set('from', filter.from)
  if (filter.to) params.set('to', filter.to)
  return params
}

export function listAuditEvents(filter: AuditFilter, signal?: AbortSignal) {
  return apiRequest<CursorPage<AuditEventItem>>(
    `/internal/audit?${buildAuditParams(filter).toString()}`,
    { signal },
  )
}

export function auditExportDownloadUrl(filter: AuditFilter): string {
  return `${API_BASE_PATH}/internal/audit/export?${buildAuditParams(filter).toString()}`
}

export function getSystemHealth(signal?: AbortSignal) {
  return apiRequest<SystemHealthDiagnostics>('/internal/health', { signal })
}
