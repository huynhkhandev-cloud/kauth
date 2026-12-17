import { Component, lazy, Suspense, useEffect, type ErrorInfo, type ReactNode } from 'react'
import { isPublicArticle } from '@/features/public-info/pages.ts'
import { ProtectedRoute } from '@/app/guards/ProtectedRoute.tsx'
import { PortalLayout, type PortalSection } from '@/app/layouts/PortalLayout.tsx'
import {
  loadAccountOverview,
  loadAccountSecurity,
  loadAccountSessions,
  loadAdminAi,
  loadAdminAudit,
  loadAdminInvitations,
  loadAdminMcp,
  loadAdminOverview,
  loadAdminPolicies,
  loadAdminRecoveries,
  loadAdminSessions,
  loadAdminTelegram,
  loadAdminUserDetail,
  loadAdminUsers,
  loadApplicationDetail,
  loadApplications,
  loadBilling,
  loadFinance,
  loadGeneralSettings,
  loadInbox,
  loadMcpAuthorize,
  loadOrganizations,
} from '@/app/route-preload.ts'
import { orgPath, ROUTES, type OrgSection } from '@/app/routes.ts'
import { AiChatWidget } from '@/features/ai/AiChatWidget.tsx'
import { ErrorPage } from '@/features/public-actions/pages/ErrorPage.tsx'
import { HomePage } from '@/features/public-actions/pages/HomePage.tsx'
import type { Permission } from '@/platform/http/types.ts'
import { I18nProvider } from '@/platform/i18n/I18nProvider.tsx'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { RouterProvider } from '@/platform/router/Router.tsx'
import {
  matchAccountApplicationId,
  matchInteractionUid,
  matchInternalClientId,
  matchInternalUserId,
  matchLegacyOrgRoute,
  matchOrgRoute,
  useRouter,
} from '@/platform/router/router-context.ts'
import { RouteSeo } from '@/platform/seo/RouteSeo.tsx'
import type { PortalDestination } from '@/platform/session/session.api.ts'
import { SessionProvider } from '@/platform/session/SessionProvider.tsx'
import { ThemeProvider } from '@/platform/theme/ThemeProvider.tsx'

// Zone 1 — Public & OIDC Interactions (HomePage eagerly loaded for optimal LCP)
const InteractionPage = lazy(() =>
  import('@/features/interactions/index.ts').then((m) => ({ default: m.InteractionPage })),
)
const LoginPage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.LoginPage })),
)
const InvitePage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.InvitePage })),
)
const ForgotPasswordPage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.ForgotPasswordPage })),
)
const ResetPasswordPage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.ResetPasswordPage })),
)
const VerifyEmailPage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.VerifyEmailPage })),
)
const SignedOutPage = lazy(() =>
  import('@/features/public-actions/index.ts').then((m) => ({ default: m.SignedOutPage })),
)
const PublicArticlePage = lazy(() => import('@/features/public-info/PublicArticlePage.tsx'))

// Zone 2 — Personal Portal
const AccountOverviewPage = lazy(loadAccountOverview)
const AccountSecurityPage = lazy(loadAccountSecurity)
const AccountSessionsPage = lazy(loadAccountSessions)
const AccountRecoveryPage = lazy(() =>
  import('@/features/account/index.ts').then((m) => ({ default: m.AccountRecoveryPage })),
)
const BillingPage = lazy(loadBilling)
const InboxPage = lazy(loadInbox)

// Zone 3 — Organization Portal
const OrganizationsPage = lazy(loadOrganizations)

// Zone 4 — Applications & Internal Operations Console
const GeneralSettingsPage = lazy(loadGeneralSettings)
const FinancePage = lazy(loadFinance)
const AdminOverviewPage = lazy(loadAdminOverview)
const AdminUsersPage = lazy(loadAdminUsers)
const AdminUserDetailPage = lazy(loadAdminUserDetail)
const AdminInvitationsPage = lazy(loadAdminInvitations)
const AdminSessionsPage = lazy(loadAdminSessions)
const ApplicationsPage = lazy(loadApplications)
const ApplicationDetailPage = lazy(loadApplicationDetail)
const AdminRecoveriesPage = lazy(loadAdminRecoveries)
const AdminPoliciesPage = lazy(loadAdminPolicies)
const AdminMcpPage = lazy(loadAdminMcp)
const AdminTelegramPage = lazy(loadAdminTelegram)
const AdminAiPage = lazy(loadAdminAi)
const McpAuthorizePage = lazy(loadMcpAuthorize)
const AdminAuditPage = lazy(loadAdminAudit)

interface ErrorBoundaryState {
  hasError: boolean
}

class AppErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(): ErrorBoundaryState {
    return { hasError: true }
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Keep error output sanitized; never log credentials or sensitive component state.
  }

  render() {
    if (this.state.hasError) {
      return <ErrorPage />
    }
    return this.props.children
  }
}

function LegacyOrgRedirect({ orgId }: { orgId?: string }) {
  const { location, navigate } = useRouter()
  useEffect(() => {
    if (!orgId) {
      navigate(`${ROUTES.orgs}${location.search}`, { replace: true })
      return
    }
    const params = new URLSearchParams(location.search)
    const tab = params.get('tab')
    let targetSection: OrgSection = 'overview'
    if (params.has('idpVerified') || params.has('idpError') || tab === 'identity') {
      targetSection = 'sso'
    } else if (tab === 'apps') {
      targetSection = 'apps'
    } else if (tab === 'members') {
      targetSection = 'members'
    }
    params.delete('tab')
    const qs = params.toString()
    navigate(`${orgPath(orgId, targetSection)}${qs ? `?${qs}` : ''}`, { replace: true })
  }, [orgId, location.search, navigate])
  return null
}

interface DashboardRouteMatch {
  section: PortalSection
  wide: boolean
  destination: PortalDestination
  permission?: Permission
  requireAdmin?: boolean
  element: ReactNode
}

function matchDashboardRoute(path: string): DashboardRouteMatch | null {
  // Backward-compatible redirect from /account/orgs* -> /orgs*
  const legacyOrg = matchLegacyOrgRoute(path)
  if (legacyOrg) {
    return {
      section: 'organization',
      wide: true,
      destination: 'orgs',
      element: <LegacyOrgRedirect orgId={legacyOrg.orgId} />,
    }
  }

  // Organization Portal (/orgs & /orgs/:orgId/*)
  if (path === ROUTES.orgs) {
    return {
      section: 'organization',
      wide: true,
      destination: 'orgs',
      element: <OrganizationsPage key="orgs:directory" />,
    }
  }
  const orgMatch = matchOrgRoute(path)
  if (orgMatch) {
    if (orgMatch.section === 'billing' || orgMatch.section === 'wallet') {
      return {
        section: 'organization',
        wide: true,
        destination: 'orgs',
        element: (
          <BillingPage
            key={`org-billing:${orgMatch.orgId}:${orgMatch.section}`}
            orgId={orgMatch.orgId}
            walletView={orgMatch.section === 'wallet'}
          />
        ),
      }
    }
    return {
      section: 'organization',
      wide: true,
      destination: 'orgs',
      element: (
        <OrganizationsPage
          key={`org:${orgMatch.orgId}`}
          id={orgMatch.orgId}
          section={orgMatch.section}
        />
      ),
    }
  }

  const accountAppId = matchAccountApplicationId(path)
  if (accountAppId) {
    return {
      section: 'personal',
      wide: true,
      destination: 'applications',
      element: <ApplicationDetailPage key={`personal:${accountAppId}`} clientId={accountAppId} personal />,
    }
  }

  const internalClientId = matchInternalClientId(path)
  if (internalClientId) {
    return {
      section: 'internal',
      wide: true,
      destination: 'internalClients',
      permission: 'clients:write',
      element: (
        <ApplicationDetailPage
          key={`internal:${internalClientId}`}
          clientId={internalClientId}
          personal={false}
        />
      ),
    }
  }

  const internalUserId = matchInternalUserId(path)
  if (internalUserId) {
    return {
      section: 'internal',
      wide: true,
      destination: 'internal',
      permission: 'users:read',
      element: <AdminUserDetailPage key={`user:${internalUserId}`} userId={internalUserId} />,
    }
  }

  switch (path) {
    case ROUTES.billing:
      return { section: 'personal', wide: true, destination: 'billing', element: <BillingPage /> }
    case ROUTES.wallet:
      return { section: 'personal', wide: true, destination: 'wallet', element: <BillingPage walletView /> }
    case ROUTES.notifications:
      return { section: 'personal', wide: false, destination: 'notifications', element: <InboxPage /> }
    case ROUTES.account:
      return {
        section: 'personal',
        wide: false,
        destination: 'account',
        element: <AccountOverviewPage />,
      }
    case ROUTES.accountApplications:
      return {
        section: 'personal',
        wide: true,
        destination: 'applications',
        element: <ApplicationsPage personal />,
      }
    case ROUTES.accountSecurity:
      return {
        section: 'personal',
        wide: false,
        destination: 'security',
        element: <AccountSecurityPage />,
      }
    case ROUTES.accountSessions:
      return {
        section: 'personal',
        wide: false,
        destination: 'account',
        element: <AccountSessionsPage />,
      }
    case ROUTES.accountMcp:
      return {
        section: 'personal',
        wide: true,
        destination: 'account',
        element: <AdminMcpPage key="mcp:personal" personal />,
      }
    case ROUTES.internalBilling:
      return {
        section: 'internal',
        wide: true,
        destination: 'internalBilling',
        permission: 'billing:read',
        element: <FinancePage />,
      }
    case ROUTES.internalSettings:
      return {
        section: 'internal',
        wide: true,
        destination: 'internalSettings',
        permission: 'general_settings:read',
        element: <GeneralSettingsPage />,
      }
    case ROUTES.internal:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        requireAdmin: true,
        element: <AdminOverviewPage />,
      }
    case ROUTES.internalUsers:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        permission: 'users:read',
        element: <AdminUsersPage />,
      }
    case ROUTES.internalInvitations:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        permission: 'users:read',
        element: <AdminInvitationsPage />,
      }
    case ROUTES.internalSessions:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        permission: 'users:read',
        element: <AdminSessionsPage />,
      }
    case ROUTES.internalClients:
      return {
        section: 'internal',
        wide: true,
        destination: 'internalClients',
        permission: 'clients:write',
        element: <ApplicationsPage personal={false} />,
      }
    case ROUTES.internalRecoveries:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        permission: 'recovery:request',
        element: <AdminRecoveriesPage />,
      }
    case ROUTES.internalPolicies:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        requireAdmin: true,
        element: <AdminPoliciesPage />,
      }
    case ROUTES.internalMcp:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        requireAdmin: true,
        element: <AdminMcpPage key="mcp:internal" personal={false} />,
      }
    case ROUTES.internalTelegram:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        requireAdmin: true,
        element: <AdminTelegramPage />,
      }
    case ROUTES.internalAi:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        requireAdmin: true,
        element: <AdminAiPage />,
      }
    case ROUTES.internalAudit:
      return {
        section: 'internal',
        wide: true,
        destination: 'internal',
        permission: 'audit:read',
        element: <AdminAuditPage />,
      }
    default:
      return null
  }
}

