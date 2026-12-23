import type { LaunchRequest, LaunchResult } from '@dust/core';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { encodeMessage, MAX_ANSWER_BYTES, parseTaskArgument, pipePath } from '../src/main/elevated/protocol';
import type { ElevatedTask, HelperMessage, MachineItemResult } from '../src/main/elevated/protocol';
import { createElevatedTasks } from '../src/main/elevated/tasks';
import type { ElevatedTasksDeps } from '../src/main/elevated/tasks';

// The launcher is always replaced here. No test may start a program with administrator rights.

const ITEMS = [
  { ruleId: 'error-reports', path: 'C:\\ProgramData\\WER\\A' },
  { ruleId: 'error-reports', path: 'C:\\ProgramData\\WER\\B' },
];

const result = (index: number, patch: Partial<MachineItemResult> = {}): MachineItemResult => ({
  index,
  status: 'done',
  deletedBytes: 10,
  skippedLocked: 0,
  errorCount: 0,
  keptRecent: 0,
  folderKept: false,
  code: null,
  ...patch,
});

type Helper = (socket: Socket, task: ElevatedTask, say: (message: HelperMessage) => void) => void | Promise<void>;

/** A stand-in for the elevated process, which connects to the pipe like the real one. */
function helperProcess(helper: Helper) {
  const state = { exitCode: null as number | null, closed: 0, requests: [] as LaunchRequest[] };
  const launch = async (request: LaunchRequest): Promise<LaunchResult> => {
    state.requests.push(request);
    const task = parseTaskArgument(request.args)!;
    const socket = connect(pipePath(task));
    socket.on('error', () => {});
    socket.once(
      'connect',
      () => void helper(socket, task, (message) => socket.write(encodeMessage(task.nonce, message))),
    );
    const process = { pid: 1, exitCode: () => state.exitCode, close: () => void (state.closed += 1) };
    return { status: 'started', process };
  };
  return { state, launch };
}

function tasks(launch: ElevatedTasksDeps['launch'], overrides: Partial<ElevatedTasksDeps> = {}) {
  return createElevatedTasks({
    execPath: 'C:\\Dust\\Dust.exe',
    directory: 'C:\\Windows',
    launch,
    pollMs: 10,
    ...overrides,
  });
}

