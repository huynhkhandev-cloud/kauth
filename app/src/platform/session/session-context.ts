import { createContext, useContext } from 'react'
import type { Permission } from '@/platform/http/types.ts'
import type { PortalSession } from './session.api.ts'

export type SessionStatus = 'idle' | 'loading' | 'authenticated' | 'unauthenticated' | 'error'

export interface SessionContextValue {
  status: SessionStatus
  session: PortalSession | null
  sessionError: unknown
  refresh: () => Promise<PortalSession | null>
  clear: () => void
  hasPermission: (permission: Permission) => boolean
  hasAnyAdminAccess: () => boolean
}

export const SessionContext = createContext<SessionContextValue | null>(null)

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext)
  if (!ctx) throw new Error('useSession must be used inside SessionProvider.')
  return ctx
}
