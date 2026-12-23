import { createMachineStartupStore, isProcessElevated, machineFolders, refuseUntrustedLinks } from '@dust/core';
import type { MachineFolders } from '@dust/core';
import { app, shell } from 'electron';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { join, parse } from 'node:path';
import { cleanMachineItems } from './clean-task';
import { encodeMessage, parseTaskArgument, pipePath } from './protocol';
import type { ElevatedTask, HelperMessage } from './protocol';
import { toggleMachineStartup } from './startup-task';
import { CLEAN_TIMEOUT_MS, STARTUP_TIMEOUT_MS, WINDOWS_TIMEOUT_MS } from './tasks';
import { cleanWithWindows, windowsCleanupTools } from './windows-cleanup';

// The administrator helper: the same program, started by Dust through the Windows prompt to do one task without a
// window. It answers over the pipe, takes no commands from it and ends when it is done. The only programs it ever
// starts are Disk Cleanup and DISM of Windows, with fixed arguments.

export const EXIT_OK = 0;
export const EXIT_BAD_REQUEST = 10;
export const EXIT_NO_FOLDERS = 11;
export const EXIT_NO_PIPE = 12;
export const EXIT_TOO_LONG = 13;

const CONNECT_TIMEOUT_MS = 10_000;
const LIMITS: Record<ElevatedTask['kind'], number> = {
  'clean-machine-items': CLEAN_TIMEOUT_MS,
  'startup-toggle': STARTUP_TIMEOUT_MS,
  'windows-cleanup': WINDOWS_TIMEOUT_MS,
};

/**
 * Any program of the signed-in user can change that user's environment variables, and this process was given them.
 * Everything is replaced by what Windows itself says, before any of it is used.
 */
export function machineEnvironment(folders: MachineFolders): Record<string, string> {
  const { windowsDir, programData, programFiles } = folders;
  const system32 = join(windowsDir, 'System32');
  const temp = join(windowsDir, 'Temp');
  return {
    SystemDrive: parse(windowsDir).root.slice(0, 2),
    SystemRoot: windowsDir,
    windir: windowsDir,
    ProgramData: programData,
    ALLUSERSPROFILE: programData,
    ...(programFiles[0] === undefined ? {} : { ProgramFiles: programFiles[0] }),
    ...(programFiles[1] === undefined ? {} : { 'ProgramFiles(x86)': programFiles[1] }),
    ComSpec: join(system32, 'cmd.exe'),
    PATH: `${system32};${windowsDir}`,
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    TEMP: temp,
    TMP: temp,
  };
}

function replaceEnvironment(values: Record<string, string>): void {
  for (const name of Object.keys(process.env)) delete process.env[name];
  Object.assign(process.env, values);
}

function connectTo(path: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(path);
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(null);
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
  });
}

async function perform(
  task: ElevatedTask,
  folders: MachineFolders,
  send: (message: HelperMessage) => void,
): Promise<void> {
  // The prompt can be answered in a way that gives no rights (UAC switched off for a standard account).
  if (!isProcessElevated()) return send({ type: 'not-elevated' });
  refuseUntrustedLinks();
  if (task.kind === 'clean-machine-items') {
    await cleanMachineItems(task.items, { folders }, (result) => send({ type: 'item', result }));
    return;
  }
  if (task.kind === 'windows-cleanup') {
    send({ type: 'windows', ...(await cleanWithWindows(task.parts, windowsCleanupTools(folders.windowsDir))) });
    return;
  }
  const store = createMachineStartupStore({
    windowsDir: folders.windowsDir,
    programData: folders.programData,
    resolveShortcut: async (path) => {
      try {
        const { target, args } = shell.readShortcutLink(path);
        return { target, args: args ?? '' };
      } catch {
        return null;
      }
    },
  });
  send(await toggleMachineStartup(task, store));
}

/** Must be the first thing the process does. Never shows a window, and always ends the process. */
export function runElevatedHelper(argv: readonly string[]): void {
  const task = parseTaskArgument(argv);
  if (task === null) return app.exit(EXIT_BAD_REQUEST);
  const folders = machineFolders();
  if (folders === null) return app.exit(EXIT_NO_FOLDERS);
  replaceEnvironment(machineEnvironment(folders));

  // Chromium insists on a folder of its own. It must not be the one of Dust, or of any user.
  const scratch = join(folders.windowsDir, 'Temp', `dust-task-${randomBytes(8).toString('hex')}`);
  app.setPath('userData', scratch);
  app.setPath('sessionData', scratch);
  app.disableHardwareAcceleration();
  const end = (code: number): void => {
    try {
      rmSync(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    } catch {
      /* Windows empties its Temp folder in time */
    }
    app.exit(code);
  };
  setTimeout(() => end(EXIT_TOO_LONG), LIMITS[task.kind] + 5_000);

  void (async () => {
    // Nothing is done for a Dust that is no longer there to hear about it.
    const pipe = await connectTo(pipePath(task));
    if (pipe === null) return end(EXIT_NO_PIPE);
    let finished = false;
    pipe.on('close', () => {
      // Disk Cleanup goes on without Dust, and its settings must be taken back when it is done.
      if (!finished && task.kind !== 'windows-cleanup') end(EXIT_NO_PIPE);
    });
    try {
      await perform(task, folders, (message) => pipe.write(encodeMessage(task.nonce, message)));
      finished = true;
      if (pipe.destroyed) return end(EXIT_OK);
      pipe.end(encodeMessage(task.nonce, { type: 'done' }), () => end(EXIT_OK));
    } catch {
      // Without "done", Dust treats every item it has no answer for as not cleaned.
      end(1);
    }
  })();
}
