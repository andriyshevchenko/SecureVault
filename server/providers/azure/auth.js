// Azure (Entra ID) sign-in for SecureVault.
//
// Design rules:
//  * SecureVault never stores tokens itself. Tokens live in MSAL's token
//    cache, persisted by @azure/identity-cache-persistence in the OS-protected
//    store (Windows DPAPI, macOS Keychain, Linux libsecret). When that store is
//    unavailable the cache stays in memory for the lifetime of the dashboard
//    process only — we never fall back to an unencrypted file.
//  * SecureVault does not manage the session lifetime: no custom expiry, no
//    forced re-authentication, no token revocation. Access-token refresh and
//    session length are governed entirely by Entra ID (refresh-token lifetime,
//    Conditional Access sign-in frequency, ...). When Entra ID requires a new
//    sign-in, we surface AUTH_REQUIRED and the dashboard offers to sign in.
//  * Background paths (`securevault run`, API calls) are silent only
//    (disableAutomaticAuthentication): they never pop up a browser. Interactive
//    sign-in happens only when the user explicitly starts it from the dashboard.
//  * The only file written is an AuthenticationRecord — the account's
//    username / tenant / home-account id. It contains no tokens or secrets; it
//    just tells MSAL which cached account to use silently.
import fs from 'fs';
import path from 'path';
import * as identity from '@azure/identity';
import { authRequired, validation, busy, AppError, ErrorCodes } from '../../errors.js';
import { writeFileAtomic } from '../../config.js';
import { isAuthError, isTokenCachePersistenceError, mapAzureError } from './errors.js';

