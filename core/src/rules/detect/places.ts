import { basename, dirname, join } from 'node:path';
import { canonicalizePath } from '../../cleaner/guard';
import { personalFolders } from '../../system/known-folders';
import type { RuleContext } from '../types';
import { createManagedCheck } from '../managed';
import { isProtectedPlace } from '../never-offer';
import type { RuleEnv } from '../paths';

/**
 * Where a folder is decides how much its name counts.
 * data: meant for programs' own data, so a folder called "cache" there is a hint. Everywhere else only structure counts.
 * program: an installed program's own folder, reported but never offered.
 * closed: Windows, personal folders, Temp, cloud folders and other places that are not looked at here.
 */
export type Place = 'data' | 'other' | 'program' | 'closed';

export interface Places {
  /** The place of a folder, given the place of the folder it is in. */
  below(path: string, name: string, parent: Place): Place;
  /** A readable name of the place, taken from the path itself. */
  label(path: string): string;
  /** The folder is, or holds, a place for programs' own data, so it is not a project whatever lies in it. */
  holdsData(path: string): boolean;
}

const key = (path: string): string => canonicalizePath(path).toLowerCase();

export function createPlaces(ctx: RuleContext, env: RuleEnv, personal: readonly string[] = personalFolders()): Places {
  const fixed = new Map<string, Place>();
  const managed = createManagedCheck(ctx.markers);
  const rootKey = key(ctx.root);
  const set = (path: string, place: Place): void => {
    if (path.trim().length > 0) fixed.set(key(path), place);
  };
  const profile = env.userProfile;
  const locals = [env.localAppData, env.appData, profile ? join(profile, 'AppData', 'LocalLow') : ''];

  for (const path of [...locals, env.programData]) set(path, 'data');
  // An app's own folder. Only a real folder of its own counts: some installers register a whole drive or profile.
  for (const app of ctx.installs?.apps ?? []) {
    const path = app.installLocation.trim().replace(/^"|"$/g, '');
    if (/^[a-z]:[\\/][^\\/]+[\\/]./i.test(path) && !holds(path, [...locals, env.programData, profile])) {
      set(path, 'program');
    }
  }
  if (env.localAppData) {
    set(join(env.localAppData, 'Programs'), 'program');
    // Sign-ins and settings of Windows components. What may go there has rules of its own.
    set(join(env.localAppData, 'Microsoft', 'Windows'), 'closed');
  }
  if (env.programData) set(join(env.programData, 'Microsoft'), 'closed');
  for (const path of [env.windowsDir, env.temp]) set(path, 'closed');
  if (env.localAppData) set(join(env.localAppData, 'Temp'), 'closed');
  if (profile) for (const name of PERSONAL) set(join(profile, name), 'closed');
  // A personal folder that was moved to a whole drive closes nothing else on that drive.
  for (const path of personal) if (key(path).length > 3) set(path, 'closed');

  const profileKey = profile ? key(profile) : null;
  // The folders of other people who use this PC are theirs to clean.
  const usersKey = profile && basename(dirname(profile)).toLowerCase() === 'users' ? key(dirname(profile)) : null;
  const roots = [...locals, env.programData, profile].filter((path) => path.length > 0);

  return {
    below(path, name, parent) {
      if (parent === 'closed' || isProtectedPlace(path, env) || managed.isManaged(path)) return 'closed';
      const own = fixed.get(path.toLowerCase());
      if (own === 'closed') return own;
      if (parent === 'program') return 'program';
      if (own !== undefined) return own;
      const above = dirname(path);
      if (usersKey !== null && above.toLowerCase() === usersKey && path.toLowerCase() !== profileKey) return 'closed';
      if (above.length <= 3 || above.toLowerCase() === rootKey) {
        if (/^program files( \(x86\))?$/i.test(name)) return 'program';
        if (/^(windows(\.old)?|\$.*|recovery|boot|efi|esd|perflogs|msocache)$/i.test(name)) return 'closed';
      }
      if (profileKey !== null && above.toLowerCase() === profileKey && /^\../.test(name)) return 'data';
      return parent;
    },
    holdsData(path) {
      const target = key(path);
      return roots.some(
        (root) => key(root) === target || key(root).startsWith(target.length > 3 ? `${target}\\` : target),
      );
    },
    label(path) {
      const inside = roots
        .filter((root) => key(path).startsWith(`${key(root)}\\`))
        .sort((a, b) => b.length - a.length)[0];
      const parts = (
        inside === undefined ? path : canonicalizePath(path).slice(canonicalizePath(inside).length + 1)
      ).split('\\');
      return parts.length <= 4 ? parts.join('\\') : `${parts.slice(0, 2).join('\\')}\\…\\${parts.slice(-1)[0]}`;
    },
  };
}

/** The place of any folder, worked out from the drive down. */
export function placeOf(path: string, places: Places): Place {
  const parts = path.split('\\').filter((part) => part.length > 0);
  let at = `${parts[0]!}\\`;
  let place: Place = 'other';
  for (const name of parts.slice(1)) {
    at = join(at, name);
    place = places.below(at, name, place);
  }
  return place;
}

const PERSONAL = [
  'Documents',
  'Desktop',
  'Downloads',
  'Pictures',
  'Music',
  'Videos',
  'Saved Games',
  'Contacts',
  'Favorites',
];

function holds(path: string, places: readonly string[]): boolean {
  const target = key(path);
  return places.some((place) => place.length > 0 && (key(place) === target || key(place).startsWith(`${target}\\`)));
}
