import { useEffect, useMemo, useState, type FormEvent } from 'react'
import { orgPath, ROUTES, type OrgSection } from '@/app/routes.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'
import {
  IconActivity,
  IconArrowRight,
  IconArrowUpRight,
  IconBuilding,
  IconCheck,
  IconCopy,
  IconCreditCard,
  IconEdit,
  IconKeyRound,
  IconLayers,
  IconMail,
  IconPlus,
  IconRefreshCw,
  IconSend,
  IconServer,
  IconSettings,
  IconShieldCheck,
  IconTrash,
  IconUsers,
  IconWallet,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { RowActionMenu } from '@/shared/ui/RowActionMenu.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatInitials, formatShortDate } from '@/shared/utils/format.ts'
import type { RegisteredClient } from '@/features/applications/clients.api.ts'
import { OrgApplications } from './OrgApplications.tsx'
import { OrgIdentity } from './OrgIdentity.tsx'
import { useOrgPortal } from './org-context.tsx'

export interface Org {
  id: string
  name: string
  slug: string
  role: string
  version: number
  billingAccountId: string
  planCode: string
}

interface Member {
  id: string
  name: string
  email: string
  role: string
  status: string
  version: number
  assignedClientIds: string[]
}

interface Invite {
  id: string
  email: string
  role: string
  status: string
  expiresAt: string
  assignedClientIds: string[]
}

const ORG_ROLES = ['owner', 'member_admin', 'app_admin', 'billing_admin', 'auditor', 'member'] as const

function orgRoleLabel(role: string, vi: boolean): string {
  const labels: Record<string, [string, string]> = {
    owner: ['Chủ sở hữu', 'Owner'],
    member_admin: ['Quản trị nhân sự', 'Member admin'],
    app_admin: ['Quản trị ứng dụng', 'App admin'],
    billing_admin: ['Quản trị thanh toán', 'Billing admin'],
    auditor: ['Kiểm toán viên', 'Auditor'],
    member: ['Thành viên', 'Member'],
  }
  return labels[role]?.[vi ? 0 : 1] ?? role
}

function orgRoleDesc(role: string, vi: boolean): string {
  const desc: Record<string, [string, string]> = {
    owner: ['Toàn quyền tổ chức, SSO, SCIM và tài chính', 'Full organization, SSO, SCIM & finance access'],
    member_admin: ['Quản lý thành viên, lời mời và tên miền', 'Manage members, invitations & domains'],
    app_admin: ['Quản lý các ứng dụng OIDC được phân công', 'Manage assigned OIDC applications'],
    billing_admin: ['Quản lý gói, ví và yêu cầu rút tiền', 'Manage plans, wallet & withdrawals'],
    auditor: ['Chỉ xem thành viên, SSO/SCIM, nhật ký & thanh toán', 'Read-only audit, identity & billing access'],
    member: ['Thành viên tiêu chuẩn trong tổ chức', 'Standard organization member'],
  }
  return desc[role]?.[vi ? 0 : 1] ?? ''
}

export default function OrganizationsPage({
  id,
  section = 'overview',
}: {
  id?: string
  section?: OrgSection
}) {
  if (!id) return <OrganizationsDirectory />
  return <OrganizationDetailShell key={id} id={id} section={section} />
}

function OrganizationsDirectory() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const { location, navigate } = useRouter()
  const orgPortal = useOrgPortal()
  const action = useFormAction()

  const query = new URLSearchParams(location.search)
  const [createOpen, setCreateOpen] = useState(() => query.get('action') === 'create')
  const [joinOpen, setJoinOpen] = useState(() => query.get('action') === 'join')
  const [orgName, setOrgName] = useState('')
  const [orgSlug, setOrgSlug] = useState('')
  const [slugTouched, setSlugTouched] = useState(false)
  const [inviteToken, setInviteToken] = useState('')

  useEffect(() => {
    orgPortal.ensureLoaded()
  }, [orgPortal])

  useEffect(() => {
    const p = new URLSearchParams(location.search).get('action')
    if (p === 'create') setCreateOpen(true)
    if (p === 'join') setJoinOpen(true)
  }, [location.search])

  function suggestSlug(name: string): string {
    return name
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48)
  }

  async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await action.run(async () => {
      const result = await apiRequest<{ id?: string; orgId?: string }>('/me/organizations', {
        method: 'POST',
        body: { name: orgName.trim(), slug: orgSlug.trim() },
        expectedUserId: session?.user.id,
      })
      const createdId = (result.orgId ?? result.id)!
      setCreateOpen(false)
      setOrgName('')
      setOrgSlug('')
      setSlugTouched(false)
      orgPortal.rememberOrgId(createdId)
      orgPortal.reload()
      navigate(orgPath(createdId))
    })
  }

  async function handleJoin(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    await action.run(async () => {
      const result = await apiRequest<{ id?: string; orgId?: string }>('/org-invitations/accept', {
        method: 'POST',
        body: { token: inviteToken.trim() },
        expectedUserId: session?.user.id,
      })
      const joinedId = (result.orgId ?? result.id)!
      setJoinOpen(false)
      setInviteToken('')
      orgPortal.rememberOrgId(joinedId)
      orgPortal.reload()
      navigate(orgPath(joinedId))
    })
  }

  return (
    <div className="ws-page">
      <section className="ov-hero" aria-label={vi ? 'Tổ chức của bạn' : 'Your organizations'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconBuilding size={22} />
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Cổng Tổ chức · Multi-tenant IAM' : 'Organization Portal · Multi-tenant IAM'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Tổ chức của bạn' : 'Your organizations'}
            </h1>
            <div className="ov-hero-meta">
              <span className="badge">
                {orgPortal.loading && !orgPortal.loaded
                  ? vi
                    ? 'Đang tải…'
                    : 'Loading…'
                  : vi
                    ? `${orgPortal.orgs.length} tổ chức`
                    : `${orgPortal.orgs.length} organizations`}
              </span>
              <span className="ov-meta-pill">
                <IconShieldCheck size={12} />
                <span>
                  {vi
                    ? 'Quản lý thành viên, ứng dụng OIDC, SSO, SCIM và thanh toán theo từng tổ chức'
                    : 'Dedicated members, OIDC apps, SSO, SCIM & billing per organization'}
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              setJoinOpen(true)
            }}
          >
            <IconKeyRound size={14} />
            <span>{vi ? 'Nhập mã mời' : 'Join with code'}</span>
          </button>
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => {
              setCreateOpen(true)
            }}
          >
            <IconPlus size={14} />
            <span>{vi ? 'Tạo tổ chức' : 'Create organization'}</span>
          </button>
        </div>
      </section>

      <RequestState
        error={action.error || orgPortal.error}
        pending={orgPortal.loading && !orgPortal.loaded}
        destination="orgs"
        retry={orgPortal.reload}
      />

      {orgPortal.loaded && orgPortal.orgs.length > 0 && (
        <div className="ws-org-grid">
          {orgPortal.orgs.map((org) => (
            <Link key={org.id} to={orgPath(org.id)} className="ws-org-card">
              <div className="ws-org-card-top">
                <div className="ws-org-card-id">
                  <span className="ws-org-card-avatar" aria-hidden="true">
                    {formatInitials(org.name, org.slug)}
                  </span>
                  <div>
                    <div className="ws-org-card-title">{org.name}</div>
                    <div className="ws-org-card-slug">{org.slug}</div>
                  </div>
                </div>
                <IconArrowUpRight size={16} className="db-nav-icon" />
              </div>

              <div className="ws-org-card-foot">
                <span className="badge">{orgRoleLabel(org.role, vi)}</span>
                {org.planCode ? (
                  <span className="badge badge--success">{org.planCode.toUpperCase()}</span>
                ) : (
                  <span className="badge badge--success">{vi ? 'Hoạt động' : 'Active'}</span>
                )}
              </div>
            </Link>
          ))}
        </div>
      )}

      {orgPortal.loaded && orgPortal.orgs.length === 0 && (
        <section className="panel">
          <div className="panel-body">
            <div className="workspace-empty">
              <h2>
                {vi
                  ? 'Bắt đầu không gian làm việc Tổ chức đầu tiên'
                  : 'Launch your first Organization workspace'}
              </h2>
              <p>
                {vi
                  ? 'Tách biệt hoàn toàn thành viên, ứng dụng OIDC doanh nghiệp, tên miền xác minh, Enterprise SSO/SCIM và ví thanh toán tổ chức khỏi tài khoản cá nhân.'
                  : 'Keep team members, enterprise OIDC applications, verified domains, SSO/SCIM connectors, and shared billing cleanly separated from your personal account.'}
              </p>
              <div className="ws-actions">
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => setCreateOpen(true)}
                >
                  <IconPlus size={15} />
                  <span>{vi ? 'Tạo tổ chức mới' : 'Create organization'}</span>
                </button>
                <button
                  type="button"
                  className="btn btn--secondary"
                  onClick={() => setJoinOpen(true)}
                >
                  <IconKeyRound size={15} />
                  <span>{vi ? 'Tham gia qua mã mời' : 'Join via invitation token'}</span>
                </button>
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Create Organization Modal */}
      <ModalDialog
        open={createOpen}
        title={vi ? 'Tạo tổ chức mới' : 'Create organization'}
        onClose={() => setCreateOpen(false)}
      >
        <form className="form-stack" onSubmit={(e) => void handleCreate(e)}>
          <RequestState error={action.error} destination="orgs" />
          <label className="ws-field">
            <span>{vi ? 'Tên tổ chức' : 'Organization name'}</span>
            <input
              className="ws-input"
              required
              maxLength={100}
              value={orgName}
              disabled={action.busy}
              autoFocus
              placeholder={vi ? 'VD: KWork Engineering' : 'e.g. Acme Engineering'}
              onChange={(e) => {
                const next = e.target.value
                setOrgName(next)
                if (!slugTouched) setOrgSlug(suggestSlug(next))
              }}
            />
          </label>
          <label className="ws-field">
            <span>{vi ? 'Định danh (slug)' : 'Slug'}</span>
            <input
              className="ws-input mono"
              required
              pattern="[a-z0-9][a-z0-9\-]*[a-z0-9]"
              minLength={2}
              maxLength={64}
              value={orgSlug}
              disabled={action.busy}
              placeholder="kwork-engineering"
              onChange={(e) => {
                setSlugTouched(true)
                setOrgSlug(e.target.value.toLowerCase())
              }}
            />
          </label>
          <p className="hint">
            {vi
              ? 'Chỉ dùng chữ thường, số và dấu gạch ngang (2–64 ký tự). Tài khoản thanh toán của tổ chức sẽ được khởi tạo tự động.'
              : 'Lowercase letters, numbers, and hyphens (2–64 chars). A dedicated organization billing account is created automatically.'}
          </p>
          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setCreateOpen(false)}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <IconPlus size={14} />
              <span>{vi ? 'Tạo tổ chức' : 'Create'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Join Organization Modal */}
      <ModalDialog
        open={joinOpen}
        title={vi ? 'Tham gia tổ chức bằng mã mời' : 'Join organization via invitation'}
        onClose={() => setJoinOpen(false)}
      >
        <form className="form-stack" onSubmit={(e) => void handleJoin(e)}>
          <RequestState error={action.error} destination="orgs" />
          <label className="ws-field">
            <span>{vi ? 'Mã mời trong email' : 'Invitation token from email'}</span>
            <input
              className="ws-input mono"
              type="password"
              autoComplete="off"
              required
              autoFocus
              value={inviteToken}
              disabled={action.busy}
              placeholder="••••••••••••"
              onChange={(e) => setInviteToken(e.target.value)}
            />
          </label>
          <p className="hint">
            {vi
              ? 'Dán mã mời một lần mà quản trị viên tổ chức đã gửi tới địa chỉ email của bạn.'
              : 'Paste the one-time invitation token sent to your email by an organization administrator.'}
          </p>
          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setJoinOpen(false)}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <IconCheck size={14} />
              <span>{vi ? 'Xác nhận tham gia' : 'Join organization'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>
    </div>
  )
}

