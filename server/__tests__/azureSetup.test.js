import { createAzureSetup } from '../azureSetup.js';
import { ArmClient } from '../providers/azure/arm.js';
import { Runtime } from '../runtime.js';
import { createMemoryProvider } from '../providers/memoryProvider.js';
import { OWNER_TAG } from '../providers/azure/provisioning.js';
import { tempDir } from './helpers.js';

const TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const EXISTING_SUB = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NEW_SUB = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const SECTION = '/providers/Microsoft.Billing/billingAccounts/acc1/billingProfiles/BP1/invoiceSections/IS1';

const json = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: { get: () => null },
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});

/** A small in-memory Azure: aliases, subscriptions, permissions, budgets, Key Vault provisioning. */
function fakeAzure({ ownerAfterPolls = 2, budgetFails = false } = {}) {
  const state = { requests: [], aliases: new Map(), subs: new Map([[EXISTING_SUB, 'Enabled']]), budgets: new Map(), vaults: [], permissionPolls: 0 };
  const handler = (r) => {
    const p = r.path;
    if (p.startsWith('/providers/Microsoft.Subscription/aliases/')) {
      const name = p.split('/').pop();
      if (r.method === 'PUT') {
        state.aliases.set(name, { name, properties: { subscriptionId: NEW_SUB, provisioningState: 'Succeeded' } });
        state.subs.set(NEW_SUB, 'Enabled');
      }
      const a = state.aliases.get(name);
      return a ? json(200, a) : json(404, { error: { code: 'NotFound' } });
    }
    const subMatch = /^\/subscriptions\/([0-9a-f-]{36})(.*)$/.exec(p);
    if (!subMatch) return json(404, { error: { code: 'NotFound' } });
    const [, sub, rest] = subMatch;
    if (!state.subs.has(sub)) return json(404, { error: { code: 'SubscriptionNotFound' } });
    if (rest === '') return json(200, { subscriptionId: sub, tenantId: TENANT, state: state.subs.get(sub) });
    if (rest === '/providers/Microsoft.Authorization/permissions') {
      // Brand-new subscription: the creator's Owner role takes a moment.
      const ready = sub !== NEW_SUB || ++state.permissionPolls >= ownerAfterPolls;
      return json(200, { value: ready ? [{ actions: ['*'], notActions: [] }] : [] });
    }
    if (rest.endsWith('/providers/Microsoft.Consumption/budgets/securevault-monthly')) {
      if (r.method === 'GET') return state.budgets.has(sub) ? json(200, { eTag: '"e"', ...state.budgets.get(sub) }) : json(404, {});
      if (budgetFails) return json(400, { error: { code: 'BudgetNotSupported' } });
      state.budgets.set(sub, r.body);
      return json(201, r.body);
    }
    if (rest === '/providers/Microsoft.KeyVault') return json(200, { registrationState: 'Registered' });
    if (rest === '/resources') return json(200, { value: [] });
    if (rest === '/resourcegroups/securevault-rg') return r.method === 'GET' ? json(404, { error: { code: 'ResourceGroupNotFound' } }) : json(201, {});
    if (rest === '/providers/Microsoft.KeyVault/checkNameAvailability') return json(200, { nameAvailable: true });
    const vaultMatch = /\/resourceGroups\/securevault-rg\/providers\/Microsoft\.KeyVault\/vaults\/([^/]+)$/.exec(rest);
    if (vaultMatch) {
      const name = vaultMatch[1];
      if (r.method === 'PUT') state.vaults.push({ sub, name, body: r.body });
      return json(200, {
        id: p,
        name,
        location: 'westeurope',
        tags: { [OWNER_TAG]: OID },
        properties: { vaultUri: `https://${name}.vault.azure.net/`, provisioningState: 'Succeeded', enableRbacAuthorization: true },
      });
    }
    if (rest.includes('/roleAssignments')) return r.method === 'GET' ? json(200, { value: [] }) : json(201, {});
    return json(404, { error: { code: 'NotFound', message: p } });
  };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const r = { method: init.method, path: u.pathname, body: init.body ? JSON.parse(init.body) : undefined };
    state.requests.push(r);
    return handler(r);
  };
  return { state, fetchImpl };
}

function setupWith(azure) {
  const auth = {
    persistence: { available: true },
    async init() {},
    defaultTenant: () => TENANT,
    reset() {},
    async getAccessToken() {
      return { token: 't', claims: { oid: OID, upn: 'me@contoso.com', tid: TENANT } };
    },
  };
  const runtime = new Runtime({ configDir: tempDir(), auth, providerFactories: { 'azure-keyvault': () => createMemoryProvider() } });
  runtime.arm = () => new ArmClient({ getToken: async () => ({ token: 't' }), fetchImpl: azure.fetchImpl, sleep: async () => {} });
  const setup = createAzureSetup(runtime, { sleep: async () => {}, waitForDataPlane: async () => {} });
  const steps = [];
  const step = (key, label) => {
    const s = { key, label, status: 'running', detail: null };
    steps.push(s);
    return {
      done: (d) => Object.assign(s, { status: 'done', detail: d ?? null }),
      warn: (d) => Object.assign(s, { status: 'warning', detail: d }),
      update: () => {},
    };
  };
  return { runtime, setup, steps, step };
}