describe.runIf(process.platform === 'win32')('the administrator helper as Dust sees it', () => {
  it('is started once for all items, and its answers are matched to them', async () => {
    const { state, launch } = helperProcess((socket, _task, say) => {
      say({ type: 'item', result: result(1, { status: 'failed', deletedBytes: 0, code: 'GUARD' }) });
      say({ type: 'item', result: result(0) });
      say({ type: 'item', result: result(0, { deletedBytes: 999 }) });
      say({ type: 'done' });
      socket.end();
    });
    const outcome = await tasks(launch, { baseArgs: ['F:\\Dust\\app'] }).cleanMachineItems(ITEMS);
    expect(outcome.end).toBe('finished');
    expect(outcome.results.map((entry) => [entry?.deletedBytes, entry?.code])).toEqual([
      [10, null],
      [0, 'GUARD'],
    ]);
    expect(state.requests).toHaveLength(1);
    expect(state.requests[0]).toMatchObject({ elevate: true, hidden: true, directory: 'C:\\Windows' });
    expect(state.requests[0]!.args[0]).toBe('F:\\Dust\\app');
    expect(state.closed).toBe(1);
  });

  it('reports how Disk Cleanup ended, also when the helper is lost', async () => {
    const ending = async (...said: HelperMessage[]) => {
      const { state, launch } = helperProcess((socket, _task, say) => {
        for (const message of said) say(message);
        socket.end();
      });
      const outcome = await tasks(launch).cleanWindows(['updates']);
      expect(parseTaskArgument(state.requests[0]!.args)).toMatchObject({ kind: 'windows-cleanup', parts: ['updates'] });
      return outcome;
    };
    expect(await ending({ type: 'windows', ok: true }, { type: 'done' })).toEqual({ ok: true });
    const restart = { type: 'windows', ok: false, reason: 'restart-needed' } as const;
    expect(await ending(restart, { type: 'done' })).toEqual({ ok: false, reason: 'restart-needed' });
    expect(await ending({ type: 'not-elevated' }, { type: 'done' })).toEqual({ ok: false, reason: 'no-rights' });
    expect(await ending()).toEqual({ ok: false, reason: 'stopped' });
    const declined = await tasks(async () => ({ status: 'declined' })).cleanWindows(['updates']);
    expect(declined).toEqual({ ok: false, reason: 'declined' });
  });

  it('tells apart: declined, not started, and never asked', async () => {
    expect(await tasks(async () => ({ status: 'declined' })).cleanMachineItems(ITEMS)).toEqual({
      end: 'declined',
      results: [null, null],
    });
    const failed = tasks(async () => ({ status: 'failed', code: 5 }));
    expect((await failed.cleanMachineItems(ITEMS)).end).toBe('not-started');
    expect(await failed.toggleStartup('0123456789abcdef', 'enable')).toEqual({ ok: false, reason: 'failed' });

    const launch = vi.fn();
    expect((await tasks(launch).cleanMachineItems([{ ruleId: 'x', path: '..\\evil' }])).end).toBe('not-started');
    expect(await tasks(launch).toggleStartup('not an id', 'enable')).toEqual({ ok: false, reason: 'failed' });
    expect(launch).not.toHaveBeenCalled();
  });

  it('keeps what was reported before a crash', async () => {
    const { state, launch } = helperProcess((socket, _task, say) => {
      say({ type: 'item', result: result(0) });
      socket.end();
      state.exitCode = 1;
    });
    const outcome = await tasks(launch).cleanMachineItems(ITEMS);
    expect(outcome.end).toBe('crashed');
    expect(outcome.results[0]).toEqual(result(0));
    expect(outcome.results[1]).toBeNull();
  });

  it('notices a helper that ends before it connects', async () => {
    const process = { pid: 1, exitCode: () => 12, close: () => {} };
    const outcome = await tasks(async () => ({ status: 'started', process })).cleanMachineItems(ITEMS);
    expect(outcome.end).toBe('crashed');
  });

  it('stops waiting for one that never connects or never finishes', async () => {
    const process = { pid: 1, exitCode: () => null, close: () => {} };
    const silent = tasks(async () => ({ status: 'started', process }), { connectTimeoutMs: 50 });
    expect((await silent.cleanMachineItems(ITEMS)).end).toBe('timed-out');

    let closed = false;
    const { launch } = helperProcess((socket) => {
      socket.on('close', () => (closed = true));
    });
    expect((await tasks(launch, { cleanTimeoutMs: 80 }).cleanMachineItems(ITEMS)).end).toBe('timed-out');
    // That is what tells the helper to stop.
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it.each<[string, Helper]>([
    ['garbage', (socket) => void socket.write('hello\n')],
    ['an answer with a wrong nonce', (socket) => void socket.write(encodeMessage('0'.repeat(32), { type: 'done' }))],
    ['too much', (socket) => void socket.write('x'.repeat(MAX_ANSWER_BYTES + 1))],
    ['an early goodbye', (socket) => void socket.end()],
  ])('believes nothing after %s', async (_name, helper) => {
    const { launch } = helperProcess(helper);
    const outcome = await tasks(launch).cleanMachineItems(ITEMS);
    expect(outcome).toEqual({ end: 'crashed', results: [null, null] });
  });

  it('turns away a second client', async () => {
    let turnedAway = false;
    const { launch } = helperProcess(async (_socket, task, say) => {
      const second = connect(pipePath(task));
      second.on('error', () => {});
      await new Promise<void>((resolve) => second.once('close', () => resolve()));
      turnedAway = true;
      say({ type: 'done' });
    });
    expect((await tasks(launch).cleanMachineItems(ITEMS)).end).toBe('finished');
    expect(turnedAway).toBe(true);
  });

  it('passes on that the helper got no rights', async () => {
    const { launch } = helperProcess((_socket, _task, say) => {
      say({ type: 'not-elevated' });
      say({ type: 'done' });
    });
    expect((await tasks(launch).cleanMachineItems(ITEMS)).end).toBe('not-elevated');
    expect(await tasks(launch).toggleStartup('0123456789abcdef', 'enable')).toEqual({
      ok: false,
      reason: 'needs-admin',
    });
  });

  it('shows one prompt at a time, and reports startup answers', async () => {
    let open = 0;
    let most = 0;
    const { launch } = helperProcess(async (_socket, _task, say) => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((resolve) => setTimeout(resolve, 20));
      open -= 1;
      say({ type: 'startup', ok: true });
      say({ type: 'done' });
    });
    const elevated = tasks(launch);
    const id = '0123456789abcdef';
    expect(await Promise.all([elevated.toggleStartup(id, 'enable'), elevated.toggleStartup(id, 'disable')])).toEqual([
      { ok: true },
      { ok: true },
    ]);
    expect(most).toBe(1);
  });
});
