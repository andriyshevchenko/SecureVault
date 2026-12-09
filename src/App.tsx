import { useState, useEffect, useMemo, useCallback } from 'react'
import { Secret, SecretCategory, SecretFormData, Profile, ProfileFormData, AppStatus, Job, MigrationReport } from '@/lib/types'
import { ApiClient, ApiError, isAuthError, isNotConfigured, isInvalidSession } from '@/lib/api'
import { Plus, Gear, CloudArrowUp, Vault } from '@phosphor-icons/react'
import { SetupWizard, SetupStep } from '@/components/setup/SetupWizard'
import { SettingsDialog } from '@/components/setup/SettingsDialog'
import { MigrationPanel } from '@/components/setup/MigrationPanel'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { motion, AnimatePresence } from 'framer-motion'
import { SecretCard } from '@/components/SecretCard'
import { SecretDialog } from '@/components/SecretDialog'
import { ProfileCard } from '@/components/ProfileCard'
import { ProfileDialog } from '@/components/ProfileDialog'
import { ProfileGroup } from '@/components/ProfileGroup'
import { EmptyState } from '@/components/EmptyState'
import { CategoryFilter } from '@/components/CategoryFilter'
import { Toaster } from '@/components/ui/sonner'
import { toast } from 'sonner'

function App() {
  const [secrets, setSecrets] = useState<Secret[]>([])
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedCategory, setSelectedCategory] = useState<SecretCategory | 'all'>('all')
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [editingSecret, setEditingSecret] = useState<Secret | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [errorCode, setErrorCode] = useState<string | null>(null)
  const [activeTab, setActiveTab] = useState<'secrets' | 'profiles'>('secrets')
  const [profiles, setProfiles] = useState<Profile[]>([])
  const [isProfileDialogOpen, setIsProfileDialogOpen] = useState(false)
  const [editingProfile, setEditingProfile] = useState<Profile | null>(null)
  const [status, setStatus] = useState<AppStatus | null>(null)
  const [statusError, setStatusError] = useState<{ message: string; code?: string } | null>(null)
  const [isSettingsOpen, setIsSettingsOpen] = useState(false)
  const [isMigrationOpen, setIsMigrationOpen] = useState(false)

  const refreshStatus = useCallback(async () => {
    try {
      const next = await ApiClient.getStatus()
      setStatus(next)
      setStatusError(null)
    } catch (err) {
      setStatusError({
        message: err instanceof Error ? err.message : 'Failed to reach SecureVault',
        code: err instanceof ApiError ? err.code : undefined,
      })
    }
  }, [])

  useEffect(() => {
    refreshStatus()
  }, [refreshStatus])

  // While a sign-in is in progress, poll so the dashboard notices completion
  // (and shows the device code as soon as Microsoft issues it). An interval
  // keeps polling even if one request fails.
  const signInPending = Boolean(status?.auth.pending)
  useEffect(() => {
    if (!signInPending) return
    const t = setInterval(refreshStatus, 1500)
    return () => clearInterval(t)
  }, [signInPending, refreshStatus])

  const setupStep: SetupStep | null = !status
    ? null
    : !status.auth.signedIn
      ? 'signin'
      : !status.configured
        ? 'vault'
        : status.migration.found && !status.migration.dismissed && !status.migration.lastRun
          ? 'migrate'
          : null
  const ready = Boolean(status && setupStep === null)

  // Load secrets and profiles once setup is complete.
  useEffect(() => {
    if (!ready) return
    let cancelled = false
    const loadSecrets = async () => {
      try {
        setIsLoading(true)
        setError(null)
        const [data, profileData] = await Promise.all([ApiClient.getSecrets(), ApiClient.getProfiles()])
        if (cancelled) return
        setSecrets(data)
        setProfiles(profileData)
      } catch (err) {
        if (cancelled) return
        if (isAuthError(err) || isNotConfigured(err) || isInvalidSession(err)) {
          refreshStatus()
          return
        }
        setError(err instanceof Error ? err.message : 'Failed to load secrets')
        setErrorCode(err instanceof ApiError ? (err.code ?? null) : null)
      } finally {
        if (!cancelled) setIsLoading(false)
      }
    }
    loadSecrets()
    return () => {
      cancelled = true
    }
  }, [ready, status?.provider?.vaultUri, refreshStatus])

  // Any write that fails because the Azure session ended sends the user back to sign-in.
  const handleApiError = (err: unknown, fallback: string) => {
    if (isAuthError(err) || isNotConfigured(err) || isInvalidSession(err)) {
      toast.error(err instanceof Error ? err.message : fallback)
      refreshStatus()
      return
    }
    toast.error(err instanceof Error ? err.message : fallback)
  }

  const handleAddSecret = async (data: SecretFormData) => {
    try {
      const newSecret = await ApiClient.createSecret({
        id: crypto.randomUUID(),
        ...data,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      setSecrets((current) => [...current, newSecret])
      toast.success('Secret added successfully')
      setIsDialogOpen(false)
    } catch (err) {
      handleApiError(err, 'Failed to add secret')
    }
  }

  const handleEditSecret = async (data: SecretFormData) => {
    if (!editingSecret) return

    try {
      const { value, ...rest } = data
      const updated = await ApiClient.updateSecret(editingSecret.id, {
        ...rest,
        // Blank value means "keep current" — never send an empty value.
        ...(value.trim() ? { value } : {}),
        updatedAt: Date.now(),
      })
      setSecrets((current) =>
        current.map((secret) =>
          secret.id === editingSecret.id ? updated : secret
        )
      )
      toast.success('Secret updated successfully')
      setEditingSecret(null)
      setIsDialogOpen(false)
    } catch (err) {
      handleApiError(err, 'Failed to update secret')
    }
  }

  const handleDeleteSecret = async (id: string) => {
    try {
      await ApiClient.deleteSecret(id)
      setSecrets((current) => current.filter((secret) => secret.id !== id))
      toast.success('Secret deleted successfully')
    } catch (err) {
      handleApiError(err, 'Failed to delete secret')
    }
  }

  const handleOpenEdit = (secret: Secret) => {
    // Secret values are never sent to the browser, so the edit form opens without a
    // prefilled value; leaving it blank keeps the existing value.
    setEditingSecret(secret)
    setIsDialogOpen(true)
  }

  const handleCloseDialog = () => {
    setIsDialogOpen(false)
    setEditingSecret(null)
  }

  const handleAddProfile = async (data: ProfileFormData) => {
    try {
      const newProfile = await ApiClient.createProfile({
        id: crypto.randomUUID(),
        ...data,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      setProfiles((current) => [...current, newProfile])
      toast.success('Profile created successfully')
      setIsProfileDialogOpen(false)
    } catch (err) {
      handleApiError(err, 'Failed to create profile')
    }
  }

  const handleEditProfile = async (data: ProfileFormData) => {
    if (!editingProfile) return
    try {
      const updated = await ApiClient.updateProfile(editingProfile.id, {
        ...data,
        updatedAt: Date.now(),
      })
      setProfiles((current) =>
        current.map((profile) =>
          profile.id === editingProfile.id ? updated : profile
        )
      )
      toast.success('Profile updated successfully')
      setEditingProfile(null)
      setIsProfileDialogOpen(false)
    } catch (err) {
      handleApiError(err, 'Failed to update profile')
    }
  }

  const handleDeleteProfile = async (id: string) => {
    try {
      await ApiClient.deleteProfile(id)
      setProfiles((current) => current.filter((profile) => profile.id !== id))
      toast.success('Profile deleted successfully')
    } catch (err) {
      handleApiError(err, 'Failed to delete profile')
    }
  }

  const handleOpenEditProfile = (profile: Profile) => {
    setEditingProfile(profile)
    setIsProfileDialogOpen(true)
  }

  const handleCloseProfileDialog = () => {
    setIsProfileDialogOpen(false)
    setEditingProfile(null)
  }

  const usedCategories = useMemo(() => new Set<string>(secrets.map((s) => s.category)), [secrets])

  const filteredSecrets = secrets.filter((secret) => {
    const matchesSearch = 
      secret.title.toLowerCase().includes(searchQuery.toLowerCase()) ||
      secret.notes?.toLowerCase().includes(searchQuery.toLowerCase())
    
    const matchesCategory = selectedCategory === 'all' || secret.category === selectedCategory

    return matchesSearch && matchesCategory
  })

  // Group filtered secrets by profile
  const { groupedSecrets, ungroupedSecrets } = useMemo(() => {
    // Build a map of secretId -> profileIds
    const secretToProfiles = new Map<string, string[]>()
    for (const profile of profiles) {
      for (const mapping of profile.mappings) {
        const existing = secretToProfiles.get(mapping.secretId) || []
        existing.push(profile.id)
        secretToProfiles.set(mapping.secretId, existing)
      }
    }

    // Collect secret IDs that belong to at least one profile
    const assignedSecretIds = new Set(secretToProfiles.keys())

    // Group filtered secrets by their first profile
    const groups: { profile: Profile; secrets: Secret[] }[] = []
    const usedSecretIds = new Set<string>()

    for (const profile of profiles) {
      const profileSecretIds = new Set(profile.mappings.map(m => m.secretId))
      const profileSecrets = filteredSecrets.filter(
        s => profileSecretIds.has(s.id) && !usedSecretIds.has(s.id)
      )
      if (profileSecrets.length > 0) {
        groups.push({ profile, secrets: profileSecrets })
        profileSecrets.forEach(s => usedSecretIds.add(s.id))
      }
    }

    // Ungrouped = filtered secrets not assigned to any profile
    const ungrouped = filteredSecrets.filter(s => !assignedSecretIds.has(s.id))

    return { groupedSecrets: groups, ungroupedSecrets: ungrouped }
  }, [filteredSecrets, profiles])

  const hasGroups = groupedSecrets.length > 0

  const loadingScreen = (label: string) => (
    <div className="min-h-screen bg-background text-foreground flex items-center justify-center">
      <div className="text-center" role="status" aria-live="polite" aria-busy="true">
        <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-accent" aria-hidden="true"></div>
        <p className="mt-4 text-muted-foreground">{label}</p>
      </div>
    </div>
  )

  if (!status && !statusError) {
    return loadingScreen('Starting SecureVault...')
  }

  if (status && setupStep) {
    return (
      <>
        <SetupWizard
          status={status}
          step={setupStep}
          onRefresh={refreshStatus}
          onMigrationDone={async () => {
            // Remembers "later" (and leftovers after a run) until the local data changes.
            await ApiClient.dismissMigration().catch(() => {})
            refreshStatus()
          }}
        />
        <Toaster position="top-right" />
      </>
    )
  }

  if (isLoading && !statusError) {
    return loadingScreen('Loading secrets from your vault...')
  }

  if (statusError || error) {
    const code = statusError?.code ?? errorCode
    const title =
      code === 'INVALID_SESSION'
        ? 'This page is from an old session'
        : statusError
          ? 'SecureVault is not running'
          : code === 'FORBIDDEN'
            ? 'No access to your vault'
            : 'Your vault could not be reached'
    const hint =
      code === 'INVALID_SESSION' ? (
        <>Run <code className="bg-card px-2 py-1 rounded">securevault</code> again — it opens the dashboard in a fresh, signed tab.</>
      ) : statusError ? (
        <>Start it again with <code className="bg-card px-2 py-1 rounded">securevault</code>.</>
      ) : code === 'FORBIDDEN' ? (
        'Your account may have lost its role on the vault, or you signed in with a different account. Sign in with the right account, or disconnect and set up again.'
      ) : (
        'Check your internet connection and try again.'
      )
    return (
      <div className="min-h-screen bg-background text-foreground flex items-center justify-center">
        <div className="text-center max-w-md" role="alert">
          <div className="text-6xl mb-4" aria-hidden="true">
            ⚠️
          </div>
          <h2 className="text-xl font-bold mb-2">{title}</h2>
          {!statusError && <p className="text-muted-foreground mb-4">{error}</p>}
          <p className="text-sm text-muted-foreground">{hint}</p>
          <div className="mt-4 flex justify-center gap-2">
            {code !== 'INVALID_SESSION' && <Button onClick={() => window.location.reload()}>Retry</Button>}
            {status && !statusError && (
              <Button variant="outline" onClick={() => setIsSettingsOpen(true)}>
                <Gear className="mr-2" /> Account &amp; vault
              </Button>
            )}
          </div>
        </div>
        {status && (
          <SettingsDialog
            open={isSettingsOpen}
            onOpenChange={setIsSettingsOpen}
            status={status}
            onChanged={() => {
              setError(null)
              setErrorCode(null)
              refreshStatus()
            }}
          />
        )}
      </div>
    )
  }

  return (
    <div className="min-h-screen bg-background text-foreground">
      <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_top_right,_var(--tw-gradient-stops))] from-primary/10 via-background to-background pointer-events-none" />
      
      <div className="relative">
        <header className="border-b border-border/50 backdrop-blur-sm bg-background/80 sticky top-0 z-10">
          <div className="max-w-6xl mx-auto px-6 py-4">
            <div className="flex items-center justify-between">
              <div>
                <h1 className="text-3xl font-bold tracking-tight">SecureVault</h1>
                <p className="text-sm text-muted-foreground mt-1 flex items-center gap-1.5">
                  <Vault size={14} />
                  {status?.provider ? `Azure Key Vault · ${status.provider.vaultName}` : 'Manage your secrets securely'}
                </p>
              </div>
              <div className="flex items-center gap-4">
                <div className="flex bg-muted/30 rounded-lg p-1">
                  <button
                    onClick={() => setActiveTab('secrets')}
                    className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${
                      activeTab === 'secrets'
                        ? 'bg-accent text-accent-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Secrets
                  </button>
                  <button
                    onClick={() => setActiveTab('profiles')}
                    className={`px-4 py-2 rounded-md text-sm font-medium transition-colors ${
                      activeTab === 'profiles'
                        ? 'bg-accent text-accent-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    Profiles
                  </button>
                </div>
                {activeTab === 'secrets' ? (
                  <Button
                    onClick={() => setIsDialogOpen(true)}
                    className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20"
                  >
                    <Plus className="mr-2" weight="bold" />
                    Add Secret
                  </Button>
                ) : (
                  <Button
                    onClick={() => setIsProfileDialogOpen(true)}
                    className="bg-accent text-accent-foreground hover:bg-accent/90 shadow-lg shadow-accent/20"
                  >
                    <Plus className="mr-2" weight="bold" />
                    Add Profile
                  </Button>
                )}
                <Button variant="ghost" size="icon" onClick={() => setIsSettingsOpen(true)} aria-label="Settings">
                  <Gear size={20} />
                </Button>
              </div>
            </div>
          </div>
        </header>

        <main className="max-w-6xl mx-auto px-6 py-8">
          {status?.migration.found && !status.migration.dismissed && (
            <div className="mb-6 flex flex-col sm:flex-row sm:items-center gap-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3">
              <CloudArrowUp size={22} className="text-amber-300 shrink-0" />
              <p className="text-sm flex-1">
                {status.migration.error
                  ? status.migration.error
                  : `${status.migration.secrets} secret(s) and ${status.migration.profiles} profile(s) are still stored on this computer from the previous version. Move them to your vault so nothing sensitive stays local.`}
              </p>
              <div className="flex gap-2">
                <Button size="sm" onClick={() => setIsMigrationOpen(true)} className="bg-accent text-accent-foreground hover:bg-accent/90">
                  Migrate
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={async () => {
                    await ApiClient.dismissMigration().catch(() => {})
                    refreshStatus()
                  }}
                >
                  Hide
                </Button>
              </div>
            </div>
          )}
          {activeTab === 'secrets' ? (
            <>
              <div className="flex flex-col md:flex-row gap-4 mb-8">
                <div className="flex-1">
                  <Input
                    type="text"
                    placeholder="Search secrets..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    className="bg-card/50 border-border/50 focus:border-accent/50 transition-colors"
                  />
                </div>
                <CategoryFilter
                  selected={selectedCategory}
                  onSelect={setSelectedCategory}
                  available={usedCategories}
                />
              </div>

              {filteredSecrets.length === 0 ? (
                <EmptyState 
                  hasSecrets={secrets.length > 0}
                  onAddSecret={() => setIsDialogOpen(true)}
                />
              ) : hasGroups ? (
                <div>
                  {/* Ungrouped secrets first */}
                  {ungroupedSecrets.length > 0 && (
                    <div className="mb-6">
                      <div className="px-4 py-2 mb-3">
                        <span className="text-xs font-medium text-muted-foreground uppercase tracking-wider">
                          Ungrouped
                        </span>
                      </div>
                      <motion.div
                        className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
                        layout
                      >
                        <AnimatePresence mode="popLayout">
                          {ungroupedSecrets.map((secret, index) => (
                            <motion.div
                              key={secret.id}
                              initial={{ opacity: 0, scale: 0.9 }}
                              animate={{ opacity: 1, scale: 1 }}
                              exit={{ opacity: 0, scale: 0.9 }}
                              transition={{ duration: 0.2, delay: index * 0.03 }}
                              layout
                            >
                              <SecretCard
                                secret={secret}
                                onEdit={handleOpenEdit}
                                onDelete={handleDeleteSecret}
                              />
                            </motion.div>
                          ))}
                        </AnimatePresence>
                      </motion.div>
                    </div>
                  )}

                  {/* Profile groups */}
                  {groupedSecrets.map(({ profile, secrets: profileSecrets }) => (
                    <ProfileGroup
                      key={profile.id}
                      profile={profile}
                      secrets={profileSecrets}
                      onEditSecret={handleOpenEdit}
                      onDeleteSecret={handleDeleteSecret}
                    />
                  ))}
                </div>
              ) : (
                <motion.div
                  className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
                  layout
                >
                  <AnimatePresence mode="popLayout">
                    {filteredSecrets.map((secret, index) => (
                      <motion.div
                        key={secret.id}
                        initial={{ opacity: 0, scale: 0.9 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.9 }}
                        transition={{ duration: 0.2, delay: index * 0.03 }}
                        layout
                      >
                        <SecretCard
                          secret={secret}
                          onEdit={handleOpenEdit}
                          onDelete={handleDeleteSecret}
                        />
                      </motion.div>
                    ))}
                  </AnimatePresence>
                </motion.div>
              )}
            </>
          ) : (
            <>
              {profiles.length === 0 ? (
                <div className="text-center py-20">
                  <div className="text-6xl mb-4">📋</div>
                  <h3 className="text-xl font-semibold mb-2">No profiles yet</h3>
                  <p className="text-muted-foreground mb-6">
                    Create a profile to map environment variables to your secrets.
                  </p>
                  <p className="text-sm text-muted-foreground mb-4">
                    Then run: <code className="bg-card px-2 py-1 rounded font-mono">securevault run {'<command>'} --profile {'<name>'}</code>
                  </p>
                  <Button
                    onClick={() => setIsProfileDialogOpen(true)}
                    className="bg-accent text-accent-foreground hover:bg-accent/90"
                  >
                    <Plus className="mr-2" weight="bold" />
                    Create Profile
                  </Button>
                </div>
              ) : (
                <motion.div
                  className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"
                  layout
                >
                  <AnimatePresence mode="popLayout">
                    {profiles.map((profile, index) => (
                      <motion.div
                        key={profile.id}
                        initial={{ opacity: 0, scale: 0.9 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 0.9 }}
                        transition={{ duration: 0.2, delay: index * 0.03 }}
                        layout
                      >
                        <ProfileCard
                          profile={profile}
                          secrets={secrets}
                          onEdit={handleOpenEditProfile}
                          onDelete={handleDeleteProfile}
                        />
                      </motion.div>
                    ))}
                  </AnimatePresence>
                </motion.div>
              )}
            </>
          )}
        </main>
      </div>

      <SecretDialog
        open={isDialogOpen}
        onOpenChange={handleCloseDialog}
        onSubmit={editingSecret ? handleEditSecret : handleAddSecret}
        initialData={editingSecret || undefined}
        mode={editingSecret ? 'edit' : 'add'}
      />

      <ProfileDialog
        open={isProfileDialogOpen}
        onOpenChange={handleCloseProfileDialog}
        onSubmit={editingProfile ? handleEditProfile : handleAddProfile}
        initialData={editingProfile || undefined}
        mode={editingProfile ? 'edit' : 'add'}
        secrets={secrets}
      />

      {status && (
        <SettingsDialog open={isSettingsOpen} onOpenChange={setIsSettingsOpen} status={status} onChanged={refreshStatus} />
      )}

      {status && (
        <Dialog open={isMigrationOpen} onOpenChange={setIsMigrationOpen}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>Move local secrets to your vault</DialogTitle>
              <DialogDescription>One-time migration from the previous version of SecureVault.</DialogDescription>
            </DialogHeader>
            <MigrationPanel
              info={status.migration}
              initialJob={
                status.jobs.migration?.status === 'running' ? (status.jobs.migration as Job<MigrationReport>) : null
              }
              onFinished={async () => {
                setIsMigrationOpen(false)
                await refreshStatus()
                try {
                  const [data, profileData] = await Promise.all([ApiClient.getSecrets(), ApiClient.getProfiles()])
                  setSecrets(data)
                  setProfiles(profileData)
                } catch (err) {
                  handleApiError(err, 'Failed to reload secrets')
                }
              }}
              onAuthRequired={() => {
                setIsMigrationOpen(false)
                refreshStatus()
              }}
            />
          </DialogContent>
        </Dialog>
      )}

      <Toaster position="top-right" />
    </div>
  )
}

export default App
