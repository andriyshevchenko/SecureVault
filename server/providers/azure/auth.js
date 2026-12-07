// Azure (Entra ID) sign-in for SecureVault.
//
// Design rules:
//  * SecureVault never stores tokens itself. Tokens live in MSAL's token
//    cache, persisted by @azure/identity-cache-persistence in the OS-protected
//    store (Windows DPAPI, macOS Keychain, Linux libsecret). The store is
//    probed at start-up; when it is unusable the cache stays in memory for the
//    lifetime of the dashboard process only — never in an unencrypted file.
//  * SecureVault does not manage the session lifetime: no custom expiry, no
//    forced re-authentication, no token revocation. Refresh and session length
//    are governed by Entra ID (refresh-token lifetime, Conditional Access
//    sign-in frequency, ...). When Entra ID requires a new sign-in we surface
//    AUTH_REQUIRED and the dashboard offers to sign in.
//  * Background paths (`securevault run`, API calls) are silent only
//    (disableAutomaticAuthentication): they never pop up a browser.
//  * Every token is requested with CAE enabled. Key Vault always asks for CAE
//    tokens and @azure/identity keeps CAE and non-CAE tokens in separate
//    caches, so mixing them would leave Key Vault without a token.
//  * One credential per tenant: silent MSAL requests resolve tokens by the
//    account's tenant, so a subscription in another directory (guest / multi-
//    tenant users) needs a credential whose account is bound to that tenant.
//  * The only file written is an AuthenticationRecord — the account's
//    username / tenant / home-account id. It contains no tokens or secrets.
import fs from 'fs';
import path from 'path';
import * as identity from '@azure/identity';
import { authRequired, validation, busy, AppError, ErrorCodes } from '../../errors.js';
import { writeFileAtomic } from '../../config.js';
import { isAuthError, isNetworkError, isTokenCachePersistenceError, mapAzureError } from './errors.js';

export const ARM_SCOPE = 'https://management.azure.com/.default';
export const AUTH_METHODS = Object.freeze(['browser', 'device-code', 'azure-cli']);
export const DEFAULT_TENANT = 'organizations';
const CACHE_NAME = 'securevault';
const RECORD_FILE = 'azure-auth-record.json';
const LOGIN_TIMEOUT_MS = { browser: 5 * 60_000, 'device-code': 16 * 60_000, 'azure-cli': 60_000 };
const TENANT_PATTERN = /^(organizations|common|[0-9a-fA-F-]{36}|[A-Za-z0-9.-]+\.[A-Za-z]{2,})$/;
const GUID = /^[0-9a-fA-F-]{36}$/;

export function decodeJwtClaims(token) {
  try {
    const payload = token.split('.')[1];
    return JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return {};
  }
}

const persistencePluginPromises = new WeakMap(); // per identity module
/**
 * Registers the OS-protected token cache plugin once per process and probes
 * that the OS store really works. The persistence factory is wrapped so a
 * failing store can never produce an unhandled promise rejection (identity
 * creates two cache plugins per credential but awaits only the one it uses).
 */
export function loadPersistencePlugin(identityModule = identity, importPlugin = () => import('@azure/identity-cache-persistence')) {
  if (!persistencePluginPromises.has(identityModule)) {
    persistencePluginPromises.set(identityModule, (async () => {
      if (process.env.SECUREVAULT_DISABLE_TOKEN_CACHE === '1') {
        return { available: false, reason: 'disabled by SECUREVAULT_DISABLE_TOKEN_CACHE' };
      }
      let factory = null;
      try {
        const { cachePersistencePlugin } = await importPlugin();
        identityModule.useIdentityPlugin((context) =>
          cachePersistencePlugin({
            ...context,
            cachePluginControl: {
              ...context.cachePluginControl,
              setPersistence(original) {
                factory = original;
                context.cachePluginControl.setPersistence((options) => {
                  const promise = original(options);
                  promise.catch(() => {}); // handled where it is awaited
                  return promise;
                });
              },
            },
          })
        );
      } catch (err) {
        return { available: false, reason: `token cache plugin not installed (${err?.message ?? err})` };
      }
      if (!factory) return { available: false, reason: 'token cache plugin did not register' };
      try {
        await factory({ name: CACHE_NAME });
        return { available: true };
      } catch (err) {
        return { available: false, reason: err?.message ?? 'OS credential store unavailable' };
      }
    })());
  }
  return persistencePluginPromises.get(identityModule);
}

