// Starts the SecureVault dashboard + API in this process (127.0.0.1 only).
import http from 'http';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createRuntime } from './runtime.js';
import { createApp } from './app.js';
import { JobRunner } from './jobs.js';
import { createLegacyStore } from './legacy/legacyStore.js';
import { createAzureSetup } from './azureSetup.js';
import { newToken, writeSession, clearSession, dashboardUrl } from './session.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, '..');

export const DEFAULT_PORT = 5000;
// When the default port is busy (another app, macOS AirPlay, ...) the next
// free one in this range is used automatically.
export const PORT_FALLBACK_RANGE = 10;

export function resolvePort(explicit) {
  const raw = explicit ?? process.env.SECUREVAULT_PORT;
  if (raw === undefined || raw === '') return { port: DEFAULT_PORT, explicit: false };
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${raw}`);
  return { port, explicit: true };
}

/** Listens on 127.0.0.1:port; rejects with the real error (e.g. EADDRINUSE). */
export function listen(app, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve(server);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

export async function startServer({ port: requestedPort, configDir, staticDir = path.join(rootDir, 'dist'), allowFallback } = {}) {
  const runtime = await createRuntime({ configDir });
  const version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
  const allowedOrigins = (process.env.SECUREVAULT_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const token = newToken();

  const app = createApp({
    runtime,
    jobs: new JobRunner(),
    legacy: createLegacyStore({ configDir: runtime.configStore.dir }),
    setup: createAzureSetup(runtime),
    staticDir,
    version,
    allowedOrigins,
    token,
  });

  const { port: firstPort, explicit } = resolvePort(requestedPort);
  const fallback = allowFallback ?? !explicit;
  const candidates = !fallback ? [firstPort] : Array.from({ length: PORT_FALLBACK_RANGE + 1 }, (_, i) => firstPort + i);
  let server = null;
  let lastError = null;
  for (const candidate of candidates) {
    try {
      server = await listen(app, candidate);
      break;
    } catch (err) {
      lastError = err;
      if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') throw err;
    }
  }
  if (!server) {
    const err = new Error(
      !fallback
        ? `Port ${firstPort} is already in use.`
        : `Ports ${firstPort}-${firstPort + PORT_FALLBACK_RANGE} are all in use.`
    );
    err.code = lastError?.code ?? 'EADDRINUSE';
    throw err;
  }

  const port = server.address().port;
  writeSession(runtime.configStore.dir, { port, token, pid: process.pid, version, startedAt: Date.now() });
  server.on('close', () => clearSession(runtime.configStore.dir, token));

  return {
    server,
    runtime,
    port,
    token,
    // 127.0.0.1, not "localhost": browsers try ::1 first for localhost, where
    // something else (e.g. macOS AirPlay on :5000) may be listening.
    url: dashboardUrl(port, token),
  };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    const { url } = await startServer();
    console.log(`🔒 SecureVault is running at ${url}`);
  } catch (err) {
    console.error('❌ Failed to start SecureVault:', err.message);
    process.exit(1);
  }
}
