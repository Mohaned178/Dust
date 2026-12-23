import { isUsableAgeLimit } from './action';
import type { DeleteOutcome } from './executor';
import { canonicalizePath, tempRootKeys } from './guard';
import type { GuardOptions } from './guard';
import { NtFiles, isPlainName, loadNtCalls } from './nt-files';
import type { NtCalls, NtDirEntry, NtFileInfo, NtHandle, OpenRights } from './nt-files';
import { isOldEntry } from './old-children';
import { codeOf, deriveStatus, isLockedCode, isStopped, noteLocked } from './remove';
import type { DeleteWatch } from './remove';

// Deletes with administrator rights in folders that ordinary programs can write to, such as C:\Windows\Temp. Deleting
// by path is not safe there: between the check and the delete a program can put a link in the place of a folder, and
// the delete then lands wherever the link points.
//
// Here nothing is looked up by path twice. The drive is opened, then every folder on the way relative to the open one
// before it, then every entry relative to its open folder, and none of these steps can follow a link. What to do with
// an entry is decided from the open handle, and that same handle is what gets deleted.
//
// The rules and results are those of deletePathTreeAsync and deleteOldChildrenAsync. There is no fallback to them.

export const CONTAINED_UNAVAILABLE = 'CONTAINED-DELETE-UNAVAILABLE';

export interface ContainedDeps {
  /** The system calls; null when they cannot be used, which refuses the item. */
  loadCalls?: () => NtCalls | null;
  /** For tests: runs at the moments a program could interfere. */
  hook?: (moment: 'listed' | 'open' | 'delete', path: string) => void | Promise<void>;
}

export interface ContainedOptions extends ContainedDeps {
  /** Only delete old direct children and keep the folder, like deleteOldChildrenAsync. */
  keepNewerThanMs?: number;
  now?: () => number;
  guard?: GuardOptions;
  watch?: DeleteWatch;
}

/** Longest stretch of work before other work of the process gets a turn. */
const WORK_SLICE_MS = 10;

/** Thrown when an entry turns out to be new or replaced after all; what is left of its tree stays. */
class KeepEntry extends Error {}

export async function deleteContained(target: string, options: ContainedOptions = {}): Promise<DeleteOutcome> {
  const limit = options.keepNewerThanMs;
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [] };
  if (limit !== undefined) outcome.keptRecent = 0;
  const fail = (code: string): DeleteOutcome => ({ ...outcome, status: 'failed', errors: [{ path: target, code }] });
  if (limit !== undefined && !isUsableAgeLimit(limit)) return fail('INVALID-AGE-LIMIT');

  const root = canonicalizePath(target);
  const parts = root.split('\\');
  const drive = /^([A-Za-z]):$/.exec(parts.shift()!)?.[1];
  if (drive === undefined || parts.length === 0 || !parts.every(isPlainName)) return fail('NOT-A-LOCAL-PATH');

  let calls: NtCalls | null = null;
  try {
    calls = (options.loadCalls ?? loadNtCalls)();
  } catch {
    /* refused below */
  }
  if (calls === null) return fail(CONTAINED_UNAVAILABLE);

  const run = new ContainedRun(new NtFiles(calls), options, outcome);
  let volume: NtHandle;
  try {
    volume = run.files.openVolume(drive);
  } catch {
    return fail('VOLUME-UNAVAILABLE');
  }
  try {
    await run.descend(volume, parts, async (folder, name, info) => {
      if (limit === undefined) return run.removeTree(folder, { name, directory: info.directory }, root);
      if (!info.directory) throw Object.assign(new Error('not a folder'), { code: 'NOT-A-FOLDER' });
      await run.removeOldChildren(folder, name, root);
    });
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { ...outcome, status: 'already-gone' };
    return fail(codeOf(error));
  } finally {
    run.files.close(volume);
  }
  outcome.status = deriveStatus(outcome);
  return outcome;
}

class ContainedRun {
  private sliceStart = performance.now();
  /** Hard-linked files with a name removed by this run; losing a name updates the changed time of the others. */
  private readonly unlinked = new Set<string>();

  constructor(
    readonly files: NtFiles,
    private readonly options: ContainedOptions,
    private readonly outcome: DeleteOutcome,
  ) {}

  /** Opens one entry, reads what it is from the handle, and always closes it. */
  private async withEntry<T>(
    folder: NtHandle,
    name: string,
    rights: OpenRights,
    use: (handle: NtHandle, info: NtFileInfo) => T | Promise<T>,
  ): Promise<T> {
    if (performance.now() - this.sliceStart > WORK_SLICE_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      this.sliceStart = performance.now();
    }
    const handle = this.files.openChild(folder, name, rights);
    try {
      return await use(handle, this.files.info(handle));
    } finally {
      this.files.close(handle);
    }
  }

  /** Walks to the target one folder at a time and hands over its open parent. Throws ELINK for any link on the way. */
  async descend(
    folder: NtHandle,
    parts: readonly string[],
    use: (folder: NtHandle, name: string, info: NtFileInfo) => Promise<void>,
  ): Promise<void> {
    const [name, ...rest] = parts as [string, ...string[]];
    const info = await this.withEntry(folder, name, {}, async (handle, found) => {
      if (found.link) throw linkError();
      if (rest.length > 0) await this.descend(handle, rest, use);
      return found;
    });
    if (rest.length === 0) await use(folder, name, info);
  }

  private isOld(info: NtFileInfo): boolean {
    const ignoreChanged = info.id !== null && this.unlinked.has(info.id);
    return isOldEntry(info, (this.options.now ?? Date.now)(), this.options.keepNewerThanMs!, ignoreChanged);
  }

