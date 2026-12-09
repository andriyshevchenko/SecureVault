import {
  Secret,
  SecretFormData,
  Profile,
  ProfileFormData,
  AppStatus,
  AuthMethod,
  SubscriptionList,
  AzureLocation,
  Job,
  ProvisionResult,
  MigrationReport,
  MigrationInfo,
  BillingOptions,
  ProvisionRequest,
} from './types'

// The dashboard is served by the API server itself, so the API is same-origin.
const API_BASE_URL = '/api'

// Per-launch session token. `securevault` opens the dashboard with it in the
// URL fragment (#token=…), which never reaches a server or a log. We keep it
// in localStorage for this origin so new tabs work, and strip it from the URL.
export const TOKEN_HEADER = 'X-SecureVault-Token'
const TOKEN_KEY = 'securevault.sessionToken'

export function captureSessionToken(loc: Pick<Location, 'hash' | 'pathname' | 'search'> = window.location): string | null {
  const match = /(?:^#|&)token=([A-Za-z0-9_-]{32,})/.exec(loc.hash)
  if (match) {
    try {
      localStorage.setItem(TOKEN_KEY, match[1])
    } catch {
      // storage unavailable: keep it in memory only
    }
    memoryToken = match[1]
    try {
      window.history.replaceState(null, '', loc.pathname + loc.search)
    } catch {
      // ignore
    }
    return match[1]
  }
  return null
}

let memoryToken: string | null = null
function sessionToken(): string | null {
  if (memoryToken) return memoryToken
  try {
    return localStorage.getItem(TOKEN_KEY)
  } catch {
    return null
  }
}

export class ApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

export const isAuthError = (err: unknown) => err instanceof ApiError && err.code === 'AUTH_REQUIRED'
export const isNotConfigured = (err: unknown) => err instanceof ApiError && err.code === 'NOT_CONFIGURED'
export const isInvalidSession = (err: unknown) => err instanceof ApiError && err.code === 'INVALID_SESSION'

export class ApiClient {
  private static async request<T>(endpoint: string, options?: RequestInit): Promise<T> {
    // Normalize headers to a Headers instance to correctly handle all supported shapes
    const headers = new Headers(options?.headers)

    // Only set Content-Type when a body is present
    if (options?.body && !headers.has('content-type')) {
      headers.set('Content-Type', 'application/json')
    }

    const token = sessionToken()
    if (token) headers.set(TOKEN_HEADER, token)

    const response = await fetch(`${API_BASE_URL}${endpoint}`, {
      ...options,
      headers,
    })

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Unknown error' }))
      throw new ApiError(error.error || `HTTP ${response.status}`, response.status, error.code)
    }

    if (response.status === 204) {
      return null as T
    }

    return response.json()
  }

  // ----------------------------------------------------------------- secrets
  static async getSecrets(): Promise<Secret[]> {
    return this.request<Secret[]>('/secrets')
  }

  static async createSecret(data: SecretFormData & { id: string; createdAt: number; updatedAt: number }): Promise<Secret> {
    return this.request<Secret>('/secrets', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  static async updateSecret(id: string, data: Omit<SecretFormData, 'value'> & { value?: string; updatedAt: number }): Promise<Secret> {
    return this.request<Secret>(`/secrets/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  static async deleteSecret(id: string): Promise<void> {
    return this.request<void>(`/secrets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  }

  static async checkHealth(): Promise<{ status: string; service: string }> {
    return this.request<{ status: string; service: string }>('/health')
  }

  // ---------------------------------------------------------------- profiles
  static async getProfiles(): Promise<Profile[]> {
    return this.request<Profile[]>('/profiles')
  }

  static async createProfile(data: ProfileFormData & { id: string; createdAt: number; updatedAt: number }): Promise<Profile> {
    return this.request<Profile>('/profiles', {
      method: 'POST',
      body: JSON.stringify(data),
    })
  }

  static async updateProfile(id: string, data: ProfileFormData & { updatedAt: number }): Promise<Profile> {
    return this.request<Profile>(`/profiles/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    })
  }

  static async deleteProfile(id: string): Promise<void> {
    return this.request<void>(`/profiles/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
  }

  // ------------------------------------------------------------ setup/status
  static async getStatus(): Promise<AppStatus> {
    return this.request<AppStatus>('/status')
  }

  static async login(method: AuthMethod, tenantId?: string): Promise<void> {
    await this.request('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ method, ...(tenantId ? { tenantId } : {}) }),
    })
  }

  static async cancelLogin(): Promise<void> {
    await this.request('/auth/cancel', { method: 'POST' })
  }

  static async logout(): Promise<void> {
    await this.request('/auth/logout', { method: 'POST' })
  }

  static async getSubscriptions(): Promise<SubscriptionList> {
    return this.request<SubscriptionList>('/azure/subscriptions')
  }

  static async getLocations(subscriptionId: string, tenantId: string): Promise<AzureLocation[]> {
    const q = new URLSearchParams({ subscriptionId, tenantId })
    return this.request<AzureLocation[]>(`/azure/locations?${q}`)
  }

  static async getBillingOptions(): Promise<BillingOptions> {
    return this.request<BillingOptions>('/azure/billing')
  }

  static async provision(params: ProvisionRequest): Promise<Job<ProvisionResult>> {
    return this.request<Job<ProvisionResult>>('/setup/provision', {
      method: 'POST',
      body: JSON.stringify(params),
    })
  }

  static async disconnect(): Promise<void> {
    await this.request('/setup/disconnect', { method: 'POST' })
  }

  static async getMigration(): Promise<MigrationInfo> {
    return this.request<MigrationInfo>('/migration')
  }

  static async startMigration(deleteLocal: boolean): Promise<Job<MigrationReport>> {
    return this.request<Job<MigrationReport>>('/migration', {
      method: 'POST',
      body: JSON.stringify({ deleteLocal }),
    })
  }

  static async dismissMigration(): Promise<MigrationInfo> {
    return this.request<MigrationInfo>('/migration/dismiss', { method: 'POST' })
  }

  static async getJob<T>(id: string): Promise<Job<T>> {
    return this.request<Job<T>>(`/jobs/${encodeURIComponent(id)}`)
  }
}
