import { Job } from '@/lib/types'
import { CheckCircle, CircleNotch, Warning, XCircle } from '@phosphor-icons/react'

export function JobProgress({ job }: { job: Job | null }) {
  if (!job) return null
  return (
    <div className="space-y-2" aria-live="polite">
      <ul className="space-y-2">
        {job.steps.map((step) => (
          <li key={step.key} className="flex items-start gap-3 text-sm">
            <span className="mt-0.5 shrink-0">
              {step.status === 'done' && <CheckCircle className="text-emerald-400" size={18} weight="fill" />}
              {step.status === 'running' && <CircleNotch className="text-accent animate-spin" size={18} />}
              {step.status === 'failed' && <XCircle className="text-red-400" size={18} weight="fill" />}
              {step.status === 'warning' && <Warning className="text-amber-300" size={18} weight="fill" />}
            </span>
            <span>
              <span className="sr-only">{step.status === 'done' ? 'Done: ' : step.status === 'failed' ? 'Failed: ' : step.status === 'warning' ? 'Done with a warning: ' : 'In progress: '}</span>
              <span className={step.status === 'running' ? 'text-foreground' : 'text-muted-foreground'}>{step.label}</span>
              {step.detail && (
                <span className={`block text-xs mt-0.5 ${step.status === 'warning' ? 'text-amber-300' : 'text-muted-foreground font-mono'}`}>{step.detail}</span>
              )}
            </span>
          </li>
        ))}
      </ul>
      {job.status === 'failed' && job.error && (
        <p role="alert" className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-md p-3">
          {job.error.message}
        </p>
      )}
    </div>
  )
}
