import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { internalUserDetailPath, ROUTES } from '@/app/routes.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import type { Role, UserStatus } from '@/platform/http/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconArrowRight,
  IconCheck,
  IconKeyRound,
  IconLaptop,
  IconMail,
  IconPlus,
  IconPower,
  IconRefreshCw,
  IconSearch,
  IconSend,
  IconShieldCheck,
  IconUser,
  IconUsers,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RowActionMenu, type RowActionItem } from '@/shared/ui/RowActionMenu.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatInitials,
  formatRole,
  formatShortDate,
  formatShortTime,
} from '@/shared/utils/format.ts'
import {
  validateDisplayName,
  validateEvidenceReference,
  validateMailbox,
} from '@/shared/utils/validation.ts'
import {
  assignMemberRole,
  inviteMember,
  listUsers,
  requestManualRecovery,
  requestUserEmailVerification,
  revokeMemberRole,
  setMemberStatus,
  type AdminUser,
} from '../api/admin.api.ts'

const ALL_ROLES: readonly Role[] = ['user', 'support', 'client_admin', 'security_admin', 'finance_reviewer', 'finance_approver', 'finance_operator', 'marketing_admin', 'settings_admin', 'super_admin']

function formatUserStatus(status: UserStatus, vi: boolean): string {
  if (status === 'active') return vi ? 'Hoạt động' : 'Active'
  if (status === 'invited') return vi ? 'Đã mời' : 'Invited'
  if (status === 'suspended') return vi ? 'Tạm khóa' : 'Suspended'
  return vi ? 'Đã xóa' : 'Deleted'
}

