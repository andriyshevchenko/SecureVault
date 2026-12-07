import { createAzureKeyVaultProvider } from '../providers/azure/keyVaultProvider.js';
import { VaultService } from '../vaultService.js';

const ID = '11111111-1111-4111-8111-111111111111';

class RestError extends Error {
  constructor(statusCode, message, code) {
    super(message);
    this.name = 'RestError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

/** Emulates the parts of SecretClient we use, including soft delete. */
function createFakeSecretClient() {
  const live = new Map();
  const deleted = new Map();
  const calls = [];
  return {
    live,
    deleted,
    calls,
    async setSecret(name, value, options = {}) {
      calls.push(['set', name, options]);
      if (deleted.has(name)) throw new RestError(409, `Secret ${name} is currently in a deleted but recoverable state`, 'Conflict');
      live.set(name, { value, tags: options.tags, contentType: options.contentType, enabled: true });
      return { name, value };
    },
    async getSecret(name) {
      if (!live.has(name)) throw new RestError(404, 'not found', 'SecretNotFound');
      return { name, value: live.get(name).value };
    },
    listPropertiesOfSecrets() {
      const items = [...live.entries()].map(([name, s]) => ({ name, enabled: s.enabled, tags: s.tags }));
      return {
        async *[Symbol.asyncIterator]() {
          yield* items;
        },
        byPage: () => ({ next: async () => ({ value: items.slice(0, 1), done: false }) }),
      };
    },
    async beginDeleteSecret(name) {
      if (!live.has(name)) throw new RestError(404, 'not found');
      deleted.set(name, live.get(name));
      live.delete(name);
      return { pollUntilDone: async () => {} };
    },
    async beginRecoverDeletedSecret(name) {
      live.set(name, deleted.get(name));
      deleted.delete(name);
      return { pollUntilDone: async () => {} };
    },
  };
}

describe('Azure Key Vault provider', () => {
  let client;
  let provider;

  beforeEach(() => {
    client = createFakeSecretClient();
    provider = createAzureKeyVaultProvider({ client, vaultUri: 'https://securevault-test.vault.azure.net/' });
  });

  it('stores values and JSON documents under separate prefixes with non-sensitive tags', async () => {
    await provider.setSecretValue(ID, 'value-1');
    await provider.putDocument('secret-meta', ID, { title: 'Secret title', notes: 'private note' });
    await provider.putDocument('profile', 'p1', { name: 'dev', mappings: [] });

    expect(client.live.get(`svv-${ID}`).value).toBe('value-1');
    const meta = client.live.get(`svm-${ID}`);
    expect(JSON.parse(meta.value)).toEqual({ title: 'Secret title', notes: 'private note' });
    // Metadata must not leak into tags (readable with the Key Vault Reader role).
    expect(JSON.stringify(meta.tags)).not.toContain('Secret title');
    expect(meta.tags).toEqual({ 'managed-by': 'securevault', 'sv-kind': 'secret-meta' });

    expect(await provider.listDocuments('secret-meta')).toEqual([{ id: ID, data: { title: 'Secret title', notes: 'private note' } }]);
    expect(await provider.listDocuments('profile')).toEqual([{ id: 'p1', data: { name: 'dev', mappings: [] } }]);
  });

  it('returns null for missing values and treats deletes as idempotent', async () => {
    expect(await provider.getSecretValue('missing')).toBeNull();
    await expect(provider.deleteSecretValue('missing')).resolves.toBeUndefined();
  });

  it('recovers a soft-deleted name before writing to it again', async () => {
    await provider.setSecretValue(ID, 'old');
    await provider.deleteSecretValue(ID);
    expect(client.deleted.has(`svv-${ID}`)).toBe(true);
    await provider.setSecretValue(ID, 'new');
    expect(client.live.get(`svv-${ID}`).value).toBe('new');
  });

  it('skips unreadable documents instead of failing the whole listing', async () => {
    client.live.set('svm-broken', { value: '{not json', enabled: true });
    await provider.putDocument('secret-meta', ID, { title: 'ok' });
    const docs = await provider.listDocuments('secret-meta');
    expect(docs.map((d) => d.id)).toEqual([ID]);
  });

  it('maps 403 to FORBIDDEN and auth failures to AUTH_REQUIRED', async () => {
    client.getSecret = async () => {
      throw new RestError(403, 'Forbidden by RBAC');
    };
    await expect(provider.getSecretValue(ID)).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    client.getSecret = async () => {
      const e = new Error('silent auth failed');
      e.name = 'AuthenticationRequiredError';
      throw e;
    };
    await expect(provider.getSecretValue(ID)).rejects.toMatchObject({ code: 'AUTH_REQUIRED', status: 401 });
  });

  it('never puts secret material in error messages', async () => {
    client.setSecret = async () => {
      throw new RestError(500, 'internal error echoing value super-secret-value', 'InternalError');
    };
    const err = await provider.setSecretValue(ID, 'super-secret-value').catch((e) => e);
    expect(err.code).toBe('PROVIDER_ERROR');
    expect(err.message).not.toContain('super-secret-value');
  });

  it('works end-to-end under VaultService', async () => {
    const service = new VaultService(provider, { cacheTtlMs: 0 });
    await service.createSecret({ id: ID, title: 'T', value: 'v-123', category: 'token' });
    await service.createProfile({ id: 'p1', name: 'dev', mappings: [{ envVar: 'TOKEN', secretId: ID }] });
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ TOKEN: 'v-123' });
    await service.deleteSecret(ID);
    expect(await service.listSecrets()).toEqual([]);
  });
});
