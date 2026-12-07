import fs from 'fs';
import path from 'path';
import { AzureAuth, ARM_SCOPE } from '../providers/azure/auth.js';
import { createConfigStore } from '../config.js';
import { tempDir } from './helpers.js';

const TENANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const tokenFor = (claims) => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;

function createFakeIdentity({ authenticate, getToken } = {}) {
  const created = [];
  class Base {
    constructor(options) {
      this.options = options;
      created.push({ type: this.constructor.name, options });
    }
    async authenticate(scope, opts) {
      if (authenticate) return authenticate(this, scope, opts);
      this.options.userPromptCallback?.({ userCode: 'ABCD-1234', verificationUri: 'https://microsoft.com/devicelogin', message: 'go' });
      return { username: 'user@contoso.com', tenantId: TENANT, homeAccountId: 'h', clientId: 'c', authority: 'login.microsoftonline.com' };
    }
    async getToken(scope, opts) {
      if (getToken) return getToken(this, scope, opts);
      return { token: tokenFor({ oid: 'oid-1', upn: 'user@contoso.com', tid: TENANT }), expiresOnTimestamp: Date.now() + 3600_000 };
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

async function makeAuth(identityOpts, { persistence = true } = {}) {
  const dir = tempDir();
  const configStore = createConfigStore(dir);
  const identity = createFakeIdentity(identityOpts);
  const auth = await new AzureAuth({
    configStore,
    identityModule: identity,
    pluginLoader: async () => (persistence ? { available: true } : { available: false, reason: 'no keyring' }),
  }).init();
  return { auth, identity, dir, configStore };
}

const settle = (auth) => auth.pending?.promise ?? Promise.resolve();

describe('Azure sign-in', () => {
  it('starts signed out', async () => {
    const { auth } = await makeAuth();
    const s = await auth.status();
    expect(s).toEqual(expect.objectContaining({ signedIn: false, account: null, method: 'browser' }));
    expect(auth.getCredential()).toBeNull();
  });

  it('device-code sign-in exposes the code, then stores only a non-secret record', async () => {
    const { auth, identity, dir } = await makeAuth();
    let seenCode = null;
    auth.onChange(() => {
      seenCode = auth.pending?.deviceCode ?? seenCode;
    });
    auth.startLogin({ method: 'device-code' });
    await settle(auth);

    expect(seenCode).toEqual(expect.objectContaining({ userCode: 'ABCD-1234' }));
    const opts = identity.created[0].options;
    expect(identity.created[0].type).toBe('DeviceCodeCredential');
    // Silent by default; OS-protected token cache; any tenant allowed for subscriptions in other directories.
    expect(opts).toEqual(
      expect.objectContaining({
        disableAutomaticAuthentication: true,
        tokenCachePersistenceOptions: { enabled: true, name: 'securevault' },
        additionallyAllowedTenants: ['*'],
        tenantId: 'organizations',
      })
    );

    const files = fs.readdirSync(dir);
    expect(files.sort()).toEqual(['azure-auth-record.json', 'config.json']);
    const record = fs.readFileSync(path.join(dir, 'azure-auth-record.json'), 'utf8');
    expect(record).not.toMatch(/token|secret/i);

    const s = await auth.status();
    expect(s).toEqual(expect.objectContaining({ signedIn: true, method: 'device-code', account: { username: 'user@contoso.com', tenantId: TENANT } }));
  });

  it('never enables an unencrypted token cache when the OS store is unavailable', async () => {
    const { auth, identity } = await makeAuth({}, { persistence: false });
    auth.startLogin({ method: 'browser' });
    await settle(auth);
    expect(identity.created[0].options.tokenCachePersistenceOptions).toBeUndefined();
    expect(JSON.stringify(identity.created)).not.toContain('unsafeAllowUnencryptedStorage');
    // The signing-in credential is kept: it holds the in-memory tokens.
    expect(auth.getCredential()).toBe(auth.credential);
    expect((await auth.status()).signedIn).toBe(true);
  });

  it('reports an expired session as AUTH_REQUIRED without trying to sign in interactively', async () => {
    const { auth } = await makeAuth({
      getToken: async () => {
        const e = new Error('interaction_required');
        e.name = 'AuthenticationRequiredError';
        throw e;
      },
    });
    auth.startLogin({ method: 'browser' });
    await settle(auth);
    const s = await auth.status();
    expect(s.signedIn).toBe(false);
    expect(s.expired).toBe(true);
    await expect(auth.getAccessToken(ARM_SCOPE)).rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('turns sign-in failures into friendly messages', async () => {
    const { auth } = await makeAuth({
      authenticate: async () => {
        throw new Error('AADSTS50020: User account from identity provider does not exist in tenant');
      },
    });
    auth.startLogin({ method: 'browser', tenantId: TENANT });
    await settle(auth);
    expect(auth.lastError).toMatch(/not found in the selected tenant/);
    expect(auth.pending).toBeNull();
  });

  it('validates the method and tenant, and allows one sign-in at a time', async () => {
    const { auth } = await makeAuth({ authenticate: () => new Promise(() => {}) });
    expect(() => auth.startLogin({ method: 'smoke-signals' })).toThrow(/Unknown sign-in method/);
    expect(() => auth.startLogin({ method: 'browser', tenantId: 'not a tenant!' })).toThrow(/Tenant/);
    auth.startLogin({ method: 'browser' });
    expect(() => auth.startLogin({ method: 'browser' })).toThrow(/already in progress/);
    auth.cancelLogin();
  });

  it('logout forgets the account locally', async () => {
    const { auth, dir } = await makeAuth();
    auth.startLogin({ method: 'browser' });
    await settle(auth);
    auth.logout();
    expect(fs.existsSync(path.join(dir, 'azure-auth-record.json'))).toBe(false);
    expect((await auth.status()).signedIn).toBe(false);
  });

  it('a new process (e.g. `securevault run`) signs in silently from the record', async () => {
    const { auth, configStore } = await makeAuth();
    auth.startLogin({ method: 'browser' });
    await settle(auth);

    const identity2 = createFakeIdentity();
    const auth2 = await new AzureAuth({ configStore, identityModule: identity2, pluginLoader: async () => ({ available: true }) }).init();
    const { claims } = await auth2.getAccessToken(ARM_SCOPE);
    expect(claims.oid).toBe('oid-1');
    expect(identity2.created[0].options).toEqual(
      expect.objectContaining({ disableAutomaticAuthentication: true, authenticationRecord: expect.objectContaining({ username: 'user@contoso.com' }) })
    );
  });
});
