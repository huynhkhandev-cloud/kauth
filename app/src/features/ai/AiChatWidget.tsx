import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import '@/shared/styles/chatbot.css'
import { ROUTES } from '@/app/routes.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import {
  IconArrowUpRight,
  IconCheck,
  IconCopy,
  IconRotateCcw,
  IconSend,
  IconX,
} from '@/shared/ui/Icons.tsx'
import {
  getAiPublicStatus,
  streamAiChatMessage,
  type AiPublicStatusResponse,
  type AiQuickLink,
} from './ai.api.ts'
import botAvatarUrl from './ai-bot-avatar.png'

export const OPEN_AI_CHAT_EVENT = 'ksso:open-ai-chat'

interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  quickLinks?: AiQuickLink[]
  tokens?: number
  latencyMs?: number
  model?: string
  streaming?: boolean
  error?: boolean
}

function describeActiveRoute(path: string, vi: boolean): string {
  const clean = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path
  if (clean === '/') return vi ? 'Trang chủ K-SSO' : 'K-SSO Home'
  if (clean === '/login') return vi ? 'Đăng nhập' : 'Sign in'
  if (clean === '/forgot-password') return vi ? 'Đặt lại mật khẩu' : 'Reset password'
  if (clean === '/account') return vi ? 'Tổng quan & hồ sơ' : 'Overview & profile'
  if (clean === '/account/applications' || clean.startsWith('/account/applications/')) {
    return vi ? 'Ứng dụng của tôi (OIDC)' : 'My OIDC applications'
  }
  if (clean === '/account/security') return vi ? 'Mật khẩu & bảo mật' : 'Password & security'
  if (clean === '/account/sessions') return vi ? 'Thiết bị đang đăng nhập' : 'Active devices'
  if (clean === '/account/mcp' || clean === '/account/mcp/authorize') {
    return vi ? 'MCP Server & AI (Cá nhân)' : 'Personal MCP & AI'
  }
  if (clean === '/internal') return vi ? 'Trung tâm quản trị' : 'Admin command center'
  if (clean === '/internal/users' || clean.startsWith('/internal/users/')) {
    return vi ? 'Quản lý thành viên' : 'People directory'
  }
  if (clean === '/internal/invitations') return vi ? 'Lời mời gia nhập' : 'Member invitations'
  if (clean === '/internal/sessions') return vi ? 'Phiên toàn hệ thống' : 'Global sessions'
  if (clean === '/internal/clients' || clean.startsWith('/internal/clients/')) {
    return vi ? 'Ứng dụng OIDC tổ chức' : 'Organization OIDC apps'
  }
  if (clean === '/internal/recoveries') return vi ? 'Khôi phục tài khoản 2FA' : '2FA recovery requests'
  if (clean === '/internal/policies') return vi ? 'Chính sách & RBAC' : 'Policies & RBAC'
  if (clean === '/internal/mcp') return vi ? 'MCP Server tổ chức' : 'Organization MCP Server'
  if (clean === '/internal/telegram') return 'Telegram Super Admin'
  if (clean === '/internal/ai') return vi ? 'Quản lý AI & Token' : 'AI & Token Management'
  if (clean === '/internal/audit') return vi ? 'Nhật ký kiểm toán' : 'Audit log & health'
  return vi ? 'Tài khoản KWork' : 'KWork Account'
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null = pattern.exec(text)
  let key = 0

  while (match !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index))
    }
    const token = match[0]
    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(<code key={`ic-${key++}`}>{token.slice(1, -1)}</code>)
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(<strong key={`b-${key++}`}>{token.slice(2, -2)}</strong>)
    }
    lastIndex = match.index + token.length
    match = pattern.exec(text)
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }
  return nodes
}

function CodeBlock({ lang, code, vi }: { lang: string; code: string; vi: boolean }) {
  const [copied, setCopied] = useState(false)
  const onCopy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    })
  }
  return (
    <div className="ai-md-pre-wrap">
      <div className="ai-md-pre-head">
        <span>{lang || 'code'}</span>
        <button type="button" className="ai-icon-btn" onClick={onCopy} title={vi ? 'Sao chép' : 'Copy'}>
          {copied ? <IconCheck size={13} /> : <IconCopy size={13} />}
        </button>
      </div>
      <pre className="ai-md-pre">
        <code>{code}</code>
      </pre>
    </div>
  )
}

