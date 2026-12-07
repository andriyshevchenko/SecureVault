# SecureVault: run commands with secrets from the vault

SecureVault stores secrets (API keys, tokens, database passwords, cloud
credentials) in the user's Azure Key Vault — not in `.env` files and not on the
local disk. SecureVault never returns raw secret values over its API and never
prints them. A secret leaves the vault only when SecureVault injects it as an
environment variable into a command at run time.

## When to use this

Use SecureVault whenever a command needs a secret. Do **not** read `.env` files,
and do **not** ask the user to paste secret values — inject them with a profile
instead.

## Run a command with secrets

```bash
securevault run --profile <name> -- <command> [args...]
```

The `--` separates SecureVault's own flags from the command, so the command
keeps its own flags. SecureVault resolves each variable mapped in the profile
from the vault, sets it in the child process environment, then runs the
command and forwards its stdout/stderr and exit code.

Examples:

```bash
securevault run --profile dev -- node server.js
securevault run --profile production -- docker compose up
securevault run --profile aws -- terraform apply
```

## Discover what's available

- `securevault profiles` — list profiles and their env-var names (values are NOT shown).
- `securevault list` — list stored secret titles and categories (values are NOT shown).
- `securevault health` — verify setup, the Azure sign-in and access to the vault.

## Important

- You do not need raw secret values. Use profiles to inject them into
  commands, and never print, log or echo the injected environment.
- If a required profile or secret does not exist, tell the user to create it in
  the SecureVault dashboard (run `securevault` with no arguments) — do not fall
  back to a `.env` file.
- If `securevault run` or `securevault health` reports that setup or sign-in is
  needed, ask the user to run `securevault` and complete it in the dashboard.
  Never run a command with missing credentials (do not add `--allow-missing`
  unless the user asks), and never sign in, create profiles or call the
  SecureVault REST API on the user's behalf unless they ask you to.
