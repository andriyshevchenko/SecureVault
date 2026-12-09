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

The dashboard opens in your browser (at `http://127.0.0.1:5000`, or the next free port). Then, all in the browser:

1. **Sign in to Azure** — with your browser, with a device code (for remote desktop / SSH), or by reusing an `az login` session.
2. **Choose a subscription and region** — the dashboard lists every subscription you can access. Or let SecureVault **create a dedicated subscription** for you, with a monthly budget and email alerts (see below). Press **Set up vault**.
3. **Migrate** (only if you used SecureVault 2.x) — your old keychain secrets and profiles are copied to the vault, verified, and removed from this computer.

The only thing you need beforehand is an Azure account. If its billing account allows it, SecureVault can create the subscription itself; otherwise you create one subscription once in the Azure portal.

### Upgrading from 2.x

1. Stop SecureVault 2.x if it is running (Ctrl+C in its window). On Windows a running 2.x keeps a file locked and the update can fail with `EBUSY`/`EPERM`.
2. `npm install -g @mcborov01/securevault` (Node.js 22 or newer).
3. Run `securevault`.

The dashboard walks you through sign-in and vault setup, then offers the one-time migration of your existing secrets and profiles:
- each value is read back from Key Vault and compared before the local copy is removed;
- anything that fails stays local and can be retried;
- re-running the migration is safe and never creates duplicates;
- if a local file is damaged, nothing is migrated or deleted, and the dashboard tells you which file.

Choose **Later** to skip it for now.

## CLI

```bash
securevault                                   # Start the dashboard (or open the running one) in the browser
securevault --port 5050 --no-open             # Fixed port, don't open a browser (or SECUREVAULT_PORT)
securevault run --profile <name> -- <cmd>     # Run a command with the profile's secrets as env vars
securevault run <cmd> --profile <name> --detach  # Launch detached, return immediately
securevault run --profile <name> --allow-missing -- <cmd>  # Run even if a mapped secret no longer exists
securevault list                              # List secret titles (never values)
securevault profiles                          # List profiles and their env var names
securevault health                            # Check setup, Azure sign-in and vault access
securevault --help
```

`securevault run` signs in silently from the dashboard's session and never opens a browser by itself. If the Azure session has ended, it stops and tells you to sign in from the dashboard. If a secret mapped in the profile no longer exists, the command is not started (unless you pass `--allow-missing`).

### Environment profiles

Create profiles in the dashboard (**Profiles** tab) to map secrets to environment variable names, then:

```bash
securevault run --profile dev -- node server.js
securevault run --profile production -- docker compose up
securevault run --profile aws -- terraform apply
```

SecureVault fetches the values from Key Vault at run time and injects them into the child process. stdout/stderr are passed through and the exit code is forwarded.

## Creating a subscription from the dashboard

If your Azure billing account is under a **Microsoft Customer Agreement** (most new individual pay-as-you-go accounts, as well as company MCA, EA and partner accounts), the dashboard offers **Create a new subscription for SecureVault**. You enter:

- the subscription name (default `SecureVault`);
- the billing account, if you have more than one;
- the region;
- a **monthly budget** and up to five email addresses for alerts.

SecureVault then creates the subscription and waits until your Owner role on it is active. It sets a monthly Cost Management budget, with emails at 50%, 80% and 100% of the limit and when the month is forecast to go over. Then it continues with the vault as usual.

- Retrying after an interruption picks up the same subscription; it never creates a second one.
- A budget only sends emails. Azure never stops resources when it is reached. SecureVault itself typically costs a few cents a month.
- For older individual pay-as-you-go accounts (Microsoft Online Services Program), Azure does not allow apps to create subscriptions. The dashboard says so, and you create one subscription once in the portal.
- You can also set the same budget on an existing subscription during setup.

## What gets created in Azure

| Resource | Details |
|---|---|
| Resource group | `securevault-rg` (configurable), tagged `managed-by=securevault` |
| Key Vault | `securevault-<random>`, Standard SKU, **Azure RBAC** authorization (no access policies), **soft delete** with 90-day retention, **purge protection** on |
| Role assignment | **Key Vault Secrets Officer** for your account, scoped to that vault only |
| Subscription *(optional)* | Created only if you choose **Create a new subscription**, billed to the billing account you pick |
| Budget *(optional)* | `securevault-monthly`: a monthly cost budget with email alerts |

