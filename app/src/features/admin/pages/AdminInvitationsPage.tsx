import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import type { Role } from '@/platform/http/types.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconCheck,
  IconClock,
  IconMail,
  IconPlus,
  IconRefreshCw,
  IconSearch,
  IconSend,
  IconTrash,
  IconUser,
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
  formatTimeRemaining,
} from '@/shared/utils/format.ts'
import { validateDisplayName, validateMailbox } from '@/shared/utils/validation.ts'
import {
  inviteMember,
  listAdminInvitations,
  resendAdminInvitation,
  revokeAdminInvitation,
  type AdminInvitationItem,
} from '../api/admin.api.ts'

type InviteFilter = 'all' | 'pending' | 'accepted' | 'revoked'

export function AdminInvitationsPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { hasPermission } = useSession()
  const flight = useSingleFlight()

  const [items, setItems] = useState<AdminInvitationItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [statusFilter, setStatusFilter] = useState<InviteFilter>('all')
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

  // Invite modal state
  const [inviteOpen, setInviteOpen] = useState(false)
  const [inviteName, setInviteName] = useState('')
  const [inviteEmail, setInviteEmail] = useState('')
  const [inviteRole, setInviteRole] = useState<Role>('user')
  const [inviteError, setInviteError] = useState<{ message: string; requestId?: string } | null>(null)

  // Revoke confirmation
  const [revokeTarget, setRevokeTarget] = useState<AdminInvitationItem | null>(null)

  const canInvite = hasPermission('users:invite')

  const loadInvitations = useCallback(
    async (
      opts: { cursor?: string; append?: boolean; status?: InviteFilter; search?: string } = {},
      signal?: AbortSignal,
    ) => {
      if (!opts.append) setLoading(true)
      const status = opts.status ?? statusFilter
      const q = opts.search ?? appliedSearch
      try {
        const page = await listAdminInvitations(
          {
            cursor: opts.cursor,
            limit: 25,
            status: status === 'all' ? undefined : status,
            search: q || undefined,
          },
          signal,
        )
        setItems((prev) => (opts.append ? [...prev, ...page.items] : page.items))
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
    void loadInvitations({}, controller.signal)
    return () => controller.abort()
  }, [loadInvitations])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleInviteSubmit = async (event: FormEvent<HTMLFormElement>) => {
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
    const targetEmail = inviteEmail.trim()
    const roles: Role[] = inviteRole === 'user' ? ['user'] : ['user', inviteRole]
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await inviteMember({ email: targetEmail, name: inviteName.trim(), roles })
        setInviteOpen(false)
        setInviteName('')
        setInviteEmail('')
        setInviteRole('user')
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã gửi thư mời gia nhập tới ${targetEmail} (hiệu lực 24 giờ).`
            : `Invitation sent to ${targetEmail} (valid for 24 hours).`,
        })
        await loadInvitations()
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

  const handleResend = async (item: AdminInvitationItem) => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await resendAdminInvitation(item.id)
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã cấp liên kết mời mới (24 giờ) và gửi tới ${item.email}.`
            : `Fresh 24-hour invitation queued for ${item.email}.`,
        })
        await loadInvitations()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleRevoke = async () => {
    if (!revokeTarget) return
    const target = revokeTarget
    setRevokeTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await revokeAdminInvitation(target.id)
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã thu hồi lời mời gửi tới ${target.email}.`
            : `Revoked pending invitation for ${target.email}.`,
        })
        await loadInvitations()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const counts = useMemo(() => {
    let pending = 0
    let accepted = 0
    let expired = 0
    let revoked = 0
    for (const it of items) {
      if (it.status === 'pending') {
        if (it.expired) expired += 1
        else pending += 1
      } else if (it.status === 'accepted') accepted += 1
      else revoked += 1
    }
    return { pending, accepted, expired, revoked }
  }, [items])

  const roleOptions = useMemo(
    () => [
      { value: 'user', label: formatRole('user', locale), description: vi ? 'Thành viên chuẩn' : 'Standard member' },
      { value: 'support', label: formatRole('support', locale), description: vi ? 'Xem thành viên & mở khôi phục' : 'Directory & recovery support' },
      { value: 'client_admin', label: formatRole('client_admin', locale), description: vi ? 'Quản lý ứng dụng OIDC' : 'Manage OIDC clients' },
      { value: 'security_admin', label: formatRole('security_admin', locale), description: vi ? 'Toàn quyền quản trị bảo mật' : 'Full security administration' },
      { value: 'finance_reviewer', label: formatRole('finance_reviewer', locale), description: vi ? 'Tra soát & nhận duyệt tài chính' : 'Finance review queue' },
      { value: 'finance_approver', label: formatRole('finance_approver', locale), description: vi ? 'Phê duyệt rút tiền & hoàn tiền' : 'Approve withdrawals & refunds' },
      { value: 'finance_operator', label: formatRole('finance_operator', locale), description: vi ? 'Chuyển khoản & đối soát SePay' : 'Payout execution & reconciliation' },
      { value: 'marketing_admin', label: formatRole('marketing_admin', locale), description: vi ? 'Mã giảm giá & banner chiến dịch' : 'Coupons & promotional banners' },
      { value: 'settings_admin', label: formatRole('settings_admin', locale), description: vi ? 'Cấu hình chung & thông tin liên hệ' : 'General business & support settings' },
      { value: 'super_admin', label: formatRole('super_admin', locale), description: vi ? 'Toàn quyền tối cao & Bot Telegram' : 'Unrestricted Super Admin & Telegram Bot' },
    ],
    [locale, vi],
  )

  return (
    <>
      <section className="ov-hero" aria-label={vi ? 'Quản lý lời mời gia nhập' : 'Member invitations'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconMail size={24} />
            </span>
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Vòng đời gia nhập (Invite-only)' : 'Onboarding lifecycle (Invite-only)'}
            </span>
            <h1 className="ov-hero-title">{vi ? 'Lời mời gia nhập' : 'Member invitations'}</h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">
                <span>
                  {vi ? `${counts.pending} đang chờ nhận` : `${counts.pending} active pending`}
                </span>
              </span>
              <span className="ov-meta-pill">
                <IconClock size={12} />
                <span>{vi ? 'Hiệu lực 24 giờ mỗi liên kết' : '24-hour one-time links'}</span>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading || flight.pending}
            onClick={() => void loadInvitations()}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          {canInvite && (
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

      {/* 4 Live KPI Cards */}
      <section className="ov-kpi-grid" aria-label={vi ? 'Thống kê lời mời' : 'Invitation metrics'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconSend size={16} />
            </span>
            <span className="badge badge--warning">{vi ? 'Đang chờ' : 'Pending'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Chờ kích hoạt' : 'Awaiting acceptance'}</span>
            <span className="ov-kpi-value">{loading ? '—' : counts.pending}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Còn hạn sử dụng' : 'Active invite links'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconCheck size={16} />
            </span>
            <span className="badge badge--success">{vi ? 'Hoàn tất' : 'Joined'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đã gia nhập' : 'Accepted'}</span>
            <span className="ov-kpi-value">{loading ? '—' : counts.accepted}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Tài khoản đã tạo thành công' : 'Accounts provisioned'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconClock size={16} />
            </span>
            <span className="badge">{vi ? 'Hết hạn' : 'Expired'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Quá hạn 24 giờ' : 'Expired links'}</span>
            <span className="ov-kpi-value">{loading ? '—' : counts.expired}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Có thể gửi lại 1 chạm' : 'Resendable in one click'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconTrash size={16} />
            </span>
            <span className="badge">{vi ? 'Đã hủy' : 'Revoked'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đã thu hồi' : 'Revoked'}</span>
            <span className="ov-kpi-value">{loading ? '—' : counts.revoked}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Đã vô hiệu hóa liên kết' : 'Links invalidated'}</span>
          </div>
        </article>
      </section>

      <section className="panel ov-card ov-card--full dt-panel">
        <div className="ap-toolbar">
          <form
            className="ap-search-wrap"
            onSubmit={(event) => {
              event.preventDefault()
              setAppliedSearch(search.trim())
            }}
          >
            <div className="field-box ap-search-box">
              <span className="field-box-icon">
                <IconSearch size={14} />
              </span>
              <input
                type="text"
                className="field-box-input"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={vi ? 'Tìm theo email hoặc tên người được mời...' : 'Search invitee email or name...'}
                aria-label={vi ? 'Tìm lời mời' : 'Search invitations'}
              />
              {search && (
                <button
                  type="button"
                  className="field-box-clear"
                  aria-label={vi ? 'Xóa tìm kiếm' : 'Clear search'}
                  onClick={() => {
                    setSearch('')
                    setAppliedSearch('')
                  }}
                >
                  <IconX size={13} />
                </button>
              )}
            </div>
          </form>

          <div className="ap-toolbar-right">
            <div className="ap-segment" role="group" aria-label={vi ? 'Lọc trạng thái lời mời' : 'Filter invitation status'}>
              {(['all', 'pending', 'accepted', 'revoked'] as const).map((st) => (
                <button
                  key={st}
                  type="button"
                  className={statusFilter === st ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setStatusFilter(st)}
                >
                  {st === 'all'
                    ? vi
                      ? 'Tất cả'
                      : 'All'
                    : st === 'pending'
                      ? vi
                        ? 'Đang chờ'
                        : 'Pending'
                      : st === 'accepted'
                        ? vi
                          ? 'Đã nhận'
                          : 'Accepted'
                        : vi
                          ? 'Đã thu hồi'
                          : 'Revoked'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải danh sách lời mời...' : 'Loading invitations...'}
          </div>
        ) : items.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconMail size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Chưa có lời mời nào phù hợp' : 'No invitations found'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Mời thành viên mới qua email để cấp tài khoản KWork kèm vai trò khởi tạo.'
                : 'Invite new teammates by email to provision their KWork account with initial roles.'}
            </p>
            {canInvite && (
              <button
                type="button"
                className="btn btn--primary btn--sm"
                onClick={() => setInviteOpen(true)}
              >
                <IconPlus size={14} />
                <span>{vi ? 'Mời thành viên đầu tiên' : 'Send an invitation'}</span>
              </button>
            )}
          </div>
        ) : (
          <div className="dt-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{vi ? 'Người được mời' : 'Invitee'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th>{vi ? 'Vai trò' : 'Roles'}</th>
                  <th>{vi ? 'Người gửi' : 'Invited by'}</th>
                  <th>{vi ? 'Hạn liên kết' : 'Expiration'}</th>
                  {canInvite && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                </tr>
              </thead>
              <tbody>
                {items.map((item, idx) => {
                  const primaryRole = item.roles[0]
                  const extraRoles = item.roles.slice(1)
                  const allRolesTitle = item.roles.map((r) => formatRole(r, locale)).join(', ')
                  const invMenu: RowActionItem[] = []
                  if (item.status !== 'accepted') {
                    invMenu.push({
                      id: 'resend',
                      label: vi ? 'Gửi lại lời mời mới (24h)' : 'Resend fresh invite (24h)',
                      icon: <IconSend size={14} />,
                      disabled: flight.pending,
                      onSelect: () => void handleResend(item),
                    })
                  }
                  if (item.status === 'pending' && !item.expired) {
                    invMenu.push({
                      id: 'revoke',
                      label: vi ? 'Thu hồi lời mời' : 'Revoke invitation',
                      icon: <IconTrash size={14} />,
                      tone: 'danger',
                      dividerBefore: invMenu.length > 0,
                      disabled: flight.pending,
                      onSelect: () => setRevokeTarget(item),
                    })
                  }

                  return (
                    <tr key={item.id}>
                      <td>
                        <div className="dt-entity">
                          <span className="dt-avatar dt-avatar--subtle" aria-hidden="true">
                            {formatInitials(item.name, item.email)}
                          </span>
                          <div className="dt-entity-copy">
                            <span className="dt-entity-name" title={item.name}>
                              {item.name}
                            </span>
                            <span className="dt-entity-sub" title={item.email}>
                              {item.email}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <span className="dt-status">
                          <span
                            className={
                              item.status === 'accepted'
                                ? 'dt-dot dt-dot--success'
                                : item.status === 'revoked'
                                  ? 'dt-dot'
                                  : item.expired
                                    ? 'dt-dot dt-dot--danger'
                                    : 'dt-dot dt-dot--warning'
                            }
                            aria-hidden="true"
                          />
                          <span>
                            {item.status === 'accepted'
                              ? vi
                                ? 'Đã gia nhập'
                                : 'Accepted'
                              : item.status === 'revoked'
                                ? vi
                                  ? 'Đã thu hồi'
                                  : 'Revoked'
                                : item.expired
                                  ? vi
                                    ? 'Hết hạn'
                                    : 'Expired'
                                  : vi
                                    ? 'Đang chờ'
                                    : 'Pending'}
                          </span>
                        </span>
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
                      <td>
                        <span
                          className="dt-truncate dt-truncate--sm hint"
                          title={item.invitedByEmail ?? item.invitedBy}
                        >
                          {item.invitedByEmail ?? item.invitedBy}
                        </span>
                      </td>
                      <td className="dt-num">
                        <div className="dt-time">
                          <span className="dt-time-main">
                            {item.status === 'pending' && !item.expired
                              ? formatTimeRemaining(item.expiresAt, locale)
                              : formatShortDate(item.expiresAt, locale)}
                          </span>
                          <span className="dt-time-sub">
                            {vi ? 'Gửi ' : 'Sent '}
                            {formatShortDate(item.createdAt, locale)}
                          </span>
                        </div>
                      </td>
                      {canInvite && (
                        <td className="table-right dt-nowrap">
                          <div className="dt-actions">
                            <RowActionMenu
                              label={vi ? `Thao tác cho ${item.email}` : `Actions for ${item.email}`}
                              items={invMenu}
                              dropUp={items.length > 2 && idx >= items.length - 2}
                              disabled={flight.pending}
                            />
                          </div>
                        </td>
                      )}
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        {nextCursor && (
          <div className="panel-footer">
            <span className="hint">{vi ? 'Vẫn còn lời mời khác' : 'More invitations available'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={() => void loadInvitations({ cursor: nextCursor, append: true })}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>

      {/* Invite New Member Modal */}
      <ModalDialog
        open={inviteOpen}
        title={vi ? 'Mời thành viên mới' : 'Invite a new member'}
        onClose={() => setInviteOpen(false)}
      >
        <form className="form-stack" onSubmit={handleInviteSubmit}>
          {inviteError && (
            <Alert tone="danger" message={inviteError.message} requestId={inviteError.requestId} />
          )}
          <div className="field">
            <label className="label" htmlFor="inv-name">
              {vi ? 'Tên hiển thị' : 'Display name'}
            </label>
            <div className="field-box">
              <span className="field-box-icon">
                <IconUser size={15} />
              </span>
              <input
                id="inv-name"
                className="field-box-input"
                type="text"
                maxLength={100}
                value={inviteName}
                onChange={(event) => setInviteName(event.target.value)}
                placeholder={vi ? 'VD: Nguyễn Minh Anh' : 'e.g. Alex Nguyen'}
                disabled={flight.pending}
                required
                autoFocus
              />
            </div>
          </div>

          <div className="field">
            <label className="label" htmlFor="inv-email">
              {vi ? 'Địa chỉ email công việc' : 'Work email address'}
            </label>
            <div className="field-box">
              <span className="field-box-icon">
                <IconMail size={15} />
              </span>
              <input
                id="inv-email"
                className="field-box-input"
                type="email"
                value={inviteEmail}
                onChange={(event) => setInviteEmail(event.target.value)}
                placeholder="name@company.com"
                disabled={flight.pending}
                required
              />
            </div>
          </div>

          <div className="field">
            <label className="label" htmlFor="inv-role">
              {vi ? 'Vai trò khởi tạo' : 'Initial role'}
            </label>
            <SelectField
              id="inv-role"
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
              <span>{flight.pending ? (vi ? 'Đang gửi...' : 'Sending...') : vi ? 'Gửi lời mời' : 'Send invite'}</span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Confirm Revoke Invitation Modal */}
      <ModalDialog
        open={Boolean(revokeTarget)}
        title={vi ? 'Thu hồi lời mời gia nhập' : 'Revoke invitation'}
        onClose={() => setRevokeTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setRevokeTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleRevoke()}
            >
              <IconTrash size={13} />
              <span>{vi ? 'Thu hồi lời mời' : 'Revoke invitation'}</span>
            </button>
          </>
        }
      >
        <p className="page-desc">
          {revokeTarget &&
            (vi
              ? `Liên kết kích hoạt gửi tới ${revokeTarget.email} sẽ mất hiệu lực ngay lập tức. Bạn luôn có thể gửi lại lời mời mới sau đó.`
              : `The onboarding link sent to ${revokeTarget.email} will be invalidated immediately. You can resend a new link anytime.`)}
        </p>
      </ModalDialog>
    </>
  )
}
