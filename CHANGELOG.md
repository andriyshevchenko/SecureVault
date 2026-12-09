# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.0.0] - 2026-02-18

### Added
- Initial release of SecureVault
- React-based frontend with modern UI
- Express backend with OS keychain integration
- Support for multiple secret categories (Password, API Key, Token, Certificate, Note, Other)
- Search and filter functionality
- Copy to clipboard feature
- Comprehensive unit tests for frontend
- Backend unit and E2E tests with real keychain integration
- GitHub Actions CI/CD workflows
- NPM global package installation
- CLI command: `securevault`
- Full documentation

### Features
- Secure storage using OS native keychain (macOS, Windows, Linux)
- Fallback to in-memory storage when keychain unavailable
- REST API for secret management
- Beautiful dark-themed UI with animations
- Cross-platform support
- Single command installation and execution

### Security
- No cloud storage - all data stays local
- Secrets encrypted using OS keychain
- CORS-enabled API for localhost only
- No external dependencies for secret storage

### Removed
- Docker support (replaced with direct NPM installation)
- Docker-related files and scripts
- OS boot integration scripts (focus on robust CLI command)

## [1.0.1] - 2026-02-18

### Fixed
- **Secret Persistence**: Secrets now persist between server restarts. Secret metadata (title, category, notes, timestamps) is now saved to a local JSON file in the user's home directory, ensuring secrets remain accessible after the application restarts. This fixes the issue where secrets were becoming inaccessible on Windows 11 and other platforms after restarting the application.

### Changed
- Secret metadata storage location is now platform-specific with environment variable support:
  - Windows: `%LOCALAPPDATA%\SecureVault\metadata.json` (respects `LOCALAPPDATA` environment variable)
  - macOS: `~/Library/Application Support/SecureVault/metadata.json`
  - Linux: `$XDG_CONFIG_HOME/securevault/metadata.json` (respects `XDG_CONFIG_HOME` environment variable)
- Metadata file now has restrictive permissions (0o600 on POSIX systems) for enhanced security
- Metadata writes use atomic file replacement to prevent corruption on crashes

### Improved
- Metadata persistence uses synchronous atomic writes for reliability and simplicity
- Added validation for loaded metadata to handle corrupted files gracefully
- Extracted persistence functions to separate module for better testability

## [3.2.0] - 2026-12-09

### Added
- More secret types: OAuth Client Secret, Connection String, Webhook URL, SSH Key, Encryption Key, License Key, Recovery Codes and Crypto Wallet. "Note" is now labelled "Secure Note".
- Keys, certificates, recovery codes, wallets and notes are entered in a multi-line field that keeps line breaks. The field stays blurred until you press "Show".
- Short hints under the value field for some types, e.g. "include the BEGIN/END lines".

### Changed
- The category filter shows only the types you actually use.
- No preview of the first characters is kept for Recovery Codes, Crypto Wallet and Encryption Key.

## [3.1.1] - 2026-12-09

### Fixed
- The "Create a new subscription for SecureVault" choice is now always shown. When it is not possible for your account, or the billing check failed, it is disabled with the reason, instead of being hidden.

## [3.1.0] - 2026-12-09

### Added
- **Create a dedicated Azure subscription from the dashboard.** The option is shown when your billing account allows it (Microsoft Customer Agreement, including most new individual pay-as-you-go accounts). Enter the name, billing account, region, monthly budget and alert emails. SecureVault creates the subscription, waits for your access and continues with the vault. A retry never creates a second subscription.
- **Monthly budget with email alerts** at 50%, 80% and 100% and on forecast overrun, set during setup. It is required for a new subscription and optional for an existing one. The budget and its alert emails are shown in Settings, with a link to the subscription's costs.
- A setup step can finish with a warning. A budget that cannot be set does not fail the setup.

### Changed
- For older individual pay-as-you-go accounts, the dashboard explains why the subscription has to be created once in the portal.

## [3.0.0] - 2026-12-07