The vault is tagged with your Entra ID object id. If **your** SecureVault vault already exists in the subscription (for example, you created it from another computer), it is reused. A vault created by someone else in a shared subscription is never picked up. Cost is typically a few cents a month (Key Vault Standard charges per 10,000 operations).

Your account needs **Owner**, **User Access Administrator** or **Role Based Access Control Administrator** on the subscription to grant itself access. The person who created the subscription has Owner by default. This is checked **before** anything is created, so a missing permission never leaves an unusable vault behind.

## Security model

**Where data lives**

- Secret values, secret metadata (title, category, notes, preview) and profiles are all stored **inside Key Vault secrets**. Metadata is not kept in Key Vault tags, because tags are visible to anyone with the read-only "Key Vault Reader" role.
- Locally, SecureVault keeps only non-secret settings (`config.json`: which vault and subscription, and the sign-in method) and an Azure *authentication record* (account name and tenant, no tokens).
- Azure tokens are held by Microsoft's MSAL token cache in the **OS-protected store**: DPAPI on Windows, Keychain on macOS, libsecret on Linux. The store is tested at start-up; if it is not usable, tokens stay **in memory** for the lifetime of the dashboard, and SecureVault never falls back to an unencrypted token file.
  - On macOS and Linux this store is a single Keychain / keyring item shared by every app that uses Microsoft's cache plugin. That is a limitation of the plugin.
  - The **Azure CLI** sign-in method uses Azure CLI's own token cache, which on macOS and Linux is a plain file in `~/.azure`. Prefer browser or device-code sign-in where a keyring exists.

**Azure session**

- SecureVault does not manage the session lifetime: there are no custom expirations and no forced re-logins. Token refresh and session length are governed by your Entra ID policies (refresh-token lifetime, Conditional Access sign-in frequency). When Entra ID requires a new sign-in, the dashboard asks for one.
- Background work (`securevault run`, API calls) is silent-only and never pops up a login.
- **Sign out** in the dashboard makes SecureVault forget the account and the sign-in method on this computer. It does not revoke anything or sign you out of Azure elsewhere.
- Subscriptions in other directories (guest / multi-tenant accounts) get tokens issued for that directory.

**Vault**

- Least privilege: SecureVault grants only your account data-plane access ("Key Vault Secrets Officer"), scoped to the one vault.
- Deleting a secret is a soft delete. It stays recoverable for 90 days and cannot be purged early (purge protection), which guards against accidental or malicious deletion.

**Local dashboard / API**

- Listens on `127.0.0.1` only. The dashboard and API share one origin, and no CORS headers are sent.
- **Per-launch session token.** Every API call needs `X-SecureVault-Token`. The token is random for each launch and stored in `session.json`, which only your OS user can read. The browser receives it in the URL fragment, which is never sent to a server.
  - Other local users or processes cannot use the API, and other websites cannot forge requests (CSRF).
  - Running `securevault` again opens the existing dashboard, after it proves it knows the token without revealing it, so nothing squatting on the port is trusted.
- A `Host` header allow-list blocks DNS-rebinding attacks, and a write with a foreign `Origin` is rejected.
- Strict Content-Security-Policy with no third-party hosts (fonts are bundled), `X-Frame-Options: DENY`, `no-store` on API responses.
- **Raw secret values are never returned by any endpoint.** The UI shows only a short prefix of long values so you can recognise them. Anything that runs as your user can still use `securevault run` to make a command print its environment, so treat profiles as granting access.

## API

Served by the running dashboard. Every request except `/api/health` needs the header `X-SecureVault-Token: <token>`. The port and token of the running dashboard are in `session.json` in the config folder (see below).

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

- **Node.js** 22+ and **npm** 10+
- An Azure subscription
- So that the Azure sign-in is remembered between commands, SecureVault needs a working OS credential store: built in on Windows and macOS; on Linux a running Secret Service (GNOME Keyring / KWallet). Without it, browser and device-code sign-ins last only while the dashboard is open, and `securevault health` and the sign-in screen tell you so. In that case the **Azure CLI** method is the alternative (see the note on its token files above).

Local files (non-secret) are in:
- Windows: `%LOCALAPPDATA%\SecureVault\`
- macOS: `~/Library/Application Support/SecureVault/`
- Linux: `$XDG_CONFIG_HOME/securevault/`

## Development

```bash
git clone https://github.com/andriyshevchenko/SecureVault.git
cd SecureVault
npm install
npm run build && npm run server   # dashboard + API on http://127.0.0.1:5000 (URL with token is printed)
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
