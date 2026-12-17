import { useCallback, useEffect, useMemo, useState } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconAlertTriangle,
  IconArrowRight,
  IconCheck,
  IconChevronDown,
  IconClock,
  IconCopy,
  IconGlobe,
  IconInfo,
  IconLaptop,
  IconLogOut,
  IconRefreshCw,
  IconSearch,
  IconShieldCheck,
  IconSmartphone,
  IconTablet,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import {
  formatDateTime,
  formatRelativeTime,
  formatTimeRemaining,
  parseUserAgent,
  type ParsedUserAgent,
} from '@/shared/utils/format.ts'
import {
  listSessions,
  revokeAllSessions,
  revokeSession,
  type PortalSessionItem,
} from '../api/account.api.ts'

type DeviceFilter = 'all' | 'desktop' | 'mobile' | 'recovery'

type ConfirmAction =
  | { kind: 'all' }
  | { kind: 'others' }
  | { kind: 'current'; item: PortalSessionItem }
  | null

function DeviceIcon({ kind, size = 17 }: { kind: ParsedUserAgent['deviceKind']; size?: number }) {
  if (kind === 'mobile') return <IconSmartphone size={size} />
  if (kind === 'tablet') return <IconTablet size={size} />
  return <IconLaptop size={size} />
}

export function AccountSessionsPage() {
  const { navigate } = useRouter()
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const { session, clear } = useSession()
  const flight = useSingleFlight()

  const [items, setItems] = useState<PortalSessionItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [deviceFilter, setDeviceFilter] = useState<DeviceFilter>('all')
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [confirmAction, setConfirmAction] = useState<ConfirmAction>(null)

  const loadPage = useCallback(
    async (cursor?: string, append = false, signal?: AbortSignal, silentRefresh = false) => {
      if (!append) {
        if (silentRefresh) setRefreshing(true)
        else setLoading(true)
      }
      if (!append) setBanner(null)
      try {
        const page = await listSessions(cursor, 25, signal)
        setItems((prev) => (append ? [...prev, ...page.items] : page.items))
        setNextCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted) {
          const info = errorSummary(err, locale)
          setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadPage(undefined, false, controller.signal)
    return () => controller.abort()
  }, [loadPage])

  const parsedItems = useMemo(
    () =>
      items.map((item) => ({
        item,
        device: parseUserAgent(item.userAgent, locale),
      })),
    [items, locale],
  )

  const currentEntry = useMemo(
    () => parsedItems.find((entry) => entry.item.current) ?? null,
    [parsedItems],
  )

  const otherEntries = useMemo(
    () => parsedItems.filter((entry) => !entry.item.current),
    [parsedItems],
  )

  const stats = useMemo(() => {
    let desktop = 0
    let mobile = 0
    let recovery = 0
    for (const entry of parsedItems) {
      if (entry.device.deviceKind === 'desktop') desktop += 1
      else mobile += 1
      if (entry.item.kind === 'recovery') recovery += 1
    }
    return { desktop, mobile, recovery }
  }, [parsedItems])

  const filteredOthers = useMemo(() => {
    const query = search.trim().toLowerCase()
    return otherEntries.filter(({ item, device }) => {
      if (deviceFilter === 'desktop' && device.deviceKind !== 'desktop') return false
      if (deviceFilter === 'mobile' && device.deviceKind === 'desktop') return false
      if (deviceFilter === 'recovery' && item.kind !== 'recovery') return false
      if (!query) return true
      return (
        device.label.toLowerCase().includes(query) ||
        item.userAgent.toLowerCase().includes(query) ||
        item.id.toLowerCase().includes(query)
      )
    })
  }, [otherEntries, search, deviceFilter])

  const handleCopySessionId = async (id: string) => {
    try {
      await navigator.clipboard.writeText(id)
      setCopiedId(id)
      window.setTimeout(() => {
        setCopiedId((prev) => (prev === id ? null : prev))
      }, 2000)
    } catch {
      setCopiedId(null)
    }
  }

  const handleRevokeOne = async (item: PortalSessionItem) => {
    setBanner(null)
    setRevokingId(item.id)
    await flight.run(async () => {
      try {
        await revokeSession(item.id)
        if (item.current) {
          clear()
          navigate(ROUTES.signedOut, { replace: true })
          return
        }
        setItems((prev) => prev.filter((s) => s.id !== item.id))
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã đăng xuất thiết bị khỏi tài khoản KWork.'
            : 'Device signed out from your KWork account.',
        })
      } catch (err) {
        const info = errorSummary(err, locale)
        setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
      } finally {
        setRevokingId(null)
      }
    })
  }

  const handleRevokeOthers = async () => {
    const targets = otherEntries.map((entry) => entry.item)
    if (targets.length === 0) return
    setConfirmAction(null)
    setBanner(null)
    await flight.run(async () => {
      const revokedIds = new Set<string>()
      let firstError: { message: string; requestId?: string } | null = null
      for (const target of targets) {
        try {
          await revokeSession(target.id)
          revokedIds.add(target.id)
        } catch (err) {
          if (!firstError) firstError = errorSummary(err, locale)
        }
      }
      if (revokedIds.size > 0) {
        setItems((prev) => prev.filter((s) => !revokedIds.has(s.id)))
      }
      if (firstError) {
        setBanner({
          tone: 'danger',
          message: firstError.message,
          requestId: firstError.requestId,
        })
      } else {
        setBanner({
          tone: 'success',
          message: vi
            ? `Đã đăng xuất ${revokedIds.size} thiết bị khác. Phiên trên thiết bị này vẫn được giữ nguyên.`
            : `Signed out ${revokedIds.size} other ${revokedIds.size === 1 ? 'device' : 'devices'}. This browser remains signed in.`,
        })
      }
    })
  }

  const handleRevokeAll = async () => {
    setConfirmAction(null)
    setBanner(null)
    await flight.run(async () => {
      try {
        await revokeAllSessions()
        clear()
        navigate(ROUTES.signedOut, { replace: true })
      } catch (err) {
        const info = errorSummary(err, locale)
        setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
      }
    })
  }

  const handleConfirmModalAction = async () => {
    if (!confirmAction) return
    if (confirmAction.kind === 'all') {
      await handleRevokeAll()
      return
    }
    if (confirmAction.kind === 'others') {
      await handleRevokeOthers()
      return
    }
    const target = confirmAction.item
    setConfirmAction(null)
    await handleRevokeOne(target)
  }

  const hasMfaSession = Boolean(session?.assurance.amr.includes('mfa'))
  const totalLabel = loading ? '—' : `${items.length}${nextCursor ? '+' : ''}`

  return (
    <>
      {/* Sculpted Monochrome Sessions Hero */}
      <section
        className="ov-hero"
        aria-label={vi ? 'Quản lý phiên đăng nhập' : 'Active sessions control'}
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
              {vi ? 'Quản lý phiên & thiết bị' : 'Session & device control'}
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Thiết bị đang đăng nhập' : "Where you're signed in"}
            </h1>
            <div className="ov-hero-meta">
              <span className="badge badge--success">
                <IconActivity size={12} />
                <span>
                  {loading
                    ? vi
                      ? 'Đang kiểm tra...'
                      : 'Checking...'
                    : vi
                      ? `${items.length}${nextCursor ? '+' : ''} thiết bị đang mở`
                      : `${items.length}${nextCursor ? '+' : ''} active ${items.length === 1 ? 'session' : 'sessions'}`}
                </span>
              </span>
              <span className={hasMfaSession ? 'ov-meta-pill' : 'badge'}>
                <IconShieldCheck size={12} />
                <span>
                  {hasMfaSession
                    ? vi
                      ? 'Phiên hiện tại đã xác thực 2FA'
                      : '2FA verified session'
                    : vi
                      ? 'Phiên tiêu chuẩn'
                      : 'Standard session'}
                </span>
              </span>
              {session && (
                <span className="ov-meta-pill">
                  <IconClock size={12} />
                  <span>
                    {vi
                      ? `Hiệu lực đến ${formatDateTime(session.expiresAt, locale)}`
                      : `Valid until ${formatDateTime(session.expiresAt, locale)}`}
                  </span>
                </span>
              )}
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={loading || refreshing || flight.pending}
            onClick={() => void loadPage(undefined, false, undefined, true)}
          >
            <IconRefreshCw size={14} />
            <span>
              {refreshing ? (vi ? 'Đang làm mới...' : 'Refreshing...') : vi ? 'Làm mới' : 'Refresh'}
            </span>
          </button>
          <Link className="btn btn--secondary btn--sm" to={ROUTES.accountSecurity}>
            <IconShieldCheck size={14} />
            <span>{vi ? 'Bảo mật & 2FA' : 'Security & 2FA'}</span>
          </Link>
          <button
            type="button"
            className="btn btn--danger btn--sm"
            disabled={flight.pending || loading || items.length === 0}
            onClick={() => setConfirmAction({ kind: 'all' })}
          >
            <IconLogOut size={14} />
            <span>{vi ? 'Đăng xuất mọi thiết bị' : 'Sign out everywhere'}</span>
          </button>
        </div>
      </section>

      {banner && (
        <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
      )}

      {/* 3 Live Monochrome KPI Cards */}
      <section
        className="ap-stats-grid"
        aria-label={vi ? 'Tóm tắt phiên đăng nhập' : 'Session summary'}
      >
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLaptop size={17} />
            </span>
            <span className="badge badge--success">{vi ? 'Đang mở' : 'Live'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Tổng số phiên hoạt động' : 'Active sessions'}</span>
            <span className="ov-kpi-value">{totalLabel}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {loading
                ? '—'
                : otherEntries.length === 0
                  ? vi
                    ? 'Chỉ có thiết bị hiện tại'
                    : 'Only this browser is active'
                  : vi
                    ? `1 thiết bị này · ${otherEntries.length}${nextCursor ? '+' : ''} thiết bị khác`
                    : `This device · ${otherEntries.length}${nextCursor ? '+' : ''} other`}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <DeviceIcon kind={currentEntry?.device.deviceKind ?? 'desktop'} size={17} />
            </span>
            <span className="badge">{vi ? 'Hiện tại' : 'Current'}</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Trình duyệt này' : 'This browser'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {loading ? '—' : (currentEntry?.device.label ?? (vi ? 'Trình duyệt web' : 'Web browser'))}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {currentEntry
                ? vi
                  ? `Hết hạn: ${formatTimeRemaining(currentEntry.item.expiresAt, locale)}`
                  : `Expires: ${formatTimeRemaining(currentEntry.item.expiresAt, locale)}`
                : '—'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className={stats.recovery > 0 ? 'badge badge--warning' : 'badge'}>
              {hasMfaSession ? '2FA' : vi ? 'Tiêu chuẩn' : 'Standard'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Phân loại thiết bị' : 'Device breakdown'}</span>
            <span className="ov-kpi-value ov-kpi-value--text">
              {loading
                ? '—'
                : vi
                  ? `${stats.desktop} máy tính · ${stats.mobile} di động`
                  : `${stats.desktop} desktop · ${stats.mobile} mobile`}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {stats.recovery > 0
                ? vi
                  ? `Có ${stats.recovery} phiên khôi phục đang mở`
                  : `${stats.recovery} recovery ${stats.recovery === 1 ? 'session' : 'sessions'} active`
                : vi
                  ? 'Tất cả là phiên đăng nhập đầy đủ'
                  : 'All sessions are full access'}
            </span>
          </div>
        </article>
      </section>

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải danh sách thiết bị...' : 'Loading active sessions...'}
          </div>
        </div>
      ) : (
        <>
          {/* Featured Spotlight: Current Device */}
          {currentEntry && (
            <section
              className="ses-current-card"
              aria-label={vi ? 'Thiết bị hiện tại' : 'Current device'}
            >
              <div className="ses-current-top">
                <div className="ses-current-id">
                  <span className="ses-device-emblem" aria-hidden="true">
                    <DeviceIcon kind={currentEntry.device.deviceKind} size={20} />
                    <span className="ses-device-live" />
                  </span>
                  <div>
                    <h2 className="ses-device-title">{currentEntry.device.label}</h2>
                    <div className="ses-device-badges">
                      <span className="badge badge--success">
                        <IconCheck size={11} />
                        <span>{vi ? 'Thiết bị này' : 'This device'}</span>
                      </span>
                      {currentEntry.device.browserVersion && (
                        <span className="badge mono">
                          {currentEntry.device.browser} {currentEntry.device.browserVersion}
                        </span>
                      )}
                      {currentEntry.item.kind === 'recovery' ? (
                        <span className="badge badge--warning">
                          {vi ? 'Phiên khôi phục' : 'Recovery session'}
                        </span>
                      ) : (
                        <span className="badge">
                          {vi ? 'Phiên đầy đủ' : 'Full session'}
                        </span>
                      )}
                      {hasMfaSession && (
                        <span className="badge">
                          <IconShieldCheck size={11} />
                          <span>2FA</span>
                        </span>
                      )}
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                  onClick={() => setConfirmAction({ kind: 'current', item: currentEntry.item })}
                >
                  <IconLogOut size={13} />
                  <span>{vi ? 'Đăng xuất phiên này' : 'Sign out this device'}</span>
                </button>
              </div>

              <div className="ses-meta-grid">
                <div className="ses-meta-cell">
                  <span className="ses-meta-label">
                    <IconClock size={12} />
                    <span>{vi ? 'Đăng nhập lúc' : 'Signed in'}</span>
                  </span>
                  <span className="ses-meta-value">
                    {formatDateTime(currentEntry.item.createdAt, locale)}
                  </span>
                  <span className="ses-meta-sub">
                    {formatRelativeTime(currentEntry.item.createdAt, locale)}
                  </span>
                </div>

                <div className="ses-meta-cell">
                  <span className="ses-meta-label">
                    <IconActivity size={12} />
                    <span>{vi ? 'Hoạt động gần nhất' : 'Last active'}</span>
                  </span>
                  <span className="ses-meta-value">
                    {formatRelativeTime(currentEntry.item.lastSeenAt, locale)}
                  </span>
                  <span className="ses-meta-sub">
                    {formatDateTime(currentEntry.item.lastSeenAt, locale)}
                  </span>
                </div>

                <div className="ses-meta-cell">
                  <span className="ses-meta-label">
                    <IconShieldCheck size={12} />
                    <span>{vi ? 'Thời hạn phiên' : 'Session expiry'}</span>
                  </span>
                  <span className="ses-meta-value">
                    {formatTimeRemaining(currentEntry.item.expiresAt, locale)}
                  </span>
                  <span className="ses-meta-sub">
                    {formatDateTime(currentEntry.item.expiresAt, locale)}
                  </span>
                </div>
              </div>

              <div className="ses-ua-bar">
                <details className="ses-ua-details">
                  <summary className="ses-ua-summary">
                    <span>
                      {vi
                        ? 'Chi tiết kỹ thuật trình duyệt & mã phiên'
                        : 'Technical browser signature & session ID'}
                    </span>
                    <IconChevronDown size={14} />
                  </summary>
                  <div className="ses-ua-body">
                    <div className="ses-ua-kv">
                      <span className="hint">
                        {vi ? 'Mã phiên:' : 'Session ID:'}{' '}
                        <code className="mono">{currentEntry.item.id}</code>
                      </span>
                      <button
                        type="button"
                        className="ov-copy-mini"
                        onClick={() => void handleCopySessionId(currentEntry.item.id)}
                      >
                        {copiedId === currentEntry.item.id ? (
                          <IconCheck size={11} />
                        ) : (
                          <IconCopy size={11} />
                        )}
                        <span>{copiedId === currentEntry.item.id ? t('copied') : t('copy')}</span>
                      </button>
                    </div>
                    <div className="ses-ua-code">
                      {currentEntry.item.userAgent || (vi ? 'Không có chuỗi User-Agent' : 'No User-Agent recorded')}
                    </div>
                  </div>
                </details>
              </div>
            </section>
          )}

          {/* Other Active Devices Directory */}
          <section className="panel ov-card ov-card--full">
            <div className="panel-header">
              <div className="ov-card-head">
                <span className="ov-card-icon">
                  <IconGlobe size={16} />
                </span>
                <div>
                  <h2 className="panel-title">
                    {vi ? 'Thiết bị khác đang đăng nhập' : 'Other active devices'}
                  </h2>
                  <p className="panel-subtitle">
                    {vi
                      ? 'Đăng xuất ngay bất kỳ trình duyệt hoặc thiết bị nào bạn không nhận ra.'
                      : "Sign out any browser or device you don't recognize immediately."}
                  </p>
                </div>
              </div>

              <div className="btn-group">
                <span className="badge mono">
                  {vi
                    ? `${otherEntries.length}${nextCursor ? '+' : ''} thiết bị`
                    : `${otherEntries.length}${nextCursor ? '+' : ''} ${otherEntries.length === 1 ? 'device' : 'devices'}`}
                </span>
                {otherEntries.length > 0 && (
                  <button
                    type="button"
                    className="btn btn--danger btn--sm"
                    disabled={flight.pending}
                    onClick={() => setConfirmAction({ kind: 'others' })}
                  >
                    <IconLogOut size={13} />
                    <span>
                      {vi
                        ? `Đăng xuất ${otherEntries.length} thiết bị khác`
                        : `Sign out ${otherEntries.length} other`}
                    </span>
                  </button>
                )}
              </div>
            </div>

            {otherEntries.length > 0 && (
              <div className="ap-toolbar">
                <div className="ap-search-wrap">
                  <div className="field-box ap-search-box">
                    <span className="field-box-icon">
                      <IconSearch size={14} />
                    </span>
                    <input
                      type="text"
                      className="field-box-input"
                      value={search}
                      onChange={(event) => setSearch(event.target.value)}
                      placeholder={
                        vi
                          ? 'Tìm theo trình duyệt, hệ điều hành, mã phiên...'
                          : 'Search browser, OS, or session ID...'
                      }
                      aria-label={vi ? 'Tìm kiếm thiết bị' : 'Search devices'}
                    />
                    {search && (
                      <button
                        type="button"
                        className="field-box-clear"
                        aria-label={vi ? 'Xóa tìm kiếm' : 'Clear search'}
                        onClick={() => setSearch('')}
                      >
                        <IconX size={13} />
                      </button>
                    )}
                  </div>
                </div>

                <div className="ap-toolbar-right">
                  <div
                    className="ap-segment"
                    role="group"
                    aria-label={vi ? 'Lọc theo loại thiết bị' : 'Filter by device type'}
                  >
                    <button
                      type="button"
                      className={
                        deviceFilter === 'all' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'
                      }
                      onClick={() => setDeviceFilter('all')}
                    >
                      {vi ? 'Tất cả' : 'All'}
                    </button>
                    <button
                      type="button"
                      className={
                        deviceFilter === 'desktop' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'
                      }
                      onClick={() => setDeviceFilter('desktop')}
                    >
                      {vi ? 'Máy tính' : 'Desktop'}
                    </button>
                    <button
                      type="button"
                      className={
                        deviceFilter === 'mobile' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'
                      }
                      onClick={() => setDeviceFilter('mobile')}
                    >
                      {vi ? 'Di động' : 'Mobile'}
                    </button>
                    {stats.recovery > 0 && (
                      <button
                        type="button"
                        className={
                          deviceFilter === 'recovery'
                            ? 'ap-seg-btn ap-seg-btn--active'
                            : 'ap-seg-btn'
                        }
                        onClick={() => setDeviceFilter('recovery')}
                      >
                        {vi ? 'Khôi phục' : 'Recovery'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {otherEntries.length === 0 ? (
              <div className="ov-empty">
                <span className="ov-empty-emblem" aria-hidden="true">
                  <IconShieldCheck size={22} />
                </span>
                <h3 className="ov-empty-title">
                  {vi
                    ? 'Không có thiết bị nào khác đang đăng nhập'
                    : 'No other devices signed in'}
                </h3>
                <p className="ov-empty-desc">
                  {vi
                    ? 'Tài khoản KWork của bạn hiện chỉ đang mở trên trình duyệt này. Khi bạn đăng nhập ở máy tính hoặc điện thoại khác, phiên đó sẽ xuất hiện tại đây.'
                    : 'Your KWork account is only active in this browser right now. Any other laptop or phone you sign in on will appear here.'}
                </p>
                <Link className="btn btn--secondary btn--sm ov-btn-glide" to={ROUTES.accountSecurity}>
                  <span>{vi ? 'Kiểm tra bảo mật & 2FA' : 'Review security & 2FA'}</span>
                  <IconArrowRight size={14} />
                </Link>
              </div>
            ) : filteredOthers.length === 0 ? (
              <div className="ov-empty">
                <span className="ov-empty-emblem" aria-hidden="true">
                  <IconSearch size={20} />
                </span>
                <h3 className="ov-empty-title">
                  {vi ? 'Không tìm thấy thiết bị phù hợp' : 'No matching sessions'}
                </h3>
                <p className="ov-empty-desc">
                  {vi
                    ? 'Thử thay đổi từ khóa hoặc đặt lại bộ lọc loại thiết bị.'
                    : 'Try adjusting your search query or resetting the device filter.'}
                </p>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  onClick={() => {
                    setSearch('')
                    setDeviceFilter('all')
                  }}
                >
                  {vi ? 'Xóa bộ lọc' : 'Reset filters'}
                </button>
              </div>
            ) : (
              <ul className="ses-list">
                {filteredOthers.map(({ item, device }) => {
                  const isRevoking = revokingId === item.id
                  return (
                    <li key={item.id} className="ses-row">
                      <div className="ses-row-main">
                        <div className="ses-row-left">
                          <span className="sec-factor-icon" aria-hidden="true">
                            <DeviceIcon kind={device.deviceKind} size={17} />
                          </span>
                          <div>
                            <div className="row-title">
                              <span>{device.label}</span>
                              {device.browserVersion && (
                                <span className="badge mono">
                                  {device.browser} {device.browserVersion}
                                </span>
                              )}
                              {item.kind === 'recovery' && (
                                <span className="badge badge--warning">
                                  {vi ? 'Phiên khôi phục' : 'Recovery session'}
                                </span>
                              )}
                            </div>
                            <div className="ses-row-pills">
                              <span className="ses-row-pill">
                                <IconClock size={12} />
                                <span>
                                  {vi
                                    ? `Đăng nhập ${formatDateTime(item.createdAt, locale)}`
                                    : `Signed in ${formatDateTime(item.createdAt, locale)}`}
                                </span>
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
                                <IconShieldCheck size={12} />
                                <span>
                                  {vi
                                    ? `Hết hạn ${formatTimeRemaining(item.expiresAt, locale)}`
                                    : `Expires ${formatTimeRemaining(item.expiresAt, locale)}`}
                                </span>
                              </span>
                            </div>
                          </div>
                        </div>

                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending}
                          onClick={() => void handleRevokeOne(item)}
                        >
                          <IconLogOut size={13} />
                          <span>
                            {isRevoking
                              ? vi
                                ? 'Đang đăng xuất...'
                                : 'Signing out...'
                              : t('signOut')}
                          </span>
                        </button>
                      </div>

                      <details className="ses-ua-details">
                        <summary className="ses-ua-summary">
                          <span>
                            {vi
                              ? 'Xem User-Agent & mã phiên'
                              : 'Inspect User-Agent & session ID'}
                          </span>
                          <IconChevronDown size={13} />
                        </summary>
                        <div className="ses-ua-body">
                          <div className="ses-ua-kv">
                            <span className="hint">
                              {vi ? 'Mã phiên:' : 'Session ID:'}{' '}
                              <code className="mono">{item.id}</code>
                            </span>
                            <button
                              type="button"
                              className="ov-copy-mini"
                              onClick={() => void handleCopySessionId(item.id)}
                            >
                              {copiedId === item.id ? (
                                <IconCheck size={11} />
                              ) : (
                                <IconCopy size={11} />
                              )}
                              <span>{copiedId === item.id ? t('copied') : t('copy')}</span>
                            </button>
                          </div>
                          <div className="ses-ua-code">
                            {item.userAgent ||
                              (vi ? 'Không có chuỗi User-Agent' : 'No User-Agent recorded')}
                          </div>
                        </div>
                      </details>
                    </li>
                  )
                })}
              </ul>
            )}

            {nextCursor && (
              <div className="panel-footer">
                <span className="hint">
                  {vi ? 'Vẫn còn phiên đăng nhập khác' : 'More active sessions available'}
                </span>
                <button
                  type="button"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                  onClick={() => void loadPage(nextCursor, true)}
                >
                  {vi ? 'Tải thêm phiên' : 'Load more sessions'}
                </button>
              </div>
            )}
          </section>

          {/* Concise Security Guidance Bar */}
          <aside className="ses-tip-card" aria-label={vi ? 'Gợi ý bảo mật' : 'Security guidance'}>
            <div className="ses-tip-left">
              <span className="ov-card-icon" aria-hidden="true">
                <IconInfo size={16} />
              </span>
              <div>
                <div className="row-title">
                  {vi ? 'Phát hiện thiết bị lạ?' : "Don't recognize a device?"}
                </div>
                <div className="row-meta">
                  {vi
                    ? 'Đăng xuất thiết bị sẽ thu hồi phiên cổng tài khoản cùng các quyền đăng nhập SSO liên kết từ trình duyệt đó. Hãy đổi mật khẩu và bật 2FA ngay nếu nghi ngờ truy cập trái phép.'
                    : 'Signing out revokes both the account portal session and linked SSO grants from that browser. Change your password and verify 2FA if you suspect unauthorized access.'}
                </div>
              </div>
            </div>
            <Link className="btn btn--primary btn--sm ov-btn-glide" to={ROUTES.accountSecurity}>
              <span>{vi ? 'Đổi mật khẩu & 2FA' : 'Update password & 2FA'}</span>
              <IconArrowRight size={14} />
            </Link>
          </aside>
        </>
      )}

      {/* Unified Safe Confirmation Modal */}
      <ModalDialog
        open={Boolean(confirmAction)}
        title={
          confirmAction?.kind === 'all'
            ? vi
              ? 'Đăng xuất khỏi mọi thiết bị'
              : 'Sign out of all devices'
            : confirmAction?.kind === 'others'
              ? vi
                ? 'Đăng xuất tất cả thiết bị khác'
                : 'Sign out all other devices'
              : vi
                ? 'Đăng xuất khỏi thiết bị này'
                : 'Sign out of this device'
        }
        onClose={() => setConfirmAction(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setConfirmAction(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleConfirmModalAction()}
            >
              <IconLogOut size={13} />
              <span>
                {flight.pending
                  ? vi
                    ? 'Đang đăng xuất...'
                    : 'Signing out...'
                  : confirmAction?.kind === 'all'
                    ? vi
                      ? 'Đăng xuất tất cả'
                      : 'Sign out everywhere'
                    : confirmAction?.kind === 'others'
                      ? vi
                        ? `Đăng xuất ${otherEntries.length} thiết bị khác`
                        : `Sign out ${otherEntries.length} other`
                      : vi
                        ? 'Đăng xuất phiên này'
                        : 'Sign out this device'}
              </span>
            </button>
          </>
        }
      >
        <div className="ses-modal-warn">
          <IconAlertTriangle size={16} />
          <span>
            {confirmAction?.kind === 'all' &&
              (vi
                ? 'Thao tác này sẽ đóng phiên đăng nhập trên mọi thiết bị — bao gồm cả trình duyệt hiện tại — và ngắt phiên SSO tập trung trên các ứng dụng đã kết nối.'
                : 'This ends your portal session on every device — including this browser — and revokes central SSO sessions across connected applications.')}
            {confirmAction?.kind === 'others' &&
              (vi
                ? `Hệ thống sẽ đăng xuất ${otherEntries.length} thiết bị khác đang hiển thị và thu hồi phiên SSO gắn với các trình duyệt đó. Trình duyệt hiện tại của bạn vẫn giữ nguyên đăng nhập.`
                : `This signs out ${otherEntries.length} other listed ${otherEntries.length === 1 ? 'device' : 'devices'} and revokes SSO grants tied to those browsers. This browser will stay signed in.`)}
            {confirmAction?.kind === 'current' &&
              (vi
                ? 'Bạn sắp kết thúc phiên đăng nhập trên chính trình duyệt đang sử dụng và sẽ được chuyển về màn hình đã đăng xuất.'
                : 'You are about to end your active session on this browser and will be redirected to the signed-out screen.')}
          </span>
        </div>
        <p className="page-desc">
          {vi
            ? 'Bạn luôn có thể đăng nhập lại bất kỳ lúc nào bằng tài khoản KWork của mình.'
            : 'You can sign back in at any time using your KWork account credentials.'}
        </p>
      </ModalDialog>
    </>
  )
}
