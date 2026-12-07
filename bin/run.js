#!/usr/bin/env node

import spawn from 'cross-spawn';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { createRuntime } from '../server/runtime.js';
import { ErrorCodes } from '../server/errors.js';

export function parseArgs(args) {
  const commandParts = [];
  let profileName = null;
  let detach = false;
  let allowMissing = false;
  let passthrough = false;

  for (let i = 0; i < args.length; i++) {
    if (passthrough) {
      commandParts.push(args[i]);
      continue;
    }
    // First `--` ends SecureVault's own flag parsing; the rest is the child
    // command verbatim (so it can carry its own --profile/--detach flags).
    if (args[i] === '--') {
      passthrough = true;
    } else if (args[i] === '--profile' && i + 1 < args.length) {
      profileName = args[i + 1];
      i++; // skip the profile value
    } else if (args[i].startsWith('--profile=')) {
      profileName = args[i].slice('--profile='.length);
    } else if (args[i] === '--detach') {
      detach = true;
    } else if (args[i] === '--allow-missing') {
      allowMissing = true;
    } else {
      commandParts.push(args[i]);
    }
  }

  return { commandParts, profileName, detach, allowMissing };
}

function explain(err) {
  switch (err?.code) {
    case ErrorCodes.NOT_CONFIGURED:
      return 'SecureVault is not connected to a vault yet. Run `securevault` to open the dashboard and finish setup.';
    case ErrorCodes.AUTH_REQUIRED:
      return 'Your Azure sign-in is missing or expired. Run `securevault` to open the dashboard and sign in.';
    default:
      return err?.message ?? String(err);
  }
}

export async function runCommand(args, { runtimeFactory = createRuntime } = {}) {
  const { commandParts, profileName, detach, allowMissing } = parseArgs(args);

  if (!profileName) {
    console.error('Error: --profile <name> is required.');
    return 1;
  }

  if (commandParts.length === 0) {
    console.error('Error: No command specified.');
    return 1;
  }

  // Resolve secrets from the configured provider. Sign-in is silent only: a
  // background command never opens a browser.
  let resolved;
  let runtime = null;
  try {
    runtime = await runtimeFactory();
    resolved = await runtime.getService().resolveProfileEnv(profileName);
  } catch (err) {
    const noCache =
      err?.code === ErrorCodes.AUTH_REQUIRED && runtime?.auth?.persistence?.available === false && runtime.auth.settings?.().method !== 'azure-cli';
    console.error(
      `Error: ${
        noCache
          ? 'This computer has no usable OS credential store (Keychain / keyring / DPAPI), so the dashboard sign-in cannot be shared with other commands. ' +
            'Unlock or install a keyring, or sign in with the "Azure CLI" method in the dashboard.'
          : explain(err)
      }`
    );
    if (err?.code !== ErrorCodes.NOT_FOUND) console.error('The command was not started.');
    return 1;
  }

  if (resolved.missing.length > 0) {
    if (!allowMissing) {
      console.error(
        `Error: ${resolved.missing.length} secret(s) of profile "${profileName}" no longer exist: ${resolved.missing.join(', ')}.\n` +
          'Fix the profile in the dashboard, or pass --allow-missing to run without them.'
      );
      return 1;
    }
    for (const envVar of resolved.missing) {
      console.warn(`Warning: The secret mapped to env var "${envVar}" no longer exists. Skipping (--allow-missing).`);
    }
  }

  if (resolved.injected.length > 0) {
    console.log(`Injecting ${resolved.injected.length} environment variable(s): ${resolved.injected.join(', ')}`);
  } else {
    console.log('No environment variables injected.');
  }

  const childEnv = { ...process.env, ...resolved.env };

  // cross-spawn handles Windows argument quoting and .cmd/.bat resolution
  // correctly without shell:true, so args with spaces are preserved and no
  // shell metacharacter injection is possible.
  if (detach) {
    const child = spawn(commandParts[0], commandParts.slice(1), {
      env: childEnv,
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    console.log(`Launched detached process (PID ${child.pid})`);
    return 0;
  }

  const child = spawn(commandParts[0], commandParts.slice(1), {
    env: childEnv,
    stdio: 'inherit',
  });

  return new Promise((resolvePromise) => {
    child.on('error', (err) => {
      console.error(`Error: Failed to start command "${commandParts.join(' ')}": ${err.message}`);
      resolvePromise(127);
    });
    child.on('close', (code) => {
      resolvePromise(code ?? 1);
    });
  });
}

// Allow standalone execution
const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && __filename === resolve(process.argv[1])) {
  process.exit(await runCommand(process.argv.slice(2)));
}
