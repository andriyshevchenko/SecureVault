// Business logic for secrets and profiles, independent of where they are
// stored. All validation lives here so every entry point (HTTP API, CLI,
// migration) enforces the same rules.
import { randomUUID } from 'crypto';
import { assertProvider } from './providers/provider.js';
import { validation, notFound, conflict } from './errors.js';

export const VALID_CATEGORIES = ['password', 'api-key', 'token', 'certificate', 'note', 'other'];

export const LIMITS = Object.freeze({
  idLength: 64,
  titleLength: 200,
  notesLength: 10_000,
  // Azure Key Vault caps a secret at 25 KiB; keep a little headroom.
  valueBytes: 24 * 1024,
  profileNameLength: 100,
  envVarLength: 256,
  mappingsPerProfile: 500,
});

// IDs become part of provider object names (Key Vault allows [0-9a-zA-Z-]).
export const ID_PATTERN = /^[A-Za-z0-9-]{1,64}$/;

// Non-sensitive preview shown in the UI so a user can eyeball that the right
// secret is stored: at most the first few characters, and only for values
// long enough that this leaks a negligible fraction. It is stored inside the
// provider (never locally) together with the other metadata.
const PREVIEW_PREFIX_LEN = 4;
const PREVIEW_MIN_LENGTH = 12;
export function computePreview(value) {
  if (typeof value !== 'string' || value.length < PREVIEW_MIN_LENGTH) return '';
  return value.slice(0, PREVIEW_PREFIX_LEN);
}

