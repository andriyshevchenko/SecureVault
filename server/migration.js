// One-time migration of pre-3.0 local data (OS keychain + JSON files) into
// the configured secret provider.
//
// Safety properties:
//   * nothing happens if the local files cannot be parsed (strict loaders);
//   * idempotent — every migrated item remembers its legacy id, so a re-run
//     (after a crash, a partial failure or with "keep local copies") never
//     creates duplicates and never overwrites what the user changed since;
//   * every value is read back from the provider and compared before the
//     local copy is considered migrated;
//   * local copies are removed only for verified items and only when the user
//     asked for it; anything that failed stays local and is reported;
//   * profiles that still depend on a failed secret stay local as well.
import { VaultService, VALID_CATEGORIES, LIMITS } from './vaultService.js';

export function inspectLegacy(legacy) {
  try {
    const secrets = legacy.loadSecrets();
    const profiles = legacy.loadProfiles();
    return { found: secrets.length > 0 || profiles.length > 0, secrets: secrets.length, profiles: profiles.length, paths: legacy.paths() };
  } catch (err) {
    // A damaged file is still "found": the user must see it, not lose it.
    return { found: true, secrets: 0, profiles: 0, error: err.message, paths: legacy.paths() };
  }
}

const sameMappings = (a, b) =>
  a.length === b.length && a.every((m, i) => m.envVar === b[i].envVar && m.secretId === b[i].secretId);

const SUFFIX_ROOM = ' (migrated 99)'.length;

function cleanTitle(title, fallback, max) {
  const t = typeof title === 'string' && title.trim() ? title.trim() : fallback;
  return t.slice(0, max);
}

function uniqueById(list) {
  const seen = new Set();
  const unique = [];
  let duplicates = 0;
  for (const item of list) {
    if (seen.has(item.id)) {
      duplicates++;
      continue;
    }
    seen.add(item.id);
    unique.push(item);
  }
  return { unique, duplicates };
}

/**
 * @param {{ legacy: ReturnType<import('./legacy/legacyStore.js').createLegacyStore>,
 *           service: import('./vaultService.js').VaultService,
 *           deleteLocal: boolean,
 *           step?: (key: string, label: string) => { done: (detail?: string) => void, update?: (detail: string) => void } }} options
 */