function SuspenseFallback() {
  const { t } = useI18n()
  return <div className="loading-screen">{t('loading')}</div>
}

function StandaloneRoutes({ path }: { path: string }) {
  if (isPublicArticle(path)) return <PublicArticlePage key={path} path={path} />
  const interactionUid = matchInteractionUid(path)
  if (interactionUid) {
    return <InteractionPage key={interactionUid} uid={interactionUid} />
  }

  switch (path) {
    case ROUTES.home:
      return <HomePage />
    case ROUTES.login:
      return <LoginPage />
    case ROUTES.invite:
      return <InvitePage />
    case ROUTES.forgotPassword:
      return <ForgotPasswordPage />
    case ROUTES.resetPassword:
      return <ResetPasswordPage />
    case ROUTES.verifyEmail:
      return <VerifyEmailPage />
    case ROUTES.signedOut:
      return <SignedOutPage />
    case ROUTES.error:
      return <ErrorPage />
    case ROUTES.accountMcpAuthorize:
      return <McpAuthorizePage />
    case ROUTES.accountRecovery:
      return (
        <ProtectedRoute destination="security" allowRecoveryOnly>
          <AccountRecoveryPage />
        </ProtectedRoute>
      )
    default:
      return <ErrorPage notFound />
  }
}

function RoutedContent() {
  const { location } = useRouter()
  const path =
    location.pathname.length > 1 && location.pathname.endsWith('/')
      ? location.pathname.slice(0, -1)
      : location.pathname

  const dashboardRoute = matchDashboardRoute(path)
  if (dashboardRoute) {
    return (
      <ProtectedRoute
        destination={dashboardRoute.destination}
        permission={dashboardRoute.permission}
        requireAdmin={dashboardRoute.requireAdmin}
      >
        <PortalLayout section={dashboardRoute.section} wide={dashboardRoute.wide}>
          <AppErrorBoundary key={path}>
            <Suspense fallback={<SuspenseFallback />}>{dashboardRoute.element}</Suspense>
          </AppErrorBoundary>
        </PortalLayout>
      </ProtectedRoute>
    )
  }

  return (
    <AppErrorBoundary key={path}>
      <Suspense fallback={<SuspenseFallback />}>
        <StandaloneRoutes path={path} />
      </Suspense>
    </AppErrorBoundary>
  )
}

export function App() {
  return (
    <ThemeProvider>
      <I18nProvider>
        <RouterProvider>
          <RouteSeo />
          <SessionProvider>
            <RoutedContent />
            <AiChatWidget />
          </SessionProvider>
        </RouterProvider>
      </I18nProvider>
    </ThemeProvider>
  )
}
