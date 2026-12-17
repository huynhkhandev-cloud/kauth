import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import '@/shared/styles/dashboard.css'
import '@/shared/styles/workspace.css'
import { preloadDashboardPath } from '@/app/route-preload.ts'
import { orgPath, ROUTES, type OrgSection } from '@/app/routes.ts'
import { NotificationBellPopover } from '@/features/notifications/NotificationBellPopover.tsx'
import { NotificationHub, useNotificationHub } from '@/features/notifications/NotificationHub.tsx'
import { OrgPortalProvider, useOrgPortal } from '@/features/organizations/org-context.tsx'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import {
  matchAccountApplicationId,
  matchInternalClientId,
  matchInternalUserId,
  matchOrgRoute,
  useRouter,
} from '@/platform/router/router-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { signOutPortal } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useTheme } from '@/platform/theme/theme-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { CommandMenu, type CommandEntry } from '@/shared/ui/CommandMenu.tsx'
import {
  IconActivity,
  IconArrowLeft,
  IconBell,
  IconBuilding,
  IconCheck,
  IconChevronDown,
  IconCreditCard,
  IconGlobe,
  IconHome,
  IconKeyRound,
  IconLaptop,
  IconLayers,
  IconLayoutGrid,
  IconLogOut,
  IconMail,
  IconPanelLeft,
  IconPercent,
  IconPlus,
  IconSearch,
  IconSend,
  IconServer,
  IconSettings,
  IconShieldCheck,
  IconSliders,
  IconSparkles,
  IconSun,
  IconTerminal,
  IconUser,
  IconUsers,
  IconWallet,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ThemeLocaleControls } from '@/shared/ui/ThemeLocaleControls.tsx'
import { formatInitials } from '@/shared/utils/format.ts'

export type PortalSection = 'personal' | 'organization' | 'internal'

const SIDEBAR_STORAGE_KEY = 'kwork-sidebar-collapsed'

function readSidebarPreference(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function saveSidebarPreference(collapsed: boolean): void {
  try {
    window.localStorage.setItem(SIDEBAR_STORAGE_KEY, collapsed ? '1' : '0')
  } catch {
    // Ignore storage access errors in restricted browsing contexts.
  }
}

function formatOrgRoleShort(role: string, vi: boolean): string {
  const map: Record<string, [string, string]> = {
    owner: ['Chủ sở hữu', 'Owner'],
    member_admin: ['Quản trị nhân sự', 'Member admin'],
    app_admin: ['Quản trị ứng dụng', 'App admin'],
    billing_admin: ['Quản trị thanh toán', 'Billing admin'],
    auditor: ['Kiểm toán viên', 'Auditor'],
    member: ['Thành viên', 'Member'],
  }
  return map[role]?.[vi ? 0 : 1] ?? role
}

interface PortalLayoutProps {
  section: PortalSection
  wide?: boolean
  children: ReactNode
}

export function PortalLayout(props: PortalLayoutProps) {
  const { session } = useSession()
  return (
    <NotificationHub key={session?.user.id}>
      <OrgPortalProvider activePortal={props.section}>
        <PortalContent {...props} />
      </OrgPortalProvider>
    </NotificationHub>
  )
}

function OrgSidebarSwitcher() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { navigate } = useRouter()
  const { orgs, activeOrg, activeOrgId, loading, ensureLoaded } = useOrgPortal()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const onPointer = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) setOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointer)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onPointer)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  const displayName = activeOrg
    ? activeOrg.name
    : activeOrgId
      ? vi
        ? 'Đang tải tổ chức…'
        : 'Loading organization…'
      : vi
        ? 'Chọn tổ chức'
        : 'Select organization'

  const subMeta = activeOrg
    ? activeOrg.planCode
      ? `${formatOrgRoleShort(activeOrg.role, vi)} · ${activeOrg.planCode.toUpperCase()}`
      : formatOrgRoleShort(activeOrg.role, vi)
    : loading
      ? vi
        ? 'Đang tải danh sách…'
        : 'Loading list…'
      : vi
        ? `${orgs.length} tổ chức`
        : `${orgs.length} organizations`

  return (
    <div ref={ref} className="db-org-switch">
      <button
        type="button"
        className={open ? 'db-org-trigger db-org-trigger--open' : 'db-org-trigger'}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          ensureLoaded()
          setOpen((v) => !v)
        }}
      >
        <span className="db-org-trigger-left">
          <span className="db-org-avatar" aria-hidden="true">
            {activeOrg ? formatInitials(activeOrg.name, activeOrg.slug) : <IconBuilding size={14} />}
          </span>
          <span className="db-org-copy">
            <span className="db-org-name">{displayName}</span>
            <span className="db-org-meta">{subMeta}</span>
          </span>
        </span>
        <IconChevronDown size={14} className="db-nav-icon" />
      </button>

      {open && (
        <div className="db-org-menu" role="listbox" aria-label={t('sidebarOrg')}>
          <div className="db-org-menu-label">
            {vi ? 'Tổ chức của bạn' : 'Your organizations'}
          </div>
          {orgs.length === 0 && !loading && (
            <div className="db-org-option">
              <span className="db-org-option-copy">
                <small>{vi ? 'Chưa tham gia tổ chức nào' : 'No organizations yet'}</small>
              </span>
            </div>
          )}
          {orgs.map((org) => {
            const isActive = org.id === activeOrgId
            return (
              <button
                key={org.id}
                type="button"
                role="option"
                aria-selected={isActive}
                className={isActive ? 'db-org-option db-org-option--active' : 'db-org-option'}
                onClick={() => {
                  setOpen(false)
                  navigate(orgPath(org.id))
                }}
              >
                <span className="db-org-option-main">
                  <span className="db-org-avatar" aria-hidden="true">
                    {formatInitials(org.name, org.slug)}
                  </span>
                  <span className="db-org-option-copy">
                    <span>{org.name}</span>
                    <small>
                      {org.slug} · {formatOrgRoleShort(org.role, vi)}
                    </small>
                  </span>
                </span>
                {isActive && <IconCheck size={14} />}
              </button>
            )
          })}
          <div className="db-org-divider" role="separator" />
          <Link
            to={ROUTES.orgs}
            className="db-org-option"
            onClick={() => setOpen(false)}
          >
            <span className="db-org-option-main">
              <IconBuilding size={15} className="db-nav-icon" />
              <span>{t('sidebarAllOrgs')}</span>
            </span>
          </Link>
          <Link
            to={`${ROUTES.orgs}?action=create`}
            className="db-org-option"
            onClick={() => setOpen(false)}
          >
            <span className="db-org-option-main">
              <IconPlus size={15} className="db-nav-icon" />
              <span>{vi ? 'Tạo tổ chức mới' : 'Create organization'}</span>
            </span>
          </Link>
        </div>
      )}
    </div>
  )
}