export class AzureAuth {
  /**
   * @param {{ configStore: ReturnType<import('../../config.js').createConfigStore>, identityModule?: typeof identity, pluginLoader?: () => Promise<{available:boolean, reason?:string}>, timeouts?: Partial<typeof LOGIN_TIMEOUT_MS> }} options
   */
  constructor({ configStore, identityModule = identity, pluginLoader, timeouts }) {
    this.configStore = configStore;
    this.identity = identityModule;
    this.pluginLoader = pluginLoader ?? (() => loadPersistencePlugin(identityModule));
    this.timeouts = { ...LOGIN_TIMEOUT_MS, ...timeouts };
    this.recordPath = path.join(configStore.dir, RECORD_FILE);
    this.persistence = { available: false, reason: 'not initialised' };
    this.loginCredential = null; // the credential that performed the sign-in (holds in-memory tokens)
    this.loginTenant = null;
    this.credentials = new Map(); // tenantId → silent credential
    this.pending = null; // in-progress interactive sign-in
    this.generation = 0; // bumps on every start/cancel/logout so late results are ignored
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

  /** Tenant used when a caller does not name one: the vault's, else the account's home tenant. */
  defaultTenant() {
    const providerTenant = this.configStore.load().provider?.tenantId;
    if (providerTenant) return providerTenant;
    const record = this.settings().method === 'azure-cli' ? null : this.loadRecord();
    return record?.tenantId ?? undefined;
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
          ...(tenantId && GUID.test(tenantId) ? { tenantId } : {}),
          additionallyAllowedTenants: ['*'],
        });
      case 'device-code':
        return new this.identity.DeviceCodeCredential({ ...common, userPromptCallback: onDeviceCode ?? (() => {}) });
      case 'browser':
      default:
        return new this.identity.InteractiveBrowserCredential({ ...common });
    }
  }

  /**
   * The silent credential for a tenant, or null when it cannot be used
   * silently (nobody signed in, or another tenant while tokens are in memory).
   */
  credentialFor(tenantId) {
    const { method } = this.settings();
    if (method === 'azure-cli') {
      if (!this.credentials.has('cli')) this.credentials.set('cli', this.buildCredential({ method }));
      return this.credentials.get('cli');
    }
    const record = this.loadRecord();
    if (!record) return null;
    const target = tenantId || this.defaultTenant() || record.tenantId;
    if (this.loginCredential && target === this.loginTenant) return this.loginCredential;
    if (!this.persistence.available) return null;
    if (!this.credentials.has(target)) {
      // Bind the account to the target tenant so MSAL looks up (and refreshes)
      // tokens for that tenant instead of returning the home tenant's.
      this.credentials.set(target, this.buildCredential({ method, tenantId: target, record: { ...record, tenantId: target } }));
    }
    return this.credentials.get(target);
  }

  /** Back-compat helper for callers that just need "a" credential. */
  getCredential() {
    return this.credentialFor(undefined);
  }

  /** A TokenCredential that picks the right per-tenant credential and maps failures. */
  tokenCredential() {
    return {
      getToken: async (scopes, options = {}) => {
        const cred = this.credentialFor(options?.tenantId);
        if (!cred) {
          throw authRequired(
            this.loadRecord() || this.settings().method === 'azure-cli'
              ? 'This directory needs its own sign-in on this computer. Sign in again from the dashboard and choose that directory.'
              : undefined
          );
        }
        try {
          return await cred.getToken(scopes, { ...options, enableCae: true });
        } catch (err) {
          if (isAuthError(err)) throw authRequired();
          throw mapAzureError(err, 'signing in to Azure');
        }
      },
    };
  }

  /** Acquires a token silently. Returns { token, claims }. */
  async getAccessToken(scope = ARM_SCOPE, { tenantId } = {}) {
    try {
      const result = await this.tokenCredential().getToken(scope, tenantId ? { tenantId } : {});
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
      const { claims } = await this.getAccessToken(ARM_SCOPE, { tenantId: this.defaultTenant() });
      if (!account) account = { username: claims.upn || claims.unique_name || claims.email || claims.appid || 'Azure CLI account', tenantId: claims.tid };
      return { ...base, signedIn: true, account };
    } catch (err) {
      if (err?.code === ErrorCodes.AUTH_REQUIRED) return { ...base, signedIn: false, expired: Boolean(record), account };
      // Offline / keyring locked: we cannot tell — report the last known account.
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

    const generation = ++this.generation;
    const controller = new AbortController();
    const pending = { method, tenantId: tenant, startedAt: Date.now(), controller, deviceCode: null };
    this.pending = pending;
    this.lastError = null;

    const timeout = setTimeout(() => controller.abort(), this.timeouts[method]);
    timeout.unref?.();
    // MSAL's browser flow ignores abort signals, so we race it ourselves.
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'SignInAborted';
        reject(e);
      });
    });
    aborted.catch(() => {});

    const onDeviceCode = (info) => {
      if (this.generation !== generation) return;
      pending.deviceCode = { userCode: info.userCode, verificationUri: info.verificationUri, message: info.message };
      this.emitChange();
    };

    const attempt = async () => {
      const credential = this.buildCredential({ method, tenantId: tenant, onDeviceCode });
      if (method === 'azure-cli') {
        const token = await Promise.race([credential.getToken(ARM_SCOPE), aborted]);
        if (!token) throw authRequired();
        return { credential, record: null, claims: decodeJwtClaims(token.token) };
      }
      const record = await Promise.race([credential.authenticate(ARM_SCOPE, { abortSignal: controller.signal, enableCae: true }), aborted]);
      if (!record) throw new Error('Sign-in did not return an account');
      return { credential, record };
    };

    pending.promise = (async () => {
      try {
        let result;
        try {
          result = await attempt();
        } catch (err) {
          if (!(this.persistence.available && isTokenCachePersistenceError(err))) throw err;
          // The OS store failed even though the start-up probe passed (e.g. it
          // got locked). Continue with an in-memory cache rather than failing.
          console.warn('⚠️  OS credential store failed during sign-in; keeping this sign-in in memory only:', err.message);
          this.persistence = { available: false, reason: err.message };
          result = await attempt();
        }
        if (this.generation !== generation) return; // cancelled meanwhile: ignore a late result
        this.completeLogin({ method, tenantId: tenant, ...result });
      } catch (err) {
        if (this.generation === generation) this.lastError = describeLoginError(err, method, controller.signal.aborted);
      } finally {
        clearTimeout(timeout);
        if (this.pending === pending) this.pending = null;
        this.emitChange();
      }
    })();

    return pending;
  }

  completeLogin({ method, tenantId, record, credential, claims }) {
    if (record) this.saveRecord(record);
    else fs.rmSync(this.recordPath, { force: true });
    this.configStore.update((config) => ({ ...config, auth: { method, tenantId } }));
    this.credentials.clear();
    if (method === 'azure-cli') {
      this.credentials.set('cli', credential);
      this.loginCredential = null;
      this.loginTenant = claims?.tid ?? null;
    } else {
      // Keep the credential that signed in: it holds the tokens for the home
      // tenant (the only copy when the OS store is unavailable), and it was
      // built with disableAutomaticAuthentication, so it stays silent.
      this.loginCredential = credential;
      this.loginTenant = record.tenantId;
    }
    this.lastError = null;
  }

  cancelLogin() {
    const pending = this.pending;
    if (!pending) return;
    this.generation++;
    pending.controller.abort();
    this.pending = null;
    this.lastError = null;
    this.emitChange();
  }

  /**
   * Forgets the signed-in account in SecureVault (including the chosen sign-in
   * method). This does not sign the user out of Azure elsewhere and does not
   * revoke anything — session lifetime is Entra ID's business.
   */
  logout() {
    this.cancelLogin();
    this.generation++;
    try {
      fs.rmSync(this.recordPath, { force: true });
    } catch (err) {
      throw new AppError(ErrorCodes.PROVIDER_ERROR, `Could not remove the sign-in record: ${err.message}`, 500);
    }
    this.configStore.update((config) => {
      const rest = { ...config };
      delete rest.auth;
      return rest;
    });
    this.loginCredential = null;
    this.loginTenant = null;
    this.credentials.clear();
    this.lastError = null;
    this.emitChange();
  }

  /** Called when the configured tenant changes (e.g. after setup). */
  reset() {
    // Per-tenant credentials are rebuilt on demand; the sign-in credential is
    // kept because it may hold the only (in-memory) copy of the tokens.
    for (const key of [...this.credentials.keys()]) if (key !== 'cli') this.credentials.delete(key);
  }
}

export function describeLoginError(err, method, aborted) {
  if (aborted || err?.name === 'SignInAborted') return 'Sign-in was cancelled or timed out.';
  if (isNetworkError(err)) return 'Could not reach Microsoft sign-in. Check your internet connection and try again.';
  if (method === 'azure-cli') {
    return 'Azure CLI is not signed in or not installed. Use browser or device-code sign-in instead.';
  }
  const text = String(err?.message ?? '');
  if (/AADSTS50020|AADSTS50034|AADSTS90072|AADSTS500200/.test(text)) {
    return 'This account was not found in that directory. If you use a personal Microsoft account, enter your directory (tenant) ID — Azure portal → Microsoft Entra ID → Overview.';
  }
  if (/AADSTS70016|expired_token|code_expired/i.test(text)) return 'The device code expired. Start sign-in again.';
  if (/access_denied|AADSTS65004|user_cancel/i.test(text)) return 'Sign-in was declined.';
  if (/AADSTS53003|AADSTS50158/.test(text)) return 'Sign-in was blocked by a Conditional Access policy of your organisation.';
  const code = text.match(/AADSTS\d+/)?.[0];
  return code ? `Azure sign-in failed (${code}).` : 'Azure sign-in failed. Try again, or use device-code sign-in.';
}
