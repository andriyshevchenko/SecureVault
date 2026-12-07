import { jest } from '@jest/globals';
import { parseArgs, runCommand } from '../../bin/run.js';
import { createTestRuntime } from './helpers.js';
import { notConfigured, authRequired } from '../errors.js';

const ID = '11111111-1111-4111-8111-111111111111';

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
    });
  });

  it('injects secrets from the provider into the child environment', async () => {
    const { runtime } = createTestRuntime();
    const service = runtime.getService();
    await service.createSecret({ id: ID, title: 'T', value: 'injected-value', category: 'token' });
    await service.createProfile({ id: 'p1', name: 'dev', mappings: [{ envVar: 'SV_TEST_SECRET', secretId: ID }] });

    const code = await runCommand(
      ['--profile', 'dev', '--', process.execPath, '-e', 'process.exit(process.env.SV_TEST_SECRET === "injected-value" ? 0 : 3)'],
      { runtimeFactory: async () => runtime }
    );
    expect(code).toBe(0);
    expect(log).toHaveBeenCalledWith('Injecting 1 environment variable(s): SV_TEST_SECRET');
  });

  it('forwards the child exit code', async () => {
    const { runtime } = createTestRuntime();
    await runtime.getService().createProfile({ id: 'p1', name: 'dev', mappings: [] });
    const code = await runCommand(['--profile', 'dev', '--', process.execPath, '-e', 'process.exit(7)'], { runtimeFactory: async () => runtime });
    expect(code).toBe(7);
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