function PortalContent({ section, wide = false, children }: PortalLayoutProps) {
  const { location, isNavigating, navigate } = useRouter()
  const { t, locale, setLocale } = useI18n()
  const vi = locale === 'vi'
  const { toggleTheme } = useTheme()
  const { session, clear, hasPermission, hasAnyAdminAccess } = useSession()
  const { pending: signingOut, run } = useSingleFlight()
  const [signOutError, setSignOutError] = useState<ReturnType<typeof errorSummary> | null>(null)
  const [collapsed, setCollapsed] = useState<boolean>(readSidebarPreference)
  const [mobileOpen, setMobileOpen] = useState(false)
  const [cmdOpen, setCmdOpen] = useState(false)

  const hub = useNotificationHub()
  const orgPortal = useOrgPortal()

  const canAccessAdmin = hasAnyAdminAccess()
  const canReadUsers = hasPermission('users:read')
  const canWriteClients = hasPermission('clients:write')
  const canManageRecovery =
    hasPermission('recovery:request') || hasPermission('recovery:approve')
  const canReadAudit = hasPermission('audit:read')
  const canReadBilling = hasPermission('billing:read')
  const canReadSettings = hasPermission('general_settings:read')
  const canManageCampaigns =
    hasPermission('billing:catalog') || hasPermission('billing:banners')

  const pathname =
    location.pathname.length > 1 && location.pathname.endsWith('/')
      ? location.pathname.slice(0, -1)
      : location.pathname

  const searchParams = useMemo(() => new URLSearchParams(location.search), [location.search])
  const orgMatch = matchOrgRoute(pathname)
  const activeOrg = orgPortal.activeOrg
  const activeOrgId = orgMatch?.orgId ?? null

  const orgEntryRoute = useMemo(() => {
    if (orgPortal.activeOrgId) return orgPath(orgPortal.activeOrgId)
    if (orgPortal.lastOrgId) return orgPath(orgPortal.lastOrgId)
    return ROUTES.orgs
  }, [orgPortal.activeOrgId, orgPortal.lastOrgId])

  const adminEntryRoute = useMemo(() => {
    if (canReadUsers || canWriteClients || canReadAudit) return ROUTES.internal
    if (canReadBilling) return ROUTES.internalBilling
    if (canReadSettings) return ROUTES.internalSettings
    return ROUTES.internal
  }, [canReadAudit, canReadBilling, canReadSettings, canReadUsers, canWriteClients])

  useEffect(() => {
    setMobileOpen(false)
  }, [pathname, location.search])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        setCmdOpen((open) => !open)
      } else if (event.key === 'Escape' && mobileOpen) {
        setMobileOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [mobileOpen])

  const handleToggleSidebar = useCallback(() => {
    if (window.matchMedia('(max-width: 960px)').matches) {
      setMobileOpen((open) => !open)
      return
    }
    setCollapsed((prev) => {
      const next = !prev
      saveSidebarPreference(next)
      return next
    })
  }, [])

  const handleSignOut = useCallback(
    () =>
      run(async () => {
        setSignOutError(null)
        try {
          await signOutPortal('portal')
          clear()
          navigate(ROUTES.signedOut, { replace: true })
        } catch (err) {
          setSignOutError(errorSummary(err, locale))
        }
      }),
    [clear, locale, navigate, run],
  )

  const detailAppId = matchAccountApplicationId(pathname) ?? matchInternalClientId(pathname)
  const detailUserId = matchInternalUserId(pathname)

  const currentPageTitle = useMemo(() => {
    if (detailAppId) return detailAppId
    if (detailUserId) return t('sidebarUserDetail')
    if (orgMatch) {
      const map: Record<OrgSection, string> = {
        overview: t('sidebarOrgOverview'),
        members: t('sidebarOrgMembers'),
        apps: t('sidebarOrgApps'),
        sso: t('sidebarOrgSso'),
        scim: t('sidebarOrgScim'),
        audit: t('sidebarOrgAudit'),
        billing: t('sidebarPlansBilling'),
        wallet: t('sidebarWallet'),
        settings: t('sidebarOrgSettings'),
      }
      return map[orgMatch.section]
    }
    switch (pathname) {
      case ROUTES.orgs:
        return t('sidebarAllOrgs')
      case ROUTES.billing:
        return t('sidebarPlansBilling')
      case ROUTES.wallet:
        return t('sidebarWallet')
      case ROUTES.notifications:
        return t('sidebarNotifications')
      case ROUTES.account:
        return t('sidebarProfile')
      case ROUTES.accountApplications:
        return t('myApplications')
      case ROUTES.accountSecurity:
        return t('sidebarSecurity')
      case ROUTES.accountSessions:
        return t('sidebarSessions')
      case ROUTES.accountMcp:
        return t('sidebarMcp')
      case ROUTES.internalBilling:
        return searchParams.get('tab') === 'campaigns'
          ? t('sidebarInternalCampaigns')
          : t('sidebarInternalFinance')
      case ROUTES.internalSettings:
        return t('sidebarInternalGeneralSettings')
      case ROUTES.internal:
        return t('sidebarAdminOverview')
      case ROUTES.internalUsers:
        return t('sidebarPeople')
      case ROUTES.internalInvitations:
        return t('sidebarInvitations')
      case ROUTES.internalSessions:
        return t('sidebarGlobalSessions')
      case ROUTES.internalClients:
        return t('sidebarApps')
      case ROUTES.internalRecoveries:
        return t('sidebarRecoveries')
      case ROUTES.internalPolicies:
        return t('sidebarPolicies')
      case ROUTES.internalMcp:
        return t('sidebarMcp')
      case ROUTES.internalTelegram:
        return t('sidebarTelegram')
      case ROUTES.internalAi:
        return t('sidebarAi')
      case ROUTES.internalAudit:
        return t('sidebarAudit')
      default:
        if (section === 'internal') return t('sidebarAdminConsole')
        if (section === 'organization') return t('sidebarOrg')
        return t('sidebarAccount')
    }
  }, [detailAppId, detailUserId, orgMatch, pathname, searchParams, section, t])

  const commandEntries = useMemo<CommandEntry[]>(() => {
    const items: CommandEntry[] = [
      {
        id: 'nav-account-overview',
        group: t('dbPersonalSpace'),
        label: t('sidebarProfile'),
        hint: ROUTES.account,
        keywords: 'profile email overview account ho so tong quan ca nhan',
        icon: <IconLayoutGrid size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.account),
      },
      {
        id: 'nav-account-security',
        group: t('dbPersonalSpace'),
        label: t('sidebarSecurity'),
        hint: ROUTES.accountSecurity,
        keywords: 'password mfa 2fa totp passkey google bao mat mat khau',
        icon: <IconShieldCheck size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.accountSecurity),
      },
      {
        id: 'nav-account-sessions',
        group: t('dbPersonalSpace'),
        label: t('sidebarSessions'),
        hint: ROUTES.accountSessions,
        keywords: 'devices sessions logout thiet bi phien dang nhap',
        icon: <IconLaptop size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.accountSessions),
      },
      {
        id: 'nav-account-apps',
        group: t('dbPersonalSpace'),
        label: t('myApplications'),
        hint: ROUTES.accountApplications,
        keywords: 'apps oidc workspace client ung dung',
        icon: <IconLayers size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.accountApplications),
      },
      {
        id: 'nav-account-mcp',
        group: t('dbPersonalSpace'),
        label: t('sidebarMcp'),
        hint: ROUTES.accountMcp,
        keywords: 'mcp ai agent cursor claude vscode token personal',
        icon: <IconTerminal size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.accountMcp),
      },
      {
        id: 'nav-account-billing',
        group: t('dbPersonalSpace'),
        label: t('sidebarPlansBilling'),
        hint: ROUTES.billing,
        keywords: 'billing plan quota checkout order vietqr goi han muc thanh toan',
        icon: <IconCreditCard size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.billing),
      },
      {
        id: 'nav-account-wallet',
        group: t('dbPersonalSpace'),
        label: t('sidebarWallet'),
        hint: ROUTES.wallet,
        keywords: 'wallet withdraw bank ledger vi rut tien ngan hang',
        icon: <IconWallet size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.wallet),
      },
      {
        id: 'nav-account-notifications',
        group: t('dbPersonalSpace'),
        label: t('sidebarNotifications'),
        hint: ROUTES.notifications,
        keywords: 'notifications inbox alerts thong bao hop thu',
        icon: <IconBell size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.notifications),
      },
      {
        id: 'nav-orgs-all',
        group: t('dbOrgSpace'),
        label: t('sidebarAllOrgs'),
        hint: ROUTES.orgs,
        keywords: 'organizations teams to chuc doanh nghiep',
        icon: <IconBuilding size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.orgs),
      },
    ]

    if (activeOrgId) {
      const orgLabel = activeOrg?.name ?? activeOrgId
      const orgCommands: Array<[OrgSection, string, string, typeof IconLayoutGrid]> = [
        ['overview', t('sidebarOrgOverview'), 'overview tong quan', IconLayoutGrid],
        ['members', t('sidebarOrgMembers'), 'members invite roles thanh vien loi moi', IconUsers],
        ['apps', t('sidebarOrgApps'), 'apps oidc clients ung dung', IconLayers],
        ['sso', t('sidebarOrgSso'), 'sso domain idp saml oidc ten mien', IconShieldCheck],
        ['scim', t('sidebarOrgScim'), 'scim directory connector token', IconServer],
        ['audit', t('sidebarOrgAudit'), 'audit log nhat ky', IconActivity],
        ['billing', t('sidebarPlansBilling'), 'billing plan quota goi thanh toan', IconCreditCard],
        ['wallet', t('sidebarWallet'), 'wallet withdraw vi rut tien', IconWallet],
        ['settings', t('sidebarOrgSettings'), 'settings cai dat', IconSettings],
      ]
      for (const [sec, label, kw, Icon] of orgCommands) {
        const dest = orgPath(activeOrgId, sec)
        items.push({
          id: `nav-org-${sec}`,
          group: `${t('dbOrgSpace')} · ${orgLabel}`,
          label,
          hint: dest,
          keywords: `${orgLabel} ${kw}`,
          icon: <Icon size={16} className="db-nav-icon" />,
          onSelect: () => navigate(dest),
        })
      }
    }

    if (canAccessAdmin) {
      items.push({
        id: 'nav-admin-overview',
        group: t('dbAdminSpace'),
        label: t('sidebarAdminOverview'),
        hint: ROUTES.internal,
        keywords: 'admin dashboard overview command center tong quan quan tri',
        icon: <IconLayoutGrid size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internal),
      })
    }
    if (canReadUsers) {
      items.push(
        {
          id: 'nav-admin-users',
          group: t('dbAdminSpace'),
          label: t('sidebarPeople'),
          hint: ROUTES.internalUsers,
          keywords: 'users invite roles suspend thanh vien nguoi dung',
          icon: <IconUsers size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalUsers),
        },
        {
          id: 'nav-admin-invitations',
          group: t('dbAdminSpace'),
          label: t('sidebarInvitations'),
          hint: ROUTES.internalInvitations,
          keywords: 'invitations onboarding pending revoke resend loi moi',
          icon: <IconMail size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalInvitations),
        },
        {
          id: 'nav-admin-sessions',
          group: t('dbAdminSpace'),
          label: t('sidebarGlobalSessions'),
          hint: ROUTES.internalSessions,
          keywords: 'global sessions active monitor revoke force logout phien',
          icon: <IconLaptop size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalSessions),
        },
      )
    }
    if (canReadBilling) {
      items.push({
        id: 'nav-admin-finance',
        group: t('dbAdminSpace'),
        label: t('sidebarInternalFinance'),
        hint: ROUTES.internalBilling,
        keywords: 'finance billing withdrawals refunds sepay reconcile tai chinh doi soat',
        icon: <IconCreditCard size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internalBilling),
      })
    }
    if (canReadBilling && canManageCampaigns) {
      items.push({
        id: 'nav-admin-campaigns',
        group: t('dbAdminSpace'),
        label: t('sidebarInternalCampaigns'),
        hint: `${ROUTES.internalBilling}?tab=campaigns`,
        keywords: 'coupons banners promotions khuyen mai ma giam gia',
        icon: <IconPercent size={16} className="db-nav-icon" />,
        onSelect: () => navigate(`${ROUTES.internalBilling}?tab=campaigns`),
      })
    }
    if (canWriteClients) {
      items.push({
        id: 'nav-admin-clients',
        group: t('dbAdminSpace'),
        label: t('sidebarApps'),
        hint: ROUTES.internalClients,
        keywords: 'oidc clients applications secrets ung dung',
        icon: <IconLayers size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internalClients),
      })
    }
    if (canManageRecovery) {
      items.push({
        id: 'nav-admin-recoveries',
        group: t('dbAdminSpace'),
        label: t('sidebarRecoveries'),
        hint: ROUTES.internalRecoveries,
        keywords: 'recovery approve manual khoi phuc',
        icon: <IconKeyRound size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internalRecoveries),
      })
    }
    if (canReadSettings) {
      items.push({
        id: 'nav-admin-general-settings',
        group: t('dbAdminSpace'),
        label: t('sidebarInternalGeneralSettings'),
        hint: ROUTES.internalSettings,
        keywords: 'general settings business contact support email phone cau hinh chung',
        icon: <IconSettings size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internalSettings),
      })
    }
    if (canAccessAdmin) {
      items.push(
        {
          id: 'nav-admin-policies',
          group: t('dbAdminSpace'),
          label: t('sidebarPolicies'),
          hint: ROUTES.internalPolicies,
          keywords: 'policies rbac roles oidc jwks signing keys ttl chinh sach he thong',
          icon: <IconSliders size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalPolicies),
        },
        {
          id: 'nav-admin-mcp',
          group: t('dbAdminSpace'),
          label: t('sidebarMcp'),
          hint: ROUTES.internalMcp,
          keywords: 'mcp model context protocol ai agent tools claude cursor token',
          icon: <IconTerminal size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalMcp),
        },
        {
          id: 'nav-admin-telegram',
          group: t('dbAdminSpace'),
          label: t('sidebarTelegram'),
          hint: ROUTES.internalTelegram,
          keywords: 'telegram bot super admin alerts polling webhook chat id',
          icon: <IconSend size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalTelegram),
        },
        {
          id: 'nav-admin-ai',
          group: t('dbAdminSpace'),
          label: t('sidebarAi'),
          hint: ROUTES.internalAi,
          keywords: 'ai chatbot openai token quota api key model tro ly',
          icon: <IconSparkles size={16} className="db-nav-icon" />,
          onSelect: () => navigate(ROUTES.internalAi),
        },
      )
    }
    if (canReadAudit) {
      items.push({
        id: 'nav-admin-audit',
        group: t('dbAdminSpace'),
        label: t('sidebarAudit'),
        hint: ROUTES.internalAudit,
        keywords: 'audit log health export nhat ky kiem toan',
        icon: <IconActivity size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.internalAudit),
      })
    }

    items.push(
      {
        id: 'act-home',
        group: t('dbActionsGroup'),
        label: t('backHome'),
        hint: ROUTES.home,
        keywords: 'landing home trang chu',
        icon: <IconHome size={16} className="db-nav-icon" />,
        onSelect: () => navigate(ROUTES.home),
      },
      {
        id: 'act-theme',
        group: t('dbActionsGroup'),
        label: t('dbSwitchTheme'),
        keywords: 'dark light theme sang toi',
        icon: <IconSun size={16} className="db-nav-icon" />,
        onSelect: () => toggleTheme(),
      },
      {
        id: 'act-lang',
        group: t('dbActionsGroup'),
        label: t('dbSwitchLanguage'),
        hint: locale === 'vi' ? 'VI → EN' : 'EN → VI',
        keywords: 'language locale english vietnamese ngon ngu',
        icon: <IconGlobe size={16} className="db-nav-icon" />,
        onSelect: () => setLocale(locale === 'vi' ? 'en' : 'vi'),
      },
    )

    return items
  }, [
    activeOrg,
    activeOrgId,
    canAccessAdmin,
    canManageCampaigns,
    canManageRecovery,
    canReadAudit,
    canReadBilling,
    canReadSettings,
    canReadUsers,
    canWriteClients,
    locale,
    navigate,
    setLocale,
    t,
    toggleTheme,
  ])

  const navItemClass = (path: string, exact = false) => {
    const cleanTarget = path.split('?')[0]
    const targetQuery = path.includes('?') ? new URLSearchParams(path.split('?')[1]) : null
    let active = false
    if (targetQuery) {
      active =
        pathname === cleanTarget &&
        [...targetQuery.entries()].every(([k, v]) => searchParams.get(k) === v)
    } else if (path === ROUTES.internalBilling) {
      active = pathname === ROUTES.internalBilling && searchParams.get('tab') !== 'campaigns'
    } else if (exact) {
      active = pathname === path
    } else {
      active =
        pathname === path ||
        (path === ROUTES.accountApplications && pathname.startsWith(`${ROUTES.accountApplications}/`)) ||
        (path === ROUTES.internalClients && pathname.startsWith(`${ROUTES.internalClients}/`)) ||
        (path === ROUTES.internalUsers && pathname.startsWith(`${ROUTES.internalUsers}/`))
    }
    return active ? 'db-nav-item db-nav-item--active' : 'db-nav-item'
  }

  const hasMfaSession = Boolean(session?.assurance.amr.includes('mfa'))

  const orgRole = activeOrg?.role ?? ''
  const orgCanSeeMembers = !orgRole || orgRole !== 'app_admin'
  const orgCanSeeEnterprise = !orgRole || ['owner', 'auditor', 'member_admin'].includes(orgRole)
  const orgCanSeeScimAudit = !orgRole || ['owner', 'auditor'].includes(orgRole)
  const orgCanSeeFinance = !orgRole || ['owner', 'billing_admin', 'auditor'].includes(orgRole)
  const orgCanSeeSettings = !orgRole || orgRole === 'owner'

  const portalRootPath =
    section === 'internal'
      ? adminEntryRoute
      : section === 'organization'
        ? ROUTES.orgs
        : ROUTES.account

  const portalRootLabel =
    section === 'internal'
      ? t('dbAdminSpace')
      : section === 'organization'
        ? t('dbOrgSpace')
        : t('dbPersonalSpace')

  const portalSubLabel =
    section === 'internal'
      ? t('dbAdminSub')
      : section === 'organization'
        ? t('dbOrgSub')
        : t('dbPersonalSub')

  const shellClassName = [
    'db-shell',
    collapsed ? 'db-shell--collapsed' : '',
    mobileOpen ? 'db-shell--mobile-open' : '',
  ]
    .filter(Boolean)
    .join(' ')

  return (
    <div className={shellClassName}>
      <div
        className="db-backdrop"
        aria-hidden="true"
        onClick={() => setMobileOpen(false)}
      />

      <aside className="db-sidebar" aria-label={portalRootLabel}>
        {/* Zone 1: Brand, 3-Portal Switcher, Org Switcher, Quick Jump */}
        <div className="db-sidebar-head">
          <div className="db-drawer-row">
            <Link
              className="db-brand-btn"
              to={portalRootPath}
              title={t('brandFull')}
              onMouseEnter={() => preloadDashboardPath(portalRootPath)}
            >
              <span className="brand-mark" aria-hidden="true">K</span>
              <span className="db-brand-copy">
                <span className="db-brand-title">{t('brandFull')}</span>
                <span className="db-brand-sub">{portalSubLabel}</span>
              </span>
            </Link>
            <button
              type="button"
              className="db-trigger-btn db-mobile-close"
              aria-label={t('close')}
              onClick={() => setMobileOpen(false)}
            >
              <IconX size={16} />
            </button>
          </div>

          {/* 3-Portal Switcher (Expanded) */}
          <div
            className={canAccessAdmin ? 'db-space-switch db-space-switch--3' : 'db-space-switch'}
            role="navigation"
            aria-label={vi ? 'Chuyển không gian làm việc' : 'Switch portal'}
          >
            <Link
              to={ROUTES.account}
              onMouseEnter={() => preloadDashboardPath(ROUTES.account)}
              onFocus={() => preloadDashboardPath(ROUTES.account)}
              className={section === 'personal' ? 'db-space-tab db-space-tab--active' : 'db-space-tab'}
            >
              {t('dbPersonalSpace')}
            </Link>
            <Link
              to={orgEntryRoute}
              onMouseEnter={() => {
                orgPortal.ensureLoaded()
                preloadDashboardPath(orgEntryRoute)
              }}
              onFocus={() => {
                orgPortal.ensureLoaded()
                preloadDashboardPath(orgEntryRoute)
              }}
              className={section === 'organization' ? 'db-space-tab db-space-tab--active' : 'db-space-tab'}
            >
              {t('dbOrgSpace')}
            </Link>
            {canAccessAdmin && (
              <Link
                to={adminEntryRoute}
                onMouseEnter={() => preloadDashboardPath(adminEntryRoute)}
                onFocus={() => preloadDashboardPath(adminEntryRoute)}
                className={section === 'internal' ? 'db-space-tab db-space-tab--active' : 'db-space-tab'}
              >
                {t('dbAdminSpace')}
              </Link>
            )}
          </div>

          {/* Compact Portal Icons when Collapsed Rail */}
          <div className="db-rail-portals" role="navigation" aria-label={vi ? 'Chuyển cổng' : 'Switch portal'}>
            <Link
              to={ROUTES.account}
              title={t('dbPersonalSpace')}
              className={section === 'personal' ? 'db-nav-item db-nav-item--active' : 'db-nav-item'}
            >
              <IconUser size={16} className="db-nav-icon" />
            </Link>
            <Link
              to={orgEntryRoute}
              title={t('dbOrgSpace')}
              className={section === 'organization' ? 'db-nav-item db-nav-item--active' : 'db-nav-item'}
            >
              <IconBuilding size={16} className="db-nav-icon" />
            </Link>
            {canAccessAdmin && (
              <Link
                to={adminEntryRoute}
                title={t('dbAdminSpace')}
                className={section === 'internal' ? 'db-nav-item db-nav-item--active' : 'db-nav-item'}
              >
                <IconSliders size={16} className="db-nav-icon" />
              </Link>
            )}
          </div>

          {/* Active Organization Context Switcher inside Organization Portal */}
          {section === 'organization' && <OrgSidebarSwitcher />}

          <button
            type="button"
            className="db-cmd-trigger"
            title={`${t('dbQuickJump')} (⌘K)`}
            onClick={() => setCmdOpen(true)}
          >
            <span className="db-cmd-trigger-left">
              <IconSearch size={15} className="db-nav-icon" />
              <span className="db-nav-label">{t('dbQuickJump')}</span>
            </span>
            <span className="db-kbd">⌘K</span>
          </button>
        </div>

        {/* Zone 2: Portal-specific Categorized Navigation */}
        <nav className="db-nav">
          {section === 'personal' && (
            <>
              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarAccount')}</div>
                <Link
                  className={navItemClass(ROUTES.account, true)}
                  aria-current={pathname === ROUTES.account ? 'page' : undefined}
                  title={t('sidebarProfile')}
                  to={ROUTES.account}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.account)}
                >
                  <IconLayoutGrid size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarProfile')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.accountSecurity, true)}
                  aria-current={pathname === ROUTES.accountSecurity ? 'page' : undefined}
                  title={t('sidebarSecurity')}
                  to={ROUTES.accountSecurity}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.accountSecurity)}
                >
                  <IconShieldCheck size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarSecurity')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.accountSessions, true)}
                  aria-current={pathname === ROUTES.accountSessions ? 'page' : undefined}
                  title={t('sidebarSessions')}
                  to={ROUTES.accountSessions}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.accountSessions)}
                >
                  <IconLaptop size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarSessions')}</span>
                </Link>
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarDeveloper')}</div>
                <Link
                  className={navItemClass(ROUTES.accountApplications)}
                  aria-current={pathname === ROUTES.accountApplications ? 'page' : undefined}
                  title={t('myApplications')}
                  to={ROUTES.accountApplications}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.accountApplications)}
                >
                  <IconLayers size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('myApplications')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.accountMcp, true)}
                  aria-current={pathname === ROUTES.accountMcp ? 'page' : undefined}
                  title={t('sidebarMcp')}
                  to={ROUTES.accountMcp}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.accountMcp)}
                >
                  <IconTerminal size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarMcp')}</span>
                </Link>
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarBillingGroup')}</div>
                <Link
                  className={navItemClass(ROUTES.billing, true)}
                  aria-current={pathname === ROUTES.billing ? 'page' : undefined}
                  title={t('sidebarPlansBilling')}
                  to={ROUTES.billing}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.billing)}
                >
                  <IconCreditCard size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarPlansBilling')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.wallet, true)}
                  aria-current={pathname === ROUTES.wallet ? 'page' : undefined}
                  title={t('sidebarWallet')}
                  to={ROUTES.wallet}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.wallet)}
                >
                  <IconWallet size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarWallet')}</span>
                </Link>
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarInboxGroup')}</div>
                <Link
                  className={navItemClass(ROUTES.notifications, true)}
                  aria-current={pathname === ROUTES.notifications ? 'page' : undefined}
                  title={t('sidebarNotifications')}
                  to={ROUTES.notifications}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.notifications)}
                >
                  <IconBell size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarNotifications')}</span>
                  {hub.unread !== null && hub.unread > 0 && (
                    <span className="db-nav-badge">{hub.unread > 99 ? '99+' : hub.unread}</span>
                  )}
                </Link>
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('dbShortcuts')}</div>
                <Link className="db-nav-item" title={t('backHome')} to={ROUTES.home}>
                  <IconHome size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('backHome')}</span>
                </Link>
              </div>
            </>
          )}

          {section === 'organization' && (
            <>
              {activeOrgId ? (
                <>
                  <div className="db-nav-group">
                    <div className="db-nav-heading">{t('sidebarOrgWorkspace')}</div>
                    <Link
                      className={navItemClass(orgPath(activeOrgId, 'overview'), true)}
                      aria-current={orgMatch?.section === 'overview' ? 'page' : undefined}
                      title={t('sidebarOrgOverview')}
                      to={orgPath(activeOrgId, 'overview')}
                    >
                      <IconLayoutGrid size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarOrgOverview')}</span>
                    </Link>
                    {orgCanSeeMembers && (
                      <Link
                        className={navItemClass(orgPath(activeOrgId, 'members'), true)}
                        aria-current={orgMatch?.section === 'members' ? 'page' : undefined}
                        title={t('sidebarOrgMembers')}
                        to={orgPath(activeOrgId, 'members')}
                      >
                        <IconUsers size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarOrgMembers')}</span>
                      </Link>
                    )}
                    <Link
                      className={navItemClass(orgPath(activeOrgId, 'apps'), true)}
                      aria-current={orgMatch?.section === 'apps' ? 'page' : undefined}
                      title={t('sidebarOrgApps')}
                      to={orgPath(activeOrgId, 'apps')}
                    >
                      <IconLayers size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarOrgApps')}</span>
                    </Link>
                  </div>

                  {orgCanSeeEnterprise && (
                    <div className="db-nav-group">
                      <div className="db-nav-heading">{t('sidebarOrgEnterprise')}</div>
                      <Link
                        className={navItemClass(orgPath(activeOrgId, 'sso'), true)}
                        aria-current={orgMatch?.section === 'sso' ? 'page' : undefined}
                        title={t('sidebarOrgSso')}
                        to={orgPath(activeOrgId, 'sso')}
                      >
                        <IconShieldCheck size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarOrgSso')}</span>
                      </Link>
                      {orgCanSeeScimAudit && (
                        <>
                          <Link
                            className={navItemClass(orgPath(activeOrgId, 'scim'), true)}
                            aria-current={orgMatch?.section === 'scim' ? 'page' : undefined}
                            title={t('sidebarOrgScim')}
                            to={orgPath(activeOrgId, 'scim')}
                          >
                            <IconServer size={16} className="db-nav-icon" />
                            <span className="db-nav-label">{t('sidebarOrgScim')}</span>
                          </Link>
                          <Link
                            className={navItemClass(orgPath(activeOrgId, 'audit'), true)}
                            aria-current={orgMatch?.section === 'audit' ? 'page' : undefined}
                            title={t('sidebarOrgAudit')}
                            to={orgPath(activeOrgId, 'audit')}
                          >
                            <IconActivity size={16} className="db-nav-icon" />
                            <span className="db-nav-label">{t('sidebarOrgAudit')}</span>
                          </Link>
                        </>
                      )}
                    </div>
                  )}

                  {orgCanSeeFinance && (
                    <div className="db-nav-group">
                      <div className="db-nav-heading">{t('sidebarOrgFinance')}</div>
                      <Link
                        className={navItemClass(orgPath(activeOrgId, 'billing'), true)}
                        aria-current={orgMatch?.section === 'billing' ? 'page' : undefined}
                        title={t('sidebarPlansBilling')}
                        to={orgPath(activeOrgId, 'billing')}
                        onMouseEnter={() => preloadDashboardPath(orgPath(activeOrgId, 'billing'))}
                      >
                        <IconCreditCard size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarPlansBilling')}</span>
                      </Link>
                      <Link
                        className={navItemClass(orgPath(activeOrgId, 'wallet'), true)}
                        aria-current={orgMatch?.section === 'wallet' ? 'page' : undefined}
                        title={t('sidebarWallet')}
                        to={orgPath(activeOrgId, 'wallet')}
                        onMouseEnter={() => preloadDashboardPath(orgPath(activeOrgId, 'wallet'))}
                      >
                        <IconWallet size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarWallet')}</span>
                      </Link>
                    </div>
                  )}

                  <div className="db-nav-group">
                    <div className="db-nav-heading">{t('dbShortcuts')}</div>
                    {orgCanSeeSettings && (
                      <Link
                        className={navItemClass(orgPath(activeOrgId, 'settings'), true)}
                        aria-current={orgMatch?.section === 'settings' ? 'page' : undefined}
                        title={t('sidebarOrgSettings')}
                        to={orgPath(activeOrgId, 'settings')}
                      >
                        <IconSettings size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarOrgSettings')}</span>
                      </Link>
                    )}
                    <Link
                      className={navItemClass(ROUTES.orgs, true)}
                      title={t('sidebarAllOrgs')}
                      to={ROUTES.orgs}
                    >
                      <IconBuilding size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarAllOrgs')}</span>
                    </Link>
                  </div>
                </>
              ) : (
                <>
                  <div className="db-nav-group">
                    <div className="db-nav-heading">{t('sidebarOrgWorkspace')}</div>
                    <Link
                      className={navItemClass(ROUTES.orgs, true)}
                      aria-current={pathname === ROUTES.orgs ? 'page' : undefined}
                      title={t('sidebarAllOrgs')}
                      to={ROUTES.orgs}
                    >
                      <IconBuilding size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarAllOrgs')}</span>
                    </Link>
                  </div>

                  {orgPortal.orgs.length > 0 && (
                    <div className="db-nav-group">
                      <div className="db-nav-heading">
                        {vi ? 'Truy cập nhanh' : 'Quick jump'}
                      </div>
                      {orgPortal.orgs.slice(0, 6).map((org) => (
                        <Link
                          key={org.id}
                          className="db-nav-item"
                          title={org.name}
                          to={orgPath(org.id)}
                        >
                          <IconBuilding size={15} className="db-nav-icon" />
                          <span className="db-nav-label">{org.name}</span>
                        </Link>
                      ))}
                    </div>
                  )}

                  <div className="db-nav-group">
                    <div className="db-nav-heading">{t('dbShortcuts')}</div>
                    <Link className="db-nav-item" title={t('sidebarBackAccount')} to={ROUTES.account}>
                      <IconArrowLeft size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarBackAccount')}</span>
                    </Link>
                  </div>
                </>
              )}
            </>
          )}

          {section === 'internal' && (
            <>
              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarAdministration')}</div>
                <Link
                  className={navItemClass(ROUTES.internal, true)}
                  aria-current={pathname === ROUTES.internal ? 'page' : undefined}
                  title={t('sidebarAdminOverview')}
                  to={ROUTES.internal}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.internal)}
                >
                  <IconLayoutGrid size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarAdminOverview')}</span>
                </Link>
              </div>

              {(canReadUsers || canManageRecovery) && (
                <div className="db-nav-group">
                  <div className="db-nav-heading">{t('sidebarAdminDirectory')}</div>
                  {canReadUsers && (
                    <>
                      <Link
                        className={navItemClass(ROUTES.internalUsers)}
                        aria-current={pathname === ROUTES.internalUsers ? 'page' : undefined}
                        title={t('sidebarPeople')}
                        to={ROUTES.internalUsers}
                        onMouseEnter={() => preloadDashboardPath(ROUTES.internalUsers)}
                      >
                        <IconUsers size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarPeople')}</span>
                      </Link>
                      <Link
                        className={navItemClass(ROUTES.internalInvitations, true)}
                        aria-current={pathname === ROUTES.internalInvitations ? 'page' : undefined}
                        title={t('sidebarInvitations')}
                        to={ROUTES.internalInvitations}
                        onMouseEnter={() => preloadDashboardPath(ROUTES.internalInvitations)}
                      >
                        <IconMail size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarInvitations')}</span>
                      </Link>
                      <Link
                        className={navItemClass(ROUTES.internalSessions, true)}
                        aria-current={pathname === ROUTES.internalSessions ? 'page' : undefined}
                        title={t('sidebarGlobalSessions')}
                        to={ROUTES.internalSessions}
                        onMouseEnter={() => preloadDashboardPath(ROUTES.internalSessions)}
                      >
                        <IconLaptop size={16} className="db-nav-icon" />
                        <span className="db-nav-label">{t('sidebarGlobalSessions')}</span>
                      </Link>
                    </>
                  )}
                  {canManageRecovery && (
                    <Link
                      className={navItemClass(ROUTES.internalRecoveries, true)}
                      aria-current={pathname === ROUTES.internalRecoveries ? 'page' : undefined}
                      title={t('sidebarRecoveries')}
                      to={ROUTES.internalRecoveries}
                      onMouseEnter={() => preloadDashboardPath(ROUTES.internalRecoveries)}
                    >
                      <IconKeyRound size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarRecoveries')}</span>
                    </Link>
                  )}
                </div>
              )}

              {canReadBilling && (
                <div className="db-nav-group">
                  <div className="db-nav-heading">{t('sidebarInternalFinanceGroup')}</div>
                  <Link
                    className={navItemClass(ROUTES.internalBilling)}
                    aria-current={
                      pathname === ROUTES.internalBilling && searchParams.get('tab') !== 'campaigns'
                        ? 'page'
                        : undefined
                    }
                    title={t('sidebarInternalFinance')}
                    to={ROUTES.internalBilling}
                    onMouseEnter={() => preloadDashboardPath(ROUTES.internalBilling)}
                  >
                    <IconCreditCard size={16} className="db-nav-icon" />
                    <span className="db-nav-label">{t('sidebarInternalFinance')}</span>
                  </Link>
                  {canManageCampaigns && (
                    <Link
                      className={navItemClass(`${ROUTES.internalBilling}?tab=campaigns`)}
                      aria-current={
                        pathname === ROUTES.internalBilling && searchParams.get('tab') === 'campaigns'
                          ? 'page'
                          : undefined
                      }
                      title={t('sidebarInternalCampaigns')}
                      to={`${ROUTES.internalBilling}?tab=campaigns`}
                      onMouseEnter={() => preloadDashboardPath(ROUTES.internalBilling)}
                    >
                      <IconPercent size={16} className="db-nav-icon" />
                      <span className="db-nav-label">{t('sidebarInternalCampaigns')}</span>
                    </Link>
                  )}
                </div>
              )}

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarInternalIntegrations')}</div>
                {canWriteClients && (
                  <Link
                    className={navItemClass(ROUTES.internalClients)}
                    aria-current={pathname === ROUTES.internalClients ? 'page' : undefined}
                    title={t('sidebarApps')}
                    to={ROUTES.internalClients}
                    onMouseEnter={() => preloadDashboardPath(ROUTES.internalClients)}
                  >
                    <IconLayers size={16} className="db-nav-icon" />
                    <span className="db-nav-label">{t('sidebarApps')}</span>
                  </Link>
                )}
                <Link
                  className={navItemClass(ROUTES.internalMcp, true)}
                  aria-current={pathname === ROUTES.internalMcp ? 'page' : undefined}
                  title={t('sidebarMcp')}
                  to={ROUTES.internalMcp}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.internalMcp)}
                >
                  <IconTerminal size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarMcp')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.internalTelegram, true)}
                  aria-current={pathname === ROUTES.internalTelegram ? 'page' : undefined}
                  title={t('sidebarTelegram')}
                  to={ROUTES.internalTelegram}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.internalTelegram)}
                >
                  <IconSend size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarTelegram')}</span>
                </Link>
                <Link
                  className={navItemClass(ROUTES.internalAi, true)}
                  aria-current={pathname === ROUTES.internalAi ? 'page' : undefined}
                  title={t('sidebarAi')}
                  to={ROUTES.internalAi}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.internalAi)}
                >
                  <IconSparkles size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarAi')}</span>
                </Link>
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('sidebarInternalSystemGroup')}</div>
                {canReadSettings && (
                  <Link
                    className={navItemClass(ROUTES.internalSettings, true)}
                    aria-current={pathname === ROUTES.internalSettings ? 'page' : undefined}
                    title={t('sidebarInternalGeneralSettings')}
                    to={ROUTES.internalSettings}
                    onMouseEnter={() => preloadDashboardPath(ROUTES.internalSettings)}
                  >
                    <IconSettings size={16} className="db-nav-icon" />
                    <span className="db-nav-label">{t('sidebarInternalGeneralSettings')}</span>
                  </Link>
                )}
                <Link
                  className={navItemClass(ROUTES.internalPolicies, true)}
                  aria-current={pathname === ROUTES.internalPolicies ? 'page' : undefined}
                  title={t('sidebarPolicies')}
                  to={ROUTES.internalPolicies}
                  onMouseEnter={() => preloadDashboardPath(ROUTES.internalPolicies)}
                >
                  <IconSliders size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('sidebarPolicies')}</span>
                </Link>
                {canReadAudit && (
                  <Link
                    className={navItemClass(ROUTES.internalAudit, true)}
                    aria-current={pathname === ROUTES.internalAudit ? 'page' : undefined}
                    title={t('sidebarAudit')}
                    to={ROUTES.internalAudit}
                    onMouseEnter={() => preloadDashboardPath(ROUTES.internalAudit)}
                  >
                    <IconActivity size={16} className="db-nav-icon" />
                    <span className="db-nav-label">{t('sidebarAudit')}</span>
                  </Link>
                )}
              </div>

              <div className="db-nav-group">
                <div className="db-nav-heading">{t('dbShortcuts')}</div>
                <Link className="db-nav-item" title={t('backHome')} to={ROUTES.home}>
                  <IconHome size={16} className="db-nav-icon" />
                  <span className="db-nav-label">{t('backHome')}</span>
                </Link>
              </div>
            </>
          )}
        </nav>

        {/* Zone 3: Pinned User Profile & Sign Out */}
        <div className="db-sidebar-foot">
          {session && (
            <div
              className="db-user-card"
              title={`${session.user.name || session.user.email} · ${session.user.email}`}
            >
              <span className="db-user-avatar" aria-hidden="true">
                {formatInitials(session.user.name, session.user.email)}
              </span>
              <span className="db-user-meta">
                <span className="db-user-name">{session.user.name || session.user.email}</span>
                <span className="db-user-email">{session.user.email}</span>
              </span>
            </div>
          )}

          <button
            type="button"
            className="db-signout-btn"
            disabled={signingOut}
            title={t('signOut')}
            aria-label={signingOut ? t('signingOut') : t('signOut')}
            onClick={() => void handleSignOut()}
          >
            <IconLogOut size={16} className="db-nav-icon" />
            <span className="db-signout-label">{signingOut ? t('signingOut') : t('signOut')}</span>
          </button>
        </div>
      </aside>

      {/* Right Inset Workspace Sheet */}
      <div className="db-inset">
        <header className="db-header">
          {isNavigating && <span className="db-nav-progress" aria-hidden="true" />}
          <div className="db-header-left">
            <button
              type="button"
              className="db-trigger-btn"
              aria-label={t('dbToggleSidebar')}
              aria-expanded={mobileOpen || !collapsed}
              title={t('dbToggleSidebar')}
              onClick={handleToggleSidebar}
            >
              <IconPanelLeft size={17} />
            </button>

            <span className="db-header-sep" aria-hidden="true" />

            <nav className="db-breadcrumb" aria-label={t('dbBreadcrumbLabel')}>
              <Link className="db-breadcrumb-parent" to={portalRootPath}>
                {portalRootLabel}
              </Link>
              {activeOrgId && (
                <>
                  <span className="db-breadcrumb-slash" aria-hidden="true">/</span>
                  <Link className="db-breadcrumb-parent" to={orgPath(activeOrgId)}>
                    {activeOrg?.name ?? activeOrgId}
                  </Link>
                </>
              )}
              {detailAppId && (
                <>
                  <span className="db-breadcrumb-slash" aria-hidden="true">/</span>
                  <Link
                    className="db-breadcrumb-parent"
                    to={section === 'internal' ? ROUTES.internalClients : ROUTES.accountApplications}
                  >
                    {section === 'internal' ? t('sidebarApps') : t('myApplications')}
                  </Link>
                </>
              )}
              {detailUserId && (
                <>
                  <span className="db-breadcrumb-slash" aria-hidden="true">/</span>
                  <Link className="db-breadcrumb-parent" to={ROUTES.internalUsers}>
                    {t('sidebarPeople')}
                  </Link>
                </>
              )}
              <span className="db-breadcrumb-slash" aria-hidden="true">/</span>
              <span className={detailAppId ? 'db-breadcrumb-current mono' : 'db-breadcrumb-current'}>
                {currentPageTitle}
              </span>
            </nav>
          </div>

          <div className="db-header-right">
            <NotificationBellPopover />
            {session && (
              <span className="db-status-chip">
                <span
                  className={hasMfaSession ? 'db-status-dot db-status-dot--ok' : 'db-status-dot'}
                  aria-hidden="true"
                />
                <span>
                  {section === 'internal'
                    ? t('dbAdminSpace')
                    : section === 'organization'
                      ? activeOrg?.planCode?.toUpperCase() ??
                        (activeOrg ? formatOrgRoleShort(activeOrg.role, vi) : t('dbOrgSpace'))
                      : hasMfaSession
                        ? t('dbMfaProtected')
                        : t('dbStandardSignIn')}
                </span>
              </span>
            )}

            <button
              type="button"
              className="db-header-cmd"
              onClick={() => setCmdOpen(true)}
            >
              <IconSearch size={14} />
              <span className="db-kbd">⌘K</span>
            </button>

            <ThemeLocaleControls />
          </div>
        </header>

        <main className="db-main">
          <div className={wide ? 'db-main-inner db-main-inner--wide' : 'db-main-inner'}>
            {signOutError && <Alert tone="danger" {...signOutError} />}
            {children}
          </div>
        </main>
      </div>

      <CommandMenu open={cmdOpen} onClose={() => setCmdOpen(false)} entries={commandEntries} />
    </div>
  )
}
