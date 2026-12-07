// Azure-specific setup operations exposed to the dashboard: listing
// subscriptions/regions and provisioning the vault.
import { ARM_SCOPE } from './providers/azure/auth.js';
import { listSubscriptions, listLocations, provisionVault, waitUntilAccessible } from './providers/azure/provisioning.js';
import { createAzureKeyVaultProvider } from './providers/azure/keyVaultProvider.js';
import { authRequired, validation } from './errors.js';

const GUID = /^[0-9a-fA-F-]{36}$/;

export function createAzureSetup(runtime) {
  return {
    async listSubscriptions() {
      return listSubscriptions(runtime.arm());
    },

    async listLocations({ subscriptionId, tenantId }) {
      if (!GUID.test(tenantId ?? '')) throw validation('Invalid tenant id');
      return listLocations(runtime.arm(), { subscriptionId, tenantId });
    },

    /** Runs inside a job; `step` reports progress to the dashboard. */
    async provision({ subscriptionId, tenantId, location, resourceGroup }, { step }) {
      if (!GUID.test(tenantId ?? '')) throw validation('Invalid tenant id');
      const s = step('account', 'Checking your Azure account');
      // A token for the subscription's tenant gives the user's object id there
      // (it differs from the home tenant for guest accounts).
      const { claims } = await runtime.auth.getAccessToken(ARM_SCOPE, { tenantId });
      if (!claims.oid) throw authRequired();
      const principal = { id: claims.oid, type: claims.idtyp === 'app' ? 'ServicePrincipal' : 'User' };
      s.done(claims.upn || claims.unique_name || claims.email || undefined);

      const result = await provisionVault(runtime.arm(), {
        subscriptionId,
        tenantId,
        location,
        resourceGroup,
        principal,
        step,
        waitForDataPlane: async (vaultUri) => {
          const provider = createAzureKeyVaultProvider({ vaultUri, credential: runtime.auth.tokenCredential() });
          await waitUntilAccessible(() => provider.check());
        },
      });
      const { reused, ...providerConfig } = result;
      runtime.setProviderConfig(providerConfig);
      return { vaultName: providerConfig.vaultName, vaultUri: providerConfig.vaultUri, reused };
    },
  };
}
