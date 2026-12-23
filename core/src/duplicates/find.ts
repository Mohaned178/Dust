import { createHash, type Hash } from 'node:crypto';
import { lstatSync, readdirSync, statSync, type Dirent, type Stats } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createManagedProbe, type ReparseReader } from '../cleaner/managed-live';
import { isGameData, isSyncedName } from '../rules/never-offer';
import { signInName } from '../rules/detect/signs';
import { projectFileKind } from '../scanner/project-files';
import { fileAttributes, isCloudOnly } from './attributes';
import type {
  DuplicateFile,
  DuplicateGroup,
  DuplicateProgress,
  DuplicateSearchRequest,
  DuplicateSearchResult,
} from './types';

export const DUPLICATE_MIN_BYTES = 10 * 1024 * 1024;
const END_BYTES = 64 * 1024;
const CHUNK_BYTES = 1024 * 1024;
/** Electron's crypto has no BLAKE2, although Node's has. */
const HASH = 'sha256';

export interface FindHooks {
  shouldStop?: () => boolean;
  onProgress?: (progress: DuplicateProgress) => void;
  progressIntervalMs?: number;
  /** The ones below replace the file system in tests. */
  lstat?: (path: string) => Stats;
  attributes?: (path: string) => number | null;
  reparse?: ReparseReader;
  open?: (path: string) => Promise<FileHandle>;
  /** Called after every chunk of a full read. */
  onChunk?: (path: string) => void;
}

interface Candidate extends DuplicateFile {
  bytes: number;
}

const SKIPPED_FILE = /\.(dll|sys|vhdx?|avhdx?|vmdk|vdi|qcow2)$/i;
const SKIPPED_SIGNS = new Set(['a database', 'mail', 'keys or passwords']);

const keyOf = (path: string): string =>
  resolve(path)
    .replace(/[\\/]+$/, '')
    .toLowerCase();

function isSkippedFolder(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    lower.startsWith('.') ||
    lower === 'node_modules' ||
    lower === '$recycle.bin' ||
    lower === 'system volume information' ||
    isSyncedName(name)
  );
}

function isSkippedFile(name: string): boolean {
  return SKIPPED_FILE.test(name) || SKIPPED_SIGNS.has(signInName(name) ?? '');
}

/** A project or a program: equal files in it belong to it. */
function isOwned(entries: readonly Dirent[]): boolean {
  return entries.some(({ name }) => {
    const lower = name.toLowerCase();
    return (
      lower === 'package.json' ||
      lower === '.git' ||
      lower.endsWith('.sln') ||
      lower.endsWith('.dll') ||
      projectFileKind(name) !== null
    );
  });
}

/** One of the folders on the way is a link or junction, so the path leads somewhere else. */
function goesThroughLink(path: string): boolean {
  for (let at = path; dirname(at) !== at; at = dirname(at)) {
    try {
      if (lstatSync(at).isSymbolicLink()) return true;
    } catch {
      return true;
    }
  }
  return false;
}

function newestFirst(a: DuplicateFile, b: DuplicateFile): number {
  const inDownloads = (path: string): number => (/[\\/]downloads[\\/]/i.test(path) ? 1 : 0);
  return (
    b.modifiedMs - a.modifiedMs ||
    inDownloads(a.path) - inDownloads(b.path) ||
    a.path.length - b.path.length ||
    a.path.localeCompare(b.path)
  );
}

