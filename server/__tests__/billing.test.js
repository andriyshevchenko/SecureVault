import { ArmClient } from '../providers/azure/arm.js';
import {
  getSubscriptionCreationOptions,
  createSubscription,
  waitForSubscriptionAccess,
  ensureBudget,
  budgetBody,
  firstDayOfMonthUtc,
  validateBudget,
  validateNewSubscription,
  emailFromClaims,
  aliasNameFor,
  BUDGET_ALERTS,
} from '../providers/azure/billing.js';

const TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const NEW_SUB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const ACCOUNT = '/providers/Microsoft.Billing/billingAccounts/acc1';
const SECTION = `${ACCOUNT}/billingProfiles/BP1/invoiceSections/IS1`;

const json = (status, body, headers = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

function fakeArm(handler) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    const req = { method: init.method, path: u.pathname, query: Object.fromEntries(u.searchParams), body };
    requests.push(req);
    return handler(req) ?? json(404, { error: { code: 'NotFound', message: u.pathname } });
  };
  return { arm: new ArmClient({ getToken: async () => ({ token: 't' }), fetchImpl, sleep: async () => {} }), requests };
}

const noSleep = async () => {};

describe('creating a subscription from the dashboard', () => {
  describe('which accounts can do it', () => {
    it('offers creation for a Microsoft Customer Agreement (incl. individual accounts)', async () => {
      const { arm, requests } = fakeArm((r) => {
        if (r.path === '/providers/Microsoft.Billing/billingAccounts') {
          return json(200, { value: [{ id: ACCOUNT, name: 'acc1', properties: { agreementType: 'MicrosoftCustomerAgreement', displayName: 'Andriy', accountStatus: 'Active' } }] });
        }
        if (r.path === `${ACCOUNT}/listInvoiceSectionsWithCreateSubscriptionPermission` && r.method === 'POST') {
          return json(200, {
            value: [{ invoiceSectionId: SECTION, billingProfileDisplayName: 'Andriy', invoiceSectionDisplayName: 'Default', billingProfileCurrency: 'EUR' }],
          });
        }
      });
      const options = await getSubscriptionCreationOptions(arm, { tenantId: TENANT });
      expect(options).toEqual({
        canCreate: true,
        reason: 'ok',
        scopes: [{ billingScope: SECTION, label: 'Andriy · Default', currency: 'EUR', accountName: 'Andriy' }],
      });
      expect(requests.every((r) => r.path.startsWith('/providers/Microsoft.Billing/'))).toBe(true);
    });

    it('falls back to walking billing profiles when the permission list action is unavailable', async () => {
      const { arm } = fakeArm((r) => {
        if (r.path === '/providers/Microsoft.Billing/billingAccounts') {
          return json(200, { value: [{ id: ACCOUNT, properties: { agreementType: 'MicrosoftCustomerAgreement' } }] });
        }
        if (r.path.endsWith('/listInvoiceSectionsWithCreateSubscriptionPermission')) return json(400, { error: { code: 'BadRequest' } });
        if (r.path === `${ACCOUNT}/billingProfiles`) {
          return json(200, {
            value: [
              { id: `${ACCOUNT}/billingProfiles/BP1`, properties: { displayName: 'Me', currency: 'USD', status: 'Active' } },
              { id: `${ACCOUNT}/billingProfiles/OLD`, properties: { displayName: 'Old', status: 'Disabled' } },
            ],
          });
        }
        if (r.path === `${ACCOUNT}/billingProfiles/BP1/invoiceSections`) {
          return json(200, { value: [{ id: SECTION, properties: { displayName: 'Default', state: 'Active' } }] });
        }
      });
      const options = await getSubscriptionCreationOptions(arm, { tenantId: TENANT });
      expect(options.scopes).toEqual([expect.objectContaining({ billingScope: SECTION, label: 'Me · Default', currency: 'USD' })]);
    });

    it('says why it is not possible for an older pay-as-you-go account', async () => {
      const { arm } = fakeArm((r) =>
        r.path === '/providers/Microsoft.Billing/billingAccounts'
          ? json(200, { value: [{ id: ACCOUNT, properties: { agreementType: 'MicrosoftOnlineServicesProgram' } }] })
          : undefined
      );
      expect(await getSubscriptionCreationOptions(arm)).toEqual({ canCreate: false, reason: 'individual-legacy', scopes: [] });
    });

    it('handles no billing access and no permission', async () => {
      const denied = fakeArm(() => json(403, { error: { code: 'AuthorizationFailed' } }));
      expect(await getSubscriptionCreationOptions(denied.arm)).toEqual({ canCreate: false, reason: 'no-billing-access', scopes: [] });

      const empty = fakeArm((r) => {
        if (r.path === '/providers/Microsoft.Billing/billingAccounts') {
          return json(200, { value: [{ id: ACCOUNT, properties: { agreementType: 'MicrosoftCustomerAgreement' } }] });
        }
        if (r.path.endsWith('/listInvoiceSectionsWithCreateSubscriptionPermission')) return json(200, { value: [] });
      });
      expect(await getSubscriptionCreationOptions(empty.arm)).toEqual({ canCreate: false, reason: 'no-permission', scopes: [] });
    });
  });

  describe('creation', () => {
    const spec = { billingScope: SECTION, displayName: 'SecureVault', principalId: OID, homeTenantId: TENANT, sleep: noSleep };

    function aliasArm({ existing = null, states = ['Accepted', 'Succeeded'], subState = 'Enabled', putError } = {}) {
      let alias = existing;
      let polls = 0;
      return fakeArm((r) => {
        if (r.path.startsWith('/providers/Microsoft.Subscription/aliases/')) {
          if (r.method === 'GET') {
            if (!alias) return json(404, { error: { code: 'NotFound' } });
            alias.properties.provisioningState = states[Math.min(polls++, states.length - 1)];
            return json(200, alias);
          }
          if (r.method === 'PUT') {
            if (putError) return json(putError.status, { error: { code: putError.code } });
            alias = { name: r.path.split('/').pop(), properties: { subscriptionId: NEW_SUB, provisioningState: 'Accepted' } };
            return json(201, alias);
          }
        }
        if (r.path === `/subscriptions/${NEW_SUB}`) return json(200, { subscriptionId: NEW_SUB, tenantId: TENANT, state: subState });
      });
    }

    it('creates the subscription through an alias and waits until it exists', async () => {
      const { arm, requests } = aliasArm();
      const result = await createSubscription(arm, spec);
      expect(result).toEqual({ subscriptionId: NEW_SUB, tenantId: TENANT, displayName: 'SecureVault', created: true });
      const put = requests.find((r) => r.method === 'PUT');
      expect(put.path).toBe(`/providers/Microsoft.Subscription/aliases/${aliasNameFor(spec)}`);
      expect(put.body).toEqual({ properties: { displayName: 'SecureVault', billingScope: SECTION, workload: 'Production' } });
      expect(put.query['api-version']).toBe('2021-10-01');
    });

    it('a retry with the same inputs picks up the same subscription instead of creating another', async () => {
      const existing = { name: aliasNameFor(spec), properties: { subscriptionId: NEW_SUB, provisioningState: 'Succeeded' } };
      const { arm, requests } = aliasArm({ existing, states: ['Succeeded'] });
      const result = await createSubscription(arm, spec);
      expect(result).toEqual(expect.objectContaining({ subscriptionId: NEW_SUB, created: false }));
      expect(requests.some((r) => r.method === 'PUT')).toBe(false);
    });

    it('the alias name depends on user, billing scope and name only', () => {
      expect(aliasNameFor(spec)).toBe(aliasNameFor({ ...spec, billingScope: SECTION.toUpperCase() }));
      expect(aliasNameFor(spec)).not.toBe(aliasNameFor({ ...spec, displayName: 'Other' }));
      expect(aliasNameFor(spec)).not.toBe(aliasNameFor({ ...spec, principalId: 'someone-else' }));
      expect(aliasNameFor(spec)).toMatch(/^securevault-[0-9a-f]{24}$/);
    });

    it('refuses to reuse a cancelled subscription and asks for another name', async () => {
      const existing = { name: aliasNameFor(spec), properties: { subscriptionId: NEW_SUB, provisioningState: 'Succeeded' } };
      const { arm } = aliasArm({ existing, states: ['Succeeded'], subState: 'Disabled' });
      await expect(createSubscription(arm, spec)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('different name') });
    });

    it('explains the subscription limit and a failed creation', async () => {
      const limit = aliasArm({ putError: { status: 400, code: 'SubscriptionCreationLimitReached' } });
      await expect(createSubscription(limit.arm, spec)).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('maximum number') });

      const failed = aliasArm({ states: ['Failed'] });
      await expect(createSubscription(failed.arm, spec)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
    });

    it('times out with a retry hint instead of waiting forever', async () => {
      let t = 0;
      const { arm } = aliasArm({ states: ['Accepted'] });
      await expect(createSubscription(arm, { ...spec, now: () => (t += 60_000), timeoutMs: 120_000 })).rejects.toMatchObject({
        message: expect.stringContaining('not created twice'),
      });
    });

    it('waits for the Owner role on the new subscription to become effective', async () => {
      let n = 0;
      await waitForSubscriptionAccess(async () => ++n >= 3, { sleep: noSleep });
      expect(n).toBe(3);
      let t = 0;
      await expect(waitForSubscriptionAccess(async () => false, { sleep: noSleep, now: () => (t += 60_000), timeoutMs: 120_000 })).rejects.toMatchObject({
        message: expect.stringContaining('same subscription will be used'),
      });
    });
  });

  describe('budget', () => {
    it('creates a monthly cost budget starting this month with alerts at 50/80/100% and forecast', () => {
      const body = budgetBody({ amount: 5, emails: ['me@example.com'] }, { now: new Date('2026-12-09T15:00:00Z') });
      expect(body.properties).toEqual(
        expect.objectContaining({ category: 'Cost', amount: 5, timeGrain: 'Monthly', timePeriod: { startDate: '2026-12-01T00:00:00Z' } })
      );
      const notes = Object.values(body.properties.notifications);
      expect(notes).toHaveLength(BUDGET_ALERTS.length);
      expect(notes.length).toBeLessThanOrEqual(5); // Azure limit
      expect(notes.map((n) => `${n.thresholdType}:${n.threshold}`)).toEqual(['Actual:50', 'Actual:80', 'Actual:100', 'Forecasted:100']);
      for (const n of notes) expect(n).toEqual(expect.objectContaining({ enabled: true, operator: 'GreaterThan', contactEmails: ['me@example.com'] }));
      expect(firstDayOfMonthUtc(new Date('2027-01-31T23:59:59Z'))).toBe('2027-01-01T00:00:00Z');
    });

    it('updates an existing budget with its eTag and retries while a new subscription is not ready', async () => {
      let puts = 0;
      const { arm, requests } = fakeArm((r) => {
        if (!r.path.endsWith('/providers/Microsoft.Consumption/budgets/securevault-monthly')) return undefined;
        if (r.method === 'GET') return json(200, { eTag: '"abc"' });
        if (r.method === 'PUT') return ++puts < 2 ? json(400, { error: { code: 'SubscriptionNotReady' } }) : json(201, {});
      });
      await ensureBudget(arm, { subscriptionId: NEW_SUB, tenantId: TENANT, budget: { amount: 10, emails: ['a@b.co'] }, sleep: noSleep });
      const lastPut = requests.filter((r) => r.method === 'PUT').pop();
      expect(lastPut.path).toBe(`/subscriptions/${NEW_SUB}/providers/Microsoft.Consumption/budgets/securevault-monthly`);
      expect(lastPut.body.eTag).toBe('"abc"');
      expect(puts).toBe(2);
    });

    it('gives up after a few attempts with a readable error', async () => {
      const { arm } = fakeArm(() => json(400, { error: { code: 'SubscriptionNotReady' } }));
      await expect(
        ensureBudget(arm, { subscriptionId: NEW_SUB, tenantId: TENANT, budget: { amount: 10, emails: ['a@b.co'] }, sleep: noSleep, attempts: 2 })
      ).rejects.toMatchObject({ code: 'PROVIDER_ERROR', message: expect.stringContaining('monthly budget') });
    });
  });

  describe('input validation', () => {
    it('validates budget amount and emails', () => {
      expect(validateBudget({ amount: '12.345', emails: 'a@b.co, c@d.org;a@b.co' })).toEqual({ amount: 12.35, emails: ['a@b.co', 'c@d.org'] });
      expect(validateBudget(undefined)).toBeNull();
      expect(validateBudget({ amount: 5, emails: ['a@b.co'], currency: 'EUR' })).toEqual({ amount: 5, emails: ['a@b.co'], currency: 'EUR' });
      expect(validateBudget({ amount: 5, emails: ['a@b.co'], currency: '<script>' })).toEqual({ amount: 5, emails: ['a@b.co'] });
      expect(() => validateBudget({ amount: 0, emails: ['a@b.co'] })).toThrow(/between/);
      expect(() => validateBudget({ amount: 'x', emails: ['a@b.co'] })).toThrow(/between/);
      expect(() => validateBudget({ amount: 5, emails: [] })).toThrow(/at least one/);
      expect(() => validateBudget({ amount: 5, emails: ['not-an-email'] })).toThrow(/Not a valid/);
      expect(() => validateBudget({ amount: 5, emails: ['1@a.co', '2@a.co', '3@a.co', '4@a.co', '5@a.co', '6@a.co'] })).toThrow(/at most 5/);
    });

    it('validates the new subscription name and billing scope', () => {
      expect(validateNewSubscription({ displayName: '  SecureVault ', billingScope: SECTION })).toEqual({ displayName: 'SecureVault', billingScope: SECTION });
      expect(() => validateNewSubscription({ displayName: 'a<b', billingScope: SECTION })).toThrow(/name/);
      expect(() => validateNewSubscription({ displayName: 'x'.repeat(65), billingScope: SECTION })).toThrow(/name/);
      expect(() => validateNewSubscription({ displayName: 'ok', billingScope: '/subscriptions/x' })).toThrow(/billing/);
      expect(() => validateNewSubscription({ displayName: 'ok', billingScope: `${SECTION}/../../x` })).toThrow(/billing/);
    });

    it('pre-fills the alert email from the sign-in, including personal Microsoft accounts', () => {
      expect(emailFromClaims({ upn: 'me@contoso.com' })).toBe('me@contoso.com');
      expect(emailFromClaims({ unique_name: 'live.com#andriy@outlook.com' })).toBe('andriy@outlook.com');
      expect(emailFromClaims({ upn: 'andriy_outlook.com#EXT#@tenant.onmicrosoft.com', email: 'andriy@outlook.com' })).toBe('andriy@outlook.com');
      expect(emailFromClaims({})).toBe('');
    });
  });
});
