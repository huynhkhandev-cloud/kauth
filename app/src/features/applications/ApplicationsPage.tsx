import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { accountApplicationDetailPath, internalClientDetailPath } from '@/app/routes.ts'
import {
  errorSummary,
  isApiError,
  isPasswordStepUpError,
  isStepUpError,
} from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useSingleFlight } from '@/platform/security/single-flight.ts'
import { portalSignInUrl } from '@/platform/session/session.api.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import {
  IconActivity,
  IconArrowRight,
  IconCheck,
  IconCopy,
  IconEdit,
  IconKeyRound,
  IconLayers,
  IconLayoutGrid,
  IconLink,
  IconList,
  IconLock,
  IconPlus,
  IconPower,
  IconRefreshCw,
  IconSearch,
  IconShieldCheck,
  IconTerminal,
  IconX,
} from '@/shared/ui/Icons.tsx'
import { ModalDialog } from '@/shared/ui/ModalDialog.tsx'
import { RowActionMenu, type RowActionItem } from '@/shared/ui/RowActionMenu.tsx'
import { SecretRevealBox } from '@/shared/ui/SecretRevealBox.tsx'
import { SelectField, type SelectOption } from '@/shared/ui/SelectField.tsx'
import { StepUpNotice } from '@/shared/ui/StepUpNotice.tsx'
import { formatInitials } from '@/shared/utils/format.ts'
import {
  parseUriLines,
  validateClientId,
  validateDisplayName,
  validateRedirectUris,
} from '@/shared/utils/validation.ts'
import {
  readClientSave,
  storeClientSave,
  takeClientSave,
  type ClientSave,
  type ClientSaveDraft,
} from './client-save-draft.ts'
import {
  internalClients,
  personalClients,
  type ClientInputPayload,
  type ClientScope,
  type RegisteredClient,
} from './clients.api.ts'
import { WorkspacePicker } from './WorkspacePicker.tsx'

const ALL_SCOPES: readonly ClientScope[] = ['openid', 'profile', 'email', 'offline_access']

const SCOPE_META: Record<ClientScope, { vi: string; en: string }> = {
  openid: { vi: 'Danh tính cốt lõi', en: 'Core identity' },
  profile: { vi: 'Tên hiển thị & hồ sơ', en: 'Profile & name' },
  email: { vi: 'Địa chỉ email', en: 'Email address' },
  offline_access: { vi: 'Giữ phiên lâu dài', en: 'Stay signed in' },
}

interface FormState {
  clientId: string
  name: string
  redirectUris: string
  postLogoutRedirectUris: string
  scopes: ClientScope[]
  requireMfa: boolean
  consent: 'explicit' | 'trusted'
  tokenEndpointAuthMethod: 'client_secret_basic' | 'client_secret_post'
}

const EMPTY_FORM: FormState = {
  clientId: '',
  name: '',
  redirectUris: '',
  postLogoutRedirectUris: '',
  scopes: ['openid', 'profile', 'email'],
  requireMfa: true,
  consent: 'explicit',
  tokenEndpointAuthMethod: 'client_secret_basic',
}

export function ApplicationsPage({ personal }: { personal: boolean }) {
  const { session } = useSession()
  return (
    session && (
      <AccountApplications
        key={`${session.user.id}:${personal}`}
        userId={session.user.id}
        personal={personal}
      />
    )
  )
}

function AccountApplications({ userId, personal }: { userId: string; personal: boolean }) {
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const [draft, setDraft] = useState(() => readClientSave(userId, personal))
  const [workspaceId, setWorkspaceId] = useState(draft?.workspaceId ?? '')
  const [busy, setBusy] = useState(false)
  const [copiedIssuer, setCopiedIssuer] = useState(false)
  const openCreateRef = useRef<(() => void) | null>(null)

  const registerOpenCreate = useCallback((fn: (() => void) | null) => {
    openCreateRef.current = fn
  }, [])

  const issuerUrl = `${window.location.origin}/oidc`

  const handleCopyIssuer = async () => {
    try {
      await navigator.clipboard.writeText(issuerUrl)
      setCopiedIssuer(true)
      window.setTimeout(() => setCopiedIssuer(false), 1800)
    } catch {
      setCopiedIssuer(false)
    }
  }

  return (
    <>
      {/* Sculpted Monochrome Applications Hero */}
      <section className="ov-hero" aria-label={personal ? t('myApplications') : t('sidebarApps')}>
        <div className="ov-hero-identity">
          <div className="ov-hero-avatar-wrap">
            <span className="ov-hero-avatar" aria-hidden="true">
              <IconLayers size={24} />
            </span>
          </div>

          <div className="ov-hero-copy">
            <span className="ov-hero-eyebrow">
              {personal
                ? vi
                  ? 'Tích hợp OIDC cá nhân'
                  : 'Personal OIDC integrations'
                : vi
                  ? 'Quản trị ứng dụng toàn hệ thống'
                  : 'System-wide OIDC registry'}
            </span>
            <h1 className="ov-hero-title">
              {personal ? t('myApplications') : t('sidebarApps')}
            </h1>
            <div className="ov-hero-meta">
              <span className="ap-issuer-pill" title={issuerUrl}>
                <IconTerminal size={12} />
                <span className="ap-issuer-url">{issuerUrl}</span>
                <button
                  type="button"
                  className="ov-copy-mini"
                  onClick={() => void handleCopyIssuer()}
                >
                  {copiedIssuer ? <IconCheck size={11} /> : <IconCopy size={11} />}
                  <span>{copiedIssuer ? t('copied') : t('copy')}</span>
                </button>
              </span>
            </div>
          </div>
        </div>

        <div className="ov-hero-actions">
          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={busy}
            onClick={() => openCreateRef.current?.()}
          >
            <IconPlus size={15} />
            <span>{vi ? 'Đăng ký ứng dụng' : 'Register application'}</span>
          </button>
        </div>
      </section>

      {personal && (
        <WorkspacePicker value={workspaceId} onChange={setWorkspaceId} disabled={busy} />
      )}

      <ClientManager
        key={workspaceId}
        userId={userId}
        draft={draft}
        onDraftLoaded={() => setDraft(null)}
        personal={personal}
        workspaceId={workspaceId || undefined}
        onBusyChange={setBusy}
        registerOpenCreate={registerOpenCreate}
      />
    </>
  )
}

type EditorMode =
  | { type: 'create' }
  | { type: 'edit'; client: Pick<RegisteredClient, 'clientId' | 'name' | 'version' | 'personal'> }

