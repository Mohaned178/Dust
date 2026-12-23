import type { Stats } from 'node:fs';
import { join } from 'node:path';
import type { AggregateTree } from '../../model/tree';
import type { FsProbe } from '../types';

/** The most entries read from one folder. A larger folder is judged by these, and only when its layout is strict. */
export const MAX_ENTRIES = 4096;

export interface Listing {
  files: string[];
  folders: string[];
  links: number;
  /** There were more entries than were read. */
  cut: boolean;
}

/** Looks at the disk in small, bounded steps, and never at the same folder twice. */
export class Look {
  private readonly listings = new Map<string, Listing | null>();

  private readonly stats = new Map<string, Stats | null>();

  constructor(
    readonly probe: FsProbe,
    private readonly tree?: AggregateTree,
  ) {}

  /** Null when the folder cannot be read. */
  list(folder: string): Listing | null {
    const known = this.listings.get(folder);
    if (known !== undefined) return known;
    let listing: Listing | null;
    try {
      // Reading a folder in one go is much faster, so entry by entry is only for the huge ones.
      const count = this.tree?.get(folder);
      const small = count !== undefined && count.fileCount + count.folderCount <= MAX_ENTRIES;
      const entries =
        (small ? undefined : this.probe.listSome?.(folder, MAX_ENTRIES + 1)) ??
        this.probe.listDirectory(folder).slice(0, MAX_ENTRIES + 1);
      listing = { files: [], folders: [], links: 0, cut: entries.length > MAX_ENTRIES };
      for (const entry of entries.slice(0, MAX_ENTRIES)) {
        if (entry.isSymbolicLink()) listing.links += 1;
        else if (entry.isDirectory()) listing.folders.push(entry.name);
        else listing.files.push(entry.name);
      }
    } catch {
      listing = null;
    }
    this.listings.set(folder, listing);
    return listing;
  }

  has(folder: string, name: string): boolean {
    return this.probe.exists(join(folder, name));
  }

  hasFolder(folder: string, name: string): boolean {
    const node = this.tree?.get(folder);
    if (node === undefined) return this.has(folder, name);
    const wanted = join(folder, name).toLowerCase();
    return node.children.some((child) => child.toLowerCase() === wanted);
  }

  stat(path: string): Stats | null {
    let stat = this.stats.get(path);
    if (stat === undefined) this.stats.set(path, (stat = this.probe.stat(path)));
    return stat;
  }

  /**
   * The first bytes of a file. Null when it cannot be read, and for a file that is only in the cloud: opening one would
   * download it.
   */
  header(path: string, bytes = 32): Buffer | null {
    const stat = this.stat(path);
    if (stat === null || !stat.isFile() || isCloudOnly(stat)) return null;
    return this.probe.readHeader?.(path, bytes) ?? null;
  }

  isCloudOnly(path: string): boolean {
    const stat = this.stat(path);
    return stat !== null && stat.isFile() && isCloudOnly(stat);
  }
}

/** A file with a size but no space on the disk. Very small files are kept in the file table and look the same. */
function isCloudOnly(stat: { size: number; blocks: number }): boolean {
  return stat.size > 4096 && stat.blocks === 0;
}

export interface Sample {
  /** Path below the folder, with its name last. */
  files: Array<{ folder: string; within: string[]; name: string }>;
  folderNames: string[];
  links: number;
  /** Everything in the folder was seen. */
  whole: boolean;
}

/** How many folders are followed at each level. Few further down, so that a deep tree is still seen to its end. */
const BRANCHES = [12, 4, 2, 1];

/** Up to `maxFolders` folders at and below `root`, nearest first. */
export function sample(look: Look, root: string, maxFolders = 96, maxFiles = MAX_ENTRIES): Sample | null {
  const out: Sample = { files: [], folderNames: [], links: 0, whole: true };
  const queue: Array<{ path: string; within: string[] }> = [{ path: root, within: [] }];
  let seen = 0;
  while (queue.length > 0) {
    if (seen >= maxFolders || out.files.length >= maxFiles) {
      out.whole = false;
      break;
    }
    const next = queue.shift()!;
    seen += 1;
    const listing = look.list(next.path);
    if (listing === null) {
      if (next.within.length === 0) return null;
      out.whole = false;
      continue;
    }
    if (listing.cut) out.whole = false;
    out.links += listing.links;
    for (const name of listing.files) out.files.push({ folder: next.path, within: next.within, name });
    const branches = BRANCHES[Math.min(next.within.length, BRANCHES.length - 1)]!;
    for (const name of spread(listing.folders, branches)) {
      queue.push({ path: join(next.path, name), within: [...next.within, name] });
    }
    out.folderNames.push(...listing.folders);
    if (listing.folders.length > branches) out.whole = false;
  }
  return out;
}

/** Some of the values, taken evenly over the whole list. */
export function spread<T>(values: readonly T[], count: number): T[] {
  if (values.length <= count) return [...values];
  return Array.from({ length: count }, (_, index) => values[Math.floor((index * values.length) / count)]!);
}
