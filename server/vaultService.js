// Business logic for secrets and profiles, independent of where they are
// stored. All validation lives here so every entry point (HTTP API, CLI,
// migration) enforces the same rules.
//
// Consistency model: the same vault may be used from several computers at
// once. Listings are served from a short-lived cache, but every mutation
// re-reads the documents it depends on straight from the provider, so a stale
// cache can never resurrect a deleted secret or overwrite someone else's edit
// with old data.
import { randomUUID } from 'crypto';
import { assertProvider } from './providers/provider.js';
import { validation, notFound, conflict } from './errors.js';

export const VALID_CATEGORIES = [
  'password',
  'api-key',
  'token',
  'oauth-client',
  'connection-string',
  'webhook',
  'ssh-key',
  'encryption-key',
  'certificate',
  'license-key',
  'recovery-codes',
  'crypto-wallet',
  'note',
  'other',
];

// For these, even the first characters give an attacker a real head start
// (part of a seed phrase or of a one-time code), so no preview is kept.
export const NO_PREVIEW_CATEGORIES = new Set(['recovery-codes', 'crypto-wallet', 'encryption-key']);

export const LIMITS = Object.freeze({
  idLength: 64,
  titleLength: 200,
  notesLength: 10_000,
  // Azure Key Vault caps a secret at 25 KiB; keep a little headroom. This
  // applies both to values and to the JSON documents (metadata, profiles).
  valueBytes: 24 * 1024,
  documentBytes: 24 * 1024,
  profileNameLength: 100,
  envVarLength: 256,
  mappingsPerProfile: 500,
});

// IDs become part of provider object names. Key Vault names allow
// [0-9a-zA-Z-] but are case-INSENSITIVE, so only lowercase is accepted —
// otherwise "Api-Key" and "api-key" would silently share one object.
export const ID_PATTERN = /^[a-z0-9-]{1,64}$/;

// Non-sensitive preview shown in the UI so a user can eyeball that the right
// secret is stored: at most the first few characters, and only for values
// long enough that this leaks a negligible fraction. It is stored inside the
// provider (never locally) together with the other metadata.
const PREVIEW_PREFIX_LEN = 4;
const PREVIEW_MIN_LENGTH = 12;
export function computePreview(value, category) {
  if (NO_PREVIEW_CATEGORIES.has(category)) return '';
  if (typeof value !== 'string' || value.length < PREVIEW_MIN_LENGTH) return '';
  return value.slice(0, PREVIEW_PREFIX_LEN);
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';
export const isValidId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

function validateId(id) {
  if (!isValidId(id)) {
    throw validation('Invalid id: use 1-64 characters from a-z, 0-9 and "-" (lowercase).');
  }
}

function validateTitle(title) {
  if (!isNonEmptyString(title)) throw validation('Title must be a non-empty string');
  if (title.trim().length > LIMITS.titleLength) throw validation(`Title must be at most ${LIMITS.titleLength} characters`);
}

function validateCategory(category) {
  if (!VALID_CATEGORIES.includes(category)) {
    throw validation('Invalid category. Must be one of: ' + VALID_CATEGORIES.join(', '));
  }
}

function validateNotes(notes) {
  if (notes === undefined || notes === null) return;
  if (typeof notes !== 'string') throw validation('Notes must be a string');
  if (notes.length > LIMITS.notesLength) throw validation(`Notes must be at most ${LIMITS.notesLength} characters`);
}

function validateValue(value) {
  if (typeof value !== 'string' || value === '') throw validation('Secret value must be a non-empty string');
  if (Buffer.byteLength(value, 'utf8') > LIMITS.valueBytes) {
    throw validation(`Secret value is too large (max ${LIMITS.valueBytes / 1024} KiB)`);
  }
}

function validateDocumentSize(doc, what) {
  if (Buffer.byteLength(JSON.stringify(doc), 'utf8') > LIMITS.documentBytes) {
    throw validation(`${what} is too large to store (max ${LIMITS.documentBytes / 1024} KiB). Shorten the notes or remove some mappings.`);
  }
}

function validateTimestamp(ts, name) {
  if (ts === undefined) return;
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts < 0) throw validation(`${name} must be a timestamp in milliseconds`);
}

function validateProfileName(name) {
  if (!isNonEmptyString(name)) throw validation('Name must be a non-empty string');
  if (name.trim().length > LIMITS.profileNameLength) {
    throw validation(`Name must be at most ${LIMITS.profileNameLength} characters`);
  }
}

