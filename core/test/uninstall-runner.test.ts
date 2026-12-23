import { EventEmitter } from 'node:events';
import type { ChildProcess, spawn } from 'node:child_process';
import { describe, expect, it, vi } from 'vitest';
import { createUninstallerRunner } from '../src/index';
import type { LaunchResult, ProgramLauncher } from '../src/index';

type Input = Parameters<ReturnType<typeof createUninstallerRunner>>[0];

function input(overrides: Partial<Input> = {}): Input {
  return {
    command: {
      raw: '',
      kind: 'exe',
      executable: 'C:\\Program Files\\Tool\\uninstall.exe',
      args: [],
      msiProductCode: null,
      exeExists: true,
      launchable: true,
      blockReason: null,
    },
    argv: ['/S'],
    cwd: 'C:\\Program Files\\Tool',
    quiet: false,
    needsAdmin: true,
    shouldStopWaiting: () => false,
    onSpawned: vi.fn(),
    ...overrides,
  };
}

function failingSpawn(code: string): typeof spawn {
  return (() => {
    const child = new EventEmitter() as ChildProcess;
    setImmediate(() => child.emit('error', Object.assign(new Error(code), { code })));
    return child;
  }) as unknown as typeof spawn;
}

function started(exitCodes: Array<number | null>): LaunchResult {
  return {
    status: 'started',
    process: { pid: 42, exitCode: () => (exitCodes.length > 1 ? exitCodes.shift()! : exitCodes[0]!), close: vi.fn() },
  };
}

describe('uninstallers that need administrator rights', () => {
  it('are handed to Windows when Dust may not start them itself', async () => {
    const launch = vi.fn<ProgramLauncher>(async () => started([null, 3010]));
    const lists = [[{ pid: 42, ppid: 1, name: 'uninstall.exe' }], []];
    const run = createUninstallerRunner({
      spawnProcess: failingSpawn('EACCES'),
      listProcesses: () => (lists.length > 1 ? lists.shift()! : lists[0]!),
      launch,
      pollMs: 1,
    });
    const request = input();
    expect(await run(request)).toEqual({ exitCode: 3010, skippedWaiting: false });
    // The uninstaller asks for the rights itself; Dust does not add more.
    expect(launch).toHaveBeenCalledWith(
      expect.objectContaining({ file: request.command.executable, args: ['/S'], elevate: false }),
    );
    expect(request.onSpawned).toHaveBeenLastCalledWith(42);
  });

  it('are reported as declined when the user answers No', async () => {
    const run = createUninstallerRunner({
      spawnProcess: failingSpawn('EACCES'),
      listProcesses: () => [],
      launch: async () => ({ status: 'declined' }),
      pollMs: 1,
    });
    expect(await run(input())).toEqual({ exitCode: null, skippedWaiting: false, declined: true });
  });

  it('ask first when a silent Windows Installer run could not ask itself', async () => {
    const spawnProcess = vi.fn();
    const launch = vi.fn<ProgramLauncher>(async () => started([0]));
    const run = createUninstallerRunner({
      spawnProcess: spawnProcess as unknown as typeof spawn,
      listProcesses: () => [],
      launch,
      pollMs: 1,
    });
    const msi = { ...input().command, kind: 'msi' as const, executable: 'msiexec.exe' };
    await run(input({ command: msi, argv: ['/X{G}', '/qn'], quiet: true, cwd: undefined }));
    expect(spawnProcess).not.toHaveBeenCalled();
    expect(launch.mock.calls[0]![0]).toMatchObject({ elevate: true, args: ['/X{G}', '/qn'] });
    expect(launch.mock.calls[0]![0].file).toMatch(/^[A-Z]:\\.*\\System32\\msiexec\.exe$/i);
  });

  it('are not started another way when the file is simply missing', async () => {
    const launch = vi.fn<ProgramLauncher>();
    const run = createUninstallerRunner({
      spawnProcess: failingSpawn('ENOENT'),
      listProcesses: () => [],
      launch,
      pollMs: 1,
    });
    expect(await run(input())).toEqual({ exitCode: null, skippedWaiting: false });
    expect(launch).not.toHaveBeenCalled();
  });
});
