import { deleteRegistryValue, listRegistrySubkeys, readRegistryValues, writeRegistryValue } from '@dust/core';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WindowsCleanupReason, WindowsPart } from './protocol';

// Old updates, drivers and Windows versions are removed by Windows itself: Disk Cleanup knows which of them are still
// needed, and Dust does not. "cleanmgr /sagerun:n" runs every handler whose registry key has the value StateFlags<n>
// set to 2 (Microsoft KB 253597), without asking anything.

const HANDLERS_KEY = 'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VolumeCaches';
const RESTART_KEYS = [
  'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired',
  'SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending',
];
const SELECTED = 2;
const NOT_SELECTED = 0;
const FIRST_SLOT = 7310;
const SLOTS = 90;

/**
 * The only handlers Dust ever selects. Disk Cleanup also has handlers for Downloads, the Recycle Bin and the files that
 * "Reset this PC" needs; those must never be added here.
 */
export const HANDLERS: Record<WindowsPart, readonly string[]> = {
  updates: ['Update Cleanup', 'Delivery Optimization Files'],
  drivers: ['Device Driver Packages'],
  'previous-windows': ['Previous Installations', 'Upgrade Discarded Files', 'Temporary Setup Files'],
};

export interface WindowsCleanupTools {
  handlers(): string[];
  /** Null when the handler has no such value. */
  read(handler: string, name: string): number | null;
  write(handler: string, name: string, value: number): void;
  clear(handler: string, name: string): void;
  restartNeeded(): boolean;
  available(): boolean;
  /** Runs Disk Cleanup and gives its exit code, or null when it did not start. */
  run(slot: number): Promise<number | null>;
}

export function windowsCleanupTools(windowsDir: string): WindowsCleanupTools {
  const program = join(windowsDir, 'System32', 'cleanmgr.exe');
  return {
    handlers: () => listRegistrySubkeys('HKLM', HANDLERS_KEY) ?? [],
    read(handler, name) {
      for (const [found, value] of readRegistryValues('HKLM', `${HANDLERS_KEY}\\${handler}`) ?? []) {
        if (found.toLowerCase() === name.toLowerCase()) return Number(value.value);
      }
      return null;
    },
    write: (handler, name, value) => writeRegistryValue('HKLM', `${HANDLERS_KEY}\\${handler}`, name, value),
    clear: (handler, name) => deleteRegistryValue('HKLM', `${HANDLERS_KEY}\\${handler}`, name),
    restartNeeded: () => RESTART_KEYS.some((path) => listRegistrySubkeys('HKLM', path) !== null),
    available: () => existsSync(program),
    run: (slot) =>
      new Promise((resolve) => {
        const child = spawn(program, [`/sagerun:${slot}`], { cwd: windowsDir, stdio: 'ignore' });
        child.once('error', () => resolve(null));
        child.once('exit', (code) => resolve(code ?? -1));
      }),
  };
}

/** The parts this version of Windows can clean. */
export function supportedParts(tools: Pick<WindowsCleanupTools, 'handlers' | 'available'>): WindowsPart[] {
  if (!tools.available()) return [];
  const present = new Set(tools.handlers().map((name) => name.toLowerCase()));
  return (Object.keys(HANDLERS) as WindowsPart[]).filter((part) => present.has(HANDLERS[part][0]!.toLowerCase()));
}

export async function cleanWithWindows(
  parts: readonly WindowsPart[],
  tools: WindowsCleanupTools,
): Promise<{ ok: true } | { ok: false; reason: WindowsCleanupReason }> {
  if (!tools.available()) return { ok: false, reason: 'unavailable' };
  // Windows still needs the old files to finish an update.
  if (tools.restartNeeded()) return { ok: false, reason: 'restart-needed' };

  const wanted = new Set(parts.flatMap((part) => HANDLERS[part]).map((name) => name.toLowerCase()));
  const isWanted = (handler: string): boolean => wanted.has(handler.toLowerCase());
  const all = tools.handlers();
  if (!all.some(isWanted)) return { ok: false, reason: 'unavailable' };
  let slot = FIRST_SLOT;
  while (slot < FIRST_SLOT + SLOTS && all.some((handler) => tools.read(handler, `StateFlags${slot}`) !== null)) slot++;
  if (slot === FIRST_SLOT + SLOTS) return { ok: false, reason: 'failed' };

  const name = `StateFlags${slot}`;
  const setting = (handler: string): number => (isWanted(handler) ? SELECTED : NOT_SELECTED);
  try {
    // Every other handler is switched off in so many words, as the settings window of Disk Cleanup does it.
    for (const handler of all) tools.write(handler, name, setting(handler));
    if (!tools.handlers().every((handler) => tools.read(handler, name) === setting(handler))) {
      return { ok: false, reason: 'failed' };
    }
    const code = await tools.run(slot);
    return code === 0 ? { ok: true } : { ok: false, reason: code === null ? 'failed' : 'stopped' };
  } catch {
    return { ok: false, reason: 'failed' };
  } finally {
    for (const handler of all) {
      try {
        tools.clear(handler, name);
      } catch {
        /* the next run finds the value and uses another slot */
      }
    }
  }
}
