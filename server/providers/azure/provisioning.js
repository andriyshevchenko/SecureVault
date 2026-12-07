// One-click provisioning of everything SecureVault needs in Azure.
// The user brings only a subscription and a sign-in; we create:
//
//   Resource group   securevault-rg (configurable)
//   Key Vault        securevault-<random>, Standard SKU, with security defaults:
//                      * Azure RBAC authorisation (no legacy access policies)
//                      * soft delete, 90-day retention
//                      * purge protection (deleted secrets can be recovered
//                        for 90 days and cannot be destroyed early — protects
//                        against accidental or malicious deletion)
//                      * tagged managed-by=securevault, so a second computer
//                        signing in to the same subscription reuses this vault
//   Role assignment  "Key Vault Secrets Officer" for the signed-in user,
//                    scoped to this vault only (least privilege: data-plane
//                    secret access, no control over the vault itself).
import { randomBytes, randomUUID } from 'crypto';
import { ArmError, mapArmError } from './arm.js';
import { AppError, ErrorCodes, validation } from '../../errors.js';

export const API = Object.freeze({
  subscriptions: '2022-12-01',
  resources: '2021-04-01',
  keyVault: '2023-07-01',
  authorization: '2022-04-01',
});

export const ROLES = Object.freeze({
  secretsOfficer: 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7',
  administrator: '00482a5a-887f-4fb3-b363-3b7fe8e74483',
});

export const DEFAULT_RESOURCE_GROUP = 'securevault-rg';
export const MANAGED_TAG = Object.freeze({ 'managed-by': 'securevault' });

const SUBSCRIPTION_ID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const RG_NAME = /^[-\w._()]{1,89}[-\w_()]$/;
const LOCATION = /^[a-z0-9]{2,40}$/;

const noop = () => {};

/** Lists enabled subscriptions across every tenant the user can reach silently. */
export async function listSubscriptions(arm) {
  let tenants = [];
  try {
    tenants = await arm.list('/tenants', { apiVersion: API.subscriptions });
  } catch (err) {
    throw mapArmError(err, 'list your Azure directories');
  }

  const subscriptions = [];
  const inaccessibleTenants = [];
  await Promise.all(
    tenants.map(async (t) => {
      try {
        const subs = await arm.list('/subscriptions', { apiVersion: API.subscriptions, tenantId: t.tenantId });
        for (const s of subs) {
          if (s.tenantId && s.tenantId !== t.tenantId) continue; // listed again under its own tenant
          subscriptions.push({
            subscriptionId: s.subscriptionId,
            displayName: s.displayName,
            tenantId: s.tenantId ?? t.tenantId,
            tenantName: t.displayName ?? t.defaultDomain ?? t.tenantId,
            state: s.state,
          });
        }
      } catch {
        // Typically MFA / Conditional Access required for that directory.
        inaccessibleTenants.push({ tenantId: t.tenantId, name: t.displayName ?? t.defaultDomain ?? t.tenantId });
      }
    })
  );

  const unique = [...new Map(subscriptions.map((s) => [s.subscriptionId, s])).values()];
  unique.sort((a, b) => (a.state === 'Enabled' ? 0 : 1) - (b.state === 'Enabled' ? 0 : 1) || a.displayName.localeCompare(b.displayName));
  return { subscriptions: unique, inaccessibleTenants };
}

export async function listLocations(arm, { subscriptionId, tenantId }) {
  if (!SUBSCRIPTION_ID.test(subscriptionId ?? '')) throw validation('Invalid subscription id');
  try {
    const locations = await arm.list(`/subscriptions/${subscriptionId}/locations`, { apiVersion: API.subscriptions, tenantId });
    return locations
      .filter((l) => l.metadata?.regionType !== 'Logical')
      .map((l) => ({ name: l.name, displayName: l.displayName, geography: l.metadata?.geographyGroup ?? '' }))
      .sort((a, b) => a.geography.localeCompare(b.geography) || a.displayName.localeCompare(b.displayName));
  } catch (err) {
    throw mapArmError(err, 'list Azure regions');
  }
}

/** Finds a vault created by SecureVault earlier (e.g. on another computer). */
export async function findExistingVault(arm, { subscriptionId, tenantId }) {
  const resources = await arm.list(`/subscriptions/${subscriptionId}/resources`, {
    apiVersion: API.resources,
    tenantId,
    query: { $filter: "tagName eq 'managed-by' and tagValue eq 'securevault'" },
  });
  const vault = resources.find((r) => r.type?.toLowerCase() === 'microsoft.keyvault/vaults');
  if (!vault) return null;
  const { body } = await arm.request('GET', vault.id, { apiVersion: API.keyVault, tenantId });
  return body;
}

