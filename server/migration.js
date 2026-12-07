// One-time migration of pre-3.0 local data (OS keychain + JSON files) into
// the configured secret provider.
//
// Safety properties:
//   * idempotent — re-running it skips what is already in the provider;
//   * every value is read back from the provider and compared before the
//     local copy is considered migrated;
//   * local copies are deleted only for verified items, and only when the
//     user asked for it; anything that failed stays local and is reported.
import { randomUUID } from 'crypto';
import { ID_PATTERN, VALID_CATEGORIES, LIMITS } from './vaultService.js';

export function inspectLegacy(legacy) {
  const secrets = legacy.loadSecrets();
  const profiles = legacy.loadProfiles();
  return {
    found: secrets.length > 0 || profiles.length > 0,
    secrets: secrets.length,
    profiles: profiles.length,
    paths: legacy.paths(),
  };
}

const sameMappings = (a, b) =>
  a.length === b.length && a.every((m, i) => m.envVar === b[i].envVar && m.secretId === b[i].secretId);

function sanitizeTitle(title, fallback) {
  const t = typeof title === 'string' && title.trim() ? title.trim() : fallback;
  return t.slice(0, LIMITS.titleLength);
}

/**
 * @param {{ legacy: ReturnType<import('./legacy/legacyStore.js').createLegacyStore>,
 *           service: import('./vaultService.js').VaultService,
 *           deleteLocal: boolean,
 *           step?: (key: string, label: string) => { done: (detail?: string) => void, update?: (detail: string) => void } }} options
 */
