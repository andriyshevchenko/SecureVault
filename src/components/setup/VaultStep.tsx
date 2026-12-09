import { useEffect, useMemo, useState } from 'react'
import { ApiClient, ApiError, isAuthError } from '@/lib/api'
import { AzureLocation, BillingOptions, Job, ProvisionRequest, ProvisionResult, SubscriptionList } from '@/lib/types'
import { useJob } from '@/lib/useJob'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { ArrowsClockwise, CircleNotch, ShieldCheck, Warning } from '@phosphor-icons/react'
import { JobProgress } from './JobProgress'

interface VaultStepProps {
  initialJob: Job<ProvisionResult> | null
  onDone: (result: ProvisionResult) => void
  onAuthRequired: () => void
}

type Mode = 'existing' | 'create'

// Regions shown first; everything else follows alphabetically.
const PREFERRED_REGIONS = ['westeurope', 'northeurope', 'polandcentral', 'germanywestcentral', 'swedencentral', 'eastus', 'westus2', 'uksouth']

// Used when there is no subscription yet to ask Azure for its regions.
const FALLBACK_REGIONS: AzureLocation[] = [
  ['westeurope', 'West Europe'],
  ['northeurope', 'North Europe'],
  ['polandcentral', 'Poland Central'],
  ['germanywestcentral', 'Germany West Central'],
  ['swedencentral', 'Sweden Central'],
  ['uksouth', 'UK South'],
  ['francecentral', 'France Central'],
  ['eastus', 'East US'],
  ['eastus2', 'East US 2'],
  ['westus2', 'West US 2'],
  ['canadacentral', 'Canada Central'],
  ['japaneast', 'Japan East'],
  ['australiaeast', 'Australia East'],
  ['southeastasia', 'Southeast Asia'],
].map(([name, displayName]) => ({ name, displayName, geography: '' }))

const UNAVAILABLE_REASON: Record<string, string> = {
  'individual-legacy': 'Your Azure account is an older pay-as-you-go account, and Azure does not let apps create subscriptions for this account type.',
  'no-billing-access': 'This account has no Azure billing account that SecureVault can see.',
  'no-permission': 'Your account is not allowed to create subscriptions on its billing account.',
}

function parseEmails(text: string) {
  return text
    .split(/[,;\s]+/)
    .map((e) => e.trim())
    .filter(Boolean)
}

