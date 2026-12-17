import { useEffect, useRef, useState } from 'react'

export function useFormAction() {
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  async function run(work: () => Promise<void>) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError(null)
    try {
      await work()
    } catch (err) {
      if (alive.current) setError(err)
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  return { error, busy, run }
}
