import { ROUTES } from '@/app/routes.ts'
import type { PortalDestination } from './session.api.ts'

const storageKey = 'portal-return-view'
const views: Partial<Record<PortalDestination, { path: string; query: string[] }>> = {
  billing: { path: ROUTES.billing, query: ['account','kind','sku','plan','cycle','offer','order','refund','case','tab'] },
  wallet: { path: ROUTES.wallet, query: ['account','order','withdrawal','refund','tab'] },
  orgs: { path: ROUTES.orgs, query: ['tab','client','create','kind','sku','plan','cycle','offer','order','refund','withdrawal','case','idpVerified','idpError'] },
  notifications: { path: ROUTES.notifications, query: ['id'] },
  internalBilling: { path: ROUTES.internalBilling, query: ['tab','id','status','reference','before'] },
}

function returnView(destination: PortalDestination, href: string) {
  const allowed = views[destination]
  if (!allowed) return null
  const url = new URL(href, window.location.origin)
  if (url.origin !== window.location.origin) return null
  const isOrgSubpath =
    destination === 'orgs' &&
    (/^\/orgs\/[A-Za-z0-9._:-]+(?:\/(?:members|apps|sso|scim|audit|billing|wallet|settings))?$/.test(url.pathname) ||
      /^\/account\/orgs(?:\/[A-Za-z0-9._:-]+)?$/.test(url.pathname))
  if (url.pathname !== allowed.path && !isOrgSubpath) return null
  const query = new URLSearchParams()
  for (const k of allowed.query) {
    const value = url.searchParams.get(k)
    if (value && (k === 'tab' && value === 'bank-accounts/pending' || /^[A-Za-z0-9_.:-]{1,128}$/.test(value))) query.set(k,value)
  }
  return url.pathname + (query.size ? '?' + query.toString() : '')
}

export function rememberPortalView(destination: PortalDestination, userId?: string) {
  try {
    sessionStorage.removeItem(storageKey)
    const href = returnView(destination,window.location.href)
    if (href && href !== views[destination]?.path) sessionStorage.setItem(storageKey,JSON.stringify({ destination,href,userId,at: Date.now() }))
  } catch { /* Auth also works without tab storage. */ }
}

export function takePortalView(destination: PortalDestination, userId: string) {
  const base = views[destination]?.path
  if (!base || window.location.pathname !== base || window.location.search || window.location.hash) return null
  try {
    const raw = sessionStorage.getItem(storageKey)
    if (!raw) return null
    sessionStorage.removeItem(storageKey)
    const saved = JSON.parse(raw)
    if (saved.destination !== destination || (saved.userId && saved.userId !== userId) ||
      typeof saved.href !== 'string' || !Number.isFinite(saved.at) || Date.now() - saved.at > 15 * 60_000) return null
    return returnView(destination,saved.href)
  } catch { return null }
}
