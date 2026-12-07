import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService, computePreview, LIMITS } from '../vaultService.js';
import { ids } from './helpers.js';

const ID = ids.a;
const ID2 = ids.b;

describe('VaultService', () => {
  let provider;
  let service;

  beforeEach(() => {
    provider = createMemoryProvider();
    service = new VaultService(provider, { cacheTtlMs: 0 });
  });

  const create = (overrides = {}, svc = service) =>
    svc.createSecret({ id: ID, title: '  DB password ', value: 'supersecretvalue', category: 'password', ...overrides });

  describe('secrets', () => {
    it('stores the value and metadata in the provider and never returns the value', async () => {
      const created = await create();
      expect(created).toEqual(expect.objectContaining({ id: ID, title: 'DB password', category: 'password', preview: 'supe' }));
      expect(created).not.toHaveProperty('value');
      expect(provider._values.get(ID)).toBe('supersecretvalue');
      expect(provider._docs.get('secret-meta').get(ID).title).toBe('DB password');

      const listed = await service.listSecrets();
      expect(listed).toHaveLength(1);
      expect(JSON.stringify(listed)).not.toContain('supersecretvalue');
    });

    it('validates input', async () => {
      await expect(create({ category: 'bogus' })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ id: 'bad id!' })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ value: '' })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ title: 'x'.repeat(LIMITS.titleLength + 1) })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ value: 'x'.repeat(LIMITS.valueBytes + 1) })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ notes: 5 })).rejects.toMatchObject({ code: 'VALIDATION' });
      expect(provider._values.size).toBe(0);
    });

    it('rejects uppercase ids (Key Vault names are case-insensitive, so they would alias)', async () => {
      await expect(create({ id: 'API-KEY' })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(create({ id: 'Api-Key' })).rejects.toMatchObject({ code: 'VALIDATION' });
    });

    it('rejects metadata that would exceed the provider document limit', async () => {
      // 10 000 three-byte characters ≈ 30 KB of JSON, over Key Vault's 25 KiB.
      await expect(create({ notes: '€'.repeat(LIMITS.notesLength) })).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('too large') });
      expect(provider._values.size).toBe(0);
    });

    it('rejects duplicate ids', async () => {
      await create();
      await expect(create()).rejects.toMatchObject({ code: 'CONFLICT', status: 409 });
    });

    it('rolls back the value when writing metadata fails', async () => {
      provider.putDocument = async () => {
        throw new Error('boom');
      };
      await expect(create()).rejects.toThrow('boom');
      expect(provider._values.has(ID)).toBe(false);
    });

    it('keeps the secret when the metadata write landed but reported an error (timeout)', async () => {
      const original = provider.putDocument;
      provider.putDocument = async (...args) => {
        await original(...args);
        throw new Error('ETIMEDOUT after commit');
      };
      await expect(create()).resolves.toMatchObject({ id: ID });
      expect(provider._values.get(ID)).toBe('supersecretvalue');
    });

    it('updates fields, keeps the value when omitted and recomputes the preview when changed', async () => {
      await create({ notes: 'n1' });
      const renamed = await service.updateSecret(ID, { title: 'Renamed' });
      expect(renamed).toEqual(expect.objectContaining({ title: 'Renamed', notes: 'n1', preview: 'supe' }));
      expect(provider._values.get(ID)).toBe('supersecretvalue');

      const changed = await service.updateSecret(ID, { value: 'abcdefghijklmnop' });
      expect(changed.preview).toBe('abcd');
      expect(provider._values.get(ID)).toBe('abcdefghijklmnop');
    });

    it('restores the previous value if the metadata update fails', async () => {
      await create();
      const original = provider.putDocument;
      provider.putDocument = async () => {
        throw new Error('meta write failed');
      };
      await expect(service.updateSecret(ID, { value: 'new-value-123456' })).rejects.toThrow('meta write failed');
      provider.putDocument = original;
      expect(provider._values.get(ID)).toBe('supersecretvalue');
    });

    it('does not roll back over a value someone else wrote in the meantime', async () => {
      await create();
      const original = provider.putDocument;
      provider.putDocument = async () => {
        provider._values.set(ID, 'written-by-another-computer'); // concurrent write
        throw new Error('meta write failed');
      };
      await expect(service.updateSecret(ID, { value: 'mine-123456789' })).rejects.toThrow('meta write failed');
      provider.putDocument = original;
      expect(provider._values.get(ID)).toBe('written-by-another-computer');
    });

    it('rejects empty values on update and unknown ids', async () => {
      await create();
      await expect(service.updateSecret(ID, { value: '' })).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(service.updateSecret(ID2, { title: 'x' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('deletes metadata and value', async () => {
      await create();
      await service.deleteSecret(ID);
      expect(await service.listSecrets()).toEqual([]);
      expect(provider._values.has(ID)).toBe(false);
      await expect(service.deleteSecret(ID)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('a failed delete stays visible and can be retried (value is deleted first)', async () => {
      await create();
      const original = provider.deleteSecretValue;
      provider.deleteSecretValue = async () => {
        throw new Error('network');
      };
      await expect(service.deleteSecret(ID)).rejects.toThrow('network');
      expect(await service.listSecrets({ fresh: true })).toHaveLength(1);
      provider.deleteSecretValue = original;
      await service.deleteSecret(ID);
      expect(provider._values.has(ID)).toBe(false);
    });
  });

  describe('several computers on one vault', () => {
    let other; // a second dashboard (another computer) with its own cache

    beforeEach(() => {
      service = new VaultService(provider, { cacheTtlMs: 60_000 });
      other = new VaultService(provider, { cacheTtlMs: 60_000 });
    });

    it('an edit on a stale cache does not resurrect a secret deleted elsewhere', async () => {
      await create();
      await service.listSecrets(); // warm the cache
      await other.deleteSecret(ID);
      await expect(service.updateSecret(ID, { notes: 'late edit', value: 'resurrected-value' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(provider._values.has(ID)).toBe(false);
      expect(provider._docs.get('secret-meta').has(ID)).toBe(false);
      expect(await service.listSecrets()).toEqual([]); // cache corrected
    });

    it('an edit on a stale cache keeps changes made elsewhere to other fields', async () => {
      await create({ notes: 'old notes' });
      await service.listSecrets();
      await other.updateSecret(ID, { title: 'Renamed elsewhere' });
      const updated = await service.updateSecret(ID, { notes: 'new notes' });
      expect(updated).toEqual(expect.objectContaining({ title: 'Renamed elsewhere', notes: 'new notes' }));
    });

    it('profile names stay unique across computers', async () => {
      await service.listProfiles();
      await other.createProfile({ id: ID, name: 'ci', mappings: [] });
      await expect(service.createProfile({ id: ID2, name: 'ci', mappings: [] })).rejects.toMatchObject({ code: 'CONFLICT' });
    });

    it('a listing that started before a write does not overwrite the cache with stale data', async () => {
      const slow = createMemoryProvider();
      let release;
      const gate = new Promise((r) => (release = r));
      const originalList = slow.listDocuments;
      let calls = 0;
      slow.listDocuments = async (...args) => {
        const result = await originalList(...args);
        if (calls++ < 2) await gate; // first catalog load is slow
        return result;
      };
      const svc = new VaultService(slow, { cacheTtlMs: 60_000 });
      const listing = svc.listSecrets(); // snapshot taken before the write
      await new Promise((r) => setTimeout(r, 5));
      await svc.createSecret({ id: ID, title: 'T', value: 'v-1234567890123', category: 'token' });
      release();
      await listing;
      expect((await svc.listSecrets()).map((s) => s.id)).toEqual([ID]);
    });
  });

  describe('profiles', () => {
    const profile = (overrides = {}) => ({ id: ID2, name: 'dev', mappings: [{ envVar: 'DB_PASSWORD', secretId: ID }], ...overrides });

    it('creates, lists, updates and deletes profiles', async () => {
      await service.createProfile(profile());
      expect(await service.listProfiles()).toEqual([expect.objectContaining({ name: 'dev', mappings: [{ envVar: 'DB_PASSWORD', secretId: ID }] })]);
      await service.updateProfile(ID2, { name: 'prod' });
      expect((await service.listProfiles())[0].name).toBe('prod');
      await service.deleteProfile(ID2);
      expect(await service.listProfiles()).toEqual([]);
    });

    it('enforces unique names and valid mappings', async () => {
      await service.createProfile(profile());
      await expect(service.createProfile(profile({ id: ID }))).rejects.toMatchObject({ code: 'CONFLICT' });
      const bad = (mappings) => service.createProfile(profile({ id: ID, name: 'x', mappings }));
      await expect(bad([{ envVar: 'A=B', secretId: ID }])).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(bad([{ envVar: 'A' }])).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(bad([{ envVar: 'A', secretId: 'NOT-LOWER' }])).rejects.toMatchObject({ code: 'VALIDATION' });
      await expect(bad([{ envVar: 'A', secretId: ID }, { envVar: 'A', secretId: ID2 }])).rejects.toMatchObject({ code: 'VALIDATION' });
    });

    it('rejects profiles that would exceed the document limit', async () => {
      const mappings = Array.from({ length: 300 }, (_, i) => ({ envVar: `VAR_${i}_${'X'.repeat(100)}`, secretId: ID }));
      await expect(service.createProfile(profile({ mappings }))).rejects.toMatchObject({ code: 'VALIDATION', message: expect.stringContaining('too large') });
    });

    it('resolves a profile into environment variables and reports missing secrets', async () => {
      await create();
      await service.createProfile(profile({ mappings: [{ envVar: 'DB_PASSWORD', secretId: ID }, { envVar: 'GONE', secretId: ids.c }] }));
      const resolved = await service.resolveProfileEnv('dev');
      expect(resolved.env).toEqual({ DB_PASSWORD: 'supersecretvalue' });
      expect(resolved.injected).toEqual(['DB_PASSWORD']);
      expect(resolved.missing).toEqual(['GONE']);
      await expect(service.resolveProfileEnv('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('never injects a value whose secret was deleted (orphan value without metadata)', async () => {
      await service.createProfile(profile());
      provider._values.set(ID, 'REVOKED-VALUE-123'); // left behind, no metadata
      const resolved = await service.resolveProfileEnv('dev');
      expect(resolved.env).toEqual({});
      expect(resolved.missing).toEqual(['DB_PASSWORD']);
    });

    it('refuses to pick between two profiles with the same name', async () => {
      await service.createProfile(profile());
      // A duplicate that slipped in (e.g. written by an older client).
      await provider.putDocument('profile', ids.c, { name: 'dev', mappings: [], createdAt: 1, updatedAt: 1 });
      await expect(service.resolveProfileEnv('dev')).rejects.toMatchObject({ code: 'CONFLICT', message: expect.stringContaining('2 profiles') });
    });
  });

  it('computes previews only for long values', () => {
    expect(computePreview('short')).toBe('');
    expect(computePreview('abcdefghijkl')).toBe('abcd');
  });
});
