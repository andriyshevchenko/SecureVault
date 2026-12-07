// Per-launch API session token.
//
// The dashboard API can create cloud resources and change what
// `securevault run` injects, so it must not be usable by other local users or
// processes just because they can reach 127.0.0.1. Each launch generates a
// random token, stores it in a file only the current OS user can read, and
// hands it to the browser in the URL fragment (fragments are never sent to a
// server or written to logs). Every API call must present it.
import fs from 'fs';
import path from 'path';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { writeFileAtomic } from './config.js';

export const SESSION_FILE = 'session.json';
export const TOKEN_HEADER = 'x-securevault-token';

export function newToken() {
  return randomBytes(32).toString('base64url');
}

export function tokensEqual(expected, provided) {
  if (typeof provided !== 'string' || provided.length === 0) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function sessionPath(configDir) {
  return path.join(configDir, SESSION_FILE);
}

export function writeSession(configDir, session) {
  writeFileAtomic(sessionPath(configDir), JSON.stringify(session));
}

export function readSession(configDir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(sessionPath(configDir), 'utf8'));
    if (parsed && typeof parsed.token === 'string' && Number.isInteger(parsed.port)) return parsed;
  } catch {
    // missing or unreadable: no session
  }
  return null;
}

/** Removes the session file, but only if it still belongs to this process. */
export function clearSession(configDir, token) {
  const current = readSession(configDir);
  if (current && current.token === token) fs.rmSync(sessionPath(configDir), { force: true });
}

export function dashboardUrl(port, token) {
  return `http://127.0.0.1:${port}/${token ? `#token=${token}` : ''}`;
}

/** Proof that a server knows the session token, without revealing it. */
export function sessionProof(token, nonce) {
  return createHmac('sha256', token).update(`securevault-session:${nonce}`).digest('base64url');
}

/**
 * Checks whether a SecureVault dashboard from a previous launch is still
 * running. The CLI sends a random nonce and expects an HMAC of it keyed with
 * the session token: only the real dashboard can answer, and the token itself
 * is never sent to whatever is listening on the port.
 */
export async function findRunningDashboard(configDir, { fetchImpl = globalThis.fetch, timeoutMs = 2000 } = {}) {
  const session = readSession(configDir);
  if (!session) return null;
  const nonce = randomBytes(16).toString('base64url');
  try {
    const res = await fetchImpl(`http://127.0.0.1:${session.port}/api/session?nonce=${nonce}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    return tokensEqual(sessionProof(session.token, nonce), body?.proof) ? session : null;
  } catch {
    return null;
  }
}