function normalizeMappings(mappings) {
  if (!Array.isArray(mappings)) throw validation('Mappings must be an array');
  if (mappings.length > LIMITS.mappingsPerProfile) throw validation('Too many mappings in one profile');
  const seen = new Set();
  return mappings.map((m) => {
    if (!m || !isNonEmptyString(m.envVar) || !isNonEmptyString(m.secretId)) {
      throw validation('Each mapping must have envVar and secretId');
    }
    const envVar = m.envVar.trim();
    // '=' and NUL can never appear in an environment variable name on any OS.
    if (envVar.length > LIMITS.envVarLength || /[=\0]/.test(envVar)) {
      throw validation(`Invalid environment variable name: ${JSON.stringify(envVar.slice(0, 40))}`);
    }
    if (seen.has(envVar)) throw validation(`Environment variable ${envVar} is mapped twice`);
    seen.add(envVar);
    if (!isValidId(m.secretId)) throw validation('Invalid secretId in mapping');
    return { envVar, secretId: m.secretId };
  });
}

function toPublicSecret(meta) {
  // Explicit allow-list: a raw value can never slip into an API response.
  const { id, title, category, notes, preview, createdAt, updatedAt } = meta;
  return { id, title, category, notes, preview, createdAt, updatedAt };
}

function toPublicProfile(p) {
  const { id, name, mappings, createdAt, updatedAt } = p;
  return { id, name, mappings: mappings.map(({ envVar, secretId }) => ({ envVar, secretId })), createdAt, updatedAt };
}

