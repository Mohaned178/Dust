import { buildCommandLine, launchProgram, MAX_COMMAND_LINE_CHARS } from '@dust/core';
import type { LaunchedProcess, ProgramLauncher } from '@dust/core';
import { createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { encodeTaskArgument, itemsThatFit, MAX_ANSWER_BYTES, newTaskIds, parseMessage, pipePath } from './protocol';
import type {
  ElevatedJob,
  ElevatedTask,
  HelperMessage,
  MachineCleanItem,
  MachineItemResult,
  StartupTaskReason,
  StartupToggleAction,
  WindowsCleanupReason,
  WindowsPart,
} from './protocol';

// The side of the administrator helper that runs in the normal, unelevated Dust: open a pipe, start the helper
// (Windows shows its prompt), collect the answers, close everything.

export type TaskEnd =
  /** The helper finished; its answers are complete. */
  | 'finished'
  /** The user answered No to the Windows prompt. Nothing was changed. */
  | 'declined'
  /** Windows could not start the helper. Nothing was changed. */
  | 'not-started'
  /** The helper stopped early or sent something unexpected. What it reported before that still counts. */
  | 'crashed'
  | 'timed-out';

export interface TaskOutcome {
  end: TaskEnd;
  messages: HelperMessage[];
}

export interface ElevatedTasksDeps {
  execPath: string;
  /** Arguments that go before the task: the app folder when Dust runs unpackaged. */
  baseArgs?: readonly string[];
  /** Working folder of the helper. */
  directory: string;
  /** The window the Windows prompt belongs to. */
  ownerWindow?: () => Buffer | undefined;
  launch?: ProgramLauncher;
  /** How long the helper may take to connect after the user agreed. */
  connectTimeoutMs?: number;
  cleanTimeoutMs?: number;
  startupTimeoutMs?: number;
  pollMs?: number;
}

export interface MachineCleanOutcome {
  end: TaskEnd | 'not-elevated';
  /** One entry per requested item, in the same order. Null: nothing is known about it, treat it as not cleaned. */
  results: Array<MachineItemResult | null>;
}

export type StartupTaskOutcome = { ok: true } | { ok: false; reason: StartupTaskReason | 'declined' };

export type WindowsCleanupOutcome =
  { ok: true } | { ok: false; reason: WindowsCleanupReason | 'declined' | 'no-rights' };

export interface ElevatedTasks {
  /** Can take many minutes. Other tasks do not wait for it. */
  cleanWindows(parts: readonly WindowsPart[]): Promise<WindowsCleanupOutcome>;
  cleanMachineItems(items: readonly MachineCleanItem[]): Promise<MachineCleanOutcome>;
  toggleStartup(id: string, action: StartupToggleAction): Promise<StartupTaskOutcome>;
}

const CONNECT_TIMEOUT_MS = 60_000;
export const CLEAN_TIMEOUT_MS = 30 * 60_000;
export const STARTUP_TIMEOUT_MS = 60_000;
/** Windows needs up to an hour for old updates on a slow PC. */
export const WINDOWS_TIMEOUT_MS = 3 * 60 * 60_000;
const POLL_MS = 250;
/** Answers written just before the helper ended may still be on their way. */
const DRAIN_MS = 1_000;

function listen(server: Server, path: string): Promise<boolean> {
  return new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(path, () => resolve(true));
  });
}

