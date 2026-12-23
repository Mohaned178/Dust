import { basename, dirname, join } from 'node:path';
import type { AboutKind } from '../about';
import type { ActionGrade } from '../types';
import { MAX_ENTRIES, sample, spread } from './look';
import type { Look } from './look';
import { extensionOf, isAccountName, isInUse, isKeptFolder, signInHeader, signInName } from './signs';

/** What a folder turned out to be, in words for the user. */
export interface Verdict {
  kind: 'cache' | 'crash' | 'log' | 'installer';
  about: AboutKind;
  grade: ActionGrade;
  /** Starts the "why" line; the place is added after it. */
  what: string;
  /** Ends the "why" line: how Dust can tell, or what to look out for. */
  because: string;
  back: string;
}

/** Web engines keep three kinds of data in one format. The name only decides which words describe it. */
function webCacheVerdict(folder: string): Verdict {
  const name = basename(folder);
  const isScripts = [name, basename(dirname(folder))].some((part) => /^code ?cache$/i.test(part));
  const isGraphics = /gpu|shader|dawn/i.test(name);
  return {
    kind: 'cache',
    about: isScripts ? 'web-scripts' : isGraphics ? 'graphics' : 'web-data',
    grade: 'safe',
    what: isScripts
      ? 'Scripts prepared to start faster'
      : isGraphics
        ? 'Graphics data prepared for pages and apps'
        : 'Saved web pages, pictures and scripts',
    because: 'The files have the exact layout of a web cache.',
    back: 'Downloaded or built again the next time the program needs them',
  };
}

const BLOCK_INDEX = 'c3ca03c1';
const BLOCK_DATA = 'c3ca04c1';
const ENTRY_INDEX = '305c72a71b6dfbfc';

function startsWith(look: Look, path: string, hex: string): boolean {
  return look.header(path, hex.length / 2)?.toString('hex') === hex;
}

/** The Chromium cache format with numbered block files. Used for pages, scripts and prepared graphics alike. */
function isBlockCache(look: Look, folder: string): boolean {
  if (!look.has(folder, 'data_0') || !look.has(folder, 'index')) return false;
  const listing = look.list(folder);
  if (listing === null || listing.links > 0 || listing.folders.length > 0) return false;
  return (
    listing.files.every((name) => /^(index|data_\d|f_[0-9a-f]{6,8})$/i.test(name)) &&
    startsWith(look, join(folder, 'index'), BLOCK_INDEX) &&
    startsWith(look, join(folder, 'data_0'), BLOCK_DATA)
  );
}

/** The Chromium cache format with one file per entry. */
function isEntryCache(look: Look, folder: string): boolean {
  if (!look.hasFolder(folder, 'index-dir')) return false;
  const listing = look.list(folder);
  if (listing === null || listing.links > 0) return false;
  // In a very large folder the index folder can lie beyond the entries that were read.
  const indexed = listing.cut
    ? listing.folders.length <= 1 && look.has(folder, 'index-dir')
    : listing.folders.length === 1;
  return (
    indexed &&
    listing.folders.every((name) => name.toLowerCase() === 'index-dir') &&
    listing.files.every((name) => /^(index|[0-9a-f]{16}_[0-9s]|todelete_.*)$/i.test(name)) &&
    startsWith(look, join(folder, 'index'), ENTRY_INDEX)
  );
}

/** The Firefox cache format: an "entries" folder of files named by hash. */
function isHashedEntriesCache(look: Look, folder: string): boolean {
  if (!look.hasFolder(folder, 'entries')) return false;
  const listing = look.list(folder);
  if (listing === null || listing.links > 0) return false;
  if (!listing.folders.includes('entries') || !listing.files.includes('index')) return false;
  if (!listing.folders.every((name) => /^(entries|doomed|trash\d*)$/i.test(name))) return false;
  if (!listing.files.every((name) => /^index(\.(log|tmp))?$/i.test(name))) return false;
  const entries = look.list(join(folder, 'entries'));
  if (entries === null || entries.links > 0 || entries.folders.length > 0 || entries.files.length === 0) return false;
  return entries.files.every((name) => /^[0-9A-F]{40}$/.test(name));
}

function isWebCache(look: Look, folder: string): boolean {
  return isBlockCache(look, folder) || isEntryCache(look, folder) || isHashedEntriesCache(look, folder);
}

