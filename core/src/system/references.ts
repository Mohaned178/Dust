import { lstatSync, opendirSync, readFileSync, readlinkSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { dirname, join } from 'node:path';
import koffi from 'koffi';
import { listProcessPaths } from './process-paths';
import { listRegistrySubkeysPaced, readRegistryValuesStrict, registryValueToString } from './win-registry';
import type { RegistryHive, RegistryValue } from './win-registry';

// Where Windows and programs write down which file they use. Only read, to answer one question about a folder: does
// anything still point to it? Whatever cannot be read makes the answer "could not check", never "no".

export interface ReferenceSource {
  /** What it is, in the words of a finding: "no running program ... points to it". */
  name: string;
  /** Everything it says, normalized, one entry per line. */
  text: string;
  /** False when a part of it could not be read. */
  complete: boolean;
  /** A program named here is one that gets started. */
  starts: boolean;
}

export type Answer = 'found' | 'none' | 'could not check';

export interface ReferenceReader {
  /** What holds for the whole PC. Asked once per scan, and only when there is something to ask about. */
  machine(): Promise<ReferenceSource[]>;
  /** The rest of what holds for the whole PC. Reading it takes seconds, so only for a folder nothing else points to. */
  registered?(): Promise<ReferenceSource[]>;
  /** The settings files and folder links in a folder and in the folder above it. */
  beside(folder: string): Promise<ReferenceSource>;
  /** The short (8.3) form of a path, which some entries use. */
  shortPath?(path: string): string | null;
}

export function normalizeReference(text: string): string {
  return text
    .toLowerCase()
    .replaceAll('/', '\\')
    .replace(/\\{2,}/g, '\\');
}

/** The next character shows that the name goes on: "1.0.1" is not in "1.0.10". */
const GOES_ON = /[a-z0-9._~+-]/;

/** The text has `name` in it, ending there. `alone`: it does not start in the middle of a longer word either. */
export function mentions(text: string, name: string, alone = false): boolean {
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const next = text[at + name.length];
    if (next !== undefined && GOES_ON.test(next)) continue;
    if (alone && at > 0 && /[a-z0-9.]/.test(text[at - 1]!)) continue;
    return true;
  }
  return false;
}

