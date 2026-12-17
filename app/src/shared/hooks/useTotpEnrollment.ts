import { useEffect, useRef, useState } from 'react'

type Start<T> = () => Promise<T>
type Result<T> = { start: Start<T>; attempt: number; value: T | null; error: unknown }

/** Issuing a new setup key invalidates the previous one. Share the request across effect replays. */
export function useTotpEnrollment<T>(start: Start<T> | null) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result<T> | null>(null)
  const request = useRef<{ start: Start<T>; attempt: number; promise: Promise<T> } | null>(null)

  useEffect(() => {
    if (!start) {
      request.current = null
      setResult(null)
      return
    }
    if (request.current?.start !== start || request.current.attempt !== attempt) {
      request.current = { start, attempt, promise: start() }
    }
    let active = true
    request.current.promise.then(
      (value) => { if (active) setResult({ start, attempt, value, error: null }) },
      (error: unknown) => { if (active) setResult({ start, attempt, value: null, error }) },
    )
    return () => { active = false }
  }, [start, attempt])

  const current = result && result.start === start && result.attempt === attempt ? result : null
  return {
    value: current?.value ?? null,
    error: current?.error ?? null,
    loading: Boolean(start && !current),
    retry: () => setAttempt((previous) => previous + 1),
    discard: (error: unknown) => {
      if (start) setResult({ start, attempt, value: null, error })
    },
  }
}
