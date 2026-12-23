import { readdirSync, realpathSync, type Dirent } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import koffi from 'koffi';
import { isManagedEntry } from '../scanner/reparse';
import { showCloudTags } from '../system/cloud-tags';

// Asks Windows right before something is deleted or moved, because a saved scan and Explore know nothing of what the
// scan marked. Node cannot tell: it calls every entry with a reparse tag a link in a listing, and no tagged folder one
// when asked about it alone.

export interface ReparseEntry {
  tag: number;
  isFolder: boolean;
}

/** Null for an entry without the reparse attribute, and when Windows cannot be asked. */
export type ReparseReader = (path: string) => ReparseEntry | null;

const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
/** WIN32_FIND_DATAW, read as bytes: the attributes come first, and dwReserved0 holds the tag. */
const FIND_DATA_BYTES = 592;
const TAG_OFFSET = 36;

interface FindCalls {
  first: (name: string, data: Buffer) => unknown;
  close: (handle: unknown) => boolean;
}

let calls: FindCalls | null | undefined;

function load(): FindCalls | null {
  if (process.platform !== 'win32') return null;
  showCloudTags();
  try {
    const kernel32 = koffi.load('kernel32.dll');
    return {
      first: kernel32.func('void * __stdcall FindFirstFileW(const char16_t *name, void *data)') as FindCalls['first'],
      close: kernel32.func('bool __stdcall FindClose(void *handle)') as FindCalls['close'],
    };
  } catch {
    return null;
  }
}

export const readReparseEntry: ReparseReader = (path) => {
  if (calls === undefined) calls = load();
  if (calls === null) return null;
  const full = resolve(path);
  const native = full.startsWith('\\\\?\\')
    ? full
    : full.startsWith('\\\\')
      ? `\\\\?\\UNC\\${full.slice(2)}`
      : `\\\\?\\${full}`;
  // A pattern would answer for some other entry.
  if (/[*?]/.test(native.slice(4))) return null;
  try {
    const data = Buffer.alloc(FIND_DATA_BYTES);
    const handle = calls.first(native, data);
    if (handle === null || koffi.address(handle) === INVALID_HANDLE) return null;
    calls.close(handle);
    const attributes = data.readUInt32LE(0);
    if ((attributes & FILE_ATTRIBUTE_REPARSE_POINT) === 0) return null;
    return { tag: data.readUInt32LE(TAG_OFFSET), isFolder: (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 };
  } catch {
    return null;
  }
};

export interface ManagedProbe {
  /** Another program looks after this entry itself. */
  entry(path: string): boolean;
  /** This entry is a file that a cloud service keeps. */
  cloudFile(path: string): boolean;
  /** Such a file lies directly in the folder, which makes all of the folder managed. */
  holdsCloudFile(folder: string, entries?: readonly Dirent[]): boolean;
  /** The path is managed, or something above it is. */
  within(path: string): boolean;
}

/**
 * One probe for one operation: it remembers what it found in the folders above, so that many entries of one folder do
 * not list it again. What an entry itself is, is asked every time.
 */
export function createManagedProbe(read: ReparseReader = readReparseEntry): ManagedProbe {
  const holding = new Map<string, boolean>();

  const entry = (path: string): boolean => {
    const found = read(path);
    return found !== null && isManagedEntry(found.tag, found.isFolder);
  };
  const cloudFile = (path: string): boolean => {
    const found = read(path);
    return found !== null && !found.isFolder && isManagedEntry(found.tag, false);
  };
  const holdsCloudFile = (folder: string, entries?: readonly Dirent[]): boolean => {
    const id = folder.toLowerCase();
    const known = holding.get(id);
    if (known !== undefined) return known;
    let listed = entries;
    if (listed === undefined) {
      try {
        listed = readdirSync(folder, { withFileTypes: true });
      } catch {
        // A file, or a folder that cannot be looked into.
        listed = [];
      }
    }
    // Only entries with a reparse tag are a link in a listing, so only those are asked about.
    const found = listed.some((item) => item.isSymbolicLink() && cloudFile(join(folder, item.name)));
    holding.set(id, found);
    return found;
  };
  const above = (path: string): boolean => {
    for (let at = path; ; at = dirname(at)) {
      if (entry(at) || holdsCloudFile(at)) return true;
      if (dirname(at) === at) return false;
    }
  };

  return {
    entry,
    cloudFile,
    holdsCloudFile,
    within(path) {
      const full = resolve(path);
      if (above(full)) return true;
      // A junction on the way leads to folders that the path does not name.
      try {
        const real = join(realpathSync.native(dirname(full)), basename(full));
        return real.toLowerCase() !== full.toLowerCase() && above(real);
      } catch {
        return false;
      }
    },
  };
}

/** Folders listed at the same time. */
const PARALLEL_LISTS = 8;

/**
 * Whether anything below the folder is looked after by another program. A move takes the whole folder at once, so unlike
 * a delete it does not come across such an entry on the way. Links are not followed.
 */
export async function hasManagedInside(folder: string, read: ReparseReader = readReparseEntry): Promise<boolean> {
  const probe = createManagedProbe(read);
  const pending = [resolve(folder)];
  let found = false;
  while (pending.length > 0 && !found) {
    await Promise.all(
      pending.splice(-PARALLEL_LISTS).map(async (at) => {
        // Not a folder, or one that cannot be looked into: the move itself decides then.
        const entries = await readdir(at, { withFileTypes: true }).catch((): Dirent[] => []);
        for (const entry of entries) {
          if (found) return;
          if (entry.isSymbolicLink()) {
            // Other folders are read at the same time, so what they found must stay.
            if (probe.entry(join(at, entry.name))) found = true;
          } else if (entry.isDirectory()) pending.push(join(at, entry.name));
        }
      }),
    );
  }
  return found;
}