export async function findDuplicates(
  request: DuplicateSearchRequest,
  hooks: FindHooks = {},
): Promise<DuplicateSearchResult> {
  const minBytes = Math.max(1, request.minBytes ?? DUPLICATE_MIN_BYTES);
  const stopped = (): boolean => hooks.shouldStop?.() === true;
  const lstat = hooks.lstat ?? ((path: string) => lstatSync(path));
  const attributes = hooks.attributes ?? fileAttributes;
  const openFile = hooks.open ?? ((path: string) => open(path, 'r'));
  const interval = hooks.progressIntervalMs ?? 200;
  // Cloud folders and files are left out: deleting a copy there deletes it on every device.
  const managed = createManagedProbe(hooks.reparse);

  const excluded = request.excluded.filter((path) => path.length > 0).map(keyOf);
  const isExcluded = (path: string): boolean => {
    const key = keyOf(path);
    return excluded.some((folder) => key === folder || key.startsWith(folder + sep));
  };
  const isBarred = (folder: string): boolean =>
    isExcluded(folder) || isGameData(folder) || resolve(folder).split(sep).some(isSkippedFolder);

  const found: Candidate[] = [];
  const seenPaths = new Set<string>();
  const seenFiles = new Set<string>();
  let skipped = 0;
  let doneBytes = 0;
  let totalBytes = 0;
  let phase: DuplicateProgress['phase'] = 'listing';
  let reportedAt = -Infinity;
  const report = (): void => {
    const now = performance.now();
    if (!hooks.onProgress || now - reportedAt < interval) return;
    reportedAt = now;
    hooks.onProgress({ phase, files: found.length, doneBytes, totalBytes });
  };

  /** The file as it is now. Null when it must not be read: no plain file, or its content is only in the cloud. */
  const look = (path: string): Stats | null => {
    if (managed.entry(path)) return null;
    const stat = lstat(path);
    if (!stat.isFile() || (stat.size > 0 && stat.blocks === 0) || isCloudOnly(attributes(path))) return null;
    return stat;
  };

  const add = (path: string): void => {
    const key = keyOf(path);
    if (seenPaths.has(key) || isExcluded(path) || isGameData(path) || isSkippedFile(basename(path))) return;
    seenPaths.add(key);
    try {
      const stat = look(path);
      if (stat === null || stat.size < minBytes) return;
      // Two names of one file on the disk are one file. The numbers do not fit in a double.
      const { dev, ino } = statSync(path, { bigint: true });
      const identity = ino === 0n ? key : `${dev}:${ino}`;
      if (seenFiles.has(identity)) return;
      seenFiles.add(identity);
      found.push({ path, bytes: stat.size, modifiedMs: stat.mtimeMs });
    } catch {
      skipped += 1;
    }
  };

  const list = (folder: string): Dirent[] | null => {
    try {
      return readdirSync(folder, { withFileTypes: true });
    } catch {
      return null;
    }
  };

  const walked = new Set<string>();
  const roots = request.folders.map((folder) => resolve(folder));
  for (const root of roots) {
    if (isBarred(root) || goesThroughLink(root) || managed.within(root)) continue;
    const pending = [root];
    for (let folder = pending.pop(); folder !== undefined && !stopped(); folder = pending.pop()) {
      if (walked.has(keyOf(folder))) continue;
      const entries = list(folder);
      // A folder that was asked for is looked at, whatever lies in it.
      if (entries === null || (folder !== root && isOwned(entries))) continue;
      walked.add(keyOf(folder));
      // Tagged folders are links in a listing and are left below. This finds the folder that only holds cloud files.
      if (managed.holdsCloudFile(folder, entries)) continue;
      for (const entry of entries) {
        if (stopped()) break;
        const path = join(folder, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!isSkippedFolder(entry.name) && !isExcluded(path) && !isGameData(path)) pending.push(path);
        } else if (entry.isFile()) {
          add(path);
          report();
        }
      }
    }
  }

  /** The walk would not have reached this file from any folder that was asked for and holds it. */
  const belongsToSomething = (path: string): boolean => {
    const holding = roots.filter((root) => keyOf(path).startsWith(keyOf(root) + sep));
    if (holding.length === 0) return false;
    return holding.every((root) => {
      for (let at = dirname(path); keyOf(at) !== keyOf(root) && dirname(at) !== at; at = dirname(at)) {
        const entries = list(at);
        if (entries === null || isOwned(entries)) return true;
      }
      return false;
    });
  };

  for (const extra of request.extraFiles) {
    if (stopped()) break;
    const path = resolve(extra);
    if (isBarred(dirname(path)) || goesThroughLink(dirname(path)) || belongsToSomething(path)) continue;
    if (managed.within(dirname(path))) continue;
    add(path);
    report();
  }

  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);

  /** Feeds a part of the file to the hash. False when the user stopped. Throws when the file is shorter. */
  const feed = async (
    handle: FileHandle,
    hash: Hash,
    from: number,
    to: number,
    onRead?: (bytes: number) => void,
  ): Promise<boolean> => {
    for (let at = from; at < to;) {
      if (stopped()) return false;
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK_BYTES, to - at), at);
      if (bytesRead === 0) throw new Error('The file became shorter');
      hash.update(buffer.subarray(0, bytesRead));
      at += bytesRead;
      onRead?.(bytesRead);
    }
    return true;
  };

  const unchanged = (file: Candidate): boolean => {
    const stat = look(file.path);
    return stat !== null && stat.size === file.bytes && stat.mtimeMs === file.modifiedMs;
  };

  /** The hash of the ends or of all of the file. Null when it was skipped or the user stopped. */
  const hashOf = async (file: Candidate, whole: boolean): Promise<string | null> => {
    // Outside the try: a missing hash must fail the search, not make every file look unreadable.
    const hash = createHash(HASH);
    let read = 0;
    let handle: FileHandle | undefined;
    try {
      // Before the file is opened: it can have become cloud-only since it was listed.
      if (!unchanged(file)) {
        skipped += 1;
        return null;
      }
      handle = await openFile(file.path);
      if (whole) {
        const complete = await feed(handle, hash, 0, file.bytes, (bytes) => {
          read += bytes;
          doneBytes += bytes;
          hooks.onChunk?.(file.path);
          report();
        });
        if (!complete) return null;
        if (!unchanged(file)) {
          skipped += 1;
          return null;
        }
      } else {
        const head = Math.min(END_BYTES, file.bytes);
        if (!(await feed(handle, hash, 0, head))) return null;
        if (!(await feed(handle, hash, Math.max(head, file.bytes - END_BYTES), file.bytes))) return null;
      }
      return hash.digest('hex');
    } catch {
      skipped += 1;
      return null;
    } finally {
      if (whole && !stopped()) doneBytes += file.bytes - read;
      await handle?.close().catch(() => {});
    }
  };

  const bySize = new Map<number, Candidate[]>();
  for (const file of found) {
    const same = bySize.get(file.bytes);
    if (same) same.push(file);
    else bySize.set(file.bytes, [file]);
  }

  phase = 'comparing';
  const buckets: Candidate[][] = [];
  for (const same of bySize.values()) {
    if (same.length < 2) continue;
    const byEnds = new Map<string, Candidate[]>();
    for (const file of same) {
      if (stopped()) break;
      const ends = await hashOf(file, false);
      report();
      if (ends === null) continue;
      const equal = byEnds.get(ends);
      if (equal) equal.push(file);
      else byEnds.set(ends, [file]);
    }
    for (const equal of byEnds.values()) if (equal.length > 1) buckets.push(equal);
  }

  // The most space first, so that stopping early keeps what matters most.
  const saving = (files: readonly unknown[], bytes: number): number => bytes * (files.length - 1);
  buckets.sort((a, b) => saving(b, b[0]!.bytes) - saving(a, a[0]!.bytes));
  totalBytes = buckets.reduce((sum, bucket) => sum + bucket[0]!.bytes * bucket.length, 0);

  const groups: DuplicateGroup[] = [];
  for (const bucket of buckets) {
    const byContent = new Map<string, Candidate[]>();
    let complete = true;
    for (const file of bucket) {
      const content = stopped() ? null : await hashOf(file, true);
      report();
      if (content === null) {
        if (!stopped()) continue;
        complete = false;
        break;
      }
      const equal = byContent.get(content);
      if (equal) equal.push(file);
      else byContent.set(content, [file]);
    }
    // A bucket that was stopped halfway could miss copies, so it is left out.
    if (!complete) break;
    for (const [id, equal] of byContent) {
      if (equal.length < 2) continue;
      const files = equal.map(({ path, modifiedMs }) => ({ path, modifiedMs })).sort(newestFirst);
      groups.push({ id, bytes: equal[0]!.bytes, files });
    }
  }
  groups.sort((a, b) => saving(b.files, b.bytes) - saving(a.files, a.bytes) || a.id.localeCompare(b.id));

  return { groups, files: found.length, skipped, stopped: stopped() };
}