export async function migrateLegacy({ legacy, service, deleteLocal, step = () => ({ done() {}, update() {} }) }) {
  const report = {
    secrets: { total: 0, migrated: 0, alreadyPresent: 0, duplicates: 0, failed: [] },
    profiles: { total: 0, migrated: 0, alreadyPresent: 0, renamed: [], failed: [], droppedMappings: [] },
    localDeleted: false,
    localRemaining: { secrets: 0, profiles: 0 },
  };

  // ------------------------------------------------------------ read (strict)
  let s = step('read', 'Reading local data');
  const { unique: legacySecrets, duplicates } = uniqueById(legacy.loadSecrets());
  const legacyProfiles = legacy.loadProfiles();
  report.secrets.total = legacySecrets.length;
  report.secrets.duplicates = duplicates;
  report.profiles.total = legacyProfiles.length;
  const hasMappings = legacyProfiles.some((p) => Array.isArray(p.mappings) && p.mappings.length > 0);
  if (legacySecrets.length > 0 || hasMappings) await legacy.probeKeychain();
  s.done(`${legacySecrets.length} secret(s), ${legacyProfiles.length} profile(s)`);

  // What is already in the vault, and which legacy items it came from.
  const vaultSecrets = await service.listSecretDocuments();
  const vaultSecretIds = new Set(vaultSecrets.map((d) => d.id));
  const byLegacyId = new Map(vaultSecrets.filter((d) => d.legacyId).map((d) => [d.legacyId, d.id]));

  const idMap = new Map(); // legacy secret id → provider id
  const verified = new Set(); // legacy secret ids safely in the provider (local copy may be removed)
  const failedIds = new Set(); // legacy secret ids that could not be migrated

  async function migrateOne(legacyId, { title, category, notes, createdAt, updatedAt }) {
    const prior = byLegacyId.get(legacyId);
    if (prior) {
      // Migrated before (maybe edited since): never re-import or overwrite.
      idMap.set(legacyId, prior);
      verified.add(legacyId);
      report.secrets.alreadyPresent++;
      return;
    }
    const value = await legacy.getValue(legacyId);
    if (value === null || value === undefined) {
      failedIds.add(legacyId);
      report.secrets.failed.push({ title, reason: 'Value not found in the OS keychain' });
      return;
    }
    const id = VaultService.newId();
    await service.createSecret(
      {
        id,
        title,
        value,
        category: VALID_CATEGORIES.includes(category) ? category : 'other',
        notes: typeof notes === 'string' ? notes.slice(0, LIMITS.notesLength) : '',
        createdAt: Number.isFinite(createdAt) ? createdAt : undefined,
        updatedAt: Number.isFinite(updatedAt) ? updatedAt : undefined,
      },
      { legacyId }
    );
    if ((await service.getSecretValue(id)) !== value) {
      failedIds.add(legacyId);
      report.secrets.failed.push({ title, reason: 'Verification failed: the value read back from the vault differs' });
      return;
    }
    idMap.set(legacyId, id);
    byLegacyId.set(legacyId, id);
    verified.add(legacyId);
    report.secrets.migrated++;
  }

  // ----------------------------------------------------------------- secrets
  s = step('secrets', 'Copying secrets to the vault and verifying each one');
  let n = 0;
  for (const meta of legacySecrets) {
    s.update?.(`${++n}/${legacySecrets.length}`);
    const title = cleanTitle(meta.title, `Secret ${meta.id.slice(0, 8)}`, LIMITS.titleLength);
    try {
      await migrateOne(meta.id, { ...meta, title });
    } catch (err) {
      failedIds.add(meta.id);
      report.secrets.failed.push({ title, reason: err?.message ?? String(err) });
    }
  }

  // Profiles may point at keychain entries that never had a metadata.json row
  // (2.x injected them anyway). Bring those values along too.
  const legacySecretIds = new Set(legacySecrets.map((m) => m.id));
  for (const profile of legacyProfiles) {
    for (const m of Array.isArray(profile.mappings) ? profile.mappings : []) {
      const id = m?.secretId;
      if (typeof id !== 'string' || !id || legacySecretIds.has(id) || idMap.has(id) || failedIds.has(id) || vaultSecretIds.has(id)) continue;
      const title = cleanTitle(`${m.envVar ?? 'Secret'} (from profile ${profile.name})`, 'Imported secret', LIMITS.titleLength);
      try {
        if (byLegacyId.has(id) || (await legacy.getValue(id)) !== null) {
          await migrateOne(id, { title, category: 'other' });
          legacySecretIds.add(id);
        }
      } catch (err) {
        failedIds.add(id);
        report.secrets.failed.push({ title, reason: err?.message ?? String(err) });
      }
    }
  }
  s.done(`${report.secrets.migrated} copied, ${report.secrets.alreadyPresent} already there, ${report.secrets.failed.length} failed`);

  // ---------------------------------------------------------------- profiles
  s = step('profiles', 'Copying profiles');
  const vaultProfiles = await service.listProfileDocuments();
  const profileByLegacyId = new Map(vaultProfiles.filter((p) => p.legacyId).map((p) => [p.legacyId, p]));
  const usedNames = new Set(vaultProfiles.map((p) => p.name));
  const migratedProfiles = new Set();

  for (const profile of legacyProfiles) {
    const name = cleanTitle(profile.name, 'Migrated profile', LIMITS.profileNameLength);
    try {
      if (profileByLegacyId.has(profile.id)) {
        migratedProfiles.add(profile.id);
        report.profiles.alreadyPresent++;
        continue;
      }
      const mappings = [];
      const envSeen = new Set();
      let incomplete = false;
      for (const m of Array.isArray(profile.mappings) ? profile.mappings : []) {
        if (!m?.envVar || !m?.secretId || envSeen.has(m.envVar)) continue;
        // In order: migrated now/before, or (after a partial run) already a provider id.
        const target = idMap.get(m.secretId) ?? byLegacyId.get(m.secretId) ?? (vaultSecretIds.has(m.secretId) ? m.secretId : undefined);
        if (target) {
          mappings.push({ envVar: m.envVar, secretId: target });
          envSeen.add(m.envVar);
        } else if (failedIds.has(m.secretId)) {
          incomplete = true;
        } else {
          // Points at nothing at all — it was already broken in 2.x.
          report.profiles.droppedMappings.push({ profile: name, envVar: m.envVar });
        }
      }
      if (incomplete) {
        report.profiles.failed.push({ name, reason: 'Some of its secrets could not be migrated; it stays local so you can retry' });
        continue;
      }

      const sameName = vaultProfiles.find((p) => p.name === name);
      if (sameName && sameMappings(sameName.mappings, mappings)) {
        migratedProfiles.add(profile.id);
        report.profiles.alreadyPresent++;
        continue;
      }
      let finalName = name;
      if (usedNames.has(finalName)) {
        const base = name.slice(0, LIMITS.profileNameLength - SUFFIX_ROOM);
        finalName = `${base} (migrated)`;
        for (let i = 2; usedNames.has(finalName); i++) finalName = `${base} (migrated ${i})`;
        report.profiles.renamed.push({ from: name, to: finalName });
      }

      await service.createProfile(
        {
          id: VaultService.newId(),
          name: finalName,
          mappings,
          createdAt: Number.isFinite(profile.createdAt) ? profile.createdAt : undefined,
          updatedAt: Number.isFinite(profile.updatedAt) ? profile.updatedAt : undefined,
        },
        { legacyId: profile.id }
      );
      usedNames.add(finalName);
      migratedProfiles.add(profile.id);
      report.profiles.migrated++;
    } catch (err) {
      report.profiles.failed.push({ name, reason: err?.message ?? String(err) });
    }
  }
  s.done(`${report.profiles.migrated} copied, ${report.profiles.alreadyPresent} already there, ${report.profiles.failed.length} failed`);

  // Remaining local data. Profiles that stay are pointed at provider ids of
  // secrets that did migrate, so a later retry can still resolve them.
  const remainingSecrets = legacySecrets.filter((m) => !verified.has(m.id));
  const remainingProfiles = legacyProfiles
    .filter((p) => !migratedProfiles.has(p.id))
    .map((p) => ({
      ...p,
      mappings: (Array.isArray(p.mappings) ? p.mappings : []).map((m) => (m && idMap.has(m.secretId) ? { ...m, secretId: idMap.get(m.secretId) } : m)),
    }));
  report.localRemaining = { secrets: remainingSecrets.length, profiles: remainingProfiles.length };

  if (deleteLocal) {
    s = step('cleanup', 'Removing verified local copies from this computer');
    // Keychain first: if we stop half-way, the files still list these items
    // and a re-run recognises them as already migrated (by legacy id) and
    // finishes the cleanup. The opposite order could orphan keychain entries.
    let removed = 0;
    for (const id of verified) {
      try {
        await legacy.deleteValue(id);
        removed++;
      } catch (err) {
        console.warn(`⚠️  Could not remove a migrated value from the OS keychain: ${err.message}`);
      }
    }
    legacy.writeRemaining({ secrets: remainingSecrets, profiles: remainingProfiles });
    report.localDeleted = true;
    s.done(`${removed} keychain entr${removed === 1 ? 'y' : 'ies'} removed`);
  }

  service.invalidate();
  return report;
}
