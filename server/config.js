// Local, NON-SECRET configuration: which provider is used and where it lives
// (subscription, vault URI, ...), plus the preferred sign-in method.
// Nothing stored here grants access on its own — access always requires a
// valid Entra ID sign-in that is authorised on the vault.
import fs from 'fs';
import path from 'path';
import { computeConfigDir } from './jsonStore.js';

export const CONFIG_FILENAME = 'config.json';
export const CONFIG_VERSION = 1;

export function resolveConfigDir(override = null) {
  return override || process.env.SECUREVAULT_CONFIG_DIR || computeConfigDir();
}

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

export function writeFileAtomic(filePath, contents) {
  ensureDir(path.dirname(filePath));
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, contents, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // chmod is a no-op / may fail on Windows; ACLs of %LOCALAPPDATA% apply there.
  }
}

export function createConfigStore(configDir) {
  const filePath = path.join(configDir, CONFIG_FILENAME);

  const load = () => {
    try {
      if (!fs.existsSync(filePath)) return { version: CONFIG_VERSION };
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        console.warn('⚠️  config.json has an invalid format; ignoring it.');
        return { version: CONFIG_VERSION };
      }
      return { version: CONFIG_VERSION, ...parsed };
    } catch (error) {
      console.warn('⚠️  Failed to read config.json:', error.message);
      return { version: CONFIG_VERSION };
    }
  };

  const save = (config) => {
    writeFileAtomic(filePath, JSON.stringify({ ...config, version: CONFIG_VERSION }, null, 2));
  };

  const update = (mutator) => {
    const next = mutator(structuredClone(load()));
    save(next);
    return next;
  };

  return { path: filePath, dir: configDir, load, save, update };
}