export async function migrateLegacy({ legacy, service, deleteLocal, step = () => ({ done() {}, update() {} }) }) {
  const report = {
    secrets: { total: 0, migrated: 0, alreadyPresent: 0, failed: [] },
    profiles: { total: 0, migrated: 0, alreadyPresent: 0, renamed: [], failed: [], droppedMappings: [] },
    localDeleted: false,
    localRemaining: { secrets: 0, profiles: 0 },
  };

  let s = step('read', 'Reading local data');
  const legacySecrets = legacy.loadSecrets();
  const legacyProfiles = legacy.loadProfiles();
  report.secrets.total = legacySecrets.length;
  report.profiles.total = legacyProfiles.length;
  if (legacySecrets.length > 0) await legacy.probeKeychain();
  s.done(`${legacySecrets.length} secret(s), ${legacyProfiles.length} profile(s)`);

  s = step('secrets', 'Copying secrets to the vault and verifying each one');
  const existing = new Map((await service.listSecrets({ fresh: true })).map((m) => [m.id, m]));
  const idMap = new Map(); // legacy id → provider id
  const verified = new Set(); // legacy ids safely in the provider

  let n = 0;
  for (const meta of legacySecrets) {
    n++;
    s.update?.(`${n}/${legacySecrets.length}`);
    const title = sanitizeTitle(meta.title, `Secret ${meta.id.slice(0, 8)}`);
    try {
      const value = await legacy.getValue(meta.id);
      if (value === null || value === undefined) {
        report.secrets.failed.push({ title, reason: 'Value not found in the OS keychain' });
        continue;
      }

      let targetId = ID_PATTERN.test(meta.id) ? meta.id : randomUUID();
      if (existing.has(targetId)) {
        const current = await service.getSecretValue(targetId);
        if (current === value) {
          idMap.set(meta.id, targetId);
          verified.add(meta.id);
          report.secrets.alreadyPresent++;
          continue;
        }
        targetId = randomUUID(); // same id, different content — keep both
      }

      const notes = typeof meta.notes === 'string' ? meta.notes : '';
      await service.createSecret({
        id: targetId,
        title,
        value,
        category: VALID_CATEGORIES.includes(meta.category) ? meta.category : 'other',
        notes: notes.length > LIMITS.notesLength ? notes.slice(0, LIMITS.notesLength) : notes,
        createdAt: Number.isFinite(meta.createdAt) ? meta.createdAt : undefined,
        updatedAt: Number.isFinite(meta.updatedAt) ? meta.updatedAt : undefined,
      });

      const readBack = await service.getSecretValue(targetId);
      if (readBack !== value) {
        report.secrets.failed.push({ title, reason: 'Verification failed: the value read back from the vault differs' });
        continue;
      }
      idMap.set(meta.id, targetId);
      verified.add(meta.id);
      report.secrets.migrated++;
    } catch (err) {
      report.secrets.failed.push({ title, reason: err?.message ?? String(err) });
    }
  }
  s.done(`${report.secrets.migrated} copied, ${report.secrets.alreadyPresent} already there, ${report.secrets.failed.length} failed`);

  s = step('profiles', 'Copying profiles');
  const existingProfiles = await service.listProfiles({ fresh: true });
  const byName = new Map(existingProfiles.map((p) => [p.name, p]));
  const existingIds = new Set(existingProfiles.map((p) => p.id));
  const migratedProfiles = new Set();
  const legacySecretIds = new Set(legacySecrets.map((m) => m.id));

  for (const profile of legacyProfiles) {
    const name = sanitizeTitle(profile.name, 'Migrated profile').slice(0, LIMITS.profileNameLength);
    try {
      const mappings = [];
      let incomplete = false;
      for (const m of Array.isArray(profile.mappings) ? profile.mappings : []) {
        if (!m?.envVar || !m?.secretId) continue;
        // Either migrated in this run, or (on a retry) already a provider id
        // because a previous run rewrote the remaining local profile.
        const mapped = idMap.get(m.secretId) ?? (!legacySecretIds.has(m.secretId) && existing.has(m.secretId) ? m.secretId : undefined);
        if (mapped) {
          mappings.push({ envVar: m.envVar, secretId: mapped });
        } else if (legacySecretIds.has(m.secretId)) {
          incomplete = true; // its secret failed to migrate — retry later
        } else {
          report.profiles.droppedMappings.push({ profile: name, envVar: m.envVar });
        }
      }
      if (incomplete) {
        report.profiles.failed.push({ name, reason: 'Some of its secrets could not be migrated; it stays local so you can retry' });
        continue;
      }

      const same = byName.get(name);
      if (same && sameMappings(same.mappings, mappings)) {
        migratedProfiles.add(profile.id);
        report.profiles.alreadyPresent++;
        continue;
      }
      let finalName = name;
      for (let i = 2; byName.has(finalName); i++) finalName = `${name} (migrated${i > 2 ? ` ${i - 1}` : ''})`;
      if (finalName !== name) report.profiles.renamed.push({ from: name, to: finalName });

      const id = ID_PATTERN.test(profile.id) && !existingIds.has(profile.id) ? profile.id : randomUUID();
      const created = await service.createProfile({
        id,
        name: finalName,
        mappings,
        createdAt: Number.isFinite(profile.createdAt) ? profile.createdAt : undefined,
        updatedAt: Number.isFinite(profile.updatedAt) ? profile.updatedAt : undefined,
      });
      byName.set(created.name, created);
      existingIds.add(created.id);
      migratedProfiles.add(profile.id);
      report.profiles.migrated++;
    } catch (err) {
      report.profiles.failed.push({ name, reason: err?.message ?? String(err) });
    }
  }
  s.done(`${report.profiles.migrated} copied, ${report.profiles.alreadyPresent} already there, ${report.profiles.failed.length} failed`);

  const remainingSecrets = legacySecrets.filter((m) => !verified.has(m.id));
  // Point remaining profiles at the provider ids of secrets that did migrate,
  // so a later retry can still resolve them after local copies are removed.
  const remainingProfiles = legacyProfiles
    .filter((p) => !migratedProfiles.has(p.id))
    .map((p) => ({
      ...p,
      mappings: (Array.isArray(p.mappings) ? p.mappings : []).map((m) =>
        m && idMap.has(m.secretId) ? { ...m, secretId: idMap.get(m.secretId) } : m
      ),
    }));
  report.localRemaining = { secrets: remainingSecrets.length, profiles: remainingProfiles.length };

  if (deleteLocal) {
    s = step('cleanup', 'Removing verified local copies from this computer');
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
