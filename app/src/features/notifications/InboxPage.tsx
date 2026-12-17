import { useMemo, useState } from 'react'
import { ROUTES } from '@/app/routes.ts'
import { QuotaOffers } from '@/features/billing/QuotaUsage.tsx'
import { apiRequest } from '@/platform/http/api-client.ts'
import { errorSummary } from '@/platform/http/api-error.ts'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { Link } from '@/platform/router/Router.tsx'
import { useRouter } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { useApiResource } from '@/shared/hooks/useApiResource.ts'
import { Alert } from '@/shared/ui/Alert.tsx'
import { IconArrowRight, IconBell, IconCheck } from '@/shared/ui/Icons.tsx'
import { SelectField } from '@/shared/ui/SelectField.tsx'
import { formatDateTime, formatRelativeTime } from '@/shared/utils/format.ts'
import { useNotificationHub } from './NotificationHub.tsx'

type Text = { vi: string; en: string }
interface Notice {
  id: string
  sequence: number
  title: Text
  body: Text
  category: string
  scope: string
  createdAt: string
  readAt: string | null
  actionPath: string | null
  type: string
  orgId: string | null
  billingAccountId: string | null
  metadata?: { bucket?: string }
}

interface Page {
  items: Notice[]
  latestSequence: number | null
  nextCursor: string | null
}

const base = '/me/notifications'
const categories = [
  ['', 'Tất cả', 'All'],
  ['quota', 'Hạn mức', 'Quota'],
  ['billing', 'Thanh toán', 'Billing'],
  ['refund', 'Hoàn tiền', 'Refunds'],
  ['withdrawal', 'Rút tiền', 'Withdrawals'],
  ['security', 'Bảo mật', 'Security'],
  ['system', 'Hệ thống', 'System'],
] as const

const scopes = [
  ['', 'Tất cả', 'All'],
  ['personal', 'Cá nhân', 'Personal'],
  ['org', 'Tổ chức', 'Organization'],
  ['internal', 'Internal', 'Internal'],
] as const

