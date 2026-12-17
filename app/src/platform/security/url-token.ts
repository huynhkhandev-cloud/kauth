import { useEffect, useState } from 'react'

/**
 * Reads a short-lived action token from the query string into component memory once,
 * then immediately removes it from the visible browser URL with history.replaceState.
 */
export function useUrlActionToken(paramName = 'token'): {
  token: string
  clearToken: () => void
} {
  const [token, setToken] = useState<string>(() => {
    const params = new URLSearchParams(window.location.search)
    return params.get(paramName)?.trim() ?? ''
  })

  useEffect(() => {
    const url = new URL(window.location.href)
    if (url.searchParams.has(paramName)) {
      url.searchParams.delete(paramName)
      const cleaned = `${url.pathname}${url.search}${url.hash}`
      window.history.replaceState(null, '', cleaned)
    }
  }, [paramName])

  return {
    token,
    clearToken: () => setToken(''),
  }
}
