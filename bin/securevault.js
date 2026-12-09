#!/usr/bin/env node

import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const rootDir = join(__dirname, '..');

const VERSION = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version;

function printHelp() {
  console.log(`
TOOL: SecureVault v${VERSION}
PURPOSE: Secret manager. Secrets are stored in Azure Key Vault (nothing sensitive is kept on this computer). Injects secrets as environment variables into any command via profiles.
SECURITY: Raw secret values are never returned by the API and never printed by SecureVault. A value leaves the vault only when "securevault run --profile" injects it into a command. Note: whatever runs under your account (including an AI agent) can still make an injected command print its environment, so treat profiles as granting access.

COMMANDS:
  securevault                               Start the dashboard (http://127.0.0.1:5000, or the next free port) and open it in the browser.
                                            If it is already running, just open it. Everything else — Azure sign-in, choosing a
                                            subscription, creating the vault, migrating old local secrets, managing secrets and
                                            profiles — is done there. Options: --port <n> (or SECUREVAULT_PORT), --no-open
  securevault run <command> --profile <name>  Execute <command> with secrets from <name> profile injected as environment variables.
                                            Use "--" before <command> (securevault run --profile <name> -- <command>) so the command keeps its own flags.
                                            Add "--detach" to launch the command in the background and return immediately.
                                            The command is not started if a mapped secret is missing, unless --allow-missing is given.
  securevault health                        Check the configuration, the Azure sign-in and access to the vault.
  securevault list                          Print all stored secret titles and categories. Does NOT print secret values.
  securevault profiles                      Print all profiles with their environment variable names.
  securevault install-skill [--claude|--copilot|--codex|--all|--path <dir>]  Install the SecureVault AI skill so your coding agent knows to inject secrets via profiles (opt-in; auto-detects installed agents).
  securevault uninstall-skill [--claude|--copilot|--codex]  Remove the installed SecureVault AI skill.
  securevault --help                        Print this message.

WORKFLOW FOR AI AGENTS:
  Step 1: Run "securevault health". If it reports that setup or sign-in is needed, ask the user to run "securevault" and finish it in the dashboard.
          Never sign in, create profiles or call the REST API on the user's behalf unless they ask you to.
  Step 2: Run "securevault profiles" to see available profiles and their env var names.
  Step 3: Run "securevault run --profile <name> -- <your-command>" to execute a command with secrets injected.
  IMPORTANT: You do NOT need secret values. Use profiles to inject them; do not print or log the injected environment.

KEY CONCEPTS:
  - Secret: a named credential (title, category, notes) stored in the vault. Created in the dashboard.
  - Profile: a named set of mappings from environment variable names to secrets. Created in the dashboard.

REST API (served by the running dashboard). Every request except /api/health needs the header "X-SecureVault-Token: <token>";
the port and token of the running dashboard are in session.json in the SecureVault config folder (readable only by you):
  GET    /api/secrets                  List secrets (id, title, category, notes, preview, createdAt, updatedAt — NO raw values)
  POST   /api/secrets                  Create secret. Body: {id, title, value, category, notes?}
  PUT    /api/secrets/:id              Update secret. Body: partial fields to update.
  DELETE /api/secrets/:id              Delete secret. Returns 204.
  GET    /api/profiles                 List profiles (id, name, mappings[], createdAt, updatedAt)
  POST   /api/profiles                 Create profile. Body: {id, name, mappings: [{envVar, secretId}]}
  PUT    /api/profiles/:id             Update profile. Body: partial fields to update.
  DELETE /api/profiles/:id             Delete profile. Returns 204.
  GET    /api/health                   Returns {status: "ok"}

CATEGORIES (for secret creation): password, api-key, token, oauth-client, connection-string, webhook, ssh-key, encryption-key, certificate, license-key, recovery-codes, crypto-wallet, note, other
`.trim());
}

async function loadRuntime() {
  const { createRuntime } = await import('../server/runtime.js');
  return createRuntime();
}

function explain(err) {
  if (err?.code === 'NOT_CONFIGURED') return 'SecureVault is not connected to a vault yet. Run `securevault` and finish setup in the dashboard.';
  if (err?.code === 'AUTH_REQUIRED') return 'Azure sign-in is missing or expired. Run `securevault` and sign in from the dashboard.';
  return err?.message ?? String(err);
}

