import { useState } from 'react'
import { ApiClient } from '@/lib/api'
import { AppStatus } from '@/lib/types'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { ArrowSquareOut, Plugs, SignOut } from '@phosphor-icons/react'
import { toast } from 'sonner'

interface SettingsDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  status: AppStatus
  onChanged: () => void
}

function Row({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null
  return (
    <div className="grid grid-cols-[130px_1fr] gap-2 text-sm">
      <span className="text-muted-foreground">{label}</span>
      <span className="font-mono text-xs break-all self-center">{value}</span>
    </div>
  )
}

export function SettingsDialog({ open, onOpenChange, status, onChanged }: SettingsDialogProps) {
  const [confirmDisconnect, setConfirmDisconnect] = useState(false)
  const p = status.provider
  const auth = status.auth

  const signOut = async () => {
    try {
      await ApiClient.logout()
      toast.success('Signed out of SecureVault')
      onOpenChange(false)
      onChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not sign out')
    }
  }

  const disconnect = async () => {
    try {
      await ApiClient.disconnect()
      toast.success('Vault disconnected from this computer')
      setConfirmDisconnect(false)
      onOpenChange(false)
      onChanged()
    } catch (err) {
      toast.error(err instanceof Error ? err.message : 'Could not disconnect')
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Settings</DialogTitle>
            <DialogDescription>Where your secrets live and who is signed in.</DialogDescription>
          </DialogHeader>

          <section className="space-y-2">
            <h3 className="text-sm font-semibold">Azure account</h3>
            <Row label="Signed in as" value={auth.account?.username ?? 'Not signed in'} />
            <Row label="Sign-in method" value={{ browser: 'Browser', 'device-code': 'Device code', 'azure-cli': 'Azure CLI' }[auth.method]} />
            <p className="text-xs text-muted-foreground">
              {auth.method === 'azure-cli'
                ? 'Signed in through Azure CLI, which keeps its own tokens. Sign out here only stops SecureVault from using that session.'
                : auth.persistence.available
                  ? 'Your sign-in is kept by Microsoft’s token cache in the OS-protected credential store; how long it lasts is decided by your Azure (Entra ID) policies. Sign out makes SecureVault forget the account on this computer; it does not sign you out of Azure elsewhere.'
                  : 'This computer has no usable OS-protected credential store, so your sign-in lasts only while the dashboard is running.'}
            </p>
            <Button variant="outline" size="sm" onClick={signOut}>
              <SignOut className="mr-2" /> Sign out
            </Button>
          </section>

          {p && (
            <section className="space-y-2 pt-2 border-t border-border/50">
              <h3 className="text-sm font-semibold pt-2">Vault</h3>
              <Row label="Provider" value="Azure Key Vault" />
              <Row label="Vault" value={p.vaultName} />
              <Row label="URI" value={p.vaultUri} />
              <Row label="Subscription" value={p.subscriptionId} />
              <Row label="Resource group" value={p.resourceGroup} />
              <Row label="Region" value={p.location} />
              <Row label="Monthly budget" value={p.budget ? `${p.budget.amount}${p.budget.currency ? ` ${p.budget.currency}` : ''} · alerts to ${p.budget.emails.join(', ')}` : null} />
              <div className="flex flex-wrap gap-2 pt-1">
                {p.budgetUrl && (
                  <Button variant="outline" size="sm" asChild>
                    <a href={p.budgetUrl} target="_blank" rel="noopener noreferrer">
                      Costs <ArrowSquareOut className="ml-2" />
                    </a>
                  </Button>
                )}
                {p.portalUrl && (
                  <Button variant="outline" size="sm" asChild>
                    <a href={p.portalUrl} target="_blank" rel="noopener noreferrer">
                      Open in Azure portal <ArrowSquareOut className="ml-2" />
                    </a>
                  </Button>
                )}
                <Button variant="outline" size="sm" onClick={() => setConfirmDisconnect(true)}>
                  <Plugs className="mr-2" /> Disconnect
                </Button>
              </div>
            </section>
          )}

          <p className="text-xs text-muted-foreground pt-2">SecureVault {status.version}</p>
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmDisconnect} onOpenChange={setConfirmDisconnect}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Disconnect this computer from the vault?</AlertDialogTitle>
            <AlertDialogDescription>
              SecureVault forgets which vault to use on this computer. Nothing is deleted in Azure — your secrets stay in {p?.vaultName}, and you can
              reconnect by choosing the same subscription again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={disconnect}>Disconnect</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}