export function AdminUsersPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, hasPermission } = useSession()
  const flight = useSingleFlight()

  const [users, setUsers] = useState<AdminUser[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [searchInput, setSearchInput] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState<'' | UserStatus>('')
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

  // Invite modal
  const [inviteOpen, setInviteOpen] = useState(false)
  const [inviteName, setInviteName] = useState('')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<Role>('user')
  const [inviteError, setInviteError] = useState<{ message: string; requestId?: string } | null>(null)

  // Role modal
  const [roleTarget, setRoleTarget] = useState<AdminUser | null>(null)

  // Status confirmation modal
  const [statusTarget, setStatusTarget] = useState<{
    user: AdminUser
    next: 'active' | 'suspended'
  } | null>(null)

  // Email verification modal
  const [verifyTarget, setVerifyTarget] = useState<AdminUser | null>(null)

  // Manual recovery modal
  const [recoveryTarget, setRecoveryTarget] = useState<AdminUser | null>(null)
  const [evidenceRef, setEvidenceRef] = useState('')
  const [recoveryError, setRecoveryError] = useState<{ message: string; requestId?: string } | null>(null)

  const loadUsers = useCallback(
    async (
      options: { cursor?: string; append?: boolean; search?: string; status?: '' | UserStatus } = {},
      signal?: AbortSignal,
    ) => {
      if (!options.append) setLoading(true)
      const q = options.search ?? appliedSearch
      const st = options.status ?? statusFilter
      try {
        const page = await listUsers(
          {
            cursor: options.cursor,
            limit: 25,
            search: q || undefined,
            status: st || undefined,
          },
          signal,
        )
        setUsers((prev) => (options.append ? [...prev, ...page.items] : page.items))
        setNextCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) {
          if (isStepUpError(err)) {
            setStepUpState({ requirePassword: isPasswordStepUpError(err) })
          } else {
            const info = errorSummary(err, locale)
            setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
          }
        }
      } finally {
        if (!signal?.aborted) setLoading(false)
      }
    },
    [appliedSearch, locale, statusFilter],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadUsers({}, controller.signal)
    return () => controller.abort()
  }, [loadUsers])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleInvite = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setInviteError(null)
    const nameErr = validateDisplayName(inviteName, locale)
    if (nameErr) {
      setInviteError({ message: nameErr })
      return
    }
    const emailErr = validateMailbox(inviteEmail, locale)
    if (emailErr) {
      setInviteError({ message: emailErr })
      return
    }
    setBanner(null)
    setStepUpState(null)
    const roles: Role[] = inviteRole === 'user' ? ['user'] : ['user', inviteRole]
    const targetEmail = inviteEmail.trim()
    await flight.run(async () => {
      try {
        await inviteMember({
          email: targetEmail,
          name: inviteName.trim(),
          roles,
        })
        setInviteOpen(false)
        setInviteName('')
        setInviteEmail('')
        setInviteRole('user')
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã gửi thư mời gia nhập tới ${targetEmail}.`
            : `Invitation queued for delivery to ${targetEmail}.`,
        })
        await loadUsers()
      } catch (err) {
        if (isStepUpError(err)) {
          setInviteOpen(false)
          handleMutationError(err)
        } else {
          setInviteError(errorSummary(err, locale))
        }
      }
    })
  }

  const handleSendEmailVerification = async () => {
    if (!verifyTarget) return
    const target = verifyTarget
    setVerifyTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await requestUserEmailVerification(target.id)
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã xếp lịch gửi liên kết xác minh email tới ${target.email}.`
            : `Verification email queued for delivery to ${target.email}.`,
        })
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleToggleRole = async (user: AdminUser, role: Role, assign: boolean) => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        if (assign) await assignMemberRole(user.id, role)
        else await revokeMemberRole(user.id, role)
        const displayName = user.name || user.email
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã cập nhật vai trò cho ${displayName}. Các phiên đăng nhập cũ đã được đóng.`
            : `Updated roles for ${displayName}. Previous sessions were signed out.`,
        })
        setRoleTarget(null)
        await loadUsers()
      } catch (err) {
        setRoleTarget(null)
        handleMutationError(err)
      }
    })
  }

  const handleStatusChange = async () => {
    if (!statusTarget) return
    const { user, next } = statusTarget
    setStatusTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await setMemberStatus(user.id, next)
        const displayName = user.name || user.email
        setBanner({
          tone: 'success',
          message:
            next === 'suspended'
              ? vi
                ? `Đã tạm khóa và đăng xuất toàn bộ phiên của ${displayName}.`
                : `${displayName} has been suspended and signed out.`
              : vi
                ? `Đã mở lại tài khoản cho ${displayName}.`
                : `${displayName} has been reactivated.`,
        })
        await loadUsers()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleRequestRecovery = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!recoveryTarget) return
    setRecoveryError(null)
    const validation = validateEvidenceReference(evidenceRef, locale)
    if (validation) {
      setRecoveryError({ message: validation })
      return
    }
    const target = recoveryTarget
    const ref = evidenceRef.trim()
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await requestManualRecovery(target.id, ref)
        setRecoveryTarget(null)
        setEvidenceRef('')
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã mở yêu cầu khôi phục cho ${target.email}. Cần hai quản trị viên bảo mật độc lập duyệt trước khi thực hiện.`
            : `Recovery request opened for ${target.email}. Two independent security administrators must approve it.`,
        })
      } catch (err) {
        if (isStepUpError(err)) {
          setRecoveryTarget(null)
          handleMutationError(err)
        } else {
          setRecoveryError(errorSummary(err, locale))
        }
      }
    })
  }

  const stats = useMemo(() => {
    let active = 0
    let suspended = 0
    let mfa = 0
    let sessions = 0
    for (const u of users) {
      if (u.status === 'active') active += 1
      if (u.status === 'suspended') suspended += 1
      if (u.mfaEnabled) mfa += 1
      sessions += u.activeSessionCount ?? 0
    }
    return { active, suspended, mfa, sessions }
  }, [users])

  const roleOptions = useMemo(
    () => [
      { value: 'user', label: formatRole('user', locale), description: vi ? 'Quyền cá nhân tiêu chuẩn' : 'Standard member' },
      { value: 'support', label: formatRole('support', locale), description: vi ? 'Tra cứu & mở yêu cầu khôi phục' : 'Support & recovery' },
      { value: 'client_admin', label: formatRole('client_admin', locale), description: vi ? 'Quản lý ứng dụng OIDC' : 'OIDC client management' },
      { value: 'security_admin', label: formatRole('security_admin', locale), description: vi ? 'Toàn quyền quản trị bảo mật' : 'Full security admin' },
      { value: 'finance_reviewer', label: formatRole('finance_reviewer', locale), description: vi ? 'Kiểm tra & nhận duyệt rút tiền/hoàn tiền' : 'Review withdrawals & refunds' },
      { value: 'finance_approver', label: formatRole('finance_approver', locale), description: vi ? 'Phê duyệt lệnh rút tiền & hoàn tiền' : 'Approve withdrawals & refunds' },
      { value: 'finance_operator', label: formatRole('finance_operator', locale), description: vi ? 'Thực hiện chuyển khoản & đối soát SePay' : 'Execute payouts & SePay reconciliation' },
      { value: 'marketing_admin', label: formatRole('marketing_admin', locale), description: vi ? 'Quản lý mã giảm giá & banner chiến dịch' : 'Manage coupons & campaign banners' },
      { value: 'settings_admin', label: formatRole('settings_admin', locale), description: vi ? 'Cấu hình thông tin pháp nhân & liên hệ' : 'Manage business & contact settings' },
      { value: 'super_admin', label: formatRole('super_admin', locale), description: vi ? 'Toàn quyền tối cao & Telegram Bot' : 'Unrestricted Super Admin & Telegram Bot' },
    ],
    [locale, vi],
  )

  return (
    <>
      <section className="ov-hero" aria-label={vi ? 'Danh bạ thành viên' : 'People directory'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconUsers size={24} />
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Danh bạ định danh & Hồ sơ 360°' : 'Identity directory & 360° profiles'}
            </span>
            <h1 className="ov-hero-title">{vi ? 'Quản lý thành viên' : 'People directory'}</h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">
                <span>
                  {loading
                    ? vi
                      ? 'Đang tải...'
                      : 'Loading...'
                    : vi
                      ? `${users.length}${nextCursor ? '+' : ''} thành viên`
                      : `${users.length}${nextCursor ? '+' : ''} members`}
                </span>
              </span>
              <span className="ov-meta-pill">
                <IconShieldCheck size={12} />
                <span>
                  {vi
                    ? 'Nhấp vào tên để mở hồ sơ 360°'
                    : 'Click any member to inspect Identity 360°'}
                </span>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading || flight.pending}
            onClick={() => void loadUsers()}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          <Link className="btn btn--secondary btn--sm" to={ROUTES.internalInvitations}>
            <IconMail size={14} />
            <span>{vi ? 'Lời mời' : 'Invitations'}</span>
          </Link>
          {hasPermission('users:invite') && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              onClick={() => {
                setInviteError(null)
                setInviteOpen(true)
              }}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Mời thành viên' : 'Invite member'}</span>
            </button>
          )}
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {/* 4 Live Directory KPI Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Chỉ số danh bạ' : 'Directory metrics'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconUsers size={17} />
            </span>
            <span className="badge">{vi ? 'Hiển thị' : 'Listed'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Tổng số thành viên' : 'Total members'}</span>
            <span className="ov-kpi-value">{loading ? '—' : `${users.length}${nextCursor ? '+' : ''}`}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi ? `${stats.suspended} tài khoản đang tạm khóa` : `${stats.suspended} suspended`}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconCheck size={17} />
            </span>
            <span className="badge badge--success">{vi ? 'Hoạt động' : 'Active'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Tài khoản hoạt động' : 'Active accounts'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.active}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Có thể đăng nhập SSO' : 'Cleared for SSO access'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className="badge badge--success">2FA</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đã bật xác thực 2FA' : 'MFA enrolled'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.mfa}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'TOTP hoặc Passkey đang bật' : 'Active TOTP or Passkey'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLaptop size={17} />
            </span>
            <span className="badge">{vi ? 'Trực tuyến' : 'Live'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Phiên đang mở' : 'Open sessions'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.sessions}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Trên các tài khoản đang hiển thị' : 'Across displayed members'}</span>
          </div>
        </article>
      </section>

      <section className="panel ov-card ov-card--full dt-panel">
        <div className="ap-toolbar">
          <form
            className="ap-search-wrap"
            onSubmit={(event) => {
              event.preventDefault()
              setBanner(null)
              setAppliedSearch(searchInput.trim())
            }}
          >
            <div className="field-box ap-search-box">
              <span className="field-box-icon">
                <IconSearch size={14} />
              </span>
              <input
                type="text"
                className="field-box-input"
                placeholder={vi ? 'Tìm theo tên hoặc địa chỉ email...' : 'Search by name or email...'}
                aria-label={vi ? 'Tìm kiếm thành viên' : 'Search members'}
                value={searchInput}
                onChange={(event) => setSearchInput(event.target.value)}
              />
              {searchInput && (
                <button
                  type="button"
                  className="field-box-clear"
                  aria-label={vi ? 'Xóa tìm kiếm' : 'Clear search'}
                  onClick={() => {
                    setSearchInput('')
                    setAppliedSearch('')
                  }}
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
          </form>

          <div className="ap-toolbar-right">
            <div className="ap-segment" role="group" aria-label={vi ? 'Lọc theo trạng thái' : 'Filter by status'}>
              {(['', 'active', 'invited', 'suspended'] as const).map((st) => (
                <button
                  key={st || 'all'}
                  type="button"
                  className={statusFilter === st ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setStatusFilter(st)}
                >
                  {st === ''
                    ? vi
                      ? 'Tất cả'
                      : 'All'
                    : formatUserStatus(st, vi)}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải danh sách thành viên...' : 'Loading people...'}
          </div>
        ) : users.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconUsers size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không tìm thấy thành viên phù hợp' : 'No matching members'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Thử thay đổi từ khóa tìm kiếm hoặc đặt lại bộ lọc trạng thái.'
                : 'Try adjusting your search query or resetting the status filter.'}
            </p>
          </div>
        ) : (
          <div className="dt-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{vi ? 'Thành viên' : 'Member'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th>{vi ? 'Bảo mật & Phiên' : 'Security'}</th>
                  <th>{vi ? 'Vai trò' : 'Roles'}</th>
                  <th>{vi ? 'Tham gia' : 'Joined'}</th>
                  <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody>
                {users.map((user, idx) => {
                  const isSelf = session?.user.id === user.id
                  const rolePriority: readonly Role[] = [
                    'super_admin',
                    'security_admin',
                    'finance_approver',
                    'finance_operator',
                    'finance_reviewer',
                    'settings_admin',
                    'marketing_admin',
                    'client_admin',
                    'support',
                    'user',
                  ]
                  const sortedRoles = [...user.roles].sort(
                    (a, b) => rolePriority.indexOf(a) - rolePriority.indexOf(b),
                  )
                  const primaryRole = sortedRoles[0]
                  const extraRoles = sortedRoles.slice(1)
                  const allRolesTitle = sortedRoles.map((r) => formatRole(r, locale)).join(', ')

                  const rowMenuItems: RowActionItem[] = []
                  if (hasPermission('roles:write') && user.status !== 'deleted') {
                    rowMenuItems.push({
                      id: 'roles',
                      label: vi ? 'Phân vai trò' : 'Manage roles',
                      icon: <IconShieldCheck size={14} />,
                      disabled: flight.pending,
                      onSelect: () => setRoleTarget(user),
                    })
                  }
                  if (hasPermission('users:invite') && !user.emailVerified && user.status === 'active') {
                    rowMenuItems.push({
                      id: 'verify',
                      label: vi ? 'Gửi xác minh email' : 'Send email verification',
                      icon: <IconMail size={14} />,
                      disabled: flight.pending,
                      onSelect: () => setVerifyTarget(user),
                    })
                  }
                  if (
                    hasPermission('recovery:request') &&
                    user.status === 'active' &&
                    user.emailVerified &&
                    !isSelf
                  ) {
                    rowMenuItems.push({
                      id: 'recovery',
                      label: vi ? 'Mở khôi phục 2FA' : 'Open 2FA recovery',
                      icon: <IconKeyRound size={14} />,
                      disabled: flight.pending,
                      onSelect: () => {
                        setRecoveryError(null)
                        setEvidenceRef('')
                        setRecoveryTarget(user)
                      },
                    })
                  }
                  if (
                    hasPermission('users:suspend') &&
                    (user.status === 'active' || user.status === 'suspended')
                  ) {
                    rowMenuItems.push({
                      id: 'status',
                      label:
                        user.status === 'active'
                          ? vi
                            ? 'Tạm khóa tài khoản'
                            : 'Suspend account'
                          : vi
                            ? 'Mở khóa tài khoản'
                            : 'Reactivate account',
                      icon: <IconPower size={14} />,
                      tone: user.status === 'active' ? 'danger' : 'default',
                      dividerBefore: rowMenuItems.length > 0,
                      disabled: flight.pending,
                      onSelect: () =>
                        setStatusTarget({
                          user,
                          next: user.status === 'active' ? 'suspended' : 'active',
                        }),
                    })
                  }

                  return (
                    <tr key={user.id}>
                      <td>
                        <div className="dt-entity">
                          <span className="dt-avatar" aria-hidden="true">
                            {formatInitials(user.name, user.email)}
                          </span>
                          <div className="dt-entity-copy">
                            <div className="dt-entity-top">
                              <Link
                                className="dt-entity-name"
                                title={user.name || user.email}
                                to={internalUserDetailPath(user.id)}
                              >
                                {user.name || user.email}
                              </Link>
                              {isSelf && (
                                <span className="dt-micro-tag">{vi ? 'Bạn' : 'You'}</span>
                              )}
                              {!user.emailVerified && (
                                <span className="dt-micro-tag dt-micro-tag--warn">
                                  {vi ? 'Chưa xác minh' : 'Unverified'}
                                </span>
                              )}
                            </div>
                            <span className="dt-entity-sub" title={user.email}>
                              {user.email}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <span className="dt-status">
                          <span
                            className={
                              user.status === 'active'
                                ? 'dt-dot dt-dot--success'
                                : user.status === 'suspended'
                                  ? 'dt-dot dt-dot--danger'
                                  : 'dt-dot dt-dot--warning'
                            }
                            aria-hidden="true"
                          />
                          <span>{formatUserStatus(user.status, vi)}</span>
                        </span>
                      </td>
                      <td className="dt-nowrap">
                        <div className="dt-inline-meta">
                          <span
                            className={
                              user.mfaEnabled
                                ? 'dt-pill dt-pill--success'
                                : 'dt-pill dt-pill--warning'
                            }
                          >
                            {user.mfaEnabled ? '2FA' : vi ? 'Chưa 2FA' : 'No 2FA'}
                          </span>
                          <span className="dt-inline-sep" aria-hidden="true">
                            ·
                          </span>
                          <span>
                            {user.activeSessionCount ?? 0} {vi ? 'phiên' : 'sess'}
                          </span>
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <div className="dt-chips" title={allRolesTitle}>
                          {primaryRole && (
                            <span className="dt-pill">{formatRole(primaryRole, locale)}</span>
                          )}
                          {extraRoles.length > 0 && (
                            <span className="dt-pill dt-pill--muted">+{extraRoles.length}</span>
                          )}
                        </div>
                      </td>
                      <td className="dt-num">
                        <div className="dt-time">
                          <span className="dt-time-main">
                            {formatShortDate(user.createdAt, locale)}
                          </span>
                          <span className="dt-time-sub">
                            {formatShortTime(user.createdAt, locale)}
                          </span>
                        </div>
                      </td>
                      <td className="table-right dt-nowrap">
                        <div className="dt-actions">
                          <Link
                            className="dt-action-link"
                            to={internalUserDetailPath(user.id)}
                          >
                            <span>{vi ? 'Chi tiết' : 'Inspect'}</span>
                            <IconArrowRight size={12} />
                          </Link>
                          <RowActionMenu
                            label={vi ? `Thao tác cho ${user.name || user.email}` : `Actions for ${user.name || user.email}`}
                            items={rowMenuItems}
                            dropUp={users.length > 2 && idx >= users.length - 2}
                            disabled={flight.pending}
                          />
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div className="panel-footer">
            <span className="hint">{vi ? 'Vẫn còn thành viên khác' : 'More members available'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={() => void loadUsers({ cursor: nextCursor, append: true })}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>

      {/* Invite Member Modal */}
      <ModalDialog
        open={inviteOpen}
        title={vi ? 'Mời thành viên mới' : 'Invite a member'}
        onClose={() => setInviteOpen(false)}
      >
        <form className="form-stack" onSubmit={handleInvite}>
          {inviteError && (
            <Alert tone="danger" message={inviteError.message} requestId={inviteError.requestId} />
          )}
          <div className="field">
            <label className="label" htmlFor="invite-name">
              {vi ? 'Tên hiển thị' : 'Display name'}
            </label>
            <div className="field-box">
              <span className="field-box-icon">
                <IconUser size={15} />
              </span>
              <input
                id="invite-name"
                className="field-box-input"
                type="text"
                maxLength={100}
                value={inviteName}
                disabled={flight.pending}
                required
                autoFocus
                placeholder={vi ? 'VD: Trần Minh Quân' : 'e.g. Alex Nguyen'}
                onChange={(event) => setInviteName(event.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label className="label" htmlFor="invite-email">
              {vi ? 'Địa chỉ email' : 'Email address'}
            </label>
            <div className="field-box">
              <span className="field-box-icon">
                <IconMail size={15} />
              </span>
              <input
                id="invite-email"
                className="field-box-input"
                type="email"
                value={inviteEmail}
                disabled={flight.pending}
                required
                placeholder="name@company.com"
                onChange={(event) => setInviteEmail(event.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label className="label" htmlFor="invite-role">
              {vi ? 'Vai trò ban đầu' : 'Initial role'}
            </label>
            <SelectField
              id="invite-role"
              value={inviteRole}
              options={roleOptions}
              disabled={flight.pending}
              onChange={(val) => setInviteRole(val as Role)}
            />
          </div>

          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setInviteOpen(false)}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={flight.pending}>
              <IconSend size={13} />
              <span>
                {flight.pending
                  ? vi
                    ? 'Đang gửi...'
                    : 'Sending...'
                  : vi
                    ? 'Gửi lời mời'
                    : 'Send invite'}
              </span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Manage Roles Modal */}
      <ModalDialog
        open={Boolean(roleTarget)}
        title={
          roleTarget
            ? vi
              ? `Phân vai trò — ${roleTarget.name || roleTarget.email}`
              : `Manage roles — ${roleTarget.name || roleTarget.email}`
            : ''
        }
        onClose={() => setRoleTarget(null)}
      >
        {roleTarget && (
          <div className="form-stack">
            <p className="page-desc">
              {vi
                ? 'Thay đổi vai trò sẽ tự động đóng mọi phiên đăng nhập cũ của thành viên để áp dụng quyền mới ngay.'
                : 'Changing roles immediately revokes existing sessions so updated permissions take effect cleanly.'}
            </p>
            <ul className="panel-list">
              {ALL_ROLES.map((role) => {
                const assigned = roleTarget.roles.includes(role)
                const isBase = role === 'user'
                return (
                  <li key={role} className="panel-row">
                    <div>
                      <div className="row-title">
                        <span>{formatRole(role, locale)}</span>
                        <span className="badge mono">{role}</span>
                      </div>
                      <div className="row-meta">
                        {assigned
                          ? vi
                            ? 'Đang được gán'
                            : 'Currently assigned'
                          : vi
                            ? 'Chưa gán'
                            : 'Not assigned'}
                      </div>
                    </div>
                    <button
                      type="button"
                      className={assigned ? 'btn btn--danger btn--sm' : 'btn btn--primary btn--sm'}
                      disabled={flight.pending || (isBase && assigned)}
                      onClick={() => void handleToggleRole(roleTarget, role, !assigned)}
                    >
                      {assigned ? (vi ? 'Gỡ vai trò' : 'Revoke') : vi ? 'Cấp vai trò' : 'Assign'}
                    </button>
                  </li>
                )
              })}
            </ul>
          </div>
        )}
      </ModalDialog>

      {/* Suspend / Reactivate Confirmation Modal */}
      <ModalDialog
        open={Boolean(statusTarget)}
        title={
          statusTarget?.next === 'suspended'
            ? vi
              ? 'Tạm khóa tài khoản'
              : 'Suspend account'
            : vi
              ? 'Mở lại tài khoản'
              : 'Reactivate account'
        }
        onClose={() => setStatusTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setStatusTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className={
                statusTarget?.next === 'suspended'
                  ? 'btn btn--danger-solid btn--sm'
                  : 'btn btn--primary btn--sm'
              }
              disabled={flight.pending}
              onClick={() => void handleStatusChange()}
            >
              {statusTarget?.next === 'suspended'
                ? vi
                  ? 'Tạm khóa ngay'
                  : 'Suspend account'
                : vi
                  ? 'Mở lại tài khoản'
                  : 'Reactivate account'}
            </button>
          </>
        }
      >
        {statusTarget && (
          <p className="page-desc">
            {statusTarget.next === 'suspended'
              ? vi
                ? `Tạm khóa ${statusTarget.user.email} sẽ đăng xuất ngay mọi phiên trình duyệt và chặn đăng nhập SSO mới.`
                : `Suspending ${statusTarget.user.email} signs out all active browser sessions immediately and blocks new SSO logins.`
              : vi
                ? `Mở lại ${statusTarget.user.email} cho phép thành viên đăng nhập lại bằng mật khẩu và 2FA hiện có.`
                : `Reactivating ${statusTarget.user.email} allows them to sign in again with their existing credentials and 2FA.`}
          </p>
        )}
      </ModalDialog>

      {/* Verify Email Confirmation Modal */}
      <ModalDialog
        open={Boolean(verifyTarget)}
        title={vi ? 'Gửi lại liên kết xác minh email' : 'Send email verification link'}
        onClose={() => setVerifyTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setVerifyTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={flight.pending}
              onClick={() => void handleSendEmailVerification()}
            >
              <IconSend size={13} />
              <span>{vi ? 'Gửi thư xác minh' : 'Send verification'}</span>
            </button>
          </>
        }
      >
        {verifyTarget && (
          <p className="page-desc">
            {vi
              ? `Gửi liên kết xác nhận một lần tới ${verifyTarget.email} để kích hoạt đầy đủ tài khoản.`
              : `Send a one-time verification link to ${verifyTarget.email} so they can complete email confirmation.`}
          </p>
        )}
      </ModalDialog>

      {/* Open Manual Recovery Modal */}
      <ModalDialog
        open={Boolean(recoveryTarget)}
        title={vi ? 'Mở yêu cầu khôi phục 2FA' : 'Open 2FA recovery request'}
        onClose={() => setRecoveryTarget(null)}
      >
        {recoveryTarget && (
          <form className="form-stack" onSubmit={handleRequestRecovery}>
            {recoveryError && (
              <Alert
                tone="danger"
                message={recoveryError.message}
                requestId={recoveryError.requestId}
              />
            )}
            <p className="page-desc">
              {vi
                ? `Khôi phục cho ${recoveryTarget.email} yêu cầu hai quản trị viên bảo mật độc lập phê duyệt cùng thời gian chờ an toàn 24 giờ.`
                : `Recovering ${recoveryTarget.email} requires two independent security administrator approvals and a mandatory 24-hour hold.`}
            </p>
            <div className="field">
              <label className="label" htmlFor="recovery-evidence">
                {vi ? 'Mã hồ sơ / ticket xác minh danh tính' : 'Verification ticket / evidence reference'}
              </label>
              <div className="field-box">
                <span className="field-box-icon">
                  <IconKeyRound size={15} />
                </span>
                <input
                  id="recovery-evidence"
                  className="field-box-input mono"
                  type="text"
                  maxLength={120}
                  value={evidenceRef}
                  disabled={flight.pending}
                  required
                  autoFocus
                  placeholder="VD: SEC-2026-0412"
                  onChange={(event) => setEvidenceRef(event.target.value)}
                />
              </div>
            </div>
            <div className="btn-group justify-end">
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => setRecoveryTarget(null)}
              >
                {t('cancel')}
              </button>
              <button type="submit" className="btn btn--primary btn--sm" disabled={flight.pending}>
                <span>{vi ? 'Mở yêu cầu khôi phục' : 'Open recovery request'}</span>
              </button>
            </div>
          </form>
        )}
      </ModalDialog>
    </>
  )
}
