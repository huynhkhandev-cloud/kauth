import { useEffect, useState } from 'react'
import { useI18n } from '@/platform/i18n/i18n-context.ts'
import { useSession } from '@/platform/session/session-context.ts'
import { apiRequest } from '@/platform/http/api-client.ts'
import { Link } from '@/platform/router/Router.tsx'
import { RequestState } from '@/shared/ui/RequestState.tsx'
import { useFormAction } from '@/shared/hooks/useFormAction.ts'

type Placement = 'home' | 'pricing' | 'dashboard'
export interface BannerView {
  title: string
  body: string
  ctaLabel: string
  ctaPath: string
  imageUrl?: string | null
}
interface Item extends BannerView {
  id: string
  version: number
  endsAt: string
}
function internalPath(path?: string | null) {
  if (!path || !/^\/(?!\/)/.test(path) || path.includes('\\')) return null
  const url = new URL(path, location.origin)
  return url.origin === location.origin ? url.pathname + url.search + url.hash : null
}

export function BannerContent({ banner, preview }: { banner: BannerView; preview?: boolean }) {
  const href = internalPath(banner.ctaPath)
  const src = internalPath(banner.imageUrl)
  return (
    <div className="promotion-content">
      {src && <img src={src} alt="" loading="lazy" />}
      <div>
        <strong>{banner.title}</strong>
        <p>{banner.body}</p>
        {href &&
          (preview ? (
            <span className="btn btn--secondary btn--sm">{banner.ctaLabel}</span>
          ) : (
            <Link className="btn btn--secondary btn--sm" to={href}>
              {banner.ctaLabel}
            </Link>
          ))}
      </div>
    </div>
  )
}

export function PromotionBanner({ placement }: { placement: Placement }) {
  const { locale } = useI18n()
  const { session, status } = useSession()
  const userId = session?.user.id
  const action = useFormAction()
  const [result, setResult] = useState<{ key: string; banner: Item; viewerId: string | null } | null>(null)
  const key = [placement, locale, userId ?? 'visitor'].join(':')
  const waitingForSession = status === 'loading' || (placement === 'home' && status === 'idle')
  useEffect(() => {
    if (waitingForSession) return
    const controller = new AbortController()
    let expiry: ReturnType<typeof setTimeout> | undefined
    async function load() {
      const data = await apiRequest<{ items: Item[]; viewerId: string | null }>(
        '/public/banners?placement=' + placement + '&locale=' + locale,
        { signal: controller.signal },
      )
      if (controller.signal.aborted) return
      const banner = data.items[0]
      if (!banner) return
      try {
        if (
          !data.viewerId &&
          sessionStorage.getItem('campaign-dismissed:' + banner.id) === String(banner.version)
        )
          return
      } catch {
        /* Private browsing can disable storage. */
      }
      const remaining = Date.parse(banner.endsAt) - Date.now()
      if (!(remaining > 0)) return
      setResult({ key, banner, viewerId: data.viewerId })
      if (remaining <= 2147483647) expiry = setTimeout(() => setResult(null), remaining)
    }
    setResult(null)
    const start = setTimeout(() => void load().catch(() => {}), 0)
    return () => {
      clearTimeout(start)
      controller.abort()
      clearTimeout(expiry)
    }
  }, [key, placement, locale, waitingForSession])
  if (!result || result.key !== key || waitingForSession) return null
  const { banner, viewerId } = result
  return (
    <aside className="promotion-banner" aria-label={locale === 'vi' ? 'Chương trình ưu đãi' : 'Promotion'}>
      <BannerContent banner={banner} />
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        disabled={action.busy}
        aria-label={locale === 'vi' ? 'Ẩn ưu đãi' : 'Dismiss promotion'}
        onClick={() =>
          void action.run(async () => {
            if (viewerId)
              await apiRequest('/me/banners/' + encodeURIComponent(banner.id) + '/dismiss', {
                method: 'POST',
                expectedUserId: viewerId,
                body: { version: banner.version },
              })
            else
              try {
                sessionStorage.setItem('campaign-dismissed:' + banner.id, String(banner.version))
              } catch {
                /* Keep dismissal for this render. */
              }
            setResult(null)
          })
        }
      >
        ×
      </button>
      <RequestState error={action.error} />
    </aside>
  )
}
