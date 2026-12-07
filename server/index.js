// Starts the SecureVault dashboard + API in this process (127.0.0.1 only).
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { createRuntime } from './runtime.js';
import { createApp } from './app.js';
import { JobRunner } from './jobs.js';
import { createLegacyStore } from './legacy/legacyStore.js';
import { createAzureSetup } from './azureSetup.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(__dirname, '..');

export const DEFAULT_PORT = 5000;

export function resolvePort(explicit) {
  const raw = explicit ?? process.env.SECUREVAULT_PORT ?? DEFAULT_PORT;
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid port: ${raw}`);
  return port;
}

export async function startServer({ port, configDir, staticDir = path.join(rootDir, 'dist') } = {}) {
  const runtime = await createRuntime({ configDir });
  const version = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')).version;
  const allowedOrigins = (process.env.SECUREVAULT_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const app = createApp({
    runtime,
    jobs: new JobRunner(),
    legacy: createLegacyStore({ configDir: runtime.configStore.dir }),
    setup: createAzureSetup(runtime),
    staticDir,
    version,
    allowedOrigins,
  });

  const listenPort = resolvePort(port);
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(listenPort, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });

  if (!runtime.auth.persistence.available) {
    console.warn(
      'ℹ️  The OS-protected token cache is not available on this machine, so your Azure sign-in\n' +
        '   lasts only while the dashboard runs. `securevault run` will then need the Azure CLI method.'
    );
  }
  return { server, runtime, port: listenPort, url: `http://localhost:${listenPort}` };
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
if (isMain) {
  try {
    const { url } = await startServer();
    console.log(`🔒 SecureVault is running at ${url}`);
  } catch (err) {
    if (err?.code === 'EADDRINUSE') {
      console.error(`❌ Port ${resolvePort()} is already in use. Is SecureVault already running?`);
    } else {
      console.error('❌ Failed to start SecureVault:', err.message);
    }
    process.exit(1);
  }
}
