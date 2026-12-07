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
//                      * tagged managed-by=securevault and securevault-owner=<your
//                        object id>, so a second computer signed in as YOU reuses
//                        it — a vault created by someone else is never picked up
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

const ROLE_PERMISSION_MESSAGE =
  'Your account cannot grant itself access to a vault in this subscription. You need the "Owner", "User Access Administrator" ' +
  'or "Role Based Access Control Administrator" role on the subscription (whoever created the subscription has "Owner"). ' +
  'Nothing was created.';
export const MANAGED_TAG = Object.freeze({ 'managed-by': 'securevault' });
export const OWNER_TAG = 'securevault-owner';

export const REQUIRED_ACTIONS = Object.freeze({
  createResourceGroup: 'Microsoft.Resources/subscriptions/resourceGroups/write',
  createVault: 'Microsoft.KeyVault/vaults/write',
  assignRole: 'Microsoft.Authorization/roleAssignments/write',
});

const PRINCIPAL_ID = /^[0-9a-fA-F-]{36}$/;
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

/**
 * Finds a vault that SecureVault created earlier for THIS user (e.g. on
 * another computer). Vaults tagged for other users are ignored.
 */
export async function findOwnVault(arm, { subscriptionId, tenantId, principalId }) {
  const resources = await arm.list(`/subscriptions/${subscriptionId}/resources`, {
    apiVersion: API.resources,
    tenantId,
    query: { $filter: `tagName eq '${OWNER_TAG}' and tagValue eq '${principalId}'` },
  });
  const vaults = resources
    .filter((r) => r.type?.toLowerCase() === 'microsoft.keyvault/vaults' && r.tags?.['managed-by'] === 'securevault')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (vaults.length === 0) return { vault: null, count: 0 };
  const { body } = await arm.request('GET', vaults[0].id, { apiVersion: API.keyVault, tenantId });
  return { vault: body, count: vaults.length };
}

/** Matches an action against Azure RBAC action patterns (with * wildcards). */
export function actionMatches(pattern, action) {
  const re = new RegExp('^' + pattern.split('*').map((p) => p.replace(/[.+?^${}()|[\]\\/]/g, '\\$&')).join('.*') + '$', 'i');
  return re.test(action);
}

/** The control-plane actions (from `required`) the signed-in user may NOT perform at subscription scope. */
export async function missingPermissions(arm, { subscriptionId, tenantId, required }) {
  const permissions = await arm.list(`/subscriptions/${subscriptionId}/providers/Microsoft.Authorization/permissions`, {
    apiVersion: API.authorization,
    tenantId,
  });
  return required.filter(
    (action) =>
      !permissions.some(
        (p) => (p.actions ?? []).some((a) => actionMatches(a, action)) && !(p.notActions ?? []).some((n) => actionMatches(n, action))
      )
  );
}