async function ensureProviderRegistered(arm, { subscriptionId, tenantId, sleep }) {
  const path = `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault`;
  const { body } = await arm.request('GET', path, { apiVersion: API.resources, tenantId });
  if (body?.registrationState === 'Registered') return false;
  await arm.request('POST', `${path}/register`, { apiVersion: API.resources, tenantId });
  for (let i = 0; i < 60; i++) {
    await sleep(3000);
    const { body: state } = await arm.request('GET', path, { apiVersion: API.resources, tenantId });
    if (state?.registrationState === 'Registered') return true;
  }
  throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Timed out registering the Microsoft.KeyVault resource provider. Try again in a few minutes.', 504);
}

async function pickVaultName(arm, { subscriptionId, tenantId }) {
  for (let i = 0; i < 5; i++) {
    // 'securevault-' + 10 hex chars = 22 chars (Key Vault allows 3-24).
    const name = `securevault-${randomBytes(5).toString('hex')}`;
    const { body } = await arm.request('POST', `/subscriptions/${subscriptionId}/providers/Microsoft.KeyVault/checkNameAvailability`, {
      apiVersion: API.keyVault,
      tenantId,
      body: { name, type: 'Microsoft.KeyVault/vaults' },
    });
    if (body?.nameAvailable) return name;
  }
  throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Could not find a free Key Vault name. Try again.', 502);
}

