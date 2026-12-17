export const ROUTES = {
  home: '/',
  login: '/login',
  invite: '/invite',
  forgotPassword: '/forgot-password',
  resetPassword: '/reset-password',
  verifyEmail: '/verify-email',
  signedOut: '/signed-out',
  error: '/error',
  account: '/account',
  billing: '/account/billing',
  wallet: '/account/wallet',
  orgs: '/orgs',
  legacyOrgs: '/account/orgs',
  notifications: '/account/notifications',
  accountApplications: '/account/applications',
  accountSecurity: '/account/security',
  accountSessions: '/account/sessions',
  accountMcp: '/account/mcp',
  accountMcpAuthorize: '/account/mcp/authorize',
  accountRecovery: '/account/recovery',
  internal: '/internal',
  internalBilling: '/internal/billing',
  internalSettings: '/internal/settings/general',
  internalUsers: '/internal/users',
  internalInvitations: '/internal/invitations',
  internalSessions: '/internal/sessions',
  internalClients: '/internal/clients',
  internalRecoveries: '/internal/recoveries',
  internalPolicies: '/internal/policies',
  internalMcp: '/internal/mcp',
  internalTelegram: '/internal/telegram',
  internalAi: '/internal/ai',
  internalAudit: '/internal/audit',
} as const

export type OrgSection =
  | 'overview'
  | 'members'
  | 'apps'
  | 'sso'
  | 'scim'
  | 'audit'
  | 'billing'
  | 'wallet'
  | 'settings'

export function orgPath(orgId: string, section: OrgSection = 'overview'): string {
  const base = `${ROUTES.orgs}/${encodeURIComponent(orgId)}`
  return section === 'overview' ? base : `${base}/${section}`
}

export function accountApplicationDetailPath(clientId: string): string {
  return `${ROUTES.accountApplications}/${encodeURIComponent(clientId)}`
}

export function internalClientDetailPath(clientId: string): string {
  return `${ROUTES.internalClients}/${encodeURIComponent(clientId)}`
}

export function internalUserDetailPath(userId: string): string {
  return `${ROUTES.internalUsers}/${encodeURIComponent(userId)}`
}
