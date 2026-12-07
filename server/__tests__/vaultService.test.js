import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService, computePreview, LIMITS } from '../vaultService.js';

const ID = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';

describe('VaultService', () => {
  let provider;
  let service;

  beforeEach(() => {
    provider = createMemoryProvider();
    service = new VaultService(provider, { cacheTtlMs: 0 });
  });

  const create = (overrides = {}) =>
    service.createSecret({ id: ID, title: '  DB password ', value: 'supersecretvalue', category: 'password', ...overrides });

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
      await expect(service.createProfile(profile({ id: ID, name: 'x', mappings: [{ envVar: 'A=B', secretId: ID }] }))).rejects.toMatchObject({
        code: 'VALIDATION',
      });
      await expect(service.createProfile(profile({ id: ID, name: 'x', mappings: [{ envVar: 'A' }] }))).rejects.toMatchObject({ code: 'VALIDATION' });
    });

    it('resolves a profile into environment variables and reports missing secrets', async () => {
      await create();
      await service.createProfile(
        profile({
          mappings: [
            { envVar: 'DB_PASSWORD', secretId: ID },
            { envVar: 'GONE', secretId: '33333333-3333-4333-8333-333333333333' },
          ],
        })
      );
      const resolved = await service.resolveProfileEnv('dev');
      expect(resolved.env).toEqual({ DB_PASSWORD: 'supersecretvalue' });
      expect(resolved.injected).toEqual(['DB_PASSWORD']);
      expect(resolved.missing).toEqual(['GONE']);
      await expect(service.resolveProfileEnv('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  it('computes previews only for long values', () => {
    expect(computePreview('short')).toBe('');
    expect(computePreview('abcdefghijkl')).toBe('abcd');
  });
});
