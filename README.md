# SecureVault

[![npm version](https://badge.fury.io/js/@mcborov01%2Fsecurevault.svg)](https://www.npmjs.com/package/@mcborov01/securevault)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A secret manager that keeps your secrets in **Azure Key Vault in your own subscription** — nothing sensitive is stored on your computer. A local dashboard handles everything (sign-in, setup, migration, managing secrets), and a CLI injects secrets into any command as environment variables.

## Why SecureVault?

- **No more `.env` files** — secrets live in Azure Key Vault, not in plain text on disk
- **Nothing sensitive on the machine** — no secret values, no secret metadata, no tokens written by SecureVault
- **One-click setup** — bring an Azure subscription; SecureVault creates and secures the vault for you
- **Environment injection** — run any command with secrets injected as env vars
- **Works across computers** — sign in on a second machine, pick the same subscription, and it connects to the same vault

## Quick start

```bash
npm install -g @mcborov01/securevault
securevault
```

The dashboard opens at `http://localhost:5000`. Then, all in the browser:

1. **Sign in to Azure** — with your browser, with a device code (for remote desktop / SSH), or by reusing an `az login` session.
2. **Choose a subscription and region** — the dashboard lists every subscription you can access. Press **Set up vault**.
3. **Migrate** (only if you used SecureVault 2.x) — your old keychain secrets and profiles are copied to the vault, verified, and removed from this computer.

The only thing you need beforehand is an Azure subscription (a free or pay-as-you-go one is enough).

### Upgrading from 2.x

Update the package and run `securevault`. The dashboard walks you through sign-in and vault setup, then offers the one-time migration of your existing secrets and profiles. Each value is read back from Key Vault and compared before the local copy is removed; anything that fails stays local and can be retried. Re-running the migration is safe.

## CLI

```bash
securevault                                   # Start the dashboard and open it in the browser
securevault --port 5050 --no-open             # Custom port, don't open a browser (or SECUREVAULT_PORT)
securevault run --profile <name> -- <cmd>     # Run a command with the profile's secrets as env vars
securevault run <cmd> --profile <name> --detach  # Launch detached, return immediately
securevault list                              # List secret titles (never values)
securevault profiles                          # List profiles and their env var names
securevault health                            # Check setup, Azure sign-in and vault access
securevault --help
```

`securevault run` signs in silently from the dashboard's session and never opens a browser by itself. If the Azure session has ended, it stops and tells you to sign in from the dashboard.

### Environment profiles

Create profiles in the dashboard (**Profiles** tab) to map secrets to environment variable names, then:

```bash
securevault run --profile dev -- node server.js
securevault run --profile production -- docker compose up
securevault run --profile aws -- terraform apply
```

SecureVault fetches the values from Key Vault at run time and injects them into the child process. stdout/stderr are passed through and the exit code is forwarded.

## What gets created in Azure

| Resource | Details |
|---|---|
| Resource group | `securevault-rg` (configurable), tagged `managed-by=securevault` |
| Key Vault | `securevault-<random>`, Standard SKU, **Azure RBAC** authorization (no access policies), **soft delete** with 90-day retention, **purge protection** on |
| Role assignment | **Key Vault Secrets Officer** for your account, scoped to that vault only |

If a vault tagged `managed-by=securevault` already exists in the subscription (for example, created from another computer), it is reused instead of creating a new one. Cost is typically a few cents a month (Key Vault Standard charges per 10,000 operations).

To create the role assignment your account needs **Owner** or **User Access Administrator** on the subscription. The person who created the subscription has this by default.

## Security model

**Where data lives**

- Secret values, secret metadata (title, category, notes, preview) and profiles are all stored **inside Key Vault secrets**. Metadata is not kept in Key Vault tags, because tags are visible to anyone with the read-only "Key Vault Reader" role.
- Locally, SecureVault keeps only non-secret settings (`config.json`: which vault and subscription, and the sign-in method) and an Azure *authentication record* (account name and tenant, no tokens).
- Azure tokens are held by Microsoft's MSAL token cache in the **OS-protected store**: DPAPI on Windows, Keychain on macOS, libsecret on Linux. If no protected store is available, tokens stay **in memory** for the lifetime of the dashboard. SecureVault never falls back to an unencrypted token file.

**Azure session**

- SecureVault does not manage the session lifetime: there are no custom expirations and no forced re-logins. Token refresh and session length are governed by your Entra ID policies (refresh-token lifetime, Conditional Access sign-in frequency). When Entra ID requires a new sign-in, the dashboard asks for one.
- Background work (`securevault run`, API calls) is silent-only and never pops up a login.
- **Sign out** in the dashboard forgets the account in SecureVault. It does not sign you out of Azure elsewhere.

**Vault**

- Least privilege: only your account gets data-plane access ("Key Vault Secrets Officer"), scoped to the one vault.
- Deleting a secret is a soft delete. It stays recoverable for 90 days and cannot be purged early (purge protection), which guards against accidental or malicious deletion.

**Local dashboard / API**

- Listens on `127.0.0.1` only. The dashboard and API share one origin, and no CORS headers are sent.
- A `Host` header allow-list blocks DNS-rebinding attacks.
- Every state-changing request must carry `X-SecureVault-Request: 1`. Browsers cannot send that header cross-origin without a CORS preflight, which is never approved, so other websites cannot forge requests (CSRF). A request with a foreign `Origin` is rejected.
- Strict Content-Security-Policy, `X-Frame-Options: DENY`, `no-store` on API responses.
- **Raw secret values are never returned by any endpoint.** The UI shows only a short prefix of long values so you can recognise them.

## API

Served by the dashboard process (default `http://localhost:5000`). Write requests need the header `X-SecureVault-Request: 1`.

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/secrets` | List secrets (metadata + short preview, never values) |
| `POST` | `/api/secrets` | Create a secret `{id, title, value, category, notes?}` |
| `PUT` | `/api/secrets/:id` | Update a secret (partial) |
| `DELETE` | `/api/secrets/:id` | Delete a secret (soft delete in Key Vault) |
| `GET` | `/api/profiles` | List profiles |
| `POST` | `/api/profiles` | Create a profile `{id, name, mappings: [{envVar, secretId}]}` |
| `PUT` | `/api/profiles/:id` | Update a profile |
| `DELETE` | `/api/profiles/:id` | Delete a profile |
| `GET` | `/api/status` | Setup, sign-in and migration status |
| `GET` | `/api/health` | Health check |

Setup endpoints used by the dashboard: `/api/auth/login|cancel|logout`, `/api/azure/subscriptions`, `/api/azure/locations`, `/api/setup/provision`, `/api/setup/disconnect`, `/api/migration`, `/api/jobs/:id`.

## Architecture

```
dashboard (React) ──► server/app.js ──► VaultService ──► SecretProvider
                                         (validation,        │
securevault run ──────► runtime.js ─────► profiles, …)       ├─ Azure Key Vault  (server/providers/azure)
                                                             └─ in-memory        (tests only)
```

Secret storage is behind a small provider contract (`server/providers/provider.js`). Business rules live in `VaultService`, so adding another backend (AWS Secrets Manager, GCP Secret Manager, HashiCorp Vault, …) means implementing eight storage methods and registering a factory in `server/runtime.js`.

## System requirements

- **Node.js** 20+ and **npm** 10+
- An Azure subscription
- Optional: on Linux, a running Secret Service (GNOME Keyring / KWallet) so the Azure sign-in is remembered between commands. Without it, sign in with the **Azure CLI** method so that `securevault run` works from other terminals.

Local files (non-secret) are in:
- Windows: `%LOCALAPPDATA%\SecureVault\`
- macOS: `~/Library/Application Support/SecureVault/`
- Linux: `$XDG_CONFIG_HOME/securevault/`

## Development

```bash
git clone https://github.com/andriyshevchenko/SecureVault.git
cd SecureVault
npm install
npm run build && npm run server   # dashboard + API on http://localhost:5000
# or, with hot reload:
npm run server:dev                # API on :5000
npm run dev                       # UI on :5173 (proxies /api to :5000)
npm test                          # frontend tests
npm run test:server               # backend tests
npm run lint
```

## Uninstalling

```bash
npm uninstall -g @mcborov01/securevault
```

Your secrets stay in your Key Vault. To remove everything, delete the `securevault-rg` resource group in the Azure portal. Because purge protection is on, the vault's name stays reserved for 90 days.

## License

MIT
