import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService, LIMITS } from '../vaultService.js';
import { migrateLegacy, inspectLegacy } from '../migration.js';
import { createFakeLegacy, ids } from './helpers.js';

const A = ids.a;
const B = ids.b;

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

const counts = async (service) => ({ secrets: (await service.listSecrets()).length, profiles: (await service.listProfiles()).length });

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
    const listed = await service.listSecrets();
    const a = listed.find((s) => s.title === 'Token A');
    expect(a).toEqual(expect.objectContaining({ notes: 'note', createdAt: 100, updatedAt: 200, preview: 'valu' }));
    expect(provider._values.get(a.id)).toBe('value-a-123456');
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

  it('is idempotent: repeated runs never duplicate secrets or profiles, even for ids the provider cannot use', async () => {
    const data = legacyData();
    data.secrets.push({ id: 'github_token', title: 'GitHub', category: 'token' });
    data.values.github_token = 'ghp_123456789012';
    data.profiles[0].mappings.push({ envVar: 'GH', secretId: 'github_token' });
    const { service, legacy } = setup(data);

    await migrateLegacy({ legacy, service, deleteLocal: false });
    for (let i = 0; i < 3; i++) {
      const again = await migrateLegacy({ legacy, service, deleteLocal: false });
      expect(again.secrets).toEqual(expect.objectContaining({ migrated: 0, alreadyPresent: 3 }));
      expect(again.profiles).toEqual(expect.objectContaining({ migrated: 0, alreadyPresent: 1, renamed: [] }));
    }
    expect(await counts(service)).toEqual({ secrets: 3, profiles: 1 });
  });

  it('a re-run never re-imports an old value over one the user rotated in the vault', async () => {
    const { service, legacy } = setup(legacyData());
    await migrateLegacy({ legacy, service, deleteLocal: false });
    const a = (await service.listSecrets()).find((s) => s.title === 'Token A');
    await service.updateSecret(a.id, { value: 'rotated-value-999' });

    await migrateLegacy({ legacy, service, deleteLocal: false });
    expect(await counts(service)).toEqual({ secrets: 2, profiles: 1 });
    expect((await service.resolveProfileEnv('dev')).env.A).toBe('rotated-value-999');
  });

  it('keeps failed items (and profiles that depend on them) local, and a retry completes them', async () => {
    const data = legacyData();
    delete data.values[B]; // B's value is missing from the keychain
    const { service, legacy } = setup(data);

    const first = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(first.secrets.migrated).toBe(1);
    expect(first.secrets.failed).toEqual([{ title: 'Password B', reason: expect.stringContaining('not found') }]);
    expect(first.profiles.failed).toHaveLength(1);
    expect(legacy.state.deleted).toEqual([A]);
    expect(legacy.state.secrets.map((s) => s.id)).toEqual([B]);
    expect(legacy.state.profiles).toHaveLength(1);

    legacy.state.values[B] = 'value-b';
    const second = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(second.secrets.failed).toEqual([]);
    expect(second.profiles.migrated).toBe(1);
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ A: 'value-a-123456', B: 'value-b' });
    expect(legacy.state.secrets).toEqual([]);
    expect(legacy.state.profiles).toEqual([]);
  });

  it('recovers when it stopped after removing keychain entries but before rewriting the files', async () => {
    const data = legacyData();
    delete data.values[B];
    const { service, legacy } = setup(data);
    legacy.state.failWrite = true; // e.g. EPERM, or the process was killed
    await expect(migrateLegacy({ legacy, service, deleteLocal: true })).rejects.toThrow('EPERM');
    expect(legacy.state.deleted).toEqual([A]); // A's keychain entry is already gone
    expect(legacy.state.secrets).toHaveLength(2); // but the files still list it

    legacy.state.failWrite = false;
    legacy.state.values[B] = 'value-b';
    const retry = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(retry.secrets.failed).toEqual([]); // A is recognised by its legacy id
    expect(retry.secrets.alreadyPresent).toBe(1);
    expect(retry.profiles.migrated).toBe(1);
    expect((await service.resolveProfileEnv('dev')).env).toEqual({ A: 'value-a-123456', B: 'value-b' });
    expect(legacy.state.secrets).toEqual([]);
  });

  it('migrates keychain entries that a profile used but metadata.json did not list', async () => {
    const { service, legacy } = setup({
      secrets: [],
      profiles: [{ id: 'p', name: 'prod', mappings: [{ envVar: 'STRIPE', secretId: 'orphan-1' }, { envVar: 'DEAD', secretId: 'nowhere' }] }],
      values: { 'orphan-1': 'sk_live_abcdefghij' },
    });
    const report = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(report.secrets.migrated).toBe(1);
    expect(report.profiles.droppedMappings).toEqual([{ profile: 'prod', envVar: 'DEAD' }]);
    expect((await service.resolveProfileEnv('prod')).env).toEqual({ STRIPE: 'sk_live_abcdefghij' });
    expect((await service.listSecrets())[0].title).toBe('STRIPE (from profile prod)');
    expect(legacy.state.deleted).toEqual(['orphan-1']);
  });

  it('merges duplicate entries in metadata.json instead of losing one silently', async () => {
    const data = legacyData();
    data.secrets.push({ ...data.secrets[0], title: 'Token A (dup)' });
    const { service, legacy } = setup(data);
    const report = await migrateLegacy({ legacy, service, deleteLocal: true });
    expect(report.secrets.duplicates).toBe(1);
    expect(report.secrets.failed).toEqual([]);
    expect((await service.listSecrets()).map((s) => s.title).sort()).toEqual(['Password B', 'Token A']);
  });

  it('renames a conflicting profile, truncating long names so the suffix fits', async () => {
    const long = 'p'.repeat(LIMITS.profileNameLength);
    const { service, legacy } = setup({
      secrets: [{ id: A, title: 'T', category: 'unknown-category' }],
      profiles: [
        { id: 'p1', name: 'dev', mappings: [{ envVar: 'X', secretId: A }] },
        { id: 'p2', name: long, mappings: [{ envVar: 'X', secretId: A }] },
      ],
      values: { [A]: 'value-123456789' },
    });
    await service.createProfile({ id: B, name: 'dev', mappings: [] });
    await service.createProfile({ id: ids.c, name: long, mappings: [] });

    const report = await migrateLegacy({ legacy, service, deleteLocal: false });
    expect(report.profiles.failed).toEqual([]);
    expect(report.profiles.renamed.map((r) => r.to)).toEqual(['dev (migrated)', expect.stringMatching(/^p+ \(migrated\)$/)]);
    expect(report.profiles.renamed[1].to.length).toBeLessThanOrEqual(LIMITS.profileNameLength);
    expect((await service.listSecrets())[0].category).toBe('other');
    expect((await service.resolveProfileEnv('dev (migrated)')).env).toEqual({ X: 'value-123456789' });
  });

  it('aborts before writing or deleting anything when the local files are damaged', async () => {
    const { provider, service, legacy } = setup(legacyData());
    legacy.state.unreadable = true;
    await expect(migrateLegacy({ legacy, service, deleteLocal: true })).rejects.toMatchObject({ code: 'LEGACY_UNREADABLE' });
    expect(provider._values.size).toBe(0);
    expect(legacy.state.deleted).toEqual([]);
    expect(inspectLegacy(legacy)).toEqual(expect.objectContaining({ found: true, error: expect.stringContaining('damaged') }));
  });

  it('aborts before writing anything when the keychain is unavailable', async () => {
    const { provider, service, legacy } = setup({ ...legacyData(), keychainBroken: true });
    await expect(migrateLegacy({ legacy, service, deleteLocal: true })).rejects.toThrow('keychain locked');
    expect(provider._values.size).toBe(0);
    expect(legacy.state.secrets).toHaveLength(2);
  });
});
