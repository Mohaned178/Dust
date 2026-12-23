import { join, normalize } from 'node:path';
import { dropManaged } from './managed';
import type { RuleEnv } from './paths';
import type { Rule } from './types';

// Places no rule may ever match, whatever its own logic says. The clean-up guard allows a rule's exact path inside a
// protected folder, so this list is what stops a wrong rule from reaching these.
//
// Program names appear here, and only here, on purpose: a name may PROTECT data that cannot be recognised by its kind
// (disk images, downloaded models, saves). A name is never a reason to offer something.

/** Stores that belong to Windows or its installers. Repairing, updating and removing programs needs them. */
const WINDOWS_STORES = [
  'Installer',
  'WinSxS',
  'Prefetch',
  'Logs\\CBS',
  'System32',
  'SysWOW64',
  'servicing',
  'assembly',
];

/** Personal data and data that is hard or impossible to get back, by the folder it is always in. */
const PROTECTED_IN_PROFILE = [
  'Downloads',
  '.ssh',
  '.gnupg',
  '.docker',
  '.ollama',
  'OneDrive',
  'Dropbox',
  'iCloudDrive',
];
const PROTECTED_FOR_PROGRAMS = ['Package Cache', 'Docker', 'DockerDesktop', 'Docker Desktop'];

/** Names of browser and app data that people would miss, wherever they sit inside AppData. */
const APP_DATA_NAMES = new Set([
  'cookies',
  'history',
  'login data',
  'web data',
  'network',
  'local storage',
  'session storage',
  'sessions',
  'indexeddb',
  'webstorage',
  'databases',
  'bookmarks',
]);

/** Installed games and their save data, in any library on any drive. */
const GAME_DATA = /\\steamapps\\(common|workshop)(\\|$)|\\steam[^\\]*\\userdata(\\|$)/;

/** Dust's own waiting updates. */
const OWN_UPDATE = /^@?dust(app)?-updater/;

/** Parts of Windows itself (Start, Search, the taskbar, Settings) that always run and keep their files open. */
const SHELL_PACKAGE = /^(microsoft\.?)?windows\./;

interface Protection {
  folders: string[];
  packages: string | null;
  local: string | null;
  appData: string[];
}

function key(path: string): string {
  return normalize(path)
    .replace(/[\\/]+$/, '')
    .toLowerCase();
}

function isInside(path: string, parent: string): boolean {
  return path.length > parent.length && path.startsWith(parent) && path[parent.length] === '\\';
}

const prepared = new WeakMap<RuleEnv, Protection>();

function protectionFor(env: RuleEnv): Protection {
  const known = prepared.get(env);
  if (known !== undefined) return known;
  const under = (base: string, names: readonly string[]): string[] =>
    base ? names.map((name) => key(join(base, name))) : [];
  const low = env.userProfile ? join(env.userProfile, 'AppData', 'LocalLow') : '';
  const protection: Protection = {
    folders: [
      ...under(env.windowsDir, WINDOWS_STORES),
      ...under(env.programData, PROTECTED_FOR_PROGRAMS),
      ...under(env.localAppData, PROTECTED_FOR_PROGRAMS),
      // Dust's own folder holds its settings, saved scans and the undo area, and is in use while Dust cleans.
      ...under(env.appData, [...PROTECTED_FOR_PROGRAMS, 'Dust']),
      ...under(env.userProfile, PROTECTED_IN_PROFILE),
    ],
    packages: env.localAppData ? key(join(env.localAppData, 'Packages')) : null,
    local: env.localAppData ? key(env.localAppData) : null,
    appData: [env.localAppData, env.appData, low].filter((path) => path.length > 0).map(key),
  };
  prepared.set(env, protection);
  return protection;
}

/** Folders kept the same on a server: deleting there deletes on every device. */
const SYNCED_NAME = /^(onedrive( - .+)?|dropbox( \(.+\))?|iclouddrive|google drive|my drive)$/i;

export function isSyncedName(name: string): boolean {
  return SYNCED_NAME.test(name);
}

/** Where the synced folder of Windows really is, when it was moved. */
export function syncedFolders(): string[] {
  return ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']
    .map((name) => process.env[name]?.trim() ?? '')
    .filter((path) => path.length > 0);
}

export function isGameData(path: string): boolean {
  return GAME_DATA.test(key(path));
}

/** The path is one of the protected places or lies in one, so there is nothing to look for in it either. */
export function isProtectedPlace(path: string, env: RuleEnv): boolean {
  const target = key(path);
  const { folders, packages, local } = protectionFor(env);
  if (isGameData(path)) return true;
  if (folders.some((folder) => target === folder || isInside(target, folder))) return true;
  if (packages !== null && isInside(target, packages) && SHELL_PACKAGE.test(target.slice(packages.length + 1)))
    return true;
  return local !== null && isInside(target, local) && OWN_UPDATE.test(target.slice(local.length + 1));
}

export function isNeverOffered(path: string, env: RuleEnv): boolean {
  if (isProtectedPlace(path, env)) return true;
  const target = key(path);
  const { folders, packages, appData } = protectionFor(env);
  if (folders.some((folder) => isInside(folder, target))) return true;
  if (packages !== null) {
    if (target === packages || isInside(packages, target)) return true;
    // A Store app's own folder is off limits, but a cache deeper inside it may be offered.
    if (isInside(target, packages) && !target.slice(packages.length + 1).includes('\\')) return true;
  }
  return appData.some(
    (root) =>
      isInside(target, root) &&
      target
        .slice(root.length + 1)
        .split('\\')
        .some((name) => APP_DATA_NAMES.has(name)),
  );
}

/** node_modules has its own rules about where projects may live (a project in Downloads is still a project). */
export function dropNeverOffered(rule: Rule, env: RuleEnv): Rule {
  // Large files are chosen by the user, also in Downloads. That rule decides by itself where it may look.
  const anywhere = rule.category === 'npm-projects' || rule.category === 'large-files';
  return {
    ...rule,
    match: async (ctx) => {
      const found = await rule.match(ctx);
      // Emptying the Recycle Bin deletes nothing anywhere else: what is in it has left its folder already.
      const matches = rule.action.kind === 'empty-recycle-bin' ? found : dropManaged(found, ctx.markers);
      return anywhere ? matches : matches.filter((match) => !isNeverOffered(match.path, env));
    },
  };
}
