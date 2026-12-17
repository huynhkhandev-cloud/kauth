import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { API_BASE_PATH } from '@/platform/config/env.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { isApiError } from '@/platform/http/api-error.ts'
import { useSession } from '@/platform/session/session-context.ts'

const root = '/me/notifications'
interface Counts { unreadCount: number; latestSequence: number }
interface Hub {
  unread: number | null
  revision: number
  live: boolean
  invalidate: () => void
}
const HubContext = createContext<Hub | null>(null)
export function useNotificationHub() {
  const hub = useContext(HubContext)
  if (!hub) throw new Error('Notification hub unavailable.')
  return hub
}

export function NotificationHub({ children }: { children: ReactNode }) {
  const { clear, session } = useSession()
  const userId = session?.user.id
  const [unread, setUnread] = useState<number | null>(null)
  const [revision, setRevision] = useState(0)
  const [live, setLive] = useState(false)
  const refreshRef = useRef<() => void>(() => {})
  const invalidate = useCallback(() => refreshRef.current(), [])

  useEffect(() => {
    if (!userId) return
    let stopped = false
    let source: EventSource | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    let sequence = 0
    let countsInFlight = false
    let queued = false
    let forceRevision = false
    let applied: Counts | undefined
    let generation = 0
    const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ksso-inbox:' + userId) : null
    const controller = new AbortController()
    function expire() {
      dispose()
      clear()
    }
    function dispose() {
      stopped = true
      controller.abort()
      source?.close()
      clearTimeout(retry)
    }
    function apply(counts: Counts, force: boolean) {
      if (stopped) return
      const changed = !applied || applied.unreadCount !== counts.unreadCount || applied.latestSequence !== counts.latestSequence
      applied = counts
      setUnread(counts.unreadCount)
      if (changed || force) setRevision(n => n + 1)
    }
    async function sync(force = false) {
      if (stopped) return
      forceRevision ||= force
      if (countsInFlight) { queued = true; return }
      countsInFlight = true
      try {
        do {
          queued = false
          const atStart = generation
          const counts = await apiRequest<Counts>(root + '/unread-count', { signal: controller.signal })
          if (atStart === generation) {
            apply(counts,forceRevision)
            forceRevision = false
          }
        } while (queued && !stopped)
      } catch (error) {
        if (!stopped && isApiError(error) && error.status === 401) expire()
      } finally {
        countsInFlight = false
      }
    }
    function reconnect() {
      source?.close()
      setLive(false)
      if (stopped || retry) return
      const delay = Math.min(60_000, 2000 * 2 ** Math.min(5, attempts++)) + Math.random() * 1000
      retry = setTimeout(() => {
        retry = undefined
        if (document.visibilityState === 'visible') void sync()
        connect()
      }, delay)
    }
    function connect() {
      if (stopped) return
      if (!window.EventSource) { reconnect(); return }
      source = new EventSource(API_BASE_PATH + root + '/stream?lastEventId=' + sequence)
      source.onopen = () => { attempts = 0; setLive(true) }
      source.addEventListener('ready', event => {
        const counts = JSON.parse(event.data) as Counts
        sequence = counts.latestSequence
        generation++
        apply(counts,forceRevision)
        forceRevision = false
      })
      source.addEventListener('notification', event => {
        const next = Number(event.lastEventId)
        if (!Number.isSafeInteger(next) || next <= sequence) return
        sequence = next
        void sync()
      })
      source.addEventListener('resync', event => {
        sequence = Number(event.lastEventId) || 0
        void sync(true)
      })
      source.addEventListener('session_expired', expire)
      source.addEventListener('stream_error', reconnect)
      source.onerror = reconnect
    }
    if (channel) channel.onmessage = () => void sync(true)
    refreshRef.current = () => {
      channel?.postMessage('read')
      void sync(true)
    }
    const onVisible = () => { if (document.visibilityState === 'visible') void sync(true) }
    document.addEventListener('visibilitychange', onVisible)
    void sync()
    connect()
    return () => {
      dispose()
      channel?.close()
      refreshRef.current = () => {}
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [clear, userId])
  return <HubContext.Provider value={{ unread, revision, live, invalidate }}>{children}</HubContext.Provider>
}