export function VaultStep({ initialJob, onDone, onAuthRequired }: VaultStepProps) {
  const [subs, setSubs] = useState<SubscriptionList | null>(null)
  const [billing, setBilling] = useState<BillingOptions | null>(null)
  const [billingError, setBillingError] = useState<string | null>(null)
  const [subsError, setSubsError] = useState<string | null>(null)
  const [loadingSubs, setLoadingSubs] = useState(false)
  const [mode, setMode] = useState<Mode>('existing')
  const [subscriptionId, setSubscriptionId] = useState('')
  const [billingScope, setBillingScope] = useState('')
  const [subscriptionName, setSubscriptionName] = useState('SecureVault')
  const [budgetOnExisting, setBudgetOnExisting] = useState(false)
  const [budgetAmount, setBudgetAmount] = useState('5')
  const [budgetEmails, setBudgetEmails] = useState('')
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
      setBillingError(null)
      const [list, billingOptions] = await Promise.all([
        ApiClient.getSubscriptions(),
        // Optional feature: a failure must never block setup, but it is shown.
        ApiClient.getBillingOptions().catch((err) => {
          setBillingError(err instanceof Error ? err.message : 'Could not check your billing account')
          return null
        }),
      ])
      setSubs(list)
      setBilling(billingOptions)
      if (!billingOptions?.canCreate) setMode('existing')
      if (billingOptions?.scopes.length) setBillingScope((cur) => cur || billingOptions.scopes[0].billingScope)
      if (billingOptions?.suggestedEmail) setBudgetEmails((cur) => cur || billingOptions.suggestedEmail)
      const enabled = list.subscriptions.filter((s) => s.state === 'Enabled')
      if (enabled.length === 1) setSubscriptionId(enabled[0].subscriptionId)
      if (enabled.length === 0 && billingOptions?.canCreate) setMode('create')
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

  const enabledSubs = useMemo(() => subs?.subscriptions.filter((s) => s.state === 'Enabled') ?? [], [subs])
  const selected = enabledSubs.find((s) => s.subscriptionId === subscriptionId)
  // Regions: from the chosen subscription, or any subscription when creating a new one.
  const regionSource = mode === 'existing' ? selected : enabledSubs[0]

  useEffect(() => {
    if (!regionSource) {
      setLocations([])
      return
    }
    let cancelled = false
    ApiClient.getLocations(regionSource.subscriptionId, regionSource.tenantId)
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
  }, [regionSource?.subscriptionId])

  const sortedLocations = useMemo(() => {
    const rank = (name: string) => {
      const i = PREFERRED_REGIONS.indexOf(name)
      return i === -1 ? PREFERRED_REGIONS.length : i
    }
    const list = locations.length ? locations : FALLBACK_REGIONS
    return [...list].sort((a, b) => rank(a.name) - rank(b.name) || a.displayName.localeCompare(b.displayName))
  }, [locations])

  useEffect(() => {
    if (job?.status === 'succeeded' && job.result) onDone(job.result)
    if (job?.status === 'failed' && job.error?.code === 'AUTH_REQUIRED') onAuthRequired()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [job?.status])

  const scope = billing?.scopes.find((s) => s.billingScope === billingScope)
  const wantsBudget = mode === 'create' || budgetOnExisting
  const amountNumber = Number(budgetAmount)
  const emailList = parseEmails(budgetEmails)
  const budgetValid = !wantsBudget || (Number.isFinite(amountNumber) && amountNumber > 0 && emailList.length > 0 && emailList.length <= 5)
  const ready =
    budgetValid && (mode === 'existing' ? Boolean(selected) : Boolean(scope) && subscriptionName.trim().length > 0 && subscriptionName.trim().length <= 64)

  const provision = async () => {
    if (!ready) return
    setSubmitting(true)
    setSubmitError(null)
    const request: ProvisionRequest = {
      mode,
      location,
      resourceGroup: resourceGroup.trim() || undefined,
      ...(mode === 'existing'
        ? { subscriptionId: selected!.subscriptionId, tenantId: selected!.tenantId }
        : { newSubscription: { billingScope, displayName: subscriptionName.trim() } }),
      ...(wantsBudget ? { budget: { amount: amountNumber, emails: emailList, ...(mode === 'create' && scope?.currency ? { currency: scope.currency } : {}) } } : {}),
    }
    try {
      setJob(await ApiClient.provision(request))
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
          <p className="text-xs text-muted-foreground">
            You can keep this page open; setup usually takes 1–3 minutes{mode === 'create' ? ', a bit longer with a new subscription' : ''}.
          </p>
        )}
      </div>
    )
  }

  const multiTenant = new Set(enabledSubs.map((s) => s.tenantId)).size > 1
  const canCreate = Boolean(billing?.canCreate)
  const currency = scope?.currency ?? ''

  return (
    <div className="space-y-5">
      {job?.status === 'failed' && <JobProgress job={job} />}

      <div className="flex items-center justify-between">
        <span className="text-sm font-medium">Azure subscription</span>
        <Button variant="ghost" size="sm" onClick={loadSubscriptions} disabled={loadingSubs}>
          <ArrowsClockwise className={loadingSubs ? 'animate-spin' : ''} />
          <span className="sr-only">Refresh subscriptions</span>
        </Button>
      </div>

      {loadingSubs && !subs ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <CircleNotch className="animate-spin" /> Loading your subscriptions…
        </p>
      ) : (
        <>
          {/* Both choices are always visible; an unavailable one is disabled with the reason. */}
          <RadioGroup value={mode} onValueChange={(v) => setMode(v as Mode)} aria-label="Subscription" className="grid gap-2">
            {(
              [
                {
                  value: 'existing',
                  title: 'Use an existing subscription',
                  hint: enabledSubs.length === 0 ? 'You have none yet.' : `${enabledSubs.length} available`,
                  disabled: enabledSubs.length === 0,
                },
                {
                  value: 'create',
                  title: 'Create a new subscription for SecureVault',
                  hint: canCreate
                    ? 'A separate subscription with its own monthly budget and email alerts.'
                    : billingError
                      ? `Not available right now: ${billingError} Press refresh to try again.`
                      : billing
                        ? `Not available for this account. ${UNAVAILABLE_REASON[billing.reason] ?? ''}`
                        : 'Checking your billing account…',
                  disabled: !canCreate,
                },
              ] as const
            ).map(({ value, title, hint, disabled }) => (
              <Label
                key={value}
                htmlFor={`mode-${value}`}
                className={`flex items-start gap-3 rounded-lg border p-3 font-normal focus-within:ring-2 focus-within:ring-accent ${
                  disabled ? 'cursor-not-allowed opacity-70 border-border/50' : 'cursor-pointer'
                } ${mode === value ? 'border-accent bg-accent/10' : disabled ? '' : 'border-border/50 bg-card/40 hover:border-accent/40'}`}
              >
                <RadioGroupItem id={`mode-${value}`} value={value} className="mt-0.5" disabled={disabled} />
                <span>
                  <span className="block font-medium">{title}</span>
                  <span className="block text-xs text-muted-foreground">{hint}</span>
                </span>
              </Label>
            ))}
          </RadioGroup>

          {mode === 'existing' &&
            (enabledSubs.length === 0 ? (
              <div className="text-sm text-muted-foreground border border-border/50 rounded-md p-3 space-y-2">
                <p>No active subscriptions were found for this account.</p>
                <p>
                  Create one once at{' '}
                  <a className="underline" href="https://portal.azure.com/#create/Microsoft.Subscription" target="_blank" rel="noopener noreferrer">
                    portal.azure.com
                  </a>
                  , then press refresh.
                </p>
              </div>
            ) : (
              <div className="space-y-2">
                <Label htmlFor="subscription" className="sr-only">
                  Existing subscription
                </Label>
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
              </div>
            ))}

          {mode === 'create' && (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="sub-name">Subscription name</Label>
                <Input id="sub-name" value={subscriptionName} maxLength={64} onChange={(e) => setSubscriptionName(e.target.value)} />
              </div>
              {billing && billing.scopes.length > 1 && (
                <div className="space-y-2">
                  <Label htmlFor="billing">Billed to</Label>
                  <Select value={billingScope} onValueChange={setBillingScope}>
                    <SelectTrigger id="billing" className="w-full">
                      <SelectValue placeholder="Choose a billing account" />
                    </SelectTrigger>
                    <SelectContent>
                      {billing.scopes.map((s) => (
                        <SelectItem key={s.billingScope} value={s.billingScope}>
                          {s.label || s.accountName}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {billing && billing.scopes.length === 1 && (
                <p className="text-xs text-muted-foreground">Billed to: {scope?.label || scope?.accountName}</p>
              )}
            </div>
          )}

          {subsError && <p className="text-sm text-red-400">{subsError}</p>}
          {subs && subs.inaccessibleTenants.length > 0 && mode === 'existing' && (
            <p className="text-xs text-muted-foreground">
              Some directories need an extra sign-in (e.g. MFA) and were skipped: {subs.inaccessibleTenants.map((t) => t.name).join(', ')}. To use one
              of them, choose “Use another account” above and sign in with that directory selected.
            </p>
          )}
        </>
      )}

      {(mode === 'create' ? Boolean(scope) : Boolean(selected)) && (
        <>
          <div className="space-y-2">
            <Label htmlFor="region">Region</Label>
            <Select value={location} onValueChange={setLocation}>
              <SelectTrigger id="region" className="w-full">
                <SelectValue placeholder="Choose a region" />
              </SelectTrigger>
              <SelectContent>
                {sortedLocations.map((l) => (
                  <SelectItem key={l.name} value={l.name}>
                    {l.displayName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {mode === 'existing' && (
              <p className="text-xs text-muted-foreground">Used only if a new vault is created. Your existing SecureVault vault in this subscription (if any) is reused.</p>
            )}
          </div>

          <fieldset className="space-y-3 rounded-md border border-border/50 p-3">
            <legend className="px-1 text-sm font-medium">Monthly budget</legend>
            {mode === 'existing' && (
              <div className="flex items-center gap-2">
                <Checkbox id="budget-on" checked={budgetOnExisting} onCheckedChange={(v) => setBudgetOnExisting(v === true)} />
                <Label htmlFor="budget-on" className="font-normal text-sm">
                  Set a monthly budget with email alerts on this subscription
                </Label>
              </div>
            )}
            {wantsBudget && (
              <>
                <div className="grid grid-cols-[1fr_auto] gap-2 items-end">
                  <div className="space-y-1">
                    <Label htmlFor="budget-amount">Limit per month</Label>
                    <Input id="budget-amount" type="number" min="1" step="1" inputMode="decimal" value={budgetAmount} onChange={(e) => setBudgetAmount(e.target.value)} />
                  </div>
                  <span className="pb-2 text-sm text-muted-foreground">{currency || 'in your billing currency'}</span>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="budget-emails">Send alerts to</Label>
                  <Input
                    id="budget-emails"
                    type="text"
                    placeholder="you@example.com"
                    value={budgetEmails}
                    onChange={(e) => setBudgetEmails(e.target.value)}
                    aria-describedby="budget-help"
                  />
                </div>
                <p id="budget-help" className="text-xs text-muted-foreground flex gap-1.5">
                  <Warning size={14} className="shrink-0 mt-0.5 text-amber-300" aria-hidden="true" />
                  <span>
                    Emails at 50%, 80% and 100% of the limit, and when the month is forecast to exceed it (up to 5 addresses). A budget only warns — Azure
                    never stops anything when it is reached. SecureVault itself typically costs a few cents a month.
                  </span>
                </p>
              </>
            )}
          </fieldset>

          {showAdvanced ? (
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
          )}
        </>
      )}

      <div className="text-xs text-muted-foreground border border-border/50 rounded-md p-3 flex gap-2">
        <ShieldCheck size={18} className="shrink-0 text-accent" />
        <span>
          SecureVault checks your permissions first, then creates a Standard Key Vault with Azure RBAC, soft delete and purge protection (deleted secrets
          stay recoverable for 90 days) and grants your account the “Key Vault Secrets Officer” role on it. If you already have a SecureVault vault in this
          subscription (e.g. from another computer), it is reused.
        </span>
      </div>

      {submitError && (
        <p role="alert" className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-md p-3">
          {submitError}
        </p>
      )}

      <Button onClick={provision} disabled={!ready || submitting} className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20">
        {submitting && <CircleNotch className="mr-2 animate-spin" />}
        {job?.status === 'failed' ? 'Try again' : mode === 'create' ? 'Create subscription and vault' : 'Set up vault'}
      </Button>
    </div>
  )
}
