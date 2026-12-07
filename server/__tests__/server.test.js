import http from 'http';
import net from 'net';
import fs from 'fs';
import path from 'path';
import { startServer, listen } from '../index.js';
import { findRunningDashboard, readSession, SESSION_FILE, TOKEN_HEADER } from '../session.js';
import { tempDir } from './helpers.js';

process.env.SECUREVAULT_DISABLE_TOKEN_CACHE = '1';

async function freePort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}

async function occupy(port) {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  return srv;
}

const close = (srv) => new Promise((r) => srv.close(() => r()));

describe('dashboard server start-up', () => {
  const started = [];
  afterEach(async () => {
    while (started.length) await close(started.pop());
  });

  it('rejects with EADDRINUSE instead of pretending to run when the port is taken', async () => {
    const port = await freePort();
    const blocker = await occupy(port);
    try {
      await expect(listen((req, res) => res.end(), port)).rejects.toMatchObject({ code: 'EADDRINUSE' });
      await expect(startServer({ port, configDir: tempDir(), staticDir: '/nonexistent' })).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await close(blocker);
    }
  });

  it('moves to the next free port when the default one is busy, and records the session', async () => {
    const port = await freePort();
    const blocker = await occupy(port);
    const configDir = tempDir();
    try {
      const s = await startServer({ port, allowFallback: true, configDir, staticDir: '/nonexistent' });
      started.push(s.server);
      expect(s.port).not.toBe(port);
      expect(s.url).toBe(`http://127.0.0.1:${s.port}/#token=${s.token}`);
      const session = readSession(configDir);
      expect(session).toEqual(expect.objectContaining({ port: s.port, token: s.token, pid: process.pid }));
      if (process.platform !== 'win32') {
        expect(fs.statSync(path.join(configDir, SESSION_FILE)).mode & 0o077).toBe(0); // only the owner can read the token
      }
    } finally {
      await close(blocker);
    }
  });

  it('serves the API only with the session token and removes the session on shutdown', async () => {
    const configDir = tempDir();
    const s = await startServer({ port: await freePort(), configDir, staticDir: '/nonexistent' });
    const get = (headers = {}) =>
      new Promise((resolve) => http.get(`http://127.0.0.1:${s.port}/api/status`, { headers }, (res) => resolve(res.statusCode)).on('error', () => resolve(0)));
    expect(await get()).toBe(401);
    expect(await get({ [TOKEN_HEADER]: s.token })).toBe(200);
    await close(s.server);
    expect(readSession(configDir)).toBeNull();
  });

  it('recognises its own running dashboard, but not something else squatting on the port', async () => {
    const configDir = tempDir();
    const s = await startServer({ port: await freePort(), configDir, staticDir: '/nonexistent' });
    started.push(s.server);
    expect(await findRunningDashboard(configDir)).toEqual(expect.objectContaining({ port: s.port, token: s.token }));

    // A squatter that answers everything with success.
    const squatter = http.createServer((req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: true, proof: 'forged' }));
    });
    await new Promise((r) => squatter.listen(0, '127.0.0.1', r));
    const otherDir = tempDir();
    fs.writeFileSync(path.join(otherDir, SESSION_FILE), JSON.stringify({ port: squatter.address().port, token: 'x'.repeat(43) }));
    const seen = [];
    squatter.on('request', (req) => seen.push(req.headers));
    expect(await findRunningDashboard(otherDir)).toBeNull();
    expect(JSON.stringify(seen)).not.toContain('x'.repeat(43)); // the token is never sent
    await close(squatter);
  });
});
