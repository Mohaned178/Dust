import { dirname } from 'node:path';
import type { Marker } from '../model/types';

// What the scan found to be looked after by another program, like a cloud service. Deleting there deletes on every
// device of the person, so nothing in such a folder, and no folder that holds one, is ever offered.

export interface ManagedCheck {
  /** The folder itself, or anything below it. */
  isManaged(path: string): boolean;
  /** A managed folder lies somewhere below this one. */
  holdsManaged(path: string): boolean;
}

const key = (path: string): string => path.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, '');

const NOTHING: ManagedCheck = { isManaged: () => false, holdsManaged: () => false };

// Rules run again and again with the same markers. The list only grows while a scan runs.
const built = new WeakMap<Marker[], { length: number; check: ManagedCheck }>();

export function createManagedCheck(markers: Marker[]): ManagedCheck {
  const known = built.get(markers);
  if (known !== undefined && known.length === markers.length) return known.check;
  const check = build(markers);
  built.set(markers, { length: markers.length, check });
  return check;
}

function build(markers: readonly Marker[]): ManagedCheck {
  const folders = new Set<string>();
  const parents = new Set<string>();
  for (const marker of markers) {
    if (marker.kind !== 'managed-folder') continue;
    let at = key(marker.path);
    folders.add(at);
    for (let end = at.lastIndexOf('\\'); end >= 0; end = at.lastIndexOf('\\')) {
      at = at.slice(0, end);
      // Its parents are there already.
      if (parents.has(at)) break;
      parents.add(at);
    }
  }
  if (folders.size === 0) return NOTHING;
  return {
    isManaged(path) {
      for (let at = key(path); ;) {
        if (folders.has(at)) return true;
        const end = at.lastIndexOf('\\');
        if (end < 0) return false;
        at = at.slice(0, end);
      }
    },
    holdsManaged: (path) => parents.has(key(path)),
  };
}

/** Whatever a rule says: what is managed, or holds something that is, does not stay in its matches. */
export function dropManaged<T extends { path: string }>(matches: T[], markers: Marker[]): T[] {
  const check = createManagedCheck(markers);
  if (check === NOTHING) return matches;
  return matches.filter(({ path }) => !check.isManaged(path) && !check.holdsManaged(path));
}

/** A project file makes its folder a project; the other markers do not. */
export function projectFolders(markers: readonly Marker[]): string[] {
  return markers
    .filter((marker) => marker.kind !== 'cachedir-tag' && marker.kind !== 'managed-folder')
    .map((marker) => dirname(marker.path));
}
