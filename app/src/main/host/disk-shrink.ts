import { checkDisk, shrinkDisk } from '@dust/core';
import type { DiskCheckResult, DiskShrinkProgress, DiskShrinkResult } from '../../shared/ipc';
import { pathKey } from './results';

export interface DiskTools {
  check: typeof checkDisk;
  shrink: typeof shrinkDisk;
}

export interface DiskShrinker {
  check(root: string, path: string): DiskCheckResult;
  /** One disk at a time. */
  shrink(root: string, path: string): Promise<DiskShrinkResult>;
  progress(): DiskShrinkProgress | null;
  stop(): void;
}

/** Only disks that the scan listed can be named; `listed` gives their paths. */
export function createDiskShrinker(
  listed: (root: string) => readonly string[],
  tools: DiskTools = { check: checkDisk, shrink: shrinkDisk },
): DiskShrinker {
  let running: { path: string; fraction: number; stop: AbortController } | null = null;
  const find = (root: string, path: string): string | undefined =>
    listed(root).find((entry) => pathKey(entry) === pathKey(path));

  return {
    check(root, path) {
      const disk = find(root, path);
      if (disk === undefined) return { ok: false, reason: 'not-listed' };
      try {
        return tools.check(disk);
      } catch {
        return { ok: false, reason: 'unsupported' };
      }
    },
    async shrink(root, path) {
      const disk = find(root, path);
      if (disk === undefined) return { ok: false, reason: 'not-listed' };
      if (running !== null) return { ok: false, reason: 'busy' };
      const work = { path: disk, fraction: 0, stop: new AbortController() };
      running = work;
      try {
        const result = await tools.shrink(disk, {
          signal: work.stop.signal,
          onProgress: (fraction) => (work.fraction = fraction),
        });
        return result.ok ? result : { ok: false, reason: result.reason };
      } catch {
        return { ok: false, reason: 'failed' };
      } finally {
        running = null;
      }
    },
    progress: () => (running === null ? null : { path: running.path, fraction: running.fraction }),
    stop: () => running?.stop.abort(),
  };
}