export function webCache(look: Look, folder: string, named: boolean): Verdict | null {
  if (isWebCache(look, folder)) return webCacheVerdict(folder);
  if (!named) return null;
  // A folder with nothing in it but such caches, like one for scripts next to one for compiled code.
  const listing = look.list(folder);
  if (listing === null || listing.files.length > 0 || listing.links > 0) return null;
  if (listing.folders.length === 0 || listing.folders.length > 8) return null;
  return listing.folders.every((name) => isWebCache(look, join(folder, name))) ? webCacheVerdict(folder) : null;
}

const SHADER_FILES = new Set(['nvph', 'parc', 'foz', 'upipelinecache', 'ushaderprecache', 'dxcache', 'dxil', 'spv']);
/** General endings that mean a shader cache only next to each other. */
const SHADER_SETS = [new Set(['toc', 'bin']), new Set(['idx', 'val', 'lock'])];

export function shaderCache(look: Look, folder: string): Verdict | null {
  const found = sample(look, folder);
  if (found === null || found.files.length === 0 || found.links > 0) return null;
  const endings = new Set(found.files.map((file) => extensionOf(file.name)));
  const all = [...endings];
  const own = all.every((ending) => SHADER_FILES.has(ending));
  const set = SHADER_SETS.some((group) => all.length >= 2 && all.every((ending) => group.has(ending)));
  if (!own && !set) return null;
  return {
    kind: 'cache',
    about: 'graphics',
    grade: 'safe',
    what: 'Graphics data prepared for games and apps',
    because: 'It holds only prepared shader files.',
    back: 'Built again as games and apps run. The first start may take a little longer',
  };
}

const TAG = 'Signature: 8a477f597d28d172789f06886806bc55';

export function hasCacheTag(look: Look, folder: string): boolean {
  return look.header(join(folder, 'CACHEDIR.TAG'), TAG.length)?.toString('latin1') === TAG;
}

/**
 * The standard mark that says "this is a cache". Tools also put it in folders only to keep them out of backups:
 * Python environments, installed command-line tools and build output. Those are in use, so the mark alone is not enough.
 */
export function taggedCache(look: Look, folder: string): Verdict | null {
  if (!hasCacheTag(look, folder)) return null;
  const top = look.list(folder);
  if (top === null) return null;
  if ([...top.files, ...top.folders].some((name) => isInUse(name))) return null;
  const own = /^(cachedir\.tag|\.gitignore|\.lock|readme(\.md)?)$/i;
  if (top.files.some((name) => !own.test(name) && signInName(name) !== null)) return null;
  return {
    kind: 'cache',
    about: 'tagged-cache',
    grade: 'safe',
    what: 'Cache',
    because: 'The program that made it marked it as a cache that can be deleted.',
    back: 'Downloaded or built again the next time the program needs it',
  };
}

/** Enough of a file to see a sign-in kept in it. */
const CONTENT_BYTES = 2048;

const HASH = /^[0-9a-f]{32,128}$/i;
const HASH_FILE = /^[0-9a-f]{32,128}([._-][a-z0-9]{1,12}){0,2}$/i;
const SHARD = /^[0-9a-f]{1,4}$/i;
const BOOKKEEPING = /^(index|metadata|_lastverified|version|lock)?(\.(json|lock|gitignore|txt))?$/i;

