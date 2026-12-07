import { jest } from '@jest/globals';
import { parseArgs, runCommand } from '../../bin/run.js';
import { createTestRuntime, ids } from './helpers.js';
import { notConfigured, authRequired } from '../errors.js';

const ID = ids.a;
const PID = ids.b;

describe('securevault run', () => {
  let log;
  let err;
  let warn;
  beforeEach(() => {
    log = jest.spyOn(console, 'log').mockImplementation(() => {});
    err = jest.spyOn(console, 'error').mockImplementation(() => {});
    warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    err.mockRestore();
    warn.mockRestore();
  });

  it('parses flags and keeps everything after -- for the child', () => {
    expect(parseArgs(['--profile', 'dev', '--', 'node', '--profile', 'x'])).toEqual({
      commandParts: ['node', '--profile', 'x'],
      profileName: 'dev',
      detach: false,
      allowMissing: false,
    });
    expect(parseArgs(['--profile=dev', '--allow-missing', '--', 'echo'])).toEqual(
      expect.objectContaining({ profileName: 'dev', allowMissing: true, commandParts: ['echo'] })
    );
  });

  it('injects secrets from the provider into the child environment', async () => {
    const { runtime } = createTestRuntime();
    const service = runtime.getService();
    await service.createSecret({ id: ID, title: 'T', value: 'injected-value', category: 'token' });
    await service.createProfile({ id: PID, name: 'dev', mappings: [{ envVar: 'SV_TEST_SECRET', secretId: ID }] });

    const code = await runCommand(
      ['--profile', 'dev', '--', process.execPath, '-e', 'process.exit(process.env.SV_TEST_SECRET === "injected-value" ? 0 : 3)'],
      { runtimeFactory: async () => runtime }
    );
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith('Injecting 1 environment variable(s): SV_TEST_SECRET');
  });

  it('forwards the child exit code', async () => {
    const { runtime } = createTestRuntime();
    await runtime.getService().createProfile({ id: PID, name: 'dev', mappings: [] });
    const code = await runCommand(['--profile', 'dev', '--', process.execPath, '-e', 'process.exit(7)'], { runtimeFactory: async () => runtime });
    expect(code).toBe(7);
  });

  it('does not start the command when a mapped secret is missing, unless --allow-missing', async () => {
    const { runtime } = createTestRuntime();
    const service = runtime.getService();
    await service.createSecret({ id: ID, title: 'T', value: 'present-value', category: 'token' });
    await service.createProfile({ id: PID, name: 'dev', mappings: [{ envVar: 'OK', secretId: ID }, { envVar: 'GONE', secretId: ids.c }] });
    const os = await import('os');
    const marker = `${os.tmpdir()}/sv-run-marker-${process.pid}`;
    const script = `require('fs').writeFileSync(${JSON.stringify(marker)}, process.env.OK || '')`;
    const fs = await import('fs');
    fs.rmSync(marker, { force: true });

    expect(await runCommand(['--profile', 'dev', '--', process.execPath, '-e', script], { runtimeFactory: async () => runtime })).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('GONE'));

    expect(await runCommand(['--profile', 'dev', '--allow-missing', '--', process.execPath, '-e', script], { runtimeFactory: async () => runtime })).toBe(0);
    expect(fs.readFileSync(marker, 'utf8')).toBe('present-value');
    fs.rmSync(marker, { force: true });
  });

  it('explains when the sign-in cannot be shared because there is no OS credential store', async () => {
    const runtime = {
      auth: { persistence: { available: false }, settings: () => ({ method: 'browser' }) },
      getService: () => ({
        resolveProfileEnv: async () => {
          throw authRequired();
        },
      }),
    };
    expect(await runCommand(['--profile', 'dev', '--', 'echo'], { runtimeFactory: async () => runtime })).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('no usable OS credential store'));
  });

  it('refuses to run when setup or sign-in is missing, with a dashboard hint', async () => {
    const fail = (e) => async () => ({
      getService: () => ({
        resolveProfileEnv: async () => {
          throw e;
        },
      }),
    });
    expect(await runCommand(['--profile', 'dev', '--', 'echo'], { runtimeFactory: fail(notConfigured()) })).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('dashboard'));
    expect(await runCommand(['--profile', 'dev', '--', 'echo'], { runtimeFactory: fail(authRequired()) })).toBe(1);
    expect(err).toHaveBeenCalledWith(expect.stringContaining('sign in'));
  });

  it('requires a profile and a command', async () => {
    expect(await runCommand(['echo'])).toBe(1);
    expect(await runCommand(['--profile', 'dev'])).toBe(1);
  });
});
