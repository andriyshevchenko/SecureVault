// Shared test fixtures.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createMemoryProvider } from '../providers/memoryProvider.js';
import { Runtime } from '../runtime.js';
import { authRequired } from '../errors.js';

export function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'securevault-test-'));
}

/** A fake AzureAuth with controllable sign-in state. */
export function createFakeAuth({ signedIn = true } = {}) {
  const auth = {
    signedIn,
    persistence: { available: true },
    pending: null,
    started: [],
    async init() {},
    async status() {
      return {
        method: 'browser',
        tenantId: 'organizations',
        signedIn: auth.signedIn,
        account: auth.signedIn ? { username: 'user@example.com', tenantId: 'tid' } : null,
        pending: auth.pending,
        lastError: null,
        persistence: auth.persistence,
      };
    },
    startLogin(opts) {
      auth.started.push(opts);
      auth.pending = { method: opts.method, deviceCode: null, startedAt: 1 };
    },
    cancelLogin() {
      auth.pending = null;
    },
    logout() {
      auth.signedIn = false;
    },
    reset() {},
    tokenCredential() {
      return {
        getToken: async () => {
          if (!auth.signedIn) throw authRequired();
          return { token: 'x.e30.y', expiresOnTimestamp: Date.now() + 3600_000 };
        },
      };
    },
    async getAccessToken() {
      if (!auth.signedIn) throw authRequired();
      return { token: 'x.e30.y', claims: { oid: 'oid-1' } };
    },
  };
  return auth;
}

/** A Runtime wired to an in-memory provider (configured) for HTTP tests. */
export function createTestRuntime({ configured = true, signedIn = true } = {}) {
  const dir = tempDir();
  const provider = createMemoryProvider();
  const auth = createFakeAuth({ signedIn });
  const runtime = new Runtime({
    configDir: dir,
    auth,
    cacheTtlMs: 0,
    providerFactories: { memory: () => provider },
  });
  if (configured) runtime.setProviderConfig({ kind: 'memory', vaultName: 'test-vault', vaultUri: 'https://test-vault.vault.azure.net/' });
  return { runtime, provider, auth, dir };
}

/** A fake legacy (pre-3.0) store backed by plain objects. */
export function createFakeLegacy({ secrets = [], profiles = [], values = {}, keychainBroken = false } = {}) {
  const state = { secrets: [...secrets], profiles: [...profiles], values: { ...values }, deleted: [] };
  return {
    state,
    paths: () => ({ metadata: '/tmp/metadata.json', profiles: '/tmp/profiles.json' }),
    hasFiles: () => state.secrets.length > 0 || state.profiles.length > 0,
    loadSecrets: () => state.secrets.map((s) => ({ ...s })),
    loadProfiles: () => state.profiles.map((p) => ({ ...p, mappings: p.mappings.map((m) => ({ ...m })) })),
    async probeKeychain() {
      if (keychainBroken) throw new Error('keychain locked');
    },
    async getValue(id) {
      if (keychainBroken) throw new Error('keychain locked');
      return Object.prototype.hasOwnProperty.call(state.values, id) ? state.values[id] : null;
    },
    async deleteValue(id) {
      state.deleted.push(id);
      delete state.values[id];
      return true;
    },
    writeRemaining({ secrets: s, profiles: p }) {
      state.secrets = s;
      state.profiles = p;
    },
  };
}
