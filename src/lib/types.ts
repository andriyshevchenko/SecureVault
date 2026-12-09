export type SecretCategory =
  | 'password'
  | 'api-key'
  | 'token'
  | 'oauth-client'
  | 'connection-string'
  | 'webhook'
  | 'ssh-key'
  | 'encryption-key'
  | 'certificate'
  | 'license-key'
  | 'recovery-codes'
  | 'crypto-wallet'
  | 'note'
  | 'other'

export interface Secret {
  id: string
  title: string
  preview?: string
  category: SecretCategory
  notes?: string
  createdAt: number
  updatedAt: number
}

export interface SecretFormData {
  title: string
  value: string
  category: SecretCategory
  notes?: string
}

export interface ProfileMapping {
  envVar: string
  secretId: string
}

export interface Profile {
  id: string
  name: string
  mappings: ProfileMapping[]
  createdAt: number
  updatedAt: number
}

export interface ProfileFormData {
  name: string
  mappings: ProfileMapping[]
}

// ----------------------------------------------------------- setup & status

export type AuthMethod = 'browser' | 'device-code' | 'azure-cli'

export interface DeviceCode {
  userCode: string
  verificationUri: string
  message: string
}

export interface AuthStatus {
  method: AuthMethod
  tenantId: string
  signedIn: boolean
  expired?: boolean
  account: { username: string; tenantId: string } | null
  pending: { method: AuthMethod; deviceCode: DeviceCode | null; startedAt: number } | null
  lastError: string | null
  persistence: { available: boolean }
  warning?: string
}

export interface ProviderStatus {
  kind: string
  vaultName: string
  vaultUri: string
  subscriptionId: string
  resourceGroup: string
  location: string
  tenantId: string
  portalUrl: string | null
  budget: BudgetSettings | null
  budgetUrl: string | null
}

export interface MigrationInfo {
  found: boolean
  secrets: number
  profiles: number
  error?: string
  dismissed: boolean
  lastRun: { completedAt: number; secrets: number; profiles: number; failed: number; localDeleted: boolean } | null
}

export type JobStatus = 'running' | 'succeeded' | 'failed'

export interface JobStep {
  key: string
  label: string
  status: 'running' | 'done' | 'warning' | 'failed'
  detail: string | null
}

export interface Job<T = unknown> {
  id: string
  type: string
  status: JobStatus
  steps: JobStep[]
  result: T | null
  error: { code: string; message: string } | null
  startedAt: number
  finishedAt: number | null
}

export interface AppStatus {
  version: string
  configured: boolean
  provider: ProviderStatus | null
  auth: AuthStatus
  migration: MigrationInfo
  jobs: { provision: Job | null; migration: Job | null }
}

export interface Subscription {
  subscriptionId: string
  displayName: string
  tenantId: string
  tenantName: string
  state: string
}

export interface SubscriptionList {
  subscriptions: Subscription[]
  inaccessibleTenants: { tenantId: string; name: string }[]
}

export interface AzureLocation {
  name: string
  displayName: string
  geography: string
}

export interface ProvisionResult {
  vaultName: string
  vaultUri: string
  reused: boolean
  createdSubscription?: { subscriptionId: string; displayName: string } | null
}

export interface BillingScope {
  billingScope: string
  label: string
  currency: string | null
  accountName: string
}

export interface BillingOptions {
  canCreate: boolean
  reason: 'ok' | 'individual-legacy' | 'no-billing-access' | 'no-permission'
  scopes: BillingScope[]
  suggestedEmail: string
}

export interface BudgetSettings {
  amount: number
  emails: string[]
  currency?: string | null
}

export interface ProvisionRequest {
  mode: 'existing' | 'create'
  subscriptionId?: string
  tenantId?: string
  newSubscription?: { billingScope: string; displayName: string }
  budget?: BudgetSettings
  location: string
  resourceGroup?: string
}

export interface MigrationReport {
  secrets: { total: number; migrated: number; alreadyPresent: number; duplicates: number; failed: { title: string; reason: string }[] }
  profiles: {
    total: number
    migrated: number
    alreadyPresent: number
    renamed: { from: string; to: string }[]
    failed: { name: string; reason: string }[]
    droppedMappings: { profile: string; envVar: string }[]
  }
  localDeleted: boolean
  localRemaining: { secrets: number; profiles: number }
}