### Changed (breaking)
- **Secrets now live in a secret provider instead of on the local machine.** The first provider is **Azure Key Vault** in your own subscription. Secret values, secret metadata and profiles are all stored there; SecureVault keeps only non-secret settings locally.
- The dashboard and the API are served by a single process on `http://127.0.0.1:5000`, or the next free port (fixed with `--port` / `SECUREVAULT_PORT`). The separate API port 3001 is gone.
- Every API request must include the per-launch session token (`X-SecureVault-Token`, stored in `session.json`).
- Requires Node.js 22+ (required by the Azure SDK).
- `securevault run` no longer starts the command when a mapped secret is missing; pass `--allow-missing` to opt in.
- Secret and profile ids must be lowercase (Key Vault names are case-insensitive).
- `securevault list` / `profiles` / `run` talk to the vault directly and no longer need the dashboard to be running.

### Added
- Guided setup in the dashboard, with no console needed:
  - Azure sign-in with the browser, a device code, or an existing Azure CLI session.
  - A subscription picker covering every directory you can access.
  - One-click provisioning of a hardened Key Vault (RBAC, soft delete, purge protection) and a vault-scoped "Key Vault Secrets Officer" role assignment.
  - Reuse of **your own** existing SecureVault vault (tagged with your object id), so a second computer connects to the same vault. Vaults of other users in a shared subscription are never picked up.
  - Permissions are checked before anything is created; an existing resource group is used as-is.
- One-time **migration** of 2.x data (OS keychain + `metadata.json` / `profiles.json`) into the vault. It is idempotent, every value is verified by read-back, and local copies are removed only after verification. Failed items stay local for a retry.
- Settings dialog showing the account, the vault, a link to the Azure portal, sign-out and disconnect.
- Provider abstraction (`server/providers/provider.js`) with business rules centralised in `VaultService`.
- `securevault` opens the dashboard in the browser automatically (`--no-open` to skip). If it is already running, it opens the running one.

### Security
- No secret values, metadata or tokens are written to disk by SecureVault. Azure tokens are kept by MSAL in the OS-protected store (DPAPI / Keychain / libsecret), or in memory only, never in an unencrypted file.
- SecureVault does not manage the Azure session lifetime; Entra ID policies do. Background operations never trigger an interactive login.
- Per-launch API session token: other local users and processes, and other websites, cannot use the API.
- DNS-rebinding protection (Host allow-list), Origin check, a strict CSP with no third-party hosts (fonts bundled) and anti-framing headers. CORS removed.
- The OS token store is probed at start-up; a broken keyring can no longer crash the process.
- All tokens are requested with CAE, so Key Vault and ARM share one token cache.
- Subscriptions in other directories (guest / multi-tenant accounts) get tokens for their own tenant.
- Input limits for titles, notes, values (24 KiB) and env var names.
- Removed the unused GitHub Spark runtime and Vite plugin. In the browser it posted page URLs to `/_spark/*` and to the parent frame; in dev it proxied requests to the GitHub API with `$GITHUB_TOKEN`; and it shipped a 1.6 MB deploy proxy in the npm package.

### Reliability
- Every write re-reads what it changes from the vault, so a stale cache cannot resurrect a deleted secret or undo a change made on another computer. Deleted names are never auto-recovered.
- `run` refuses to choose between duplicate profile names and never injects a value whose secret was deleted.
- Browser sign-in can be cancelled and times out; going offline is no longer reported as an expired session.
- The dashboard no longer gets stuck when a job is interrupted, a sign-in poll fails or the vault becomes inaccessible ("Use another account", "Account & vault" on the error page).

### Removed
- Local secret storage in the OS keychain (`keytar` is now optional and used only to read 2.x data during migration).
- `cors` and `http-server` dependencies.

## [2.1.2] - 2026-09-19

### Fixed
- `install-skill --codex` now writes to `~/.codex/skills/securevault/SKILL.md`, the location the Codex CLI reads personal skills from, instead of `~/.agents/skills/`.

