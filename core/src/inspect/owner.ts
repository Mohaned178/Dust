import { basename, join } from 'node:path';
import { appDisplayTokens, appPublisherTokens, vendorKey } from '../system/installed-apps';
import type { InstalledApp } from '../system/installed-apps';
import type { RuleEnv } from '../rules/paths';

/**
 * Whose files these are. Read from where the item is and from the list of installed programs, never from a list of
 * known programs. Only used to show and group items; it decides nothing about what may be removed.
 */
export interface ItemOwner {
  /** Same for all items of one owner. */
  key: string;
  name: string;
  /**
   * app: an installed program that Windows lists. package: a Microsoft Store app. windows: Windows itself.
   * folder: no installed program matched, so the name is the name of the folder.
   */
  kind: 'app' | 'package' | 'windows' | 'folder';
  appId?: string;
  publisher?: string;
  version?: string;
  /** Where the item is below the owner's own folder. */
  within: string;
}

/** Folders that many programs have, so their names say nothing about whose they are. */
const COMMON =
  /^(user ?data|default|data|updates?|updater|common|shared|bin|packages|programs|apps?|profiles?|local|roaming|global|installer|downloads?|desktop|system|v?\d[\d._-]*|[0-9a-f-]{16,}|.*(cache|temp|tmp|logs?|crash|dumps?|reports?).*)$/i;

const below = (path: string, root: string): string | null =>
  root.length > 0 && path.toLowerCase().startsWith(`${root.toLowerCase()}\\`) ? path.slice(root.length + 1) : null;

const splitName = (name: string): string => name.replace(/([a-z\d])([A-Z])/g, '$1 $2').trim();

/** "Name 1.2.3 (64-bit)" and "Name" are the same program. */
const shownName = (app: InstalledApp): string =>
  app.displayName
    .replace(/\([^)]*\)/g, ' ')
    .replace(/[\s-]+v?\d+(\.\d+)+\b.*$/, ' ')
    .replace(/\s+/g, ' ')
    .trim() || app.displayName;

const plainName = (app: InstalledApp): string => vendorKey(shownName(app));

function isProduct(folder: string, app: InstalledApp): boolean {
  const name = vendorKey(folder);
  if (name.length < 3) return false;
  if (appDisplayTokens(app).includes(name)) return true;
  const plain = plainName(app);
  return (
    plain.length >= 3 &&
    (plain === name ||
      folder
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .includes(plain))
  );
}

function isMaker(folder: string, app: InstalledApp): boolean {
  const name = vendorKey(folder);
  return name.length >= 3 && (appPublisherTokens(app).includes(name) || vendorKey(app.publisher).startsWith(name));
}

function matchApp(first: string, second: string | null, apps: readonly InstalledApp[]): InstalledApp | null {
  const best = (found: InstalledApp[], wanted: string[]): InstalledApp | null => {
    const visible = found.filter((app) => !app.systemComponent && app.parentKeyName.length === 0);
    const list = visible.length > 0 ? visible : found;
    if (list.length === 0) return null;
    const names = new Set(list.map((app) => plainName(app)));
    if (names.size === 1) return list[0]!;
    const exact = list.filter((app) => wanted.includes(plainName(app)));
    // Several programs fit, so none of them is named.
    return new Set(exact.map((app) => plainName(app))).size === 1 ? exact[0]! : null;
  };
  if (second !== null) {
    const both = apps.filter((app) => isProduct(second, app) && (isProduct(first, app) || isMaker(first, app)));
    const match = best(both, [vendorKey(`${first}${second}`), vendorKey(second)]);
    if (match !== null) return match;
  }
  const own = apps.filter((app) => isProduct(first, app));
  // A maker's folder holds the data of all its programs. It is only one program's when both have the same name.
  const isMakerFolder = apps.some((app) => isMaker(first, app));
  const sure = own.filter((app) => !isMakerFolder || plainName(app) === vendorKey(first));
  return best(sure, [vendorKey(first)]);
}

export function createOwners(env: RuleEnv, apps: readonly InstalledApp[]): (path: string) => ItemOwner {
  const windows = (within: string): ItemOwner => ({ key: 'windows', name: 'Windows', kind: 'windows', within });
  const ofWindows = [
    env.windowsDir,
    env.temp,
    ...(env.localAppData
      ? [
          join(env.localAppData, 'Temp'),
          join(env.localAppData, 'CrashDumps'),
          join(env.localAppData, 'Microsoft', 'Windows'),
        ]
      : []),
    ...(env.programData ? [join(env.programData, 'Microsoft', 'Windows')] : []),
  ].filter((path) => path.length > 0);
  const packages = env.localAppData ? join(env.localAppData, 'Packages') : '';
  const dataRoots = [
    ...(env.localAppData ? [join(env.localAppData, 'Programs'), env.localAppData] : []),
    env.appData,
    env.userProfile ? join(env.userProfile, 'AppData', 'LocalLow') : '',
    env.programData,
    env.userProfile,
  ].filter((path) => path.length > 0);
  const installed = apps
    .map((app) => ({
      app,
      folder: app.installLocation
        .trim()
        .replace(/^"|"$/g, '')
        .replace(/[\\/]+$/, ''),
    }))
    .filter(({ folder }) => /^[a-z]:\\[^\\]+\\./i.test(folder));

  const ofApp = (app: InstalledApp, within: string): ItemOwner => ({
    key: `app:${app.id}`,
    name: shownName(app),
    kind: 'app',
    appId: app.id,
    ...(app.publisher ? { publisher: app.publisher } : {}),
    ...(app.version ? { version: app.version } : {}),
    within,
  });

  return (path) => {
    if (/^[a-z]:\\\$recycle\.bin/i.test(path)) return windows('Recycle Bin');
    for (const root of ofWindows) {
      if (path.toLowerCase() === root.toLowerCase() || below(path, root) !== null) return windows(basename(path));
    }
    const packaged = below(path, packages);
    if (packaged !== null) {
      const [family, ...rest] = packaged.split('\\');
      const id = family!.replace(/_[^_]*$/, '');
      const name = splitName(id.split('.').slice(1).join(' ') || id);
      return { key: `package:${family!.toLowerCase()}`, name, kind: 'package', within: rest.join('\\') };
    }
    for (const { app, folder } of installed) {
      const inside = below(path, folder);
      if (inside !== null) return ofApp(app, inside);
    }
    for (const root of dataRoots) {
      const inside = below(path, root);
      if (inside === null) continue;
      const parts = inside.split('\\');
      const first = parts[0]!.replace(/^\./, '');
      const second = parts[1] !== undefined && !COMMON.test(parts[1]) ? parts[1] : null;
      const app = matchApp(first, second, apps);
      if (app !== null) return ofApp(app, parts.slice(1).join('\\'));
      const maker = second !== null && (/^microsoft$/i.test(first) || apps.some((other) => isMaker(first, other)));
      // "Maker\Maker Product" already names the maker.
      const named = maker && vendorKey(second!).startsWith(vendorKey(first.split(' ')[0]!));
      const name = !maker ? parts[0]! : named ? second! : `${parts[0]!} ${second}`;
      return {
        key: `folder:${name.toLowerCase()}`,
        name,
        kind: 'folder',
        within: parts.slice(maker ? 2 : 1).join('\\'),
      };
    }
    const parts = path.split('\\').filter((part) => part.length > 0);
    // Something directly on the drive belongs to nothing but itself.
    const name = parts[1] ?? path;
    return { key: `folder:${name.toLowerCase()}`, name, kind: 'folder', within: parts.slice(2).join('\\') };
  };
}