async function createVault(arm, { subscriptionId, tenantId, resourceGroup, location, name, sleep }) {
  const id = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.KeyVault/vaults/${name}`;
  await arm.request('PUT', id, {
    apiVersion: API.keyVault,
    tenantId,
    body: {
      location,
      tags: { ...MANAGED_TAG },
      properties: {
        tenantId,
        sku: { family: 'A', name: 'standard' },
        enableRbacAuthorization: true,
        enableSoftDelete: true,
        softDeleteRetentionInDays: 90,
        enablePurgeProtection: true,
        enabledForDeployment: false,
        enabledForDiskEncryption: false,
        enabledForTemplateDeployment: false,
        publicNetworkAccess: 'Enabled',
        networkAcls: { bypass: 'None', defaultAction: 'Allow' },
        accessPolicies: [],
      },
    },
  });
  for (let i = 0; i < 100; i++) {
    const { body } = await arm.request('GET', id, { apiVersion: API.keyVault, tenantId });
    const state = body?.properties?.provisioningState;
    if (state === 'Succeeded') return body;
    if (state === 'Failed') throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Azure failed to create the Key Vault.', 502);
    await sleep(3000);
  }
  throw new AppError(ErrorCodes.PROVIDER_ERROR, 'Timed out waiting for the Key Vault to be created.', 504);
}

async function ensureRoleAssignment(arm, { vaultId, subscriptionId, tenantId, principalId, principalType }) {
  const existing = await arm.list(`${vaultId}/providers/Microsoft.Authorization/roleAssignments`, {
    apiVersion: API.authorization,
    tenantId,
    query: { $filter: `assignedTo('${principalId}')` },
  });
  const sufficient = new Set([ROLES.secretsOfficer, ROLES.administrator]);
  if (existing.some((a) => sufficient.has(a.properties?.roleDefinitionId?.split('/').pop()))) return false;

  try {
    await arm.request('PUT', `${vaultId}/providers/Microsoft.Authorization/roleAssignments/${randomUUID()}`, {
      apiVersion: API.authorization,
      tenantId,
      body: {
        properties: {
          roleDefinitionId: `/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/roleDefinitions/${ROLES.secretsOfficer}`,
          principalId,
          principalType,
          description: 'SecureVault: read/write secrets in this vault',
        },
      },
    });
    return true;
  } catch (err) {
    if (err instanceof ArmError && err.code === 'RoleAssignmentExists') return false;
    if (err instanceof ArmError && (err.statusCode === 403 || err.code === 'AuthorizationFailed')) {
      throw new AppError(
        ErrorCodes.FORBIDDEN,
        'Your account cannot grant itself access to the vault. You need the "Owner" or "User Access Administrator" role on the subscription (the subscription creator has it by default).',
        403
      );
    }
    throw err;
  }
}

/**
 * Creates (or reuses) the vault and grants the signed-in user access.
 *
 * @param {import('./arm.js').ArmClient} arm
 * @param {{ subscriptionId: string, tenantId: string, location?: string, resourceGroup?: string,
 *           principal: { id: string, type: 'User'|'ServicePrincipal' },
 *           waitForDataPlane: () => Promise<void>,
 *           step?: (key: string, label: string) => { done: (detail?: string) => void },
 *           sleep?: (ms: number) => Promise<void> }} options
 */
export async function provisionVault(arm, options) {
  const { subscriptionId, tenantId, principal, waitForDataPlane } = options;
  const resourceGroup = (options.resourceGroup ?? '').trim() || DEFAULT_RESOURCE_GROUP;
  const location = (options.location ?? '').trim();
  const step = options.step ?? (() => ({ done: noop }));
  const sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));

  if (!SUBSCRIPTION_ID.test(subscriptionId ?? '')) throw validation('Invalid subscription id');
  if (!SUBSCRIPTION_ID.test(tenantId ?? '')) throw validation('Invalid tenant id');
  if (!RG_NAME.test(resourceGroup)) throw validation('Invalid resource group name');
  if (!principal?.id) throw validation('Could not determine your Azure account id');

  let current = 'prepare the subscription';
  try {
    let s = step('provider', 'Preparing the subscription (Microsoft.KeyVault)');
    const registered = await ensureProviderRegistered(arm, { subscriptionId, tenantId, sleep });
    s.done(registered ? 'Registered' : 'Already registered');

    current = 'look for an existing SecureVault vault';
    s = step('discover', 'Looking for an existing SecureVault vault');
    let vault = await findExistingVault(arm, { subscriptionId, tenantId });
    const reused = Boolean(vault);
    s.done(reused ? `Found ${vault.name} — reusing it` : 'None found — creating a new one');

    if (!vault) {
      if (!LOCATION.test(location)) throw validation('Choose an Azure region');
      current = 'create the resource group';
      s = step('resource-group', `Creating resource group ${resourceGroup}`);
      await arm.request('PUT', `/subscriptions/${subscriptionId}/resourcegroups/${resourceGroup}`, {
        apiVersion: API.resources,
        tenantId,
        body: { location, tags: { ...MANAGED_TAG } },
      });
      s.done();

      current = 'create the Key Vault';
      s = step('vault', 'Creating Key Vault (RBAC, soft delete, purge protection)');
      const name = await pickVaultName(arm, { subscriptionId, tenantId });
      vault = await createVault(arm, { subscriptionId, tenantId, resourceGroup, location, name, sleep });
      s.done(name);
    }

    current = 'grant you access to the vault';
    s = step('role', 'Granting you "Key Vault Secrets Officer" on the vault');
    const assigned = await ensureRoleAssignment(arm, {
      vaultId: vault.id,
      subscriptionId,
      tenantId,
      principalId: principal.id,
      principalType: principal.type,
    });
    s.done(assigned ? 'Assigned' : 'Already assigned');

    current = 'reach the vault';
    s = step('access', 'Waiting for access to take effect (can take a few minutes)');
    await waitForDataPlane(vault.properties.vaultUri);
    s.done();

    const rgFromId = vault.id.split('/')[4];
    return {
      kind: 'azure-keyvault',
      subscriptionId,
      tenantId,
      resourceGroup: rgFromId,
      location: vault.location,
      vaultName: vault.name,
      vaultUri: vault.properties.vaultUri,
      vaultResourceId: vault.id,
      reused,
      provisionedAt: Date.now(),
    };
  } catch (err) {
    throw mapArmError(err, current);
  }
}

/**
 * Polls the data plane until RBAC has propagated (403 → success).
 * @param {() => Promise<void>} check
 */
export async function waitUntilAccessible(check, { timeoutMs = 10 * 60_000, sleep, now = Date.now } = {}) {
  const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const deadline = now() + timeoutMs;
  let delay = 5000;
  for (;;) {
    try {
      await check();
      return;
    } catch (err) {
      const retriable = err?.code === ErrorCodes.FORBIDDEN || err?.code === ErrorCodes.PROVIDER_UNAVAILABLE;
      if (!retriable || now() + delay > deadline) throw err;
      await wait(delay);
      delay = Math.min(delay * 1.5, 30_000);
    }
  }
}