const budget = { amount: 5, emails: ['me@contoso.com'], currency: 'EUR' };

describe('setup with a new subscription', () => {
  it('creates the subscription, waits for access, sets the budget and provisions the vault in it', async () => {
    const azure = fakeAzure();
    const { runtime, setup, steps, step } = setupWith(azure);

    const result = await setup.provision(
      { mode: 'create', newSubscription: { billingScope: SECTION, displayName: 'SecureVault' }, budget, location: 'westeurope' },
      { step }
    );

    expect(result).toEqual(expect.objectContaining({ createdSubscription: { subscriptionId: NEW_SUB, displayName: 'SecureVault' }, reused: false }));
    expect(steps.map((s) => s.key)).toEqual(['account', 'subscription', 'subscription-access', 'budget', 'provider', 'discover', 'permissions', 'resource-group', 'vault', 'role', 'access']);
    expect(steps.every((s) => s.status === 'done')).toBe(true);
    expect(steps.find((s) => s.key === 'budget').label).toContain('5 EUR');
    expect(azure.state.budgets.get(NEW_SUB).properties).toEqual(expect.objectContaining({ amount: 5, timeGrain: 'Monthly' }));
    expect(azure.state.vaults).toEqual([expect.objectContaining({ sub: NEW_SUB })]);
    expect(runtime.config().provider).toEqual(
      expect.objectContaining({ subscriptionId: NEW_SUB, tenantId: TENANT, budget, createdSubscription: true })
    );
    // The existing subscription is never touched.
    expect(azure.state.requests.some((r) => r.path.startsWith(`/subscriptions/${EXISTING_SUB}`))).toBe(false);
  });

  it('a retry after an interruption reuses the same subscription', async () => {
    const azure = fakeAzure();
    const { setup, step } = setupWith(azure);
    const params = { mode: 'create', newSubscription: { billingScope: SECTION, displayName: 'SecureVault' }, budget, location: 'westeurope' };
    await setup.provision(params, { step });
    await setup.provision(params, { step });
    expect(azure.state.aliases.size).toBe(1);
    expect(azure.state.requests.filter((r) => r.method === 'PUT' && r.path.includes('/aliases/'))).toHaveLength(1);
  });

  it('a budget that cannot be set is a warning, not a failed setup', async () => {
    const azure = fakeAzure({ budgetFails: true });
    const { runtime, setup, steps, step } = setupWith(azure);
    await setup.provision(
      { mode: 'create', newSubscription: { billingScope: SECTION, displayName: 'SecureVault' }, budget, location: 'westeurope' },
      { step }
    );
    expect(steps.find((s) => s.key === 'budget')).toEqual(expect.objectContaining({ status: 'warning', detail: expect.stringContaining('Cost Management') }));
    expect(runtime.isConfigured()).toBe(true);
  });

  it('requires a budget, a valid name and a region when creating', async () => {
    const { setup, step } = setupWith(fakeAzure());
    const base = { mode: 'create', newSubscription: { billingScope: SECTION, displayName: 'SecureVault' }, budget, location: 'westeurope' };
    await expect(setup.provision({ ...base, budget: undefined }, { step })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(setup.provision({ ...base, newSubscription: { billingScope: SECTION, displayName: '' } }, { step })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(setup.provision({ ...base, location: '' }, { step })).rejects.toMatchObject({ code: 'VALIDATION' });
  });
});

describe('setup with an existing subscription', () => {
  it('works without a budget, exactly as before', async () => {
    const azure = fakeAzure();
    const { setup, steps, step } = setupWith(azure);
    await setup.provision({ mode: 'existing', subscriptionId: EXISTING_SUB, tenantId: TENANT, location: 'westeurope' }, { step });
    expect(steps.map((s) => s.key)).toEqual(['account', 'provider', 'discover', 'permissions', 'resource-group', 'vault', 'role', 'access']);
    expect(azure.state.budgets.size).toBe(0);
    expect(azure.state.aliases.size).toBe(0);
  });

  it('can also set a budget on an existing subscription', async () => {
    const azure = fakeAzure();
    const { setup, step } = setupWith(azure);
    await setup.provision({ mode: 'existing', subscriptionId: EXISTING_SUB, tenantId: TENANT, location: 'westeurope', budget }, { step });
    expect(azure.state.budgets.has(EXISTING_SUB)).toBe(true);
  });
});
