import { useEffect, useState } from 'react'
import { ApiClient, ApiError, isAuthError } from '@/lib/api'
import { Job, MigrationInfo, MigrationReport } from '@/lib/types'
import { useJob } from '@/lib/useJob'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { CircleNotch, CloudArrowUp, Warning } from '@phosphor-icons/react'
import { JobProgress } from './JobProgress'

interface MigrationPanelProps {
  info: MigrationInfo
  initialJob: Job<MigrationReport> | null
  onFinished: () => void
  onSkip?: () => void
  onAuthRequired: () => void
}

export function MigrationPanel({ info, initialJob, onFinished, onSkip, onAuthRequired }: MigrationPanelProps) {
  const [deleteLocal, setDeleteLocal] = useState(true)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [job, setJob] = useJob<MigrationReport>(initialJob)

  useEffect(() => {
    if (job?.status === 'failed' && job.error?.code === 'AUTH_REQUIRED') onAuthRequired()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status])

  const start = async () => {
    setStarting(true)
    setError(null)
    try {
      setJob(await ApiClient.startMigration(deleteLocal))
    } catch (err) {
      if (isAuthError(err)) return onAuthRequired()
      if (err instanceof ApiError && err.code === 'BUSY') {
        const status = await ApiClient.getStatus().catch(() => null)
        if (status?.jobs.migration?.status === 'running') return setJob(status.jobs.migration as Job<MigrationReport>)
      }
      setError(err instanceof Error ? err.message : 'Could not start migration')
    } finally {
      setStarting(false)
    }
  }

  if (job?.status === 'running') return <JobProgress job={job} />

  if (job?.status === 'succeeded' && job.result) {
    const r = job.result
    const failed = [...r.secrets.failed.map((f) => `${f.title}: ${f.reason}`), ...r.profiles.failed.map((f) => `${f.name}: ${f.reason}`)]
    return (
      <div className="space-y-4">
        <JobProgress job={job} />
        <div className="text-sm space-y-1">
          <p>
            Secrets: <strong>{r.secrets.migrated}</strong> moved
            {r.secrets.alreadyPresent > 0 && `, ${r.secrets.alreadyPresent} were already in the vault`}.
          </p>
          <p>
            Profiles: <strong>{r.profiles.migrated}</strong> moved
            {r.profiles.alreadyPresent > 0 && `, ${r.profiles.alreadyPresent} were already in the vault`}.
          </p>
          {r.profiles.renamed.map((x) => (
            <p key={x.from} className="text-muted-foreground">
              Profile “{x.from}” already existed with different contents, so it was imported as “{x.to}”.
            </p>
          ))}
          {r.secrets.duplicates > 0 && (
            <p className="text-muted-foreground">{r.secrets.duplicates} duplicate local entr{r.secrets.duplicates === 1 ? 'y was' : 'ies were'} merged.</p>
          )}
          {r.localDeleted && r.localRemaining.secrets + r.localRemaining.profiles === 0 && (
            <p className="text-emerald-400">Nothing sensitive is left on this computer.</p>
          )}
        </div>
        {failed.length > 0 && (
          <div className="text-sm border border-amber-500/30 bg-amber-500/10 rounded-md p-3 space-y-1">
            <p className="font-medium text-amber-300">These items stayed on this computer — you can retry later:</p>
            <ul className="list-disc pl-5 text-muted-foreground">
              {failed.map((f) => (
                <li key={f}>{f}</li>
              ))}
            </ul>
          </div>
        )}
        <Button onClick={onFinished} className="bg-accent text-accent-foreground hover:bg-accent/90">
          Continue
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {job?.status === 'failed' && <JobProgress job={job} />}
      {info.error && (
        <p role="alert" className="text-sm text-amber-300 border border-amber-500/30 bg-amber-500/10 rounded-md p-3 flex gap-2">
          <Warning size={18} className="shrink-0 mt-0.5" />
          <span>{info.error}</span>
        </p>
      )}
      <div className="flex gap-3 items-start">
        <CloudArrowUp size={28} className="text-accent shrink-0" aria-hidden="true" />
        <p className="text-sm">
          This computer still holds <strong>{info.secrets}</strong> secret{info.secrets === 1 ? '' : 's'} and <strong>{info.profiles}</strong> profile
          {info.profiles === 1 ? '' : 's'} from the previous version of SecureVault (OS keychain + local files). Move them to your vault — each value is
          read back and verified before anything local is removed. Running it again is safe.
        </p>
      </div>
      <div className="flex items-start gap-3">
        <Checkbox id="delete-local" checked={deleteLocal} onCheckedChange={(v) => setDeleteLocal(v === true)} />
        <Label htmlFor="delete-local" className="text-sm font-normal leading-snug">
          Remove the local copies after they are verified in the vault (recommended)
        </Label>
      </div>
      {error && <p className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-md p-3">{error}</p>}
      <div className="flex gap-3">
        <Button onClick={start} disabled={starting || Boolean(info.error)} className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20">
          {starting && <CircleNotch className="mr-2 animate-spin" />}
          {job?.status === 'failed' ? 'Try again' : 'Migrate now'}
        </Button>
        {onSkip && (
          <Button variant="ghost" onClick={onSkip}>
            Later
          </Button>
        )}
      </div>
    </div>
  )
}
