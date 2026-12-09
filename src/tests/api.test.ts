import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ApiClient, ApiError, isAuthError, captureSessionToken } from '../lib/api'

// Mock fetch
global.fetch = vi.fn()

describe('ApiClient', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('getSecrets', () => {
    it('should fetch secrets from API', async () => {
      const mockSecrets = [
        {
          id: '1',
          title: 'Test Secret',
          value: 'test-value',
          category: 'password' as const,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ]

      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => mockSecrets,
      })

      const result = await ApiClient.getSecrets()

      // GET requests should not set Content-Type header to avoid CORS preflights
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/secrets',
        expect.objectContaining({
          headers: expect.not.objectContaining({
            'Content-Type': expect.anything(),
          }),
        })
      )
      expect(result).toEqual(mockSecrets)
    })

    it('should throw error on API failure', async () => {
      ;(global.fetch as any).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ error: 'Server error' }),
      })

      await expect(ApiClient.getSecrets()).rejects.toThrow()
    })
  })

  describe('createSecret', () => {
    it('should create a new secret', async () => {
      const newSecret = {
        id: '2',
        title: 'New Secret',
        value: 'new-value',
        category: 'api-key' as const,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }

      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => newSecret,
      })

      const result = await ApiClient.createSecret(newSecret)

      expect(global.fetch).toHaveBeenCalledWith(
        '/api/secrets',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify(newSecret),
        })
      )
      expect(result).toEqual(newSecret)
    })
  })

  describe('updateSecret', () => {
    it('should update an existing secret', async () => {
      const updatedSecret = {
        title: 'Updated Secret',
        value: 'updated-value',
        category: 'password' as const,
        updatedAt: Date.now(),
      }

      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: '1', ...updatedSecret }),
      })

      const result = await ApiClient.updateSecret('1', updatedSecret)

      expect(global.fetch).toHaveBeenCalledWith(
        '/api/secrets/1',
        expect.objectContaining({
          method: 'PUT',
          body: JSON.stringify(updatedSecret),
        })
      )
    })
  })

  describe('deleteSecret', () => {
    it('should delete a secret', async () => {
      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        status: 204,
      })

      await ApiClient.deleteSecret('1')

      expect(global.fetch).toHaveBeenCalledWith(
        '/api/secrets/1',
        expect.objectContaining({
          method: 'DELETE',
        })
      )
    })
  })

  describe('checkHealth', () => {
    it('should check API health', async () => {
      const healthResponse = { status: 'ok', service: 'SecureVault Backend' }

      ;(global.fetch as any).mockResolvedValueOnce({
        ok: true,
        json: async () => healthResponse,
      })

      const result = await ApiClient.checkHealth()

      expect(result).toEqual(healthResponse)
    })
  })

  describe('session token', () => {
    it('is taken from the URL fragment, removed from the address bar and sent on every request', async () => {
      const token = 'T'.repeat(43)
      const replace = vi.spyOn(window.history, 'replaceState')
      expect(captureSessionToken({ hash: `#token=${token}`, pathname: '/', search: '' })).toBe(token)
      expect(replace).toHaveBeenCalledWith(null, '', '/')

      const fetchMock = global.fetch as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValue({ ok: true, status: 204 })
      await ApiClient.deleteSecret('1')
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => [] })
      await ApiClient.getSecrets()
      for (const call of fetchMock.mock.calls) {
        expect((call[1].headers as Headers).get('X-SecureVault-Token')).toBe(token)
      }
    })

    it('ignores URLs without a token', () => {
      expect(captureSessionToken({ hash: '', pathname: '/', search: '' })).toBeNull()
      expect(captureSessionToken({ hash: '#token=short', pathname: '/', search: '' })).toBeNull()
    })
  })

  describe('subscription creation', () => {
    it('asks for billing options and sends a create request with the budget', async () => {
      const fetchMock = global.fetch as ReturnType<typeof vi.fn>
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ canCreate: true, reason: 'ok', scopes: [], suggestedEmail: '' }) })
      expect((await ApiClient.getBillingOptions()).canCreate).toBe(true)
      expect(fetchMock.mock.calls[0][0]).toBe('/api/azure/billing')

      fetchMock.mockResolvedValueOnce({ ok: true, status: 202, json: async () => ({ id: 'job', status: 'running', steps: [] }) })
      await ApiClient.provision({
        mode: 'create',
        newSubscription: { billingScope: '/providers/Microsoft.Billing/billingAccounts/a', displayName: 'SecureVault' },
        budget: { amount: 5, emails: ['me@example.com'] },
        location: 'westeurope',
      })
      const [url, init] = fetchMock.mock.calls[1]
      expect(url).toBe('/api/setup/provision')
      expect(init.method).toBe('POST')
      expect(JSON.parse(init.body)).toEqual(expect.objectContaining({ mode: 'create', budget: { amount: 5, emails: ['me@example.com'] } }))
    })
  })

  describe('errors', () => {
    it('exposes the server error code so the UI can react to an expired sign-in', async () => {
      ;(global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ error: 'Sign-in required', code: 'AUTH_REQUIRED' }),
      })
      const err = await ApiClient.getSecrets().catch((e) => e)
      expect(err).toBeInstanceOf(ApiError)
      expect(err.code).toBe('AUTH_REQUIRED')
      expect(isAuthError(err)).toBe(true)
    })
  })
})
