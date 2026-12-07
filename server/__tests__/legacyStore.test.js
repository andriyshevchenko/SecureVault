import fs from 'fs';
import path from 'path';
import { createLegacyStore, LEGACY_KEYCHAIN_SERVICE } from '../legacy/legacyStore.js';
import { inspectLegacy, migrateLegacy } from '../migration.js';
import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService } from '../vaultService.js';
import { tempDir } from './helpers.js';

const ID = '11111111-1111-4111-8111-111111111111';

function fakeKeytar(values) {
  const calls = [];
  return {
    calls,
    async getPassword(service, account) {
      calls.push(['get', service, account]);
      return values[account] ?? null;
    },
    async deletePassword(service, account) {
      calls.push(['delete', service, account]);
      delete values[account];
      return true;
    },
  };
}

describe('legacy (2.x) store on disk', () => {
  let dir;
  beforeEach(() => {
    dir = tempDir();
    // Exactly what SecureVault 2.x wrote.
    fs.writeFileSync(
      path.join(dir, 'metadata.json'),
      JSON.stringify([{ id: ID, title: 'Stripe key', category: 'api-key', notes: '', preview: 'sk_l', createdAt: 1, updatedAt: 2 }])
    );
    fs.writeFileSync(path.join(dir, 'profiles.json'), JSON.stringify([{ id: 'p', name: 'dev', mappings: [{ envVar: 'STRIPE', secretId: ID }] }]));
  });

  it('is detected, migrated from the keychain service "SecureVault" and fully cleaned up', async () => {
    const keytar = fakeKeytar({ [ID]: 'sk_live_1234567890' });
    const legacy = createLegacyStore({ configDir: dir, keytarLoader: async () => keytar });
    expect(inspectLegacy(legacy)).toEqual(expect.objectContaining({ found: true, secrets: 1, profiles: 1 }));

    const service = new VaultService(createMemoryProvider(), { cacheTtlMs: 0 });
    const report = await migrateLegacy({ legacy, service, deleteLocal: true });

    expect(report.secrets.migrated).toBe(1);
    expect(keytar.calls).toContainEqual(['get', LEGACY_KEYCHAIN_SERVICE, ID]);
    expect(keytar.calls).toContainEqual(['delete', LEGACY_KEYCHAIN_SERVICE, ID]);
    expect(fs.existsSync(path.join(dir, 'metadata.json'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'profiles.json'))).toBe(false);
    expect(inspectLegacy(legacy).found).toBe(false);
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ STRIPE: 'sk_live_1234567890' });
  });

  it('reports a clear error when the keychain module cannot be loaded', async () => {
    const legacy = createLegacyStore({
      configDir: dir,
      keytarLoader: async () => {
        throw new Error('Cannot find module keytar.node');
      },
    });
    await expect(legacy.probeKeychain()).rejects.toMatchObject({ code: 'KEYCHAIN_UNAVAILABLE' });
  });
});
