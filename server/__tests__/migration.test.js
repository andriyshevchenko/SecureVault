import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService } from '../vaultService.js';
import { migrateLegacy, inspectLegacy } from '../migration.js';
import { createFakeLegacy } from './helpers.js';

const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function setup(legacyOpts) {
  const provider = createMemoryProvider();
  const service = new VaultService(provider, { cacheTtlMs: 0 });
  const legacy = createFakeLegacy(legacyOpts);
  return { provider, service, legacy };
}

const legacyData = () => ({
  secrets: [
    { id: A, title: 'Token A', category: 'token', notes: 'note', createdAt: 100, updatedAt: 200 },
    { id: B, title: 'Password B', category: 'password', createdAt: 300, updatedAt: 400 },
  ],
  profiles: [{ id: 'profile-1', name: 'dev', mappings: [{ envVar: 'A', secretId: A }, { envVar: 'B', secretId: B }] }],
  values: { [A]: 'value-a-123456', [B]: 'value-b' },
});

describe('legacy migration', () => {
  it('inspects legacy data without touching the keychain', () => {
    const { legacy } = setup({ ...legacyData(), keychainBroken: true });
    expect(inspectLegacy(legacy)).toEqual(expect.objectContaining({ found: true, secrets: 2, profiles: 1 }));
  });

  it('copies secrets and profiles, preserves metadata, verifies and removes local copies', async () => {
    const { provider, service, legacy } = setup(legacyData());
    const report = await migrateLegacy({ legacy, service, deleteLocal: true });

    expect(report.secrets).toEqual(expect.objectContaining({ total: 2, migrated: 2, failed: [] }));
    expect(report.profiles).toEqual(expect.objectContaining({ total: 1, migrated: 1, failed: [] }));
    expect(provider._values.get(A)).toBe('value-a-123456');
    const metaA = (await service.listSecrets()).find((s) => s.id === A);
    expect(metaA).toEqual(expect.objectContaining({ title: 'Token A', notes: 'note', createdAt: 100, updatedAt: 200, preview: 'valu' }));
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ A: 'value-a-123456', B: 'value-b' });

    expect(legacy.state.deleted.sort()).toEqual([A, B].sort());
    expect(legacy.state.secrets).toEqual([]);
    expect(legacy.state.profiles).toEqual([]);
    expect(report.localRemaining).toEqual({ secrets: 0, profiles: 0 });
  });

  it('keeps local copies when asked to', async () => {
    const { service, legacy } = setup(legacyData());
    const report = await migrateLegacy({ legacy, service, deleteLocal: false });
    expect(report.localDeleted).toBe(false);
    expect(legacy.state.deleted).toEqual([]);
    expect(legacy.state.secrets).toHaveLength(2);
  });

  it('is idempotent: a second run finds everything already present', async () => {
    const { service, legacy } = setup(legacyData());
    await migrateLegacy({ legacy, service, deleteLocal: false });
    const second = await migrateLegacy({ legacy, service, deleteLocal: false });
    expect(second.secrets).toEqual(expect.objectContaining({ migrated: 0, alreadyPresent: 2 }));
    expect(second.profiles).toEqual(expect.objectContaining({ migrated: 0, alreadyPresent: 1 }));
    expect(await service.listSecrets()).toHaveLength(2);
    expect(await service.listProfiles()).toHaveLength(1);
  });

  it('keeps failed items (and profiles that depend on them) local, and a retry completes them', async () => {
    const data = legacyData();
    delete data.values[B]; // B's value is missing from the keychain
    const { service, legacy } = setup(data);

    const first = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(first.secrets.migrated).toBe(1);
    expect(first.secrets.failed).toEqual([{ title: 'Password B', reason: expect.stringContaining('not found') }]);
    expect(first.profiles.failed).toHaveLength(1);
    // A is verified and removed locally; B and the profile stay.
    expect(legacy.state.deleted).toEqual([A]);
    expect(legacy.state.secrets.map((s) => s.id)).toEqual([B]);
    expect(legacy.state.profiles).toHaveLength(1);

    // The user fixes B and retries: the profile must still resolve A.
    legacy.state.values[B] = 'value-b';
    const second = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(second.secrets.failed).toEqual([]);
    expect(second.profiles.migrated).toBe(1);
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ A: 'value-a-123456', B: 'value-b' });
    expect(legacy.state.secrets).toEqual([]);
    expect(legacy.state.profiles).toEqual([]);
  });

  it('renames a conflicting profile and maps legacy ids that are not valid for the provider', async () => {
    const { service, legacy } = setup({
      secrets: [{ id: 'legacy id with spaces', title: 'Odd', category: 'unknown-category' }],
      profiles: [{ id: 'p2', name: 'dev', mappings: [{ envVar: 'ODD', secretId: 'legacy id with spaces' }] }],
      values: { 'legacy id with spaces': 'odd-value' },
    });
    await service.createProfile({ id: 'existing', name: 'dev', mappings: [] });

    const report = await migrateLegacy({ legacy, service, deleteLocal: false });
    expect(report.profiles.renamed).toEqual([{ from: 'dev', to: 'dev (migrated)' }]);
    const [secret] = await service.listSecrets();
    expect(secret.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(secret.category).toBe('other');
    expect((await service.resolveProfileEnv('dev (migrated)')).env).toEqual({ ODD: 'odd-value' });
  });

  it('aborts before writing anything when the keychain is unavailable', async () => {
    const { provider, service, legacy } = setup({ ...legacyData(), keychainBroken: true });
    await expect(migrateLegacy({ legacy, service, deleteLocal: true })).rejects.toThrow('keychain locked');
    expect(provider._values.size).toBe(0);
    expect(legacy.state.secrets).toHaveLength(2);
  });
});