  /** Bytes of an entry when all of it is old and readable, else null. Throws when something cannot be read. */
  private oldBytes(folder: NtHandle, entry: NtDirEntry): Promise<number | null> {
    return this.withEntry(folder, entry.name, { list: entry.directory }, async (handle, info) => {
      if (!this.isOld(info)) return null;
      if (info.link) return 0;
      if (info.directory !== entry.directory) return null;
      if (!info.directory) return info.size;
      let bytes = 0;
      for (const child of this.files.list(handle)) {
        const childBytes = await this.oldBytes(handle, child);
        if (childBytes === null) return null;
        bytes += childBytes;
      }
      return bytes;
    });
  }

  removeOldChildren(folder: NtHandle, name: string, path: string): Promise<void> {
    return this.withEntry(folder, name, { list: true }, async (handle, info) => {
      if (info.link) throw linkError();
      const tempRoots = tempRootKeys(this.options.guard);
      const entries = this.files.list(handle);
      await this.options.hook?.('listed', path);
      let kept = 0;
      for (const entry of entries) {
        if (isStopped(this.outcome, this.options.watch)) break;
        const childPath = `${path}\\${entry.name}`;
        const key = childPath.toLowerCase();
        // A session's own Temp folder (Temp\2) can be inside this one.
        if (tempRoots.some((temp) => temp === key || temp.startsWith(`${key}\\`))) {
          kept += 1;
          continue;
        }
        try {
          if (await this.withEntry(handle, entry.name, {}, (_, found) => found.link)) {
            this.outcome.errors.push({ path: childPath, code: 'ELINK' });
          } else if ((await this.oldBytes(handle, entry)) === null) {
            kept += 1;
          } else {
            await this.removeTree(handle, entry, childPath);
          }
        } catch {
          // New after all, or something inside could not be read, so its age is unknown.
          if (!(await this.isGone(handle, entry.name))) kept += 1;
        }
      }
      this.outcome.keptRecent = kept;
    });
  }

  private async isGone(folder: NtHandle, name: string): Promise<boolean> {
    try {
      return await this.withEntry(folder, name, {}, () => false);
    } catch (error) {
      return codeOf(error) === 'ENOENT';
    }
  }

  /** Deletes one entry and, for a folder, first everything in it. With an age limit, everything is checked again. */
  async removeTree(folder: NtHandle, entry: NtDirEntry, path: string): Promise<void> {
    await this.options.hook?.('open', path);
    if (!entry.directory) {
      try {
        await this.withEntry(folder, entry.name, { remove: true }, (handle, info) =>
          this.removeOpened(handle, info, entry, path),
        );
      } catch (error) {
        this.noteFailure(error, path);
      }
      return;
    }

    let opened = false;
    let removeError: string | null = null;
    const use = (handle: NtHandle, info: NtFileInfo): Promise<void> => {
      opened = true;
      return this.removeOpened(handle, info, entry, path, removeError);
    };
    try {
      await this.withEntry(folder, entry.name, { list: true, remove: true }, use);
    } catch (error) {
      if (opened || !isLockedCode(codeOf(error))) return this.noteFailure(error, path, true);
      // In use as the current folder of a program, for example: it stays, but it can still be emptied.
      removeError = codeOf(error);
      try {
        await this.withEntry(folder, entry.name, { list: true }, use);
      } catch (again) {
        this.noteFailure(again, path, true);
      }
    }
  }

  private async removeOpened(
    handle: NtHandle,
    info: NtFileInfo,
    entry: NtDirEntry,
    path: string,
    removeError: string | null = null,
  ): Promise<void> {
    const limited = this.options.keepNewerThanMs !== undefined;
    if (info.link) throw linkError();
    if (info.directory !== entry.directory) throw Object.assign(new Error('replaced'), { code: 'CHANGED' });
    if (limited && !this.isOld(info)) throw new KeepEntry();

    if (!info.directory) {
      await this.options.hook?.('delete', path);
      if (info.id !== null) this.unlinked.add(info.id);
      this.files.remove(handle);
      this.outcome.deletedBytes += info.size;
      this.options.watch?.onFile?.(path, info.size);
      return;
    }

    let children: NtDirEntry[] = [];
    try {
      children = this.files.list(handle);
    } catch (error) {
      if (limited) throw new KeepEntry();
      this.outcome.errors.push({ path, code: codeOf(error) });
    }
    await this.options.hook?.('listed', path);
    for (const child of children) {
      if (isStopped(this.outcome, this.options.watch)) return;
      await this.removeTree(handle, child, `${path}\\${child.name}`);
    }
    if (this.outcome.stopped === true) return;
    await this.options.hook?.('delete', path);
    if (removeError !== null) {
      this.outcome.errors.push({ path, code: removeError });
      return;
    }
    try {
      this.files.remove(handle);
    } catch (error) {
      // Something is left in it, or appeared meanwhile.
      if (codeOf(error) !== 'ENOTEMPTY') this.outcome.errors.push({ path, code: codeOf(error) });
    }
  }

  private noteFailure(error: unknown, path: string, directory = false): void {
    if (error instanceof KeepEntry) throw error;
    const code = codeOf(error);
    if (code === 'ENOENT' && this.options.keepNewerThanMs !== undefined) return;
    if (!directory && isLockedCode(code)) noteLocked(this.outcome, path);
    else this.outcome.errors.push({ path, code });
  }
}

function linkError(): Error {
  return Object.assign(new Error('a link is in the way'), { code: 'ELINK' });
}
