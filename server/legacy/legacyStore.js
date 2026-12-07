// Read/cleanup access to the pre-3.0 local storage:
//   * secret values in the OS keychain (keytar, service "SecureVault")
//   * metadata.json and profiles.json in the user config directory
// Used only by the one-time migration into a secret provider.
import fs from 'fs';
import { createJsonStore } from '../jsonStore.js';

export const LEGACY_KEYCHAIN_SERVICE = 'SecureVault';

let keytarPromise = null;
async function defaultKeytarLoader() {
  if (!keytarPromise) {
    keytarPromise = import('keytar').then((m) => m.default ?? m);
  }
  return keytarPromise;
}

export function createLegacyStore({ configDir, keytarLoader = defaultKeytarLoader }) {
  const metadataStore = createJsonStore('metadata.json');
  const profilesStore = createJsonStore('profiles.json');
  const metadataPath = () => metadataStore.getPath(configDir);
  const profilesPath = () => profilesStore.getPath(configDir);

  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  };

  async function keytar() {
    try {
      return await keytarLoader();
    } catch (err) {
      const e = new Error(`The OS keychain module could not be loaded: ${err.message}`);
      e.code = 'KEYCHAIN_UNAVAILABLE';
      throw e;
    }
  }

  return {
    paths: () => ({ metadata: metadataPath(), profiles: profilesPath() }),

    hasFiles() {
      return exists(metadataPath()) || exists(profilesPath());
    },

    loadSecrets() {
      return metadataStore.load(configDir).filter((m) => m && typeof m.id === 'string');
    },

    loadProfiles() {
      return profilesStore.load(configDir).filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string');
    },

    async probeKeychain() {
      const kt = await keytar();
      // Harmless read of a nonexistent entry: throws only on real failures.
      await kt.getPassword(LEGACY_KEYCHAIN_SERVICE, '__securevault_migration_probe__');
    },

    async getValue(id) {
      const kt = await keytar();
      return kt.getPassword(LEGACY_KEYCHAIN_SERVICE, id);
    },

    async deleteValue(id) {
      const kt = await keytar();
      return kt.deletePassword(LEGACY_KEYCHAIN_SERVICE, id);
    },

    /** Rewrites the legacy files keeping only `remaining*`; deletes a file when nothing is left. */
    writeRemaining({ secrets, profiles }) {
      const apply = (store, list, filePath) => {
        if (list.length === 0) {
          fs.rmSync(filePath, { force: true });
        } else {
          store.save(list, configDir);
        }
      };
      apply(metadataStore, secrets, metadataPath());
      apply(profilesStore, profiles, profilesPath());
    },
  };
}
