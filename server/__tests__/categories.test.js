import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createMemoryProvider } from '../providers/memoryProvider.js';
import { VaultService, VALID_CATEGORIES, NO_PREVIEW_CATEGORIES, computePreview } from '../vaultService.js';
import { ids } from './helpers.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
// Normalise CRLF: Windows checkouts may convert line endings.
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

describe('secret types', () => {
  it('the dashboard, its TypeScript type, the card colours and the CLI help list exactly the server categories', () => {
    const uiList = [...read('src/lib/categories.ts').matchAll(/value: '([a-z-]+)'/g)].map((m) => m[1]);
    expect(uiList).toEqual(VALID_CATEGORIES);

    const typeBlock = read('src/lib/types.ts').match(/export type SecretCategory =([\s\S]*?)\n\n/)[1];
    expect([...typeBlock.matchAll(/'([a-z-]+)'/g)].map((m) => m[1])).toEqual(VALID_CATEGORIES);

    const card = read('src/components/SecretCard.tsx');
    for (const c of VALID_CATEGORIES) expect(card).toMatch(new RegExp(`(^|\\s)'?${c}'?: 'bg-`, 'm'));

    expect(read('bin/securevault.js')).toContain(`CATEGORIES (for secret creation): ${VALID_CATEGORIES.join(', ')}`);
  });

  it('accepts every new type', async () => {
    const service = new VaultService(createMemoryProvider(), { cacheTtlMs: 0 });
    const idList = Object.values(ids);
    for (const [i, category] of ['ssh-key', 'connection-string', 'oauth-client', 'webhook'].entries()) {
      await service.createSecret({ id: idList[i], title: category, value: 'value-long-enough-123', category });
    }
    expect((await service.listSecrets()).map((s) => s.category)).toEqual(['ssh-key', 'connection-string', 'oauth-client', 'webhook']);
    await expect(service.createSecret({ id: 'e0000000-0000-4000-8000-000000000000', title: 'x', value: 'v', category: 'bitcoin' })).rejects.toMatchObject({
      code: 'VALIDATION',
    });
  });

  it('stores multi-line values (keys, certificates, recovery codes) unchanged', async () => {
    const provider = createMemoryProvider();
    const service = new VaultService(provider, { cacheTtlMs: 0 });
    const key = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\r\nAAAA\n-----END OPENSSH PRIVATE KEY-----\n';
    await service.createSecret({ id: ids.a, title: 'Server key', value: key, category: 'ssh-key' });
    expect(provider._values.get(ids.a)).toBe(key);
  });

  it('never keeps a preview for seed phrases, recovery codes or encryption keys', async () => {
    for (const c of NO_PREVIEW_CATEGORIES) expect(computePreview('abandon ability able about above absent', c)).toBe('');
    expect(computePreview('sk_live_123456789', 'api-key')).toBe('sk_l');

    const service = new VaultService(createMemoryProvider(), { cacheTtlMs: 0 });
    const created = await service.createSecret({ id: ids.a, title: 'Wallet', value: 'abandon ability able about above absent', category: 'crypto-wallet' });
    expect(created.preview).toBe('');

    // Moving an existing secret into such a type drops its preview.
    await service.createSecret({ id: ids.b, title: 'Codes', value: 'ABCD-1234-EFGH-5678', category: 'note' });
    expect((await service.updateSecret(ids.b, { category: 'recovery-codes' })).preview).toBe('');
  });
});