function assertUsableVault(vault) {
  const props = vault.properties ?? {};
  if (props.enableRbacAuthorization !== true) {
    throw new AppError(ErrorCodes.VALIDATION, `Your existing vault ${vault.name} is not using Azure RBAC, so SecureVault cannot use it. Turn on "Azure role-based access control" in its Access configuration, or delete it.`, 400);
  }
  if (props.publicNetworkAccess === 'Disabled' || props.networkAcls?.defaultAction === 'Deny') {
    throw new AppError(ErrorCodes.VALIDATION, `Your existing vault ${vault.name} blocks access from this computer (firewall / public network access). Allow access in its Networking settings and try again.`, 400);
  }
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

async function createVault(arm, { subscriptionId, tenantId, resourceGroup, location, name, principalId, sleep }) {
  const id = `/subscriptions/${subscriptionId}/resourceGroups/${resourceGroup}/providers/Microsoft.KeyVault/vaults/${name}`;
  await arm.request('PUT', id, {
    apiVersion: API.keyVault,
    tenantId,
    body: {
      location,
      tags: { ...MANAGED_TAG, [OWNER_TAG]: principalId },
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

async function hasVaultRole(arm, { vaultId, tenantId, principalId }) {
  const existing = await arm.list(`${vaultId}/providers/Microsoft.Authorization/roleAssignments`, {
    apiVersion: API.authorization,
    tenantId,
    query: { $filter: `assignedTo('${principalId}')` },
  });
  const sufficient = new Set([ROLES.secretsOfficer, ROLES.administrator]);
  return existing.some((a) => sufficient.has(a.properties?.roleDefinitionId?.split('/').pop()));
}

async function ensureRoleAssignment(arm, { vaultId, subscriptionId, tenantId, principalId, principalType }) {
  if (await hasVaultRole(arm, { vaultId, tenantId, principalId })) return false;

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
        ROLE_PERMISSION_MESSAGE,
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
  if (!PRINCIPAL_ID.test(principal?.id ?? '')) throw validation('Could not determine your Azure account id');

  let current = 'prepare the subscription';
  try {
    let s = step('provider', 'Preparing the subscription (Microsoft.KeyVault)');
    const registered = await ensureProviderRegistered(arm, { subscriptionId, tenantId, sleep });
    s.done(registered ? 'Registered' : 'Already registered');

    current = 'look for your existing SecureVault vault';
    s = step('discover', 'Looking for your existing SecureVault vault');
    let { vault, count } = await findOwnVault(arm, { subscriptionId, tenantId, principalId: principal.id });
    const reused = Boolean(vault);
    if (vault) assertUsableVault(vault);
    s.done(reused ? `Found ${vault.name}${count > 1 ? ` (${count} found, using the first)` : ''} — reusing it` : 'None found — creating a new one');

    // Check permissions BEFORE creating anything: a purge-protected vault that
    // the user cannot grant themselves access to would be useless and would
    // keep its name reserved for 90 days.
    current = 'check your permissions';
    s = step('permissions', 'Checking your permissions in the subscription');
    const required = reused ? [REQUIRED_ACTIONS.assignRole] : Object.values(REQUIRED_ACTIONS);
    const missing = await missingPermissions(arm, { subscriptionId, tenantId, required });
    if (missing.includes(REQUIRED_ACTIONS.assignRole)) {
      const hasRole = reused && (await hasVaultRole(arm, { vaultId: vault.id, tenantId, principalId: principal.id }));
      if (!hasRole) throw new AppError(ErrorCodes.FORBIDDEN, ROLE_PERMISSION_MESSAGE, 403);
    }
    if (missing.includes(REQUIRED_ACTIONS.createVault) || missing.includes(REQUIRED_ACTIONS.createResourceGroup)) {
      throw new AppError(
        ErrorCodes.FORBIDDEN,
        'Your account cannot create resources in this subscription. You need the "Owner" or "Contributor" role on it. Nothing was created.',
        403
      );
    }
    s.done();

    if (!vault) {
      if (!LOCATION.test(location)) throw validation('Choose an Azure region');
      current = 'create the resource group';
      s = step('resource-group', `Preparing resource group ${resourceGroup}`);
      const rgPath = `/subscriptions/${subscriptionId}/resourcegroups/${resourceGroup}`;
      let rgExists = true;
      try {
        await arm.request('GET', rgPath, { apiVersion: API.resources, tenantId });
      } catch (err) {
        if (!(err instanceof ArmError && err.statusCode === 404)) throw err;
        rgExists = false;
      }
      // An existing group is used as-is: a PUT would replace its tags (and
      // fail if it lives in another region).
      if (!rgExists) {
        await arm.request('PUT', rgPath, { apiVersion: API.resources, tenantId, body: { location, tags: { ...MANAGED_TAG } } });
      }
      s.done(rgExists ? 'Using the existing group' : 'Created');

      current = 'create the Key Vault';
      s = step('vault', 'Creating Key Vault (RBAC, soft delete, purge protection)');
      const name = await pickVaultName(arm, { subscriptionId, tenantId });
      vault = await createVault(arm, { subscriptionId, tenantId, resourceGroup, location, name, principalId: principal.id, sleep });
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
