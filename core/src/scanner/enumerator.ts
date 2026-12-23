import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Entry } from '../model/types';

export interface ListResult {
  entries: Entry[];
  entryErrors: number;
  /** The listing broke off, so some entries are missing. */
  partial?: boolean;
}

export interface Enumerator {
  /** Throws when the folder cannot be listed at all. The scan root may be a link; no other folder is followed. */
  list(dir: string, isRoot?: boolean): ListResult;
}

// Node cannot see reparse tags, so here every entry that looks like a link is one and nothing is marked as managed.

export class NodeFsEnumerator implements Enumerator {
  list(dir: string): ListResult {
    const entries: Entry[] = [];
    let entryErrors = 0;
    const dirents = readdirSync(dir, { withFileTypes: true });

    for (const dirent of dirents) {
      if (dirent.isDirectory()) {
        entries.push({ name: dirent.name, kind: 'dir', size: 0, mtimeMs: 0 });
      } else if (dirent.isSymbolicLink()) {
        entries.push({ name: dirent.name, kind: 'link', size: 0, mtimeMs: 0 });
      } else {
        try {
          const stats = lstatSync(join(dir, dirent.name));
          entries.push({ name: dirent.name, kind: 'file', size: stats.size, mtimeMs: stats.mtimeMs });
        } catch {
          entryErrors += 1;
        }
      }
    }

    return { entries, entryErrors };
  }
}
