import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LaunchRequest, LaunchResult } from '@dust/core';
import { describe, expect, it, vi } from 'vitest';
import {
  ELEVATED_FLAG,
  EXIT_OTHER_ACCOUNT,
  elevationAckPath,
  hasElevatedFlag,
  isSameAccount,
  relaunchArgs,
  relaunchAsAdministrator,
  takeLockWithin,
} from '../src/main/elevation';
import type { RelaunchDeps } from '../src/main/elevation';

const ME = 'S-1-5-21-1-2-3-1001';
const ADMIN = 'S-1-5-21-1-2-3-500';

describe('relaunch arguments', () => {
  it('carry the account that asked and nothing from the current command line', () => {
    expect(relaunchArgs({ packaged: true, appPath: 'C:\\Dust', sid: ME, extra: ['--dust-uninstall=abc'] })).toEqual([
      ELEVATED_FLAG,
      `--dust-user-sid=${ME}`,
      '--dust-uninstall=abc',
    ]);
    expect(relaunchArgs({ packaged: false, appPath: 'F:\\Dust\\app', sid: ME })[0]).toBe('F:\\Dust\\app');
  });

  it('are only accepted by a copy that runs as the same account', () => {
    const argv = ['Dust.exe', ...relaunchArgs({ packaged: true, appPath: '', sid: ME })];
    expect(hasElevatedFlag(argv)).toBe(true);
    expect(isSameAccount(argv, ME)).toBe(true);
    expect(isSameAccount(argv, ADMIN)).toBe(false);
    expect(isSameAccount(argv, null)).toBe(false);
    expect(isSameAccount(['Dust.exe', ELEVATED_FLAG], ME)).toBe(false);
    expect(isSameAccount([...argv, `--dust-user-sid=${ADMIN}`], ADMIN)).toBe(false);
  });

  it('keeps the ready sign in the user data directory', () => {
    expect(elevationAckPath('C:\\Data')).toBe(join('C:\\Data', 'elevated.ready'));
  });
});

describe('relaunchAsAdministrator', () => {
  function setup(result: LaunchResult, overrides: Partial<RelaunchDeps> = {}) {
    let clock = 0;
    const log: string[] = [];
    const launch = vi.fn(async (_request: LaunchRequest) => {
      log.push('launch');
      return result;
    });
    const deps: RelaunchDeps = {
      sid: ME,
      packaged: true,
      execPath: 'C:\\Dust\\Dust.exe',
      appPath: 'C:\\Dust\\app',
      directory: 'C:\\Windows',
      launch,
      clearAck: () => log.push('clear'),
      ackExists: () => false,
      releaseLock: () => log.push('release'),
      takeLock: () => {
        log.push('take');
        return true;
      },
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      },
      ...overrides,
    };
    return { deps, log, launch, elapsed: () => clock };
  }
  const running = (exitCode: () => number | null = () => null): LaunchResult => ({
    status: 'started',
    process: { pid: 1, exitCode, close: () => {} },
  });

  it('never lets go of the lock when the user answers No or Windows fails', async () => {
    for (const status of ['declined', 'failed'] as const) {
      const { deps, log, launch } = setup(status === 'failed' ? { status, code: 5 } : { status });
      expect(await relaunchAsAdministrator(deps)).toBe(status);
      expect(launch.mock.calls[0]![0].elevate).toBe(true);
      expect(log).toEqual(['clear', 'launch']);
    }
  });

  it('hands over once the elevated copy has its window up', async () => {
    let polls = 0;
    const { deps, log } = setup(running(), { ackExists: () => (polls += 1) > 3 });
    expect(await relaunchAsAdministrator(deps)).toBe('started');
    expect(log).toEqual(['clear', 'launch', 'release']);
  });

  it('notices at once when the elevated copy ends, and takes the lock back', async () => {
    for (const [code, outcome] of [
      [EXIT_OTHER_ACCOUNT, 'other-account'],
      [1, 'failed'],
      [0, 'failed'],
    ] as const) {
      const { deps, log, elapsed } = setup(running(() => code));
      expect(await relaunchAsAdministrator(deps)).toBe(outcome);
      expect(log.at(-1)).toBe('take');
      expect(elapsed()).toBeLessThan(1_000);
    }
  });

  it('gives up after the timeout and takes the lock back, unless the other copy has it', async () => {
    const { deps, log } = setup(running());
    expect(await relaunchAsAdministrator(deps)).toBe('failed');
    expect(log.at(-1)).toBe('take');
    expect(await relaunchAsAdministrator({ ...deps, takeLock: () => false })).toBe('started');
  });

  it('does not ask Windows when it does not know the account', async () => {
    const { deps, launch } = setup(running(), { sid: null });
    expect(await relaunchAsAdministrator(deps)).toBe('failed');
    expect(launch).not.toHaveBeenCalled();
  });
});

describe('takeLockWithin', () => {
  it('tries again for a while', async () => {
    let tries = 0;
    expect(
      await takeLockWithin(
        () => (tries += 1) === 3,
        1_000,
        async () => {},
      ),
    ).toBe(true);
    expect(
      await takeLockWithin(
        () => false,
        1_000,
        async () => {},
      ),
    ).toBe(false);
  });

  it('tries once when there is no time to wait', async () => {
    const take = vi.fn(() => false);
    expect(await takeLockWithin(take, 0)).toBe(false);
    expect(take).toHaveBeenCalledOnce();
  });
});

describe('starting Dust', () => {
  const source = readFileSync(join(__dirname, '..', 'src', 'main', 'index.ts'), 'utf8');

  it('asks for administrator rights only from a request of the user', () => {
    expect(source).not.toMatch(/powershell|decideElevation|child_process/i);
    // One definition; the calls are in the two handlers that answer a button.
    const calls = [...source.matchAll(/relaunchElevated\(/g)].length;
    const handlers = source.slice(source.indexOf('relaunchElevated: () =>'));
    expect([...handlers.matchAll(/relaunchElevated\(/g)].length).toBe(calls);
    expect(source.match(/launchProgram/g)).toHaveLength(2);
  });

  it('decides about the helper and the account before Dust itself starts', () => {
    const helper = source.lastIndexOf('runElevatedHelper(process.argv)');
    const account = source.lastIndexOf('app.exit(EXIT_OTHER_ACCOUNT)');
    const start = source.lastIndexOf('startDust()');
    expect(source.lastIndexOf('prepareNativeCalls()')).toBeLessThan(helper);
    expect(helper).toBeLessThan(account);
    expect(account).toBeLessThan(start);
  });
});
