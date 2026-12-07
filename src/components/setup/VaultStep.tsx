import { useEffect, useMemo, useState } from 'react'
import { ApiClient, ApiError, isAuthError } from '@/lib/api'
import { AzureLocation, Job, ProvisionResult, SubscriptionList } from '@/lib/types'
import { useJob } from '@/lib/useJob'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ArrowsClockwise, CircleNotch, ShieldCheck } from '@phosphor-icons/react'
import { JobProgress } from './JobProgress'

interface VaultStepProps {
  initialJob: Job<ProvisionResult> | null
  onDone: (result: ProvisionResult) => void
  onAuthRequired: () => void
}

// Regions shown first; everything else follows alphabetically.
const PREFERRED_REGIONS = ['westeurope', 'northeurope', 'polandcentral', 'germanywestcentral', 'swedencentral', 'eastus', 'westus2', 'uksouth']

export function VaultStep({ initialJob, onDone, onAuthRequired }: VaultStepProps) {
  const [subs, setSubs] = useState<SubscriptionList | null>(null)
  const [subsError, setSubsError] = useState<string | null>(null)
  const [loadingSubs, setLoadingSubs] = useState(false)
  const [subscriptionId, setSubscriptionId] = useState('')
  const [locations, setLocations] = useState<AzureLocation[]>([])
  const [location, setLocation] = useState('westeurope')
  const [resourceGroup, setResourceGroup] = useState('securevault-rg')
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [submitError, setSubmitError] = useState<string | null>(null)
  const [job, setJob] = useJob<ProvisionResult>(initialJob)

  const loadSubscriptions = async () => {
    setLoadingSubs(true)
    setSubsError(null)
    try {
      const list = await ApiClient.getSubscriptions()
      setSubs(list)
      const enabled = list.subscriptions.filter((s) => s.state === 'Enabled')
      if (enabled.length === 1) setSubscriptionId(enabled[0].subscriptionId)
    } catch (err) {
      if (isAuthError(err)) return onAuthRequired()
      setSubsError(err instanceof Error ? err.message : 'Could not load subscriptions')
    } finally {
      setLoadingSubs(false)
    }
  }

  useEffect(() => {
    loadSubscriptions()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const selected = subs?.subscriptions.find((s) => s.subscriptionId === subscriptionId)

  useEffect(() => {
    if (!selected) return
    let cancelled = false
    ApiClient.getLocations(selected.subscriptionId, selected.tenantId)
      .then((list) => {
        if (cancelled) return
        setLocations(list)
        if (list.length && !list.some((l) => l.name === location)) setLocation(list[0].name)
      })
      .catch(() => {
        if (!cancelled) setLocations([])
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected?.subscriptionId])

  const sortedLocations = useMemo(() => {
    const rank = (name: string) => {
      const i = PREFERRED_REGIONS.indexOf(name)
      return i === -1 ? PREFERRED_REGIONS.length : i
    }
    return [...locations].sort((a, b) => rank(a.name) - rank(b.name) || a.displayName.localeCompare(b.displayName))
  }, [locations])

  useEffect(() => {
    if (job?.status === 'succeeded' && job.result) onDone(job.result)
    if (job?.status === 'failed' && job.error?.code === 'AUTH_REQUIRED') onAuthRequired()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status])

  const provision = async () => {
    if (!selected) return
    setSubmitting(true)
    setSubmitError(null)
    try {
      const started = await ApiClient.provision({
        subscriptionId: selected.subscriptionId,
        tenantId: selected.tenantId,
        location,
        resourceGroup: resourceGroup.trim() || undefined,
      })
      setJob(started)
    } catch (err) {
      if (isAuthError(err)) return onAuthRequired()
      if (err instanceof ApiError && err.code === 'BUSY') {
        // Already running (e.g. started in another tab): follow that job.
        const status = await ApiClient.getStatus().catch(() => null)
        if (status?.jobs.provision?.status === 'running') return setJob(status.jobs.provision as Job<ProvisionResult>)
      }
      setSubmitError(err instanceof Error ? err.message : 'Could not start setup')
    } finally {
      setSubmitting(false)
    }
  }

  if (job && job.status !== 'failed') {
    return (
      <div className="space-y-4">
        <JobProgress job={job} />
        {job.status === 'running' && (
          <p className="text-xs text-muted-foreground">You can keep this page open; setup usually takes 1–3 minutes.</p>
        )}
      </div>
    )
  }

  const enabledSubs = subs?.subscriptions.filter((s) => s.state === 'Enabled') ?? []
  const multiTenant = new Set(enabledSubs.map((s) => s.tenantId)).size > 1

  return (
    <div className="space-y-5">
      {job?.status === 'failed' && <JobProgress job={job} />}

      <div className="space-y-2">
        <div className="flex items-center justify-between">
          <Label htmlFor="subscription">Azure subscription</Label>
          <Button variant="ghost" size="sm" onClick={loadSubscriptions} disabled={loadingSubs}>
            <ArrowsClockwise className={loadingSubs ? 'animate-spin' : ''} />
            <span className="sr-only">Refresh subscriptions</span>
          </Button>
        </div>
        {loadingSubs && !subs ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotch className="animate-spin" /> Loading your subscriptions…
          </p>
        ) : enabledSubs.length === 0 ? (
          <div className="text-sm text-muted-foreground border border-border/50 rounded-md p-3 space-y-2">
            <p>No active subscriptions were found for this account.</p>
            <p>
              Create one at{' '}
              <a className="underline" href="https://portal.azure.com/#create/Microsoft.Subscription" target="_blank" rel="noopener noreferrer">
                portal.azure.com
              </a>{' '}
              (a free or pay-as-you-go subscription is enough), then press refresh.
            </p>
          </div>
        ) : (
          <Select value={subscriptionId} onValueChange={setSubscriptionId}>
            <SelectTrigger id="subscription" className="w-full">
              <SelectValue placeholder="Choose a subscription" />
            </SelectTrigger>
            <SelectContent>
              {enabledSubs.map((s) => (
                <SelectItem key={s.subscriptionId} value={s.subscriptionId}>
                  {s.displayName}
                  {multiTenant ? ` — ${s.tenantName}` : ''}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        {subsError && <p className="text-sm text-red-400">{subsError}</p>}
        {subs && subs.inaccessibleTenants.length > 0 && (
          <p className="text-xs text-muted-foreground">
            Some directories need an extra sign-in (e.g. MFA) and were skipped: {subs.inaccessibleTenants.map((t) => t.name).join(', ')}. To
            use one of them, choose “Use another account” above and sign in with that directory selected.
          </p>
        )}
      </div>

      {selected && (
        <div className="space-y-2">
          <Label htmlFor="region">Region</Label>
          <Select value={location} onValueChange={setLocation}>
            <SelectTrigger id="region" className="w-full">
              <SelectValue placeholder="Choose a region" />
            </SelectTrigger>
            <SelectContent>
              {(sortedLocations.length ? sortedLocations : [{ name: 'westeurope', displayName: 'West Europe', geography: '' }]).map((l) => (
                <SelectItem key={l.name} value={l.name}>
                  {l.displayName}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground">Used only if a new vault is created. Your existing SecureVault vault in this subscription (if any) is reused.</p>
        </div>
      )}

      {selected &&
        (showAdvanced ? (
          <div className="space-y-2">
            <Label htmlFor="rg">Resource group</Label>
            <Input id="rg" value={resourceGroup} onChange={(e) => setResourceGroup(e.target.value)} />
          </div>
        ) : (
          <div>
            <button type="button" className="text-xs text-muted-foreground underline underline-offset-4" onClick={() => setShowAdvanced(true)}>
              Advanced options
            </button>
          </div>
        ))}

      <div className="text-xs text-muted-foreground border border-border/50 rounded-md p-3 flex gap-2">
        <ShieldCheck size={18} className="shrink-0 text-accent" />
        <span>
          SecureVault checks your permissions first, then creates a Standard Key Vault with Azure RBAC, soft delete and purge protection (deleted
          secrets stay recoverable for 90 days) and grants your account the “Key Vault Secrets Officer” role on it. If you already have a SecureVault
          vault in this subscription (e.g. from another computer), it is reused. Cost is typically a few cents per month.
        </span>
      </div>

      {submitError && <p className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-md p-3">{submitError}</p>}

      <Button
        onClick={provision}
        disabled={!selected || submitting}
        className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20"
      >
        {submitting && <CircleNotch className="mr-2 animate-spin" />}
        {job?.status === 'failed' ? 'Try again' : 'Set up vault'}
      </Button>
    </div>
  )
}
