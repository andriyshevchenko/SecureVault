// Azure Key Vault implementation of the secret-provider contract.
//
// Layout inside the vault (Key Vault names allow only [0-9a-zA-Z-]):
//   svv-<id>  secret value                (what `securevault run` injects)
//   svm-<id>  secret metadata, JSON       (title, category, notes, preview, timestamps)
//   svp-<id>  profile, JSON               (name + env-var → secret-id mappings)
//
// Metadata is stored INSIDE secret values, not in Key Vault tags: tags are
// readable by anyone with the "Key Vault Reader" role, secret values are not.
// Tags only carry a non-sensitive marker of the object kind.
import { SecretClient } from '@azure/keyvault-secrets';
import { mapAzureError } from './errors.js';
import { conflict, validation } from '../../errors.js';

const PREFIX = Object.freeze({ value: 'svv-', 'secret-meta': 'svm-', profile: 'svp-' });
const DOC_CONTENT_TYPE = 'application/vnd.securevault+json';
const MANAGED_TAG = { 'managed-by': 'securevault' };
const READ_CONCURRENCY = 8;

// Key Vault object names are case-insensitive; VaultService only allows
// lowercase ids, and this guard keeps two ids from aliasing one object.
function assertId(id) {
  if (typeof id !== 'string' || !/^[a-z0-9-]{1,64}$/.test(id)) throw validation('Invalid object id');
  return id;
}

function prefixFor(kind) {
  const p = PREFIX[kind];
  if (!p) throw new TypeError(`Unknown collection: ${kind}`);
  return p;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * @param {{ vaultUri: string, vaultName?: string, credential?: import('@azure/core-auth').TokenCredential, client?: object, details?: Record<string,string> }} options
 */
export function createAzureKeyVaultProvider({ vaultUri, vaultName, credential, client, details = {} }) {
  if (!client) {
    if (!vaultUri || !credential) throw new TypeError('vaultUri and credential are required');
    client = new SecretClient(vaultUri, credential);
  }

  const wrap = async (action, fn) => {
    try {
      return await fn();
    } catch (err) {
      throw mapAzureError(err, action);
    }
  };

  async function getRaw(name) {
    try {
      const secret = await client.getSecret(name);
      return secret.value ?? null;
    } catch (err) {
      if ((err?.statusCode ?? err?.status) === 404) return null;
      throw err;
    }
  }

  // Key Vault soft-delete keeps deleted names reserved for the retention
  // period. We never recover such objects automatically — that could bring a
  // deleted (possibly revoked) secret back to life. SecureVault always uses
  // fresh random ids, so this only happens to API clients reusing an id.
  async function setRaw(name, value, options) {
    try {
      await client.setSecret(name, value, options);
    } catch (err) {
      if ((err?.statusCode ?? err?.status) === 409) {
        throw conflict('This id belonged to a recently deleted item and is still reserved by Key Vault. Use a new id.');
      }
      throw err;
    }
  }

  async function deleteRaw(name) {
    try {
      // Starts the (soft) delete. Completion is not awaited: the object is
      // immediately invisible to reads, and we never purge — Key Vault's
      // retention + purge protection is the safety net against mistakes.
      await client.beginDeleteSecret(name);
    } catch (err) {
      if ((err?.statusCode ?? err?.status) === 404) return;
      throw err;
    }
  }

  async function listNames(prefix) {
    const names = [];
    for await (const props of client.listPropertiesOfSecrets()) {
      if (props.name?.startsWith(prefix) && props.enabled !== false) names.push(props.name);
    }
    return names;
  }

  return {
    describe() {
      return {
        kind: 'azure-keyvault',
        displayName: 'Azure Key Vault',
        details: { vaultName: vaultName ?? new URL(vaultUri ?? 'https://unknown').hostname.split('.')[0], vaultUri, ...details },
      };
    },

    async check() {
      await wrap('connecting to Key Vault', async () => {
        const page = client.listPropertiesOfSecrets().byPage({ maxPageSize: 1 });
        await page.next();
      });
    },

    async listDocuments(collection) {
      const prefix = prefixFor(collection);
      return wrap('reading from Key Vault', async () => {
        const names = await listNames(prefix);
        const docs = await mapLimit(names, READ_CONCURRENCY, async (name) => {
          const raw = await getRaw(name);
          if (raw === null) return null;
          try {
            return { id: name.slice(prefix.length), data: JSON.parse(raw) };
          } catch {
            console.warn(`⚠️  Skipping unreadable document ${name} in Key Vault`);
            return null;
          }
        });
        return docs.filter(Boolean);
      });
    },

    async getDocument(collection, id) {
      const name = prefixFor(collection) + assertId(id);
      return wrap('reading from Key Vault', async () => {
        const raw = await getRaw(name);
        if (raw === null) return null;
        try {
          return JSON.parse(raw);
        } catch {
          return null;
        }
      });
    },

    async putDocument(collection, id, data) {
      const name = prefixFor(collection) + assertId(id);
      await wrap('writing to Key Vault', () =>
        setRaw(name, JSON.stringify(data), { contentType: DOC_CONTENT_TYPE, tags: { ...MANAGED_TAG, 'sv-kind': collection } })
      );
    },

    async deleteDocument(collection, id) {
      await wrap('deleting from Key Vault', () => deleteRaw(prefixFor(collection) + assertId(id)));
    },

    async setSecretValue(id, value) {
      await wrap('writing to Key Vault', () => setRaw(PREFIX.value + assertId(id), value, { tags: { ...MANAGED_TAG, 'sv-kind': 'value' } }));
    },

    async getSecretValue(id) {
      return wrap('reading from Key Vault', () => getRaw(PREFIX.value + assertId(id)));
    },

    async deleteSecretValue(id) {
      await wrap('deleting from Key Vault', () => deleteRaw(PREFIX.value + assertId(id)));
    },
  };
}