## [2.1.1] - 2026-09-19

### Fixed
- `install-skill --copilot` now writes to the correct GitHub Copilot personal skills path `~/.copilot/skills/securevault/SKILL.md` (a standard `SKILL.md` agent skill), instead of the wrong `~/.copilot/instructions/` location. All three agents (Claude, Copilot, Codex) now use the same `SKILL.md` skill format.

## [2.1.0] - 2026-09-18

### Added
- `securevault install-skill` / `securevault uninstall-skill`: opt-in commands that install an AI-agent skill teaching Claude Code, GitHub Copilot, and OpenAI Codex to inject secrets via `securevault run --profile` instead of reading `.env` files. Auto-detects installed agents and supports `--claude`, `--copilot`, `--codex`, `--all`, `--path <dir>`, and `--force`. Nothing is written unless you run the command, and it prints exactly which files it writes.

## [2.0.2] - 2026-09-18

### Fixed
- The `securevault` dashboard launcher now waits until the backend and frontend actually respond before printing "SecureVault is running", instead of printing it after a fixed delay while the site was still starting up.
- A busy port now produces a clear "port already in use" message and a non-zero exit, instead of a raw `EADDRINUSE` stack trace.
- Shutdown now terminates the whole child process tree on Windows, so the backend and static server no longer orphan and keep holding their ports after exit.

## [2.0.1] - 2026-09-18

### Security
- Drastically reduced the dependency surface that end users install. Only the actual runtime dependencies (`express`, `cors`, `keytar`, `cross-spawn`, `http-server`) remain in `dependencies`; the entire frontend build toolchain (React, Radix UI, Vite, Tailwind, three, d3, etc.) — which is bundled into `dist/` at build time and never used at runtime — moved to `devDependencies`. This removes all previously reported high/moderate vulnerabilities from a production install (`npm audit --omit=dev` reports 0).

### Fixed
- Publishing no longer builds during `npm ci` (removed the `prepare` script that triggered a redundant, occasionally segfaulting `vite build` on CI). The build now runs once via the explicit CI step.

## [2.0.0] - 2026-09-18

### BREAKING
- Raw secret values are no longer exposed by the HTTP API. Removed `GET /api/secrets/:id/value` and `GET /api/profiles/:id/resolve`. Secret values leave the OS keychain only at `securevault run` time, injected as environment variables into the child process.
- The web UI no longer reveals or copies raw secret values. It now shows only a short prefix (the first few characters, and only for sufficiently long secrets) so you can verify the correct secret is stored.
- The OS keychain is now mandatory. SecureVault refuses to start (and `securevault run` aborts) if the keychain is unavailable. The previous silent in-memory fallback has been removed — it could lose secrets on restart and gave a false sense of security.
- The edit form no longer prefills the secret value. Leave it blank to keep the current value, or type a new one to replace it.

### Added
- Secret metadata now includes a non-sensitive `preview` (computed at write time) for UI verification. The value's length is never exposed.
- `securevault run` supports a `--` separator so the wrapped command can carry its own flags, e.g. `securevault run --profile dev -- mytool --profile prod`.

### Fixed
- **Windows argument handling**: `securevault run` no longer mangles command arguments that contain spaces or quotes. Commands are spawned via `cross-spawn` with proper argument boundaries and without an intermediate shell, fixing e.g. `terraform apply -var "region us-east"`.
- `repository.url` in `package.json` now points to the correct repository.

### Security
- No API endpoint returns raw secret values under any circumstances.
- Keychain errors during `securevault run` are now fatal instead of silently injecting empty values.

## [Unreleased]

### Planned
- Import/export functionality
- Secret sharing between users
- Password strength indicator
- Auto-lock after inactivity
- Browser extension
- Tray icon support
- More secret providers (AWS Secrets Manager, GCP Secret Manager, HashiCorp Vault)
- Optional Key Vault diagnostic logs (audit trail) and IP-restricted network access
