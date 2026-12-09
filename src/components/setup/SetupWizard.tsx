import { AppStatus, Job, MigrationReport, ProvisionResult } from '@/lib/types'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { CheckCircle } from '@phosphor-icons/react'
import { toast } from 'sonner'
import { ApiClient } from '@/lib/api'
import { SignInStep } from './SignInStep'
import { VaultStep } from './VaultStep'
import { MigrationPanel } from './MigrationPanel'

export type SetupStep = 'signin' | 'vault' | 'migrate'

interface SetupWizardProps {
  status: AppStatus
  step: SetupStep
  onRefresh: () => void
  onMigrationDone: () => void
}

const COPY: Record<SetupStep, { title: string; description: string }> = {
  signin: {
    title: 'Sign in to Azure',
    description: 'SecureVault keeps your secrets in Azure Key Vault in your own subscription — nothing sensitive stays on this computer.',
  },
  vault: {
    title: 'Choose where to keep your secrets',
    description: 'Pick a subscription — or let SecureVault create one with a budget. It then creates (or reuses) a secured Key Vault there and gives your account access.',
  },
  migrate: {
    title: 'Move your existing secrets',
    description: 'Bring the secrets and profiles you already had into the vault.',
  },
}

export function SetupWizard({ status, step, onRefresh, onMigrationDone }: SetupWizardProps) {
  const steps: SetupStep[] = status.migration.found || step === 'migrate' ? ['signin', 'vault', 'migrate'] : ['signin', 'vault']
  const current = steps.indexOf(step)
  const labels: Record<SetupStep, string> = { signin: 'Sign in', vault: 'Vault', migrate: 'Migrate' }

  const onProvisioned = (result: ProvisionResult) => {
    toast.success(
      result.createdSubscription
        ? `Subscription "${result.createdSubscription.displayName}" and vault ${result.vaultName} are ready`
        : result.reused
          ? `Connected to your existing vault ${result.vaultName}`
          : `Vault ${result.vaultName} is ready`
    )
    onRefresh()
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,_var(--tw-gradient-stops))] from-primary/10 via-background to-background pointer-events-none" />
      <div className="relative max-w-xl mx-auto px-6 py-12">
        <h1 className="text-3xl font-bold tracking-tight">SecureVault</h1>
        <p className="text-sm text-muted-foreground mt-1 mb-8">Setup — version {status.version}</p>

        <ol className="flex items-center gap-2 mb-6 text-sm" aria-label="Setup progress">
          {steps.map((s, i) => (
            <li key={s} className="flex items-center gap-2">
              <span
                className={`flex items-center gap-1.5 rounded-full px-3 py-1 border ${
                  i < current
                    ? 'border-emerald-500/40 text-emerald-300'
                    : i === current
                      ? 'border-accent text-foreground bg-accent/10'
                      : 'border-border/50 text-muted-foreground'
                }`}
                aria-current={i === current ? 'step' : undefined}
              >
                {i < current ? <CheckCircle weight="fill" /> : <span className="font-mono">{i + 1}</span>}
                {labels[s]}
              </span>
              {i < steps.length - 1 && <span className="w-6 h-px bg-border" />}
            </li>
          ))}
        </ol>

        <Card className="bg-card/60 border-border/50">
          <CardHeader>
            <CardTitle className="text-xl">
              <h2>{COPY[step].title}</h2>
            </CardTitle>
            <CardDescription>{COPY[step].description}</CardDescription>
            {step !== 'signin' && status.auth.account && (
              <p className="text-xs text-muted-foreground">
                Signed in as {status.auth.account.username} ·{' '}
                <button
                  type="button"
                  className="underline underline-offset-4 hover:text-foreground"
                  onClick={async () => {
                    await ApiClient.logout().catch(() => {})
                    onRefresh()
                  }}
                >
                  Use another account
                </button>
              </p>
            )}
          </CardHeader>
          <CardContent>
            {step === 'signin' && <SignInStep auth={status.auth} onChanged={onRefresh} />}
            {step === 'vault' && (
              <VaultStep
                initialJob={status.jobs.provision?.status === 'running' ? (status.jobs.provision as Job<ProvisionResult>) : null}
                onDone={onProvisioned}
                onAuthRequired={onRefresh}
              />
            )}
            {step === 'migrate' && (
              <MigrationPanel
                info={status.migration}
                initialJob={(status.jobs.migration as Job<MigrationReport> | null)?.status === 'running' ? (status.jobs.migration as Job<MigrationReport>) : null}
                onFinished={onMigrationDone}
                onSkip={onMigrationDone}
                onAuthRequired={onRefresh}
              />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  )
}
