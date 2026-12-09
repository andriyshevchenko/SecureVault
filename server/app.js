// HTTP API + dashboard. The dashboard and the API are served from the same
// origin by this one process, bound to 127.0.0.1 only.
//
// Hardening for a localhost service that can create cloud resources:
//   * Host-header allow-list (localhost / 127.0.0.1 / ::1) defeats DNS
//     rebinding: a malicious site cannot make the browser talk to us under
//     its own hostname.
//   * Every API request (except /api/health) must carry the per-launch session
//     token (server/session.js) in `X-SecureVault-Token`. Other local users and
//     processes cannot read it, and browsers only send custom headers
//     cross-origin after a CORS preflight, which we never approve (CSRF).
//   * If an Origin header is present on a write it must be our own origin.
//   * No CORS headers at all; strict CSP and anti-framing headers.
//   * Raw secret values are never part of any response.
import express from 'express';
import fs from 'fs';
import path from 'path';
import { AppError, ErrorCodes, isAppError, validation, notFound } from './errors.js';
import { inspectLegacy, migrateLegacy } from './migration.js';
import { AUTH_METHODS } from './providers/azure/auth.js';
import { validateBudget, validateNewSubscription } from './providers/azure/billing.js';
import { TOKEN_HEADER, tokensEqual, sessionProof } from './session.js';

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function hostnameOf(hostHeader) {
  if (!hostHeader) return '';
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function securityMiddleware({ allowedOrigins = [], token } = {}) {
  if (typeof token !== 'string' || token.length < 32) throw new TypeError('A session token is required');
  const extraOrigins = new Set(allowedOrigins);
  return (req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    if (!LOCAL_HOSTNAMES.has(hostnameOf(req.headers.host))) {
      return res.status(403).json({ error: 'Forbidden host', code: ErrorCodes.FORBIDDEN });
    }

    if (MUTATING.has(req.method)) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${req.headers.host}` && !extraOrigins.has(origin)) {
        return res.status(403).json({ error: 'Forbidden origin', code: ErrorCodes.FORBIDDEN });
      }
    }

    const isApi = req.path === '/api' || req.path.startsWith('/api/');
    const open = req.method === 'GET' && (req.path === '/api/health' || req.path === '/api/session');
    if (isApi && !open) {
      if (!tokensEqual(token, req.headers[TOKEN_HEADER])) {
        return res.status(401).json({
          error: 'This SecureVault page belongs to an old or different session. Run `securevault` to open it again.',
          code: 'INVALID_SESSION',
        });
      }
    }
    next();
  };
}

const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'", // inline style attributes used by Radix UI positioning
  "font-src 'self' data:", // small bundled font subsets are inlined by Vite
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

/**
 * @param {{ runtime: import('./runtime.js').Runtime, jobs: import('./jobs.js').JobRunner,
 *           legacy: ReturnType<import('./legacy/legacyStore.js').createLegacyStore>,
 *           setup: ReturnType<import('./azureSetup.js').createAzureSetup>,
 *           staticDir?: string, version?: string, allowedOrigins?: string[] }} deps
 */
export function createApp({ runtime, jobs, legacy, setup, staticDir, version = 'dev', allowedOrigins = [], token }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', false);
  app.use(securityMiddleware({ allowedOrigins, token }));
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', express.json({ limit: '64kb' }));

  const body = (req) => (req.body && typeof req.body === 'object' ? req.body : {});

  // "Later" is remembered until the amount of local data changes.
  const migrationStatus = (config) => {
    const info = inspectLegacy(legacy);
    const d = config.migration?.dismissed;
    const dismissed = Boolean(d && d.secrets === info.secrets && d.profiles === info.profiles && !info.error);
    return { ...info, dismissed, lastRun: config.migration?.lastRun ?? null };
  };

  // ------------------------------------------------------------------ health
  app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', service: 'SecureVault Backend', version });
  });

  // Lets the CLI confirm that a running dashboard is really ours: only the
  // holder of the session token can produce this proof.
  app.get('/api/session', (req, res) => {
    const nonce = String(req.query.nonce ?? '');
    if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw validation('nonce required');
    res.json({ proof: sessionProof(token, nonce), version });
  });

  // ------------------------------------------------------------------ status
  app.get('/api/status', async (req, res) => {
    const config = runtime.config();
    const configured = runtime.isConfigured();
    let provider = null;
    if (configured) {
      const p = config.provider;
      provider = {
        kind: p.kind,
        vaultName: p.vaultName,
        vaultUri: p.vaultUri,
        subscriptionId: p.subscriptionId,
        resourceGroup: p.resourceGroup,
        location: p.location,
        tenantId: p.tenantId,
        portalUrl: p.vaultResourceId ? `https://portal.azure.com/#@${p.tenantId}/resource${p.vaultResourceId}` : null,
        budget: p.budget ? { amount: p.budget.amount, emails: p.budget.emails, currency: p.budget.currency ?? null } : null,
        budgetUrl: p.subscriptionId
          ? `https://portal.azure.com/#@${p.tenantId}/resource/subscriptions/${p.subscriptionId}/costByResource`
          : null,
      };
    }
    const auth = await runtime.auth.status({ verify: true });
    const migration = migrationStatus(config);
    res.json({ version, configured, provider, auth, migration, jobs: { provision: jobs.latest('provision'), migration: jobs.latest('migration') } });
  });

  // -------------------------------------------------------------------- auth
  app.post('/api/auth/login', (req, res) => {
    const { method = 'browser', tenantId } = body(req);
    if (!AUTH_METHODS.includes(method)) throw validation(`method must be one of: ${AUTH_METHODS.join(', ')}`);
    if (tenantId !== undefined && typeof tenantId !== 'string') throw validation('tenantId must be a string');
    runtime.auth.startLogin({ method, tenantId });
    res.status(202).json({ started: true });
  });

  app.post('/api/auth/cancel', (req, res) => {
    runtime.auth.cancelLogin();
    res.json({ cancelled: true });
  });

  app.post('/api/auth/logout', (req, res) => {
    runtime.auth.logout();
    res.json({ signedOut: true });
  });

  // ---------------------------------------------------------- azure setup
  app.get('/api/azure/subscriptions', async (req, res) => {
    res.json(await setup.listSubscriptions());
  });

  app.get('/api/azure/locations', async (req, res) => {
    const { subscriptionId, tenantId } = req.query;
    res.json(await setup.listLocations({ subscriptionId: String(subscriptionId ?? ''), tenantId: String(tenantId ?? '') }));
  });

  app.get('/api/azure/billing', async (req, res) => {
    res.json(await setup.billingOptions());
  });

  app.post('/api/setup/provision', (req, res) => {
    const { mode = 'existing', subscriptionId, tenantId, location, resourceGroup, newSubscription, budget } = body(req);
    if (mode !== 'existing' && mode !== 'create') throw validation('mode must be "existing" or "create"');
    if (mode === 'existing') {
      for (const [k, v] of Object.entries({ subscriptionId, tenantId })) {
        if (typeof v !== 'string' || !v) throw validation(`${k} is required`);
      }
    } else {
      validateNewSubscription(newSubscription);
      if (budget === undefined || budget === null) throw validation('Set a monthly budget for the new subscription');
    }
    validateBudget(budget);
    if (location !== undefined && typeof location !== 'string') throw validation('location must be a string');
    if (resourceGroup !== undefined && typeof resourceGroup !== 'string') throw validation('resourceGroup must be a string');
    if (jobs.active('migration')) throw new AppError(ErrorCodes.BUSY, 'Wait for the migration to finish first.', 409);
    const params = { mode, subscriptionId, tenantId, location, resourceGroup, newSubscription, budget };
    const job = jobs.start('provision', (ctx) => setup.provision(params, ctx));
    res.status(202).json(job);
  });

  app.post('/api/setup/disconnect', (req, res) => {
    if (jobs.active('migration') || jobs.active('provision')) throw new AppError(ErrorCodes.BUSY, 'An operation is still running.', 409);
    runtime.disconnect();
    res.json({ disconnected: true });
  });

  // -------------------------------------------------------------- migration
  app.get('/api/migration', (req, res) => {
    res.json(migrationStatus(runtime.config()));
  });

  app.post('/api/migration/dismiss', (req, res) => {
    const info = inspectLegacy(legacy);
    runtime.configStore.update((c) => ({
      ...c,
      migration: { ...c.migration, dismissed: { secrets: info.secrets, profiles: info.profiles, at: Date.now() } },
    }));
    res.json(migrationStatus(runtime.config()));
  });

  app.post('/api/migration', (req, res) => {
    const { deleteLocal = true } = body(req);
    if (typeof deleteLocal !== 'boolean') throw validation('deleteLocal must be a boolean');
    const service = runtime.getService(); // throws NOT_CONFIGURED before a job starts
    if (jobs.active('provision')) throw new AppError(ErrorCodes.BUSY, 'Wait for the vault setup to finish first.', 409);
    const job = jobs.start('migration', async ({ step }) => {
      const s = step('connect', 'Connecting to the vault');
      await service.provider.check();
      s.done();
      const report = await migrateLegacy({ legacy, service, deleteLocal, step });
      runtime.recordMigration({
        secrets: report.secrets.migrated + report.secrets.alreadyPresent,
        profiles: report.profiles.migrated + report.profiles.alreadyPresent,
        failed: report.secrets.failed.length + report.profiles.failed.length,
        localDeleted: report.localDeleted,
      });
      return report;
    });
    res.status(202).json(job);
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) throw notFound('Job not found');
    res.json(job);
  });

  // ---------------------------------------------------------------- secrets
  app.get('/api/secrets', async (req, res) => {
    res.json(await runtime.getService().listSecrets());
  });

  app.post('/api/secrets', async (req, res) => {
    res.status(201).json(await runtime.getService().createSecret(body(req)));
  });

  app.put('/api/secrets/:id', async (req, res) => {
    res.json(await runtime.getService().updateSecret(req.params.id, body(req)));
  });

  app.delete('/api/secrets/:id', async (req, res) => {
    await runtime.getService().deleteSecret(req.params.id);
    res.status(204).send();
  });

  // --------------------------------------------------------------- profiles
  app.get('/api/profiles', async (req, res) => {
    res.json(await runtime.getService().listProfiles());
  });

  app.post('/api/profiles', async (req, res) => {
    res.status(201).json(await runtime.getService().createProfile(body(req)));
  });

  app.put('/api/profiles/:id', async (req, res) => {
    res.json(await runtime.getService().updateProfile(req.params.id, body(req)));
  });

  app.delete('/api/profiles/:id', async (req, res) => {
    await runtime.getService().deleteProfile(req.params.id);
    res.status(204).send();
  });

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Not found', code: ErrorCodes.NOT_FOUND });
  });

  // -------------------------------------------------------------- dashboard
  if (staticDir && fs.existsSync(path.join(staticDir, 'index.html'))) {
    const indexHtml = path.join(staticDir, 'index.html');
    app.use((req, res, next) => {
      res.setHeader('Content-Security-Policy', CSP);
      next();
    });
    app.use(express.static(staticDir, { index: false, fallthrough: true, dotfiles: 'deny' }));
    app.get(/.*/, (req, res) => {
      res.setHeader('Cache-Control', 'no-cache');
      res.sendFile(indexHtml);
    });
  }

  // ------------------------------------------------------------------ errors
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Malformed JSON body', code: ErrorCodes.BAD_REQUEST });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request body too large', code: ErrorCodes.BAD_REQUEST });
    }
    if (isAppError(err)) {
      return res.status(err.status).json({ error: err.message, code: err.code });
    }
    console.error('Unhandled error:', err);
    res.status(500).json({ error: 'Internal error', code: 'INTERNAL' });
  });

  return app;
}
