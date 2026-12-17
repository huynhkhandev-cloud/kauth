import { useCallback, useEffect, useState } from 'react'
import { apiRequest } from '@/platform/http/api-client.ts'

export function useApiResource<T>(path: string | null, revision = 0) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ path: string; data?: T; error?: unknown; pending: boolean }>()
  const reload = useCallback(() => setAttempt(n => n + 1), [])
  useEffect(() => {
    if (!path) return
    const controller = new AbortController()
    setResult(old => ({ path, data: old?.path === path ? old.data : undefined, pending: true }))
    void apiRequest<T>(path, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setResult({ path, data, pending: false })
    }, error => {
      if (!controller.signal.aborted) setResult({ path, error, pending: false })
    })
    return () => controller.abort()
  }, [path, attempt, revision])
  const current = path && result?.path === path ? result : undefined
  return { data: current?.data, error: current?.error, pending: !!path && (current?.pending ?? true), reload }
}