async function checkHealth() {
  let ok = true;
  const runtime = await loadRuntime();
  const config = runtime.config();

  if (!runtime.isConfigured()) {
    console.error('❌ Not connected to a vault yet. Run `securevault` and finish setup in the dashboard.');
    ok = false;
  } else {
    console.log(`✅ Provider: Azure Key Vault ${config.provider.vaultName} (${config.provider.vaultUri})`);
  }

  const auth = await runtime.auth.status({ verify: true });
  if (auth.signedIn) {
    console.log(`✅ Signed in to Azure as ${auth.account?.username ?? 'unknown'} (${auth.method})`);
  } else {
    ok = false;
    console.error(`❌ ${auth.expired ? 'Azure sign-in expired' : 'Not signed in to Azure'}. Run \`securevault\` and sign in from the dashboard.`);
  }
  if (auth.method === 'azure-cli') {
    console.log('ℹ️  Signed in through Azure CLI: its own token cache is used');
  } else {
    console.log(
      auth.persistence.available
        ? '✅ Sign-in is remembered in the OS-protected credential store'
        : `⚠️  No usable OS-protected credential store (${runtime.auth.persistence.reason ?? 'unavailable'}): browser/device-code sign-in lasts only while the dashboard runs, so \`securevault run\` cannot use it`
    );
  }

  if (ok) {
    try {
      await runtime.getService().provider.check();
      console.log('✅ The vault is reachable and you have access');
    } catch (err) {
      ok = false;
      console.error(`❌ Vault check failed: ${explain(err)}`);
    }
  }

  try {
    const { createLegacyStore } = await import('../server/legacy/legacyStore.js');
    const { inspectLegacy } = await import('../server/migration.js');
    const legacy = inspectLegacy(createLegacyStore({ configDir: runtime.configStore.dir }));
    if (legacy.found) {
      console.log(`ℹ️  ${legacy.secrets} secret(s) / ${legacy.profiles} profile(s) are still stored locally — migrate them from the dashboard.`);
    }
  } catch {
    // informational only
  }

  process.exit(ok ? 0 : 1);
}

async function listSecrets() {
  try {
    const secrets = await (await loadRuntime()).getService().listSecrets();
    if (secrets.length === 0) {
      console.log('No secrets stored. Add one in the dashboard (run `securevault`).');
      return;
    }
    console.log(`Found ${secrets.length} secret(s):\n`);
    for (const s of secrets) {
      console.log(`  • ${s.title} (${s.category}) — updated ${new Date(s.updatedAt).toLocaleDateString()}`);
    }
  } catch (err) {
    console.error(`❌ Could not list secrets: ${explain(err)}`);
    process.exit(1);
  }
}

async function listProfiles() {
  try {
    const profiles = await (await loadRuntime()).getService().listProfiles();
    if (profiles.length === 0) {
      console.log('No profiles yet. Create one in the dashboard (run `securevault`).');
      return;
    }
    console.log(`Found ${profiles.length} profile(s):\n`);
    for (const p of profiles) {
      console.log(`  📋 ${p.name} (${p.mappings.length} var${p.mappings.length !== 1 ? 's' : ''})`);
      for (const m of p.mappings) {
        console.log(`     ${m.envVar} → [secret]`);
      }
    }
    console.log(`\nUsage: securevault run --profile <name> -- <command>`);
  } catch (err) {
    console.error(`❌ Could not list profiles: ${explain(err)}`);
    process.exit(1);
  }
}

function openBrowser(url) {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true, windowsHide: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Opening the browser is a convenience only.
  }
}

function optionValue(args, name) {
  const inline = args.find((a) => a.startsWith(`${name}=`));
  if (inline) return inline.slice(name.length + 1);
  const i = args.indexOf(name);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : undefined;
}

// Check for subcommands
const args = process.argv.slice(2);
const cmd = args[0] && !args[0].startsWith('-') ? args[0] : undefined;

if (cmd === 'run') {
  const { runCommand } = await import('./run.js');
  process.exit(await runCommand(args.slice(1)));
}

// Checked against the raw args (after `run`, whose child command may carry its own flags).
if (args.includes('--help') || args.includes('-h') || cmd === 'help') {
  printHelp();
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  console.log(`SecureVault v${VERSION}`);
  process.exit(0);
}

if (cmd === 'health') {
  await checkHealth();
  process.exit(0);
}

if (cmd === 'list') {
  await listSecrets();
  process.exit(0);
}

if (cmd === 'profiles') {
  await listProfiles();
  process.exit(0);
}

if (cmd === 'install-skill') {
  const { installSkill } = await import('./skill.js');
  process.exit(await installSkill(args));
}

if (cmd === 'uninstall-skill') {
  const { uninstallSkill } = await import('./skill.js');
  process.exit(await uninstallSkill(args));
}

if (cmd) {
  console.error(`Unknown command: ${cmd}. Run \`securevault --help\`.`);
  process.exit(1);
}

const noOpen = args.includes('--no-open');
const { resolveConfigDir } = await import('../server/config.js');
const { findRunningDashboard, dashboardUrl } = await import('../server/session.js');
const configDir = resolveConfigDir();

// Already running (e.g. started from another terminal)? Just open it. The
// token check guarantees it is really our dashboard, not something squatting
// on the port.
const running = await findRunningDashboard(configDir);
if (running) {
  const url = dashboardUrl(running.port, running.token);
  console.log(`✅ SecureVault is already running: ${url}`);
  if (!noOpen) openBrowser(url);
  process.exit(0);
}

console.log('🔒 Starting SecureVault...\n');
const { startServer } = await import('../server/index.js');

let started;
try {
  started = await startServer({ port: optionValue(args, '--port'), configDir });
} catch (err) {
  if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
    console.error(`❌ ${err.message} Close the program using it, or start SecureVault on another port: securevault --port 5050`);
  } else {
    console.error('❌ Failed to start SecureVault:', err.message);
  }
  process.exit(1);
}

console.log(`✅ SecureVault is running: ${started.url}`);
console.log('   Sign in, set up the vault and manage secrets in the browser. Press Ctrl+C to stop.\n');
if (!noOpen) openBrowser(started.url);

const shutdown = () => {
  console.log('\n🛑 Shutting down SecureVault...');
  started.server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
