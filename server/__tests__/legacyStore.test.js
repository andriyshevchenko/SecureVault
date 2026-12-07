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

  it.each([
    ['truncated JSON', '[{"id": "x", "title": "Str'],
    ['not an array', '{"id": "x"}'],
  ])('refuses to migrate a damaged metadata.json (%s) and leaves every file and keychain entry alone', async (_label, contents) => {
    fs.writeFileSync(path.join(dir, 'metadata.json'), contents);
    const keytar = fakeKeytar({ [ID]: 'sk_live_1234567890' });
    const legacy = createLegacyStore({ configDir: dir, keytarLoader: async () => keytar });

    expect(inspectLegacy(legacy)).toEqual(expect.objectContaining({ found: true, error: expect.stringContaining('metadata.json') }));
    const service = new VaultService(createMemoryProvider(), { cacheTtlMs: 0 });
    await expect(migrateLegacy({ legacy, service, deleteLocal: true })).rejects.toMatchObject({ code: 'LEGACY_UNREADABLE' });

    expect(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8')).toBe(contents);
    expect(fs.existsSync(path.join(dir, 'profiles.json'))).toBe(true);
    expect(keytar.calls.filter(([op]) => op === 'delete')).toEqual([]);
    expect(await service.listProfiles()).toEqual([]);
  });

  it('treats missing files as "nothing to migrate"', () => {
    const empty = tempDir();
    const legacy = createLegacyStore({ configDir: empty, keytarLoader: async () => fakeKeytar({}) });
    expect(inspectLegacy(legacy)).toEqual(expect.objectContaining({ found: false, secrets: 0, profiles: 0 }));
  });

  it('explains how to fix a keychain module that did not install', async () => {
    const legacy = createLegacyStore({
      configDir: dir,
      keytarLoader: async () => {
        throw new Error('Cannot find module keytar.node');
      },
    });
    await expect(legacy.probeKeychain()).rejects.toMatchObject({
      code: 'KEYCHAIN_UNAVAILABLE',
      message: expect.stringContaining('Reinstall SecureVault'),
    });
  });
});