export const ARM_SCOPE = 'https://management.azure.com/.default';
export const AUTH_METHODS = Object.freeze(['browser', 'device-code', 'azure-cli']);
export const DEFAULT_TENANT = 'organizations';
const CACHE_NAME = 'securevault';
const RECORD_FILE = 'azure-auth-record.json';
const LOGIN_TIMEOUT_MS = { browser: 5 * 60_000, 'device-code': 16 * 60_000, 'azure-cli': 60_000 };
const TENANT_PATTERN = /^(organizations|common|[0-9a-fA-F-]{36}|[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;

export function decodeJwtClaims(token) {
  try {
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

let persistencePluginPromise = null;
/** Registers the OS-protected token cache plugin once per process. */
export function loadPersistencePlugin(identityModule = identity) {
  if (!persistencePluginPromise) {
    persistencePluginPromise = (async () => {
      if (process.env.SECUREVAULT_DISABLE_TOKEN_CACHE === '1') {
        return { available: false, reason: 'disabled by SECUREVAULT_DISABLE_TOKEN_CACHE' };
      }
      try {
        const { cachePersistencePlugin } = await import('@azure/identity-cache-persistence');
        identityModule.useIdentityPlugin(cachePersistencePlugin);
        return { available: true };
      } catch (err) {
        return { available: false, reason: err?.message ?? 'plugin not installed' };
      }
    })();
  }
  return persistencePluginPromise;
}

export class AzureAuth {
  /**
   * @param {{ configStore: ReturnType<import('../../config.js').createConfigStore>, identityModule?: typeof identity, pluginLoader?: () => Promise<{available:boolean, reason?:string}> }} options
   */
  constructor({ configStore, identityModule = identity, pluginLoader }) {
    this.configStore = configStore;
    this.identity = identityModule;
    this.pluginLoader = pluginLoader ?? (() => loadPersistencePlugin(identityModule));
    this.recordPath = path.join(configStore.dir, RECORD_FILE);
    this.persistence = { available: false, reason: 'not initialised' };
    this.credential = null; // silent credential, shared by ARM + Key Vault clients
    this.pending = null; // in-progress interactive login
    this.lastError = null;
    this.listeners = new Set();
  }

  async init() {
    this.persistence = await this.pluginLoader();
    return this;
  }

  onChange(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitChange() {
    for (const l of this.listeners) {
      try {
        l();
      } catch (err) {
        console.error('auth listener failed:', err);
      }
    }
  }

  settings() {
    const { auth = {} } = this.configStore.load();
    return { method: AUTH_METHODS.includes(auth.method) ? auth.method : 'browser', tenantId: auth.tenantId || DEFAULT_TENANT };
  }

  /** Tenant used for silent tokens: the vault's tenant once one is configured. */
  credentialTenant() {
    const config = this.configStore.load();
    return config.provider?.tenantId || this.settings().tenantId;
  }

  loadRecord() {
    try {
      if (!fs.existsSync(this.recordPath)) return null;
      return this.identity.deserializeAuthenticationRecord(fs.readFileSync(this.recordPath, 'utf8'));
    } catch (err) {
      console.warn('⚠️  Ignoring unreadable Azure sign-in record:', err.message);
      return null;
    }
  }

  saveRecord(record) {
    writeFileAtomic(this.recordPath, this.identity.serializeAuthenticationRecord(record));
  }

  buildCredential({ method, tenantId, record, onDeviceCode }) {
    const common = {
      tenantId,
      additionallyAllowedTenants: ['*'],
      disableAutomaticAuthentication: true,
      ...(record ? { authenticationRecord: record } : {}),
      ...(this.persistence.available ? { tokenCachePersistenceOptions: { enabled: true, name: CACHE_NAME } } : {}),
    };
    switch (method) {
      case 'azure-cli':
        return new this.identity.AzureCliCredential({
          ...(tenantId && tenantId !== DEFAULT_TENANT ? { tenantId } : {}),
          additionallyAllowedTenants: ['*'],
        });
      case 'device-code':
        return new this.identity.DeviceCodeCredential({
          ...common,
          userPromptCallback: onDeviceCode ?? (() => {}),
        });
      case 'browser':
      default:
        return new this.identity.InteractiveBrowserCredential({ ...common });
    }
  }

  /** The silent credential, or null when nobody is signed in. */
  getCredential() {
    if (this.credential) return this.credential;
    const { method } = this.settings();
    if (method === 'azure-cli') {
      this.credential = this.buildCredential({ method, tenantId: this.credentialTenant() });
      return this.credential;
    }
    const record = this.loadRecord();
    if (!record) return null;
    this.credential = this.buildCredential({ method, tenantId: this.credentialTenant(), record });
    return this.credential;
  }

  /** A TokenCredential that maps failures to AUTH_REQUIRED and always uses the current credential. */
  tokenCredential() {
    return {
      getToken: async (scopes, options) => {
        const cred = this.getCredential();
        if (!cred) throw authRequired();
        try {
          return await cred.getToken(scopes, options);
        } catch (err) {
          if (this.persistence.available && isTokenCachePersistenceError(err)) {
            this.disablePersistence(err);
            throw authRequired('The OS credential store could not be opened, so your Azure sign-in was not remembered. Sign in again.');
          }
          if (isAuthError(err)) throw authRequired();
          throw err;
        }
      },
    };
  }

  disablePersistence(err) {
    console.warn('⚠️  OS-protected token cache unavailable; keeping Azure sign-in in memory only:', err?.message);
    this.persistence = { available: false, reason: err?.message ?? 'unavailable' };
    this.credential = null;
  }

  /** Acquires a token silently. Returns { token, claims }. */
  async getAccessToken(scope = ARM_SCOPE, { tenantId } = {}) {
    try {
      const result = await this.tokenCredential().getToken(scope, tenantId ? { tenantId } : undefined);
      if (!result?.token) throw authRequired();
      return { token: result.token, claims: decodeJwtClaims(result.token) };
    } catch (err) {
      throw mapAzureError(err, 'signing in to Azure');
    }
  }

  async status({ verify = true } = {}) {
    const { method, tenantId } = this.settings();
    const base = {
      method,
      tenantId,
      persistence: { available: this.persistence.available },
      pending: this.pending ? { method: this.pending.method, deviceCode: this.pending.deviceCode ?? null, startedAt: this.pending.startedAt } : null,
      lastError: this.lastError,
    };
    const record = method === 'azure-cli' ? null : this.loadRecord();
    if (method !== 'azure-cli' && !record) return { ...base, signedIn: false, account: null };

    let account = record ? { username: record.username, tenantId: record.tenantId } : null;
    if (!verify) return { ...base, signedIn: true, account };
    try {
      const { claims } = await this.getAccessToken(ARM_SCOPE, { tenantId: this.credentialTenant() === DEFAULT_TENANT ? undefined : this.credentialTenant() });
      if (!account) account = { username: claims.upn || claims.unique_name || claims.email || claims.appid || 'Azure CLI account', tenantId: claims.tid };
      return { ...base, signedIn: true, account };
    } catch (err) {
      if (err?.code === ErrorCodes.AUTH_REQUIRED) return { ...base, signedIn: false, expired: Boolean(record), account };
      // Network trouble: we cannot tell, report the last known account.
      return { ...base, signedIn: Boolean(record), account, warning: err.message };
    }
  }

  /**
   * Starts an interactive sign-in in the background. The dashboard polls
   * status() to show progress (and the device code for the device-code flow).
   */
  startLogin({ method = 'browser', tenantId } = {}) {
    if (!AUTH_METHODS.includes(method)) throw validation(`Unknown sign-in method: ${method}`);
    const tenant = (tenantId ?? '').trim() || DEFAULT_TENANT;
    if (!TENANT_PATTERN.test(tenant)) throw validation('Tenant must be a tenant ID (GUID) or a domain like contoso.onmicrosoft.com');
    if (this.pending) throw busy('A sign-in is already in progress.');

    const controller = new AbortController();
    const pending = { method, tenantId: tenant, startedAt: Date.now(), controller, deviceCode: null };
    this.pending = pending;
    this.lastError = null;

    const timeout = setTimeout(() => controller.abort(), LOGIN_TIMEOUT_MS[method]);
    timeout.unref?.();

    const onDeviceCode = (info) => {
      pending.deviceCode = {
        userCode: info.userCode,
        verificationUri: info.verificationUri,
        message: info.message,
      };
      this.emitChange();
    };
    const credential = this.buildCredential({ method, tenantId: tenant, onDeviceCode });

    pending.promise = (async () => {
      try {
        if (method === 'azure-cli') {
          const token = await credential.getToken(ARM_SCOPE);
          if (!token) throw authRequired();
          this.completeLogin({ method, tenantId: tenant, record: null, credential });
          return;
        }
        let record;
        try {
          record = await credential.authenticate(ARM_SCOPE, { abortSignal: controller.signal });
        } catch (err) {
          if (!(this.persistence.available && isTokenCachePersistenceError(err))) throw err;
          // OS credential store unusable: continue with an in-memory cache.
          this.disablePersistence(err);
          const fallback = this.buildCredential({ method, tenantId: tenant, onDeviceCode });
          record = await fallback.authenticate(ARM_SCOPE, { abortSignal: controller.signal });
          this.completeLogin({ method, tenantId: tenant, record, credential: fallback });
          return;
        }
        if (!record) throw new Error('Sign-in did not return an account');
        this.completeLogin({ method, tenantId: tenant, record, credential });
      } catch (err) {
        this.lastError = describeLoginError(err, method, controller.signal.aborted);
      } finally {
        clearTimeout(timeout);
        if (this.pending === pending) this.pending = null;
        this.emitChange();
      }
    })();

    return pending;
  }

  completeLogin({ method, tenantId, record, credential }) {
    if (record) this.saveRecord(record);
    this.configStore.update((config) => ({ ...config, auth: { method, tenantId } }));
    // Reuse the very credential that signed in: it already holds the tokens
    // (important when the OS cache is unavailable and tokens are in memory),
    // it allows other tenants (additionallyAllowedTenants), and it was built
    // with disableAutomaticAuthentication, so from now on it stays silent.
    this.credential = credential;
    this.lastError = null;
  }

  cancelLogin() {
    if (this.pending) this.pending.controller.abort();
  }

  /**
   * Forgets the signed-in account in SecureVault. This does not sign the user
   * out of Azure elsewhere and does not revoke anything (session lifetime is
   * Entra ID's business); it only removes SecureVault's pointer to the account.
   */
  logout() {
    this.cancelLogin();
    try {
      fs.rmSync(this.recordPath, { force: true });
    } catch (err) {
      throw new AppError(ErrorCodes.PROVIDER_ERROR, `Could not remove the sign-in record: ${err.message}`, 500);
    }
    this.credential = null;
    this.lastError = null;
    this.emitChange();
  }

  /** Called when the configured tenant changes (e.g. after setup). */
  reset() {
    // With an in-memory cache the current credential holds the only copy of
    // the tokens, so it must be kept; it already allows any tenant.
    if (this.persistence.available) this.credential = null;
  }
}

function describeLoginError(err, method, aborted) {
  if (aborted) return 'Sign-in was cancelled or timed out.';
  if (method === 'azure-cli') {
    return 'Azure CLI is not signed in or not installed. Use browser or device-code sign-in instead.';
  }
  const text = String(err?.message ?? '');
  if (/AADSTS50020|AADSTS50034|AADSTS90072/.test(text)) {
    return 'This account was not found in the selected tenant. Leave the tenant empty or pick your directory.';
  }
  if (/AADSTS70016|expired_token|code_expired/i.test(text)) return 'The device code expired. Start sign-in again.';
  if (/access_denied|AADSTS65004|user_cancel/i.test(text)) return 'Sign-in was declined.';
  if (/AADSTS53003|AADSTS50158/.test(text)) return 'Sign-in was blocked by a Conditional Access policy of your organisation.';
  const code = text.match(/AADSTS\d+/)?.[0];
  return code ? `Azure sign-in failed (${code}).` : 'Azure sign-in failed. Try again, or use device-code sign-in.';
}
