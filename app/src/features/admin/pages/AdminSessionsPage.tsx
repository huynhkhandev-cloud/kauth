import { useCallback, useEffect, useMemo, useState } from 'react'
import { internalUserDetailPath } from '@/app/routes.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconAlertTriangle,
  IconChevronDown,
  IconClock,
  IconLaptop,
  IconLogOut,
  IconRefreshCw,
  IconSearch,
  IconShieldCheck,
  IconSmartphone,
  IconTablet,
  IconUsers,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatDateTime,
  formatInitials,
  formatRelativeTime,
  formatRole,
  formatTimeRemaining,
  parseUserAgent,
} from '@/shared/utils/format.ts'
import {
  listAdminSessions,
  revokeAdminSession,
  type AdminGlobalSessionItem,
} from '../api/admin.api.ts'

type SessionKindFilter = 'all' | 'full' | 'recovery'

export function AdminSessionsPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { hasPermission } = useSession()
  const flight = useSingleFlight()

  const [items, setItems] = useState<AdminGlobalSessionItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [kindFilter, setKindFilter] = useState<SessionKindFilter>('all')
  const [search, setSearch] = useState('')
  const [appliedSearch, setAppliedSearch] = useState('')
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [revokeTarget, setRevokeTarget] = useState<AdminGlobalSessionItem | null>(null)

  const canRevoke = hasPermission('users:suspend')

  const loadSessions = useCallback(
    async (
      opts: { cursor?: string; append?: boolean; kind?: SessionKindFilter; search?: string } = {},
      signal?: AbortSignal,
    ) => {
      if (!opts.append) setLoading(true)
      const kind = opts.kind ?? kindFilter
      const q = opts.search ?? appliedSearch
      try {
        const page = await listAdminSessions(
          {
            cursor: opts.cursor,
            limit: 25,
            kind: kind === 'all' ? undefined : kind,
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
    [appliedSearch, kindFilter, locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadSessions({}, controller.signal)
    return () => controller.abort()
  }, [loadSessions])

  const handleConfirmRevoke = async () => {
    if (!revokeTarget) return
    const target = revokeTarget
    setRevokeTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await revokeAdminSession(target.id)
        setItems((prev) => prev.filter((row) => row.id !== target.id))
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã ngắt phiên đăng nhập của ${target.userEmail} cùng các quyền SSO gắn với trình duyệt đó.`
            : `Terminated session for ${target.userEmail} and revoked linked SSO grants.`,
        })
      } catch (err) {
        if (isStepUpError(err)) {
          setStepUpState({ requirePassword: isPasswordStepUpError(err) })
        } else {
          const info = errorSummary(err, locale)
          setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
        }
      }
    })
  }

  const stats = useMemo(() => {
    const users = new Set<string>()
    let full = 0
    let recovery = 0
    for (const s of items) {
      users.add(s.userId)
      if (s.kind === 'recovery') recovery += 1
      else full += 1
    }
    return { users: users.size, full, recovery }
  }, [items])

  return (
    <>
      <section
        className="ov-hero"
        aria-label={vi ? 'Giám sát phiên toàn tổ chức' : 'Global sessions monitor'}
      >
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconLaptop size={24} />
            </span>
            <span className="ov-hero-presence" aria-hidden="true" />
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {vi ? 'Giám sát phiên & Backchannel Revocation' : 'Live session monitor & backchannel revocation'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Phiên đăng nhập toàn hệ thống' : 'Global active sessions'}
            </h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">
                <IconActivity size={12} />
                <span>
                  {loading
                    ? vi
                      ? 'Đang tải...'
                      : 'Loading...'
                    : vi
                      ? `${items.length}${nextCursor ? '+' : ''} phiên đang mở`
                      : `${items.length}${nextCursor ? '+' : ''} live sessions`}
                </span>
              </span>
              <span className="ov-meta-pill">
                <IconUsers size={12} />
                <span>
                  {vi ? `${stats.users} thành viên trực tuyến` : `${stats.users} active members`}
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
            onClick={() => void loadSessions()}
          >
            <IconRefreshCw size={14} />
            <span>{vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
        </div>
      </section>

      {stepUpState && (
        <StepUpNotice destination="internal" requirePassword={stepUpState.requirePassword} />
      )}
      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {/* 3 KPI Cards */}
      <section className="ap-stats-grid" aria-label={vi ? 'Thống kê phiên' : 'Session counts'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLaptop size={17} />
            </span>
            <span className="badge badge--success">{vi ? 'Trực tiếp' : 'Live'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Tổng phiên đang mở' : 'Total live sessions'}</span>
            <span className="ov-kpi-value">{loading ? '—' : `${items.length}${nextCursor ? '+' : ''}`}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi ? `Trên ${stats.users} tài khoản hoạt động` : `Across ${stats.users} active accounts`}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className="badge">{vi ? 'Đầy đủ' : 'Full'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Phiên truy cập đầy đủ' : 'Full portal sessions'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.full}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Đã qua kiểm tra trình duyệt hợp lệ' : 'Bound to active browser sessions'}</span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconAlertTriangle size={17} />
            </span>
            <span className={stats.recovery > 0 ? 'badge badge--warning' : 'badge'}>
              {vi ? 'Khôi phục' : 'Recovery'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Phiên khôi phục 2FA' : 'Recovery sessions'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.recovery}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">{vi ? 'Giới hạn 10 phút cài lại 2FA' : '10-minute restricted enrollment windows'}</span>
          </div>
        </article>
      </section>

      <section className="panel ov-card ov-card--full">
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
                placeholder={vi ? 'Tìm theo email, tên thành viên hoặc trình duyệt...' : 'Search email, member name, or browser...'}
                aria-label={vi ? 'Tìm phiên đăng nhập' : 'Search active sessions'}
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
            <div className="ap-segment" role="group" aria-label={vi ? 'Lọc loại phiên' : 'Filter session kind'}>
              {(['all', 'full', 'recovery'] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className={kindFilter === k ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setKindFilter(k)}
                >
                  {k === 'all'
                    ? vi
                      ? 'Tất cả'
                      : 'All'
                    : k === 'full'
                      ? vi
                        ? 'Phiên đầy đủ'
                        : 'Full'
                      : vi
                        ? 'Khôi phục'
                        : 'Recovery'}
                </button>
              ))}
            </div>
          </div>
        </div>

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải các phiên đang mở...' : 'Loading active sessions...'}
          </div>
        ) : items.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconLaptop size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không tìm thấy phiên nào phù hợp' : 'No matching active sessions'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Thử xóa từ khóa hoặc chuyển bộ lọc loại phiên.'
                : 'Try clearing the search input or switching the session filter.'}
            </p>
          </div>
        ) : (
          <ul className="ses-list">
            {items.map((item) => {
              const device = parseUserAgent(item.userAgent, locale)
              const hasMfa = item.amr.includes('mfa')
              return (
                <li key={item.id} className="ses-row">
                  <div className="ses-row-main">
                    <div className="ses-row-left">
                      <span className="adm-user-avatar" aria-hidden="true">
                        {formatInitials(item.userName, item.userEmail)}
                      </span>
                      <div>
                        <div className="row-title">
                          <Link className="adm-user-link" to={internalUserDetailPath(item.userId)}>
                            {item.userName || item.userEmail}
                          </Link>
                          <span className="hint">{item.userEmail}</span>
                          {item.current && (
                            <span className="badge badge--success">
                              {vi ? 'Phiên của bạn' : 'Your session'}
                            </span>
                          )}
                          {hasMfa && <span className="badge">2FA</span>}
                          {item.kind === 'recovery' && (
                            <span className="badge badge--warning">
                              {vi ? 'Khôi phục' : 'Recovery'}
                            </span>
                          )}
                        </div>
                        <div className="ses-row-pills">
                          <span className="ses-row-pill">
                            {device.deviceKind === 'mobile' ? (
                              <IconSmartphone size={12} />
                            ) : device.deviceKind === 'tablet' ? (
                              <IconTablet size={12} />
                            ) : (
                              <IconLaptop size={12} />
                            )}
                            <span>{device.label}</span>
                          </span>
                          <span className="ses-row-pill">
                            <IconActivity size={12} />
                            <span>
                              {vi
                                ? `Hoạt động ${formatRelativeTime(item.lastSeenAt, locale)}`
                                : `Active ${formatRelativeTime(item.lastSeenAt, locale)}`}
                            </span>
                          </span>
                          <span className="ses-row-pill">
                            <IconClock size={12} />
                            <span>
                              {vi
                                ? `Hết hạn ${formatTimeRemaining(item.expiresAt, locale)}`
                                : `Expires ${formatTimeRemaining(item.expiresAt, locale)}`}
                            </span>
                          </span>
                          {item.userRoles
                            .filter((r) => r !== 'user')
                            .map((r) => (
                              <span key={r} className="badge">
                                {formatRole(r, locale)}
                              </span>
                            ))}
                        </div>
                      </div>
                    </div>

                    {canRevoke && (
                      <button
                        type="button"
                        className="btn btn--danger btn--sm"
                        disabled={flight.pending || item.current}
                        title={
                          item.current
                            ? vi
                              ? 'Dùng nút Đăng xuất ở thanh bên để kết thúc chính phiên của bạn.'
                              : 'Use Sign out in the sidebar to end your own session.'
                            : undefined
                        }
                        onClick={() => setRevokeTarget(item)}
                      >
                        <IconLogOut size={13} />
                        <span>{vi ? 'Ngắt phiên' : 'Revoke'}</span>
                      </button>
                    )}
                  </div>

                  <details className="ses-ua-details">
                    <summary className="ses-ua-summary">
                      <span>
                        {vi
                          ? `Đăng nhập lúc ${formatDateTime(item.createdAt, locale)} · Xem User-Agent & ID`
                          : `Signed in ${formatDateTime(item.createdAt, locale)} · Inspect User-Agent & ID`}
                      </span>
                      <IconChevronDown size={13} />
                    </summary>
                    <div className="ses-ua-body">
                      <div className="ses-ua-kv">
                        <span className="hint">
                          Session ID: <code className="mono">{item.id}</code>
                        </span>
                      </div>
                      <div className="ses-ua-code">{item.userAgent || '—'}</div>
                    </div>
                  </details>
                </li>
              )
            })}
          </ul>
        )}

        {nextCursor && (
          <div className="panel-footer">
            <span className="hint">{vi ? 'Vẫn còn phiên khác' : 'More sessions available'}</span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={() => void loadSessions({ cursor: nextCursor, append: true })}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>

      <ModalDialog
        open={Boolean(revokeTarget)}
        title={vi ? 'Ngắt phiên đăng nhập ngay lập tức' : 'Terminate active session'}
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
              onClick={() => void handleConfirmRevoke()}
            >
              <IconLogOut size={13} />
              <span>{vi ? 'Xác nhận ngắt phiên' : 'Terminate session'}</span>
            </button>
          </>
        }
      >
        {revokeTarget && (
          <>
            <div className="ses-modal-warn">
              <IconAlertTriangle size={16} />
              <span>
                {vi
                  ? `Phiên trình duyệt của ${revokeTarget.userEmail} cùng các quyền OIDC gắn với phiên này sẽ bị thu hồi ngay lập tức và ghi vào nhật ký kiểm toán.`
                  : `This immediately terminates ${revokeTarget.userEmail}'s browser session, revokes linked OIDC grants, and records an audit event.`}
              </span>
            </div>
            <p className="page-desc mono">{revokeTarget.id}</p>
          </>
        )}
      </ModalDialog>
    </>
  )
}