function SafeMarkdown({ content, vi }: { content: string; vi: boolean }) {
  const segments = useMemo(() => {
    const out: Array<{ type: 'text' | 'code'; lang?: string; body: string }> = []
    const fence = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g
    let last = 0
    let m: RegExpExecArray | null = fence.exec(content)
    while (m !== null) {
      if (m.index > last) {
        out.push({ type: 'text', body: content.slice(last, m.index) })
      }
      out.push({ type: 'code', lang: m[1] || '', body: m[2].replace(/\n$/, '') })
      last = m.index + m[0].length
      m = fence.exec(content)
    }
    if (last < content.length) {
      out.push({ type: 'text', body: content.slice(last) })
    }
    return out
  }, [content])

  return (
    <div className="ai-md">
      {segments.map((seg, sIdx) => {
        if (seg.type === 'code') {
          return <CodeBlock key={`cb-${sIdx}`} lang={seg.lang ?? ''} code={seg.body} vi={vi} />
        }
        const blocks: ReactNode[] = []
        const lines = seg.body.split('\n')
        let i = 0
        while (i < lines.length) {
          const line = lines[i].trim()
          if (!line) {
            i += 1
            continue
          }
          if (/^#{1,4}\s+/.test(line)) {
            blocks.push(
              <div key={`h-${sIdx}-${i}`} className="ai-md-h">
                {renderInlineMarkdown(line.replace(/^#{1,4}\s+/, ''))}
              </div>,
            )
            i += 1
            continue
          }
          if (/^[-*•]\s+/.test(line)) {
            const items: string[] = []
            while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
              items.push(lines[i].trim().replace(/^[-*•]\s+/, ''))
              i += 1
            }
            blocks.push(
              <ul key={`ul-${sIdx}-${i}`}>
                {items.map((item, idx) => (
                  <li key={idx}>{renderInlineMarkdown(item)}</li>
                ))}
              </ul>,
            )
            continue
          }
          if (/^\d+[.)]\s+/.test(line)) {
            const items: string[] = []
            while (i < lines.length && /^\d+[.)]\s+/.test(lines[i].trim())) {
              items.push(lines[i].trim().replace(/^\d+[.)]\s+/, ''))
              i += 1
            }
            blocks.push(
              <ol key={`ol-${sIdx}-${i}`}>
                {items.map((item, idx) => (
                  <li key={idx}>{renderInlineMarkdown(item)}</li>
                ))}
              </ol>,
            )
            continue
          }
          const para: string[] = []
          while (
            i < lines.length &&
            lines[i].trim() &&
            !/^#{1,4}\s+/.test(lines[i].trim()) &&
            !/^[-*•]\s+/.test(lines[i].trim()) &&
            !/^\d+[.)]\s+/.test(lines[i].trim())
          ) {
            para.push(lines[i].trim())
            i += 1
          }
          blocks.push(<p key={`p-${sIdx}-${i}`}>{renderInlineMarkdown(para.join(' '))}</p>)
        }
        return blocks
      })}
    </div>
  )
}

