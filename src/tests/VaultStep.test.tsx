import { render, screen, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { VaultStep } from '../components/setup/VaultStep'
import { ApiClient, ApiError } from '../lib/api'

const subs = {
  subscriptions: [{ subscriptionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', displayName: 'Pay-As-You-Go', tenantId: 't', tenantName: 'Home', state: 'Enabled' }],
  inaccessibleTenants: [],
}

function renderStep() {
  return render(<VaultStep initialJob={null} onDone={() => {}} onAuthRequired={() => {}} />)
}

const createOption = () => screen.getByRole('radio', { name: /Create a new subscription/i })

describe('VaultStep: choosing a new or an existing subscription', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    vi.spyOn(ApiClient, 'getSubscriptions').mockResolvedValue(subs)
    vi.spyOn(ApiClient, 'getLocations').mockResolvedValue([])
  })

  it('shows the "create" choice, enabled, when the billing account allows it', async () => {
    vi.spyOn(ApiClient, 'getBillingOptions').mockResolvedValue({
      canCreate: true,
      reason: 'ok',
      scopes: [{ billingScope: '/providers/Microsoft.Billing/billingAccounts/a', label: 'Me', currency: 'EUR', accountName: 'Me' }],
      suggestedEmail: 'me@example.com',
    })
    renderStep()
    await waitFor(() => expect(createOption()).not.toBeDisabled())
  })

  it('still shows the "create" choice when it is not possible, disabled and with the reason', async () => {
    vi.spyOn(ApiClient, 'getBillingOptions').mockResolvedValue({ canCreate: false, reason: 'individual-legacy', scopes: [], suggestedEmail: '' })
    renderStep()
    await waitFor(() => expect(createOption()).toBeDisabled())
    expect(screen.getByText(/older pay-as-you-go account/i)).toBeInTheDocument()
  })

  it('explains a failed billing check instead of hiding the choice', async () => {
    vi.spyOn(ApiClient, 'getBillingOptions').mockRejectedValue(new ApiError('Azure returned an error while reading billing accounts.', 502, 'PROVIDER_ERROR'))
    renderStep()
    await waitFor(() => expect(screen.getByText(/Not available right now: Azure returned an error/i)).toBeInTheDocument())
    expect(createOption()).toBeDisabled()
  })
})