function ClientManager({
  userId,
  draft,
  onDraftLoaded,
  personal,
  workspaceId,
  onBusyChange,
  registerOpenCreate,
}: {
  userId: string
  draft: ClientSaveDraft | null
  onDraftLoaded: () => void
  personal: boolean
  workspaceId?: string
  onBusyChange: (busy: boolean) => void
  registerOpenCreate: (fn: (() => void) | null) => void
}) {
  const api = personal ? personalClients : internalClients
  const { locale, t } = useI18n()
  const vi = locale === 'vi'
  const flight = useSingleFlight()
  const pageFlight = useSingleFlight()
  const [listError, setListError] = useState<unknown>(null)
  const [clients, setClients] = useState<RegisteredClient[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const listRevision = useRef(0)
  const [banner, setBanner] = useState<{
    tone: 'success' | 'danger'
    message: string
    requestId?: string
  } | null>(null)
  const [stepUpState, setStepUpState] = useState<{ requirePassword: boolean } | null>(null)

  // Local search, status filter, view mode & quick-copy feedback
  const [searchQuery, setSearchQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'disabled'>('all')
  const [viewMode, setViewMode] = useState<'cards' | 'table'>('cards')
  const [copiedKey, setCopiedKey] = useState<string | null>(null)

  const detailPath = (id: string) =>
    personal ? accountApplicationDetailPath(id) : internalClientDetailPath(id)

  // Create / Edit modal
  const [editorMode, setEditorMode] = useState<EditorMode | null>(() => {
    if (!draft) return null
    return draft.version === undefined
      ? { type: 'create' }
      : {
          type: 'edit',
          client: {
            clientId: draft.input.clientId,
            name: draft.input.name,
            version: draft.version,
            personal: draft.personalPolicy,
          },
        }
  })
  const [form, setForm] = useState<FormState>(() =>
    draft
      ? {
          ...draft.input,
          redirectUris: draft.input.redirectUris.join('\n'),
          postLogoutRedirectUris: draft.input.postLogoutRedirectUris.join('\n'),
        }
      : EMPTY_FORM,
  )
  const [saveChallenge, setSaveChallenge] = useState<'mfa' | 'password' | 'signin' | null>(null)
  const [formError, setFormError] = useState<{ message: string; requestId?: string } | null>(null)
  const pendingDraftId = useRef(draft?.id)

  const copyText = useCallback(async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value)
      setCopiedKey(key)
      window.setTimeout(() => {
        setCopiedKey((current) => (current === key ? null : current))
      }, 1800)
    } catch {
      setCopiedKey(null)
    }
  }, [])

  const clearPendingDraft = useCallback(() => {
    if (!pendingDraftId.current) return
    const saved = readClientSave(userId, personal)
    if (saved && saved.id === pendingDraftId.current) takeClientSave(saved, personal)
    pendingDraftId.current = undefined
  }, [personal, userId])

  const keepDraft = useCallback(
    (save: ClientSave) => {
      try {
        const id = storeClientSave(save, userId, personal)
        pendingDraftId.current = id
        return id
      } catch {
        setFormError({
          message: vi
            ? 'Trình duyệt chưa lưu được bản nháp. Hãy cho phép lưu trữ trong thẻ này rồi thử lại.'
            : 'Your browser could not keep this draft. Allow storage in this tab and try again.',
        })
      }
    },
    [personal, userId, vi],
  )

  const continueSignIn = useCallback(
    (id: string, stepUp: boolean) => {
      window.location.assign(
        portalSignInUrl(personal ? 'applications' : 'internalClients', stepUp, stepUp ? id : undefined),
      )
    },
    [personal],
  )

  const openCreate = useCallback(() => {
    setSaveChallenge(null)
    setForm(EMPTY_FORM)
    setFormError(null)
    setEditorMode({ type: 'create' })
  }, [])

  useEffect(() => {
    registerOpenCreate(openCreate)
    return () => registerOpenCreate(null)
  }, [openCreate, registerOpenCreate])

  const closeEditor = () => {
    if (flight.pending) return
    clearPendingDraft()
    setEditorMode(null)
    setFormError(null)
  }

  // Confirm rotate / status change
  const [rotateTarget, setRotateTarget] = useState<RegisteredClient | null>(null)
  const [statusTarget, setStatusTarget] = useState<{
    client: RegisteredClient
    next: 'active' | 'disabled'
  } | null>(null)

  // One-time secret reveal modal (cleared immediately on close and unmount)
  const [oneTimeSecret, setOneTimeSecret] = useState<{ name: string; secret: string } | null>(null)

  useEffect(() => {
    onBusyChange(flight.pending || Boolean(oneTimeSecret))
  }, [flight.pending, oneTimeSecret, onBusyChange])

  const loadClients = useCallback(
    async (cursor?: string, append = false, signal?: AbortSignal) => {
      const revision = ++listRevision.current
      if (!append) setLoading(true)
      setListError(null)
      try {
        const page = await api.list(cursor, workspaceId, signal)
        if (signal?.aborted || revision !== listRevision.current) return
        setClients((prev) => (append ? [...prev, ...page.items] : page.items))
        setNextCursor(page.nextCursor)
      } catch (err) {
        if (!signal?.aborted && revision === listRevision.current) setListError(err)
      } finally {
        if (!signal?.aborted && revision === listRevision.current) setLoading(false)
      }
    },
    [api, workspaceId],
  )

  useEffect(() => {
    const controller = new AbortController()
    void loadClients(undefined, false, controller.signal)
    return () => controller.abort()
  }, [loadClients])

  const handleMutationError = (err: unknown) => {
    if (isStepUpError(err)) {
      setStepUpState({ requirePassword: isPasswordStepUpError(err) })
      setBanner(null)
      return
    }
    const info = errorSummary(err, locale)
    setBanner({ tone: 'danger', ...info })
  }

  const openEdit = (client: RegisteredClient) => {
    setSaveChallenge(null)
    setForm({
      clientId: client.clientId,
      name: client.name,
      redirectUris: (client.metadata.redirect_uris ?? []).join('\n'),
      postLogoutRedirectUris: (client.metadata.post_logout_redirect_uris ?? []).join('\n'),
      scopes: [...client.scopes],
      requireMfa: client.requireMfa,
      consent: client.consent,
      tokenEndpointAuthMethod: client.metadata.token_endpoint_auth_method ?? 'client_secret_basic',
    })
    setFormError(null)
    setEditorMode({ type: 'edit', client })
  }

  const toggleScope = (scope: ClientScope) => {
    if (scope === 'openid') return
    setForm((prev) => {
      const exists = prev.scopes.includes(scope)
      const nextScopes = exists ? prev.scopes.filter((s) => s !== scope) : [...prev.scopes, scope]
      const nextConsent = nextScopes.includes('offline_access') ? 'explicit' : prev.consent
      return { ...prev, scopes: nextScopes, consent: nextConsent }
    })
  }

  const handleSaveClient = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!editorMode) return
    setFormError(null)

    const nameErr = validateDisplayName(form.name, locale)
    if (nameErr) {
      setFormError({ message: nameErr })
      return
    }
    const idErr = validateClientId(form.clientId, locale)
    if (idErr) {
      setFormError({ message: idErr })
      return
    }
    const redirectUris = parseUriLines(form.redirectUris)
    const redirectErr = validateRedirectUris(redirectUris, true, locale)
    if (redirectErr) {
      setFormError({ message: redirectErr })
      return
    }
    const postLogoutRedirectUris = parseUriLines(form.postLogoutRedirectUris)
    const logoutErr = validateRedirectUris(postLogoutRedirectUris, false, locale)
    if (logoutErr) {
      setFormError({ message: logoutErr })
      return
    }
    if (form.scopes.includes('offline_access') && form.consent !== 'explicit') {
      setFormError({
        message: vi
          ? 'Quyền giữ trạng thái đăng nhập lâu dài bắt buộc phải hỏi sự đồng ý của người dùng.'
          : 'Keeping users signed in (offline access) requires asking for consent.',
      })
      return
    }

    const payload: ClientInputPayload = {
      clientId: form.clientId.trim(),
      name: form.name.trim(),
      redirectUris,
      postLogoutRedirectUris,
      scopes: form.scopes,
      requireMfa: form.requireMfa,
      consent: form.consent,
      tokenEndpointAuthMethod: form.tokenEndpointAuthMethod,
    }

    const save: ClientSave = {
      input: payload,
      workspaceId,
      version: editorMode.type === 'edit' ? editorMode.client.version : undefined,
      personalPolicy:
        personal || (editorMode.type === 'edit' && editorMode.client.personal === true),
    }
    if (saveChallenge) {
      const id = keepDraft(save)
      if (id) continueSignIn(id, saveChallenge !== 'signin')
      return
    }
    clearPendingDraft()
    await submitSave(save)
  }

  const runSave = flight.run
  const submitSave = useCallback(
    async (save: ClientSave, resumed = false) => {
      setFormError(null)
      setSaveChallenge(null)
      setBanner(null)
      setStepUpState(null)

      await runSave(async () => {
        try {
          if (save.version === undefined) {
            const result = await api.create(save.input, userId, save.workspaceId)
            setEditorMode(null)
            if (result.clientSecret) {
              setOneTimeSecret({ name: result.client.name, secret: result.clientSecret })
            }
            setBanner({
              tone: 'success',
              message: vi
                ? `Đã đăng ký ứng dụng ${result.client.name}.`
                : `${result.client.name} has been registered.`,
            })
          } else {
            const result = await api.update(
              save.input.clientId,
              {
                ...save.input,
                version: save.version,
              },
              userId,
            )
            setEditorMode(null)
            setBanner({
              tone: 'success',
              message: vi
                ? `Đã cập nhật ${result.client.name}. Các phiên đang dùng ứng dụng này sẽ cần đăng nhập lại.`
                : `${result.client.name} was updated. Existing sessions for this application will need to sign in again.`,
            })
          }
          await loadClients()
        } catch (err) {
          const expired = isApiError(err) && err.status === 401 && err.code === 'unauthenticated'
          if (!isStepUpError(err) && !expired) {
            setFormError(errorSummary(err, locale))
            return
          }
          const challenge = expired ? 'signin' : isPasswordStepUpError(err) ? 'password' : 'mfa'
          setSaveChallenge(challenge)
          const id = keepDraft(save)
          if (!id) return
          if (!resumed && challenge !== 'password') {
            continueSignIn(id, !expired)
          } else if (resumed) {
            setFormError({
              message: vi
                ? 'Lần xác thực vừa rồi chưa đủ điều kiện lưu. Bản nháp vẫn ở đây.'
                : 'The verification did not authorize this save. Your draft is still here.',
              requestId: errorSummary(err, locale).requestId,
            })
          }
        }
      })
    },
    [api, continueSignIn, keepDraft, loadClients, locale, runSave, userId, vi],
  )

  const handledReturn = useRef(false)
  useEffect(() => {
    if (handledReturn.current) return
    handledReturn.current = true
    const marker = new URLSearchParams(window.location.hash.slice(1)).get('client-save')
    if (marker) {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      )
    }
    if (draft) {
      const claimed = marker === draft.id && takeClientSave(draft, personal)
      onDraftLoaded()
      if (claimed) {
        pendingDraftId.current = undefined
        void submitSave(draft, true)
      } else {
        setFormError({
          message: vi
            ? 'Đã khôi phục bản nháp. Kiểm tra thông tin rồi bấm Lưu để hoàn tất.'
            : 'Your draft has been restored. Review it and save to finish.',
        })
      }
    } else if (marker) {
      setBanner({
        tone: 'danger',
        message: vi
          ? 'Không tìm thấy bản nháp của tài khoản này trong thẻ hiện tại. Hãy kiểm tra danh sách ứng dụng trước khi lưu lại.'
          : 'This tab has no matching draft for your account. Check the application list before saving again.',
      })
    }
  }, [draft, onDraftLoaded, personal, submitSave, vi])

  const handleConfirmRotate = async () => {
    if (!rotateTarget) return
    const target = rotateTarget
    setRotateTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        const { clientSecret } = await api.rotate(target.clientId)
        setOneTimeSecret({ name: target.name, secret: clientSecret })
        await loadClients()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const handleConfirmStatus = async () => {
    if (!statusTarget) return
    const { client, next } = statusTarget
    setStatusTarget(null)
    setBanner(null)
    setStepUpState(null)
    await flight.run(async () => {
      try {
        await api.setStatus(client.clientId, next)
        setBanner({
          tone: 'success',
          message:
            next === 'disabled'
              ? vi
                ? `Đã tắt ứng dụng ${client.name}.`
                : `${client.name} has been disabled.`
              : vi
                ? `Đã bật lại ứng dụng ${client.name}.`
                : `${client.name} has been enabled.`,
        })
        await loadClients()
      } catch (err) {
        handleMutationError(err)
      }
    })
  }

  const stats = useMemo(() => {
    const active = clients.filter((c) => c.status === 'active').length
    const disabledCount = clients.length - active
    const mfaRequired = clients.filter((c) => c.requireMfa).length
    return { active, disabledCount, mfaRequired }
  }, [clients])

  const visibleClients = useMemo(() => {
    const needle = searchQuery.trim().toLowerCase()
    return clients.filter((client) => {
      if (statusFilter !== 'all' && client.status !== statusFilter) return false
      if (!needle) return true
      const uris = (client.metadata.redirect_uris ?? []).join(' ')
      return `${client.name} ${client.clientId} ${uris}`.toLowerCase().includes(needle)
    })
  }, [clients, searchQuery, statusFilter])

  const hasActiveFilter = searchQuery.trim().length > 0 || statusFilter !== 'all'

  return (
    <>
      {/* Live 3-Column Monochrome Stat Strip */}
      <section className="ap-stats-grid" aria-label={vi ? 'Thống kê ứng dụng' : 'Application summary'}>
        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconLayers size={17} />
            </span>
            <span className="badge">OIDC</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Tổng ứng dụng' : 'Total applications'}</span>
            <span className="ov-kpi-value">
              {loading ? '—' : `${clients.length}${nextCursor ? '+' : ''}`}
            </span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {workspaceId
                ? vi
                  ? 'Trong workspace đang chọn'
                  : 'In selected workspace'
                : vi
                  ? 'Trên toàn phạm vi quản lý'
                  : 'Across current scope'}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconActivity size={17} />
            </span>
            <span className="badge badge--success">
              {vi ? 'Hoạt động' : 'Active'}
            </span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Đang cho phép đăng nhập' : 'Active clients'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.active}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {loading
                ? '—'
                : vi
                  ? `${stats.disabledCount} ứng dụng đang tắt`
                  : `${stats.disabledCount} disabled`}
            </span>
          </div>
        </article>

        <article className="ov-kpi-card">
          <div className="ov-kpi-top">
            <span className="ov-kpi-icon-box">
              <IconShieldCheck size={17} />
            </span>
            <span className="badge">2FA</span>
          </div>
          <div className="ov-kpi-body">
            <span className="ov-kpi-label">{vi ? 'Bắt buộc xác thực 2 lớp' : '2FA enforced'}</span>
            <span className="ov-kpi-value">{loading ? '—' : stats.mfaRequired}</span>
          </div>
          <div className="ov-kpi-foot">
            <span className="ov-kpi-foot-copy">
              {vi
                ? 'Bảo vệ đăng nhập bằng mã 6 số hoặc khóa'
                : 'Requires 6-digit code or security key'}
            </span>
          </div>
        </article>
      </section>

      {stepUpState && (
        <StepUpNotice
          destination={personal ? 'applications' : 'internalClients'}
          requirePassword={stepUpState.requirePassword}
        />
      )}
      {listError != null && <Alert tone="danger" {...errorSummary(listError, locale)} />}
      {banner && (
        <Alert {...banner} />
      )}

      {/* Main Applications Showcase Panel */}
      <section className="panel ov-card ov-card--full dt-panel">
        <div className="panel-header">
          <div className="ov-card-head">
            <span className="ov-card-icon">
              <IconLayers size={16} />
            </span>
            <div>
              <h2 className="panel-title">{vi ? 'Danh sách ứng dụng OIDC' : 'OIDC applications'}</h2>
              <p className="panel-subtitle">
                {personal
                  ? vi
                    ? 'Cấu hình địa chỉ callback, quyền truy cập và xoay vòng mã bí mật cho dự án của bạn.'
                    : 'Configure callback URLs, permissions, and secret rotation for your projects.'
                  : vi
                    ? 'Quản lý toàn bộ ứng dụng OIDC đang đăng ký trên hệ thống.'
                    : 'Manage all registered OIDC applications across the organization.'}
              </p>
            </div>
          </div>

          <button
            type="button"
            className="btn btn--primary btn--sm"
            disabled={flight.pending}
            onClick={openCreate}
          >
            <IconPlus size={14} />
            <span>{vi ? 'Đăng ký ứng dụng' : 'Register application'}</span>
          </button>
        </div>

        {/* Search, Status Filter & View Mode Toolbar */}
        {!loading && clients.length > 0 && (
          <div className="ap-toolbar">
            <div className="ap-search-wrap">
              <div className="field-box ap-search-box">
                <span className="field-box-icon">
                  <IconSearch size={14} />
                </span>
                <input
                  type="text"
                  className="field-box-input"
                  value={searchQuery}
                  placeholder={vi ? 'Tìm theo tên, Client ID hoặc URL...' : 'Search by name, Client ID, or URL...'}
                  aria-label={vi ? 'Tìm ứng dụng' : 'Search applications'}
                  onChange={(event) => setSearchQuery(event.target.value)}
                />
                {searchQuery.length > 0 && (
                  <button
                    type="button"
                    className="field-box-clear"
                    aria-label={vi ? 'Xóa tìm kiếm' : 'Clear search'}
                    onClick={() => setSearchQuery('')}
                  >
                    <IconX size={13} />
                  </button>
                )}
              </div>
            </div>

            <div className="ap-toolbar-right">
              <div className="ap-segment" role="group" aria-label={vi ? 'Lọc trạng thái' : 'Status filter'}>
                <button
                  type="button"
                  className={statusFilter === 'all' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setStatusFilter('all')}
                >
                  {vi ? 'Tất cả' : 'All'}
                </button>
                <button
                  type="button"
                  className={statusFilter === 'active' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setStatusFilter('active')}
                >
                  {vi ? 'Hoạt động' : 'Active'}
                </button>
                <button
                  type="button"
                  className={statusFilter === 'disabled' ? 'ap-seg-btn ap-seg-btn--active' : 'ap-seg-btn'}
                  onClick={() => setStatusFilter('disabled')}
                >
                  {vi ? 'Đã tắt' : 'Disabled'}
                </button>
              </div>

              <div className="ap-segment" role="group" aria-label={vi ? 'Kiểu hiển thị' : 'View mode'}>
                <button
                  type="button"
                  className={
                    viewMode === 'cards'
                      ? 'ap-seg-btn ap-seg-btn--icon ap-seg-btn--active'
                      : 'ap-seg-btn ap-seg-btn--icon'
                  }
                  title={vi ? 'Xem dạng thẻ' : 'Card view'}
                  aria-label={vi ? 'Xem dạng thẻ' : 'Card view'}
                  onClick={() => setViewMode('cards')}
                >
                  <IconLayoutGrid size={14} />
                </button>
                <button
                  type="button"
                  className={
                    viewMode === 'table'
                      ? 'ap-seg-btn ap-seg-btn--icon ap-seg-btn--active'
                      : 'ap-seg-btn ap-seg-btn--icon'
                  }
                  title={vi ? 'Xem dạng bảng' : 'Table view'}
                  aria-label={vi ? 'Xem dạng bảng' : 'Table view'}
                  onClick={() => setViewMode('table')}
                >
                  <IconList size={14} />
                </button>
              </div>
            </div>
          </div>
        )}

        {loading ? (
          <div className="loading-screen">
            {vi ? 'Đang tải danh sách ứng dụng...' : 'Loading applications...'}
          </div>
        ) : listError != null && clients.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconRefreshCw size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không thể tải danh sách ứng dụng' : 'Could not load applications'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Hãy thử tải lại để đồng bộ danh sách mới nhất từ máy chủ.'
                : 'Try reloading to fetch the latest list from the server.'}
            </p>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => void loadClients()}
            >
              <IconRefreshCw size={14} />
              <span>{vi ? 'Tải lại ứng dụng' : 'Reload applications'}</span>
            </button>
          </div>
        ) : clients.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconLayers size={22} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Chưa có ứng dụng nào được đăng ký' : 'No applications registered yet'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Đăng ký ứng dụng OIDC đầu tiên để nhận Client ID, mã bí mật và kết nối đăng nhập tập trung với Tài khoản KWork.'
                : 'Register your first OIDC application to receive a Client ID, secret, and enable single sign-in with KWork Account.'}
            </p>
            <button
              type="button"
              className="btn btn--primary btn--sm"
              disabled={flight.pending}
              onClick={openCreate}
            >
              <IconPlus size={14} />
              <span>{vi ? 'Đăng ký ứng dụng đầu tiên' : 'Register your first application'}</span>
            </button>
          </div>
        ) : visibleClients.length === 0 ? (
          <div className="ov-empty">
            <span className="ov-empty-emblem" aria-hidden="true">
              <IconSearch size={20} />
            </span>
            <h3 className="ov-empty-title">
              {vi ? 'Không tìm thấy ứng dụng phù hợp' : 'No matching applications'}
            </h3>
            <p className="ov-empty-desc">
              {vi
                ? 'Thử từ khóa khác hoặc xóa bộ lọc trạng thái hiện tại.'
                : 'Try a different search term or reset your active filter.'}
            </p>
            {hasActiveFilter && (
              <button
                type="button"
                className="btn btn--secondary btn--sm"
                onClick={() => {
                  setSearchQuery('')
                  setStatusFilter('all')
                }}
              >
                <IconX size={13} />
                <span>{vi ? 'Xóa bộ lọc' : 'Clear filters'}</span>
              </button>
            )}
          </div>
        ) : viewMode === 'cards' ? (
          <div className="ap-cards-grid">
            {visibleClients.map((client) => {
              const isActive = client.status === 'active'
              const copyIdKey = `id:${client.id}`
              return (
                <article key={client.id} className="ap-client-card">
                  <div>
                    <div className="ap-client-head">
                      <div className="ap-client-id-wrap">
                        <span
                          className={
                            isActive
                              ? 'ap-client-avatar'
                              : 'ap-client-avatar ap-client-avatar--muted'
                          }
                          aria-hidden="true"
                        >
                          {formatInitials(client.name, client.clientId)}
                        </span>
                        <div className="ap-client-meta">
                          <h3 className="ap-client-name" title={client.name}>
                            <Link className="apd-title-link" to={detailPath(client.clientId)}>
                              {client.name}
                            </Link>
                          </h3>
                          <div className="ap-client-id-row">
                            <span>{client.clientId}</span>
                            <span>· v{client.version}</span>
                            <button
                              type="button"
                              className="ov-copy-mini"
                              title={t('copy')}
                              onClick={() => void copyText(copyIdKey, client.clientId)}
                            >
                              {copiedKey === copyIdKey ? (
                                <IconCheck size={11} />
                              ) : (
                                <IconCopy size={11} />
                              )}
                            </button>
                          </div>
                        </div>
                      </div>

                      <span className={isActive ? 'badge badge--success' : 'badge badge--danger'}>
                        {isActive ? (vi ? 'Hoạt động' : 'Active') : vi ? 'Đã tắt' : 'Disabled'}
                      </span>
                    </div>

                    <div className="ap-client-body">
                      <div className="ap-uri-list">
                        {(client.metadata.redirect_uris ?? []).slice(0, 2).map((uri) => (
                          <div key={uri} className="ap-uri-chip" title={uri}>
                            <IconLink size={12} />
                            <span className="ap-uri-text">{uri}</span>
                          </div>
                        ))}
                        {(client.metadata.redirect_uris ?? []).length > 2 && (
                          <span className="hint">
                            {vi
                              ? `+${(client.metadata.redirect_uris ?? []).length - 2} địa chỉ callback khác`
                              : `+${(client.metadata.redirect_uris ?? []).length - 2} more callback URL(s)`}
                          </span>
                        )}
                      </div>

                      <div className="ap-policy-row">
                        {client.requireMfa && (
                          <span className="badge">
                            <IconShieldCheck size={12} />
                            <span>{vi ? 'Bắt buộc 2 lớp' : '2FA required'}</span>
                          </span>
                        )}
                        <span className="badge">
                          {client.consent === 'trusted'
                            ? vi
                              ? 'Tin cậy'
                              : 'Trusted'
                            : vi
                              ? 'Hỏi cấp quyền'
                              : 'Ask consent'}
                        </span>
                        <span className="badge mono">
                          {client.scopes.length} {vi ? 'quyền' : 'scopes'}
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="ap-client-foot">
                    <div className="ap-client-actions">
                      <Link
                        className="btn btn--primary btn--sm ov-btn-glide"
                        to={detailPath(client.clientId)}
                      >
                        <span>{vi ? 'Quản lý' : 'Open console'}</span>
                        <IconArrowRight size={13} />
                      </Link>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={flight.pending}
                        onClick={() => openEdit(client)}
                      >
                        <IconEdit size={13} />
                        <span>{vi ? 'Sửa' : 'Edit'}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn--secondary btn--sm"
                        disabled={flight.pending}
                        onClick={() => setRotateTarget(client)}
                      >
                        <IconRefreshCw size={13} />
                        <span>{vi ? 'Đổi mã' : 'Rotate'}</span>
                      </button>
                    </div>

                    <button
                      type="button"
                      className={
                        isActive ? 'btn btn--danger btn--sm' : 'btn btn--secondary btn--sm'
                      }
                      disabled={flight.pending || (personal && client.disabledByAdmin)}
                      title={
                        personal && client.disabledByAdmin
                          ? vi
                            ? 'Quản trị viên đã tắt ứng dụng'
                            : 'Disabled by an administrator'
                          : undefined
                      }
                      onClick={() =>
                        setStatusTarget({
                          client,
                          next: isActive ? 'disabled' : 'active',
                        })
                      }
                    >
                      <IconPower size={13} />
                      <span>
                        {isActive ? (vi ? 'Tắt' : 'Disable') : vi ? 'Bật lại' : 'Enable'}
                      </span>
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        ) : (
          <div className="dt-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>{vi ? 'Ứng dụng' : 'Application'}</th>
                  <th>{vi ? 'Callback URI' : 'Callback URLs'}</th>
                  <th>{vi ? 'Chính sách' : 'Policy'}</th>
                  <th>{vi ? 'Trạng thái' : 'Status'}</th>
                  <th className="table-right">{vi ? 'Thao tác' : 'Actions'}</th>
                </tr>
              </thead>
              <tbody>
                {visibleClients.map((client, idx) => {
                  const uris = client.metadata.redirect_uris ?? []
                  const appMenu: RowActionItem[] = [
                    {
                      id: 'edit',
                      label: vi ? 'Chỉnh sửa cấu hình' : 'Edit settings',
                      icon: <IconEdit size={14} />,
                      disabled: flight.pending,
                      onSelect: () => openEdit(client),
                    },
                    {
                      id: 'rotate',
                      label: vi ? 'Đổi mã bí mật' : 'Rotate secret',
                      icon: <IconRefreshCw size={14} />,
                      disabled: flight.pending,
                      onSelect: () => setRotateTarget(client),
                    },
                    {
                      id: 'toggle',
                      label:
                        client.status === 'active'
                          ? vi
                            ? 'Tắt ứng dụng'
                            : 'Disable application'
                          : vi
                            ? 'Bật lại ứng dụng'
                            : 'Enable application',
                      icon: <IconPower size={14} />,
                      tone: client.status === 'active' ? 'danger' : 'default',
                      dividerBefore: true,
                      disabled: flight.pending || (personal && client.disabledByAdmin),
                      onSelect: () =>
                        setStatusTarget({
                          client,
                          next: client.status === 'active' ? 'disabled' : 'active',
                        }),
                    },
                  ]

                  return (
                    <tr key={client.id}>
                      <td>
                        <div className="dt-entity">
                          <span className="dt-avatar" aria-hidden="true">
                            {client.name.slice(0, 2).toUpperCase()}
                          </span>
                          <div className="dt-entity-copy">
                            <Link
                              className="dt-entity-name"
                              title={client.name}
                              to={detailPath(client.clientId)}
                            >
                              {client.name}
                            </Link>
                            <span className="dt-entity-sub mono" title={client.clientId}>
                              {client.clientId} · v{client.version}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div className="dt-chips" title={uris.join('\n')}>
                          <span className="dt-truncate mono">{uris[0] ?? '—'}</span>
                          {uris.length > 1 && (
                            <span className="dt-pill dt-pill--muted">+{uris.length - 1}</span>
                          )}
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <div className="dt-chips">
                          {client.requireMfa && (
                            <span className="dt-pill dt-pill--success">2FA</span>
                          )}
                          <span className="dt-pill">
                            {client.consent === 'trusted'
                              ? vi
                                ? 'Tin cậy'
                                : 'Trusted'
                              : vi
                                ? 'Hỏi quyền'
                                : 'Consent'}
                          </span>
                        </div>
                      </td>
                      <td className="dt-nowrap">
                        <span className="dt-status">
                          <span
                            className={
                              client.status === 'active'
                                ? 'dt-dot dt-dot--success'
                                : 'dt-dot dt-dot--danger'
                            }
                            aria-hidden="true"
                          />
                          <span>
                            {client.status === 'active'
                              ? vi
                                ? 'Hoạt động'
                                : 'Active'
                              : vi
                                ? 'Đã tắt'
                                : 'Disabled'}
                          </span>
                        </span>
                      </td>
                      <td className="table-right dt-nowrap">
                        <div className="dt-actions">
                          <Link className="dt-action-link" to={detailPath(client.clientId)}>
                            <span>{vi ? 'Quản lý' : 'Manage'}</span>
                            <IconArrowRight size={12} />
                          </Link>
                          <RowActionMenu
                            label={vi ? `Thao tác cho ${client.name}` : `Actions for ${client.name}`}
                            items={appMenu}
                            dropUp={visibleClients.length > 2 && idx >= visibleClients.length - 2}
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
            <span className="hint">
              {vi ? 'Vẫn còn ứng dụng khác' : 'More applications available'}
            </span>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={pageFlight.pending || flight.pending || loading}
              onClick={() => void pageFlight.run(() => loadClients(nextCursor, true))}
            >
              {vi ? 'Tải thêm' : 'Load more'}
            </button>
          </div>
        )}
      </section>

      {/* Register / Edit Application Modal (Custom Monochrome Inputs & Controls) */}
      <ModalDialog
        open={Boolean(editorMode)}
        title={
          editorMode?.type === 'edit'
            ? vi
              ? `Chỉnh sửa ${editorMode.client.name}`
              : `Edit ${editorMode.client.name}`
            : vi
              ? 'Đăng ký ứng dụng mới'
              : 'Register application'
        }
        wide
        onClose={closeEditor}
      >
        <form className="form-stack" onSubmit={handleSaveClient}>
          {saveChallenge && (
            <div className="stack-sm">
              <Alert
                tone="warning"
                message={
                  saveChallenge === 'password'
                    ? vi
                      ? 'Để lưu cấu hình này, hãy xác thực bằng email, mật khẩu và MFA. Sau đó trang sẽ tự hoàn tất lần lưu này.'
                      : 'Verify with your email, password and MFA to finish this save automatically.'
                    : saveChallenge === 'mfa'
                      ? vi
                        ? 'Chọn “Xác thực và lưu” để xác thực lại bằng cùng tài khoản.'
                        : 'Choose “Verify and save” to verify again with the same account.'
                      : vi
                        ? 'Phiên đã hết hạn. Đăng nhập lại bằng cùng tài khoản để tiếp tục với bản nháp này.'
                        : 'Your session expired. Sign in with the same account to return to this draft.'
                }
              />
              <div>
                <button
                  type="submit"
                  className="btn btn--secondary btn--sm"
                  disabled={flight.pending}
                >
                  {saveChallenge === 'signin'
                    ? t('navSignIn')
                    : vi
                      ? 'Xác thực và lưu'
                      : 'Verify and save'}
                </button>
              </div>
            </div>
          )}

          {formError && (
            <Alert tone="danger" {...formError} />
          )}

          <div className="ap-form-cols">
            <div className="field">
              <div className="field-row">
                <label className="label" htmlFor="cli-name">
                  {vi ? 'Tên hiển thị' : 'Display name'}
                </label>
                <span className="field-counter">{form.name.length}/100</span>
              </div>
              <div className="field-box">
                <span className="field-box-icon">
                  <IconLayers size={15} />
                </span>
                <input
                  id="cli-name"
                  className="field-box-input"
                  type="text"
                  maxLength={100}
                  placeholder={vi ? 'VD: KWork Portal' : 'e.g. KWork Portal'}
                  value={form.name}
                  required
                  autoFocus
                  onChange={(event) => setForm((prev) => ({ ...prev, name: event.target.value }))}
                />
              </div>
            </div>

            <div className="field">
              <label className="label" htmlFor="cli-id">
                {vi ? 'Mã định danh ứng dụng' : 'Client ID'}
              </label>
              <div
                className={
                  editorMode?.type === 'edit' ? 'field-box field-box--locked' : 'field-box'
                }
              >
                <span className="field-box-icon">
                  <IconTerminal size={15} />
                </span>
                <input
                  id="cli-id"
                  className="field-box-input mono"
                  type="text"
                  maxLength={128}
                  placeholder="my-web-app"
                  value={form.clientId}
                  disabled={editorMode?.type === 'edit'}
                  required
                  onChange={(event) =>
                    setForm((prev) => ({ ...prev, clientId: event.target.value }))
                  }
                />
                {editorMode?.type === 'edit' && (
                  <span className="field-box-pill">
                    <IconLock size={11} />
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="field">
            <label className="label" htmlFor="cli-redirects">
              {vi
                ? 'Địa chỉ quay lại sau đăng nhập (mỗi dòng một địa chỉ)'
                : 'Callback URLs (one per line)'}
            </label>
            <textarea
              id="cli-redirects"
              className="textarea mono"
              placeholder="https://app.example.com/auth/callback"
              value={form.redirectUris}
              required
              onChange={(event) =>
                setForm((prev) => ({ ...prev, redirectUris: event.target.value }))
              }
            />
          </div>

          <div className="field">
            <label className="label" htmlFor="cli-logout">
              {vi
                ? 'Địa chỉ quay lại sau đăng xuất (tùy chọn, mỗi dòng một địa chỉ)'
                : 'Post-logout redirect URLs (optional, one per line)'}
            </label>
            <textarea
              id="cli-logout"
              className="textarea mono"
              placeholder="https://app.example.com/"
              value={form.postLogoutRedirectUris}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, postLogoutRedirectUris: event.target.value }))
              }
            />
          </div>

          <div className="field">
            <span className="label">
              {vi ? 'Thông tin được phép truy cập' : 'Allowed permissions'}
            </span>
            <div className="ap-scope-grid">
              {ALL_SCOPES.map((scope) => {
                const checked = form.scopes.includes(scope)
                const locked = scope === 'openid'
                return (
                  <label
                    key={scope}
                    className={
                      checked ? 'ap-scope-card ap-scope-card--active' : 'ap-scope-card'
                    }
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={locked}
                      onChange={() => toggleScope(scope)}
                    />
                    <span className="ap-scope-check" aria-hidden="true">
                      {locked ? <IconLock size={11} /> : <IconCheck size={12} />}
                    </span>
                    <span className="ap-scope-text">
                      <span className="ap-scope-title">
                        {vi ? SCOPE_META[scope].vi : SCOPE_META[scope].en}
                      </span>
                      <span className="ap-scope-code">{scope}</span>
                    </span>
                  </label>
                )
              })}
            </div>
          </div>

          <div className="ap-form-cols">
            <div className="field">
              <label className="label" htmlFor="cli-consent">
                {vi ? 'Màn hình hỏi quyền' : 'Consent policy'}
              </label>
              <SelectField<'explicit' | 'trusted'>
                id="cli-consent"
                placement="up"
                icon={<IconShieldCheck size={14} />}
                value={form.consent}
                disabled={
                  personal ||
                  (editorMode?.type === 'edit' && editorMode.client.personal) ||
                  form.scopes.includes('offline_access')
                }
                options={
                  !personal && !(editorMode?.type === 'edit' && editorMode.client.personal)
                    ? ([
                        {
                          value: 'explicit',
                          label: vi ? 'Hỏi ý kiến người dùng' : 'Ask user for consent',
                          description: vi
                            ? 'Hiển thị danh sách quyền trước khi kết nối'
                            : 'Show requested permissions before connecting',
                        },
                        {
                          value: 'trusted',
                          label: vi ? 'Nội bộ tin cậy (bỏ qua)' : 'Trusted (skip consent)',
                          description: vi
                            ? 'Chỉ dùng cho ứng dụng nội bộ đáng tin cậy'
                            : 'For first-party trusted internal apps',
                        },
                      ] satisfies SelectOption<'explicit' | 'trusted'>[])
                    : ([
                        {
                          value: 'explicit',
                          label: vi ? 'Hỏi ý kiến người dùng' : 'Ask user for consent',
                          description: vi
                            ? 'Bắt buộc đối với ứng dụng cá nhân'
                            : 'Required for personal applications',
                        },
                      ] satisfies SelectOption<'explicit' | 'trusted'>[])
                }
                onChange={(nextValue) =>
                  setForm((prev) => ({
                    ...prev,
                    consent: nextValue,
                  }))
                }
              />
            </div>

            <div className="field">
              <label className="label" htmlFor="cli-auth">
                {vi ? 'Cách gửi mã bí mật' : 'Secret auth method'}
              </label>
              <SelectField<'client_secret_basic' | 'client_secret_post'>
                id="cli-auth"
                placement="up"
                icon={<IconKeyRound size={14} />}
                value={form.tokenEndpointAuthMethod}
                options={[
                  {
                    value: 'client_secret_basic',
                    label: vi ? 'Tiêu đề HTTP Basic' : 'HTTP Basic auth',
                    description: vi ? 'Khuyên dùng theo chuẩn OIDC' : 'Recommended OIDC default',
                  },
                  {
                    value: 'client_secret_post',
                    label: vi ? 'Nội dung biểu mẫu' : 'Form body credentials',
                    description: vi ? 'Gửi trong body POST /token' : 'Sent in POST /token form body',
                  },
                ]}
                onChange={(nextValue) =>
                  setForm((prev) => ({
                    ...prev,
                    tokenEndpointAuthMethod: nextValue,
                  }))
                }
              />
            </div>
          </div>

          <label className="ap-switch-card">
            <span className="ap-switch-copy">
              <span className="ap-switch-title">
                {vi ? 'Bắt buộc xác thực hai lớp (2FA)' : 'Require two-factor authentication'}
              </span>
              <span className="ap-switch-sub">
                {vi
                  ? 'Yêu cầu người dùng xác nhận bước thứ hai trên mọi lượt đăng nhập vào ứng dụng này.'
                  : 'Require a second verification step on every sign-in to this application.'}
              </span>
            </span>
            <span className="ap-switch">
              <input
                type="checkbox"
                checked={form.requireMfa}
                onChange={(event) =>
                  setForm((prev) => ({ ...prev, requireMfa: event.target.checked }))
                }
              />
              <span className="ap-switch-track" aria-hidden="true">
                <span className="ap-switch-thumb" />
              </span>
            </span>
          </label>

          <div className="btn-group justify-end">
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={flight.pending}
              onClick={closeEditor}
            >
              {t('cancel')}
            </button>
            <button type="submit" className="btn btn--primary btn--sm" disabled={flight.pending}>
              <IconCheck size={14} />
              <span>
                {flight.pending
                  ? t('saving')
                  : saveChallenge === 'signin'
                    ? t('navSignIn')
                    : saveChallenge
                      ? vi
                        ? 'Xác thực và lưu'
                        : 'Verify and save'
                      : editorMode?.type === 'edit'
                        ? t('saveChanges')
                        : vi
                          ? 'Tạo ứng dụng'
                          : 'Create application'}
              </span>
            </button>
          </div>
        </form>
      </ModalDialog>

      {/* Pre-rotation warning modal */}
      <ModalDialog
        open={Boolean(rotateTarget)}
        title={
          vi
            ? `Đổi mã bí mật cho ${rotateTarget?.name ?? ''}`
            : `Rotate secret for ${rotateTarget?.name ?? ''}`
        }
        onClose={() => setRotateTarget(null)}
        footer={
          <>
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              onClick={() => setRotateTarget(null)}
            >
              {t('cancel')}
            </button>
            <button
              type="button"
              className="btn btn--danger-solid btn--sm"
              disabled={flight.pending}
              onClick={() => void handleConfirmRotate()}
            >
              <IconRefreshCw size={13} />
              <span>{vi ? 'Đổi mã ngay' : 'Rotate secret now'}</span>
            </button>
          </>
        }
      >
        <p className="page-desc">
          {vi ? (
            <>
              Đổi mã bí mật sẽ vô hiệu hóa mã cũ ngay lập tức và đóng các kết nối cũ của{' '}
              <strong>{rotateTarget?.name}</strong>. Hãy chắc chắn bạn đã sẵn sàng cập nhật cấu hình
              trên máy chủ của ứng dụng này.
            </>
          ) : (
            <>
              Rotating the secret immediately stops accepting the old secret and invalidates older
              grants for <strong>{rotateTarget?.name}</strong>. Make sure you are ready to update the
              application&apos;s configuration immediately.
            </>
          )}
        </p>
      </ModalDialog>

      {/* One-time secret reveal modal */}
      <ModalDialog
        open={Boolean(oneTimeSecret)}
        title={vi ? 'Mã bí mật mới của ứng dụng' : 'New application secret'}
        hideCloseButton
        onClose={() => undefined}
        footer={
          <button
            type="button"
            className="btn btn--primary btn--sm"
            onClick={() => setOneTimeSecret(null)}
          >
            <IconCheck size={14} />
            <span>{vi ? 'Tôi đã lưu lại mã bí mật' : "I've saved the secret"}</span>
          </button>
        }
      >
        {oneTimeSecret && (
          <div>
            <Alert
              tone="warning"
              title={vi ? 'Hãy sao chép mã này ngay bây giờ' : 'Copy this secret now'}
              message={
                vi
                  ? `Bạn sẽ không thể xem lại mã này sau khi đóng cửa sổ. Hãy cập nhật ngay cho máy chủ của ${oneTimeSecret.name}.`
                  : `You won't be able to view this secret again after closing this window. Update ${oneTimeSecret.name}'s server configuration right away.`
              }
            />
            <SecretRevealBox
              secret={oneTimeSecret.secret}
              label={vi ? 'Mã bí mật ứng dụng' : 'Application secret'}
            />
          </div>
        )}
      </ModalDialog>

      {/* Enable / Disable modal */}
      <ModalDialog
        open={Boolean(statusTarget)}
        title={
          statusTarget?.next === 'disabled'
            ? vi
              ? 'Tắt ứng dụng'
              : 'Disable application'
            : vi
              ? 'Bật lại ứng dụng'
              : 'Enable application'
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
                statusTarget?.next === 'disabled'
                  ? 'btn btn--danger-solid btn--sm'
                  : 'btn btn--primary btn--sm'
              }
              disabled={flight.pending}
              onClick={() => void handleConfirmStatus()}
            >
              <IconPower size={13} />
              <span>
                {statusTarget?.next === 'disabled'
                  ? vi
                    ? 'Tắt ứng dụng'
                    : 'Disable application'
                  : vi
                    ? 'Bật lại ứng dụng'
                    : 'Enable application'}
              </span>
            </button>
          </>
        }
      >
        {statusTarget && (
          <p className="page-desc">
            {statusTarget.next === 'disabled'
              ? vi
                ? `Tắt ${statusTarget.client.name} sẽ chặn đăng nhập mới và hủy các phiên hiện tại kết nối tới ứng dụng này.`
                : `Disabling ${statusTarget.client.name} immediately blocks new sign-ins and invalidates existing KWork Account sessions for it.`
              : vi
                ? `Bật lại ${statusTarget.client.name} cho phép thành viên đăng nhập trở lại.`
                : `Enabling ${statusTarget.client.name} allows users to sign in to it again.`}
          </p>
        )}
      </ModalDialog>
    </>
  )
}
