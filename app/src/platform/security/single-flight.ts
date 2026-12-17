import { useCallback, useRef, useState } from 'react'

/**
 * Prevents duplicate concurrent submissions of the same form or one-time security action.
 */
export function useSingleFlight() {
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)

  const run = useCallback(async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    if (inFlight.current) return undefined
    inFlight.current = true
    setPending(true)
    try {
      return await work()
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }, [])

  return { pending, run }
}
