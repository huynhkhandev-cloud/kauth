import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import '@/shared/styles/chatbot.css'
import {
  getAiAdminDashboard,
  listAiAdminModels,
  saveAiAdminConfig,
  testAiAdminConnection,
  updateAiSubjectControl,
  type AiAdminDashboardResponse,
  type AiQuotasConfig,
} from '@/features/ai/ai.api.ts'
import {
  errorSummary,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconBan,
  IconCheck,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconGlobe,
  IconKeyRound,
  IconLock,
  IconRefreshCw,
  IconRotateCcw,
  IconSend,
  IconShieldCheck,
  IconSliders,
  IconSparkles,
  IconTerminal,
  IconUsers,
} from '@/shared/ui/Icons.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatRelativeTime, formatUtcTimestamp } from '@/shared/utils/format.ts'

type AiAdminTab = 'config' | 'users' | 'anonymous' | 'logs' | 'kb'
type PeriodKey = 'today' | 'range7d' | 'range30d' | 'allTime'
type LogFilter = 'all' | 'user' | 'anonymous' | 'issues'

const TELEGRAM_AI_COMMANDS = [
  { usage: '/ai', vi: 'Xem trạng thái AI, endpoint, model & token hôm nay', en: 'AI status, endpoint, model & today token summary' },
  { usage: '/ai_stats [today|7d|30d|all]', vi: 'Báo cáo token chi tiết & Top user/khách tiêu thụ', en: 'Detailed token report & top users/guests' },
  { usage: '/ai_on', vi: 'Bật trợ lý AI Chatbot toàn trang', en: 'Enable AI Chatbot globally' },
  { usage: '/ai_off', vi: 'Tắt tạm trợ lý AI Chatbot', en: 'Disable AI Chatbot globally' },
  { usage: '/ai_url <http(s)://.../v1>', vi: 'Đổi OpenAI HTTP/HTTPS /v1 Base URL', en: 'Update OpenAI HTTP/HTTPS /v1 Base URL' },
  { usage: '/ai_model <model>', vi: 'Đổi model AI đang phục vụ', en: 'Switch active AI model' },
  { usage: '/ai_key <api_key|clear>', vi: 'Cập nhật hoặc xóa Bearer API Key (AES-256-GCM)', en: 'Update or clear Bearer API Key (AES-256-GCM)' },
  { usage: '/ai_quota <anon> <user> [global]', vi: 'Đặt hạn mức token/ngày cho khách, user & tổng', en: 'Set daily token quotas for guest, user & global' },
  { usage: '/ai_test', vi: 'Kiểm tra kết nối live tới AI endpoint & đo latency', en: 'Test live AI endpoint connectivity & latency' },
  { usage: '/ai_reset <email|guest_...>', vi: 'Đặt lại hạn mức hôm nay cho 1 user/khách', en: 'Reset today quota for a user or guest' },
  { usage: '/ai_block <email|guest_...>', vi: 'Chặn quyền dùng AI của 1 user/khách', en: 'Block AI access for a user or guest' },
  { usage: '/ai_unblock <email|guest_...>', vi: 'Mở lại quyền dùng AI của 1 user/khách', en: 'Unblock AI access for a user or guest' },
] as const

function fmtNum(n: number): string {
  return n.toLocaleString('en-US')
}

