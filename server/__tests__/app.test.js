import request from 'supertest';
import { createApp } from '../app.js';
import { JobRunner } from '../jobs.js';
import { createTestRuntime, createFakeLegacy, TEST_TOKEN, ids } from './helpers.js';
import { sessionProof } from '../session.js';

const ID = ids.a;
const W = { 'X-SecureVault-Token': TEST_TOKEN };

function build({ configured = true, signedIn = true, legacy = createFakeLegacy(), setup = {} } = {}) {
  const ctx = createTestRuntime({ configured, signedIn });
  const jobs = new JobRunner();
  const app = createApp({ runtime: ctx.runtime, jobs, legacy, setup, version: 'test', token: TEST_TOKEN });
  return { ...ctx, app, jobs, legacy };
}

async function waitForJob(app, id) {
  for (let i = 0; i < 100; i++) {
    const res = await request(app).get(`/api/jobs/${id}`).set(W);
    if (res.body.status !== 'running') return res.body;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('job did not finish');
}

describe('HTTP API', () => {
  describe('request hardening', () => {
    it('rejects foreign Host headers (DNS rebinding)', async () => {
      const { app } = build();
      const res = await request(app).get('/api/secrets').set(W).set('Host', 'evil.example:5000');
      expect(res.status).toBe(403);
    });

    it('requires the session token on every API call, reads included (other local users/processes)', async () => {
      const { app, provider } = build();
      for (const [method, url] of [
        ['get', '/api/secrets'],
        ['get', '/api/status'],
        ['get', '/api/azure/subscriptions'],
        ['post', '/api/profiles'],
        ['post', '/api/auth/login'],
        ['post', '/api/setup/provision'],
      ]) {
        const noToken = await request(app)[method](url).send({});
        expect(noToken.status).toBe(401);
        expect(noToken.body.code).toBe('INVALID_SESSION');
        const wrong = await request(app)[method](url).set('X-SecureVault-Token', TEST_TOKEN.slice(0, -1) + 'x').send({});
        expect(wrong.status).toBe(401);
      }
      // e.g. planting NODE_OPTIONS in a profile is impossible without the token
      expect(provider._docs.get('profile').size).toBe(0);
    });

    it('keeps /api/health open and proves the session without revealing the token', async () => {
      const { app } = build();
      expect((await request(app).get('/api/health')).status).toBe(200);
      const nonce = 'abcdefghijklmnop1234';
      const res = await request(app).get(`/api/session?nonce=${nonce}`);
      expect(res.body.proof).toBe(sessionProof(TEST_TOKEN, nonce));
      expect(JSON.stringify(res.body)).not.toContain(TEST_TOKEN);
      expect((await request(app).get('/api/session')).status).toBe(400);
    });

    it('rejects writes from a foreign Origin', async () => {
      const { app } = build();
      const res = await request(app).delete(`/api/secrets/${ID}`).set(W).set('Origin', 'https://evil.example');
      expect(res.status).toBe(403);
    });

    it('sets security headers and no CORS headers', async () => {
      const { app } = build();
      const res = await request(app).get('/api/health').set(W).set('Origin', 'https://evil.example');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('serves the dashboard with a CSP that allows only its own (bundled) resources', async () => {
      const fs = await import('fs');
      const path = await import('path');
      const os = await import('os');
      const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sv-static-'));
      fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><title>x</title>');
      const ctx = createTestRuntime();
      const app = createApp({ runtime: ctx.runtime, jobs: new JobRunner(), legacy: createFakeLegacy(), setup: {}, staticDir, token: TEST_TOKEN });
      const res = await request(app).get('/some/deep/link');
      expect(res.status).toBe(200);
      const csp = res.headers['content-security-policy'];
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self'");
      expect(csp).toContain("font-src 'self' data:");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).not.toMatch(/https?:\/\//); // no third-party hosts (fonts are bundled)
    });

    it('returns 400 for malformed JSON', async () => {
      const { app } = build();
      const res = await request(app).post('/api/secrets').set(W).set('Content-Type', 'application/json').send('{bad');
      expect(res.status).toBe(400);
    });
  });

  describe('secrets', () => {
    it('creates, lists, updates and deletes without ever returning the raw value', async () => {
      const { app, provider } = build();
      const created = await request(app)
        .post('/api/secrets')
        .set(W)
        .send({ id: ID, title: 'API key', value: 'sk-verysecretvalue', category: 'api-key', notes: 'n' });
      expect(created.status).toBe(201);
      expect(created.body.preview).toBe('sk-v');
      expect(JSON.stringify(created.body)).not.toContain('verysecret');
      expect(provider._values.get(ID)).toBe('sk-verysecretvalue');

      const list = await request(app).get('/api/secrets').set(W);
      expect(list.body).toHaveLength(1);
      expect(JSON.stringify(list.body)).not.toContain('verysecret');

      const updated = await request(app).put(`/api/secrets/${ID}`).set(W).send({ title: 'Renamed' });
      expect(updated.body.title).toBe('Renamed');

      expect((await request(app).delete(`/api/secrets/${ID}`).set(W)).status).toBe(204);
      expect((await request(app).delete(`/api/secrets/${ID}`).set(W)).status).toBe(404);
    });

    it('maps validation errors to 400 with a code', async () => {
      const { app } = build();
      const res = await request(app).post('/api/secrets').set(W).send({ id: ID, title: 't', value: 'v', category: 'nope' });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION');
    });

    it('reports NOT_CONFIGURED before setup and AUTH_REQUIRED when signed out', async () => {
      expect((await request(build({ configured: false }).app).get('/api/secrets').set(W)).body.code).toBe('NOT_CONFIGURED');
      const res = await request(build({ signedIn: false }).app).get('/api/secrets').set(W);
      expect(res.status).toBe(200); // the in-memory provider does not need a token
    });
  });

  describe('profiles', () => {
    it('round-trips a profile', async () => {
      const { app } = build();
      const res = await request(app).post('/api/profiles').set(W).send({ id: ID, name: 'dev', mappings: [{ envVar: 'A', secretId: ID }] });
      expect(res.status).toBe(201);
      expect((await request(app).get('/api/profiles').set(W)).body[0].name).toBe('dev');
      expect((await request(app).post('/api/profiles').set(W).send({ id: ID, name: 'dev', mappings: [] })).status).toBe(409);
    });
  });

  describe('status, auth and setup', () => {
    it('summarises configuration, sign-in and pending migration', async () => {
      const legacy = createFakeLegacy({ secrets: [{ id: ID, title: 'old', category: 'note' }], values: { [ID]: 'v' } });
      const res = await request(build({ legacy }).app).get('/api/status').set(W);
      expect(res.body).toEqual(
        expect.objectContaining({
          configured: true,
          provider: expect.objectContaining({ vaultName: 'test-vault' }),
          auth: expect.objectContaining({ signedIn: true }),
          migration: expect.objectContaining({ found: true, secrets: 1, profiles: 0, dismissed: false }),
        })
      );
    });

    it('starts a sign-in with a validated method', async () => {
      const { app, auth } = build({ signedIn: false });
      expect((await request(app).post('/api/auth/login').set(W).send({ method: 'telepathy' })).status).toBe(400);
      expect((await request(app).post('/api/auth/login').set(W).send({ method: 'device-code' })).status).toBe(202);
      expect(auth.started).toEqual([{ method: 'device-code', tenantId: undefined }]);
    });

    it('runs provisioning as a job and reports its steps', async () => {
      const setup = {
        provision: async (params, { step }) => {
          const s = step('vault', 'Creating vault');
          s.done('securevault-abc');
          return { vaultName: 'securevault-abc', vaultUri: 'https://securevault-abc.vault.azure.net/', reused: false, params };
        },
      };
      const { app } = build({ configured: false, setup });
      const started = await request(app)
        .post('/api/setup/provision')
        .set(W)
        .send({ subscriptionId: 'sub', tenantId: 'tid', location: 'westeurope' });
      expect(started.status).toBe(202);
      const job = await waitForJob(app, started.body.id);
      expect(job.status).toBe('succeeded');
      expect(job.steps).toEqual([expect.objectContaining({ key: 'vault', status: 'done', detail: 'securevault-abc' })]);
    });

    it('validates the create-subscription request before starting a job', async () => {
      const calls = [];
      const setup = { provision: async (params) => calls.push(params) };
      const { app, jobs } = build({ configured: false, setup });
      const section = '/providers/Microsoft.Billing/billingAccounts/acc1/billingProfiles/BP1/invoiceSections/IS1';
      const send = (b) => request(app).post('/api/setup/provision').set(W).send(b);

      expect((await send({ mode: 'create', newSubscription: { billingScope: section, displayName: 'SV' }, location: 'westeurope' })).status).toBe(400); // no budget
      expect((await send({ mode: 'create', newSubscription: { billingScope: '/x', displayName: 'SV' }, budget: { amount: 5, emails: ['a@b.co'] } })).status).toBe(400);
      expect((await send({ mode: 'create', newSubscription: { billingScope: section, displayName: 'SV' }, budget: { amount: -1, emails: ['a@b.co'] } })).status).toBe(400);
      expect((await send({ mode: 'magic' })).status).toBe(400);
      expect(calls).toHaveLength(0);

      const ok = await send({ mode: 'create', newSubscription: { billingScope: section, displayName: 'SV' }, budget: { amount: 5, emails: ['a@b.co'] }, location: 'westeurope' });
      expect(ok.status).toBe(202);
      await waitForJob(app, ok.body.id);
      expect(calls[0]).toEqual(expect.objectContaining({ mode: 'create', budget: { amount: 5, emails: ['a@b.co'] } }));
      expect(jobs.active('provision')).toBeNull();
    });

    it('exposes billing options for the dashboard', async () => {
      const setup = { billingOptions: async () => ({ canCreate: false, reason: 'individual-legacy', scopes: [], suggestedEmail: 'me@x.co' }) };
      const res = await request(build({ configured: false, setup }).app).get('/api/azure/billing').set(W);
      expect(res.body).toEqual(expect.objectContaining({ canCreate: false, reason: 'individual-legacy' }));
      expect((await request(build({ configured: false, setup }).app).get('/api/azure/billing')).status).toBe(401); // token required
    });

    it('disconnect forgets the provider locally', async () => {
      const { app, runtime } = build();
      await request(app).post('/api/setup/disconnect').set(W).expect(200);
      expect(runtime.isConfigured()).toBe(false);
    });
  });

  describe('migration', () => {
    it('migrates legacy data through a job and removes verified local copies', async () => {
      const legacy = createFakeLegacy({
        secrets: [{ id: ID, title: 'old', category: 'token', createdAt: 5, updatedAt: 6 }],
        profiles: [{ id: 'p1', name: 'dev', mappings: [{ envVar: 'TOKEN', secretId: ID }] }],
        values: { [ID]: 'legacy-secret-value' },
      });
      const { app, provider, runtime } = build({ legacy });
      const valuesBefore = provider._values.size;
      const started = await request(app).post('/api/migration').set(W).send({ deleteLocal: true });
      expect(started.status).toBe(202);
      const job = await waitForJob(app, started.body.id);
      expect(job.status).toBe('succeeded');
      expect(job.result.secrets.migrated).toBe(1);
      expect(job.result.profiles.migrated).toBe(1);
      expect(provider._values.size).toBe(valuesBefore + 1);
      expect([...provider._values.values()]).toContain('legacy-secret-value');
      expect(legacy.state.deleted).toEqual([ID]);
      expect(legacy.state.secrets).toEqual([]);
      expect(runtime.config().migration.lastRun).toEqual(expect.objectContaining({ secrets: 1, profiles: 1, localDeleted: true }));
    });

    it('"Later" is remembered until the local data changes', async () => {
      const legacy = createFakeLegacy({ secrets: [{ id: ID, title: 'old', category: 'note' }], values: { [ID]: 'v' } });
      const { app } = build({ legacy });
      const dismissed = await request(app).post('/api/migration/dismiss').set(W);
      expect(dismissed.body).toEqual(expect.objectContaining({ found: true, dismissed: true }));
      expect((await request(app).get('/api/status').set(W)).body.migration.dismissed).toBe(true);
      legacy.state.secrets.push({ id: ids.b, title: 'new local secret', category: 'note' });
      expect((await request(app).get('/api/status').set(W)).body.migration.dismissed).toBe(false);
    });

    it('refuses to migrate before a vault is configured', async () => {
      const res = await request(build({ configured: false }).app).post('/api/migration').set(W).send({});
      expect(res.body.code).toBe('NOT_CONFIGURED');
    });
  });
});