function OrganizationDetailShell({ id, section }: { id: string; section: OrgSection }) {
  const orgPortal = useOrgPortal()
  const detail = useApiResource<Org>('/orgs/' + encodeURIComponent(id))
  const org = detail.data
  const base = '/orgs/' + encodeURIComponent(id)

  const handleReload = () => {
    detail.reload()
    orgPortal.reload()
  }

  return (
    <div className="ws-page">
      <RequestState
        error={detail.error}
        pending={detail.pending && !org}
        destination="orgs"
        retry={detail.reload}
      />

      {org && section === 'overview' && <OrgOverviewView org={org} base={base} />}
      {org && section === 'members' && <OrgMembersView org={org} base={base} />}
      {org && section === 'apps' && (
        <OrgApplications key={org.id + ':' + org.role} base={base} orgId={org.id} role={org.role} />
      )}
      {org && (section === 'sso' || section === 'scim' || section === 'audit') && (
        <OrgIdentity key={`${org.id}:${section}`} base={base} org={org} mode={section} />
      )}
      {org && section === 'settings' && (
        <OrgSettingsView org={org} base={base} reload={handleReload} />
      )}
    </div>
  )
}

function OrgOverviewView({ org, base }: { org: Org; base: string }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const canMembers = org.role !== 'app_admin'
  const canEnterprise = ['owner', 'auditor', 'member_admin'].includes(org.role)
  const canScimAudit = ['owner', 'auditor'].includes(org.role)
  const canFinance = ['owner', 'billing_admin', 'auditor'].includes(org.role)

  const members = useApiResource<{ items: Member[]; nextCursor: string | null }>(
    canMembers ? base + '/members?limit=25' : null,
  )
  const apps = useApiResource<{ items: RegisteredClient[]; nextCursor: string | null }>(
    base + '/clients?limit=25',
  )
  const domains = useApiResource<{ items: { id: string; status: string }[] }>(
    canEnterprise ? base + '/domains' : null,
  )

  const verifiedDomains = domains.data?.items.filter((d) => d.status === 'verified').length ?? 0

  return (
    <>
      <section className="ov-hero" aria-label={org.name}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              {formatInitials(org.name, org.slug)}
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">{org.slug}</span>
            <h1 className="ov-hero-title">{org.name}</h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">{(org.planCode ?? 'free').toUpperCase()}</span>
              <span className="badge">{orgRoleLabel(org.role, vi)}</span>
            </div>
          </div>
        </div>
        <div className="ov-hero-actions">
          {canFinance && (
            <Link className="btn btn--primary btn--sm" to={orgPath(org.id, 'billing')}>
              <IconCreditCard size={14} />
              <span>{vi ? 'Gói & hạn mức' : 'Plans & quotas'}</span>
            </Link>
          )}
          {org.role === 'owner' && (
            <Link className="btn btn--secondary btn--sm" to={orgPath(org.id, 'settings')}>
              <IconSettings size={14} />
              <span>{vi ? 'Cài đặt' : 'Settings'}</span>
            </Link>
          )}
        </div>
      </section>

      <div className="ws-kpi-grid">
        {canMembers && (
          <Link className="ws-kpi" to={orgPath(org.id, 'members')}>
            <div className="ws-kpi-top">
              <span>{vi ? 'Thành viên' : 'Members'}</span>
              <IconUsers size={15} />
            </div>
            <div className="ws-kpi-value">
              {members.data ? `${members.data.items.length}${members.data.nextCursor ? '+' : ''}` : '—'}
            </div>
            <div className="ws-kpi-sub">{vi ? 'Quản lý vai trò & lời mời' : 'Manage roles & invites'}</div>
          </Link>
        )}

        <Link className="ws-kpi" to={orgPath(org.id, 'apps')}>
          <div className="ws-kpi-top">
            <span>{vi ? 'Ứng dụng OIDC' : 'OIDC applications'}</span>
            <IconLayers size={15} />
          </div>
          <div className="ws-kpi-value">
            {apps.data ? `${apps.data.items.length}${apps.data.nextCursor ? '+' : ''}` : '—'}
          </div>
          <div className="ws-kpi-sub">{vi ? 'Cấu hình client & secret' : 'Clients & secrets'}</div>
        </Link>

        {canEnterprise && (
          <Link className="ws-kpi" to={orgPath(org.id, 'sso')}>
            <div className="ws-kpi-top">
              <span>{vi ? 'Tên miền xác minh' : 'Verified domains'}</span>
              <IconShieldCheck size={15} />
            </div>
            <div className="ws-kpi-value">
              {domains.data ? `${verifiedDomains}/${domains.data.items.length}` : '—'}
            </div>
            <div className="ws-kpi-sub">{vi ? 'DNS TXT & Enterprise SSO' : 'DNS TXT & Enterprise SSO'}</div>
          </Link>
        )}

        {canFinance && (
          <Link className="ws-kpi" to={orgPath(org.id, 'wallet')}>
            <div className="ws-kpi-top">
              <span>{vi ? 'Gói dịch vụ' : 'Subscription plan'}</span>
              <IconWallet size={15} />
            </div>
            <div className="ws-kpi-value">{(org.planCode ?? 'free').toUpperCase()}</div>
            <div className="ws-kpi-sub">{vi ? 'Mở ví & rút tiền tổ chức' : 'Open organization wallet'}</div>
          </Link>
        )}
      </div>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">
              {vi ? 'Phân hệ quản trị tổ chức' : 'Organization modules'}
            </h2>
            <p className="panel-subtitle">
              {vi
                ? 'Chọn phân hệ để thao tác trực tiếp trong bối cảnh tổ chức này.'
                : 'Jump directly into any workspace module scoped to this organization.'}
            </p>
          </div>
        </div>
        <div className="panel-body">
          <div className="adm-quick-grid">
            {canMembers && (
              <Link className="adm-quick-tile" to={orgPath(org.id, 'members')}>
                <div className="adm-quick-left">
                  <span className="ov-card-icon"><IconUsers size={15} /></span>
                  <div className="adm-quick-copy">
                    <span className="adm-quick-title">{vi ? 'Thành viên & Lời mời' : 'Members & invitations'}</span>
                    <span className="adm-quick-sub">
                      {vi ? 'Phân vai trò và gán ứng dụng OIDC cho từng thành viên' : 'Assign roles and OIDC apps per member'}
                    </span>
                  </div>
                </div>
                <IconArrowRight size={14} />
              </Link>
            )}

            <Link className="adm-quick-tile" to={orgPath(org.id, 'apps')}>
              <div className="adm-quick-left">
                <span className="ov-card-icon"><IconLayers size={15} /></span>
                <div className="adm-quick-copy">
                  <span className="adm-quick-title">{vi ? 'Ứng dụng OIDC tổ chức' : 'Organization OIDC apps'}</span>
                  <span className="adm-quick-sub">
                    {vi ? 'Đăng ký ứng dụng, xoay secret và kiểm soát MFA' : 'Register apps, rotate secrets & MFA rules'}
                  </span>
                </div>
              </div>
              <IconArrowRight size={14} />
            </Link>

            {canEnterprise && (
              <Link className="adm-quick-tile" to={orgPath(org.id, 'sso')}>
                <div className="adm-quick-left">
                  <span className="ov-card-icon"><IconShieldCheck size={15} /></span>
                  <div className="adm-quick-copy">
                    <span className="adm-quick-title">{vi ? 'Tên miền & Enterprise SSO' : 'Domains & Enterprise SSO'}</span>
                    <span className="adm-quick-sub">
                      {vi ? 'Xác minh DNS TXT, cấu hình IdP OIDC/SAML & JIT' : 'DNS verification, OIDC/SAML IdPs & JIT'}
                    </span>
                  </div>
                </div>
                <IconArrowRight size={14} />
              </Link>
            )}

            {canScimAudit && (
              <Link className="adm-quick-tile" to={orgPath(org.id, 'scim')}>
                <div className="adm-quick-left">
                  <span className="ov-card-icon"><IconServer size={15} /></span>
                  <div className="adm-quick-copy">
                    <span className="adm-quick-title">{vi ? 'Danh bạ SCIM v2' : 'SCIM v2 directory'}</span>
                    <span className="adm-quick-sub">
                      {vi ? 'Cấp token đồng bộ người dùng và nhóm tự động' : 'Issue bearer tokens for user & group sync'}
                    </span>
                  </div>
                </div>
                <IconArrowRight size={14} />
              </Link>
            )}

            {canScimAudit && (
              <Link className="adm-quick-tile" to={orgPath(org.id, 'audit')}>
                <div className="adm-quick-left">
                  <span className="ov-card-icon"><IconActivity size={15} /></span>
                  <div className="adm-quick-copy">
                    <span className="adm-quick-title">{vi ? 'Nhật ký kiểm toán tổ chức' : 'Organization audit log'}</span>
                    <span className="adm-quick-sub">
                      {vi ? 'Theo dõi mọi thay đổi nhân sự, SSO và SCIM' : 'Track membership, SSO & SCIM changes'}
                    </span>
                  </div>
                </div>
                <IconArrowRight size={14} />
              </Link>
            )}

            {canFinance && (
              <Link className="adm-quick-tile" to={orgPath(org.id, 'billing')}>
                <div className="adm-quick-left">
                  <span className="ov-card-icon"><IconCreditCard size={15} /></span>
                  <div className="adm-quick-copy">
                    <span className="adm-quick-title">{vi ? 'Gói, Hạn mức & Ví tổ chức' : 'Org plans, quotas & wallet'}</span>
                    <span className="adm-quick-sub">
                      {vi ? 'Theo dõi quota, nâng gói, VietQR và yêu cầu rút tiền' : 'Monitor quotas, upgrade, VietQR & payouts'}
                    </span>
                  </div>
                </div>
                <IconArrowRight size={14} />
              </Link>
            )}
          </div>
        </div>
      </section>
    </>
  )
}