/** A program file directly in the folder whose end `folder` is, such as one that starts the newest version. */
export function mentionsProgramIn(text: string, folder: string): boolean {
  const start = `${folder}\\`;
  const program = /^[^\\\n"*?<>|]{1,128}\.(exe|bat|cmd)(?![a-z0-9._-])/;
  for (let at = text.indexOf(start); at >= 0; at = text.indexOf(start, at + 1)) {
    if (program.test(text.slice(at + start.length, at + start.length + 140))) return true;
  }
  return false;
}

type Pause = () => Promise<void>;

/** Lets the window respond after a stretch of work. */
export function pacer(sliceMs = 20): Pause {
  let slice = performance.now();
  return async () => {
    if (performance.now() - slice < sliceMs) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
    slice = performance.now();
  };
}

interface Gathered {
  lines: string[];
  complete: boolean;
}

function source(name: string, gathered: Gathered, starts = true): ReferenceSource {
  return { name, text: normalizeReference(gathered.lines.join('\n')), complete: gathered.complete, starts };
}

/** Reads keys, and remembers when one could not be read. */
function registryReader(gathered: Gathered, pause: Pause) {
  const attempt = <T>(read: () => T | null): T | null => {
    try {
      return read();
    } catch {
      gathered.complete = false;
      return null;
    }
  };
  return {
    async keys(hive: RegistryHive, path: string): Promise<string[]> {
      try {
        return (await listRegistrySubkeysPaced(hive, path, pause)) ?? [];
      } catch {
        gathered.complete = false;
        return [];
      }
    },
    values: (hive: RegistryHive, path: string): Map<string, RegistryValue> =>
      attempt(() => readRegistryValuesStrict(hive, path)) ?? new Map<string, RegistryValue>(),
    /** `optional`: not being allowed to read this key leaves nothing unanswered. */
    take(hive: RegistryHive, path: string, names?: readonly string[], optional = false): void {
      const complete = gathered.complete;
      const values = this.values(hive, path);
      if (optional) gathered.complete = complete;
      for (const [name, value] of values) {
        if (names === undefined || names.includes(name.toLowerCase()))
          gathered.lines.push(registryValueToString(value));
      }
    },
  };
}

const SOFTWARE = ['Software', 'Software\\WOW6432Node'];
const HIVES: RegistryHive[] = ['HKCU', 'HKLM'];
const CURRENT = 'Microsoft\\Windows\\CurrentVersion';

async function fromRegistry(
  name: string,
  starts: boolean,
  pause: Pause,
  read: (registry: ReturnType<typeof registryReader>, gathered: Gathered) => Promise<void>,
): Promise<ReferenceSource> {
  const gathered: Gathered = { lines: [], complete: true };
  try {
    await read(registryReader(gathered, pause), gathered);
  } catch {
    gathered.complete = false;
  }
  return source(name, gathered, starts);
}

/** One after the other, so that the pauses between them are real ones. */
async function registrySources(pause: Pause): Promise<ReferenceSource[]> {
  const startup = await fromRegistry('startup entry', true, pause, async (registry) => {
    for (const hive of HIVES) {
      for (const software of SOFTWARE) {
        // Entries turned off in Dust still point to their files, and can be turned on again.
        for (const key of ['Run', 'RunOnce', 'Policies\\Explorer\\Run', 'Run-Dust-Disabled']) {
          registry.take(hive, `${software}\\${CURRENT}\\${key}`);
        }
      }
    }
  });
  const services = await fromRegistry('service', true, pause, async (registry, gathered) => {
    const root = 'SYSTEM\\CurrentControlSet\\Services';
    const names = await registry.keys('HKLM', root);
    for (const name of names) {
      await pause();
      const values = registry.values('HKLM', `${root}\\${name}`);
      const value = (wanted: string): string =>
        registryValueToString([...values].find(([key]) => key.toLowerCase() === wanted)?.[1]);
      const image = value('imagepath');
      gathered.lines.push(image);
      // Only a service inside a shared host names its file in Parameters. Windows locks that key for some of its own,
      // which say so by taking their name from a file of Windows.
      if (!/\\svchost\.exe/i.test(image)) continue;
      const own = /^@(%systemroot%|%windir%)\\/i.test(value('displayname') || value('description'));
      registry.take('HKLM', `${root}\\${name}\\Parameters`, ['servicedll'], own);
    }
  });
  const environment = await fromRegistry('search path', false, pause, async (registry) => {
    registry.take('HKCU', 'Environment');
    registry.take('HKLM', 'SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment');
  });
  const installed = await fromRegistry('installed program entry', false, pause, async (registry) => {
    const names = ['installlocation', 'displayicon', 'uninstallstring', 'quietuninstallstring'];
    for (const hive of HIVES) {
      for (const software of SOFTWARE) {
        const root = `${software}\\${CURRENT}\\Uninstall`;
        for (const key of await registry.keys(hive, root)) {
          await pause();
          registry.take(hive, `${root}\\${key}`, names);
        }
      }
    }
  });
  const appPaths = await fromRegistry('app path', true, pause, async (registry) => {
    for (const hive of HIVES) {
      for (const software of SOFTWARE) {
        const root = `${software}\\${CURRENT}\\App Paths`;
        for (const key of await registry.keys(hive, root)) {
          await pause();
          registry.take(hive, `${root}\\${key}`);
        }
      }
    }
  });
  return [startup, services, environment, installed, appPaths];
}

/** Add-ins of other programs, and what opens a kind of file, load their files from where they were registered. */
function registeredFiles(pause: Pause): Promise<ReferenceSource> {
  return fromRegistry('registered component or file type', true, pause, async (registry) => {
    for (const hive of HIVES) {
      for (const classes of ['Software\\Classes', 'Software\\Classes\\WOW6432Node']) {
        for (const id of await registry.keys(hive, `${classes}\\CLSID`)) {
          await pause();
          registry.take(hive, `${classes}\\CLSID\\${id}\\InprocServer32`);
          registry.take(hive, `${classes}\\CLSID\\${id}\\LocalServer32`);
        }
      }
      for (const root of ['Software\\Classes', 'Software\\Classes\\Applications']) {
        for (const type of await registry.keys(hive, root)) {
          await pause();
          registry.take(hive, `${root}\\${type}\\shell\\open\\command`);
        }
      }
    }
  });
}

async function running(): Promise<ReferenceSource> {
  const { paths, complete } = listProcessPaths();
  return source('running program', { lines: paths, complete });
}

/** A file with a size but no space on the disk is only in the cloud: reading it would download it. */
function readSmall(path: string, limit: number): Buffer | 'large' | null {
  try {
    const stat = lstatSync(path);
    if (stat.size > limit) return 'large';
    if (!stat.isFile() || (stat.size > 4096 && stat.blocks === 0)) return null;
    return readFileSync(path);
  } catch {
    return null;
  }
}

/** Up to `limit` entries; null when the folder cannot be read. A missing folder has none. */
function entriesOf(folder: string, limit: number): { entries: Dirent[]; cut: boolean } | null {
  try {
    const dir = opendirSync(folder);
    try {
      const entries: Dirent[] = [];
      for (let entry = dir.readSync(); entry !== null; entry = dir.readSync()) {
        if (entries.length === limit) return { entries, cut: true };
        entries.push(entry);
      }
      return { entries, cut: false };
    } finally {
      dir.closeSync();
    }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { entries: [], cut: false } : null;
  }
}

const MAX_SHORTCUT_BYTES = 1024 * 1024;
const MAX_SHORTCUTS = 4000;

/** The paths in a shortcut are stored as single bytes, as UTF-16 or both, starting at any position. */
function shortcutText(data: Buffer): string {
  // A copy for the odd positions: Node 24 can crash decoding UTF-16 from an odd address.
  const shifted = Buffer.from(data.subarray(1));
  return [data.toString('latin1'), data.toString('utf16le'), shifted.toString('utf16le')].join('\n');
}

export async function readShortcuts(
  folders: ReadonlyArray<{ path: string; depth: number }>,
  pause: Pause = pacer(),
): Promise<ReferenceSource> {
  const gathered: Gathered = { lines: [], complete: true };
  const queue = [...folders];
  let count = 0;
  while (queue.length > 0 && count < MAX_SHORTCUTS) {
    const { path, depth } = queue.shift()!;
    const listing = entriesOf(path, MAX_SHORTCUTS);
    if (listing === null || listing.cut) gathered.complete = false;
    for (const entry of listing?.entries ?? []) {
      await pause();
      const full = join(path, entry.name);
      if (entry.isDirectory()) {
        if (depth > 0) queue.push({ path: full, depth: depth - 1 });
      } else if (/\.(lnk|url)$/i.test(entry.name)) {
        count += 1;
        const data = readSmall(full, MAX_SHORTCUT_BYTES);
        if (data === null || data === 'large') gathered.complete = false;
        else gathered.lines.push(shortcutText(data));
      }
    }
  }
  if (queue.length > 0) gathered.complete = false;
  return source('shortcut', gathered);
}

const MAX_TASKS = 2000;

/** Null when this account may not see the tasks at all, so that they are not named as checked. */
async function readTasks(folder: string, pause: Pause): Promise<ReferenceSource | null> {
  const gathered: Gathered = { lines: [], complete: true };
  const queue = [folder];
  let count = 0;
  while (queue.length > 0 && count < MAX_TASKS) {
    const at = queue.shift()!;
    const listing = entriesOf(at, MAX_TASKS);
    if (listing === null) {
      if (at === folder) return null;
      gathered.complete = false;
      continue;
    }
    for (const entry of listing.entries) {
      await pause();
      const full = join(at, entry.name);
      if (entry.isDirectory()) queue.push(full);
      else {
        count += 1;
        const data = readSmall(full, MAX_SHORTCUT_BYTES);
        if (data === null || data === 'large') gathered.complete = false;
        else gathered.lines.push(data.toString('utf16le'), data.toString('utf8'));
      }
    }
  }
  if (queue.length > 0) gathered.complete = false;
  return source('scheduled task', gathered);
}

const SETTINGS_FILE = /^[^.]+$|\.(json|xml|ini|cfg|config|txt|yml|yaml|toml|version)$/i;
const MAX_SETTINGS_BYTES = 256 * 1024;
const MAX_SETTINGS_FILES = 200;
const MAX_BESIDE_ENTRIES = 4000;

export async function readBeside(folder: string, pause: Pause = pacer()): Promise<ReferenceSource> {
  const gathered: Gathered = { lines: [], complete: true };
  let files = 0;
  for (const at of new Set([folder, dirname(folder)])) {
    const listing = entriesOf(at, MAX_BESIDE_ENTRIES);
    if (listing === null || listing.cut) gathered.complete = false;
    for (const entry of listing?.entries ?? []) {
      await pause();
      const full = join(at, entry.name);
      if (entry.isSymbolicLink()) {
        // A link such as "current" says which version is in use.
        try {
          gathered.lines.push(readlinkSync(full));
        } catch {
          gathered.complete = false;
        }
      } else if (entry.isFile() && SETTINGS_FILE.test(entry.name)) {
        files += 1;
        if (files > MAX_SETTINGS_FILES) {
          gathered.complete = false;
          break;
        }
        const data = readSmall(full, MAX_SETTINGS_BYTES);
        if (data === null) gathered.complete = false;
        else if (data !== 'large') gathered.lines.push(data.toString('utf8'), data.toString('utf16le'));
      }
    }
  }
  return source('settings file beside it', gathered, false);
}

export interface ReferenceEnv {
  appData: string;
  programData: string;
  userProfile: string;
  windowsDir: string;
}

function shortcutFolders(env: ReferenceEnv, desktops: readonly string[]): Array<{ path: string; depth: number }> {
  const menu = (base: string): string => join(base, 'Microsoft', 'Windows', 'Start Menu');
  const folders: Array<{ path: string; depth: number }> = [];
  if (env.appData) {
    folders.push({ path: menu(env.appData), depth: 5 });
    // The pinned items of the taskbar and the Start menu.
    folders.push({ path: join(env.appData, 'Microsoft', 'Internet Explorer', 'Quick Launch'), depth: 3 });
  }
  if (env.programData) folders.push({ path: menu(env.programData), depth: 5 });
  // Startup shortcuts that were turned off in Dust.
  if (env.appData) folders.push({ path: join(env.appData, 'Dust', 'startup-disabled'), depth: 1 });
  const own = env.userProfile
    ? [join(env.userProfile, 'Desktop'), join(dirname(env.userProfile), 'Public', 'Desktop')]
    : [];
  for (const path of new Set([...own, ...desktops])) folders.push({ path, depth: 2 });
  return folders;
}

function windowsShortPath(path: string): string | null {
  if (process.platform !== 'win32') return null;
  try {
    const get = koffi
      .load('kernel32.dll')
      .func('uint32 __stdcall GetShortPathNameW(const char16_t *long, _Out_ void *short, uint32 size)') as (
      long: string,
      short: Buffer,
      size: number,
    ) => number;
    const target = Buffer.alloc(2048);
    const length = get(path, target, 1024);
    return length > 0 && length < 1024 ? target.toString('utf16le', 0, length * 2) : null;
  } catch {
    return null;
  }
}

export function createReferenceReader(env: ReferenceEnv, desktops: readonly string[] = []): ReferenceReader {
  const pause = pacer();
  return {
    async machine() {
      const tasks = env.windowsDir ? await readTasks(join(env.windowsDir, 'System32', 'Tasks'), pause) : null;
      const sources = [
        await running(),
        ...(await registrySources(pause)),
        await readShortcuts(shortcutFolders(env, desktops), pause),
      ];
      return tasks === null ? sources : [...sources, tasks];
    },
    registered: async () => [await registeredFiles(pause)],
    beside: (folder) => readBeside(folder, pause),
    shortPath: windowsShortPath,
  };
}