export async function runElevatedTask(
  job: ElevatedJob,
  deps: ElevatedTasksDeps,
  timeoutMs: number,
): Promise<TaskOutcome> {
  const task: ElevatedTask = { v: 1, ...newTaskIds(), ...job };
  const argument = encodeTaskArgument(task);
  if (argument === null) return { end: 'not-started', messages: [] };
  const args = [...(deps.baseArgs ?? []), argument];
  if (deps.execPath.length + buildCommandLine(args).length + 3 > MAX_COMMAND_LINE_CHARS) {
    return { end: 'not-started', messages: [] };
  }

  const messages: HelperMessage[] = [];
  let settle!: (end: TaskEnd) => void;
  const settled = new Promise<TaskEnd>((resolve) => (settle = resolve));
  const clients: Socket[] = [];

  const server = createServer((socket) => {
    socket.on('error', () => {});
    // The helper connects once; a second client is not the helper.
    if (clients.length > 0) {
      socket.destroy();
      return;
    }
    clients.push(socket);
    let received = 0;
    let pending = '';
    let over = false;
    const finish = (end: TaskEnd): void => {
      over = true;
      settle(end);
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (over) return;
      received += Buffer.byteLength(chunk);
      if (received > MAX_ANSWER_BYTES) return finish('crashed');
      pending += chunk;
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        const message = parseMessage(pending.slice(0, end), task);
        pending = pending.slice(end + 1);
        if (message === null) return finish('crashed');
        if (message.type === 'done') return finish('finished');
        messages.push(message);
      }
    });
    socket.on('close', () => finish('crashed'));
  });

  let launched: LaunchedProcess | null = null;
  const timers: Array<ReturnType<typeof setTimeout>> = [];
  try {
    if (!(await listen(server, pipePath(task)))) return { end: 'not-started', messages: [] };
    server.on('error', () => settle('crashed'));

    let owner: Buffer | undefined;
    try {
      owner = deps.ownerWindow?.();
    } catch {
      /* the prompt also works without a window behind it */
    }
    const result = await (deps.launch ?? launchProgram)({
      file: deps.execPath,
      args,
      directory: deps.directory,
      elevate: true,
      hidden: true,
      owner,
    });
    if (result.status === 'declined') return { end: 'declined', messages: [] };
    if (result.status === 'failed') return { end: 'not-started', messages: [] };
    const helper = result.process;
    launched = helper;

    let exitSeen = false;
    timers.push(
      setInterval(() => {
        if (exitSeen || helper.exitCode() === null) return;
        exitSeen = true;
        timers.push(setTimeout(() => settle('crashed'), DRAIN_MS));
      }, deps.pollMs ?? POLL_MS),
      setTimeout(() => {
        if (clients.length === 0) settle('timed-out');
      }, deps.connectTimeoutMs ?? CONNECT_TIMEOUT_MS),
      setTimeout(() => settle('timed-out'), timeoutMs),
    );
    const end = await settled;
    return { end, messages: [...messages] };
  } catch {
    return { end: launched === null ? 'not-started' : 'crashed', messages: [...messages] };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    // The helper stops as soon as its end of the pipe closes.
    for (const client of clients) client.destroy();
    server.close();
    launched?.close();
  }
}

export function createElevatedTasks(deps: ElevatedTasksDeps): ElevatedTasks {
  // One Windows prompt at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const turn = queue.then(run, run);
    queue = turn.catch(() => {});
    return turn;
  };

  return {
    async cleanWindows(parts) {
      const job: ElevatedJob = { kind: 'windows-cleanup', parts: [...parts] };
      const { end, messages } = await runElevatedTask(job, deps, WINDOWS_TIMEOUT_MS);
      if (end === 'declined') return { ok: false, reason: 'declined' };
      const answer = messages.find((message) => message.type === 'windows');
      if (answer !== undefined) return answer.ok ? { ok: true } : { ok: false, reason: answer.reason };
      if (messages.some((message) => message.type === 'not-elevated')) return { ok: false, reason: 'no-rights' };
      return { ok: false, reason: end === 'not-started' ? 'failed' : 'stopped' };
    },
    cleanMachineItems: (items) =>
      inTurn(async () => {
        const results: Array<MachineItemResult | null> = items.map(() => null);
        const sent = itemsThatFit(items);
        if (sent.length === 0) return { end: 'not-started', results };
        const { end, messages } = await runElevatedTask(
          { kind: 'clean-machine-items', items: sent },
          deps,
          deps.cleanTimeoutMs ?? CLEAN_TIMEOUT_MS,
        );
        for (const message of messages) {
          if (message.type !== 'item') continue;
          // The first answer for an item counts.
          results[items.indexOf(sent[message.result.index]!)] ??= message.result;
        }
        return { end: messages.some((message) => message.type === 'not-elevated') ? 'not-elevated' : end, results };
      }),
    toggleStartup: (id, action) =>
      inTurn(async () => {
        const { end, messages } = await runElevatedTask(
          { kind: 'startup-toggle', id, action },
          deps,
          deps.startupTimeoutMs ?? STARTUP_TIMEOUT_MS,
        );
        if (end === 'declined') return { ok: false, reason: 'declined' };
        const answer = messages.find((message) => message.type === 'startup');
        if (answer !== undefined) return answer.ok ? { ok: true } : { ok: false, reason: answer.reason };
        const refused = messages.some((message) => message.type === 'not-elevated');
        return { ok: false, reason: refused ? 'needs-admin' : 'failed' };
      }),
  };
}
