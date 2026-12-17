import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'
import { useRouter, matchOrgRoute } from '@/platform/router/router-context.ts'
import { useSession } from '@/platform/session/session-context.ts'

export interface OrgSummary {
  id: string
  name: string
  slug: string
  role: string
  status?: string
  version: number
  billingAccountId?: string
  planCode?: string
}

const LAST_ORG_KEY = 'kwork-last-org-id'

function readLastOrgId(userId?: string): string | null {
  if (!userId) return null
  try {
    return window.localStorage.getItem(`${LAST_ORG_KEY}:${userId}`)
  } catch {
    return null
  }
}

function writeLastOrgId(userId: string | undefined, orgId: string | null): void {
  if (!userId) return
  try {
    const key = `${LAST_ORG_KEY}:${userId}`
    if (orgId) window.localStorage.setItem(key, orgId)
    else window.localStorage.removeItem(key)
  } catch {
    // Ignore restricted storage access.
  }
}

interface OrgPortalContextValue {
  orgs: OrgSummary[]
  loaded: boolean
  loading: boolean
  error: unknown
  activeOrgId: string | null
  activeOrg: OrgSummary | null
  lastOrgId: string | null
  rememberOrgId: (orgId: string | null) => void
  reload: () => void
  ensureLoaded: () => void
}

const OrgPortalContext = createContext<OrgPortalContextValue | null>(null)

export function useOrgPortal(): OrgPortalContextValue {
  const ctx = useContext(OrgPortalContext)
  if (!ctx) throw new Error('useOrgPortal must be used inside OrgPortalProvider.')
  return ctx
}

export function OrgPortalProvider({
  activePortal,
  children,
}: {
  activePortal: 'personal' | 'organization' | 'internal'
  children: ReactNode
}) {
  const { session } = useSession()
  const { location } = useRouter()
  const userId = session?.user.id

  const [orgs, setOrgs] = useState<OrgSummary[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [requested, setRequested] = useState(activePortal === 'organization')
  const [revision, setRevision] = useState(0)
  const [lastOrgId, setLastOrgId] = useState<string | null>(() => readLastOrgId(userId))

  const routeMatch = matchOrgRoute(location.pathname)
  const activeOrgId = routeMatch?.orgId ?? null

  useEffect(() => {
    setLastOrgId(readLastOrgId(userId))
    setOrgs([])
    setLoaded(false)
    setError(null)
    setRequested(activePortal === 'organization')
  }, [userId])

  useEffect(() => {
    if (activePortal === 'organization') {
      setRequested(true)
    }
  }, [activePortal])

  useEffect(() => {
    if (activeOrgId && userId) {
      setLastOrgId(activeOrgId)
      writeLastOrgId(userId, activeOrgId)
    }
  }, [activeOrgId, userId])

  useEffect(() => {
    if (!userId || !requested) return
    const controller = new AbortController()
    setLoading(true)
    setError(null)
    void apiRequest<{ items: OrgSummary[] }>('/me/organizations', { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return
        setOrgs(res.items)
        setLoaded(true)
        if (lastOrgId && !res.items.some((o) => o.id === lastOrgId)) {
          const fallback = res.items[0]?.id ?? null
          setLastOrgId(fallback)
          writeLastOrgId(userId, fallback)
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return
        setError(err)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => controller.abort()
  }, [userId, requested, revision])

  const rememberOrgId = useCallback(
    (orgId: string | null) => {
      setLastOrgId(orgId)
      writeLastOrgId(userId, orgId)
    },
    [userId],
  )

  const reload = useCallback(() => {
    setRequested(true)
    setRevision((n) => n + 1)
  }, [])

  const ensureLoaded = useCallback(() => {
    setRequested(true)
  }, [])

  const activeOrg = useMemo(
    () => (activeOrgId ? orgs.find((o) => o.id === activeOrgId) ?? null : null),
    [orgs, activeOrgId],
  )

  const value = useMemo<OrgPortalContextValue>(
    () => ({
      orgs,
      loaded,
      loading,
      error,
      activeOrgId,
      activeOrg,
      lastOrgId,
      rememberOrgId,
      reload,
      ensureLoaded,
    }),
    [
      orgs,
      loaded,
      loading,
      error,
      activeOrgId,
      activeOrg,
      lastOrgId,
      rememberOrgId,
      reload,
      ensureLoaded,
    ],
  )

  return <OrgPortalContext.Provider value={value}>{children}</OrgPortalContext.Provider>
}