export function AdminAiPage() {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const flight = useSingleFlight()

  const [tab, setTab] = useState<AiAdminTab>('config')
  const [period, setPeriod] = useState<PeriodKey>('today')
  const [logFilter, setLogFilter] = useState<LogFilter>('all')
  const [userSearch, setUserSearch] = useState('')
  const [anonSearch, setAnonSearch] = useState('')

  const [data, setData] = useState<AiAdminDashboardResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger' | 'warning'
    message: string
    requestId?: string
  } | null>(null)

  // Config form state
  const [enabled, setEnabled] = useState(false)
  const [baseUrl, setBaseUrl] = useState('')
  const [apiKeyInput, setApiKeyInput] = useState('')
  const [showApiKey, setShowApiKey] = useState(false)
  const [clearApiKey, setClearApiKey] = useState(false)
  const [model, setModel] = useState('gpt-4o-mini')
  const [availableModels, setAvailableModels] = useState<string[]>([])
  const [temperature, setTemperature] = useState('0.3')
  const [maxTokens, setMaxTokens] = useState('1200')
  const [timeoutMs, setTimeoutMs] = useState('45000')
  const [customInstructions, setCustomInstructions] = useState('')
  const [quotas, setQuotas] = useState<AiQuotasConfig>({
    anonymousDailyTokens: 0,
    anonymousDailyRequests: 0,
    userDailyTokens: 0,
    userDailyRequests: 0,
    globalDailyTokens: 0,
    adminExempt: true,
  })

  // Inline custom daily token editor
  const [editingSubjectKey, setEditingSubjectKey] = useState<string | null>(null)
  const [editingLimitValue, setEditingLimitValue] = useState('')
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  const hydrateForm = useCallback((res: AiAdminDashboardResponse) => {
    const c = res.config
    setEnabled(c.enabled)
    setBaseUrl(c.baseUrl)
    setModel(c.model)
    setTemperature(String(c.temperature))
    setMaxTokens(String(c.maxTokens))
    setTimeoutMs(String(c.timeoutMs))
    setCustomInstructions(c.customInstructions)
    setQuotas(c.quotas)
    setClearApiKey(false)
  }, [])

  const loadDashboard = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (silent) setRefreshing(true)
      else setLoading(true)
      setStepUpState(null)
      try {
        const res = await getAiAdminDashboard(signal)
        setData(res)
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
    void loadDashboard(controller.signal)
    return () => controller.abort()
  }, [loadDashboard])

  const handleError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', message: info.message, requestId: info.requestId })
  }

  const handleSaveConfig = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const updated = await saveAiAdminConfig({
          enabled,
          baseUrl: baseUrl.trim(),
          ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
          ...(clearApiKey ? { clearApiKey: true } : {}),
          model: model.trim() || 'gpt-4o-mini',
          temperature: Number(temperature) || 0.3,
          maxTokens: Number(maxTokens) || 1200,
          timeoutMs: Number(timeoutMs) || 45000,
          customInstructions,
          quotas,
        })
        setData(updated)
        hydrateForm(updated)
        setApiKeyInput('')
        setBanner({
          tone: 'success',
          message: enabled
            ? vi
              ? `Đã lưu & kích hoạt Trợ lý AI (${updated.config.model}). Chatbot đã sẵn sàng trên trang chủ và toàn bộ các tab.`
              : `Saved & enabled AI Assistant (${updated.config.model}).`
            : vi
              ? 'Đã lưu cấu hình AI (hiện đang ở trạng thái tạm tắt).'
              : 'Saved AI configuration (currently disabled).',
        })
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleTestConnection = async () => {
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const res = await testAiAdminConnection({
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
          ...(model.trim() ? { model: model.trim() } : {}),
        })
        if (res.ok) {
          setBanner({
            tone: 'success',
            message: vi
              ? `Kết nối thành công tới model "${res.model}" (${res.latencyMs}ms · ${res.promptTokens} in / ${res.completionTokens} out). Phản hồi: "${res.replyPreview}"`
              : `Connected to "${res.model}" (${res.latencyMs}ms · ${res.promptTokens} in / ${res.completionTokens} out). Reply: "${res.replyPreview}"`,
          })
        } else {
          setBanner({
            tone: 'danger',
            message: vi
              ? `Kiểm tra kết nối thất bại (${res.model}): ${res.error ?? 'Unknown error'}`
              : `Connection test failed (${res.model}): ${res.error ?? 'Unknown error'}`,
          })
        }
        await loadDashboard(undefined, true)
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleFetchModels = async () => {
    setBanner(null)
    await flight.run(async () => {
      try {
        const res = await listAiAdminModels({
          ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
          ...(apiKeyInput.trim() ? { apiKey: apiKeyInput.trim() } : {}),
        })
        setAvailableModels(res.models)
        setBanner({
          tone: res.models.length > 0 ? 'success' : 'warning',
          message:
            res.models.length > 0
              ? vi
                ? `Đã tải ${res.models.length} model từ endpoint /models. Nhấn chọn model bên dưới để điền nhanh.`
                : `Loaded ${res.models.length} models from /models. Click any chip below to select.`
              : vi
                ? 'Endpoint /models không trả về model nào — bạn vẫn có thể tự nhập tên model thủ công.'
                : 'No models returned by /models — enter a model name manually.',
        })
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleSubjectAction = async (payload: {
    actorKey: string
    actorType: 'anonymous' | 'user'
    blocked?: boolean
    customDailyTokens?: number | null
    resetTodayQuota?: boolean
    successMsg: string
  }) => {
    setBanner(null)
    await flight.run(async () => {
      try {
        await updateAiSubjectControl({
          actorKey: payload.actorKey,
          actorType: payload.actorType,
          blocked: payload.blocked,
          customDailyTokens: payload.customDailyTokens,
          resetTodayQuota: payload.resetTodayQuota,
        })
        setEditingSubjectKey(null)
        setBanner({ tone: 'success', message: payload.successMsg })
        await loadDashboard(undefined, true)
      } catch (err) {
        handleError(err)
      }
    })
  }

  const handleCopy = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedCmd(text)
      window.setTimeout(() => setCopiedCmd((prev) => (prev === text ? null : prev)), 1800)
    })
  }

  const activeSummary = data?.summary[period]
  const cfg = data?.config
  const canManage = data?.canManage ?? false

  const filteredUsers = useMemo(() => {
    const q = userSearch.trim().toLowerCase()
    const list = data?.users ?? []
    if (!q) return list
    return list.filter(
      (u) => u.name.toLowerCase().includes(q) || u.email.toLowerCase().includes(q),
    )
  }, [data?.users, userSearch])

  const filteredAnon = useMemo(() => {
    const q = anonSearch.trim().toLowerCase()
    const list = data?.anonymous ?? []
    if (!q) return list
    return list.filter(
      (a) => a.visitorLabel.toLowerCase().includes(q) || a.actorKey.toLowerCase().includes(q),
    )
  }, [data?.anonymous, anonSearch])

  const filteredLogs = useMemo(() => {
    const list = data?.recentLogs ?? []
    if (logFilter === 'all') return list
    if (logFilter === 'issues') return list.filter((l) => l.status !== 'ok')
    return list.filter((l) => l.actorType === logFilter)
  }, [data?.recentLogs, logFilter])

  const maxChartTokens = useMemo(() => {
    const series = data?.dailySeries ?? []
    return Math.max(1, ...series.map((d) => d.totalTokens))
  }, [data?.dailySeries])

  const budgetPct = useMemo(() => {
    if (!data || data.config.quotas.globalDailyTokens <= 0) return 0
    return Math.min(
      100,
      Math.round((data.summary.today.totalTokens / data.config.quotas.globalDailyTokens) * 100),
    )
  }, [data])

  return (
    <>
      {/* Hero Banner */}
      <section className="ov-hero" aria-label={vi ? 'Quản lý AI & Token' : 'AI & Token Management'}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconSparkles size={22} />
            </span>
            <span className="ov-hero-presence" aria-hidden="true" />
          </div>
          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              AI Assistant Engine · OpenAI HTTP /v1 · Token &amp; Quota Governance
            </span>
            <h1 className="ov-hero-title">
              {vi ? 'Quản lý AI & Token Used' : 'AI Assistant & Token Management'}
            </h1>
            <div className="ov-hero-meta">
              {cfg && (
                <>
                  <span
                    className={
                      cfg.enabled && cfg.baseUrl
                        ? 'badge badge--success'
                        : cfg.baseUrl
                          ? 'badge badge--warning'
                          : 'badge'
                    }
                  >
                    <IconShieldCheck size={12} />
                    <span>
                      {cfg.enabled && cfg.baseUrl
                        ? vi
                          ? 'AI đang bật'
                          : 'AI online'
                        : cfg.baseUrl
                          ? vi
                            ? 'AI đang tắt'
                            : 'AI paused'
                          : vi
                            ? 'Chưa cấu hình URL'
                            : 'Endpoint unconfigured'}
                    </span>
                  </span>
                  <span className="ov-meta-pill mono">
                    <span>{cfg.model}</span>
                  </span>
                  {cfg.hasApiKey && cfg.apiKeyMask && (
                    <span className="ov-meta-pill mono">
                      <IconKeyRound size={12} />
                      <span>{cfg.apiKeyMask}</span>
                    </span>
                  )}
                </>
              )}
            </div>
          </div>
        </div>
        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={refreshing || loading}
            onClick={() => void loadDashboard(undefined, true)}
          >
            <IconRefreshCw size={14} />
            <span>{refreshing ? (vi ? 'Đang tải...' : 'Refreshing...') : vi ? 'Làm mới' : 'Refresh'}</span>
          </button>
          {canManage && (
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={flight.pending || !baseUrl.trim()}
              onClick={() => void handleTestConnection()}
            >
              <IconSend size={13} />
              <span>{vi ? 'Kiểm tra kết nối' : 'Test endpoint'}</span>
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

      {loading && !data ? (
        <div className="panel">
          <div className="loading-screen">
            {vi ? 'Đang tải bảng quản trị AI & Token...' : 'Loading AI & Token console...'}
          </div>
        </div>
      ) : data ? (
        <>
          {/* Period Bar */}
          <div className="ai-period-bar">
            <div className="ai-seg-group" role="tablist" aria-label={vi ? 'Kỳ thống kê' : 'Reporting period'}>
              {(
                [
                  ['today', vi ? 'Hôm nay (UTC)' : 'Today (UTC)'],
                  ['range7d', vi ? '7 ngày' : '7 days'],
                  ['range30d', vi ? '30 ngày' : '30 days'],
                  ['allTime', vi ? 'Toàn thời gian' : 'All time'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={period === key}
                  className={period === key ? 'ai-seg-btn ai-seg-btn--active' : 'ai-seg-btn'}
                  onClick={() => setPeriod(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <span className="hint mono">
              {data.config.quotas.globalDailyTokens > 0
                ? vi
                  ? `Ngân sách hôm nay: ${fmtNum(data.summary.today.totalTokens)} / ${fmtNum(data.config.quotas.globalDailyTokens)} tokens (${budgetPct}%)`
                  : `Today budget: ${fmtNum(data.summary.today.totalTokens)} / ${fmtNum(data.config.quotas.globalDailyTokens)} tokens (${budgetPct}%)`
                : vi
                  ? `Hôm nay: ${fmtNum(data.summary.today.totalTokens)} tokens · Không giới hạn`
                  : `Today: ${fmtNum(data.summary.today.totalTokens)} tokens · Unlimited`}
            </span>
          </div>

          {/* 4 Bento KPI Cards */}
          <section className="ov-kpi-grid" aria-label={vi ? 'Chỉ số AI Token' : 'AI Token metrics'}>
            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconSparkles size={17} />
                </span>
                <span className="badge mono">
                  {data.config.quotas.globalDailyTokens > 0 ? `${budgetPct}%` : vi ? 'Không giới hạn' : 'Unlimited'}
                </span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Tổng Token đã dùng' : 'Total tokens used'}</span>
                <span className="ov-kpi-value">{fmtNum(activeSummary?.totalTokens ?? 0)}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy mono">
                  In {fmtNum(activeSummary?.promptTokens ?? 0)} · Out {fmtNum(activeSummary?.completionTokens ?? 0)}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconUsers size={17} />
                </span>
                <span className="badge badge--primary">{vi ? 'User hệ thống' : 'Users'}</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Token User hệ thống' : 'System user tokens'}</span>
                <span className="ov-kpi-value">{fmtNum(activeSummary?.userTokens ?? 0)}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {fmtNum(activeSummary?.userRequests ?? 0)} {vi ? 'lượt ·' : 'calls ·'}{' '}
                  {data.config.quotas.userDailyTokens > 0
                    ? `${fmtNum(data.config.quotas.userDailyTokens)}/ngày`
                    : vi
                      ? 'Không giới hạn'
                      : 'Unlimited'}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconGlobe size={17} />
                </span>
                <span className="badge">{vi ? 'Khách ẩn danh' : 'Anonymous'}</span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Token Khách ẩn danh' : 'Anonymous guest tokens'}</span>
                <span className="ov-kpi-value">{fmtNum(activeSummary?.anonymousTokens ?? 0)}</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {fmtNum(activeSummary?.anonymousRequests ?? 0)} {vi ? 'lượt ·' : 'calls ·'}{' '}
                  {data.config.quotas.anonymousDailyTokens > 0
                    ? `${fmtNum(data.config.quotas.anonymousDailyTokens)}/ngày`
                    : vi
                      ? 'Không giới hạn'
                      : 'Unlimited'}
                </span>
              </div>
            </article>

            <article className="ov-kpi-card">
              <div className="ov-kpi-top">
                <span className="ov-kpi-icon-box">
                  <IconActivity size={17} />
                </span>
                <span
                  className={
                    (activeSummary?.errorCount ?? 0) > 0 ? 'badge badge--warning' : 'badge badge--success'
                  }
                >
                  {fmtNum(activeSummary?.requests ?? 0)} OK
                </span>
              </div>
              <div className="ov-kpi-body">
                <span className="ov-kpi-label">{vi ? 'Độ trễ trung bình' : 'Average latency'}</span>
                <span className="ov-kpi-value">{activeSummary?.avgLatencyMs ?? 0}ms</span>
              </div>
              <div className="ov-kpi-foot">
                <span className="ov-kpi-foot-copy">
                  {activeSummary?.errorCount ?? 0} {vi ? 'lỗi' : 'errors'} ·{' '}
                  {activeSummary?.quotaBlockedCount ?? 0} {vi ? 'chặn quota' : 'quota blocks'}
                </span>
              </div>
            </article>
          </section>

          {data.config.lastError && (
            <Alert
              tone="warning"
              message={`${vi ? 'Lỗi kết nối AI gần nhất: ' : 'Latest AI upstream error: '}${data.config.lastError}`}
            />
          )}

          {/* 5 Inner Tabs */}
          <div className="apd-tabs" role="tablist" aria-label={vi ? 'Quản trị AI & Token' : 'AI & Token tabs'}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'config'}
              className={tab === 'config' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('config')}
            >
              <IconSliders size={14} />
              <span>{vi ? 'Cấu hình, Key & Model' : 'Endpoint, Key & Model'}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'users'}
              className={tab === 'users' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('users')}
            >
              <IconUsers size={14} />
              <span>{vi ? 'User hệ thống' : 'System users'}</span>
              <span className="apd-tab-count">{data.users.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'anonymous'}
              className={tab === 'anonymous' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('anonymous')}
            >
              <IconGlobe size={14} />
              <span>{vi ? 'Khách ẩn danh' : 'Anonymous guests'}</span>
              <span className="apd-tab-count">{data.anonymous.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'logs'}
              className={tab === 'logs' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('logs')}
            >
              <IconActivity size={14} />
              <span>{vi ? 'Biểu đồ 14 ngày & Nhật ký' : 'Chart & logs'}</span>
              <span className="apd-tab-count">{data.recentLogs.length}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'kb'}
              className={tab === 'kb' ? 'apd-tab apd-tab--active' : 'apd-tab'}
              onClick={() => setTab('kb')}
            >
              <IconTerminal size={14} />
              <span>{vi ? 'Kho tri thức & Telegram' : 'Knowledge base & Telegram'}</span>
              <span className="apd-tab-count">{data.knowledgeBase.length}</span>
            </button>
          </div>

          {/* TAB 1: CONFIG */}
          {tab === 'config' && (
            <form className="db-grid-2 mcp-clients-grid" onSubmit={handleSaveConfig}>
              {/* Left Card: Endpoint URL, API Key, Model */}
              <section className="panel ov-card mcp-client-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconKeyRound size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Kết nối OpenAI HTTP /v1 & Model' : 'OpenAI HTTP /v1 Endpoint & Model'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Hỗ trợ cả HTTP và HTTPS (/v1/chat/completions). Bearer API Key được mã hóa AES-256-GCM trong MongoDB.'
                          : 'Supports both HTTP and HTTPS OpenAI /v1 endpoints. API key is sealed with AES-256-GCM.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body form-stack">
                  <label className={enabled ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'}>
                    <input
                      type="checkbox"
                      checked={enabled}
                      disabled={!canManage || flight.pending}
                      onChange={(e) => setEnabled(e.target.checked)}
                    />
                    <span className="mcp-scope-copy">
                      <span className="mcp-scope-title">
                        <span>{vi ? 'Kích hoạt Trợ lý AI Chatbot toàn trang' : 'Enable AI Chatbot globally'}</span>
                        <span className={enabled ? 'dt-pill dt-pill--success' : 'dt-pill dt-pill--muted'}>
                          {enabled ? (vi ? 'Bật' : 'On') : vi ? 'Tắt' : 'Off'}
                        </span>
                      </span>
                      <span className="mcp-scope-desc">
                        {vi
                          ? 'Bật trợ lý trên trang chủ (/) cho khách ẩn danh và trên toàn bộ tab tài khoản/quản trị.'
                          : 'Enables the assistant on the homepage for guests and across every portal tab.'}
                      </span>
                    </span>
                  </label>

                  <div className="field">
                    <label className="label" htmlFor="ai-base-url">
                      {vi ? 'Endpoint Base URL (HTTP / HTTPS kết thúc /v1)' : 'Endpoint Base URL (HTTP / HTTPS /v1)'}
                    </label>
                    <div className="field-box w-full">
                      <span className="field-box-icon">
                        <IconGlobe size={14} />
                      </span>
                      <input
                        id="ai-base-url"
                        type="text"
                        className="field-box-input mono"
                        disabled={!canManage || flight.pending}
                        placeholder="http://127.0.0.1:8000/v1 hoặc https://api.openai.com/v1"
                        value={baseUrl}
                        onChange={(e) => setBaseUrl(e.target.value)}
                      />
                    </div>
                    <span className="hint">
                      {vi
                        ? 'K-SSO gọi {Base URL}/chat/completions và {Base URL}/models bằng Bearer Token.'
                        : 'K-SSO calls {Base URL}/chat/completions and {Base URL}/models with Bearer auth.'}
                    </span>
                  </div>

                  <div className="field">
                    <div className="field-row">
                      <label className="label" htmlFor="ai-api-key">
                        Bearer API Key
                      </label>
                      {data.config.hasApiKey && data.config.apiKeyMask && (
                        <span className="badge mono">
                          {vi ? 'Đã lưu: ' : 'Saved: '}
                          {data.config.apiKeyMask}
                        </span>
                      )}
                    </div>
                    <div className="tg-token-row">
                      <div className="field-box w-full">
                        <span className="field-box-icon">
                          <IconLock size={14} />
                        </span>
                        <input
                          id="ai-api-key"
                          type={showApiKey ? 'text' : 'password'}
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending || clearApiKey}
                          autoComplete="new-password"
                          placeholder={
                            data.config.hasApiKey
                              ? vi
                                ? 'Để trống để giữ nguyên API Key hiện tại...'
                                : 'Leave blank to keep saved API key...'
                              : 'sk-...'
                          }
                          value={apiKeyInput}
                          onChange={(e) => setApiKeyInput(e.target.value)}
                        />
                      </div>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        aria-label={showApiKey ? 'Hide key' : 'Show key'}
                        onClick={() => setShowApiKey((v) => !v)}
                      >
                        {showApiKey ? <IconEyeOff size={14} /> : <IconEye size={14} />}
                      </button>
                    </div>
                    {data.config.hasApiKey && canManage && (
                      <label className="ai-inline-check">
                        <input
                          type="checkbox"
                          checked={clearApiKey}
                          onChange={(e) => setClearApiKey(e.target.checked)}
                        />
                        <span>{vi ? 'Xóa API Key đang lưu (dùng cho server local không cần key)' : 'Clear saved API key'}</span>
                      </label>
                    )}
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="ai-model">
                      {vi ? 'Model AI đang dùng' : 'Active AI model'}
                    </label>
                    <div className="tg-token-row">
                      <div className="field-box w-full">
                        <span className="field-box-icon">
                          <IconSparkles size={14} />
                        </span>
                        <input
                          id="ai-model"
                          type="text"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          placeholder="gpt-4o-mini / qwen2.5-72b-instruct / ..."
                          value={model}
                          onChange={(e) => setModel(e.target.value)}
                        />
                      </div>
                      {canManage && (
                        <button
                          type="button"
                          className="btn btn--secondary btn--sm"
                          disabled={flight.pending || !baseUrl.trim()}
                          onClick={() => void handleFetchModels()}
                        >
                          <IconRefreshCw size={13} />
                          <span>{vi ? 'Tải models' : 'Load models'}</span>
                        </button>
                      )}
                    </div>
                    {availableModels.length > 0 && (
                      <div className="ai-models-picker">
                        {availableModels.map((m) => (
                          <button
                            key={m}
                            type="button"
                            className={m === model ? 'ai-model-chip ai-model-chip--active' : 'ai-model-chip'}
                            onClick={() => setModel(m)}
                          >
                            {m}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="ai-param-grid">
                    <div className="field">
                      <label className="label" htmlFor="ai-temp">Temperature</label>
                      <div className="field-box">
                        <input
                          id="ai-temp"
                          type="number"
                          step="0.05"
                          min="0"
                          max="2"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={temperature}
                          onChange={(e) => setTemperature(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="ai-max-tok">Max Tokens</label>
                      <div className="field-box">
                        <input
                          id="ai-max-tok"
                          type="number"
                          min="128"
                          max="8192"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={maxTokens}
                          onChange={(e) => setMaxTokens(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="ai-timeout">Timeout (ms)</label>
                      <div className="field-box">
                        <input
                          id="ai-timeout"
                          type="number"
                          min="5000"
                          max="60000"
                          step="1000"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={timeoutMs}
                          onChange={(e) => setTimeoutMs(e.target.value)}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </section>

              {/* Right Card: Quotas & Custom Rules */}
              <section className="panel ov-card mcp-client-card">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconSliders size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Hạn mức Token & Quy tắc Prompt' : 'Token Quotas & Prompt Rules'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Mặc định 0 = Không giới hạn cho cả Khách vãng lai lẫn User hệ thống (vẫn ghi nhận đầy đủ Token Used). Nhập > 0 nếu muốn bật giới hạn.'
                          : 'Default 0 = Unlimited for both guests and system users (full token usage is still tracked). Set > 0 to enforce a cap.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body form-stack">
                  <div className="ai-param-grid-2">
                    <div className="field">
                      <label className="label" htmlFor="q-anon-tok">
                        {vi ? 'Khách ẩn danh (Token/ngày)' : 'Anonymous (Tokens/day)'}
                      </label>
                      <div className="field-box">
                        <input
                          id="q-anon-tok"
                          type="number"
                          min="0"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={quotas.anonymousDailyTokens}
                          onChange={(e) =>
                            setQuotas((q) => ({ ...q, anonymousDailyTokens: Number(e.target.value) || 0 }))
                          }
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="q-anon-req">
                        {vi ? 'Khách ẩn danh (Lượt/ngày)' : 'Anonymous (Calls/day)'}
                      </label>
                      <div className="field-box">
                        <input
                          id="q-anon-req"
                          type="number"
                          min="0"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={quotas.anonymousDailyRequests}
                          onChange={(e) =>
                            setQuotas((q) => ({ ...q, anonymousDailyRequests: Number(e.target.value) || 0 }))
                          }
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="q-user-tok">
                        {vi ? 'User hệ thống (Token/ngày)' : 'System User (Tokens/day)'}
                      </label>
                      <div className="field-box">
                        <input
                          id="q-user-tok"
                          type="number"
                          min="0"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={quotas.userDailyTokens}
                          onChange={(e) =>
                            setQuotas((q) => ({ ...q, userDailyTokens: Number(e.target.value) || 0 }))
                          }
                        />
                      </div>
                    </div>
                    <div className="field">
                      <label className="label" htmlFor="q-user-req">
                        {vi ? 'User hệ thống (Lượt/ngày)' : 'System User (Calls/day)'}
                      </label>
                      <div className="field-box">
                        <input
                          id="q-user-req"
                          type="number"
                          min="0"
                          className="field-box-input mono"
                          disabled={!canManage || flight.pending}
                          value={quotas.userDailyRequests}
                          onChange={(e) =>
                            setQuotas((q) => ({ ...q, userDailyRequests: Number(e.target.value) || 0 }))
                          }
                        />
                      </div>
                    </div>
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="q-global-tok">
                      {vi ? 'Ngân sách tổng toàn hệ thống / ngày (Token)' : 'Global daily token budget'}
                    </label>
                    <div className="field-box">
                      <input
                        id="q-global-tok"
                        type="number"
                        min="0"
                        className="field-box-input mono"
                        disabled={!canManage || flight.pending}
                        value={quotas.globalDailyTokens}
                        onChange={(e) =>
                          setQuotas((q) => ({ ...q, globalDailyTokens: Number(e.target.value) || 0 }))
                        }
                      />
                    </div>
                    <span className="hint">
                      {vi
                        ? 'Tự động đẩy cảnh báo về Telegram Super Admin khi chạm 85% ngân sách ngày.'
                        : 'Automatically alerts Telegram Super Admin when daily usage reaches 85%.'}
                    </span>
                  </div>

                  <label className={quotas.adminExempt ? 'mcp-scope-card mcp-scope-card--checked' : 'mcp-scope-card'}>
                    <input
                      type="checkbox"
                      checked={quotas.adminExempt}
                      disabled={!canManage || flight.pending}
                      onChange={(e) => setQuotas((q) => ({ ...q, adminExempt: e.target.checked }))}
                    />
                    <span className="mcp-scope-copy">
                      <span className="mcp-scope-title">
                        <span>{vi ? 'Miễn hạn mức cá nhân cho Quản trị viên' : 'Exempt admins from personal limit'}</span>
                      </span>
                      <span className="mcp-scope-desc">
                        {vi
                          ? 'Vẫn tuân thủ ngân sách tổng toàn hệ thống để chống tiêu thụ ngoài kiểm soát.'
                          : 'Still bounded by the global daily safety cap.'}
                      </span>
                    </span>
                  </label>

                  <div className="field">
                    <div className="field-row">
                      <label className="label" htmlFor="ai-custom-rules">
                        {vi ? 'Quy tắc / Thông tin bổ sung (tùy chọn)' : 'Additional admin instructions (optional)'}
                      </label>
                      <span className="hint mono">{customInstructions.length}/4000</span>
                    </div>
                    <textarea
                      id="ai-custom-rules"
                      rows={4}
                      maxLength={4000}
                      className="textarea"
                      disabled={!canManage || flight.pending}
                      placeholder={
                        vi
                          ? 'Nhập hướng dẫn hỗ trợ dành cho trợ lý…'
                          : 'Enter support instructions for the assistant…'
                      }
                      value={customInstructions}
                      onChange={(e) => setCustomInstructions(e.target.value)}
                    />
                  </div>

                  {canManage && (
                    <div className="btn-group">
                      <button
                        type="submit"
                        className="btn btn--primary"
                        disabled={flight.pending}
                      >
                        <IconCheck size={14} />
                        <span>{vi ? 'Lưu & áp dụng cấu hình AI' : 'Save & apply AI config'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn--secondary"
                        disabled={flight.pending || !baseUrl.trim()}
                        onClick={() => void handleTestConnection()}
                      >
                        <IconSend size={13} />
                        <span>{vi ? 'Kiểm tra kết nối' : 'Test endpoint'}</span>
                      </button>
                    </div>
                  )}
                </div>
              </section>
            </form>
          )}

          {/* TAB 2: SYSTEM USERS */}
          {tab === 'users' && (
            <section className="panel ov-card ov-card--full dt-panel">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconUsers size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Quản lý Token Used — User hệ thống' : 'Token Usage — System Users'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Giám sát token theo từng tài khoản đã đăng nhập, cấp hạn mức riêng, reset hạn mức hôm nay hoặc tạm chặn.'
                        : 'Track tokens per authenticated user, override daily limits, reset today quota, or block.'}
                    </p>
                  </div>
                </div>
                <div className="field-box ai-search-box">
                  <input
                    type="search"
                    className="field-box-input"
                    placeholder={vi ? 'Tìm theo tên hoặc email...' : 'Search by name or email...'}
                    value={userSearch}
                    onChange={(e) => setUserSearch(e.target.value)}
                  />
                </div>
              </div>
              {filteredUsers.length === 0 ? (
                <div className="panel-body">
                  <p className="hint">
                    {vi ? 'Chưa có lượt sử dụng AI nào từ tài khoản hệ thống.' : 'No authenticated user AI usage yet.'}
                  </p>
                </div>
              ) : (
                <div className="dt-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Thành viên' : 'Member'}</th>
                        <th>{vi ? 'Hôm nay / Hạn mức' : 'Today / Limit'}</th>
                        <th>{vi ? 'Tổng tích lũy (In / Out)' : 'All-time (In / Out)'}</th>
                        <th>{vi ? 'Lượt hỏi' : 'Calls'}</th>
                        <th>{vi ? 'Gần nhất' : 'Last used'}</th>
                        <th>{vi ? 'Trạng thái' : 'Status'}</th>
                        {canManage && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredUsers.map((u) => (
                        <tr key={u.actorKey}>
                          <td>
                            <strong>{u.name}</strong>
                            <div className="hint">{u.email || u.userId}</div>
                          </td>
                          <td className="mono dt-nowrap">
                            <strong>{fmtNum(u.todayTokens)}</strong>
                            {' / '}
                            {u.effectiveDailyLimit > 0
                              ? fmtNum(u.effectiveDailyLimit)
                              : vi
                                ? '∞'
                                : '∞'}
                            {u.customDailyTokens !== null && (
                              <span className="badge ai-badge-gap">{vi ? 'Riêng' : 'Custom'}</span>
                            )}
                          </td>
                          <td className="mono dt-nowrap">
                            <strong>{fmtNum(u.totalTokens)}</strong>
                            <div className="hint">
                              {fmtNum(u.promptTokens)} in · {fmtNum(u.completionTokens)} out
                            </div>
                          </td>
                          <td className="mono dt-nowrap">
                            {u.todayRequests} / {u.totalRequests}
                          </td>
                          <td className="dt-nowrap" title={formatUtcTimestamp(u.lastUsedAt)}>
                            {formatRelativeTime(u.lastUsedAt, locale)}
                          </td>
                          <td>
                            <span className={u.blocked ? 'badge badge--danger' : 'badge badge--success'}>
                              {u.blocked ? (vi ? 'Đã chặn' : 'Blocked') : vi ? 'Hoạt động' : 'Active'}
                            </span>
                          </td>
                          {canManage && (
                            <td className="table-right dt-nowrap">
                              {editingSubjectKey === u.actorKey ? (
                                <div className="ai-inline-quota-form">
                                  <input
                                    type="number"
                                    min="0"
                                    className="ai-inline-quota-input"
                                    placeholder={vi ? 'Mặc định' : 'Default'}
                                    value={editingLimitValue}
                                    onChange={(e) => setEditingLimitValue(e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn--primary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: u.actorKey,
                                        actorType: 'user',
                                        customDailyTokens:
                                          editingLimitValue.trim() === ''
                                            ? null
                                            : Number(editingLimitValue),
                                        successMsg: vi
                                          ? `Đã cập nhật hạn mức token cho ${u.email || u.name}.`
                                          : `Updated daily limit for ${u.email || u.name}.`,
                                      })
                                    }
                                  >
                                    {vi ? 'Lưu' : 'Save'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    onClick={() => setEditingSubjectKey(null)}
                                  >
                                    {vi ? 'Hủy' : 'Cancel'}
                                  </button>
                                </div>
                              ) : (
                                <div className="btn-group">
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: u.actorKey,
                                        actorType: 'user',
                                        resetTodayQuota: true,
                                        successMsg: vi
                                          ? `Đã reset hạn mức AI hôm nay cho ${u.email || u.name}.`
                                          : `Reset today's quota for ${u.email || u.name}.`,
                                      })
                                    }
                                  >
                                    <IconRotateCcw size={12} />
                                    <span>Reset</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() => {
                                      setEditingSubjectKey(u.actorKey)
                                      setEditingLimitValue(
                                        u.customDailyTokens !== null ? String(u.customDailyTokens) : '',
                                      )
                                    }}
                                  >
                                    {vi ? 'Hạn mức' : 'Quota'}
                                  </button>
                                  <button
                                    type="button"
                                    className={u.blocked ? 'btn btn--secondary btn--sm' : 'btn btn--danger btn--sm'}
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: u.actorKey,
                                        actorType: 'user',
                                        blocked: !u.blocked,
                                        successMsg: !u.blocked
                                          ? vi
                                            ? `Đã chặn quyền AI của ${u.email || u.name}.`
                                            : `Blocked AI access for ${u.email || u.name}.`
                                          : vi
                                            ? `Đã mở lại quyền AI cho ${u.email || u.name}.`
                                            : `Unblocked AI access for ${u.email || u.name}.`,
                                      })
                                    }
                                  >
                                    <IconBan size={12} />
                                    <span>{u.blocked ? (vi ? 'Mở khóa' : 'Unblock') : vi ? 'Chặn' : 'Block'}</span>
                                  </button>
                                </div>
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

          {/* TAB 3: ANONYMOUS GUESTS */}
          {tab === 'anonymous' && (
            <section className="panel ov-card ov-card--full dt-panel">
              <div className="panel-header">
                <div className="ov-card-head">
                  <span className="ov-card-icon">
                    <IconGlobe size={16} />
                  </span>
                  <div>
                    <h2 className="panel-title">
                      {vi ? 'Quản lý Token Used — Khách ẩn danh' : 'Token Usage — Anonymous Guests'}
                    </h2>
                    <p className="panel-subtitle">
                      {vi
                        ? 'Khách chưa đăng nhập hỏi ở Trang chủ / Đăng nhập được định danh ẩn danh an toàn bằng HMAC guest_... để kiểm soát quota.'
                        : 'Unauthenticated visitors tracked via HMAC guest IDs to enforce daily quotas safely.'}
                    </p>
                  </div>
                </div>
                <div className="field-box ai-search-box">
                  <input
                    type="search"
                    className="field-box-input mono"
                    placeholder={vi ? 'Tìm mã guest_...' : 'Search guest_...'}
                    value={anonSearch}
                    onChange={(e) => setAnonSearch(e.target.value)}
                  />
                </div>
              </div>
              {filteredAnon.length === 0 ? (
                <div className="panel-body">
                  <p className="hint">
                    {vi ? 'Chưa có lượt hỏi AI nào từ khách ẩn danh.' : 'No anonymous guest AI usage yet.'}
                  </p>
                </div>
              ) : (
                <div className="dt-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Mã khách ẩn danh' : 'Guest ID'}</th>
                        <th>{vi ? 'Hôm nay / Hạn mức' : 'Today / Limit'}</th>
                        <th>{vi ? 'Tổng tích lũy (In / Out)' : 'All-time (In / Out)'}</th>
                        <th>{vi ? 'Lượt hỏi' : 'Calls'}</th>
                        <th>{vi ? 'Gần nhất' : 'Last used'}</th>
                        <th>{vi ? 'Trạng thái' : 'Status'}</th>
                        {canManage && <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredAnon.map((g) => (
                        <tr key={g.actorKey}>
                          <td className="mono dt-nowrap">
                            <strong>{g.visitorLabel}</strong>
                          </td>
                          <td className="mono dt-nowrap">
                            <strong>{fmtNum(g.todayTokens)}</strong>
                            {' / '}
                            {g.effectiveDailyLimit > 0 ? fmtNum(g.effectiveDailyLimit) : '∞'}
                          </td>
                          <td className="mono dt-nowrap">
                            <strong>{fmtNum(g.totalTokens)}</strong>
                            <div className="hint">
                              {fmtNum(g.promptTokens)} in · {fmtNum(g.completionTokens)} out
                            </div>
                          </td>
                          <td className="mono dt-nowrap">
                            {g.todayRequests} / {g.totalRequests}
                          </td>
                          <td className="dt-nowrap" title={formatUtcTimestamp(g.lastUsedAt)}>
                            {formatRelativeTime(g.lastUsedAt, locale)}
                          </td>
                          <td>
                            <span className={g.blocked ? 'badge badge--danger' : 'badge badge--success'}>
                              {g.blocked ? (vi ? 'Đã chặn' : 'Blocked') : vi ? 'Hoạt động' : 'Active'}
                            </span>
                          </td>
                          {canManage && (
                            <td className="table-right dt-nowrap">
                              {editingSubjectKey === g.actorKey ? (
                                <div className="ai-inline-quota-form">
                                  <input
                                    type="number"
                                    min="0"
                                    className="ai-inline-quota-input"
                                    placeholder={vi ? 'Mặc định' : 'Default'}
                                    value={editingLimitValue}
                                    onChange={(e) => setEditingLimitValue(e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn--primary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: g.actorKey,
                                        actorType: 'anonymous',
                                        customDailyTokens:
                                          editingLimitValue.trim() === ''
                                            ? null
                                            : Number(editingLimitValue),
                                        successMsg: vi
                                          ? `Đã cập nhật hạn mức cho ${g.visitorLabel}.`
                                          : `Updated daily limit for ${g.visitorLabel}.`,
                                      })
                                    }
                                  >
                                    {vi ? 'Lưu' : 'Save'}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    onClick={() => setEditingSubjectKey(null)}
                                  >
                                    {vi ? 'Hủy' : 'Cancel'}
                                  </button>
                                </div>
                              ) : (
                                <div className="btn-group">
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: g.actorKey,
                                        actorType: 'anonymous',
                                        resetTodayQuota: true,
                                        successMsg: vi
                                          ? `Đã reset hạn mức hôm nay cho ${g.visitorLabel}.`
                                          : `Reset today's quota for ${g.visitorLabel}.`,
                                      })
                                    }
                                  >
                                    <IconRotateCcw size={12} />
                                    <span>Reset</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn--secondary btn--sm"
                                    disabled={flight.pending}
                                    onClick={() => {
                                      setEditingSubjectKey(g.actorKey)
                                      setEditingLimitValue(
                                        g.customDailyTokens !== null ? String(g.customDailyTokens) : '',
                                      )
                                    }}
                                  >
                                    {vi ? 'Hạn mức' : 'Quota'}
                                  </button>
                                  <button
                                    type="button"
                                    className={g.blocked ? 'btn btn--secondary btn--sm' : 'btn btn--danger btn--sm'}
                                    disabled={flight.pending}
                                    onClick={() =>
                                      void handleSubjectAction({
                                        actorKey: g.actorKey,
                                        actorType: 'anonymous',
                                        blocked: !g.blocked,
                                        successMsg: !g.blocked
                                          ? vi
                                            ? `Đã chặn khách ${g.visitorLabel}.`
                                            : `Blocked guest ${g.visitorLabel}.`
                                          : vi
                                            ? `Đã bỏ chặn khách ${g.visitorLabel}.`
                                            : `Unblocked guest ${g.visitorLabel}.`,
                                      })
                                    }
                                  >
                                    <IconBan size={12} />
                                    <span>{g.blocked ? (vi ? 'Bỏ chặn' : 'Unblock') : vi ? 'Chặn' : 'Block'}</span>
                                  </button>
                                </div>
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

          {/* TAB 4: CHART & RECENT LOGS */}
          {tab === 'logs' && (
            <div className="form-stack">
              <section className="panel ov-card ov-card--full">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconActivity size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Xu hướng Token Used (14 ngày gần nhất)' : 'Token Usage Trend (Last 14 Days)'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Phân bổ token mỗi ngày theo UTC giữa User hệ thống và Khách ẩn danh.'
                          : 'Daily UTC token distribution across authenticated users and anonymous guests.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="panel-body">
                  <div className="ai-chart-grid" role="img" aria-label={vi ? 'Biểu đồ token 14 ngày' : '14-day token chart'}>
                    {data.dailySeries.map((day) => {
                      const totalH = day.totalTokens > 0 ? Math.max(6, Math.round((day.totalTokens / maxChartTokens) * 114)) : 0
                      const userH = day.totalTokens > 0 ? Math.round((day.userTokens / day.totalTokens) * totalH) : 0
                      const anonH = Math.max(0, totalH - userH)
                      return (
                        <div
                          key={day.dayKey}
                          className="ai-chart-col"
                          title={`${day.dayKey}: ${fmtNum(day.totalTokens)} tokens (${fmtNum(day.userTokens)} user · ${fmtNum(day.anonymousTokens)} guest · ${day.requests} req)`}
                        >
                          <svg className="ai-chart-svg" viewBox="0 0 28 120" preserveAspectRatio="none">
                            {day.totalTokens === 0 ? (
                              <rect x="4" y="116" width="20" height="4" rx="2" className="ai-chart-bar-empty" />
                            ) : (
                              <>
                                {anonH > 0 && (
                                  <rect
                                    x="4"
                                    y={120 - totalH}
                                    width="20"
                                    height={anonH}
                                    rx="2"
                                    className="ai-chart-bar-anon"
                                  />
                                )}
                                {userH > 0 && (
                                  <rect
                                    x="4"
                                    y={120 - userH}
                                    width="20"
                                    height={userH}
                                    rx="2"
                                    className="ai-chart-bar-user"
                                  />
                                )}
                              </>
                            )}
                          </svg>
                          <span className="ai-chart-day">{day.dayKey.slice(5)}</span>
                        </div>
                      )
                    })}
                  </div>
                  <div className="ai-chart-legend">
                    <span className="ai-legend-item">
                      <span className="ai-legend-swatch ai-legend-swatch--user" />
                      <span>{vi ? 'User hệ thống' : 'System users'}</span>
                    </span>
                    <span className="ai-legend-item">
                      <span className="ai-legend-swatch ai-legend-swatch--anon" />
                      <span>{vi ? 'Khách ẩn danh' : 'Anonymous guests'}</span>
                    </span>
                  </div>
                </div>
              </section>

              <section className="panel ov-card ov-card--full dt-panel">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconActivity size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Nhật ký gọi AI gần nhất (50 lượt)' : 'Recent AI Invocations (Latest 50)'}
                      </h2>
                    </div>
                  </div>
                  <div className="ai-seg-group">
                    {(
                      [
                        ['all', vi ? 'Tất cả' : 'All'],
                        ['user', vi ? 'User' : 'Users'],
                        ['anonymous', vi ? 'Khách' : 'Guests'],
                        ['issues', vi ? 'Lỗi / Quota' : 'Issues'],
                      ] as const
                    ).map(([k, label]) => (
                      <button
                        key={k}
                        type="button"
                        className={logFilter === k ? 'ai-seg-btn ai-seg-btn--active' : 'ai-seg-btn'}
                        onClick={() => setLogFilter(k)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {filteredLogs.length === 0 ? (
                  <div className="panel-body">
                    <p className="hint">{vi ? 'Chưa có bản ghi nào.' : 'No logs yet.'}</p>
                  </div>
                ) : (
                  <div className="dt-wrap">
                    <table className="table">
                      <thead>
                        <tr>
                          <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                          <th>{vi ? 'Đối tượng' : 'Actor'}</th>
                          <th>{vi ? 'Tab & Câu hỏi' : 'Tab & Prompt'}</th>
                          <th>{vi ? 'Model & Tokens' : 'Model & Tokens'}</th>
                          <th>{vi ? 'Trạng thái' : 'Status'}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredLogs.map((log) => (
                          <tr key={log.id}>
                            <td className="mono dt-nowrap">{formatUtcTimestamp(log.createdAt)}</td>
                            <td className="dt-nowrap">
                              <span className={log.actorType === 'user' ? 'badge badge--primary' : 'badge'}>
                                {log.actorType === 'user' ? 'User' : vi ? 'Khách' : 'Guest'}
                              </span>
                              <div className="hint">{log.userEmail || log.actorLabel}</div>
                            </td>
                            <td>
                              <code className="mcp-tool-name">{log.routePath}</code>
                              <div className="hint">{log.questionPreview}</div>
                            </td>
                            <td className="mono dt-nowrap">
                              <div>{log.model}</div>
                              <div className="hint">
                                {fmtNum(log.totalTokens)} ({log.promptTokens}+{log.completionTokens})
                                {log.estimated ? ' ~est' : ''} · {log.latencyMs}ms
                              </div>
                            </td>
                            <td className="dt-nowrap">
                              <span
                                className={
                                  log.status === 'ok'
                                    ? 'badge badge--success'
                                    : log.status === 'quota_exceeded'
                                      ? 'badge badge--warning'
                                      : 'badge badge--danger'
                                }
                              >
                                {log.status === 'ok'
                                  ? 'OK'
                                  : log.status === 'quota_exceeded'
                                    ? 'Quota'
                                    : log.errorCode || 'Error'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>
            </div>
          )}

          {/* TAB 5: KNOWLEDGE BASE & TELEGRAM COMMANDS */}
          {tab === 'kb' && (
            <div className="db-grid-2 mcp-clients-grid">
              <section className="panel ov-card dt-panel">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconSparkles size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi
                          ? `Kho tri thức K-SSO (${data.knowledgeBase.length} module)`
                          : `K-SSO Knowledge Base (${data.knowledgeBase.length} modules)`}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Truy xuất thông minh theo đúng tab người dùng đang mở và từ khóa câu hỏi để tiết kiệm token.'
                          : 'Contextually retrieved by active tab and query keywords to keep token usage lean.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="dt-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Module tri thức' : 'Module'}</th>
                        <th>{vi ? 'Đường dẫn phủ' : 'Routes'}</th>
                        <th className="table-right">{vi ? 'Dung lượng' : 'Size'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.knowledgeBase.map((kb) => (
                        <tr key={kb.id}>
                          <td>
                            <strong>{kb.title}</strong>
                            <div>
                              <span className={kb.adminOnly ? 'badge badge--warning' : 'badge'}>
                                {kb.category}
                              </span>
                            </div>
                          </td>
                          <td className="mono">{kb.routes.join(', ')}</td>
                          <td className="table-right mono dt-nowrap">{fmtNum(kb.charCount)} chars</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>

              <section className="panel ov-card dt-panel">
                <div className="panel-header">
                  <div className="ov-card-head">
                    <span className="ov-card-icon">
                      <IconTerminal size={16} />
                    </span>
                    <div>
                      <h2 className="panel-title">
                        {vi ? 'Lệnh Telegram Super Admin cho AI' : 'Telegram Super Admin AI Commands'}
                      </h2>
                      <p className="panel-subtitle">
                        {vi
                          ? 'Toàn quyền đổi URL, API Key, Model, Quota và xem thống kê token trực tiếp trên Telegram.'
                          : 'Full control over endpoint, API key, model, quotas, and token reports inside Telegram.'}
                      </p>
                    </div>
                  </div>
                </div>
                <div className="dt-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{vi ? 'Cú pháp lệnh' : 'Command'}</th>
                        <th>{vi ? 'Chức năng' : 'Capability'}</th>
                        <th className="table-right">{vi ? 'Sao chép' : 'Copy'}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {TELEGRAM_AI_COMMANDS.map((cmd) => (
                        <tr key={cmd.usage}>
                          <td className="dt-nowrap">
                            <code className="mcp-tool-name">{cmd.usage}</code>
                          </td>
                          <td>{vi ? cmd.vi : cmd.en}</td>
                          <td className="table-right dt-nowrap">
                            <button
                              type="button"
                              className="ov-copy-mini"
                              onClick={() => handleCopy(cmd.usage)}
                            >
                              {copiedCmd === cmd.usage ? <IconCheck size={11} /> : <IconCopy size={11} />}
                              <span>{copiedCmd === cmd.usage ? t('copied') : t('copy')}</span>
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
            </div>
          )}
        </>
      ) : null}
    </>
  )
}