/** Downloads and results kept under a hash of their content or address instead of a name. The name must say cache. */
export function hashedStore(look: Look, folder: string, meant = true): Verdict | null {
  const found = sample(look, folder);
  if (found === null || found.links > 0) return null;
  // The same layout holds version history and phone or disk backups. Those have more than hashes beside them.
  if (found.folderNames.some((name) => /^(refs|objects|keys|snapshots|packs?|locks|manifests)$/i.test(name)))
    return null;
  let hashed = 0;
  const pictures: string[] = [];
  for (const { within, name } of found.files) {
    const shards = within.filter((part) => SHARD.test(part)).join('');
    const address = shards + (/^[0-9a-f]+/i.exec(name)?.[0] ?? '');
    const byName = HASH_FILE.test(name) || (shards.length > 0 && address.length >= 32 && /^[0-9a-f]{16,}/i.test(name));
    if (byName || within.some((part) => HASH.test(part))) {
      hashed += 1;
      if (signInName(name) === 'pictures, video or music') pictures.push(name);
      else if (byName && signInName(name) !== null) return null;
      continue;
    }
    if (within.length <= 1 && BOOKKEEPING.test(name)) continue;
    return null;
  }
  if (hashed === 0) return null;
  // Received pictures or music may not exist anywhere else any more, even when a program calls its folder a cache.
  const named = found.files.filter((file) => HASH_FILE.test(file.name));
  const signs = spread(named, 8).map(({ folder: parent, name }) => {
    const header = look.header(join(parent, name), CONTENT_BYTES);
    return header === null ? null : signInHeader(header);
  });
  if (signs.includes('keys or passwords')) return null;
  const personal =
    pictures.length > 0 ||
    // Records about something, not downloads.
    named.some((file) => extensionOf(file.name) === 'json') ||
    signs.some((sign) => sign !== null && sign !== 'programs');
  // Outside the places for programs' data, that is somebody's collection.
  if (personal && !meant) return null;
  return {
    kind: 'cache',
    about: personal ? 'downloads-personal' : meant ? 'downloads' : 'downloads-place',
    grade: personal || !meant ? 'review' : 'safe',
    what: 'Downloaded or prepared data',
    because: personal
      ? 'It can hold pictures, music, documents or records of your own, so take a look first.'
      : meant
        ? 'It is called a cache, and every file is stored under a code instead of a name.'
        : 'It looks like a cache, but it is in an unusual place, so take a look first.',
    back: 'Downloaded or built again the next time the program needs it',
  };
}

function holdsWebCache(look: Look, folder: string, depth: number): boolean {
  return spread(look.list(folder)?.folders ?? [], 16).some((name) => {
    const path = join(folder, name);
    return isWebCache(look, path) || (depth > 1 && holdsWebCache(look, path, depth - 1));
  });
}

/** Called a cache, and nothing speaks against it. That is a hint and not proof, so it is only offered for review. */
export function namedCache(look: Look, folder: string): Verdict | null {
  if (isAccountName(basename(folder)) || whyNot(look, folder) !== null) return null;
  // What can be proven further down is offered there instead, on better grounds.
  if (holdsWebCache(look, folder, 3)) return null;
  return {
    kind: 'cache',
    about: 'named-cache',
    grade: 'review',
    what: 'Probably a cache',
    because: 'Dust knows this only from the name, so take a look first.',
    back: 'The program should download or build it again. Dust cannot be certain',
  };
}

/** What speaks against a folder that is only known by its name. Null when nothing does. */
export function whyNot(look: Look, folder: string): string | null {
  const found = sample(look, folder, 96);
  if (found === null) return 'it cannot be read';
  if (found.files.length === 0) return 'nothing in it can be judged';
  if (found.links > 0) return 'it contains links to other places';
  const kept = found.folderNames.find(isKeptFolder);
  if (kept !== undefined) return `it holds a folder called "${kept}"`;
  if (found.files.length >= MAX_ENTRIES) return 'it is too large to check';
  for (const file of found.files) {
    const sign = signInName(file.name);
    if (sign !== null) return `it seems to hold ${sign}`;
  }
  // Files that are only numbered belong to a list kept somewhere else, and may still wait to be sent.
  const numbered = found.files.filter((file) => /^\d+(\.(bin|dat|tmp))?$/i.test(file.name)).length;
  if (numbered > 0 && numbered * 2 >= found.files.length) return 'only the program knows what its numbered files are';
  for (const file of spread(found.files, 16)) {
    const path = join(file.folder, file.name);
    if (look.isCloudOnly(path)) return 'some of it is only in the cloud';
    const header = look.header(path, CONTENT_BYTES);
    const sign = header === null ? null : signInHeader(header);
    if (sign !== null) return `it seems to hold ${sign}`;
  }
  return null;
}

const DUMP = /\.(dmp|mdmp|hdmp)$/i;
const BESIDE_DUMP = /\.(txt|log|json|xml|extra|meta|csv)$/i;

export function isDumpFile(look: Look, path: string): boolean {
  const text = look.header(path, 8)?.toString('latin1') ?? '';
  return text.startsWith('MDMP') || text.startsWith('PAGEDU');
}

