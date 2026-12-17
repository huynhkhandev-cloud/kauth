import { useEffect, useId, useRef, useState } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { IconArrowRight, IconBell, IconCheck } from '@/shared/ui/Icons.tsx'
import { formatRelativeTime } from '@/shared/utils/format.ts'
import { useNotificationHub } from './NotificationHub.tsx'

interface PopoverNotice {
  id: string
  sequence: number
  title: { vi: string; en: string }
  body: { vi: string; en: string }
  category: string
  scope: string
  createdAt: string
  readAt: string | null
  actionPath: string | null
}

function isSafeInternalPath(path: string | null): path is string {
  return Boolean(path && /^\/(?:account|orgs|internal|contact)(?:[/?#]|$)/.test(path) && !path.includes('\\'))
}

export function NotificationBellPopover() {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const { location, navigate } = useRouter()
  const { session } = useSession()
  const hub = useNotificationHub()

  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<PopoverNotice[]>([])
  const [latestSeq, setLatestSeq] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const panelId = useId()

  useEffect(() => {
    setOpen(false)
  }, [location.pathname, location.search])

  useEffect(() => {
    if (!open) return
    const onPointerDown = (event: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  useEffect(() => {
    if (!open || !session?.user.id) return
    const controller = new AbortController()
    setLoading(true)
    void apiRequest<{ items: PopoverNotice[]; latestSequence: number | null }>(
      '/me/notifications?limit=6&unreadOnly=false',
      { signal: controller.signal },
    )
      .then((res) => {
        if (controller.signal.aborted) return
        setItems(res.items)
        setLatestSeq(res.latestSequence)
      })
      .catch(() => {
        // Non-blocking quick popover fetch; full inbox handles detailed errors.
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [open, hub.revision, session?.user.id])

  async function markRead(notice: PopoverNotice) {
    if (busy || !session?.user.id) return
    setBusy(true)
    try {
      if (!notice.readAt) {
        await apiRequest(`/me/notifications/${encodeURIComponent(notice.id)}/read`, {
          method: 'POST',
          body: {},
          expectedUserId: session.user.id,
        })
        hub.invalidate()
      }
      setOpen(false)
      if (isSafeInternalPath(notice.actionPath)) {
        navigate(notice.actionPath)
      } else {
        navigate(`${ROUTES.notifications}?id=${encodeURIComponent(notice.id)}`)
      }
    } finally {
      setBusy(false)
    }
  }

  async function markAllRead() {
    if (busy || !latestSeq || !session?.user.id) return
    setBusy(true)
    try {
      await apiRequest('/me/notifications/read-through', {
        method: 'POST',
        body: { sequence: latestSeq },
        expectedUserId: session.user.id,
      })
      hub.invalidate()
      setItems((prev) => prev.map((it) => ({ ...it, readAt: it.readAt ?? new Date().toISOString() })))
    } finally {
      setBusy(false)
    }
  }

  const label = vi ? 'Thông báo' : 'Notifications'
  const isInboxPage = location.pathname === ROUTES.notifications

  return (
    <div ref={wrapRef} className="bell-wrap">
      <button
        type="button"
        className={open || isInboxPage ? 'inbox-trigger inbox-trigger--active' : 'inbox-trigger'}
        aria-label={label + (hub.unread !== null ? ` (${hub.unread})` : '')}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-controls={open ? panelId : undefined}
        title={label}
        onClick={() => setOpen((prev) => !prev)}
      >
        <IconBell size={17} />
        {hub.unread !== null && hub.unread > 0 && <b>{hub.unread > 99 ? '99+' : hub.unread}</b>}
      </button>

      {open && (
        <div
          id={panelId}
          role="dialog"
          aria-label={label}
          className="bell-popover"
        >
          <div className="bell-head">
            <div className="bell-head-title">
              <strong>{label}</strong>
              <span className={hub.live ? 'bell-live bell-live--ok' : 'bell-live'}>
                <span className="bell-live-dot" aria-hidden="true" />
                <span>{hub.live ? (vi ? 'Trực tiếp' : 'Live') : vi ? 'Kết nối lại' : 'Reconnecting'}</span>
              </span>
            </div>
            {Boolean(hub.unread && latestSeq) && (
              <button
                type="button"
                className="btn btn--ghost btn--sm"
                disabled={busy}
                onClick={() => void markAllRead()}
              >
                <IconCheck size={13} />
                <span>{vi ? 'Đọc hết' : 'Mark all'}</span>
              </button>
            )}
          </div>

          <div className="bell-list">
            {loading && items.length === 0 && (
              <div className="bell-empty">{vi ? 'Đang tải thông báo…' : 'Loading notifications…'}</div>
            )}
            {!loading && items.length === 0 && (
              <div className="bell-empty">
                {vi ? 'Chưa có thông báo mới.' : 'You are all caught up.'}
              </div>
            )}
            {items.map((item) => (
              <button
                key={item.id}
                type="button"
                className={item.readAt ? 'bell-item' : 'bell-item bell-item--unread'}
                disabled={busy}
                onClick={() => void markRead(item)}
              >
                <span className="bell-item-dot" aria-hidden="true" />
                <span className="bell-item-copy">
                  <span className="bell-item-top">
                    <span className="bell-item-title">{item.title[locale]}</span>
                    <span className="bell-item-time">{formatRelativeTime(item.createdAt, locale)}</span>
                  </span>
                  <span className="bell-item-body">{item.body[locale]}</span>
                </span>
              </button>
            ))}
          </div>

          <div className="bell-foot">
            <Link
              to={ROUTES.notifications}
              className="bell-foot-link"
              onClick={() => setOpen(false)}
            >
              <span>{vi ? 'Mở tất cả thông báo' : 'View all notifications'}</span>
              <IconArrowRight size={13} />
            </Link>
          </div>
        </div>
      )}
    </div>
  )
}
