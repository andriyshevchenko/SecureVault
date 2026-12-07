import { useEffect, useRef, useState } from 'react'
import { ApiClient, ApiError } from './api'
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
    let failures = 0
    const tick = async () => {
      try {
        const next = await ApiClient.getJob<T>(jobId)
        failures = 0
        if (!cancelled) setJob(next)
        if (!cancelled && next.status === 'running') timer.current = setTimeout(tick, intervalMs)
      } catch (err) {
        if (cancelled) return
        // 404: the job no longer exists — SecureVault was restarted mid-way.
        if ((err instanceof ApiError && err.status === 404) || ++failures >= 20) {
          setJob((j) =>
            j
              ? {
                  ...j,
                  status: 'failed',
                  steps: j.steps.map((s) => (s.status === 'running' ? { ...s, status: 'failed' } : s)),
                  error: {
                    code: 'INTERRUPTED',
                    message: 'This operation was interrupted (SecureVault was restarted or stopped). It is safe to try again.',
                  },
                }
              : j
          )
          return
        }
        timer.current = setTimeout(tick, intervalMs * 2)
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
