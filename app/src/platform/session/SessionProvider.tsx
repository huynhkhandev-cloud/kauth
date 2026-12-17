import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { isApiError } from '@/platform/http/api-error.ts'
import { clearCsrfToken, setCsrfToken } from '@/platform/http/csrf.ts'
import type { Permission } from '@/platform/http/types.ts'
import { fetchPortalSession, type PortalSession } from './session.api.ts'
import { SessionContext, type SessionStatus } from './session-context.ts'

const ADMIN_PERMISSIONS: readonly Permission[] = [
  'users:read',
  'users:invite',
  'users:suspend',
  'recovery:request',
  'recovery:approve',
  'clients:write',
  'roles:write',
  'audit:read', 'billing:read', 'general_settings:read',
]

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionStatus>('idle')
  const [session, setSession] = useState<PortalSession | null>(null)
  const [sessionError, setSessionError] = useState<unknown>(null)
  const revision = useRef(0)

  const refresh = useCallback(async (): Promise<PortalSession | null> => {
    const current = ++revision.current
    setStatus((prev) => (prev === 'authenticated' ? 'authenticated' : 'loading'))
    setSessionError(null)
    try {
      const next = await fetchPortalSession()
      if (current !== revision.current) return null
      setCsrfToken(next.csrfToken)
      setSession(next)
      setStatus('authenticated')
      return next
    } catch (err) {
      if (current !== revision.current) return null
      setSession(null)
      if (isApiError(err) && err.status === 401) {
        setStatus('unauthenticated')
      } else {
        setSessionError(err)
        setStatus('error')
      }
      return null
    }
  }, [])

  const clear = useCallback(() => {
    revision.current++
    clearCsrfToken()
    setSession(null)
    setSessionError(null)
    setStatus('unauthenticated')
  }, [])

  const hasPermission = useCallback(
    (permission: Permission) => Boolean(session?.permissions.includes(permission)),
    [session],
  )

  const hasAnyAdminAccess = useCallback(
    () => Boolean(session && ADMIN_PERMISSIONS.some((p) => session.permissions.includes(p))),
    [session],
  )

  const value = useMemo(
    () => ({ status, session, sessionError, refresh, clear, hasPermission, hasAnyAdminAccess }),
    [status, session, sessionError, refresh, clear, hasPermission, hasAnyAdminAccess],
  )

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
}
