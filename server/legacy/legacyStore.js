// Read/cleanup access to the pre-3.0 local storage:
//   * secret values in the OS keychain (keytar, service "SecureVault")
//   * metadata.json and profiles.json in the user config directory
// Used only by the one-time migration into a secret provider.
//
// Unlike the 2.x loader, reading is strict: a file that exists but cannot be
// read or parsed is an error, never "empty" — otherwise the migration would
// treat the user's data as absent and clean it up.
import fs from 'fs';
import path from 'path';
import { AppError } from '../errors.js';
import { writeFileAtomic } from '../config.js';

export const LEGACY_KEYCHAIN_SERVICE = 'SecureVault';
export const LEGACY_FILES = Object.freeze({ metadata: 'metadata.json', profiles: 'profiles.json' });

let keytarPromise = null;
async function defaultKeytarLoader() {
  if (!keytarPromise) {
    keytarPromise = import('keytar').then((m) => m.default ?? m);
    keytarPromise.catch(() => {
      keytarPromise = null; // allow a later retry
    });
  }
  return keytarPromise;
}

export const LEGACY_UNREADABLE = 'LEGACY_UNREADABLE';
export const KEYCHAIN_UNAVAILABLE = 'KEYCHAIN_UNAVAILABLE';

function readArrayStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw new AppError(LEGACY_UNREADABLE, `Could not read ${path.basename(filePath)} (${err.code ?? err.message}). Nothing was migrated or deleted.`, 500);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new AppError(
      LEGACY_UNREADABLE,
      `${path.basename(filePath)} is damaged and could not be parsed, so nothing was migrated or deleted. Its location: ${filePath}`,
      500
    );
  }
  if (!Array.isArray(parsed)) {
    throw new AppError(LEGACY_UNREADABLE, `${path.basename(filePath)} has an unexpected format, so nothing was migrated or deleted.`, 500);
  }
  return parsed;
}

export function createLegacyStore({ configDir, keytarLoader = defaultKeytarLoader }) {
  const metadataPath = path.join(configDir, LEGACY_FILES.metadata);
  const profilesPath = path.join(configDir, LEGACY_FILES.profiles);

  async function keytar() {
    try {
      return await keytarLoader();
    } catch {
      throw new AppError(
        KEYCHAIN_UNAVAILABLE,
        'Your old secrets are in the OS keychain, but the keychain module did not install on this computer. ' +
          'Reinstall SecureVault (npm install -g @mcborov01/securevault) and try again — nothing was migrated or deleted.',
        500
      );
    }
  }

  return {
    paths: () => ({ metadata: metadataPath, profiles: profilesPath }),

    hasFiles() {
      return fs.existsSync(metadataPath) || fs.existsSync(profilesPath);
    },

    loadSecrets() {
      return readArrayStrict(metadataPath).filter((m) => m && typeof m.id === 'string' && m.id !== '');
    },

    loadProfiles() {
      return readArrayStrict(profilesPath).filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string');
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

    /** Rewrites the legacy files keeping only what is left; deletes a file when nothing is left. */
    writeRemaining({ secrets, profiles }) {
      const apply = (list, filePath) => {
        if (list.length === 0) fs.rmSync(filePath, { force: true });
        else writeFileAtomic(filePath, JSON.stringify(list, null, 2));
      };
      apply(secrets, metadataPath);
      apply(profiles, profilesPath);
    },
  };
}
