// Azure-specific setup operations exposed to the dashboard: listing
// subscriptions/regions/billing options, optionally creating a dedicated
// subscription with a budget, and provisioning the vault.
import { ARM_SCOPE } from './providers/azure/auth.js';
import { listSubscriptions, listLocations, provisionVault, waitUntilAccessible, missingPermissions, REQUIRED_ACTIONS } from './providers/azure/provisioning.js';
import {
  getSubscriptionCreationOptions,
  createSubscription,
  waitForSubscriptionAccess,
  ensureBudget,
  validateNewSubscription,
  validateBudget,
  emailFromClaims,
  formatBudget,
} from './providers/azure/billing.js';
import { createAzureKeyVaultProvider } from './providers/azure/keyVaultProvider.js';
import { authRequired, validation } from './errors.js';

const GUID = /^[0-9a-fA-F-]{36}$/;

/**
 * @param {import('./runtime.js').Runtime} runtime
 * @param {{ sleep?: (ms:number)=>Promise<void>, waitForDataPlane?: (vaultUri:string)=>Promise<void> }} [overrides] test hooks
 */
export function createAzureSetup(runtime, overrides = {}) {
  const homeTenant = () => runtime.auth.defaultTenant?.() ?? undefined;

  async function principalFor(tenantId) {
    // A token for the subscription's tenant gives the user's object id there
    // (it differs from the home tenant for guest accounts).
    const { claims } = await runtime.auth.getAccessToken(ARM_SCOPE, tenantId ? { tenantId } : {});
    if (!claims.oid) throw authRequired();
    return { claims, principal: { id: claims.oid, type: claims.idtyp === 'app' ? 'ServicePrincipal' : 'User' } };
  }

  return {
    async listSubscriptions() {
      return listSubscriptions(runtime.arm());
    },

    async listLocations({ subscriptionId, tenantId }) {
      if (!GUID.test(tenantId ?? '')) throw validation('Invalid tenant id');
      return listLocations(runtime.arm(), { subscriptionId, tenantId });
    },

    /** Whether a new subscription can be created from the dashboard, plus defaults for the form. */
    async billingOptions() {
      const options = await getSubscriptionCreationOptions(runtime.arm(), { tenantId: homeTenant() });
      let suggestedEmail = '';
      try {
        suggestedEmail = emailFromClaims((await principalFor(homeTenant())).claims);
      } catch {
        // pre-fill only
      }
      return { ...options, suggestedEmail };
    },

    /**
     * Runs inside a job; `step` reports progress to the dashboard.
     * mode 'existing': use subscriptionId/tenantId. mode 'create': create a
     * subscription from `newSubscription` first. `budget` is optional for
     * 'existing' and required for 'create'.
     */
    async provision(params, { step }) {
      const { mode = 'existing', location, resourceGroup } = params;
      let { subscriptionId, tenantId } = params;
      const budget = validateBudget(params.budget);
      let created = null;

      if (mode === 'create') {
        const spec = validateNewSubscription(params.newSubscription);
        if (!budget) throw validation('Set a monthly budget for the new subscription');
        if (!/^[a-z0-9]{2,40}$/.test(location ?? '')) throw validation('Choose an Azure region');

        let s = step('account', 'Checking your Azure account');
        const { principal, claims } = await principalFor(homeTenant());
        s.done(claims.upn || claims.unique_name || claims.email || undefined);

        s = step('subscription', `Creating subscription "${spec.displayName}"`);
        const sub = await createSubscription(runtime.arm(), {
          ...spec,
          principalId: principal.id,
          homeTenantId: homeTenant(),
          ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
        });
        s.done(sub.created ? sub.subscriptionId : `${sub.subscriptionId} (created earlier)`);
        ({ subscriptionId, tenantId } = sub);
        created = { subscriptionId, displayName: spec.displayName };

        s = step('subscription-access', 'Waiting for your access to the new subscription');
        await waitForSubscriptionAccess(
          async () =>
            (await missingPermissions(runtime.arm(), { subscriptionId, tenantId, required: Object.values(REQUIRED_ACTIONS) })).length === 0,
          overrides.sleep ? { sleep: overrides.sleep } : {}
        );
        s.done();
      } else if (mode !== 'existing') {
        throw validation('Unknown setup mode');
      }

      if (!GUID.test(subscriptionId ?? '')) throw validation('Invalid subscription id');
      if (!GUID.test(tenantId ?? '')) throw validation('Invalid tenant id');

      let principal;
      if (mode === 'create') {
        ({ principal } = await principalFor(tenantId));
      } else {
        const st = step('account', 'Checking your Azure account');
        const r = await principalFor(tenantId);
        st.done(r.claims.upn || r.claims.unique_name || r.claims.email || undefined);
        principal = r.principal;
      }

      if (budget) {
        const s = step('budget', `Setting a monthly budget of ${formatBudget(budget)} with email alerts at 50%, 80% and 100%`);
        try {
          await ensureBudget(runtime.arm(), { subscriptionId, tenantId, budget, ...(overrides.sleep ? { sleep: overrides.sleep } : {}) });
          s.done(budget.emails.join(', '));
        } catch (err) {
          // A missing budget must not block setup: the vault itself costs cents.
          s.warn(`Could not set the budget (${err.message}). You can add one in the Azure portal → Cost Management → Budgets.`);
        }
      }

      const result = await provisionVault(runtime.arm(), {
        subscriptionId,
        tenantId,
        location,
        resourceGroup,
        principal,
        step,
        ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
        waitForDataPlane:
          overrides.waitForDataPlane ??
          (async (vaultUri) => {
            const provider = createAzureKeyVaultProvider({ vaultUri, credential: runtime.auth.tokenCredential() });
            await waitUntilAccessible(() => provider.check());
          }),
      });
      const { reused, ...providerConfig } = result;
      runtime.setProviderConfig({
        ...providerConfig,
        ...(budget ? { budget } : {}),
        ...(created ? { createdSubscription: true } : {}),
      });
      return { vaultName: providerConfig.vaultName, vaultUri: providerConfig.vaultUri, reused, createdSubscription: created };
    },
  };
}