export function AiChatWidget() {
  const { location, navigate } = useRouter()
  const { locale } = useI18n()
  const { status: sessionStatus, hasAnyAdminAccess } = useSession()
  const vi = locale === 'vi'

  const pathname = location.pathname || '/'
  const hiddenOnRoute =
    pathname.startsWith('/interaction/') ||
    pathname === ROUTES.accountRecovery ||
    pathname === ROUTES.accountMcpAuthorize

  const [open, setOpen] = useState(false)
  const [aiStatus, setAiStatus] = useState<AiPublicStatusResponse | null>(null)
  const [messages, setMessages] = useState<ChatTurn[]>([])
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [waitingFirstToken, setWaitingFirstToken] = useState(false)
  const [hasUnreadAnswer, setHasUnreadAnswer] = useState(false)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const streamAbortRef = useRef<AbortController | null>(null)
  const prevSendingRef = useRef(false)
  const openRef = useRef(false)

  const isThinking = sending || waitingFirstToken

  useEffect(() => {
    openRef.current = open
    if (open) {
      setHasUnreadAnswer(false)
    }
  }, [open])

  useEffect(() => {
    if (prevSendingRef.current && !sending && !openRef.current) {
      setHasUnreadAnswer(true)
    }
    prevSendingRef.current = sending
  }, [sending])

  const refreshStatus = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await getAiPublicStatus(pathname, locale, signal)
        setAiStatus(res)
      } catch {
        // Non-blocking status probe
      }
    },
    [locale, pathname],
  )

  useEffect(() => {
    if (hiddenOnRoute) return
    const controller = new AbortController()
    void refreshStatus(controller.signal)
    return () => controller.abort()
  }, [hiddenOnRoute, refreshStatus, sessionStatus])

  useEffect(() => {
    const onOpen = () => setOpen(true)
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'k') {
        const target = e.target as HTMLElement | null
        const isEditing =
          target &&
          (target.tagName === 'INPUT' ||
            target.tagName === 'TEXTAREA' ||
            target.isContentEditable)
        if (!isEditing || open) {
          e.preventDefault()
          setOpen((prev) => !prev)
        }
      } else if (e.key === 'Escape' && open) {
        setOpen(false)
      }
    }
    window.addEventListener(OPEN_AI_CHAT_EVENT, onOpen)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener(OPEN_AI_CHAT_EVENT, onOpen)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (open) {
      void refreshStatus()
      window.setTimeout(() => inputRef.current?.focus(), 60)
    }
  }, [open, refreshStatus])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`
  }, [draft, open])

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }
  }, [messages, sending, open])

  const routeLabel = useMemo(() => describeActiveRoute(pathname, vi), [pathname, vi])

  const stopStreaming = useCallback(() => {
    streamAbortRef.current?.abort()
    streamAbortRef.current = null
    setSending(false)
    setWaitingFirstToken(false)
    setMessages((prev) =>
      prev.map((m) => (m.streaming ? { ...m, streaming: false } : m)),
    )
  }, [])

  const submitQuestion = useCallback(
    async (rawText: string) => {
      const text = rawText.trim()
      if (!text || sending) return

      const history = messages
        .filter((m) => !m.error && !m.streaming && m.content.trim().length > 0)
        .slice(-10)
        .map((m) => ({ role: m.role, content: m.content }))

      const nowId = Date.now()
      const userTurn: ChatTurn = {
        id: `u-${nowId}`,
        role: 'user',
        content: text,
      }
      const assistantId = `a-${nowId + 1}`

      setMessages((prev) => [...prev, userTurn])
      setDraft('')
      setSending(true)
      setWaitingFirstToken(true)

      const abortController = new AbortController()
      streamAbortRef.current = abortController
      let assistantInserted = false

      try {
        await streamAiChatMessage(
          {
            message: text,
            currentPath: pathname,
            locale,
            history,
          },
          {
            onDelta: (chunk) => {
              if (!chunk) return
              if (!assistantInserted) {
                assistantInserted = true
                setWaitingFirstToken(false)
                setMessages((prev) => [
                  ...prev,
                  {
                    id: assistantId,
                    role: 'assistant',
                    content: chunk,
                    streaming: true,
                  },
                ])
              } else {
                setMessages((prev) =>
                  prev.map((m) =>
                    m.id === assistantId ? { ...m, content: m.content + chunk } : m,
                  ),
                )
              }
            },
            onDone: (res) => {
              setWaitingFirstToken(false)
              setMessages((prev) => {
                const exists = prev.some((m) => m.id === assistantId)
                const finalTurn: ChatTurn = {
                  id: assistantId,
                  role: 'assistant',
                  content: res.reply,
                  quickLinks: res.quickLinks,
                  tokens: res.usage.totalTokens,
                  latencyMs: res.usage.latencyMs,
                  model: res.model,
                  streaming: false,
                }
                return exists
                  ? prev.map((m) => (m.id === assistantId ? finalTurn : m))
                  : [...prev, finalTurn]
              })
              setAiStatus((prev) =>
                prev
                  ? {
                      ...prev,
                      actorType: res.actorType,
                      model: res.model,
                      quota: res.quota,
                    }
                  : prev,
              )
            },
          },
          abortController.signal,
        )
      } catch (err) {
        if (abortController.signal.aborted) {
          setMessages((prev) =>
            prev.map((m) => (m.id === assistantId ? { ...m, streaming: false } : m)),
          )
        } else {
          const summary = errorSummary(err, locale)
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === assistantId)
            const errTurn: ChatTurn = {
              id: `e-${Date.now()}`,
              role: 'assistant',
              content: summary.message,
              error: true,
            }
            return exists
              ? prev.map((m) => (m.id === assistantId ? errTurn : m))
              : [...prev, errTurn]
          })
          void refreshStatus()
        }
      } finally {
        streamAbortRef.current = null
        setSending(false)
        setWaitingFirstToken(false)
      }
    },
    [locale, messages, pathname, refreshStatus, sending],
  )

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault()
    void submitQuestion(draft)
  }

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      void submitQuestion(draft)
    }
  }

  if (hiddenOnRoute) return null

  const isAdminViewer = aiStatus?.isAdmin || hasAnyAdminAccess()
  const isAvailable = Boolean(aiStatus?.enabled)
  const quota = aiStatus?.quota
  const isExhausted =
    Boolean(aiStatus?.globalExhausted) ||
    Boolean(quota?.blocked) ||
    Boolean(
      quota &&
        !quota.unlimited &&
        ((quota.limitTokens > 0 && quota.remainingTokens <= 0) ||
          (quota.limitRequests > 0 && quota.remainingRequests <= 0)),
    )

  return (
    <div className="ai-fab-wrap">
      {open && (
        <section
          className="ai-panel"
          role="dialog"
          aria-label={vi ? 'Trợ lý AI Tài khoản KWork' : 'KWork Account AI Assistant'}
        >
          <header className="ai-panel-head">
            <div className="ai-panel-brand">
              <img
                src={botAvatarUrl}
                alt="K-SSO AI Robot"
                className="ai-panel-bot-avatar"
                width={34}
                height={34}
              />
              <div className="ai-panel-title-wrap">
                <span className="ai-panel-title">
                  {vi ? 'Trợ lý AI K-SSO' : 'K-SSO AI Assistant'}
                </span>
                <span className="ai-panel-context">
                  {vi ? `Đang xem: ${routeLabel}` : `Viewing: ${routeLabel}`}
                </span>
              </div>
            </div>
            <div className="ai-panel-actions">
              {messages.length > 0 && (
                <button
                  type="button"
                  className="ai-icon-btn"
                  title={vi ? 'Bắt đầu hội thoại mới' : 'New conversation'}
                  aria-label={vi ? 'Bắt đầu hội thoại mới' : 'New conversation'}
                  onClick={() => setMessages([])}
                >
                  <IconRotateCcw size={15} />
                </button>
              )}
              <button
                type="button"
                className="ai-icon-btn"
                title={vi ? 'Đóng trợ lý AI' : 'Close AI assistant'}
                aria-label={vi ? 'Đóng trợ lý AI' : 'Close AI assistant'}
                onClick={() => setOpen(false)}
              >
                <IconX size={16} />
              </button>
            </div>
          </header>

          {/* Only show a subtle notice if AI is disabled or explicitly blocked by an administrator */}
          {(!isAvailable || quota?.blocked) && (
            <div className="ai-quota-bar">
              <div className="ai-quota-left">
                <span className={isAvailable ? 'ai-fab-dot' : 'ai-fab-dot ai-fab-dot--off'} />
                {!isAvailable ? (
                  <span>{vi ? 'AI chưa kích hoạt' : 'AI assistant offline'}</span>
                ) : (
                  <span>{vi ? 'Phiên đang bị tạm khóa AI' : 'AI access paused'}</span>
                )}
              </div>

              {!isAvailable && isAdminViewer ? (
                <button
                  type="button"
                  className="ai-quota-link"
                  onClick={() => {
                    navigate(ROUTES.internalAi)
                    setOpen(false)
                  }}
                >
                  {vi ? 'Cấu hình AI →' : 'Configure AI →'}
                </button>
              ) : null}
            </div>
          )}

          {/* Conversation Stream */}
          <div ref={scrollRef} className="ai-messages">
            {messages.length === 0 ? (
              <div className="ai-welcome">
                <div className="ai-welcome-card">
                  <div className="ai-welcome-badge">
                    <span className="ai-badge-beacon" aria-hidden="true" />
                    <span>{pathname === '/' ? (vi ? 'Trợ lý K-SSO' : 'K-SSO Assistant') : routeLabel}</span>
                  </div>
                  <h3 className="ai-welcome-title">
                    {pathname === '/'
                      ? vi
                        ? 'Xin chào! Mình có thể giúp gì cho bạn?'
                        : 'How can I help you today?'
                      : vi
                        ? `Hướng dẫn: ${routeLabel}`
                        : `Guide for: ${routeLabel}`}
                  </h3>
                  <p className="ai-welcome-body">
                    {pathname === '/'
                      ? vi
                        ? 'Mình nắm rõ mọi kiến thức về K-SSO (OIDC 1.0, OAuth 2.1, Passkey, 2FA, MCP Server) và có thể hướng dẫn chi tiết từng bước sử dụng mọi chức năng.'
                        : 'Ask me anything about K-SSO features, security protocols (OIDC 1.0, OAuth 2.1, Passkeys, 2FA, MCP Server), or step-by-step guidance for every screen.'
                      : vi
                        ? 'Hỏi bất kỳ thao tác hay nút bấm nào ngay trên màn hình này — AI sẽ hướng dẫn từng bước cụ thể sát theo giao diện thực tế.'
                        : 'Ask about any workflow or button on this screen — AI will guide you step-by-step according to the actual UI.'}
                  </p>
                </div>

                {!isAvailable && (
                  <div className="ai-welcome-card">
                    <p className="ai-welcome-body">
                      {isAdminViewer
                        ? vi
                          ? 'Trợ lý AI hiện chưa được bật hoặc chưa cấu hình Endpoint HTTP /v1. Bạn có thể cấu hình URL, API Key và Model tại mục Quản trị → AI & Token.'
                          : 'AI Assistant is currently disabled or missing an OpenAI /v1 endpoint. Configure URL, API key, and model under Admin → AI & Token.'
                        : vi
                          ? 'Trợ lý AI hiện đang tạm nghỉ bảo trì. Vui lòng quay lại sau hoặc liên hệ quản trị viên.'
                          : 'AI Assistant is temporarily unavailable. Please try again later.'}
                    </p>
                    {isAdminViewer && (
                      <div className="ai-quick-links ai-quick-links--spaced">
                        <button
                          type="button"
                          className="ai-nav-chip"
                          onClick={() => {
                            navigate(ROUTES.internalAi)
                            setOpen(false)
                          }}
                        >
                          <span>{vi ? 'Mở Quản lý AI & Token' : 'Open AI & Token Console'}</span>
                          <IconArrowUpRight size={13} />
                        </button>
                      </div>
                    )}
                  </div>
                )}

                <div className="ai-suggest-heading">
                  {vi ? 'Gợi ý cho trang này' : 'Suggested for this page'}
                </div>
                <div className="ai-suggestions">
                  {(aiStatus?.suggestions ?? []).map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="ai-suggestion-btn"
                      disabled={!isAvailable || sending || isExhausted}
                      onClick={() => void submitQuestion(prompt)}
                    >
                      <span>{prompt}</span>
                      <IconArrowUpRight size={14} />
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((turn) => (
                <div
                  key={turn.id}
                  className={
                    turn.role === 'user'
                      ? 'ai-msg ai-msg--user'
                      : turn.error
                        ? 'ai-msg ai-msg--assistant ai-msg--error'
                        : 'ai-msg ai-msg--assistant'
                  }
                >
                  <div className="ai-bubble">
                    {turn.role === 'user' ? (
                      turn.content
                    ) : (
                      <>
                        <SafeMarkdown content={turn.content} vi={vi} />
                        {turn.streaming && <span className="ai-stream-cursor" aria-hidden="true" />}
                      </>
                    )}
                  </div>
                  {turn.quickLinks && turn.quickLinks.length > 0 && (
                    <div className="ai-quick-links">
                      {turn.quickLinks.map((link) => (
                        <button
                          key={`${turn.id}-${link.path}`}
                          type="button"
                          className="ai-nav-chip"
                          onClick={() => navigate(link.path)}
                        >
                          <span>{link.label}</span>
                          <IconArrowUpRight size={13} />
                        </button>
                      ))}
                    </div>
                  )}
                  {turn.role === 'assistant' && !turn.error && turn.tokens !== undefined && (
                    <span className="ai-msg-meta">
                      {turn.tokens.toLocaleString('en-US')} tokens
                      {turn.latencyMs ? ` · ${(turn.latencyMs / 1000).toFixed(1)}s` : ''}
                    </span>
                  )}
                </div>
              ))
            )}

            {waitingFirstToken && (
              <div className="ai-msg ai-msg--assistant">
                <div className="ai-typing">
                  <span className="ai-typing-dots" aria-hidden="true">
                    <span />
                    <span />
                    <span />
                  </span>
                  <span>
                    {vi ? 'Đang tra cứu kho tri thức K-SSO...' : 'Checking K-SSO knowledge base...'}
                  </span>
                </div>
              </div>
            )}
          </div>

          {/* Input Composer */}
          <form className="ai-composer-wrap" onSubmit={handleSubmit}>
            <div className="ai-composer">
              <textarea
                ref={inputRef}
                className="ai-composer-input"
                rows={1}
                maxLength={2000}
                value={draft}
                disabled={!isAvailable || sending || isExhausted}
                placeholder={
                  !isAvailable
                    ? vi
                      ? 'Trợ lý AI đang tạm tắt...'
                      : 'AI assistant is currently disabled...'
                    : isExhausted
                      ? vi
                        ? 'Đã hết hạn mức token hôm nay...'
                        : 'Daily token quota reached...'
                      : vi
                        ? 'Hỏi cách dùng K-SSO, OIDC, 2FA, MCP...'
                        : 'Ask about K-SSO, OIDC, 2FA, MCP...'
                }
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleTextareaKeyDown}
              />
              <div className="ai-composer-row">
                <div className="ai-composer-hint">
                  <kbd>↵</kbd>
                  <span>{vi ? 'gửi' : 'send'}</span>
                  <span>·</span>
                  <kbd>Shift ↵</kbd>
                  <span>{vi ? 'xuống dòng' : 'new line'}</span>
                </div>
                {sending ? (
                  <button
                    type="button"
                    className="ai-send-btn ai-stop-btn"
                    aria-label={vi ? 'Dừng phản hồi' : 'Stop generating'}
                    title={vi ? 'Dừng phản hồi' : 'Stop generating'}
                    onClick={stopStreaming}
                  >
                    <span className="ai-stop-square" aria-hidden="true" />
                  </button>
                ) : (
                  <button
                    type="submit"
                    className="ai-send-btn"
                    disabled={!isAvailable || isExhausted || !draft.trim()}
                    aria-label={vi ? 'Gửi câu hỏi' : 'Send message'}
                  >
                    <IconSend size={15} />
                  </button>
                )}
              </div>
            </div>
            <div className="ai-composer-foot">
              <span className="ai-composer-tip">
                {vi
                  ? 'Không nhập mật khẩu, mã OTP hoặc mã bí mật.'
                  : 'Never share passwords, OTP codes, or secrets.'}
              </span>
              <span className={draft.length >= 1900 ? 'ai-composer-count--warn' : ''}>
                {draft.length}/2000
              </span>
            </div>
          </form>
        </section>
      )}

      {!open && (
        <div className="ai-fab-container">
          {/* Thinking speech bubble if AI is busy in background */}
          {isThinking && (
            <div
              className="ai-fab-bubble ai-fab-bubble--thinking"
              role="status"
              aria-live="polite"
              onClick={() => setOpen(true)}
            >
              <span className="ai-fab-bubble-text">
                {vi ? 'Đang suy nghĩ' : 'Thinking'}
              </span>
              <span className="ai-fab-bubble-dots" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </div>
          )}

          {/* Unread answer notification bubble if response completed while closed */}
          {!isThinking && hasUnreadAnswer && (
            <div
              className="ai-fab-bubble ai-fab-bubble--ready"
              role="status"
              onClick={() => {
                setOpen(true)
                setHasUnreadAnswer(false)
              }}
            >
              <span>{vi ? 'Đã có câu trả lời ✨' : 'Answer ready ✨'}</span>
            </div>
          )}

          {/* Main Circular Robot Button (Exact to design) */}
          <button
            type="button"
            className={`ai-fab-btn ${isThinking ? 'ai-fab-btn--thinking' : ''}`}
            aria-label={vi ? 'Mở Trợ lý AI K-SSO (⌘⇧K)' : 'Open K-SSO AI Assistant (⌘⇧K)'}
            title={vi ? 'Trợ lý AI K-SSO (⌘⇧K)' : 'K-SSO AI Assistant (⌘⇧K)'}
            onClick={() => {
              setOpen(true)
              setHasUnreadAnswer(false)
            }}
          >
            {isThinking && <span className="ai-fab-thinking-ring" aria-hidden="true" />}

            <img
              src={botAvatarUrl}
              alt="K-SSO AI Robot"
              className={`ai-fab-avatar-img ${isThinking ? 'ai-fab-avatar-img--thinking' : ''}`}
              width={58}
              height={58}
            />

            {!isThinking && hasUnreadAnswer && (
              <span className="ai-fab-badge-dot" aria-hidden="true" />
            )}

            {!isThinking && !hasUnreadAnswer && isAvailable && (
              <span className="ai-fab-status-dot" aria-hidden="true" />
            )}
          </button>
        </div>
      )}
    </div>
  )
}
