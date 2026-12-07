import fs from 'fs';
import path from 'path';
import { AzureAuth, ARM_SCOPE, loadPersistencePlugin, describeLoginError } from '../providers/azure/auth.js';
import { createConfigStore } from '../config.js';
import { tempDir } from './helpers.js';

const HOME = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const tokenFor = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
const tick = () => new Promise((r) => setTimeout(r, 0));

function createFakeIdentity({ authenticate, getToken } = {}) {
  const created = [];
  class Base {
    constructor(options) {
      this.options = options;
      this.calls = [];
      created.push(this);
    }
    get type() {
      return this.constructor.name;
    }
    async authenticate(scope, opts) {
      this.calls.push(['authenticate', scope, opts]);
      if (authenticate) return authenticate(this, scope, opts);
      this.options.userPromptCallback?.({ userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin', message: 'go' });
      return { username: 'user@contoso.com', tenantId: HOME, homeAccountId: 'h', clientId: 'c', authority: 'login.microsoftonline.com' };
    }
    async getToken(scope, opts) {
      this.calls.push(['getToken', scope, opts]);
      if (getToken) return getToken(this, scope, opts);
      const tid = this.options.authenticationRecord?.tenantId ?? HOME;
      return { token: tokenFor({ oid: `oid-in-${tid}`, upn: 'user@contoso.com', tid }), expiresOnTimestamp: Date.now() + 3600_000 };
    }
  }
  class InteractiveBrowserCredential extends Base {}
  class DeviceCodeCredential extends Base {}
  class AzureCliCredential extends Base {}
  return {
    created,
    InteractiveBrowserCredential,
    DeviceCodeCredential,
    AzureCliCredential,
    useIdentityPlugin() {},
    serializeAuthenticationRecord: (r) => JSON.stringify(r),
    deserializeAuthenticationRecord: (s) => JSON.parse(s),
  };
}

async function makeAuth(identityOpts, { persistence = true, timeouts, configStore } = {}) {
  const dir = configStore?.dir ?? tempDir();
  const store = configStore ?? createConfigStore(dir);
  const identity = createFakeIdentity(identityOpts);
  const auth = await new AzureAuth({
    configStore: store,
    identityModule: identity,
    timeouts,
    pluginLoader: async () => (persistence ? { available: true } : { available: false, reason: 'no keyring' }),
  }).init();
  return { auth, identity, dir, configStore: store };
}

const settle = (auth) => auth.pending?.promise ?? Promise.resolve();
async function signIn(auth, opts = { method: 'browser' }) {
  auth.startLogin(opts);
  await settle(auth);
}

describe('Azure sign-in', () => {
  it('starts signed out', async () => {
    const { auth } = await makeAuth();
    expect(await auth.status()).toEqual(expect.objectContaining({ signedIn: false, account: null, method: 'browser' }));
    expect(auth.getCredential()).toBeNull();
  });

  it('device-code sign-in exposes the code, asks for CAE tokens and stores only a non-secret record', async () => {
    const { auth, identity, dir } = await makeAuth();
    let seenCode = null;
    auth.onChange(() => {
      seenCode = auth.pending?.deviceCode ?? seenCode;
    });
    await signIn(auth, { method: 'device-code' });

    expect(seenCode).toEqual(expect.objectContaining({ userCode: 'ABCD-1234' }));
    const login = identity.created[0];
    expect(login.type).toBe('DeviceCodeCredential');
    expect(login.options).toEqual(
      expect.objectContaining({
        disableAutomaticAuthentication: true,
        tokenCachePersistenceOptions: { enabled: true, name: 'securevault' },
        additionallyAllowedTenants: ['*'],
        tenantId: 'organizations',
      })
    );
    expect(login.calls[0][2]).toEqual(expect.objectContaining({ enableCae: true }));

    expect(fs.readdirSync(dir).sort()).toEqual(['azure-auth-record.json', 'config.json']);
    expect(fs.readFileSync(path.join(dir, 'azure-auth-record.json'), 'utf8')).not.toMatch(/token|secret/i);
    expect(await auth.status()).toEqual(
      expect.objectContaining({ signedIn: true, method: 'device-code', account: { username: 'user@contoso.com', tenantId: HOME } })
    );
  });

  it('requests every token with CAE, so Key Vault and ARM share one token cache', async () => {
    const { auth, identity } = await makeAuth();
    await signIn(auth);
    await auth.tokenCredential().getToken('https://vault.azure.net/.default', { tenantId: HOME });
    await auth.getAccessToken(ARM_SCOPE, { tenantId: HOME });
    const tokenCalls = identity.created.flatMap((c) => c.calls.filter(([op]) => op === 'getToken'));
    expect(tokenCalls.length).toBeGreaterThanOrEqual(2);
    for (const [, , opts] of tokenCalls) expect(opts).toEqual(expect.objectContaining({ enableCae: true }));
  });

  it('uses a credential bound to the target tenant for subscriptions in other directories', async () => {
    const { auth, identity } = await makeAuth();
    await signIn(auth);
    const { claims: home } = await auth.getAccessToken(ARM_SCOPE, { tenantId: HOME });
    const { claims: other } = await auth.getAccessToken(ARM_SCOPE, { tenantId: OTHER });
    expect(home.tid).toBe(HOME);
    expect(other.tid).toBe(OTHER); // not the home tenant's cached token
    expect(other.oid).toBe(`oid-in-${OTHER}`); // the principal in THAT tenant (guest accounts)
    const otherCred = identity.created.find((c) => c.options.tenantId === OTHER);
    expect(otherCred.options).toEqual(
      expect.objectContaining({ disableAutomaticAuthentication: true, authenticationRecord: expect.objectContaining({ tenantId: OTHER }) })
    );
  });

  it('without an OS store, the home tenant works from memory and other tenants ask for a sign-in', async () => {
    const { auth, identity } = await makeAuth({}, { persistence: false });
    await signIn(auth);
    expect(identity.created[0].options.tokenCachePersistenceOptions).toBeUndefined();
    expect(JSON.stringify(identity.created.map((c) => c.options))).not.toContain('unsafeAllowUnencryptedStorage');
    await expect(auth.getAccessToken(ARM_SCOPE, { tenantId: HOME })).resolves.toBeTruthy();
    await expect(auth.getAccessToken(ARM_SCOPE, { tenantId: OTHER })).rejects.toMatchObject({
      code: 'AUTH_REQUIRED',
      message: expect.stringContaining('directory'),
    });
  });

  it('browser sign-in can be cancelled even though MSAL ignores abort signals, and a late result is ignored', async () => {
    let finish;
    const { auth, dir } = await makeAuth({ authenticate: () => new Promise((r) => (finish = r)) });
    auth.startLogin({ method: 'browser' });
    expect(auth.pending).not.toBeNull();
    auth.cancelLogin();
    expect(auth.pending).toBeNull(); // immediately, so the UI is not stuck
    finish({ username: 'late@contoso.com', tenantId: HOME, homeAccountId: 'h', clientId: 'c', authority: 'x' });
    await tick();
    await tick();
    expect(fs.existsSync(path.join(dir, 'azure-auth-record.json'))).toBe(false);
    expect((await auth.status()).signedIn).toBe(false);
    expect(() => auth.startLogin({ method: 'device-code' })).not.toThrow(); // not "already in progress"
  });

  it('browser sign-in times out when the tab is closed and nothing ever comes back', async () => {
    const { auth } = await makeAuth({ authenticate: () => new Promise(() => {}) }, { timeouts: { browser: 20 } });
    auth.startLogin({ method: 'browser' });
    await settle(auth);
    expect(auth.pending).toBeNull();
    expect(auth.lastError).toMatch(/cancelled or timed out/);
  });

  it('being offline is not reported as an expired session', async () => {
    let offline = false;
    const { auth } = await makeAuth({
      getToken: async (cred) => {
        if (offline) {
          const e = new Error('network_error');
          e.name = 'AuthenticationRequiredError';
          e.cause = Object.assign(new Error('Network request failed'), { name: 'ClientAuthError', errorCode: 'network_error' });
          throw e;
        }
        return { token: tokenFor({ oid: 'o', tid: cred.options.tenantId }), expiresOnTimestamp: Date.now() + 1000 };
      },
    });
    await signIn(auth);
    offline = true;
    const s = await auth.status();
    expect(s.signedIn).toBe(true);
    expect(s.expired).toBeUndefined();
    expect(s.warning).toMatch(/internet connection/);
    await expect(auth.getAccessToken(ARM_SCOPE)).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
  });

  it('reports a genuinely expired session as AUTH_REQUIRED without opening a browser', async () => {
    const { auth } = await makeAuth({
      getToken: async () => {
        const e = new Error('interaction_required');
        e.name = 'AuthenticationRequiredError';
        throw e;
      },
    });
    await signIn(auth);
    const s = await auth.status();
    expect(s).toEqual(expect.objectContaining({ signedIn: false, expired: true }));
    await expect(auth.getAccessToken(ARM_SCOPE)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('falls back to an in-memory cache when the OS store fails during sign-in', async () => {
    let first = true;
    const { auth, identity } = await makeAuth({
      authenticate: async () => {
        if (first) {
          first = false;
          throw Object.assign(new Error('Unable to read from the system keyring (libsecret).'), { name: 'PersistenceError' });
        }
        return { username: 'u@contoso.com', tenantId: HOME, homeAccountId: 'h', clientId: 'c', authority: 'x' };
      },
    });
    await signIn(auth);
    expect(auth.persistence.available).toBe(false);
    expect(identity.created[1].options.tokenCachePersistenceOptions).toBeUndefined();
    expect((await auth.status()).signedIn).toBe(true);
  });

  it('turns sign-in failures into friendly messages', () => {
    expect(describeLoginError(new Error('AADSTS50020: User account from identity provider does not exist'), 'browser')).toMatch(/tenant\) ID/);
    expect(describeLoginError(Object.assign(new Error('x'), { code: 'ENOTFOUND' }), 'browser')).toMatch(/internet connection/);
    expect(describeLoginError(new Error('AADSTS53003'), 'browser')).toMatch(/Conditional Access/);
  });

  it('validates the method and tenant, and allows one sign-in at a time', async () => {
    const { auth } = await makeAuth({ authenticate: () => new Promise(() => {}) });
    expect(() => auth.startLogin({ method: 'smoke-signals' })).toThrow(/Unknown sign-in method/);
    expect(() => auth.startLogin({ method: 'browser', tenantId: 'not a tenant!' })).toThrow(/Tenant/);
    auth.startLogin({ method: 'browser' });
    expect(() => auth.startLogin({ method: 'browser' })).toThrow(/already in progress/);
    auth.cancelLogin();
  });

  it('logout forgets the account and the sign-in method', async () => {
    const { auth, dir, configStore } = await makeAuth();
    await signIn(auth);
    auth.logout();
    expect(fs.existsSync(path.join(dir, 'azure-auth-record.json'))).toBe(false);
    expect(configStore.load().auth).toBeUndefined();
    expect((await auth.status()).signedIn).toBe(false);
  });

  it('logout also works for the Azure CLI method (which has no record)', async () => {
    const { auth } = await makeAuth();
    await signIn(auth, { method: 'azure-cli' });
    expect(await auth.status()).toEqual(expect.objectContaining({ signedIn: true, method: 'azure-cli' }));
    auth.logout();
    expect(await auth.status()).toEqual(expect.objectContaining({ signedIn: false, method: 'browser' }));
  });

  it('a new process (e.g. `securevault run`) signs in silently from the record', async () => {
    const { auth, configStore } = await makeAuth();
    await signIn(auth);

    const identity2 = createFakeIdentity();
    const auth2 = await new AzureAuth({ configStore, identityModule: identity2, pluginLoader: async () => ({ available: true }) }).init();
    const { claims } = await auth2.getAccessToken(ARM_SCOPE);
    expect(claims.tid).toBe(HOME);
    expect(identity2.created[0].options).toEqual(
      expect.objectContaining({ disableAutomaticAuthentication: true, authenticationRecord: expect.objectContaining({ username: 'user@contoso.com' }) })
    );
  });
});

describe('OS token cache plugin', () => {
  function fakeIdentityModule() {
    return {
      provider: null,
      useIdentityPlugin(plugin) {
        plugin({ cachePluginControl: { setPersistence: (p) => (this.provider = p) }, nativeBrokerPluginControl: {} });
      },
    };
  }

  it('reports the store as unavailable when it cannot be opened, without unhandled rejections', async () => {
    const identity = fakeIdentityModule();
    const plugin = {
      cachePersistencePlugin: ({ cachePluginControl }) =>
        cachePluginControl.setPersistence(async () => {
          throw new Error('Unable to read from the system keyring (libsecret).');
        }),
    };
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    process.on('unhandledRejection', onUnhandled);
    try {
      const state = await loadPersistencePlugin(identity, async () => plugin);
      expect(state).toEqual({ available: false, reason: expect.stringContaining('keyring') });
      // @azure/identity builds two cache plugins per credential and awaits only one.
      const awaited = identity.provider({ name: 'securevault.cae' });
      identity.provider({ name: 'securevault.nocae' }); // never awaited
      await expect(awaited).rejects.toThrow('keyring');
      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('reports the store as available when it opens', async () => {
    const identity = fakeIdentityModule();
    const plugin = { cachePersistencePlugin: ({ cachePluginControl }) => cachePluginControl.setPersistence(async () => ({})) };
    expect(await loadPersistencePlugin(identity, async () => plugin)).toEqual({ available: true });
  });

  it('reports a missing plugin package', async () => {
    const state = await loadPersistencePlugin(fakeIdentityModule(), async () => {
      throw new Error("Cannot find package 'keytar'");
    });
    expect(state).toEqual({ available: false, reason: expect.stringContaining('not installed') });
  });
});