export function crashFolder(look: Look, folder: string, old: boolean): Verdict | null {
  const found = sample(look, folder);
  if (found === null || found.links > 0) return null;
  const dumps = found.files.filter((file) => DUMP.test(file.name));
  if (dumps.length === 0 || found.files.some((file) => !DUMP.test(file.name) && !BESIDE_DUMP.test(file.name)))
    return null;
  if (!spread(dumps, 8).every((file) => isDumpFile(look, join(file.folder, file.name)))) return null;
  const sure = old && found.whole;
  return {
    kind: 'crash',
    about: 'crash-files',
    grade: sure ? 'safe' : 'review',
    what: 'Crash files',
    because: sure
      ? 'Saved when a program crashed. Only needed to report that crash.'
      : 'Saved when a program crashed. A recent crash may still be needed to find its cause.',
    back: 'Nothing needs these. The program saves a new one if it crashes again',
  };
}

const LOG_FILE = /(\.(log|etl|trace)([._-]?[\w-]*)?(\.(gz|zip|old|bak|\d+))?|[._-]log\.txt|log[\w-]*\.txt)$/i;

export function logFolder(look: Look, folder: string): Verdict | null {
  const found = sample(look, folder, 96);
  if (found === null || found.links > 0 || found.files.length === 0) return null;
  let logs = 0;
  for (const { name } of found.files) {
    // Chat programs keep conversations in "logs": web pages, or files named after a channel or a person.
    if (/^[#@&]/.test(name) || /\.html?$/i.test(name) || /^(current|manifest-\d+|\d{4,}\.log)$/i.test(name))
      return null;
    if (LOG_FILE.test(name)) logs += 1;
    else if (signInName(name) !== null) return null;
  }
  if (found.folderNames.some((name) => /^[#@]/.test(name))) return null;
  if (logs === 0 || logs * 10 < found.files.length * 8) return null;
  return {
    kind: 'log',
    about: 'logs',
    grade: 'review',
    what: 'Log files',
    because: 'Only needed to look into a problem, but some programs keep a history here that you may want.',
    back: 'The program starts new log files. The old entries do not come back',
  };
}

/** Called temp by a program. Windows' own Temp folders have their own rule. */
export function tempFolder(look: Look, folder: string): Verdict | null {
  if (whyNot(look, folder) !== null) return null;
  return {
    kind: 'installer',
    about: 'named-temp',
    grade: 'review',
    what: 'Probably temporary files',
    because: 'Dust knows this only from the name, so take a look first.',
    back: 'The program makes new ones when it needs them',
  };
}

const INSTALLER = /(setup|install|update)[^\\]*\.(exe|msi|msix|msixbundle)$/i;
const INSTALLER_NOTES =
  /(\.blockmap|(^|[^a-z])(update-info|latest|update|manifest|version)[\w-]*\.(json|yml|yaml|xml))$/i;
const INSTALLER_PACKED = /\.(7z|zip|cab)$/i;

/** A folder with nothing but an installer that already ran, and the notes about it. */
export function installerFolder(look: Look, folder: string, now: number, idleMs: number): Verdict | null {
  const found = sample(look, folder, 4, 16);
  if (found === null || !found.whole || found.links > 0) return null;
  if (found.folderNames.some((name) => !/^(pending|updates?|downloads?)$/i.test(name))) return null;
  const installers = found.files.filter((file) => INSTALLER.test(file.name) && !/unins/i.test(file.name));
  if (installers.length === 0 || installers.length > 3) return null;
  for (const file of found.files) {
    if (installers.includes(file) || INSTALLER_NOTES.test(file.name) || INSTALLER_PACKED.test(file.name)) continue;
    return null;
  }
  for (const file of installers) {
    const start = look.header(join(file.folder, file.name), 4)?.toString('hex') ?? '';
    if (!start.startsWith('4d5a') && start !== 'd0cf11e0' && start !== '504b0304') return null;
  }
  // A copied installer keeps its old date, so when it arrived here counts too.
  for (const path of [folder, ...found.files.map((file) => join(file.folder, file.name))]) {
    const stat = look.probe.stat(path);
    if (stat === null || now - Math.max(stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs) < idleMs) return null;
  }
  return {
    kind: 'installer',
    about: 'installer',
    grade: 'review',
    what: 'An installer that was kept after an update',
    because: 'The folder holds only the installer and notes about it, and nothing changed for a week.',
    back: 'The program downloads its installer again with its next update',
  };
}
