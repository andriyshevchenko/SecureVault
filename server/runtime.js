// Wires configuration, Azure sign-in, the secret provider and the vault
// service together. Shared by the dashboard server and the CLI so both
// behave identically.
import { createConfigStore, resolveConfigDir } from './config.js';
import { VaultService } from './vaultService.js';
import { notConfigured } from './errors.js';
import { AzureAuth, ARM_SCOPE } from './providers/azure/auth.js';
import { ArmClient } from './providers/azure/arm.js';
import { createAzureKeyVaultProvider } from './providers/azure/keyVaultProvider.js';

/** Registry of provider factories, keyed by config.provider.kind. */
export const PROVIDER_FACTORIES = {
  'azure-keyvault': (providerConfig, { auth }) =>
    createAzureKeyVaultProvider({
      vaultUri: providerConfig.vaultUri,
      vaultName: providerConfig.vaultName,
      credential: auth.tokenCredential(),
      details: {
        subscriptionId: providerConfig.subscriptionId,
        resourceGroup: providerConfig.resourceGroup,
        location: providerConfig.location,
        tenantId: providerConfig.tenantId,
      },
    }),
};

export class Runtime {
  /**
   * @param {{ configDir?: string, auth?: AzureAuth, providerFactories?: typeof PROVIDER_FACTORIES, cacheTtlMs?: number }} [options]
   */
  constructor({ configDir, auth, providerFactories = PROVIDER_FACTORIES, cacheTtlMs } = {}) {
    this.configStore = createConfigStore(resolveConfigDir(configDir));
    this.auth = auth ?? new AzureAuth({ configStore: this.configStore });
    this.providerFactories = providerFactories;
    this.cacheTtlMs = cacheTtlMs;
    this.service = null;
    this.providerKey = null;
  }

  async init() {
    await this.auth.init?.();
    return this;
  }

  config() {
    return this.configStore.load();
  }

  isConfigured() {
    const p = this.config().provider;
    return Boolean(p && this.providerFactories[p.kind]);
  }

  /** The vault service for the configured provider; throws NOT_CONFIGURED otherwise. */
  getService() {
    const providerConfig = this.config().provider;
    if (!providerConfig || !this.providerFactories[providerConfig.kind]) throw notConfigured();
    const key = JSON.stringify(providerConfig);
    if (!this.service || this.providerKey !== key) {
      const provider = this.providerFactories[providerConfig.kind](providerConfig, { auth: this.auth });
      this.service = new VaultService(provider, this.cacheTtlMs !== undefined ? { cacheTtlMs: this.cacheTtlMs } : {});
      this.providerKey = key;
    }
    return this.service;
  }

  arm() {
    return new ArmClient({ getToken: (scope, opts) => this.auth.getAccessToken(scope ?? ARM_SCOPE, opts ?? {}) });
  }

  setProviderConfig(providerConfig) {
    this.configStore.update((c) => ({ ...c, provider: providerConfig }));
    this.service = null;
    this.auth.reset?.();
  }

  /** Forgets the vault locally. Nothing in Azure is deleted. */
  disconnect() {
    this.configStore.update((c) => {
      const rest = { ...c };
      delete rest.provider;
      return rest;
    });
    this.service = null;
  }

  recordMigration(summary) {
    this.configStore.update((c) => ({ ...c, migration: { ...c.migration, lastRun: { ...summary, completedAt: Date.now() } } }));
  }
}

export async function createRuntime(options) {
  return new Runtime(options).init();
}
