import { existsSync, statfsSync } from 'node:fs';
import { join, parse } from 'node:path';
import type { WindowsCleanupResult, WindowsCleanupState, WindowsPart } from '../../shared/ipc';
import type { ElevatedTasks } from '../elevated/tasks';
import { supportedParts, windowsCleanupTools } from '../elevated/windows-cleanup';
import type { WindowsCleanupTools } from '../elevated/windows-cleanup';

const OLD_WINDOWS_FOLDERS = ['Windows.old', '$WINDOWS.~BT', '$Windows.~WS'];

export interface WindowsCleanup {
  state(): WindowsCleanupState;
  run(parts: readonly string[]): Promise<WindowsCleanupResult>;
}

export interface WindowsCleanupDeps {
  windowsDir: string;
  clean: ElevatedTasks['cleanWindows'];
  tools?: Pick<WindowsCleanupTools, 'handlers' | 'available' | 'restartNeeded'>;
  freeBytes?: (root: string) => number;
  exists?: (path: string) => boolean;
}

function freeBytesOf(root: string): number {
  const { bavail, bsize } = statfsSync(root);
  return bavail * bsize;
}

export function createWindowsCleanup(deps: WindowsCleanupDeps): WindowsCleanup {
  const { root } = parse(deps.windowsDir);
  const tools = deps.tools ?? windowsCleanupTools(deps.windowsDir);
  const exists = deps.exists ?? existsSync;
  let running = false;
  let last: WindowsCleanupResult | null = null;

  function free(): number | null {
    try {
      return (deps.freeBytes ?? freeBytesOf)(root);
    } catch {
      return null;
    }
  }

  function parts(): WindowsPart[] {
    try {
      const earlier = OLD_WINDOWS_FOLDERS.some((name) => exists(join(root, name)));
      return supportedParts(tools).filter((part) => part !== 'previous-windows' || earlier);
    } catch {
      return [];
    }
  }

  function restartNeeded(): boolean {
    try {
      return tools.restartNeeded();
    } catch {
      return false;
    }
  }

  return {
    state: () => ({ root, parts: parts(), restartNeeded: restartNeeded(), running, last }),
    async run(asked) {
      if (running) return { ok: false, reason: 'busy', freedBytes: 0 };
      const offered = parts();
      const chosen = offered.filter((part) => asked.includes(part));
      if (chosen.length === 0 || chosen.length !== asked.length) {
        return { ok: false, reason: 'unavailable', freedBytes: 0 };
      }
      running = true;
      last = null;
      const before = free();
      try {
        const outcome = await deps.clean(chosen).catch(() => ({ ok: false, reason: 'failed' }) as const);
        const after = free();
        // Disk Cleanup does not say what it freed, so the drive is measured.
        const freedBytes = before === null || after === null ? 0 : Math.max(after - before, 0);
        last = { ...outcome, freedBytes };
        return last;
      } finally {
        running = false;
      }
    },
  };
}
