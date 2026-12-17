import { ROUTES } from '@/app/routes.ts'

export const loadAccountOverview = () =>
  import('@/features/account/index.ts').then((m) => ({ default: m.AccountOverviewPage }))

export const loadAccountSecurity = () =>
  import('@/features/account/index.ts').then((m) => ({ default: m.AccountSecurityPage }))

export const loadAccountSessions = () =>
  import('@/features/account/index.ts').then((m) => ({ default: m.AccountSessionsPage }))

export const loadApplications = () =>
  import('@/features/applications/ApplicationsPage.tsx').then((m) => ({
    default: m.ApplicationsPage,
  }))

export const loadApplicationDetail = () =>
  import('@/features/applications/ApplicationDetailPage.tsx').then((m) => ({
    default: m.ApplicationDetailPage,
  }))

export const loadOrganizations = () => import('@/features/organizations/OrganizationsPage.tsx')
export const loadBilling = () => import('@/features/billing/BillingPage.tsx')
export const loadInbox = () => import('@/features/notifications/InboxPage.tsx')
export const loadFinance = () => import('@/features/billing/FinancePage.tsx')
export const loadGeneralSettings = () => import('@/features/settings/GeneralSettingsPage.tsx')

export const loadAdminOverview = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminOverviewPage }))

export const loadAdminUsers = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminUsersPage }))

export const loadAdminUserDetail = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminUserDetailPage }))

export const loadAdminInvitations = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminInvitationsPage }))

export const loadAdminSessions = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminSessionsPage }))

export const loadAdminRecoveries = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminRecoveriesPage }))

export const loadAdminPolicies = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminPoliciesPage }))

export const loadAdminMcp = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminMcpPage }))

export const loadAdminTelegram = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminTelegramPage }))

export const loadAdminAi = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminAiPage }))

export const loadMcpAuthorize = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.McpAuthorizePage }))

export const loadAdminAudit = () =>
  import('@/features/admin/index.ts').then((m) => ({ default: m.AdminAuditPage }))

export function preloadDashboardPath(path: string): void {
  const clean = path.split('?')[0]
  if (clean === ROUTES.account) {
    void loadAccountOverview()
  } else if (clean === ROUTES.orgs || clean.startsWith(`${ROUTES.orgs}/`)) {
    if (clean.endsWith('/billing') || clean.endsWith('/wallet')) {
      void loadBilling()
    } else {
      void loadOrganizations()
    }
  } else if (clean === ROUTES.billing || clean === ROUTES.wallet) {
    void loadBilling()
  } else if (clean === ROUTES.notifications) {
    void loadInbox()
  } else if (clean === ROUTES.internalBilling) {
    void loadFinance()
  } else if (clean === ROUTES.internalSettings) {
    void loadGeneralSettings()
  } else if (clean === ROUTES.accountApplications || clean === ROUTES.internalClients) {
    void loadApplications()
  } else if (
    clean.startsWith(`${ROUTES.accountApplications}/`) ||
    clean.startsWith(`${ROUTES.internalClients}/`)
  ) {
    void loadApplicationDetail()
  } else if (clean === ROUTES.accountSecurity) {
    void loadAccountSecurity()
  } else if (clean === ROUTES.accountSessions) {
    void loadAccountSessions()
  } else if (clean === ROUTES.internal) {
    void loadAdminOverview()
  } else if (clean === ROUTES.internalUsers) {
    void loadAdminUsers()
  } else if (clean.startsWith(`${ROUTES.internalUsers}/`)) {
    void loadAdminUserDetail()
  } else if (clean === ROUTES.internalInvitations) {
    void loadAdminInvitations()
  } else if (clean === ROUTES.internalSessions) {
    void loadAdminSessions()
  } else if (clean === ROUTES.internalRecoveries) {
    void loadAdminRecoveries()
  } else if (clean === ROUTES.internalPolicies) {
    void loadAdminPolicies()
  } else if (clean === ROUTES.internalMcp || clean === ROUTES.accountMcp) {
    void loadAdminMcp()
  } else if (clean === ROUTES.internalTelegram) {
    void loadAdminTelegram()
  } else if (clean === ROUTES.internalAi) {
    void loadAdminAi()
  } else if (clean === ROUTES.internalAudit) {
    void loadAdminAudit()
  }
}