function OrgMembersView({ org, base }: { org: Org; base: string }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const action = useFormAction()

  const owner = org.role === 'owner'
  const membersWrite = owner || org.role === 'member_admin'
  const canReadInvites = membersWrite || org.role === 'auditor'

  const [version, setVersion] = useState(0)
  const [cursor, setCursor] = useState('')
  const [editTarget, setEditTarget] = useState<Member | null>(null)
  const [editRole, setEditRole] = useState('member')
  const [editStatus, setEditStatus] = useState('active')
  const [editClients, setEditClients] = useState<string[]>([])
  const [removeTarget, setRemoveTarget] = useState<Member | null>(null)

  const [inviteOpen, setInviteOpen] = useState(false)
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState('member')
  const [inviteClients, setInviteClients] = useState<string[]>([])
  const [confirmInvite, setConfirmInvite] = useState<{ mode: 'resend' | 'revoke'; item: Invite } | null>(null)

  const members = useApiResource<{ items: Member[]; nextCursor: string | null }>(
    org.role !== 'app_admin'
      ? base + '/members?limit=25' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
      : null,
    version,
  )
  const invites = useApiResource<{ items: Invite[] }>(
    canReadInvites ? base + '/invitations' : null,
    version,
  )
  const orgApps = useApiResource<{ items: RegisteredClient[] }>(
    membersWrite ? base + '/clients?limit=50' : null,
  )

  const availableRoles = useMemo(
    () =>
      ORG_ROLES.filter((r) => owner || r !== 'owner').map((r) => ({
        value: r,
        label: orgRoleLabel(r, vi),
        description: orgRoleDesc(r, vi),
      })),
    [owner, vi],
  )

  const statusOptions = useMemo(
    () => [
      { value: 'active', label: vi ? 'Đang hoạt động' : 'Active' },
      { value: 'suspended', label: vi ? 'Tạm khóa' : 'Suspended' },
    ],
    [vi],
  )

  const refresh = () => setVersion((n) => n + 1)

  function mutate(path: string, body: object, method: 'POST' | 'PATCH' | 'DELETE', done?: () => void) {
    return action.run(async () => {
      await apiRequest(base + path, { method, body, expectedUserId: session?.user.id })
      refresh()
      done?.()
    })
  }

  function openEditMember(m: Member) {
    setEditTarget(m)
    setEditRole(m.role)
    setEditStatus(m.status)
    setEditClients(m.assignedClientIds)
  }

  function toggleClient(list: string[], id: string): string[] {
    return list.includes(id) ? list.filter((x) => x !== id) : [...list, id]
  }

  const knownApps = orgApps.data?.items ?? []

  if (org.role === 'app_admin') {
    return (
      <div className="workspace-empty">
        <p>
          {vi
            ? 'Vai trò Quản trị ứng dụng không có quyền xem danh sách thành viên tổ chức.'
            : 'App administrators do not have permission to view organization membership.'}
        </p>
        <Link className="btn btn--secondary btn--sm" to={orgPath(org.id, 'apps')}>
          {vi ? 'Mở ứng dụng OIDC' : 'Open OIDC applications'}
        </Link>
      </div>
    )
  }

  return (
    <>
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{org.name}</span>
          <h1>{vi ? 'Thành viên & lời mời' : 'Members & invitations'}</h1>
          <p>
            {vi
              ? 'Quản lý vai trò thành viên và gán quyền truy cập các ứng dụng OIDC thuộc tổ chức.'
              : 'Manage organization roles and assign access to organization OIDC applications.'}
          </p>
        </div>
        <div className="ws-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={refresh}
            disabled={members.pending}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          {membersWrite && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => {
                setInviteEmail('')
                setInviteRole('member')
                setInviteClients([])
                setInviteOpen(true)
              }}
            >
              <IconSend size={14} />
              <span>{vi ? 'Mời thành viên' : 'Invite member'}</span>
            </button>
          )}
        </div>
      </header>

      <RequestState error={action.error || members.error || invites.error} destination="orgs" />

      {/* Members Table */}
      <section className="panel">
        <div className="panel-header">
          <div>
            <h2 className="panel-title">{vi ? 'Danh sách thành viên' : 'Organization members'}</h2>
            <p className="panel-subtitle">
              {members.data
                ? vi
                  ? `${members.data.items.length}${members.data.nextCursor ? '+' : ''} thành viên trong tổ chức`
                  : `${members.data.items.length}${members.data.nextCursor ? '+' : ''} members`
                : ''}
            </p>
          </div>
        </div>

        <RequestState pending={!members.data && members.pending} />

        {members.data && members.data.items.length === 0 && (
          <div className="panel-body">
            <div className="workspace-empty">
              {vi ? 'Chưa có thành viên nào.' : 'No members yet.'}
            </div>
          </div>
        )}

        {members.data && members.data.items.length > 0 && (
          <div className="table-wrap">
            <table className="dt-table">
              <thead>
                <tr>
                  <th>{vi ? 'Thành viên' : 'Member'}</th>
                  <th>{vi ? 'Vai trò' : 'Role'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th>{vi ? 'Ứng dụng được gán' : 'Assigned apps'}</th>
                  {membersWrite && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                </tr>
              </thead>
              <tbody>
                {members.data.items.map((m, idx) => {
                  const canEditRow = membersWrite && (owner || m.role !== 'owner')
                  return (
                    <tr key={m.id}>
                      <td>
                        <div className="dt-identity">
                          <span className="dt-avatar" aria-hidden="true">
                            {formatInitials(m.name, m.email)}
                          </span>
                          <div className="dt-identity-copy">
                            <span className="dt-primary">{m.name || m.email}</span>
                            <span className="dt-secondary">{m.email}</span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <span className="badge">{orgRoleLabel(m.role, vi)}</span>
                      </td>
                      <td>
                        <span className={m.status === 'active' ? 'badge badge--success' : 'badge badge--danger'}>
                          {m.status === 'active'
                            ? vi
                              ? 'Hoạt động'
                              : 'Active'
                            : vi
                              ? 'Tạm khóa'
                              : 'Suspended'}
                        </span>
                      </td>
                      <td>
                        {m.assignedClientIds.length > 0 ? (
                          <div className="ws-pills">
                            {m.assignedClientIds.slice(0, 3).map((cid) => (
                              <span key={cid} className="badge mono">
                                {cid}
                              </span>
                            ))}
                            {m.assignedClientIds.length > 3 && (
                              <span className="badge">+{m.assignedClientIds.length - 3}</span>
                            )}
                          </div>
                        ) : (
                          <span className="hint">—</span>
                        )}
                      </td>
                      {membersWrite && (
                        <td className="table-right dt-nowrap">
                          {canEditRow ? (
                            <RowActionMenu
                              label={m.email}
                              disabled={action.busy}
                              dropUp={members.data!.items.length > 2 && idx >= members.data!.items.length - 2}
                              items={[
                                {
                                  id: 'edit',
                                  label: vi ? 'Chỉnh sửa vai trò & ứng dụng' : 'Edit role & apps',
                                  icon: <IconEdit size={14} />,
                                  onSelect: () => openEditMember(m),
                                },
                                {
                                  id: 'remove',
                                  label: vi ? 'Gỡ khỏi tổ chức' : 'Remove member',
                                  icon: <IconTrash size={14} />,
                                  tone: 'danger',
                                  dividerBefore: true,
                                  onSelect: () => setRemoveTarget(m),
                                },
                              ]}
                            />
                          ) : (
                            <span className="hint">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {(cursor || members.data?.nextCursor) && (
          <div className="panel-footer">
            <div className="ws-actions">
              {cursor && (
                <button className="btn btn--secondary btn--sm" onClick={() => setCursor('')}>
                  {vi ? 'Trang đầu' : 'First page'}
                </button>
              )}
              {members.data?.nextCursor && (
                <button
                  className="btn btn--secondary btn--sm"
                  onClick={() => setCursor(members.data!.nextCursor!)}
                >
                  {vi ? 'Trang sau' : 'Next page'}
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Invitations Table */}
      {canReadInvites && (
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Lời mời đang quản lý' : 'Organization invitations'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Các mã mời tham gia tổ chức đã gửi qua email.'
                  : 'Pending and historical invitations sent to join this organization.'}
              </p>
            </div>
          </div>

          {invites.data && invites.data.items.length === 0 && (
            <div className="panel-body">
              <div className="workspace-empty">
                {vi ? 'Chưa có lời mời nào.' : 'No invitations yet.'}
              </div>
            </div>
          )}

          {invites.data && invites.data.items.length > 0 && (
            <div className="table-wrap">
              <table className="dt-table">
                <thead>
                  <tr>
                    <th>Email</th>
                    <th>{vi ? 'Vai trò' : 'Role'}</th>
                    <th>{vi ? 'Trạng thái' : 'Status'}</th>
                    <th>{vi ? 'Hết hạn' : 'Expires'}</th>
                    {membersWrite && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                  </tr>
                </thead>
                <tbody>
                  {invites.data.items.map((inv) => (
                    <tr key={inv.id}>
                      <td className="dt-primary">{inv.email}</td>
                      <td>
                        <span className="badge">{orgRoleLabel(inv.role, vi)}</span>
                      </td>
                      <td>
                        <span
                          className={
                            inv.status === 'accepted'
                              ? 'badge badge--success'
                              : inv.status === 'pending'
                                ? 'badge badge--warning'
                                : 'badge'
                          }
                        >
                          {inv.status}
                        </span>
                      </td>
                      <td className="dt-secondary">{formatShortDate(inv.expiresAt, locale)}</td>
                      {membersWrite && (
                        <td className="table-right dt-nowrap">
                          {inv.status === 'pending' ? (
                            <div className="btn-group justify-end">
                              {(owner || inv.role !== 'owner') && (
                                <button
                                  type="button"
                                  className="btn btn--secondary btn--sm"
                                  disabled={action.busy}
                                  onClick={() => setConfirmInvite({ mode: 'resend', item: inv })}
                                >
                                  <IconMail size={13} />
                                  <span>{vi ? 'Gửi lại' : 'Resend'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="btn btn--secondary btn--sm"
                                disabled={action.busy}
                                onClick={() => setConfirmInvite({ mode: 'revoke', item: inv })}
                              >
                                <IconTrash size={13} />
                                <span>{vi ? 'Thu hồi' : 'Revoke'}</span>
                              </button>
                            </div>
                          ) : (
                            <span className="hint">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Invite Member Modal */}
      <ModalDialog
        open={inviteOpen}
        title={vi ? 'Mời thành viên vào tổ chức' : 'Invite member to organization'}
        wide
        onClose={() => setInviteOpen(false)}
      >
        <form
          className="form-stack"
          onSubmit={(e) => {
            e.preventDefault()
            void mutate(
              '/invitations',
              { email: inviteEmail.trim(), role: inviteRole, assignedClientIds: inviteClients },
              'POST',
              () => setInviteOpen(false),
            )
          }}
        >
          <RequestState error={action.error} destination="orgs" />
          <label className="ws-field">
            <span>Email</span>
            <input
              className="ws-input"
              type="email"
              required
              autoFocus
              value={inviteEmail}
              disabled={action.busy}
              placeholder="member@company.com"
              onChange={(e) => setInviteEmail(e.target.value)}
            />
          </label>
          <div className="ws-field">
            <span>{vi ? 'Vai trò trong tổ chức' : 'Organization role'}</span>
            <SelectField
              value={inviteRole}
              options={availableRoles}
              disabled={action.busy}
              onChange={(v) => setInviteRole(v)}
            />
          </div>
          {knownApps.length > 0 && (
            <div className="ws-field">
              <span>{vi ? 'Ứng dụng OIDC được phân công (tùy chọn)' : 'Assigned OIDC apps (optional)'}</span>
              <div className="ws-checklist">
                {knownApps.map((app) => {
                  const checked = inviteClients.includes(app.clientId)
                  return (
                    <label
                      key={app.clientId}
                      className={checked ? 'ws-check-card ws-check-card--checked' : 'ws-check-card'}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={action.busy}
                        onChange={() => setInviteClients((prev) => toggleClient(prev, app.clientId))}
                      />
                      <span>
                        <strong>{app.name}</strong>
                        <small>{app.clientId}</small>
                      </span>
                    </label>
                  )
                })}
              </div>
            </div>
          )}
          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setInviteOpen(false)}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
              <IconSend size={13} />
              <span>{vi ? 'Gửi lời mời' : 'Send invitation'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Edit Member Modal */}
      <ModalDialog
        open={Boolean(editTarget)}
        title={
          editTarget
            ? vi
              ? `Cập nhật thành viên — ${editTarget.name || editTarget.email}`
              : `Update member — ${editTarget.name || editTarget.email}`
            : ''
        }
        wide
        onClose={() => setEditTarget(null)}
      >
        {editTarget && (
          <form
            className="form-stack"
            onSubmit={(e) => {
              e.preventDefault()
              void mutate(
                '/members/' + encodeURIComponent(editTarget.id),
                {
                  version: editTarget.version,
                  role: editRole,
                  status: editStatus,
                  assignedClientIds: editClients,
                },
                'PATCH',
                () => setEditTarget(null),
              )
            }}
          >
            <RequestState error={action.error} destination="orgs" />
            <div className="ws-grid-2">
              <div className="ws-field">
                <span>{vi ? 'Vai trò' : 'Role'}</span>
                <SelectField
                  value={editRole}
                  options={availableRoles}
                  disabled={action.busy}
                  onChange={(v) => setEditRole(v)}
                />
              </div>
              <div className="ws-field">
                <span>{vi ? 'Trạng thái' : 'Status'}</span>
                <SelectField
                  value={editStatus}
                  options={statusOptions}
                  disabled={action.busy}
                  onChange={(v) => setEditStatus(v)}
                />
              </div>
            </div>

            <div className="ws-field">
              <span>{vi ? 'Ứng dụng OIDC được phân công' : 'Assigned OIDC applications'}</span>
              {knownApps.length > 0 ? (
                <div className="ws-checklist">
                  {knownApps.map((app) => {
                    const checked = editClients.includes(app.clientId)
                    return (
                      <label
                        key={app.clientId}
                        className={checked ? 'ws-check-card ws-check-card--checked' : 'ws-check-card'}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={action.busy}
                          onChange={() => setEditClients((prev) => toggleClient(prev, app.clientId))}
                        />
                        <span>
                          <strong>{app.name}</strong>
                          <small>{app.clientId}</small>
                        </span>
                      </label>
                    )
                  })}
                  {editClients
                    .filter((cid) => !knownApps.some((a) => a.clientId === cid))
                    .map((extraId) => (
                      <label key={extraId} className="ws-check-card ws-check-card--checked">
                        <input
                          type="checkbox"
                          checked
                          disabled={action.busy}
                          onChange={() => setEditClients((prev) => prev.filter((x) => x !== extraId))}
                        />
                        <span>
                          <strong>{extraId}</strong>
                          <small>{vi ? 'Đã gán trước đó' : 'Previously assigned'}</small>
                        </span>
                      </label>
                    ))}
                </div>
              ) : (
                <p className="hint">
                  {vi
                    ? 'Tổ chức chưa có ứng dụng OIDC nào để phân công.'
                    : 'No organization OIDC applications registered yet.'}
                </p>
              )}
            </div>

            <div className="btn-group justify-end">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setEditTarget(null)}
              >
                {t('cancel')}
              </button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={action.busy}>
                <IconCheck size={13} />
                <span>{vi ? 'Lưu thay đổi' : 'Save changes'}</span>
              </button>
            </div>
          </form>
        )}
      </ModalDialog>

      {/* Confirm Remove Member Modal */}
      <ModalDialog
        open={Boolean(removeTarget)}
        title={vi ? 'Gỡ thành viên khỏi tổ chức' : 'Remove organization member'}
        onClose={() => setRemoveTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setRemoveTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={action.busy}
              onClick={() => {
                if (!removeTarget) return
                void mutate('/members/' + encodeURIComponent(removeTarget.id), {}, 'DELETE', () =>
                  setRemoveTarget(null),
                )
              }}
            >
              <IconTrash size={13} />
              <span>{vi ? 'Gỡ thành viên' : 'Remove member'}</span>
            </button>
          </>
        }
      >
        {removeTarget && (
          <div className="ws-callout ws-callout--danger">
            {vi
              ? `Thành viên ${removeTarget.name || removeTarget.email} (${removeTarget.email}) sẽ ngay lập tức mất quyền truy cập tổ chức và các ứng dụng OIDC nội bộ.`
              : `${removeTarget.name || removeTarget.email} (${removeTarget.email}) will immediately lose access to this organization and its OIDC applications.`}
          </div>
        )}
      </ModalDialog>

      {/* Confirm Resend / Revoke Invitation Modal */}
      <ModalDialog
        open={Boolean(confirmInvite)}
        title={
          confirmInvite?.mode === 'resend'
            ? vi
              ? 'Gửi lại mã mời mới'
              : 'Send replacement invitation'
            : vi
              ? 'Thu hồi lời mời'
              : 'Revoke invitation'
        }
        onClose={() => setConfirmInvite(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setConfirmInvite(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className={
                confirmInvite?.mode === 'revoke'
                  ? 'btn btn--danger-solid btn--sm'
                  : 'btn btn--primary btn--sm'
              }
              disabled={action.busy}
              onClick={() => {
                if (!confirmInvite) return
                if (confirmInvite.mode === 'resend') {
                  const inv = confirmInvite.item
                  void mutate(
                    '/invitations',
                    { email: inv.email, role: inv.role, assignedClientIds: inv.assignedClientIds },
                    'POST',
                    () => setConfirmInvite(null),
                  )
                } else {
                  void mutate(
                    '/invitations/' + encodeURIComponent(confirmInvite.item.id),
                    {},
                    'DELETE',
                    () => setConfirmInvite(null),
                  )
                }
              }}
            >
              <span>
                {confirmInvite?.mode === 'resend'
                  ? vi
                    ? 'Gửi lại mã mới'
                    : 'Resend invitation'
                  : vi
                    ? 'Thu hồi lời mời'
                    : 'Revoke invitation'}
              </span>
            </button>
          </>
        }
      >
        {confirmInvite && (
          <p>
            {confirmInvite.mode === 'resend'
              ? vi
                ? `Hệ thống sẽ phát hành mã mời mới tới ${confirmInvite.item.email} và vô hiệu hóa mã cũ.`
                : `A fresh invitation token will be emailed to ${confirmInvite.item.email}, replacing the previous one.`
              : vi
                ? `Thu hồi lời mời đang chờ của ${confirmInvite.item.email}? Liên kết trước đó sẽ không còn hiệu lực.`
                : `Revoke the pending invitation for ${confirmInvite.item.email}? Previous links will stop working.`}
          </p>
        )}
      </ModalDialog>
    </>
  )
}

function OrgSettingsView({ org, base, reload }: { org: Org; base: string; reload: () => void }) {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { session } = useSession()
  const action = useFormAction()
  const [name, setName] = useState(org.name)
  const [savedNotice, setSavedNotice] = useState(false)
  const [copiedKey, setCopiedKey] = useState('')

  const owner = org.role === 'owner'

  async function copy(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey(''), 1800)
    } catch {
      // Ignore clipboard restriction.
    }
  }

  return (
    <>
      <header className="ws-header">
        <div className="ws-header-copy">
          <span className="ws-eyebrow">{org.slug}</span>
          <h1>{vi ? 'Cài đặt tổ chức' : 'Organization settings'}</h1>
          <p>
            {vi
              ? 'Thông tin định danh, mã tài khoản thanh toán và đổi tên hiển thị của tổ chức.'
              : 'Identity identifiers, billing account reference, and organization display name.'}
          </p>
        </div>
      </header>

      <RequestState error={action.error} destination="orgs" />
      {savedNotice && (
        <div className="ws-callout ws-callout--success" role="status">
          {vi ? 'Đã lưu tên tổ chức mới.' : 'Organization name updated.'}
        </div>
      )}

      <div className="ws-grid-2">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Tên hiển thị tổ chức' : 'Organization display name'}</h2>
              <p className="panel-subtitle">
                {vi
                  ? 'Chỉ Chủ sở hữu (Owner) mới có quyền đổi tên tổ chức.'
                  : 'Only organization owners can update the display name.'}
              </p>
            </div>
          </div>
          <div className="panel-body">
            <form
              className="form-stack"
              onSubmit={(e) => {
                e.preventDefault()
                setSavedNotice(false)
                void action.run(async () => {
                  await apiRequest(base, {
                    method: 'PATCH',
                    body: { name: name.trim(), version: org.version },
                    expectedUserId: session?.user.id,
                  })
                  setSavedNotice(true)
                  reload()
                })
              }}
            >
              <label className="ws-field">
                <span>{vi ? 'Tên tổ chức' : 'Name'}</span>
                <input
                  className="ws-input"
                  required
                  maxLength={100}
                  value={name}
                  disabled={!owner || action.busy}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              {owner && (
                <div>
                  <button
                    type="submit"
                    className="btn btn--primary btn--sm"
                    disabled={action.busy || !name.trim() || name.trim() === org.name}
                  >
                    <IconCheck size={14} />
                    <span>{vi ? 'Lưu thay đổi' : 'Save changes'}</span>
                  </button>
                </div>
              )}
            </form>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2 className="panel-title">{vi ? 'Mã định danh kỹ thuật' : 'Technical identifiers'}</h2>
              <p className="panel-subtitle">
                {vi ? 'Dùng khi tích hợp SCIM, API hoặc làm việc với hỗ trợ.' : 'Used for SCIM, API integrations, and support.'}
              </p>
            </div>
          </div>
          <div className="panel-body workspace-stack">
            {(
              [
                ['orgId', 'Organization ID', org.id],
                ['slug', 'Slug', org.slug],
                ['billing', vi ? 'Mã tài khoản thanh toán' : 'Billing account ID', org.billingAccountId],
              ] as const
            ).map(([k, label, value]) => (
              <div key={k} className="ws-copy-row">
                <div className="ws-copy-row-meta">
                  <small>{label}</small>
                  <code className="mono">{value}</code>
                </div>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => void copy(k, value)}
                >
                  {copiedKey === k ? <IconCheck size={13} /> : <IconCopy size={13} />}
                  <span>{copiedKey === k ? (vi ? 'Đã chép' : 'Copied') : vi ? 'Chép' : 'Copy'}</span>
                </button>
              </div>
            ))}
          </div>
        </section>
      </div>

      <div className="ws-actions">
        <Link className="btn btn--secondary btn--sm" to={ROUTES.orgs}>
          {vi ? 'Quay lại danh sách tổ chức' : 'Back to all organizations'}
        </Link>
      </div>
    </>
  )
}
