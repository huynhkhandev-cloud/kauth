import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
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
  IconAlertTriangle,
  IconCheck,
  IconClock,
  IconCopy,
  IconGlobe,
  IconKeyRound,
  IconLayers,
  IconPlus,
  IconRefreshCw,
  IconSearch,
  IconSend,
  IconShieldCheck,
  IconTerminal,
  IconTrash,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RowActionMenu, type RowActionItem } from '@/shared/ui/RowActionMenu.tsx'
import { SecretRevealBox } from '@/shared/ui/SecretRevealBox.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import {
  formatAuditAction,
  formatAuditMetadata,
  formatRelativeTime,
  formatShortDate,
  formatTimeRemaining,
  formatUtcTimestamp,
} from '@/shared/utils/format.ts'
import {
  createMcpToken,
  getMcpInfo,
  listMcpTokens,
  revokeMcpToken,
  runMcpPlayground,
  type McpInfoResponse,
  type McpScope,
  type McpTokenView,
  type McpToolInfo,
} from '../api/mcp.api.ts'

type McpTab = 'tokens' | 'playground' | 'clients' | 'activity'
type ClientKind = 'codex' | 'claudeCode' | 'cursor' | 'vscode' | 'antigravity' | 'claude' | 'curl'

interface TerminalCommandBlock {
  id: string
  badge: string
  comment: string
  command: string
}

interface ClientSnippet {
  filename: string
  mode: 'terminal' | 'json'
  code: string
  blocks?: TerminalCommandBlock[]
}

