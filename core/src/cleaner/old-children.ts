import type { Stats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { isUsableAgeLimit } from './action';
import type { DeleteOutcome } from './executor';
import type { HoldResult } from './holding';
import { canonicalizePath, tempRootKeys } from './guard';
import type { GuardOptions } from './guard';
import { createManagedProbe } from './managed-live';
import type { ManagedProbe, ReparseReader } from './managed-live';
import { codeOf, deriveStatus, isStopped, removeDirectoryAsync, removeFileAsync } from './remove';
import type { DeleteWatch } from './remove';

// Deletes what has been left alone in a folder for a while, and nothing else. Used for Temp folders, where files of a
// running installer sit next to years of leftovers.
//
// - The folder itself always stays. Its direct children are judged one by one, from the disk, at delete time.
// - A child is old only when everything in it is old, by modified, created and changed time: an extracted installer
//   keeps the old modified times of its files. A time in the future or anything unreadable keeps the child.
// - A child is checked again right before it is removed, and each file in it right before it is unlinked. A new file
//   found then stops the removal of that child.
// - Links are never followed, and are reported the way deletePathTreeAsync reports them.
// - A child with something in it that another program looks after stays as a whole. Windows is asked before lstat,
//   which takes a cloud file for an ordinary one.

export interface OldChildrenDeps {
  now?: () => number;
  lstat?: (path: string) => Promise<Stats>;
  readdir?: (path: string) => Promise<string[]>;
  /** Extra Temp folders that must survive when they are inside the target. */
  guard?: GuardOptions;
  watch?: DeleteWatch;
  reparse?: ReparseReader;
}

export interface OldChild {
  path: string;
  bytes: number;
}

/** True when every known time of the entry is at least `limit` old. Unknown and future times count as new. */
export function isOldEntry(
  stat: Pick<Stats, 'mtimeMs' | 'birthtimeMs' | 'ctimeMs'>,
  now: number,
  limit: number,
  ignoreChanged = false,
): boolean {
  const newest = Math.max(stat.mtimeMs, stat.birthtimeMs, ignoreChanged ? stat.mtimeMs : stat.ctimeMs);
  return Number.isFinite(newest) && newest > 0 && now - newest >= limit;
}

export class OldChildrenScan {
  readonly lstat: (path: string) => Promise<Stats>;
  readonly readdir: (path: string) => Promise<string[]>;
  private readonly probe: ManagedProbe;
  /** What the listings showed to have a reparse tag. Null when the listing is not our own, so everything is asked. */
  private readonly tagged: Set<string> | null;
  private readonly now: () => number;
  /** Hard-linked files with a name removed by this run; losing a name updates the changed time of the others. */
  private readonly unlinked = new Set<string>();

  constructor(
    private readonly limit: number,
    deps: OldChildrenDeps,
  ) {
    this.lstat = deps.lstat ?? ((path) => lstat(path));
    const tagged = deps.readdir === undefined ? new Set<string>() : null;
    this.tagged = tagged;
    this.readdir =
      deps.readdir ??
      (async (path) =>
        (await readdir(path, { withFileTypes: true })).map((item) => {
          if (item.isSymbolicLink()) tagged!.add(join(path, item.name));
          return item.name;
        }));
    this.now = deps.now ?? Date.now;
    this.probe = createManagedProbe(deps.reparse);
  }

  /** Another program looks after this listed entry. Only one with a reparse tag needs the question. */
  isManaged(path: string): boolean {
    return (this.tagged === null || this.tagged.has(path)) && this.probe.entry(path);
  }

  /** The path is managed, or something above it is. */
  isWithinManaged(path: string): boolean {
    return this.probe.within(path);
  }

  isOld(stat: Stats): boolean {
    return isOldEntry(stat, this.now(), this.limit, stat.isFile() && this.unlinked.has(hardLinkKey(stat)));
  }

  noteUnlinked(stat: Stats): void {
    if (stat.nlink > 1) this.unlinked.add(hardLinkKey(stat));
  }

  /** Bytes of an entry when all of it is old and readable, else null. Stops at the first reason to keep it. */
  async oldBytes(path: string, stat: Stats): Promise<number | null> {
    if (!this.isOld(stat)) return null;
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return stat.size;
    let bytes = 0;
    for (const name of await this.readdir(path)) {
      const child = join(path, name);
      if (this.isManaged(child)) throw new ManagedInside(child);
      const childStat = await this.lstat(child);
      // A folder on another volume is a mounted drive, which is a link in all but name.
      if (childStat.isDirectory() && childStat.dev !== stat.dev) return null;
      const childBytes = await this.oldBytes(child, childStat);
      if (childBytes === null) return null;
      bytes += childBytes;
    }
    return bytes;
  }
}

function hardLinkKey(stat: Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.birthtimeMs}`;
}

/**
 * Finds the old direct children of `target` and hands each one to `handle`. Returns the outcome `handle` filled in,
 * with the number of children that were kept.
 */
export async function forEachOldChild(
  target: string,
  limit: number | undefined,
  deps: OldChildrenDeps,
  handle: (child: OldChild, stat: Stats, scan: OldChildrenScan, outcome: DeleteOutcome) => Promise<void>,
): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [], keptRecent: 0 };
  const fail = (code: string): DeleteOutcome => ({ ...outcome, status: 'failed', errors: [{ path: target, code }] });
  if (!isAbsolute(target)) return fail('RELATIVE-PATH');
  if (!isUsableAgeLimit(limit)) return fail('INVALID-AGE-LIMIT');

  const root = canonicalizePath(target);
  const scan = new OldChildrenScan(limit, deps);
  if (scan.isWithinManaged(root)) return fail('MANAGED');
  let rootStat: Stats;
  let names: string[];
  try {
    rootStat = await scan.lstat(root);
    if (rootStat.isSymbolicLink()) return fail('ELINK');
    if (!rootStat.isDirectory()) return fail('NOT-A-FOLDER');
    // The rule offers the resolved path, so a difference means a folder on the way here is now a link.
    if ((await realpathNative(root)).toLowerCase() !== root.toLowerCase()) return fail('ELINK');
    names = await scan.readdir(root);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { ...outcome, status: 'already-gone' };
    return fail(codeOf(error));
  }

  const tempRoots = tempRootKeys(deps.guard);
  let kept = 0;
  for (const name of names) {
    if (isStopped(outcome, deps.watch)) break;
    const path = join(root, name);
    const key = path.toLowerCase();
    // A session's own Temp folder (Temp\2) can be inside this one.
    if (tempRoots.some((temp) => temp === key || temp.startsWith(`${key}\\`))) {
      kept += 1;
      continue;
    }
    try {
      if (scan.isManaged(path)) throw new ManagedInside(path);
      const stat = await scan.lstat(path);
      if (stat.isSymbolicLink()) {
        outcome.errors.push({ path, code: 'ELINK' });
        continue;
      }
      const mounted = stat.isDirectory() && stat.dev !== rootStat.dev;
      const bytes = mounted ? null : await scan.oldBytes(path, stat);
      const again = bytes === null ? null : await scan.lstat(path);
      if (bytes === null || again === null || again.isSymbolicLink() || !scan.isOld(again)) {
        kept += 1;
        continue;
      }
      await handle({ path, bytes }, again, scan, outcome);
    } catch (error) {
      if (error instanceof ManagedInside) outcome.errors.push({ path: error.path, code: 'MANAGED' });
      else if (error instanceof KeepChild) kept += 1;
      else if (await isGone(path, scan)) continue;
      // Something inside could not be read (or vanished while reading), so its age is unknown.
      else kept += 1;
    }
  }
  outcome.keptRecent = kept;
  outcome.status = deriveStatus(outcome);
  return outcome;
}

/** Thrown when a child turns out to be in use after all; what is left of it stays. */
class KeepChild extends Error {}

/** Another program looks after this, so the child it is in stays. */
class ManagedInside extends Error {
  constructor(readonly path: string) {
    super('managed');
  }
}

export function deleteOldChildrenAsync(
  target: string,
  limit: number | undefined,
  deps: OldChildrenDeps = {},
): Promise<DeleteOutcome> {
  return forEachOldChild(target, limit, deps, (child, stat, scan, outcome) =>
    removeOldTree(child.path, stat, scan, outcome, deps.watch),
  );
}

/** Children moved with one save of the holding manifest; keeps the save cheap for a Temp folder with many entries. */
const HOLD_BATCH = 200;

/** Like deleteOldChildrenAsync, but moves the old children to the holding area, where a clean can be undone. */
export async function holdOldChildrenAsync(
  target: string,
  limit: number | undefined,
  deps: OldChildrenDeps,
  hold: (children: OldChild[]) => HoldResult[],
): Promise<DeleteOutcome & { heldBytes: number }> {
  let heldBytes = 0;
  let nowNew = 0;
  let waiting: OldChild[] = [];
  const failures: Pick<DeleteOutcome, 'errors' | 'skippedLocked'> = { errors: [], skippedLocked: 0 };

  const flush = async (isStillOld: (path: string) => Promise<boolean>): Promise<void> => {
    const batch: OldChild[] = [];
    for (const child of waiting) {
      if (await isStillOld(child.path)) batch.push(child);
      else nowNew += 1;
    }
    waiting = [];
    hold(batch).forEach((result, index) => {
      const child = batch[index]!;
      if (result.status === 'held') heldBytes += child.bytes;
      else if (result.code === 'HOLD-IN-USE') failures.skippedLocked += 1;
      else if (result.status === 'failed')
        failures.errors.push({ path: child.path, code: result.code ?? 'HOLD-FAILED' });
    });
  };

  const scan = new OldChildrenScan(limit ?? Number.NaN, deps);
  const isStillOld = async (path: string): Promise<boolean> => {
    try {
      if (scan.isManaged(path)) return false;
      const stat = await scan.lstat(path);
      return !stat.isSymbolicLink() && scan.isOld(stat);
    } catch {
      return false;
    }
  };
  const outcome = await forEachOldChild(target, limit, deps, async (child) => {
    waiting.push(child);
    if (waiting.length >= HOLD_BATCH) await flush(isStillOld);
  });
  if (waiting.length > 0) await flush(isStillOld);

  outcome.keptRecent = (outcome.keptRecent ?? 0) + nowNew;
  outcome.errors.push(...failures.errors);
  outcome.skippedLocked += failures.skippedLocked;
  if (outcome.errors.length > 0 || outcome.skippedLocked > 0) {
    outcome.status = heldBytes > 0 || outcome.skippedLocked > 0 ? 'partial' : 'failed';
  }
  return { ...outcome, heldBytes };
}

async function removeOldTree(
  path: string,
  stat: Stats,
  scan: OldChildrenScan,
  outcome: DeleteOutcome,
  watch?: DeleteWatch,
): Promise<void> {
  if (!scan.isOld(stat)) throw new KeepChild();
  if (isStopped(outcome, watch)) return;
  if (!stat.isDirectory()) {
    scan.noteUnlinked(stat);
    await removeFileAsync(path, stat.size, outcome, watch);
    return;
  }
  const names = await scan.readdir(path);
  // Found while the age was judged, unless it appeared since: then the whole folder stays.
  const managed = names.map((name) => join(path, name)).find((child) => scan.isManaged(child));
  if (managed !== undefined) {
    outcome.errors.push({ path: managed, code: 'MANAGED' });
    return;
  }
  for (const name of names) {
    const child = join(path, name);
    let childStat: Stats;
    try {
      childStat = await scan.lstat(child);
    } catch (error) {
      if (codeOf(error) === 'ENOENT') continue;
      throw error;
    }
    if (childStat.isSymbolicLink()) {
      outcome.errors.push({ path: child, code: 'ELINK' });
      continue;
    }
    if (childStat.isDirectory() && childStat.dev !== stat.dev) throw new KeepChild();
    await removeOldTree(child, childStat, scan, outcome, watch);
    if (outcome.stopped === true) return;
  }
  // Only removes an empty folder, so a file that appeared meanwhile keeps it.
  await removeDirectoryAsync(path, outcome);
}

async function isGone(path: string, scan: OldChildrenScan): Promise<boolean> {
  try {
    await scan.lstat(path);
    return false;
  } catch (error) {
    return codeOf(error) === 'ENOENT';
  }
}

async function realpathNative(path: string): Promise<string> {
  return canonicalizePath(await realpath(path));
}
