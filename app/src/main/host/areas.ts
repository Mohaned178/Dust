import type { FolderRecord } from '@dust/core';
import type { ScanArea } from '../../shared/ipc';

/**
 * How much of the drive has been read so far, by the folder directly on the drive. A folder is reported after
 * everything in it, with the size of all of it, so its own files are what is left after its subfolders.
 */
export class AreaTally {
  private readonly areas = new Map<string, ScanArea>();

  /** Sizes of subfolders that wait for the folder they are in. */
  private readonly waiting = new Map<string, number>();

  constructor(private readonly root: string) {}

  add(record: Pick<FolderRecord, 'path' | 'bytes'>): void {
    const { path, bytes } = record;
    const start = this.root.length;
    if (path.length <= start) return;
    const own = Math.max(bytes - (this.waiting.get(path) ?? 0), 0);
    this.waiting.delete(path);
    const parent = path.slice(0, path.lastIndexOf('\\'));
    if (parent.length >= start) this.waiting.set(parent, (this.waiting.get(parent) ?? 0) + bytes);
    const end = path.indexOf('\\', start);
    const name = end < 0 ? path.slice(start) : path.slice(start, end);
    const area = this.areas.get(name);
    if (area === undefined) this.areas.set(name, { name, bytes: own });
    else area.bytes += own;
  }

  largest(count: number): ScanArea[] {
    return [...this.areas.values()]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, count)
      .map((area) => ({ ...area }));
  }
}