function isSafePath(path: string | null): path is string {
  return Boolean(
    path && /^\/(?:account|orgs|internal|contact)(?:[/?#]|$)/.test(path) && !path.includes('\\'),
  )
}

function dayGroupLabel(iso: string, locale: 'vi' | 'en'): string {
  const date = new Date(iso)
  const now = new Date()
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()
  const startItem = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
  const diffDays = Math.round((startToday - startItem) / 86_400_000)
  if (diffDays === 0) return locale === 'vi' ? 'Hôm nay' : 'Today'
  if (diffDays === 1) return locale === 'vi' ? 'Hôm qua' : 'Yesterday'
  return new Intl.DateTimeFormat(locale === 'vi' ? 'vi-VN' : 'en-US', {
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(date)
}

export default function InboxPage() {
  const { locale } = useI18n()
  const vi = locale === 'vi'
  const hub = useNotificationHub()
  const { session } = useSession()
  const { location } = useRouter()

  const [category, setCategory] = useState('')
  const [scope, setScope] = useState('')
  const [orgId, setOrgId] = useState('')
  const [onlyUnread, setOnlyUnread] = useState(false)
  const [pages, setPages] = useState<string[]>([])
  const [working, setWorking] = useState(false)
  const [failure, setFailure] = useState<unknown>(null)

  const orgs = useApiResource<{ items: { id: string; name: string }[] }>(
    scope === 'org' ? '/me/organizations' : null,
  )

  const query = new URLSearchParams({ limit: '20', unreadOnly: String(onlyUnread) })
  if (scope === 'org' && orgId) query.set('orgId', orgId)
  if (category) query.set('category', category)
  if (scope) query.set('scope', scope)
  if (pages.length) query.set('cursor', pages[pages.length - 1])

  const selected = new URLSearchParams(location.search).get('id')
  const inbox = useApiResource<Page>(selected ? null : base + '?' + query, hub.revision)
  const detail = useApiResource<Notice>(
    selected ? base + '/' + encodeURIComponent(selected) : null,
    hub.revision,
  )
  const items = selected ? (detail.data ? [detail.data] : []) : inbox.data?.items ?? []
  const resource = selected ? detail : inbox

  const orgOptions = useMemo(
    () => [
      { value: '', label: vi ? 'Tất cả tổ chức' : 'All organizations' },
      ...(orgs.data?.items ?? []).map((o) => ({ value: o.id, label: o.name })),
    ],
    [orgs.data, vi],
  )

  const grouped = useMemo(() => {
    const map = new Map<string, Notice[]>()
    for (const item of items) {
      const key = dayGroupLabel(item.createdAt, locale)
      const list = map.get(key) ?? []
      list.push(item)
      map.set(key, list)
    }
    return [...map.entries()]
  }, [items, locale])

  async function mark(path: string, body: object) {
    if (working) return
    setWorking(true)
    setFailure(null)
    try {
      await apiRequest(base + path, { method: 'POST', body, expectedUserId: session?.user.id })
      hub.invalidate()
      resource.reload()
    } catch (error) {
      setFailure(error)
    } finally {
      setWorking(false)
    }
  }

  const message = failure || resource.error

  return (
    <div className="ws-page">
      <header className="ws-header">
        <div className="ws-header-copy">
          <div className="ws-actions">
            <span className="ws-eyebrow">{vi ? 'Trung tâm thông báo' : 'Notification Hub'}</span>
            <span className={hub.live ? 'bell-live bell-live--ok' : 'bell-live'}>
              <span className="bell-live-dot" aria-hidden="true" />
              <span>{hub.live ? (vi ? 'Trực tiếp (SSE)' : 'Live stream') : vi ? 'Đang kết nối lại' : 'Reconnecting'}</span>
            </span>
          </div>
          <h1>{vi ? 'Hộp thư thông báo' : 'Notifications'}</h1>
          <p>
            {hub.unread === null
              ? vi
                ? 'Cập nhật tức thì về hạn mức, thanh toán, rút tiền, tổ chức và bảo mật.'
                : 'Real-time updates for quotas, billing, withdrawals, organizations, and security.'
              : vi
                ? `${hub.unread} thông báo chưa đọc`
                : `${hub.unread} unread notifications`}
          </p>
        </div>

        <div className="ws-actions">
          {selected ? (
            <Link to={ROUTES.notifications} className="btn btn--secondary btn--sm">
              {vi ? 'Quay lại hộp thư' : 'All notifications'}
            </Link>
          ) : (
            <button
              type="button"
              className="btn btn--secondary btn--sm"
              disabled={
                working ||
                !hub.unread ||
                !inbox.data?.latestSequence ||
                Boolean(scope) ||
                Boolean(category) ||
                pages.length > 0
              }
              onClick={() => void mark('/read-through', { sequence: inbox.data?.latestSequence })}
            >
              <IconCheck size={14} />
              <span>{vi ? 'Đánh dấu tất cả đã đọc' : 'Mark all as read'}</span>
            </button>
          )}
        </div>
      </header>

      {!selected && (
        <section className="panel">
          <div className="panel-body workspace-stack">
            <div className="workspace-title">
              <div className="ws-tabs" role="tablist" aria-label={vi ? 'Phạm vi' : 'Scope'}>
                {scopes.map(([key, v, e]) => (
                  <button
                    key={key || 'all'}
                    type="button"
                    role="tab"
                    aria-selected={scope === key}
                    className={scope === key ? 'ws-tab ws-tab--active' : 'ws-tab'}
                    onClick={() => {
                      setScope(key)
                      setOrgId('')
                      setPages([])
                    }}
                  >
                    {vi ? v : e}
                  </button>
                ))}
              </div>

              <button
                type="button"
                className={onlyUnread ? 'ws-pill ws-pill--active' : 'ws-pill'}
                onClick={() => {
                  setOnlyUnread((u) => !u)
                  setPages([])
                }}
              >
                <IconBell size={13} />
                <span>{vi ? 'Chỉ chưa đọc' : 'Unread only'}</span>
              </button>
            </div>

            <div className="ws-pills" role="group" aria-label={vi ? 'Danh mục' : 'Category'}>
              {categories.map(([key, v, e]) => (
                <button
                  key={key || 'all'}
                  type="button"
                  className={category === key ? 'ws-pill ws-pill--active' : 'ws-pill'}
                  onClick={() => {
                    setCategory(key)
                    setPages([])
                  }}
                >
                  {vi ? v : e}
                </button>
              ))}
            </div>

            {scope === 'org' && (
              <div className="ws-field">
                <span>{vi ? 'Lọc theo tổ chức' : 'Filter by organization'}</span>
                <SelectField
                  value={orgId}
                  options={orgOptions}
                  onChange={(v) => {
                    setOrgId(v)
                    setPages([])
                  }}
                />
                {Boolean(orgs.error) && (
                  <Alert tone="danger" {...errorSummary(orgs.error, locale)}>
                    <button type="button" className="btn btn--secondary btn--sm" onClick={orgs.reload}>
                      {vi ? 'Tải lại tổ chức' : 'Reload organizations'}
                    </button>
                  </Alert>
                )}
              </div>
            )}
          </div>
        </section>
      )}

      {Boolean(message) && (
        <Alert tone="danger" {...errorSummary(message, locale)}>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              setFailure(null)
              resource.reload()
            }}
          >
            {vi ? 'Tải lại' : 'Reload'}
          </button>
        </Alert>
      )}

      {resource.pending && !resource.data && (
        <div className="workspace-empty" role="status">
          {vi ? 'Đang tải thông báo…' : 'Loading notifications…'}
        </div>
      )}

      {resource.data && items.length === 0 && (
        <div className="workspace-empty">
          {vi ? 'Không có thông báo nào phù hợp với bộ lọc.' : 'No matching notifications.'}
        </div>
      )}

      {grouped.map(([day, groupItems]) => (
        <div key={day} className="ws-feed-group">
          <div className="ws-feed-date">{day}</div>
          <div className="ws-feed-card">
            {groupItems.map((item) => (
              <article
                key={item.id}
                className={item.readAt ? 'ws-feed-item' : 'ws-feed-item ws-feed-item--unread'}
              >
                <div className="ws-feed-top">
                  <div className="ws-actions">
                    <span className="badge">{item.category}</span>
                    <span className="badge">{item.scope}</span>
                    {!item.readAt && (
                      <span className="badge badge--success">{vi ? 'Mới' : 'Unread'}</span>
                    )}
                  </div>
                  <time
                    className="hint"
                    dateTime={item.createdAt}
                    title={formatDateTime(item.createdAt, locale)}
                  >
                    {formatRelativeTime(item.createdAt, locale)}
                  </time>
                </div>

                <h2 className="ws-feed-title">{item.title[locale]}</h2>
                <p className="ws-feed-body">{item.body[locale]}</p>

                <div className="ws-actions">
                  {!item.readAt && (
                    <button
                      type="button"
                      disabled={working}
                      className="btn btn--secondary btn--sm"
                      onClick={() => void mark('/' + encodeURIComponent(item.id) + '/read', {})}
                    >
                      <IconCheck size={13} />
                      <span>{vi ? 'Đánh dấu đã đọc' : 'Mark as read'}</span>
                    </button>
                  )}
                  {isSafePath(item.actionPath) && (
                    <Link className="btn btn--primary btn--sm" to={item.actionPath}>
                      <span>{vi ? 'Mở trang liên quan' : 'Open related page'}</span>
                      <IconArrowRight size={13} />
                    </Link>
                  )}
                </div>

                {(item.type === 'quota.warning' || item.type === 'quota.exhausted') &&
                  item.billingAccountId &&
                  item.metadata?.bucket && (
                    <QuotaOffers
                      accountId={item.billingAccountId}
                      bucket={item.metadata.bucket}
                      revision={hub.revision}
                    />
                  )}
              </article>
            ))}
          </div>
        </div>
      ))}

      {!selected && (pages.length > 0 || inbox.data?.nextCursor) && (
        <nav className="ws-actions" aria-label={vi ? 'Phân trang' : 'Pagination'}>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={!pages.length}
            onClick={() => setPages((p) => p.slice(0, -1))}
          >
            {vi ? 'Trang trước' : 'Previous'}
          </button>
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            disabled={!inbox.data?.nextCursor}
            onClick={() => {
              if (inbox.data?.nextCursor) setPages((p) => [...p, inbox.data!.nextCursor!])
            }}
          >
            {vi ? 'Trang sau' : 'Next'}
          </button>
        </nav>
      )}
    </div>
  )
}