function buildClientConfig(
  kind: ClientKind,
  endpoint: string,
  tokenPlaceholder: string,
  sampleToolName: string,
  personal: boolean,
  vi: boolean,
): ClientSnippet {
  const serverKey = personal ? 'k-sso-personal' : 'k-sso-iam'
  if (kind === 'codex') {
    const oauthCmd = `codex mcp add ${serverKey} --url ${endpoint}`
    const bearerCmd = [
      `export KSSO_MCP_TOKEN="${tokenPlaceholder}"`,
      `codex mcp add ${serverKey} --url ${endpoint} --bearer-token-env-var KSSO_MCP_TOKEN`,
    ].join('\n')
    const blocks: TerminalCommandBlock[] = [
      {
        id: 'codex-oauth',
        badge: vi ? 'OAuth 2.1 · Khuyên dùng' : 'OAuth 2.1 · Recommended',
        comment: vi
          ? 'Đăng nhập trực tiếp qua trình duyệt bằng OAuth 2.1 + PKCE + DCR'
          : 'Browser sign-in via OAuth 2.1 + PKCE + Dynamic Client Registration',
        command: oauthCmd,
      },
      {
        id: 'codex-bearer',
        badge: 'Bearer Token',
        comment: vi
          ? 'Hoặc dùng Static Bearer Token (không cần mở trình duyệt)'
          : 'Or authenticate with a static Bearer token via env var',
        command: bearerCmd,
      },
    ]
    return {
      filename: 'zsh — codex-cli.sh',
      mode: 'terminal',
      code: blocks.map((b) => `# ${b.comment}\n${b.command}`).join('\n\n'),
      blocks,
    }
  }
  if (kind === 'claudeCode') {
    const oauthCmd = `claude mcp add --transport http ${serverKey} ${endpoint}`
    const bearerCmd = [
      `claude mcp add --transport http ${serverKey} ${endpoint} \\`,
      `  --header "Authorization: Bearer ${tokenPlaceholder}"`,
    ].join('\n')
    const blocks: TerminalCommandBlock[] = [
      {
        id: 'claude-oauth',
        badge: vi ? 'OAuth 2.1 · Khuyên dùng' : 'OAuth 2.1 · Recommended',
        comment: vi
          ? 'Kết nối HTTP OAuth 2.1 tự động (RFC 9728 + RFC 7591)'
          : 'Automatic OAuth 2.1 browser sign-in (RFC 9728 + RFC 7591)',
        command: oauthCmd,
      },
      {
        id: 'claude-bearer',
        badge: 'Bearer Token',
        comment: vi
          ? 'Hoặc gắn header Bearer Token cố định'
          : 'Or attach a static Bearer token header',
        command: bearerCmd,
      },
    ]
    return {
      filename: 'zsh — claude-code.sh',
      mode: 'terminal',
      code: blocks.map((b) => `# ${b.comment}\n${b.command}`).join('\n\n'),
      blocks,
    }
  }
  if (kind === 'cursor') {
    return {
      filename: '.cursor/mcp.json',
      mode: 'json',
      code: JSON.stringify(
        {
          mcpServers: {
            [serverKey]: {
              url: endpoint,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2,
      ),
    }
  }
  if (kind === 'vscode') {
    return {
      filename: '.vscode/mcp.json',
      mode: 'json',
      code: JSON.stringify(
        {
          servers: {
            [serverKey]: {
              type: 'http',
              url: endpoint,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2,
      ),
    }
  }
  if (kind === 'claude') {
    return {
      filename: 'claude_desktop_config.json',
      mode: 'json',
      code: JSON.stringify(
        {
          mcpServers: {
            [serverKey]: {
              command: 'npx',
              args: [
                '-y',
                'mcp-remote',
                endpoint,
                '--header',
                `Authorization:Bearer ${tokenPlaceholder}`,
              ],
            },
          },
        },
        null,
        2,
      ),
    }
  }
  if (kind === 'antigravity') {
    return {
      filename: 'mcp_config.json',
      mode: 'json',
      code: JSON.stringify(
        {
          mcpServers: {
            [serverKey]: {
              serverUrl: endpoint,
              headers: {
                Authorization: `Bearer ${tokenPlaceholder}`,
              },
            },
          },
        },
        null,
        2,
      ),
    }
  }
  const blocks: TerminalCommandBlock[] = [
    {
      id: 'curl-prm',
      badge: 'RFC 9728',
      comment: vi
        ? '1. Khám phá Protected Resource Metadata'
        : '1. Discover RFC 9728 Protected Resource Metadata',
      command: `curl -s "${endpoint.replace(/\/mcp$/, '')}/.well-known/oauth-protected-resource" | jq .`,
    },
    {
      id: 'curl-init',
      badge: 'initialize',
      comment: vi
        ? '2. Khởi tạo phiên MCP (JSON-RPC 2.0 Streamable HTTP)'
        : '2. Initialize MCP session (JSON-RPC 2.0 Streamable HTTP)',
      command: [
        `curl -s -X POST "${endpoint}" \\`,
        '  -H "Content-Type: application/json" \\',
        '  -H "Accept: application/json" \\',
        `  -H "Authorization: Bearer ${tokenPlaceholder}" \\`,
        '  -d \'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"1.0"}}}\' | jq .',
      ].join('\n'),
    },
    {
      id: 'curl-call',
      badge: sampleToolName,
      comment: vi
        ? `3. Gọi MCP tool (${sampleToolName})`
        : `3. Call an MCP tool (${sampleToolName})`,
      command: [
        `curl -s -X POST "${endpoint}" \\`,
        '  -H "Content-Type: application/json" \\',
        `  -H "Authorization: Bearer ${tokenPlaceholder}" \\`,
        `  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"${sampleToolName}","arguments":{}}}' | jq .`,
      ].join('\n'),
    },
  ]
  return {
    filename: 'zsh — streamable-http.sh',
    mode: 'terminal',
    code: blocks.map((b) => `# ${b.comment}\n${b.command}`).join('\n\n'),
    blocks,
  }
}

  interface AdminMcpPageProps {
    personal?: boolean
  }

  export function AdminMcpPage({ personal = false }: AdminMcpPageProps) {
    const { locale, t } = useI18n()
    const vi = locale === 'vi'
    const flight = useSingleFlight()
    const defaultToolName = personal ? 'ksso_me_profile' : 'ksso_get_overview'

    const [tab, setTab] = useState<McpTab>('tokens')
    const [info, setInfo] = useState<McpInfoResponse | null>(null)
    const [tokens, setTokens] = useState<McpTokenView[]>([])
    const [loading, setLoading] = useState(true)
    const [refreshing, setRefreshing] = useState(false)
    const [copiedKey, setCopiedKey] = useState<string | null>(null)
    const [banner, setBanner] = useState<{
      tone: 'success' | 'danger'
      message: string
      requestId?: string
    } | null>(null)
    const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

    // Create Token Modal
    const [createOpen, setCreateOpen] = useState(false)
    const [tokenName, setTokenName] = useState('')
    const [tokenDesc, setTokenDesc] = useState('')
    const [expiresInDays, setExpiresInDays] = useState('30')
    const [selectedScopes, setSelectedScopes] = useState<McpScope[]>([])
    const [createError, setCreateError] = useState<{ message: string; requestId?: string } | null>(null)
    const [freshToken, setFreshToken] = useState<{ token: string; record: McpTokenView } | null>(null)

    // Revoke Token Confirmation
    const [revokeTarget, setRevokeTarget] = useState<McpTokenView | null>(null)

    // Playground state
    const [toolSearch, setToolSearch] = useState('')
    const [activeToolName, setActiveToolName] = useState(defaultToolName)
    const [argsJson, setArgsJson] = useState('{}')
    const [playPending, setPlayPending] = useState(false)
    const [playError, setPlayError] = useState<string | null>(null)
    const [playResult, setPlayResult] = useState<{
      tool: string
      durationMs: number
      output: string
    } | null>(null)

    // Quickstart client selector
    const [clientKind, setClientKind] = useState<ClientKind>('codex')

    useEffect(() => {
      return () => {
        setFreshToken(null)
      }
    }, [])

    const loadAll = useCallback(
      async (signal?: AbortSignal, silent = false) => {
        if (silent) setRefreshing(true)
        else setLoading(true)
        setStepUpState(null)
        try {
          const [mcpInfo, tokenList] = await Promise.all([
            getMcpInfo(personal, signal),
            listMcpTokens(personal, signal),
          ])
          setInfo(mcpInfo)
          setTokens(tokenList.items)
          setSelectedScopes((prev) => {
            if (prev.length > 0) return prev
            return mcpInfo.availableScopes
              .filter((s) => s.permitted && s.category === 'read')
              .map((s) => s.scope)
          })
        } catch (err) {
          if (!signal?.aborted) {
            if (isStepUpError(err)) {
              setStepUpState({ requirePassword: isPasswordStepUpError(err) })
            } else {
              const errInfo = errorSummary(err, locale)
              setBanner({ tone: 'danger', message: errInfo.message, requestId: errInfo.requestId })
            }
          }
        } finally {
          if (!signal?.aborted) {
            setLoading(false)
            setRefreshing(false)
          }
        }
      },
      [locale, personal],
    )

    useEffect(() => {
      const controller = new AbortController()
      void loadAll(controller.signal)
      return () => controller.abort()
    }, [loadAll])

    const handleCopy = async (key: string, value: string) => {
      try {
        await navigator.clipboard.writeText(value)
        setCopiedKey(key)
        window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000)
      } catch {
        setCopiedKey(null)
      }
    }

    const handleMutationError = (err: unknown) => {
      if (isStepUpError(err)) {
        setStepUpState({ requirePassword: isPasswordStepUpError(err) })
        setBanner(null)
        return
      }
      const errInfo = errorSummary(err, locale)
      setBanner({ tone: 'danger', message: errInfo.message, requestId: errInfo.requestId })
    }

    const handleCreateToken = async (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault()
      setCreateError(null)
      if (tokenName.trim().length < 2) {
        setCreateError({
          message: vi ? 'Tên token cần tối thiểu 2 ký tự.' : 'Token name must be at least 2 characters.',
        })
        return
      }
      if (selectedScopes.length === 0) {
        setCreateError({
          message: vi ? 'Hãy chọn ít nhất một phạm vi quyền MCP.' : 'Select at least one MCP scope.',
        })
        return
      }
      setBanner(null)
      setStepUpState(null)
      await flight.run(async () => {
        try {
          const created = await createMcpToken(
            {
              name: tokenName.trim(),
              description: tokenDesc.trim() || undefined,
              scopes: selectedScopes,
              expiresInDays: Number(expiresInDays) || 30,
            },
            personal,
          )
          setCreateOpen(false)
          setTokenName('')
          setTokenDesc('')
          setFreshToken(created)
          await loadAll(undefined, true)
        } catch (err) {
          if (isStepUpError(err)) {
            setCreateOpen(false)
            handleMutationError(err)
          } else {
            setCreateError(errorSummary(err, locale))
          }
        }
      })
    }

    const handleConfirmRevoke = async () => {
      if (!revokeTarget) return
      const target = revokeTarget
      setRevokeTarget(null)
      setBanner(null)
      setStepUpState(null)
      await flight.run(async () => {
        try {
          await revokeMcpToken(target.id, personal)
          setBanner({
            tone: 'success',
            message: vi
              ? `Đã thu hồi MCP Token "${target.name}". Mọi AI client đang dùng token này sẽ bị chặn ngay lập tức.`
              : `Revoked MCP token "${target.name}". Any AI client using it is immediately blocked.`,
          })
          await loadAll(undefined, true)
        } catch (err) {
          handleMutationError(err)
        }
      })
    }

    const filteredTools = useMemo(() => {
      if (!info) return []
      const q = toolSearch.trim().toLowerCase()
      if (!q) return info.tools
      return info.tools.filter(
        (tool) =>
          tool.name.toLowerCase().includes(q) ||
          tool.title.toLowerCase().includes(q) ||
          tool.description.toLowerCase().includes(q) ||
          tool.scope.toLowerCase().includes(q),
      )
    }, [info, toolSearch])

    const selectedTool: McpToolInfo | null = useMemo(() => {
      if (!info) return null
      return info.tools.find((tItem) => tItem.name === activeToolName) ?? info.tools[0] ?? null
    }, [activeToolName, info])

    const handleSelectTool = (tool: McpToolInfo) => {
      setActiveToolName(tool.name)
      setArgsJson(JSON.stringify(tool.sampleArgs, null, 2))
      setPlayError(null)
      setPlayResult(null)
    }

    const handleRunPlayground = async () => {
      if (!selectedTool) return
      setPlayError(null)
      setPlayResult(null)
      let parsedArgs: Record<string, unknown> = {}
      try {
        const parsed: unknown = argsJson.trim() ? JSON.parse(argsJson) : {}
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('JSON object required')
        }
        parsedArgs = parsed as Record<string, unknown>
      } catch {
        setPlayError(
          vi
            ? 'Tham số đầu vào phải là một đối tượng JSON hợp lệ (VD: {"limit": 10}).'
            : 'Input arguments must be a valid JSON object (e.g. {"limit": 10}).',
        )
        return
      }

      setPlayPending(true)
      try {
        const res = await runMcpPlayground(selectedTool.name, parsedArgs, personal)
        setPlayResult({
          tool: res.tool,
          durationMs: res.durationMs,
          output: JSON.stringify(res.result, null, 2),
        })
      } catch (err) {
        setPlayError(errorSummary(err, locale).message)
      } finally {
        setPlayPending(false)
      }
    }

    const expiryOptions = useMemo(
      () => [
        { value: '7', label: vi ? '7 ngày' : '7 days', description: vi ? 'Ngắn hạn cho tác vụ tạm' : 'Short-lived sprint' },
        { value: '30', label: vi ? '30 ngày (Khuyên dùng)' : '30 days (Recommended)', description: vi ? 'Chu kỳ xoay vòng tiêu chuẩn' : 'Standard rotation cycle' },
        { value: '90', label: vi ? '90 ngày' : '90 days', description: vi ? 'Theo quý vận hành' : 'Quarterly rotation' },
        { value: '365', label: vi ? '365 ngày' : '365 days', description: vi ? 'Tích hợp hệ thống dài hạn' : 'Long-lived integration' },
      ],
      [vi],
    )

    const toggleScope = (scope: McpScope) => {
      setSelectedScopes((prev) =>
        prev.includes(scope) ? prev.filter((s) => s !== scope) : [...prev, scope],
      )
    }

    const permittedToolsCount = info ? info.tools.filter((x) => x.permitted).length : 0
    const writeToolsCount = info ? info.tools.filter((x) => x.permitted && !x.readOnly).length : 0
    const snippet = info
      ? buildClientConfig(
          clientKind,
          info.endpoints.mcpEndpoint,
          freshToken?.token ?? 'ksso_mcp_YOUR_ACCESS_TOKEN',
          defaultToolName,
          personal,
          vi,
        )
      : null

    return (
    <>
        {/* Sculpted Monochrome MCP Control Plane Hero */}
        <section className="ov-hero" aria-label={vi ? 'Trung tâm MCP Server & AI' : 'MCP Server & AI Control Plane'}>
          <div className="ov-hero-identity">
            <div className="ov-hero-avatar-wrap">
              <span className="ov-hero-avatar" aria-hidden="true">
                <IconTerminal size={24} />
              </span>
              <span className="ov-hero-presence" aria-hidden="true" />
            </div>
            <div className="ov-hero-copy">
              <span className="ov-hero-eyebrow">
                {personal
                  ? 'Personal MCP · Streamable HTTP · RFC 9728'
                  : 'Organization MCP · Streamable HTTP · RFC 9728'}
              </span>
              <h1 className="ov-hero-title">
                {personal
                  ? vi
                    ? 'MCP cá nhân & AI Agents'
                    : 'Personal MCP & AI Agents'
                  : vi
                    ? 'MCP Server quản trị tổ chức'
                    : 'Organization MCP Server'}
              </h1>
              <div className="ov-hero-meta">
                <span className="badge badge--success">
                  <IconShieldCheck size={12} />
                  <span>MCP {info?.endpoints.protocolVersion ?? '2025-06-18'}</span>
                </span>
                {personal && (
                  <span className="ov-meta-pill">
                    <span>
                      {vi
                        ? 'Chỉ truy cập tài khoản & ứng dụng của riêng bạn'
                        : 'Strictly isolated to your own account & apps'}
                    </span>
                  </span>
                )}
                {info && (
                  <span className="ap-issuer-pill">
                    <span className="ap-issuer-url">{info.endpoints.mcpEndpoint}</span>
                    <button
                      type="button"
                      className="ov-copy-mini"
                      onClick={() => void handleCopy('endpoint', info.endpoints.mcpEndpoint)}
                    >
                      {copiedKey === 'endpoint' ? <IconCheck size={11} /> : <IconCopy size={11} />}
                      <span>{copiedKey === 'endpoint' ? t('copied') : t('copy')}</span>
                    </button>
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
              onClick={() => void loadAll(undefined, true)}
            >
              <IconRefreshCw size={14} />
              <span>
                {refreshing ? (vi ? 'Đang làm mới...' : 'Refreshing...') : vi ? 'Làm mới' : 'Refresh'}
              </span>
            </button>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={loading || flight.pending}
              onClick={() => {
                setCreateError(null)
                setCreateOpen(true)
              }}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Tạo MCP Token' : 'Issue MCP token'}</span>
            </button>
          </div>
        </section>

        {stepUpState && (
          <StepUpNotice
            destination={personal ? 'account' : 'internal'}
            requirePassword={stepUpState.requirePassword}
          />
        )}
        {banner && (
          <Alert tone={banner.tone} message={banner.message} requestId={banner.requestId} />
        )}

        {/* 4 Live KPI Bento Cards */}
        <section className="ov-kpi-grid" aria-label={vi ? 'Chỉ số MCP Server' : 'MCP server metrics'}>
          <article className="ov-kpi-card">
            <div className="ov-kpi-top">
              <span className="ov-kpi-icon-box">
                <IconKeyRound size={17} />
              </span>
              <span className="badge badge--success">{vi ? 'Hoạt động' : 'Active'}</span>
            </div>
            <div className="ov-kpi-body">
              <span className="ov-kpi-label">{vi ? 'MCP Tokens đang mở' : 'Active MCP tokens'}</span>
              <span className="ov-kpi-value">{loading ? '—' : info?.stats.activeTokens ?? 0}</span>
            </div>
            <div className="ov-kpi-foot">
              <span className="ov-kpi-foot-copy">
                {info
                  ? vi
                    ? `${info.stats.revokedTokens} đã thu hồi · ${info.stats.expiredTokens} hết hạn`
                    : `${info.stats.revokedTokens} revoked · ${info.stats.expiredTokens} expired`
                  : '—'}
              </span>
            </div>
          </article>

          <article className="ov-kpi-card">
            <div className="ov-kpi-top">
              <span className="ov-kpi-icon-box">
                <IconTerminal size={17} />
              </span>
              <span className="badge mono">JSON-RPC 2.0</span>
            </div>
            <div className="ov-kpi-body">
              <span className="ov-kpi-label">{vi ? 'MCP Tools khả dụng' : 'Available MCP tools'}</span>
              <span className="ov-kpi-value">{loading ? '—' : permittedToolsCount}</span>
            </div>
            <div className="ov-kpi-foot">
              <span className="ov-kpi-foot-copy">
                {vi
                  ? `${permittedToolsCount - writeToolsCount} chỉ đọc · ${writeToolsCount} thao tác ghi`
                  : `${permittedToolsCount - writeToolsCount} read-only · ${writeToolsCount} remediation`}
              </span>
            </div>
          </article>

          <article className="ov-kpi-card">
            <div className="ov-kpi-top">
              <span className="ov-kpi-icon-box">
                <IconLayers size={17} />
              </span>
              <span className="badge">RFC 9728</span>
            </div>
            <div className="ov-kpi-body">
              <span className="ov-kpi-label">{vi ? 'Resources & Prompts' : 'Resources & prompts'}</span>
              <span className="ov-kpi-value">
                {loading ? '—' : `${info?.resources.length ?? 0} · ${info?.prompts.length ?? 0}`}
              </span>
            </div>
            <div className="ov-kpi-foot">
              <span className="ov-kpi-foot-copy">
                {vi ? 'Ngữ cảnh trực tiếp & workflow bảo mật' : 'Live URI resources & audit prompts'}
              </span>
            </div>
          </article>

          <article className="ov-kpi-card">
            <div className="ov-kpi-top">
              <span className="ov-kpi-icon-box">
                <IconActivity size={17} />
              </span>
              <span className="badge">24h</span>
            </div>
            <div className="ov-kpi-body">
              <span className="ov-kpi-label">{vi ? 'Lượt gọi Tool (24h)' : 'Tool calls (24h)'}</span>
              <span className="ov-kpi-value">{loading ? '—' : info?.stats.calls24h ?? 0}</span>
            </div>
            <div className="ov-kpi-foot">
              <span className="ov-kpi-foot-copy">
                {info
                  ? vi
                    ? `Tổng ${info.stats.totalInvocations} lượt xác thực Bearer`
                    : `${info.stats.totalInvocations} total bearer calls`
                  : '—'}
              </span>
            </div>
          </article>
        </section>

        {/* 4-Tab MCP Control Plane */}
        <div className="apd-tabs" role="tablist" aria-label={vi ? 'Mục quản trị MCP' : 'MCP control tabs'}>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'tokens'}
            className={tab === 'tokens' ? 'apd-tab apd-tab--active' : 'apd-tab'}
            onClick={() => setTab('tokens')}
          >
            <IconKeyRound size={14} />
            <span>{vi ? 'MCP Access Tokens' : 'Access tokens'}</span>
            <span className="apd-tab-count">{tokens.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'playground'}
            className={tab === 'playground' ? 'apd-tab apd-tab--active' : 'apd-tab'}
            onClick={() => setTab('playground')}
          >
            <IconTerminal size={14} />
            <span>{vi ? 'Tools & Live Playground' : 'Tools & playground'}</span>
            <span className="apd-tab-count">{info?.tools.length ?? 0}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'clients'}
            className={tab === 'clients' ? 'apd-tab apd-tab--active' : 'apd-tab'}
            onClick={() => setTab('clients')}
          >
            <IconGlobe size={14} />
            <span>{vi ? 'Kết nối Client AI' : 'Connect AI clients'}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'activity'}
            className={tab === 'activity' ? 'apd-tab apd-tab--active' : 'apd-tab'}
            onClick={() => setTab('activity')}
          >
            <IconActivity size={14} />
            <span>{vi ? 'Nhật ký MCP' : 'MCP audit'}</span>
            <span className="apd-tab-count">{info?.recentActivity.length ?? 0}</span>
          </button>
        </div>

        {loading ? (
          <div className="panel">
            <div className="loading-screen">
              {vi ? 'Đang tải cấu hình MCP Server...' : 'Loading MCP server control plane...'}
            </div>
          </div>
        ) : (
          info && (
          <>
              {/* TAB 1: Scoped MCP Tokens */}
              {tab === 'tokens' && (
                <section className="panel ov-card ov-card--full dt-panel">
                  <div className="panel-header">
                    <div className="ov-card-head">
                      <span className="ov-card-icon">
                        <IconKeyRound size={16} />
                      </span>
                      <div>
                        <h2 className="panel-title">
                          {vi ? 'Danh sách MCP Access Tokens' : 'Scoped MCP access tokens'}
                        </h2>
                        <p className="panel-subtitle">
                          {personal
                            ? vi
                              ? 'Mỗi token được băm HMAC an toàn, chỉ truy cập tài khoản, thiết bị và ứng dụng OIDC do bạn sở hữu và có thể thu hồi tức thì.'
                              : 'Tokens are HMAC-hashed at rest, strictly isolated to your own account, devices, and personal OIDC apps, and revocable instantaneously.'
                            : vi
                              ? 'Mỗi token được băm HMAC an toàn, ràng buộc phạm vi theo vai trò hiện hành của người cấp và có thể thu hồi tức thì.'
                              : 'Tokens are HMAC-hashed at rest, bounded by the owner’s live RBAC roles, and revocable instantaneously.'}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={flight.pending}
                      onClick={() => {
                        setCreateError(null)
                        setCreateOpen(true)
                      }}
                    >
                      <IconPlus size={14} />
                      <span>{vi ? 'Tạo token mới' : 'New token'}</span>
                    </button>
                  </div>

                  {tokens.length === 0 ? (
                    <div className="ov-empty">
                      <span className="ov-empty-emblem" aria-hidden="true">
                        <IconKeyRound size={22} />
                      </span>
                      <h3 className="ov-empty-title">
                        {vi ? 'Chưa có MCP Access Token nào' : 'No MCP access tokens issued yet'}
                      </h3>
                      <p className="ov-empty-desc">
                        {personal
                          ? vi
                            ? 'Tạo một token cá nhân giới hạn phạm vi (ví dụ chỉ đọc hồ sơ 2FA, thiết bị đăng nhập hoặc ứng dụng OIDC của bạn) để kết nối Cursor, Claude Desktop, VS Code hoặc Antigravity.'
                            : 'Issue a personal least-privilege token (e.g. read your 2FA posture, active devices, or personal OIDC apps) to connect Cursor, Claude Desktop, VS Code, or Antigravity.'
                          : vi
                            ? 'Tạo một token giới hạn phạm vi (ví dụ chỉ đọc danh bạ và audit) để kết nối Cursor, Claude Desktop, VS Code hoặc Antigravity với K-SSO.'
                            : 'Issue a least-privilege token to connect Cursor, Claude Desktop, VS Code, or Antigravity to K-SSO.'}
                      </p>
                      <button
                        type="button"
                        className="btn btn--primary btn--sm"
                        onClick={() => setCreateOpen(true)}
                      >
                        <IconPlus size={14} />
                        <span>{vi ? 'Tạo MCP Token đầu tiên' : 'Issue first MCP token'}</span>
                      </button>
                    </div>
                  ) : (
                    <div className="dt-wrap">
                      <table className="table">
                        <thead>
                          <tr>
                            <th>{vi ? 'Tên token & tiền tố' : 'Token'}</th>
                            <th>{vi ? 'Trạng thái' : 'Status'}</th>
                            <th>{vi ? 'Phạm vi (Scopes)' : 'Scopes'}</th>
                            <th>{vi ? 'Người cấp' : 'Owner'}</th>
                            <th>{vi ? 'Sử dụng' : 'Usage'}</th>
                            <th>{vi ? 'Hết hạn' : 'Expires'}</th>
                            <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {tokens.map((tk, idx) => {
                            const menuItems: RowActionItem[] =
                              tk.status === 'active'
                                ? [
                                  {
                                    id: 'revoke',
                                    label: vi ? 'Thu hồi token ngay' : 'Revoke token immediately',
                                    icon: <IconTrash size={14} />,
                                    tone: 'danger',
                                    disabled: flight.pending,
                                    onSelect: () => setRevokeTarget(tk),
                                  },
                                ]
                                : []
                            return (
                              <tr key={tk.id}>
                                <td>
                                  <div className="dt-entity-copy">
                                    <span className="dt-entity-name" title={tk.name}>
                                      {tk.name}
                                    </span>
                                    <span className="dt-entity-sub mono" title={tk.description || tk.prefix}>
                                      {tk.prefix}
                                      {tk.description ? ` · ${tk.description}` : ''}
                                    </span>
                                  </div>
                                </td>
                                <td className="dt-nowrap">
                                  <span className="dt-status">
                                    <span
                                      className={
                                        tk.status === 'active'
                                          ? 'dt-dot dt-dot--success'
                                          : tk.status === 'revoked'
                                            ? 'dt-dot dt-dot--danger'
                                            : 'dt-dot'
                                      }
                                      aria-hidden="true"
                                    />
                                    <span>
                                      {tk.status === 'active'
                                        ? vi
                                          ? 'Hoạt động'
                                          : 'Active'
                                        : tk.status === 'revoked'
                                          ? vi
                                            ? 'Đã thu hồi'
                                            : 'Revoked'
                                          : vi
                                            ? 'Hết hạn'
                                            : 'Expired'}
                                    </span>
                                  </span>
                                </td>
                                <td className="dt-nowrap">
                                  <div className="dt-chips" title={tk.scopes.join(', ')}>
                                    {tk.scopes[0] && (
                                      <span className="dt-pill dt-pill--muted">{tk.scopes[0]}</span>
                                    )}
                                    {tk.scopes.length > 1 && (
                                      <span className="dt-pill dt-pill--muted">
                                        +{tk.scopes.length - 1}
                                      </span>
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <span
                                    className="dt-truncate dt-truncate--sm hint"
                                    title={tk.ownerEmail ?? tk.ownerId}
                                  >
                                    {tk.ownerEmail ?? tk.ownerId}
                                  </span>
                                </td>
                                <td className="dt-num">
                                  <div className="dt-time">
                                    <span className="dt-time-main">
                                      {tk.usageCount} {vi ? 'lượt' : 'calls'}
                                    </span>
                                    <span className="dt-time-sub">
                                      {tk.lastUsedAt
                                        ? formatRelativeTime(tk.lastUsedAt, locale)
                                        : vi
                                          ? 'Chưa gọi'
                                          : 'Never used'}
                                    </span>
                                  </div>
                                </td>
                                <td className="dt-num">
                                  <div className="dt-time">
                                    <span className="dt-time-main">
                                      {tk.status === 'active'
                                        ? formatTimeRemaining(tk.expiresAt, locale)
                                        : formatShortDate(tk.expiresAt, locale)}
                                    </span>
                                    <span className="dt-time-sub">
                                      {formatShortDate(tk.expiresAt, locale)}
                                    </span>
                                  </div>
                                </td>
                                <td className="table-right dt-nowrap">
                                  <div className="dt-actions">
                                    {menuItems.length > 0 ? (
                                      <RowActionMenu
                                        label={vi ? `Thao tác cho ${tk.name}` : `Actions for ${tk.name}`}
                                        items={menuItems}
                                        dropUp={tokens.length > 2 && idx >= tokens.length - 2}
                                        disabled={flight.pending}
                                      />
                                    ) : (
                                      <span className="hint">—</span>
                                    )}
                                  </div>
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

              {/* TAB 2: Tools Catalog & Interactive Live Playground */}
              {tab === 'playground' && (
                <>
                  <div className="mcp-split mb-20">
                    {/* Left: Tool Catalog */}
                    <section className="panel ov-card">
                      <div className="panel-header">
                        <div className="ov-card-head">
                          <span className="ov-card-icon">
                            <IconTerminal size={16} />
                          </span>
                          <div>
                            <h2 className="panel-title">
                              {vi ? 'Danh mục MCP Tools' : 'MCP tools catalog'}
                            </h2>
                            <p className="panel-subtitle">
                              {vi
                                ? 'Chọn bất kỳ tool nào để xem schema và chạy thử trực tiếp.'
                                : 'Select any tool to inspect its schema and test it live.'}
                            </p>
                          </div>
                        </div>
                      </div>

                      <div className="ap-toolbar">
                        <div className="field-box ap-search-box w-full">
                          <span className="field-box-icon">
                            <IconSearch size={14} />
                          </span>
                          <input
                            type="text"
                            className="field-box-input"
                            value={toolSearch}
                            onChange={(event) => setToolSearch(event.target.value)}
                            placeholder={vi ? 'Lọc theo tên tool hoặc scope...' : 'Filter by tool name or scope...'}
                          />
                          {toolSearch && (
                            <button
                              type="button"
                              className="field-box-clear"
                              aria-label={vi ? 'Xóa tìm kiếm' : 'Clear'}
                              onClick={() => setToolSearch('')}
                            >
                              <IconX size={13} />
                            </button>
                          )}
                        </div>
                      </div>

                      <ul className="mcp-tool-list">
                        {filteredTools.map((tool) => {
                          const isActive = selectedTool?.name === tool.name
                          return (
                            <li key={tool.name}>
                              <button
                                type="button"
                                className={
                                  isActive ? 'mcp-tool-item mcp-tool-item--active' : 'mcp-tool-item'
                                }
                                onClick={() => handleSelectTool(tool)}
                              >
                                <div className="mcp-tool-head">
                                  <span className="mcp-tool-name">{tool.name}</span>
                                  <div className="dt-chips">
                                    <span
                                      className={
                                        tool.destructive
                                          ? 'dt-pill dt-pill--warning'
                                          : 'dt-pill dt-pill--success'
                                      }
                                    >
                                      {tool.destructive
                                        ? vi
                                          ? 'Ghi'
                                          : 'Write'
                                        : vi
                                          ? 'Đọc'
                                          : 'Read'}
                                    </span>
                                    <span className="dt-pill dt-pill--muted">{tool.scope}</span>
                                  </div>
                                </div>
                                <span className="mcp-tool-desc">{tool.description}</span>
                              </button>
                            </li>
                          )
                        })}
                      </ul>
                    </section>

                    {/* Right: Interactive Live Tester */}
                    <section className="panel ov-card">
                      <div className="panel-header">
                        <div className="ov-card-head">
                          <span className="ov-card-icon">
                            <IconSend size={16} />
                          </span>
                          <div>
                            <h2 className="panel-title mono">
                              {selectedTool?.name ?? 'tools/call'}
                            </h2>
                            <p className="panel-subtitle">
                              {selectedTool?.title ?? (vi ? 'Chạy thử MCP Tool' : 'Live tool tester')}
                            </p>
                          </div>
                        </div>
                        {selectedTool && (
                          <span className="badge mono">{selectedTool.scope}</span>
                        )}
                      </div>

                      {selectedTool && (
                        <div className="panel-body form-stack">
                          <p className="page-desc">{selectedTool.description}</p>

                          {!selectedTool.readOnly && (
                            <div className="ses-modal-warn">
                              <IconAlertTriangle size={16} />
                              <span>
                                {vi
                                  ? 'Tool có tác động ghi/thu hồi chỉ được gọi qua MCP Bearer Token từ AI client bên ngoài để bảo đảm kiểm toán rõ ràng.'
                                  : 'Destructive remediation tools must be invoked via an authenticated MCP Bearer token from an external AI client.'}
                              </span>
                            </div>
                          )}

                          <div className="field">
                            <div className="field-row">
                              <label className="label" htmlFor="mcp-args-json">
                                {vi ? 'Tham số JSON (arguments)' : 'Arguments (JSON)'}
                              </label>
                              <button
                                type="button"
                                className="ov-copy-mini"
                                onClick={() =>
                                  setArgsJson(JSON.stringify(selectedTool.sampleArgs, null, 2))
                                }
                              >
                                {vi ? 'Khôi phục mẫu' : 'Reset sample'}
                              </button>
                            </div>
                            <textarea
                              id="mcp-args-json"
                              className="mcp-code-input"
                              value={argsJson}
                              disabled={playPending || !selectedTool.readOnly}
                              onChange={(event) => setArgsJson(event.target.value)}
                            />
                          </div>

                          <div className="btn-group">
                            <button
                              type="button"
                              className="btn btn--primary btn--sm"
                              disabled={playPending || !selectedTool.readOnly || !selectedTool.permitted}
                              onClick={() => void handleRunPlayground()}
                            >
                              <IconSend size={13} />
                              <span>
                                {playPending
                                  ? vi
                                    ? 'Đang thực thi...'
                                    : 'Executing...'
                                  : vi
                                    ? 'Chạy thử tools/call'
                                    : 'Run tools/call'}
                              </span>
                            </button>
                            {playResult && (
                              <button
                                type="button"
                                className="btn btn--secondary btn--sm"
                                onClick={() => void handleCopy('playOut', playResult.output)}
                              >
                                {copiedKey === 'playOut' ? (
                                  <IconCheck size={13} />
                                ) : (
                                  <IconCopy size={13} />
                                )}
                                <span>{copiedKey === 'playOut' ? t('copied') : t('copy')}</span>
                              </button>
                            )}
                          </div>

                          {playError && <Alert tone="danger" message={playError} />}

                          {playResult && (
                            <div className="field">
                              <div className="field-row">
                                <span className="label">
                                  {vi ? 'Kết quả JSON trả về' : 'Structured response'}
                                </span>
                                <span className="badge badge--success mono">
                                  200 OK · {playResult.durationMs}ms
                                </span>
                              </div>
                              <pre className="mcp-output-pre">{playResult.output}</pre>
                            </div>
                          )}
                        </div>
                      )}
                    </section>
                  </div>

                  {/* Resources & Prompts Reference Grid */}
                  <div className="db-grid-2">
                    <section className="panel ov-card">
                      <div className="panel-header">
                        <div className="ov-card-head">
                          <span className="ov-card-icon">
                            <IconLayers size={16} />
                          </span>
                          <div>
                            <h2 className="panel-title">
                              {vi ? 'MCP Resources (URI tĩnh & trực tiếp)' : 'MCP Resources'}
                            </h2>
                            <p className="panel-subtitle">
                              {vi
                                ? 'Đọc trực tiếp qua phương thức resources/list và resources/read.'
                                : 'Readable via resources/list and resources/read.'}
                            </p>
                          </div>
                        </div>
                      </div>
                      <div className="panel-body">
                        <div className="adm-kv-list">
                          {info.resources.map((res) => (
                            <div key={res.uri} className="adm-kv-row">
                              <div className="dt-entity-copy">
                                <code className="mcp-tool-name">{res.uri}</code>
                                <span className="hint">{res.description}</span>
                              </div>
                              <span className="dt-pill dt-pill--muted">{res.scope}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </section>

                    <section className="panel ov-card">
                      <div className="panel-header">
                        <div className="ov-card-head">
                          <span className="ov-card-icon">
                            <IconShieldCheck size={16} />
                          </span>
                          <div>
                            <h2 className="panel-title">
                              {vi ? 'MCP Prompts (Kịch bản bảo mật sẵn)' : 'MCP Prompts'}
                            </h2>
                            <p className="panel-subtitle">
                              {vi
                                ? 'Các quy trình phân tích rủi ro IAM tái sử dụng cho AI agent.'
                                : 'Reusable IAM investigation & integration prompts.'}
                            </p>
                          </div>
                        </div>
                      </div>
                      <div className="panel-body">
                        <div className="adm-kv-list">
                          {info.prompts.map((pr) => (
                            <div key={pr.name} className="adm-kv-row">
                              <div className="dt-entity-copy">
                                <code className="mcp-tool-name">{pr.name}</code>
                                <span className="hint">{pr.description}</span>
                              </div>
                              <span className="dt-pill dt-pill--muted">{pr.scope}</span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </section>
                  </div>
                </>
              )}

            {/* TAB 3: Connect AI Clients (Quickstart) */}
            {tab === 'clients' && snippet && (
              <div className="db-grid-2 mcp-clients-grid">
                <section className="panel ov-card mcp-client-card">
                  <div className="panel-header">
                    <div className="ov-card-head">
                      <span className="ov-card-icon">
                        <IconTerminal size={16} />
                      </span>
                      <div>
                        <h2 className="panel-title">
                          {vi ? 'Cấu hình kết nối AI Client' : 'AI client quickstart config'}
                        </h2>
                        <p className="panel-subtitle">
                          {vi
                            ? 'Chọn trình soạn thảo hoặc CLI của bạn, sao chép lệnh chạy trên terminal hoặc dán vào file cấu hình MCP.'
                            : 'Pick your CLI or MCP host, copy the terminal command, or paste into your MCP config file.'}
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="panel-body form-stack">
                    <div className="mcp-client-tabs" role="group" aria-label="MCP Client">
                      {(
                        [
                          { id: 'codex', label: 'Codex CLI' },
                          { id: 'claudeCode', label: 'Claude Code' },
                          { id: 'cursor', label: 'Cursor' },
                          { id: 'vscode', label: 'VS Code' },
                          { id: 'antigravity', label: 'Antigravity' },
                          { id: 'claude', label: 'Claude Desktop' },
                          { id: 'curl', label: 'cURL' },
                        ] as const
                      ).map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className={
                            clientKind === c.id
                              ? 'mcp-client-tab mcp-client-tab--active'
                              : 'mcp-client-tab'
                          }
                          onClick={() => setClientKind(c.id)}
                        >
                          {c.label}
                        </button>
                      ))}
                    </div>

                    <div className="mcp-term">
                      <div className="mcp-term-bar">
                        <div className="mcp-term-dots" aria-hidden="true">
                          <span className="mcp-term-dot mcp-term-dot--red" />
                          <span className="mcp-term-dot mcp-term-dot--yellow" />
                          <span className="mcp-term-dot mcp-term-dot--green" />
                        </div>
                        <span className="mcp-term-title mono">{snippet.filename}</span>
                        <button
                          type="button"
                          className={
                            copiedKey === `snip-${clientKind}`
                              ? 'mcp-term-copy mcp-term-copy--copied'
                              : 'mcp-term-copy'
                          }
                          onClick={() => void handleCopy(`snip-${clientKind}`, snippet.code)}
                        >
                          {copiedKey === `snip-${clientKind}` ? (
                            <IconCheck size={12} />
                          ) : (
                            <IconCopy size={12} />
                          )}
                          <span>
                            {copiedKey === `snip-${clientKind}` ? t('copied') : t('copy')}
                          </span>
                        </button>
                      </div>

                      {snippet.mode === 'terminal' && snippet.blocks ? (
                        <div className="mcp-term-body">
                          {snippet.blocks.map((block) => {
                            const copyId = `blk-${block.id}`
                            const isCopied = copiedKey === copyId
                            return (
                              <div key={block.id} className="mcp-term-block">
                                <div className="mcp-term-block-head">
                                  <span className="mcp-term-badge">{block.badge}</span>
                                  <button
                                    type="button"
                                    className={
                                      isCopied
                                        ? 'mcp-term-copy mcp-term-copy--copied'
                                        : 'mcp-term-copy'
                                    }
                                    onClick={() => void handleCopy(copyId, block.command)}
                                  >
                                    {isCopied ? <IconCheck size={11} /> : <IconCopy size={11} />}
                                    <span>{isCopied ? t('copied') : t('copy')}</span>
                                  </button>
                                </div>
                                <div className="mcp-term-comment mono"># {block.comment}</div>
                                <div className="mcp-term-cmd-wrap">
                                  <span className="mcp-term-prompt mono" aria-hidden="true">
                                    $
                                  </span>
                                  <pre className="mcp-term-pre">{block.command}</pre>
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      ) : (
                        <pre className="mcp-term-json">{snippet.code}</pre>
                      )}
                    </div>
                  </div>
                </section>

                <section className="panel ov-card mcp-client-card">
                  <div className="panel-header">
                    <div className="ov-card-head">
                      <span className="ov-card-icon">
                        <IconGlobe size={16} />
                      </span>
                      <div>
                        <h2 className="panel-title">
                          {vi ? 'Thông số giao thức & RFC 9728' : 'Protocol & RFC 9728 discovery'}
                        </h2>
                        <p className="panel-subtitle">
                          {vi
                            ? 'Hỗ trợ đầy đủ Streamable HTTP và OAuth 2.0 Protected Resource Metadata.'
                            : 'Standards-compliant Streamable HTTP transport & Protected Resource discovery.'}
                        </p>
                      </div>
                    </div>
                  </div>
                  <div className="panel-body">
                    <div className="mcp-ep-list">
                      {[
                        {
                          key: 'mcpUrl',
                          label: 'Streamable HTTP Endpoint',
                          val: info.endpoints.mcpEndpoint,
                        },
                        {
                          key: 'prmUrl',
                          label: 'RFC 9728 Metadata',
                          val: info.endpoints.protectedResourceMetadataUrl,
                        },
                        {
                          key: 'issuerUrl',
                          label: 'OAuth 2.1 Issuer (RFC 8414)',
                          val: info.endpoints.oidcIssuer,
                        },
                        {
                          key: 'dcrUrl',
                          label: 'Dynamic Client Registration (RFC 7591)',
                          val: `${info.endpoints.oidcIssuer}/register`,
                        },
                        {
                          key: 'protoVer',
                          label: 'Protocol Version',
                          val: info.endpoints.protocolVersion,
                        },
                      ].map((row) => (
                        <div key={row.key} className="mcp-ep-item">
                          <div className="mcp-ep-head">
                            <span className="mcp-ep-label">{row.label}</span>
                            <button
                              type="button"
                              className="ov-copy-mini"
                              onClick={() => void handleCopy(row.key, row.val)}
                            >
                              {copiedKey === row.key ? (
                                <IconCheck size={11} />
                              ) : (
                                <IconCopy size={11} />
                              )}
                              <span>{copiedKey === row.key ? t('copied') : t('copy')}</span>
                            </button>
                          </div>
                          <code className="mcp-ep-value mono">{row.val}</code>
                        </div>
                      ))}
                    </div>

                    <div className="ses-modal-warn mt-16">
                      <IconShieldCheck size={16} />
                      <span>
                        {vi
                          ? 'Mọi yêu cầu tới /mcp thiếu hoặc sai Bearer Token sẽ trả về HTTP 401 kèm header WWW-Authenticate trỏ tới /.well-known/oauth-protected-resource theo đúng chuẩn MCP 2025.'
                          : 'Unauthenticated requests to /mcp return HTTP 401 with an RFC 9728 WWW-Authenticate header pointing to /.well-known/oauth-protected-resource.'}
                      </span>
                    </div>
                  </div>
                </section>
              </div>
            )}

                                {/* TAB 4: MCP Activity & Audit Log */}
                                {tab === 'activity' && (
                                  <section className="panel ov-card ov-card--full">
                                    <div className="panel-header">
                                      <div className="ov-card-head">
                                        <span className="ov-card-icon">
                                          <IconActivity size={16} />
                                        </span>
                                        <div>
                                          <h2 className="panel-title">
                                            {vi ? 'Nhật ký gọi Tool & Vòng đời MCP Token' : 'MCP tool calls & token audit'}
                                          </h2>
                                          <p className="panel-subtitle">
                                            {vi
                                              ? 'Ghi nhận bất biến mọi lần cấp, thu hồi token và mọi lời gọi tool từ các AI agent.'
                                              : 'Immutable audit trail of token issuance, revocations, and AI agent tool invocations.'}
                                          </p>
                                        </div>
                                      </div>
                                    </div>

                                    {info.recentActivity.length === 0 ? (
                                      <div className="ov-empty">
                                        <span className="ov-empty-emblem" aria-hidden="true">
                                          <IconActivity size={22} />
                                        </span>
                                        <h3 className="ov-empty-title">
                                          {vi ? 'Chưa có hoạt động MCP nào' : 'No MCP activity recorded yet'}
                                        </h3>
                                        <p className="ov-empty-desc">
                                          {vi
                                            ? 'Khi bạn tạo MCP Token hoặc AI client gọi tool qua /mcp, toàn bộ lịch sử sẽ hiển thị tại đây.'
                                            : 'Token issuances and AI agent tool calls via /mcp will appear here in real time.'}
                                        </p>
                                      </div>
                                    ) : (
                                      <div className="table-wrap">
                                        <table className="table">
                                          <thead>
                                            <tr>
                                              <th>{vi ? 'Thời gian (UTC)' : 'Time (UTC)'}</th>
                                              <th>{vi ? 'Sự kiện MCP' : 'MCP Event'}</th>
                                              <th>{vi ? 'Kết quả' : 'Outcome'}</th>
                                              <th>{vi ? 'Chi tiết' : 'Metadata'}</th>
                                            </tr>
                                          </thead>
                                          <tbody>
                                            {info.recentActivity.map((ev) => {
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
                                                            ? 'Thất bại'
                                                            : 'Failure'}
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

                              {/* Create Scoped MCP Token Modal */}
                              <ModalDialog
                                open={createOpen}
                                wide
                                title={vi ? 'Tạo MCP Access Token mới' : 'Issue scoped MCP access token'}
                                onClose={() => setCreateOpen(false)}
                              >
                                <form className="form-stack" onSubmit={handleCreateToken}>
                                  {createError && (
                                    <Alert
                                      tone="danger"
                                      message={createError.message}
                                      requestId={createError.requestId}
                                    />
                                  )}

                                  <div className="db-grid-2">
                                    <div className="field">
                                      <label className="label" htmlFor="mcp-tk-name">
                                        {vi ? 'Tên gợi nhớ cho agent / client' : 'Token label'}
                                      </label>
                                      <div className="field-box">
                                        <span className="field-box-icon">
                                          <IconTerminal size={15} />
                                        </span>
                                        <input
                                          id="mcp-tk-name"
                                          className="field-box-input"
                                          type="text"
                                          maxLength={80}
                                          value={tokenName}
                                          disabled={flight.pending}
                                          required
                                          autoFocus
                                          placeholder={
                                            personal
                                              ? vi
                                                ? 'VD: Cursor Personal Assistant'
                                                : 'e.g. Cursor Personal Assistant'
                                              : vi
                                                ? 'VD: Cursor DevOps Agent'
                                                : 'e.g. Cursor SecOps Agent'
                                          }
                                          onChange={(event) => setTokenName(event.target.value)}
                                        />
                                      </div>
                                    </div>

                                    <div className="field">
                                      <label className="label" htmlFor="mcp-tk-exp">
                                        {vi ? 'Thời hạn hiệu lực' : 'Token expiration'}
                                      </label>
                                      <SelectField
                                        id="mcp-tk-exp"
                                        value={expiresInDays}
                                        options={expiryOptions}
                                        disabled={flight.pending}
                                        onChange={setExpiresInDays}
                                      />
                                    </div>
                                  </div>

                                  <div className="field">
                                    <label className="label" htmlFor="mcp-tk-desc">
                                      {vi ? 'Mô tả mục đích (tùy chọn)' : 'Purpose note (optional)'}
                                    </label>
                                    <div className="field-box">
                                      <span className="field-box-icon">
                                        <IconClock size={15} />
                                      </span>
                                      <input
                                        id="mcp-tk-desc"
                                        className="field-box-input"
                                        type="text"
                                        maxLength={240}
                                        value={tokenDesc}
                                        disabled={flight.pending}
                                        placeholder={
                                          personal
                                            ? vi
                                              ? 'VD: Agent kiểm tra 2FA, phiên thiết bị và lấy cấu hình OIDC ứng dụng của tôi'
                                              : 'e.g. Read-only agent for my 2FA status, devices & OIDC app setup'
                                            : vi
                                              ? 'VD: Agent chỉ đọc tra cứu audit log và tình trạng 2FA'
                                              : 'e.g. Read-only agent for MFA posture & audit review'
                                        }
                                        onChange={(event) => setTokenDesc(event.target.value)}
                                      />
                                    </div>
                                  </div>

                                  {info && (
                                    <div className="field">
                                      <div className="mcp-preset-row">
                                        <span className="label">
                                          {vi ? 'Phạm vi quyền MCP (Đặc quyền tối thiểu)' : 'MCP Scopes (Least privilege)'}
                                        </span>
                                        <div className="btn-group">
                                          <button
                                            type="button"
                                            className="ov-copy-mini"
                                            onClick={() =>
                                              setSelectedScopes(
                                                info.availableScopes
                                                  .filter((s) => s.permitted && s.category === 'read')
                                                  .map((s) => s.scope),
                                              )
                                            }
                                          >
                                            {vi ? 'Chỉ đọc (Khuyên dùng)' : 'Read-only preset'}
                                          </button>
                                          <button
                                            type="button"
                                            className="ov-copy-mini"
                                            onClick={() =>
                                              setSelectedScopes(
                                                info.availableScopes.filter((s) => s.permitted).map((s) => s.scope),
                                              )
                                            }
                                          >
                                            {vi ? 'Tất cả quyền cho phép' : 'All permitted'}
                                          </button>
                                        </div>
                                      </div>

                                      <div className="mcp-scope-grid">
                                        {info.availableScopes.map((sc) => {
                                          const checked = selectedScopes.includes(sc.scope)
                                          return (
                                            <label
                                              key={sc.scope}
                                              className={
                                                !sc.permitted
                                                  ? 'mcp-scope-card mcp-scope-card--disabled'
                                                  : checked
                                                    ? 'mcp-scope-card mcp-scope-card--checked'
                                                    : 'mcp-scope-card'
                                              }
                                            >
                                              <input
                                                type="checkbox"
                                                checked={checked}
                                                disabled={!sc.permitted || flight.pending}
                                                onChange={() => toggleScope(sc.scope)}
                                              />
                                              <span className="mcp-scope-copy">
                                                <span className="mcp-scope-title">
                                                  <span>{vi ? sc.labelVi : sc.labelEn}</span>
                                                  <span
                                                    className={
                                                      sc.category === 'write'
                                                        ? 'dt-pill dt-pill--warning'
                                                        : 'dt-pill dt-pill--muted'
                                                    }
                                                  >
                                                    {sc.category === 'write'
                                                      ? vi
                                                        ? 'Ghi'
                                                        : 'Write'
                                                      : vi
                                                        ? 'Đọc'
                                                        : 'Read'}
                                                  </span>
                                                </span>
                                                <span className="mcp-scope-desc">
                                                  {vi ? sc.descriptionVi : sc.descriptionEn}
                                                </span>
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
                                      onClick={() => setCreateOpen(false)}
                                    >
                                      {t('cancel')}
                                    </button>
                                    <button
                                      type="submit"
                                      className="btn btn--primary btn--sm"
                                      disabled={flight.pending || selectedScopes.length === 0}
                                    >
                                      <IconKeyRound size={13} />
                                      <span>
                                        {flight.pending
                                          ? vi
                                            ? 'Đang tạo token...'
                                            : 'Issuing...'
                                          : vi
                                            ? 'Cấp MCP Token'
                                            : 'Issue token'}
                                      </span>
                                    </button>
                                  </div>
                                </form>
                              </ModalDialog>

                              {/* One-Time MCP Token Reveal Modal */}
                              <ModalDialog
                                open={Boolean(freshToken)}
                                title={vi ? 'Lưu lại MCP Access Token ngay bây giờ' : 'Copy your MCP access token now'}
                                hideCloseButton
                                onClose={() => undefined}
                                footer={
                                  <button
                                    type="button"
                                    className="btn btn--primary btn--sm"
                                    onClick={() => setFreshToken(null)}
                                  >
                                    <IconCheck size={14} />
                                    <span>{vi ? 'Tôi đã lưu lại an toàn' : 'I have saved this token'}</span>
                                  </button>
                                }
                              >
                                {freshToken && (
                                  <div className="form-stack">
                                    <div className="ses-modal-warn">
                                      <IconAlertTriangle size={16} />
                                      <span>
                                        {vi
                                          ? 'Mã token này chỉ hiển thị DUY NHẤT MỘT LẦN và không được lưu dạng gốc trên máy chủ. Hãy dán vào cấu hình AI client ngay.'
                                          : 'This token is displayed ONLY ONCE and is hashed on the server. Paste it into your AI client configuration now.'}
                                      </span>
                                    </div>
                                    <SecretRevealBox
                                      secret={freshToken.token}
                                      label={vi ? 'MCP Bearer Token' : 'MCP Bearer token'}
                                    />
                                    <p className="hint">
                                      {vi ? 'Phạm vi đã cấp: ' : 'Granted scopes: '}
                                      <code className="mono">{freshToken.record.scopes.join(', ')}</code>
                                    </p>
                                  </div>
                                )}
                              </ModalDialog>

                              {/* Confirm Revoke MCP Token Modal */}
                              <ModalDialog
                                open={Boolean(revokeTarget)}
                                title={vi ? 'Thu hồi MCP Access Token' : 'Revoke MCP access token'}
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
                                      <IconTrash size={13} />
                                      <span>{vi ? 'Xác nhận thu hồi' : 'Revoke token'}</span>
                                    </button>
                                  </>
                                }
                              >
                                {revokeTarget && (
                                  <div className="ses-modal-warn">
                                    <IconAlertTriangle size={16} />
                                    <span>
                                      {vi
                                        ? `Token "${revokeTarget.name}" (${revokeTarget.prefix}) sẽ bị vô hiệu hóa ngay lập tức. Mọi AI agent đang dùng token này sẽ nhận lỗi 401 Unauthorized.`
                                        : `Token "${revokeTarget.name}" (${revokeTarget.prefix}) will be invalidated immediately. Any AI agent using it will receive 401 Unauthorized.`}
                                    </span>
                                  </div>
                                )}
                              </ModalDialog>
                            </>
                            )
}
