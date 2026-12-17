import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconAlertTriangle,
  IconCheck,
  IconCopy,
  IconKeyRound,
  IconLock,
  IconRefreshCw,
  IconSend,
  IconShieldCheck,
  IconTerminal,
  IconUsers,
} from '@/shared/ui/Icons.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatAuditMetadata,
  formatRelativeTime,
  formatUtcTimestamp,
} from '@/shared/utils/format.ts'
import {
  bootstrapSuperAdmin,
  getTelegramAdminConfig,
  rotateTelegramWebhookSecret,
  saveTelegramAdminConfig,
  sendTelegramTestMessage,
  verifyTelegramBotToken,
  type TelegramAdminViewResponse,
  type TelegramAlertsConfig,
} from '../api/telegram.api.ts'

type TelegramTab = 'config' | 'commands' | 'activity'

function parseChatIds(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean))]
}

export function AdminTelegramPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const flight = useSingleFlight()
  const { refresh: refreshSession } = useSession()

  const [tab, setTab] = useState<TelegramTab>('config')
  const [view, setView] = useState<TelegramAdminViewResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [copiedKey, setCopiedKey] = useState<string | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger' | 'warning'
    message: string
    requestId?: string
  } | null>(null)

  // Form states
  const [enabled, setEnabled] = useState(false)
  const [mode, setMode] = useState<'polling' | 'webhook'>('polling')
  const [botTokenInput, setBotTokenInput] = useState('')
  const [superAdminUserId, setSuperAdminUserId] = useState('')
  const [chatIdsText, setChatIdsText] = useState('')
  const [alerts, setAlerts] = useState<TelegramAlertsConfig>({
    enabled: true,
    authFailures: true,
    recoveryRequests: true,
    adminChanges: true,
    mcpEvents: true,
  })
  const [verifiedPreview, setVerifiedPreview] = useState<{
    id: string
    username: string
    firstName: string
  } | null>(null)
  const [testChatId, setTestChatId] = useState('')

  const hydrateForm = useCallback((data: TelegramAdminViewResponse) => {
    if (!data.config) return
    setEnabled(data.config.enabled)
    setMode(data.config.mode)
    setSuperAdminUserId(data.config.superAdminUserId)
    setChatIdsText(data.config.allowedChatIds.join('\n'))
    setAlerts(data.config.alerts)
  }, [])

  const loadConfig = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (silent) setRefreshing(true)
      else setLoading(true)
      setStepUpState(null)
      try {
        const res = await getTelegramAdminConfig(signal)
        setView(res)
        hydrateForm(res)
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
        if (!signal?.aborted) {
          setLoading(false)
          setRefreshing(false)
        }
      }
    },
    [hydrateForm, locale],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadConfig(controller.signal)
    return () => controller.abort()
  }, [loadConfig])

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000)
    } catch {
      setCopiedKey(null)
    }
  }

  const handleError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleBootstrapSuperAdmin = async () => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await bootstrapSuperAdmin()
        await refreshSession()
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã kích hoạt quyền Quản trị tối cao (super_admin) cho tài khoản của bạn! Bạn hiện có toàn quyền quản trị K-SSO và Telegram Bot.'
            : 'Super Admin role activated for your account! You now hold full K-SSO & Telegram Bot privileges.',
        })
        await loadConfig(undefined, true)
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleVerifyToken = async () => {
    const raw = botTokenInput.trim()
    if (!raw) {
      setBanner({
        tone: 'warning',
        message: vi ? 'Hãy nhập Bot Token từ @BotFather trước khi kiểm tra.' : 'Enter a Bot Token from @BotFather first.',
      })
      return
    }
    setBanner(null)
    setVerifiedPreview(null)
    await flight.run(async () => {
      try {
        const bot = await verifyTelegramBotToken(raw)
        setVerifiedPreview(bot)
        setBanner({
          tone: 'success',
          message: vi
            ? `Kết nối thành công tới bot "${bot.firstName}" (@${bot.username}, ID: ${bot.id}). Bấm "Lưu cấu hình" để kích hoạt.`
            : `Verified bot "${bot.firstName}" (@${bot.username}, ID: ${bot.id}). Save configuration to activate.`,
        })
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleSave = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBanner(null)
    setStepUpState(null)

    const chatIds = parseChatIds(chatIdsText)
    const invalidId = chatIds.find((id) => !/^-?\d{3,20}$/.test(id))
    if (invalidId) {
      setBanner({
        tone: 'danger',
        message: vi
          ? `Telegram Chat ID "${invalidId}" không hợp lệ (chỉ gồm chữ số, VD: 123456789 hoặc -100...).`
          : `Invalid Telegram Chat ID "${invalidId}" (numeric IDs only).`,
      })
      return
    }

    await flight.run(async () => {
      try {
        const updated = await saveTelegramAdminConfig({
          enabled,
          mode,
          ...(botTokenInput.trim() ? { botToken: botTokenInput.trim() } : {}),
          ...(superAdminUserId ? { superAdminUserId } : {}),
          allowedChatIds: chatIds,
          alerts,
        })
        setView(updated)
        hydrateForm(updated)
        setBotTokenInput('')
        setVerifiedPreview(null)
        setBanner({
          tone: 'success',
          message: enabled
            ? vi
              ? `Đã lưu và kích hoạt Telegram Super Admin Bot ở chế độ ${mode === 'polling' ? 'Long Polling' : 'Webhook'}. Hãy mở Telegram và gửi /start cho bot!`
              : `Saved and activated Telegram Super Admin Bot in ${mode} mode. Send /start to your bot in Telegram!`
            : vi
              ? 'Đã lưu cấu hình Telegram Bot (hiện đang ở trạng thái tạm tắt).'
              : 'Saved Telegram Bot configuration (currently disabled).',
        })
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleSendTest = async () => {
    setBanner(null)
    setStepUpState(null)
    const target = testChatId.trim() || undefined
    if (target && !/^-?\d{3,20}$/.test(target)) {
      setBanner({
        tone: 'danger',
        message: vi ? 'Chat ID kiểm thử phải là số hợp lệ.' : 'Test Chat ID must be numeric.',
      })
      return
    }
    await flight.run(async () => {
      try {
        const res = await sendTelegramTestMessage(target)
        setBanner({
          tone: res.errors.length > 0 ? 'warning' : 'success',
          message: vi
            ? `Đã gửi tin nhắn thử tới ${res.delivered}/${res.total} Telegram Chat.${res.errors.length ? ` Lỗi: ${res.errors.join('; ')}` : ''}`
            : `Delivered test message to ${res.delivered}/${res.total} Telegram chat(s).${res.errors.length ? ` Errors: ${res.errors.join('; ')}` : ''}`,
        })
        await loadConfig(undefined, true)
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleRotateSecret = async () => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await rotateTelegramWebhookSecret()
        setBanner({
          tone: 'success',
          message: vi
            ? 'Đã xoay khóa bí mật X-Telegram-Bot-Api-Secret-Token mới thành công.'
            : 'Rotated X-Telegram-Bot-Api-Secret-Token successfully.',
        })
        await loadConfig(undefined, true)
      } catch (err) {
        handleError(err)
      }
    })
  }

  const modeOptions = useMemo(
    () => [
      {
        value: 'polling',
        label: vi ? 'Long Polling (Khuyên dùng · Chạy ngay trên localhost)' : 'Long Polling (Recommended · Works on localhost)',
        description: vi ? 'K-SSO chủ động nhận lệnh từ Telegram, không cần HTTPS công khai hay ngrok' : 'Outbound polling to Telegram API; no public HTTPS domain required',
      },
      {
        value: 'webhook',
        label: vi ? 'Webhook HTTPS (Production)' : 'HTTPS Webhook (Production)',
        description: vi ? 'Telegram đẩy cập nhật trực tiếp kèm X-Telegram-Bot-Api-Secret-Token' : 'Telegram pushes updates directly with secret header verification',
      },
    ],
    [vi],
  )

  const superAdminOptions = useMemo(
    () =>
      (view?.superAdminStatus.superAdmins ?? []).map((sa) => ({
        value: sa.id,
        label: sa.name,
        description: sa.email,
      })),
    [view?.superAdminStatus.superAdmins],
  )

  const cfg = view?.config
  const isSuper = view?.superAdminStatus.isSuperAdmin ?? false
  const canBootstrap = view?.superAdminStatus.canBootstrap ?? false

  return (
    <>
      {/* Hero Banner */}
      <section className="ov-hero" aria-label={vi ? 'Telegram Super Admin Bot' : 'Telegram Super Admin Bot'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconSend size={22} />
            </span>
            <span className="ov-hero-presence" aria-hidden="true" />
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              Super Admin Control · Telegram Bot Engine · Long Polling &amp; Webhook
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Telegram Super Admin Bot' : 'Telegram Super Admin Bot'}
            </h1>
            <div className="ov-hero-meta">
              {cfg ? (
                <span
                  className={
                    cfg.enabled && (cfg.mode === 'webhook' || cfg.pollingActive)
                      ? 'badge badge--success'
                      : cfg.enabled
                        ? 'badge badge--warning'
                        : 'badge'
                  }
                >
                  <IconShieldCheck size={12} />
                  <span>
                    {cfg.enabled
                      ? cfg.mode === 'polling'
                        ? cfg.pollingActive
                          ? vi
                            ? 'Đang chạy · Long Polling'
                            : 'Online · Long Polling'
                          : vi
                            ? 'Đang kết nối Polling...'
                            : 'Starting Polling...'
                        : vi
                          ? 'Đang chạy · Webhook HTTPS'
                          : 'Online · Webhook'
                      : vi
                        ? 'Đang tắt'
                        : 'Disabled'}
                  </span>
                </span>
              ) : (
                <span className="badge badge--warning">
                  <IconLock size={12} />
                  <span>{vi ? 'Yêu cầu quyền Super Admin' : 'Super Admin required'}</span>
                </span>
              )}
              {cfg?.botUsername && (
                <span className="ov-meta-pill mono">
                  <span>@{cfg.botUsername}</span>
                </span>
              )}
              {cfg?.superAdminEmail && (
                <span className="ov-meta-pill">
                  <span>
                    {vi ? 'Danh tính bot:' : 'Bound Super Admin:'} {cfg.superAdminEmail}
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
            disabled={loading || refreshing}
            onClick={() => void loadConfig(undefined, true)}
          >
            <IconRefreshCw size={14} />
            <span>
              {refreshing ? (vi ? 'Đang làm mới...' : 'Refreshing...') : vi ? 'Làm mới' : 'Refresh'}
            </span>
          </button>
          {isSuper && cfg?.hasBotToken && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={flight.pending}
              onClick={() => void handleSendTest()}
            >
              <IconSend size={13} />
              <span>{vi ? 'Gửi tin thử Telegram' : 'Send test ping'}</span>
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

      {loading ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải trạng thái Super Admin & Telegram Bot...' : 'Loading Super Admin & Telegram Bot...'}
          </div>
        </div>
      ) : !isSuper ? (
        <section className="panel ov-card ov-card--full">
          <div className="panel-header">
            <div className="ov-card-head">
              <span className="ov-card-icon">
                <IconShieldCheck size={17} />
              </span>
              <div>
                <h2 className="panel-title">
                  {canBootstrap
                    ? vi
                      ? 'Kích hoạt vai trò Quản trị tối cao (Super Admin) đầu tiên'
                      : 'Activate the first Super Admin role'
                    : vi
                      ? 'Khu vực dành riêng cho Quản trị tối cao (Super Admin)'
                      : 'Super Admin access required'}
                </h2>
                <p className="panel-subtitle">
                  {canBootstrap
                    ? vi
                      ? 'Hệ thống hiện chưa có tài khoản super_admin nào. Với tư cách security_admin hiện tại, bạn có thể nhận quyền Quản trị tối cao ngay để thiết lập Telegram Bot toàn quyền.'
                      : 'No super_admin exists yet. As an active security_admin, you can bootstrap yourself as the initial Super Admin to configure the Telegram Bot.'
                    : vi
                      ? 'Chỉ tài khoản mang vai trò Quản trị tối cao (super_admin) mới được cấu hình Telegram Bot toàn quyền hoặc gán thêm Super Admin.'
                      : 'Only accounts holding the super_admin role may configure the Telegram Super Admin Bot or assign additional Super Admins.'}
                </p>
              </div>
            </div>
          </div>
          <div className="panel-body form-stack">
            <div className="tg-perm-grid">
              <div className="tg-perm-item">
                <strong>{vi ? 'Toàn quyền IAM & RBAC' : 'Full IAM & RBAC'}</strong>
                <span className="hint">
                  {vi
                    ? 'Quản lý toàn bộ thành viên, vai trò (kể cả super_admin), lời mời, phiên, ứng dụng OIDC, MCP và nhật ký kiểm toán.'
                    : 'Manage all users, roles (including super_admin), invitations, sessions, OIDC apps, MCP, and audit logs.'}
                </span>
              </div>
              <div className="tg-perm-item">
                <strong>{vi ? 'Điều khiển trực tiếp qua Telegram Bot' : 'Direct Telegram Bot Control'}</strong>
                <span className="hint">
                  {vi
                    ? '17 lệnh slash + nút bấm Inline Keyboard điều khiển hệ thống từ điện thoại, khóa chặt theo Chat ID whitelist.'
                    : '17 slash commands + Inline Keyboards to operate K-SSO from Telegram, strictly locked to whitelisted Chat IDs.'}
                </span>
              </div>
              <div className="tg-perm-item">
                <strong>{vi ? 'Phê duyệt khẩn cấp 2FA & Chống khóa' : 'Emergency 2FA Override & Anti-Lockout'}</strong>
                <span className="hint">
                  {vi
                    ? 'Có quyền hoàn tất khôi phục 2FA khẩn cấp không cần chờ 24h và không thể bị quản trị cấp thấp hơn tạm khóa.'
                    : 'Emergency 2FA recovery completion without 24h hold, plus protection against suspension by lower admins.'}
                </span>
              </div>
            </div>

            {canBootstrap ? (
              <div className="btn-group">
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={flight.pending}
                  onClick={() => void handleBootstrapSuperAdmin()}
                >
                  <IconShieldCheck size={15} />
                  <span>
                    {flight.pending
                      ? vi
                        ? 'Đang kích hoạt Super Admin...'
                        : 'Activating Super Admin...'
                      : vi
                        ? 'Kích hoạt quyền Super Admin tối cao cho tôi'
                        : 'Claim initial Super Admin role'}
                  </span>
                </button>
              </div>
            ) : (
              view &&
              view.superAdminStatus.superAdmins.length > 0 && (
                <div className="ses-modal-warn">
                  <IconAlertTriangle size={16} />
                  <span>
                    {vi ? 'Các Super Admin hiện tại: ' : 'Current Super Admins: '}
                    {view.superAdminStatus.superAdmins.map((sa) => `${sa.name} (${sa.email})`).join(', ')}
                  </span>
                </div>
              )
            )}
          </div>
        </section>
      ) : (
        view &&
        cfg && (
          <>
            {/* 4 Live KPI Bento Cards */}
            <section className="ov-kpi-grid" aria-label={vi ? 'Chỉ số Telegram Bot' : 'Telegram Bot metrics'}>
              <article className="ov-kpi-card">
                <div className="ov-kpi-top">
                  <span className="ov-kpi-icon-box">
                    <IconSend size={17} />
                  </span>
                  <span className={cfg.enabled ? 'badge badge--success' : 'badge'}>
                    {cfg.mode.toUpperCase()}
                  </span>
                </div>
                <div className="ov-kpi-body">
                  <span className="ov-kpi-label">{vi ? 'Trạng thái Bot' : 'Bot status'}</span>
                  <span className="ov-kpi-value">
                    {cfg.enabled ? (vi ? 'Online' : 'Online') : vi ? 'Tạm tắt' : 'Paused'}
                  </span>
                </div>
                <div className="ov-kpi-foot">
                  <span className="ov-kpi-foot-copy">
                    {cfg.lastConnectedAt
                      ? `${vi ? 'Kết nối' : 'Connected'} ${formatRelativeTime(cfg.lastConnectedAt, locale)}`
                      : vi
                        ? 'Chưa kết nối lần nào'
                        : 'Not connected yet'}
                  </span>
                </div>
              </article>

              <article className="ov-kpi-card">
                <div className="ov-kpi-top">
                  <span className="ov-kpi-icon-box">
                    <IconUsers size={17} />
                  </span>
                  <span className="badge">Whitelist</span>
                </div>
                <div className="ov-kpi-body">
                  <span className="ov-kpi-label">{vi ? 'Chat ID được phép' : 'Allowed Chat IDs'}</span>
                  <span className="ov-kpi-value">{cfg.allowedChatIds.length}</span>
                </div>
                <div className="ov-kpi-foot">
                  <span className="ov-kpi-foot-copy">
                    {cfg.superAdminEmail ?? (vi ? 'Chưa gán tài khoản' : 'Unbound')}
                  </span>
                </div>
              </article>

              <article className="ov-kpi-card">
                <div className="ov-kpi-top">
                  <span className="ov-kpi-icon-box">
                    <IconTerminal size={17} />
                  </span>
                  <span className="badge mono">{view.commands.length} cmds</span>
                </div>
                <div className="ov-kpi-body">
                  <span className="ov-kpi-label">{vi ? 'Lệnh đã xử lý' : 'Commands handled'}</span>
                  <span className="ov-kpi-value">{cfg.commandsHandled}</span>
                </div>
                <div className="ov-kpi-foot">
                  <span className="ov-kpi-foot-copy">
                    {vi ? 'Ghi nhận đầy đủ vào Audit Log' : 'Every command is audit-logged'}
                  </span>
                </div>
              </article>

              <article className="ov-kpi-card">
                <div className="ov-kpi-top">
                  <span className="ov-kpi-icon-box">
                    <IconActivity size={17} />
                  </span>
                  <span className={cfg.alerts.enabled ? 'badge badge--success' : 'badge'}>
                    {cfg.alerts.enabled ? (vi ? 'Realtime' : 'Realtime') : vi ? 'Tắt' : 'Off'}
                  </span>
                </div>
                <div className="ov-kpi-body">
                  <span className="ov-kpi-label">{vi ? 'Cảnh báo đã đẩy' : 'Alerts dispatched'}</span>
                  <span className="ov-kpi-value">{cfg.alertsSent}</span>
                </div>
                <div className="ov-kpi-foot">
                  <span className="ov-kpi-foot-copy">
                    {vi ? 'Tự động báo sự cố bảo mật 24/7' : 'Automatic 24/7 security push'}
                  </span>
                </div>
              </article>
            </section>

            {cfg.lastError && (
              <Alert
                tone="warning"
                message={`${vi ? 'Lỗi kết nối Telegram gần nhất: ' : 'Latest Telegram runtime error: '}${cfg.lastError}`}
              />
            )}

            {/* 3-Tab Navigation */}
            <div className="apd-tabs" role="tablist" aria-label="Telegram Super Admin tabs">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'config'}
                className={tab === 'config' ? 'apd-tab apd-tab--active' : 'apd-tab'}
                onClick={() => setTab('config')}
              >
                <IconKeyRound size={14} />
                <span>{vi ? 'Cấu hình Bot & Cảnh báo' : 'Bot & alerts config'}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'commands'}
                className={tab === 'commands' ? 'apd-tab apd-tab--active' : 'apd-tab'}
                onClick={() => setTab('commands')}
              >
                <IconTerminal size={14} />
                <span>{vi ? 'Lệnh Super Admin' : 'Bot commands'}</span>
                <span className="apd-tab-count">{view.commands.length}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'activity'}
                className={tab === 'activity' ? 'apd-tab apd-tab--active' : 'apd-tab'}
                onClick={() => setTab('activity')}
              >
                <IconActivity size={14} />
                <span>{vi ? 'Nhật ký Bot' : 'Bot audit'}</span>
                <span className="apd-tab-count">{view.recentActivity.length}</span>
              </button>
            </div>

            {/* TAB 1: Configuration */}
            {tab === 'config' && (
              <form className="db-grid-2 mcp-clients-grid" onSubmit={handleSave}>
                {/* Left Card: Bot Credentials, Transport, Whitelist */}
                <section className="panel ov-card mcp-client-card">
                  <div className="panel-header">
                    <div className="ov-card-head">
                      <span className="ov-card-icon">
                        <IconKeyRound size={16} />
                      </span>
                      <div>
                        <h2 className="panel-title">
                          {vi ? 'Kết nối Bot & Danh sách Chat ID' : 'Bot credentials & whitelist'}
                        </h2>
                        <p className="panel-subtitle">
                          {vi
                            ? 'Bot Token được mã hóa AES-GCM bằng Keyring K-SSO trước khi lưu DB.'
                            : 'Bot Token is AES-GCM encrypted via K-SSO Keyring at rest.'}
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="panel-body form-stack">
                    <label
                      className={
                        enabled ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'
                      }
                    >
                      <input
                        type="checkbox"
                        checked={enabled}
                        disabled={flight.pending}
                        onChange={(e) => setEnabled(e.target.checked)}
                      />
                      <span className="mcp-scope-copy">
                        <span className="mcp-scope-title">
                          <span>
                            {vi ? 'Kích hoạt Telegram Super Admin Bot' : 'Enable Telegram Super Admin Bot'}
                          </span>
                          <span className={enabled ? 'dt-pill dt-pill--success' : 'dt-pill dt-pill--muted'}>
                            {enabled ? (vi ? 'Bật' : 'On') : vi ? 'Tắt' : 'Off'}
                          </span>
                        </span>
                        <span className="mcp-scope-desc">
                          {vi
                            ? 'Cho phép K-SSO lắng nghe lệnh Super Admin và gửi cảnh báo realtime qua bot của bạn.'
                            : 'Allow K-SSO to receive Super Admin commands and push realtime alerts.'}
                        </span>
                      </span>
                    </label>

                    <div className="field">
                      <div className="field-row">
                        <label className="label" htmlFor="tg-bot-token">
                          {vi ? 'Telegram Bot Token (@BotFather)' : 'Telegram Bot Token (@BotFather)'}
                        </label>
                        {cfg.botTokenMask && (
                          <span className="badge mono">
                            {vi ? 'Đã lưu: ' : 'Saved: '}
                            {cfg.botTokenMask}
                          </span>
                        )}
                      </div>
                      <div className="tg-token-row">
                        <div className="field-box w-full">
                          <span className="field-box-icon">
                            <IconLock size={14} />
                          </span>
                          <input
                            id="tg-bot-token"
                            type="password"
                            className="field-box-input mono"
                            value={botTokenInput}
                            disabled={flight.pending}
                            autoComplete="new-password"
                            placeholder={
                              cfg.hasBotToken
                                ? vi
                                  ? 'Để trống để giữ nguyên token hiện tại...'
                                  : 'Leave blank to keep existing token...'
                                : '123456789:AAHxxxxxxxxxxxxxxxxxxxxxxxxxxxxx'
                            }
                            onChange={(e) => setBotTokenInput(e.target.value)}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending || !botTokenInput.trim()}
                          onClick={() => void handleVerifyToken()}
                        >
                          <IconCheck size={13} />
                          <span>{vi ? 'Kiểm tra' : 'Verify'}</span>
                        </button>
                      </div>
                      {verifiedPreview && (
                        <span className="hint">
                          {vi ? 'Bot xác thực: ' : 'Verified bot: '}
                          <strong>{verifiedPreview.firstName}</strong> (@{verifiedPreview.username})
                        </span>
                      )}
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="tg-mode">
                        {vi ? 'Chế độ nhận tin nhắn' : 'Transport mode'}
                      </label>
                      <SelectField
                        id="tg-mode"
                        value={mode}
                        options={modeOptions}
                        disabled={flight.pending}
                        onChange={(val) => setMode(val as 'polling' | 'webhook')}
                      />
                    </div>

                    {mode === 'webhook' && (
                      <div className="mcp-ep-item">
                        <div className="mcp-ep-head">
                          <span className="mcp-ep-label">Telegram Webhook URL</span>
                          <div className="btn-group">
                            <button
                              type="button"
                              className="ov-copy-mini"
                              onClick={() => void handleCopy('tg-webhook', view.webhookUrl)}
                            >
                              {copiedKey === 'tg-webhook' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                              <span>{copiedKey === 'tg-webhook' ? t('copied') : t('copy')}</span>
                            </button>
                            {cfg.hasWebhookSecret && (
                              <button
                                type="button"
                                className="ov-copy-mini"
                                disabled={flight.pending}
                                onClick={() => void handleRotateSecret()}
                              >
                                <IconRefreshCw size={11} />
                                <span>{vi ? 'Xoay secret' : 'Rotate secret'}</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <code className="mcp-ep-value mono">{view.webhookUrl}</code>
                        {!view.httpsOriginReady && (
                          <span className="hint">
                            {vi
                              ? '⚠️ KSSO_PUBLIC_ORIGIN hiện đang là localhost HTTP — Telegram chỉ chấp nhận Webhook HTTPS công khai. Hãy chọn Long Polling khi chạy local.'
                              : '⚠️ KSSO_PUBLIC_ORIGIN is local HTTP — Telegram requires public HTTPS for webhooks. Use Long Polling locally.'}
                          </span>
                        )}
                      </div>
                    )}

                    <div className="field">
                      <label className="label" htmlFor="tg-super-admin">
                        {vi ? 'Tài khoản Super Admin gắn với Bot' : 'Bound K-SSO Super Admin'}
                      </label>
                      <SelectField
                        id="tg-super-admin"
                        value={superAdminUserId}
                        options={superAdminOptions}
                        disabled={flight.pending}
                        onChange={setSuperAdminUserId}
                      />
                      <span className="hint">
                        {vi
                          ? 'Mọi lệnh thực thi từ Telegram sẽ chạy với toàn quyền của tài khoản Super Admin này và ghi rõ Actor trong Audit Log.'
                          : 'All Telegram commands execute as this Super Admin and record it as the Audit Log actor.'}
                      </span>
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="tg-chat-ids">
                        {vi ? 'Whitelist Telegram Chat ID được phép (mỗi dòng 1 ID)' : 'Allowed Super Admin Chat IDs (one per line)'}
                      </label>
                      <textarea
                        id="tg-chat-ids"
                        className="mcp-code-input"
                        value={chatIdsText}
                        disabled={flight.pending}
                        placeholder={'123456789\n-1001987654321'}
                        onChange={(e) => setChatIdsText(e.target.value)}
                      />
                      <span className="hint">
                        {vi
                          ? 'Mẹo lấy Chat ID nhanh: bật Bot rồi gửi tin /start cho bot từ Telegram của bạn — bot sẽ trả lại đúng Chat ID để bạn dán vào đây.'
                          : 'Quick tip: enable the bot and send /start from Telegram — the bot replies with your exact Chat ID to paste here.'}
                      </span>
                    </div>

                    <div className="btn-group justify-end">
                      <button type="submit" className="btn btn--primary" disabled={flight.pending}>
                        <IconShieldCheck size={14} />
                        <span>
                          {flight.pending
                            ? vi
                              ? 'Đang lưu & kết nối...'
                              : 'Saving...'
                            : vi
                              ? 'Lưu & áp dụng cấu hình Bot'
                              : 'Save & apply Bot config'}
                        </span>
                      </button>
                    </div>
                  </div>
                </section>

                {/* Right Card: Realtime Alerts & Quick Test */}
                <section className="panel ov-card mcp-client-card">
                  <div className="panel-header">
                    <div className="ov-card-head">
                      <span className="ov-card-icon">
                        <IconActivity size={16} />
                      </span>
                      <div>
                        <h2 className="panel-title">
                          {vi ? 'Cảnh báo bảo mật Realtime & Kiểm thử' : 'Realtime alerts & live test'}
                        </h2>
                        <p className="panel-subtitle">
                          {vi
                            ? 'Tự động đẩy thông báo ngay khi phát sinh sự cố bảo mật quan trọng.'
                            : 'Automatically push security notifications the moment critical events commit.'}
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="panel-body form-stack">
                    {(
                      [
                        {
                          key: 'enabled',
                          titleVi: 'Bật đẩy cảnh báo realtime về Telegram',
                          titleEn: 'Enable realtime Telegram alerts',
                          descVi: 'Công tắc tổng cho mọi thông báo bảo mật tự động.',
                          descEn: 'Master switch for all automated security notifications.',
                        },
                        {
                          key: 'authFailures',
                          titleVi: 'Đăng nhập & 2FA thất bại',
                          titleEn: 'Failed sign-ins & 2FA attempts',
                          descVi: 'Cảnh báo sai mật khẩu, sai mã OTP hoặc mã khôi phục.',
                          descEn: 'Alert on password, TOTP, recovery, or Google auth failures.',
                        },
                        {
                          key: 'recoveryRequests',
                          titleVi: 'Yêu cầu khôi phục 2FA (kèm nút mở nhanh)',
                          titleEn: '2FA recovery requests (with quick-action button)',
                          descVi: 'Báo ngay khi có yêu cầu khôi phục 2FA mới hoặc hoàn tất khẩn cấp.',
                          descEn: 'Notify immediately on new 2FA recovery requests or emergency completions.',
                        },
                        {
                          key: 'adminChanges',
                          titleVi: 'Thay đổi quản trị, vai trò & OIDC',
                          titleEn: 'Admin, role & OIDC client changes',
                          descVi: 'Tạm khóa tài khoản, đổi vai trò RBAC, tắt app OIDC, truy cập bot trái phép.',
                          descEn: 'Account suspension, role changes, disabled clients, unauthorized bot access.',
                        },
                        {
                          key: 'mcpEvents',
                          titleVi: 'Vòng đời MCP Token & OAuth',
                          titleEn: 'MCP tokens & OAuth grants',
                          descVi: 'Báo khi có người cấp/thu hồi MCP Token hoặc ủy quyền AI Client OAuth.',
                          descEn: 'Notify when MCP tokens are issued/revoked or OAuth clients authorize.',
                        },
                      ] as const
                    ).map((item) => {
                      const checked = alerts[item.key]
                      return (
                        <label
                          key={item.key}
                          className={
                            checked ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'
                          }
                        >
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={flight.pending || (item.key !== 'enabled' && !alerts.enabled)}
                            onChange={(e) =>
                              setAlerts((prev) => ({ ...prev, [item.key]: e.target.checked }))
                            }
                          />
                          <span className="mcp-scope-copy">
                            <span className="mcp-scope-title">
                              <span>{vi ? item.titleVi : item.titleEn}</span>
                            </span>
                            <span className="mcp-scope-desc">
                              {vi ? item.descVi : item.descEn}
                            </span>
                          </span>
                        </label>
                      )
                    })}

                    <div className="tg-test-box">
                      <span className="label">
                        {vi ? 'Gửi tin nhắn kiểm thử tới Telegram' : 'Send live test message'}
                      </span>
                      <div className="tg-token-row">
                        <div className="field-box w-full">
                          <span className="field-box-icon">
                            <IconSend size={14} />
                          </span>
                          <input
                            type="text"
                            className="field-box-input mono"
                            value={testChatId}
                            disabled={flight.pending || !cfg.hasBotToken}
                            placeholder={
                              vi
                                ? 'Để trống = gửi tới tất cả Chat ID trong whitelist'
                                : 'Blank = send to all whitelisted Chat IDs'
                            }
                            onChange={(e) => setTestChatId(e.target.value)}
                          />
                        </div>
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending || !cfg.hasBotToken}
                          onClick={() => void handleSendTest()}
                        >
                          <IconSend size={13} />
                          <span>{vi ? 'Gửi thử' : 'Send test'}</span>
                        </button>
                      </div>
                    </div>

                    <div className="ses-modal-warn">
                      <IconShieldCheck size={16} />
                      <span>
                        {vi
                          ? 'Hướng dẫn nhanh: Mở @BotFather → /newbot → dán Bot Token bên trái → bấm Kiểm tra → chọn Long Polling → Lưu. Nhắn /start cho bot để lấy Chat ID và thêm vào Whitelist.'
                          : 'Quickstart: Open @BotFather → /newbot → paste token → Verify → choose Long Polling → Save. Send /start to your bot to get your Chat ID and add it to the Whitelist.'}
                      </span>
                    </div>
                  </div>
                </section>
              </form>
            )}

            {/* TAB 2: 17 Super Admin Commands Reference */}
            {tab === 'commands' && (
              <section className="panel ov-card ov-card--full dt-panel">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconTerminal size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Bộ lệnh Super Admin trên Telegram' : 'Super Admin Telegram commands'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'K-SSO tự động đăng ký menu lệnh (setMyCommands) và nút bấm Inline Keyboard ngay khi bật bot.'
                          : 'Automatically registered with Telegram via setMyCommands along with interactive Inline Keyboards.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="dt-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Cú pháp lệnh' : 'Command usage'}</th>
                        <th>{vi ? 'Chức năng Super Admin' : 'Capability'}</th>
                        <th className="table-right">{vi ? 'Sao chép' : 'Copy'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {view.commands.map((c) => (
                        <tr key={c.command}>
                          <td className="dt-nowrap">
                            <code className="mcp-tool-name">{c.usage}</code>
                          </td>
                          <td>{c.description}</td>
                          <td className="table-right dt-nowrap">
                            <button
                              type="button"
                              className="ov-copy-mini"
                              onClick={() => void handleCopy(`cmd-${c.command}`, c.usage)}
                            >
                              {copiedKey === `cmd-${c.command}` ? (
                                <IconCheck size={11} />
                              ) : (
                                <IconCopy size={11} />
                              )}
                              <span>{copiedKey === `cmd-${c.command}` ? t('copied') : t('copy')}</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            )}

            {/* TAB 3: Bot Activity Log */}
            {tab === 'activity' && (
              <section className="panel ov-card ov-card--full">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconActivity size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Nhật ký hoạt động Telegram Bot' : 'Telegram Bot audit trail'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Ghi nhận bất biến mọi lệnh Super Admin, thay đổi cấu hình và các lượt truy cập trái phép bị chặn.'
                          : 'Immutable trail of Super Admin bot commands, config changes, and blocked unauthorized chats.'}
                      </p>
                    </div>
                  </div>
                </div>
                {view.recentActivity.length === 0 ? (
                  <div className="ov-empty">
                    <span className="ov-empty-emblem" aria-hidden="true">
                      <IconSend size={22} />
                    </span>
                    <h3 className="ov-empty-title">
                      {vi ? 'Chưa có hoạt động Telegram Bot nào' : 'No Telegram Bot activity yet'}
                    </h3>
                    <p className="ov-empty-desc">
                      {vi
                        ? 'Lưu cấu hình bot và gửi lệnh /start trên Telegram để thấy nhật ký cập nhật tại đây.'
                        : 'Save your bot configuration and send /start in Telegram to see live audit events here.'}
                    </p>
                  </div>
                ) : (
                  <div className="table-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                          <th>{vi ? 'Sự kiện' : 'Event'}</th>
                          <th>{vi ? 'Kết quả' : 'Outcome'}</th>
                          <th>{vi ? 'Chi tiết' : 'Metadata'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {view.recentActivity.map((ev) => {
                          const chips = formatAuditMetadata(ev.metadata, locale)
                          const utc = formatUtcTimestamp(ev.at)
                          const [utcDate, utcTime] = utc.split(' ')
                          return (
                            <tr key={ev.eventId}>
                              <td className="dt-num">
                                <div className="dt-time">
                                  <span className="dt-time-main mono">{utcDate}</span>
                                  <span className="dt-time-sub mono">
                                    {utcTime ? `${utcTime} UTC` : ''}
                                  </span>
                                </div>
                              </td>
                              <td>
                                <div className="dt-entity-copy">
                                  <span className="dt-entity-name">
                                    {formatAuditAction(ev.action, locale)}
                                  </span>
                                  <span className="dt-entity-sub mono">{ev.action}</span>
                                </div>
                              </td>
                              <td className="dt-nowrap">
                                <span className="dt-status">
                                  <span
                                    className={
                                      ev.outcome === 'success'
                                        ? 'dt-dot dt-dot--success'
                                        : 'dt-dot dt-dot--danger'
                                    }
                                    aria-hidden="true"
                                  />
                                  <span>
                                    {ev.outcome === 'success'
                                      ? vi
                                        ? 'Thành công'
                                        : 'Success'
                                      : vi
                                        ? 'Bị chặn'
                                        : 'Blocked'}
                                  </span>
                                </span>
                              </td>
                              <td className="dt-nowrap">
                                {chips.length > 0 ? (
                                  <div className="dt-chips" title={chips.join(' · ')}>
                                    <span className="dt-pill dt-pill--muted">{chips[0]}</span>
                                    {chips.length > 1 && (
                                      <span className="dt-pill dt-pill--muted">
                                        +{chips.length - 1}
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <span className="hint">—</span>
                                )}
                              </td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            )}
          </>
        )
      )}
    </>
  )
}