const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function validateId(id) {
  if (typeof id !== 'string' || !ID_PATTERN.test(id)) {
    throw validation('Invalid id: use 1-64 characters from A-Z, a-z, 0-9 and "-".');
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
  return mappings.map((m) => {
    if (!m || !isNonEmptyString(m.envVar) || !isNonEmptyString(m.secretId)) {
      throw validation('Each mapping must have envVar and secretId');
    }
    const envVar = m.envVar.trim();
    // '=' and NUL can never appear in an environment variable name on any OS.
    if (envVar.length > LIMITS.envVarLength || /[=\0]/.test(envVar)) {
      throw validation(`Invalid environment variable name: ${JSON.stringify(envVar.slice(0, 40))}`);
    }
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

const DOC_VERSION = 1;

export class VaultService {
  /**
   * @param {import('./providers/provider.js').SecretProvider} provider
   * @param {{ cacheTtlMs?: number, now?: () => number }} [options]
   */
  constructor(provider, { cacheTtlMs = 15_000, now = Date.now } = {}) {
    this.provider = assertProvider(provider);
    this.cacheTtlMs = cacheTtlMs;
    this.now = now;
    this.catalog = null;
    this.loadingCatalog = null;
    this.lock = Promise.resolve();
  }

  // Mutations reuse the short-lived catalog cache (default 15 s) instead of
  // re-reading every document from the provider on each write; writes keep
  // the cache up to date. `run` and migration always read fresh.
  // Serialise mutations so uniqueness checks and rollbacks cannot interleave.
  exclusive(fn) {
    const run = this.lock.then(fn, fn);
    this.lock = run.catch(() => {});
    return run;
  }

  invalidate() {
    this.catalog = null;
  }

  async getCatalog({ fresh = false } = {}) {
    if (!fresh && this.catalog && this.now() - this.catalog.loadedAt < this.cacheTtlMs) {
      return this.catalog;
    }
    if (!this.loadingCatalog) {
      this.loadingCatalog = (async () => {
        try {
          const [metas, profiles] = await Promise.all([
            this.provider.listDocuments('secret-meta'),
            this.provider.listDocuments('profile'),
          ]);
          const catalog = {
            loadedAt: this.now(),
            secrets: new Map(metas.filter((d) => d.data && d.data.title).map((d) => [d.id, { ...d.data, id: d.id }])),
            profiles: new Map(profiles.filter((d) => d.data && d.data.name).map((d) => [d.id, normalizeStoredProfile(d)])),
          };
          this.catalog = catalog;
          return catalog;
        } finally {
          this.loadingCatalog = null;
        }
      })();
    }
    return this.loadingCatalog;
  }

  // ---------------------------------------------------------------- secrets

  async listSecrets(options) {
    const { secrets } = await this.getCatalog(options);
    return [...secrets.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(toPublicSecret);
  }

  async createSecret(input) {
    const { id, title, value, category, notes } = input ?? {};
    if (!id || !title || !value || !category) throw validation('Missing required fields');
    validateId(id);
    validateTitle(title);
    validateCategory(category);
    validateValue(value);
    validateNotes(notes);
    validateTimestamp(input.createdAt, 'createdAt');
    validateTimestamp(input.updatedAt, 'updatedAt');

    return this.exclusive(async () => {
      const catalog = await this.getCatalog();
      if (catalog.secrets.has(id)) throw conflict('Secret with this ID already exists');

      const now = this.now();
      const meta = {
        v: DOC_VERSION,
        id,
        title: title.trim(),
        category,
        notes: notes ?? '',
        preview: computePreview(value),
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };

      // Value first: a dangling value is invisible and harmless, while
      // metadata pointing at a missing value would show a broken secret.
      await this.provider.setSecretValue(id, value);
      try {
        await this.provider.putDocument('secret-meta', id, meta);
      } catch (err) {
        await this.provider.deleteSecretValue(id).catch((e) => console.error('Rollback of secret value failed:', e.message));
        throw err;
      }
      catalog.secrets.set(id, meta);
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
      const catalog = await this.getCatalog();
      const existing = catalog.secrets.get(id);
      if (!existing) throw notFound('Secret not found');

      const updated = {
        ...existing,
        v: DOC_VERSION,
        title: title !== undefined ? title.trim() : existing.title,
        category: category ?? existing.category,
        notes: notes !== undefined ? notes : existing.notes,
        preview: value !== undefined ? computePreview(value) : existing.preview,
        updatedAt: updatedAt ?? this.now(),
      };

      let previousValue;
      if (value !== undefined) {
        previousValue = await this.provider.getSecretValue(id);
        await this.provider.setSecretValue(id, value);
      }
      try {
        await this.provider.putDocument('secret-meta', id, updated);
      } catch (err) {
        if (previousValue !== undefined && previousValue !== null) {
          await this.provider
            .setSecretValue(id, previousValue)
            .catch((e) => console.error('Rollback of secret value failed:', e.message));
        }
        throw err;
      }
      catalog.secrets.set(id, updated);
      return toPublicSecret(updated);
    });
  }

  async deleteSecret(id) {
    return this.exclusive(async () => {
      const catalog = await this.getCatalog();
      if (!catalog.secrets.has(id)) throw notFound('Secret not found');
      // Metadata first so the secret disappears from every listing even if
      // deleting the value fails half-way.
      await this.provider.deleteDocument('secret-meta', id);
      catalog.secrets.delete(id);
      await this.provider.deleteSecretValue(id);
    });
  }

  /** Raw value access — for `securevault run` and migration only, never HTTP. */
  async getSecretValue(id) {
    return this.provider.getSecretValue(id);
  }

  // --------------------------------------------------------------- profiles

  async listProfiles(options) {
    const { profiles } = await this.getCatalog(options);
    return [...profiles.values()].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map(toPublicProfile);
  }

  async createProfile(input) {
    const { id, name, mappings } = input ?? {};
    if (!id || !name || !mappings) throw validation('Missing required fields: id, name, mappings');
    validateId(id);
    validateProfileName(name);
    const normalized = normalizeMappings(mappings);
    validateTimestamp(input.createdAt, 'createdAt');
    validateTimestamp(input.updatedAt, 'updatedAt');

    return this.exclusive(async () => {
      const catalog = await this.getCatalog();
      if (catalog.profiles.has(id)) throw conflict('Profile with this ID already exists');
      const trimmed = name.trim();
      if ([...catalog.profiles.values()].some((p) => p.name === trimmed)) {
        throw conflict('Profile with this name already exists');
      }
      const now = this.now();
      const profile = {
        v: DOC_VERSION,
        id,
        name: trimmed,
        mappings: normalized,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };
      await this.provider.putDocument('profile', id, profile);
      catalog.profiles.set(id, profile);
      return toPublicProfile(profile);
    });
  }

  async updateProfile(id, patch) {
    const { name, mappings, updatedAt } = patch ?? {};
    if (name !== undefined) validateProfileName(name);
    const normalized = mappings !== undefined ? normalizeMappings(mappings) : undefined;
    validateTimestamp(updatedAt, 'updatedAt');

    return this.exclusive(async () => {
      const catalog = await this.getCatalog();
      const existing = catalog.profiles.get(id);
      if (!existing) throw notFound('Profile not found');
      if (name !== undefined) {
        const trimmed = name.trim();
        if ([...catalog.profiles.values()].some((p) => p.name === trimmed && p.id !== id)) {
          throw conflict('Profile with this name already exists');
        }
      }
      const updated = {
        ...existing,
        v: DOC_VERSION,
        name: name !== undefined ? name.trim() : existing.name,
        mappings: normalized ?? existing.mappings,
        updatedAt: updatedAt ?? this.now(),
      };
      await this.provider.putDocument('profile', id, updated);
      catalog.profiles.set(id, updated);
      return toPublicProfile(updated);
    });
  }

  async deleteProfile(id) {
    return this.exclusive(async () => {
      const catalog = await this.getCatalog();
      if (!catalog.profiles.has(id)) throw notFound('Profile not found');
      await this.provider.deleteDocument('profile', id);
      catalog.profiles.delete(id);
    });
  }

  /**
   * Resolves a profile into environment variables for `securevault run`.
   * @returns {Promise<{ env: Record<string,string>, injected: string[], missing: string[] }>}
   */
  async resolveProfileEnv(profileName) {
    const catalog = await this.getCatalog({ fresh: true });
    const profile = [...catalog.profiles.values()].find((p) => p.name === profileName);
    if (!profile) throw notFound(`Profile "${profileName}" not found.`);

    const results = await Promise.all(
      profile.mappings.map(async (m) => ({ m, value: await this.provider.getSecretValue(m.secretId) }))
    );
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

function normalizeStoredProfile(doc) {
  const data = doc.data;
  return {
    ...data,
    id: doc.id,
    mappings: Array.isArray(data.mappings)
      ? data.mappings.filter((m) => m && typeof m.envVar === 'string' && typeof m.secretId === 'string')
      : [],
  };
}
