import { useEffect, useRef, useState } from 'react'
import { ApiClient } from './api'
import { Job } from './types'

/** Polls a background job until it finishes. */
export function useJob<T>(initial: Job<T> | null, intervalMs = 1500) {
  const [job, setJob] = useState<Job<T> | null>(initial)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const jobId = job?.id
  const running = job?.status === 'running'

  useEffect(() => {
    if (!jobId || !running) return
    let cancelled = false
    const tick = async () => {
      try {
        const next = await ApiClient.getJob<T>(jobId)
        if (!cancelled) setJob(next)
        if (!cancelled && next.status === 'running') timer.current = setTimeout(tick, intervalMs)
      } catch {
        if (!cancelled) timer.current = setTimeout(tick, intervalMs * 2)
      }
    }
    timer.current = setTimeout(tick, intervalMs)
    return () => {
      cancelled = true
      if (timer.current) clearTimeout(timer.current)
    }
  }, [jobId, running, intervalMs])

  return [job, setJob] as const
}
