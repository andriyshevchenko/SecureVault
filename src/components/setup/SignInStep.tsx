import { useState } from 'react'
import { AuthMethod, AuthStatus } from '@/lib/types'
import { ApiClient } from '@/lib/api'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { ArrowSquareOut, CircleNotch, Copy, Globe, DeviceMobile, Terminal, Warning } from '@phosphor-icons/react'
import { toast } from 'sonner'

const METHODS: { id: AuthMethod; title: string; description: string; icon: typeof Globe }[] = [
  { id: 'browser', title: 'Sign in with browser', description: 'Opens the Microsoft sign-in page in your browser.', icon: Globe },
  {
    id: 'device-code',
    title: 'Sign in with a code',
    description: 'Enter a short code on microsoft.com/devicelogin from any device. Useful over remote desktop or SSH.',
    icon: DeviceMobile,
  },
  {
    id: 'azure-cli',
    title: 'Use Azure CLI',
    description: 'Reuse an existing `az login` session. Note: Azure CLI keeps its own tokens in its own files.',
    icon: Terminal,
  },
]

interface SignInStepProps {
  auth: AuthStatus
  onChanged: () => void
}

export function SignInStep({ auth, onChanged }: SignInStepProps) {
  const [method, setMethod] = useState<AuthMethod>(auth.method === 'azure-cli' ? 'azure-cli' : auth.method)
  const [tenant, setTenant] = useState(auth.tenantId === 'organizations' ? '' : auth.tenantId)
  const [showAdvanced, setShowAdvanced] = useState(auth.tenantId !== 'organizations')
  const [starting, setStarting] = useState(false)
  const pending = auth.pending

  const start = async () => {
    setStarting(true)
    try {
      await ApiClient.login(method, tenant.trim() || undefined)
      onChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not start sign-in')
    } finally {
      setStarting(false)
    }
  }

  const cancel = async () => {
    await ApiClient.cancelLogin().catch(() => {})
    onChanged()
  }

  const copyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code)
      toast.success('Code copied')
    } catch {
      toast.error('Could not copy')
    }
  }

  if (pending) {
    const code = pending.deviceCode
    return (
      <div className="space-y-5">
        {pending.method === 'device-code' ? (
          code ? (
            <div className="space-y-4">
              <p className="text-sm text-muted-foreground">
                Open the Microsoft page below, enter this code and sign in with the account that owns your Azure subscription.
              </p>
              <div className="flex items-center gap-3">
                <code className="text-3xl font-mono tracking-[0.3em] bg-card border border-border/50 rounded-lg px-5 py-3">
                  {code.userCode}
                </code>
                <Button variant="outline" size="icon" onClick={() => copyCode(code.userCode)} aria-label="Copy code">
                  <Copy />
                </Button>
              </div>
              <Button asChild className="bg-accent text-accent-foreground hover:bg-accent/90">
                <a href={code.verificationUri} target="_blank" rel="noopener noreferrer">
                  Open {new URL(code.verificationUri).host}
                  <ArrowSquareOut className="ml-2" />
                </a>
              </Button>
            </div>
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <CircleNotch className="animate-spin" /> Requesting a sign-in code…
            </p>
          )
        ) : (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <CircleNotch className="animate-spin" />
            {pending.method === 'browser'
              ? 'Finish signing in in the browser tab that just opened…'
              : 'Checking your Azure CLI session…'}
          </p>
        )}
        <p className="text-xs text-muted-foreground flex items-center gap-2">
          <CircleNotch className="animate-spin" size={12} /> Waiting for sign-in to complete
        </p>
        <Button variant="ghost" onClick={cancel}>
          Cancel
        </Button>
      </div>
    )
  }

  return (
    <div className="space-y-5">
      {auth.expired && (
        <p className="text-sm text-amber-300 border border-amber-500/30 bg-amber-500/10 rounded-md p-3">
          Your Azure session for {auth.account?.username ?? 'this account'} has ended. Sign in again to continue.
        </p>
      )}
      {!auth.persistence.available && method !== 'azure-cli' && (
        <p className="text-sm text-amber-300 border border-amber-500/30 bg-amber-500/10 rounded-md p-3 flex gap-2">
          <Warning size={18} className="shrink-0 mt-0.5" />
          <span>
            This computer has no usable OS credential store (Keychain / keyring), so this sign-in will last only while the dashboard is
            open, and <code>securevault run</code> in other terminals won’t be able to use it. Unlock or install a keyring, or use Azure CLI.
          </span>
        </p>
      )}
      <RadioGroup value={method} onValueChange={(v) => setMethod(v as AuthMethod)} aria-label="Sign-in method" className="grid gap-3">
        {METHODS.map((m) => {
          const Icon = m.icon
          const selected = method === m.id
          return (
            <Label
              key={m.id}
              htmlFor={`method-${m.id}`}
              className={`cursor-pointer items-start flex gap-3 rounded-lg border p-4 transition-colors font-normal focus-within:ring-2 focus-within:ring-accent ${
                selected ? 'border-accent bg-accent/10' : 'border-border/50 bg-card/40 hover:border-accent/40'
              }`}
            >
              <RadioGroupItem id={`method-${m.id}`} value={m.id} className="sr-only" />
              <Icon size={22} className={selected ? 'text-accent' : 'text-muted-foreground'} aria-hidden="true" />
              <span>
                <span className="block font-medium">{m.title}</span>
                <span className="block text-sm text-muted-foreground">{m.description}</span>
              </span>
            </Label>
          )
        })}
      </RadioGroup>

      {showAdvanced ? (
        <div className="space-y-2">
          <Label htmlFor="tenant">Directory (tenant) — optional</Label>
          <Input
            id="tenant"
            placeholder="contoso.onmicrosoft.com or tenant ID"
            value={tenant}
            onChange={(e) => setTenant(e.target.value)}
          />
          <p className="text-xs text-muted-foreground">Leave empty to use your default directory. Subscriptions from all your directories are listed after sign-in.</p>
        </div>
      ) : (
        <div>
          <button type="button" className="text-xs text-muted-foreground underline underline-offset-4" onClick={() => setShowAdvanced(true)}>
            Use a specific directory (tenant)
          </button>
        </div>
      )}

      {auth.lastError && (
        <p role="alert" className="text-sm text-red-400 border border-red-500/30 bg-red-500/10 rounded-md p-3">
          {auth.lastError}
        </p>
      )}

      <Button onClick={start} disabled={starting} className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20">
        {starting && <CircleNotch className="mr-2 animate-spin" />}
        Sign in to Azure
      </Button>
    </div>
  )
}
