import { createContext, useContext } from 'react'
import type { OrgSection } from '@/app/routes.ts'

export interface LocationState {
  pathname: string
  search: string
}

export interface RouterContextValue {
  location: LocationState
  isNavigating: boolean
  navigate: (to: string, options?: { replace?: boolean }) => void
}

export const RouterContext = createContext<RouterContextValue | null>(null)

export function useRouter(): RouterContextValue {
  const ctx = useContext(RouterContext)
  if (!ctx) throw new Error('useRouter must be used inside RouterProvider.')
  return ctx
}

export function matchInteractionUid(pathname: string): string | null {
  const match = pathname.match(/^\/interaction\/([A-Za-z0-9._:-]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

export function matchAccountApplicationId(pathname: string): string | null {
  const match = pathname.match(/^\/account\/applications\/([A-Za-z0-9._:-]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

export function matchInternalClientId(pathname: string): string | null {
  const match = pathname.match(/^\/internal\/clients\/([A-Za-z0-9._:-]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

export function matchInternalUserId(pathname: string): string | null {
  const match = pathname.match(/^\/internal\/users\/([A-Za-z0-9._:-]+)$/)
  return match ? decodeURIComponent(match[1]) : null
}

export function matchOrgRoute(pathname: string): { orgId: string; section: OrgSection } | null {
  const match = pathname.match(
    /^\/orgs\/([A-Za-z0-9._:-]+)(?:\/(members|apps|sso|scim|audit|billing|wallet|settings))?$/,
  )
  if (!match) return null
  return {
    orgId: decodeURIComponent(match[1]),
    section: (match[2] as OrgSection | undefined) ?? 'overview',
  }
}

export function matchLegacyOrgRoute(pathname: string): { orgId?: string } | null {
  const match = pathname.match(/^\/account\/orgs(?:\/([A-Za-z0-9._:-]+))?$/)
  if (!match) return null
  return { orgId: match[1] ? decodeURIComponent(match[1]) : undefined }
}