function normalizeStoredProfile(id, data) {
  return {
    ...data,
    id,
    mappings: Array.isArray(data.mappings)
      ? data.mappings.filter((m) => m && typeof m.envVar === 'string' && typeof m.secretId === 'string')
      : [],
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

const DOC_VERSION = 1;

export class VaultService {
  /**
   * @param {import('./providers/provider.js').SecretProvider} provider
   * @param {{ cacheTtlMs?: number, now?: () => number, concurrency?: number }} [options]
   */
  constructor(provider, { cacheTtlMs = 15_000, now = Date.now, concurrency = 8 } = {}) {
    this.provider = assertProvider(provider);
    this.cacheTtlMs = cacheTtlMs;
    this.now = now;
    this.concurrency = concurrency;
    this.catalog = null;
    this.loadingCatalog = null;
    this.generation = 0; // bumped on every local write
    this.lock = Promise.resolve();
  }

  // Serialise mutations so checks and rollbacks cannot interleave.
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  invalidate() {
    this.catalog = null;
    this.generation++;
  }

  // ------------------------------------------------------------ cache upkeep

  cacheSet(kind, id, doc) {
    this.catalog?.[kind].set(id, doc);
    this.generation++;
  }

  cacheDelete(kind, id) {
    this.catalog?.[kind].delete(id);
    this.generation++;
  }

  async getCatalog({ fresh = false } = {}) {
    if (!fresh && this.catalog && this.now() - this.catalog.loadedAt < this.cacheTtlMs) {
      return this.catalog;
    }
    if (!this.loadingCatalog) {
      const startGeneration = this.generation;
      this.loadingCatalog = (async () => {
        try {
          const [metas, profiles] = await Promise.all([
            this.provider.listDocuments('secret-meta'),
            this.provider.listDocuments('profile'),
          ]);
          const catalog = {
            loadedAt: this.now(),
            secrets: new Map(metas.filter((d) => d.data && d.data.title).map((d) => [d.id, { ...d.data, id: d.id }])),
            profiles: new Map(profiles.filter((d) => d.data && d.data.name).map((d) => [d.id, normalizeStoredProfile(d.id, d.data)])),
          };
          // A write that happened while we were loading is not in this
          // snapshot; caching it would hide that write. Serve it, don't cache it.
          if (this.generation === startGeneration) this.catalog = catalog;
          return catalog;
        } finally {
          this.loadingCatalog = null;
        }
      })();
    }
    return this.loadingCatalog;
  }

  async freshProfiles() {
    const docs = await this.provider.listDocuments('profile');
    return docs.filter((d) => d.data && d.data.name).map((d) => normalizeStoredProfile(d.id, d.data));
  }

  async readMeta(id) {
    if (!isValidId(id)) return null;
    const data = await this.provider.getDocument('secret-meta', id);
    return data && data.title ? { ...data, id } : null;
  }

  // ---------------------------------------------------------------- secrets

  async listSecrets(options) {
    const { secrets } = await this.getCatalog(options);
    return [...secrets.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(toPublicSecret);
  }

  /** Internal documents including migration bookkeeping (legacyId). Never sent over HTTP. */
  async listSecretDocuments() {
    const { secrets } = await this.getCatalog({ fresh: true });
    return [...secrets.values()];
  }

  async createSecret(input, { legacyId } = {}) {
    const { id, title, value, category, notes } = input ?? {};
    if (!id || !title || !value || !category) throw validation('Missing required fields');
    validateId(id);
    validateTitle(title);
    validateCategory(category);
    validateValue(value);
    validateNotes(notes);
    validateTimestamp(input.createdAt, 'createdAt');
    validateTimestamp(input.updatedAt, 'updatedAt');

    const now = this.now();
    const meta = {
      v: DOC_VERSION,
      id,
      title: title.trim(),
      category,
      notes: notes ?? '',
      preview: computePreview(value, category),
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
      ...(legacyId ? { legacyId: String(legacyId) } : {}),
    };
    validateDocumentSize(meta, 'Secret metadata');

    return this.exclusive(async () => {
      if (await this.readMeta(id)) throw conflict('Secret with this ID already exists');

      // Value first: a value without metadata is invisible and never injected
      // (run requires metadata), while metadata without a value would show a
      // broken secret.
      await this.provider.setSecretValue(id, value);
      try {
        await this.provider.putDocument('secret-meta', id, meta);
      } catch (err) {
        // The write may have succeeded even though we got an error (timeout).
        const landed = await this.readMeta(id).catch(() => null);
        if (!landed || landed.updatedAt !== meta.updatedAt || landed.title !== meta.title) {
          await this.provider.deleteSecretValue(id).catch((e) => console.error('Rollback of secret value failed:', e.message));
          throw err;
        }
      }
      this.cacheSet('secrets', id, meta);
      return toPublicSecret(meta);
    });
  }

  async updateSecret(id, patch) {
    const { title, value, category, notes, updatedAt } = patch ?? {};
    if (title !== undefined) validateTitle(title);
    if (category !== undefined) validateCategory(category);
    if (notes !== undefined) validateNotes(notes);
    if (value !== undefined) {
      if (value === null || value === '') throw validation('Secret value cannot be empty');
      validateValue(value);
    }
    validateTimestamp(updatedAt, 'updatedAt');

    return this.exclusive(async () => {
      // Fresh read: never apply a patch on top of a stale (or deleted) secret.
      const existing = await this.readMeta(id);
      if (!existing) {
        this.cacheDelete('secrets', id);
        throw notFound('Secret not found');
      }

      const updated = {
        ...existing,
        v: DOC_VERSION,
        title: title !== undefined ? title.trim() : existing.title,
        category: category ?? existing.category,
        notes: notes !== undefined ? notes : existing.notes,
        preview:
          value !== undefined
            ? computePreview(value, category ?? existing.category)
            : NO_PREVIEW_CATEGORIES.has(category ?? existing.category)
              ? ''
              : existing.preview,
        updatedAt: Math.max(updatedAt ?? this.now(), (existing.updatedAt ?? 0) + 1),
      };
      validateDocumentSize(updated, 'Secret metadata');

      let previousValue = null;
      if (value !== undefined) {
        previousValue = await this.provider.getSecretValue(id);
        await this.provider.setSecretValue(id, value);
      }
      try {
        await this.provider.putDocument('secret-meta', id, updated);
      } catch (err) {
        const landed = await this.readMeta(id).catch(() => null);
        if (!landed || landed.updatedAt !== updated.updatedAt) {
          if (value !== undefined && previousValue !== null) {
            // Only undo our own write: if someone changed the value meanwhile, keep theirs.
            const current = await this.provider.getSecretValue(id).catch(() => null);
            if (current === value) {
              await this.provider
                .setSecretValue(id, previousValue)
                .catch((e) => console.error('Rollback of secret value failed:', e.message));
            }
          }
          throw err;
        }
      }
      this.cacheSet('secrets', id, updated);
      return toPublicSecret(updated);
    });
  }

  async deleteSecret(id) {
    return this.exclusive(async () => {
      if (!(await this.readMeta(id))) {
        this.cacheDelete('secrets', id);
        throw notFound('Secret not found');
      }
      // Value first: if this fails, the secret is still listed and the delete
      // can simply be retried. If the metadata delete fails afterwards, the
      // value is already gone, so nothing can be injected any more.
      await this.provider.deleteSecretValue(id);
      await this.provider.deleteDocument('secret-meta', id);
      this.cacheDelete('secrets', id);
    });
  }

  /** Raw value access — for `securevault run` and migration only, never HTTP. */
  async getSecretValue(id) {
    if (!isValidId(id)) return null;
    return this.provider.getSecretValue(id);
  }

  // --------------------------------------------------------------- profiles

  async listProfiles(options) {
    const { profiles } = await this.getCatalog(options);
    return [...profiles.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(toPublicProfile);
  }

  /** Internal documents including migration bookkeeping (legacyId). Never sent over HTTP. */
  async listProfileDocuments() {
    return this.freshProfiles();
  }

  async createProfile(input, { legacyId } = {}) {
    const { id, name, mappings } = input ?? {};
    if (!id || !name || !mappings) throw validation('Missing required fields: id, name, mappings');
    validateId(id);
    validateProfileName(name);
    const normalized = normalizeMappings(mappings);
    validateTimestamp(input.createdAt, 'createdAt');
    validateTimestamp(input.updatedAt, 'updatedAt');
    const now = this.now();
    const profile = {
      v: DOC_VERSION,
      id,
      name: name.trim(),
      mappings: normalized,
      createdAt: input.createdAt ?? now,
      updatedAt: input.updatedAt ?? now,
      ...(legacyId ? { legacyId: String(legacyId) } : {}),
    };
    validateDocumentSize(profile, 'Profile');

    return this.exclusive(async () => {
      // Profiles are few: always check uniqueness against the provider, not
      // the cache, so two computers cannot both create "prod".
      const current = await this.freshProfiles();
      if (current.some((p) => p.id === id)) throw conflict('Profile with this ID already exists');
      if (current.some((p) => p.name === profile.name)) throw conflict('Profile with this name already exists');
      await this.provider.putDocument('profile', id, profile);
      this.cacheSet('profiles', id, profile);
      return toPublicProfile(profile);
    });
  }

  async updateProfile(id, patch) {
    const { name, mappings, updatedAt } = patch ?? {};
    if (name !== undefined) validateProfileName(name);
    const normalized = mappings !== undefined ? normalizeMappings(mappings) : undefined;
    validateTimestamp(updatedAt, 'updatedAt');

    return this.exclusive(async () => {
      const current = await this.freshProfiles();
      const existing = current.find((p) => p.id === id);
      if (!existing) {
        this.cacheDelete('profiles', id);
        throw notFound('Profile not found');
      }
      if (name !== undefined && current.some((p) => p.name === name.trim() && p.id !== id)) {
        throw conflict('Profile with this name already exists');
      }
      const updated = {
        ...existing,
        v: DOC_VERSION,
        name: name !== undefined ? name.trim() : existing.name,
        mappings: normalized ?? existing.mappings,
        updatedAt: Math.max(updatedAt ?? this.now(), (existing.updatedAt ?? 0) + 1),
      };
      validateDocumentSize(updated, 'Profile');
      await this.provider.putDocument('profile', id, updated);
      this.cacheSet('profiles', id, updated);
      return toPublicProfile(updated);
    });
  }

  async deleteProfile(id) {
    return this.exclusive(async () => {
      const current = await this.freshProfiles();
      if (!current.some((p) => p.id === id)) {
        this.cacheDelete('profiles', id);
        throw notFound('Profile not found');
      }
      await this.provider.deleteDocument('profile', id);
      this.cacheDelete('profiles', id);
    });
  }

  /**
   * Resolves a profile into environment variables for `securevault run`.
   * Reads straight from the provider. A mapped secret counts as present only
   * if both its metadata and its value exist (a value left behind by an
   * interrupted delete is never injected).
   * @returns {Promise<{ env: Record<string,string>, injected: string[], missing: string[] }>}
   */
  async resolveProfileEnv(profileName) {
    const matches = (await this.freshProfiles()).filter((p) => p.name === profileName);
    if (matches.length === 0) throw notFound(`Profile "${profileName}" not found.`);
    if (matches.length > 1) {
      throw conflict(`There are ${matches.length} profiles named "${profileName}". Rename one of them in the dashboard first.`);
    }
    const [profile] = matches;

    const results = await mapLimit(profile.mappings, this.concurrency, async (m) => {
      const meta = await this.readMeta(m.secretId);
      const value = meta ? await this.provider.getSecretValue(m.secretId) : null;
      return { m, value };
    });

    const env = {};
    const injected = [];
    const missing = [];
    for (const { m, value } of results) {
      if (value === null || value === undefined) {
        missing.push(m.envVar);
      } else {
        env[m.envVar] = value;
        injected.push(m.envVar);
      }
    }
    return { env, injected, missing };
  }

  /** Generates an id that is valid for every provider. */
  static newId() {
    return randomUUID();
  }
}
