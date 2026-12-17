import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useTransition,
  type AnchorHTMLAttributes,
  type MouseEvent,
  type ReactNode,
} from 'react'
import { RouterContext, useRouter, type LocationState } from './router-context.ts'

function readLocation(): LocationState {
  return {
    pathname: window.location.pathname,
    search: window.location.search,
  }
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [location, setLocation] = useState<LocationState>(readLocation)
  const [isNavigating, startTransition] = useTransition()

  useEffect(() => {
    const onPopState = () => {
      startTransition(() => {
        setLocation(readLocation())
      })
    }
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    const target = new URL(to, window.location.origin)
    if (target.origin !== window.location.origin) return

    const pathnameChanged = target.pathname !== window.location.pathname
    const searchChanged = target.search !== window.location.search
    if (!pathnameChanged && !searchChanged && !target.hash) return

    const nextUrl = `${target.pathname}${target.search}${target.hash}`
    if (options?.replace) {
      window.history.replaceState(null, '', nextUrl)
    } else {
      window.history.pushState(null, '', nextUrl)
    }
    startTransition(() => {
      setLocation({ pathname: target.pathname, search: target.search })
    })
    if (pathnameChanged) {
      window.scrollTo(0, 0)
    }
  }, [])

  const value = useMemo(
    () => ({ location, isNavigating, navigate }),
    [location, isNavigating, navigate],
  )
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
}

interface LinkProps extends Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'> {
  to: string
  replace?: boolean
}

export function Link({ to, replace, onClick, ...rest }: LinkProps) {
  const { navigate } = useRouter()

  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(event)
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey ||
      rest.target === '_blank'
    ) {
      return
    }
    event.preventDefault()
    navigate(to, { replace })
  }

  return <a href={to} onClick={handleClick} {...rest} />
}
