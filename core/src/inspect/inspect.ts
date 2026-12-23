import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';
import { SETUP_LOGS_KEEP_NEWER_THAN_MS, TEMP_KEEP_NEWER_THAN_MS } from '../cleaner/action';
import type { AboutKind } from '../rules/about';
import {
  crashFolder,
  hashedStore,
  hasCacheTag,
  installerFolder,
  logFolder,
  namedCache,
  shaderCache,
  taggedCache,
  tempFolder,
  webCache,
} from '../rules/detect/layouts';
import { Look, sample, spread } from '../rules/detect/look';
import { extensionOf } from '../rules/detect/signs';
import type { RuleEnv } from '../rules/paths';
import { createNodeFsProbe } from '../rules/probe';
import type { FsProbe } from '../rules/types';
import { readFileVersionStrings } from '../system/file-version';
import {
  CONTENT_KINDS,
  contentKind,
  entryBodyOffset,
  readBlockCacheHeader,
  readDeletedRecord,
  readErrorReport,
  readMinidump,
  readSystemDump,
} from './formats';
import type { ContentKind, CrashFacts, DeletedFacts, ReportFacts } from './formats';

// Looks at one item on the disk at the moment somebody asks about it, and reports only what was read. The words are in
// the app. Nothing here decides what may be removed, and nothing is changed.

export interface FileFact {
  /** Path below the item. */
  name: string;
  bytes: number;
  modifiedMs: number;
}

export interface PartFact extends FileFact {
  folder: boolean;
  files: number;
}

/**
 * One thing that was checked, with what was found. `ok: false` is something the person should know, not an error.
 * The app has a sentence for every id.
 */
export type InspectCheck =
  | { id: 'signature'; ok: true; format: 'chromium-blocks' | 'chromium-entries' | 'hashed-entries' | 'windows-images' }
  | { id: 'names'; ok: true; total: number }
  | { id: 'only-types'; ok: true; types: string[] }
  | { id: 'cache-tag'; ok: true }
  | { id: 'hashed-names'; ok: true; looked: number }
  | { id: 'dump-headers'; ok: true; total: number }
  | { id: 'log-names'; ok: true; matching: number; looked: number }
  | { id: 'windows-place'; ok: true }
  | { id: 'no-personal-files'; ok: true; looked: number }
  | { id: 'no-links'; ok: boolean; links: number }
  | { id: 'idle'; ok: boolean; newestMs: number }
  /** `days`: unset for the 24 hours of Temp. */
  | { id: 'age-limit'; ok: true; old: number; recent: number; days?: number }
  | { id: 'your-file'; ok: false }
  | { id: 'name-only'; ok: false }
  | { id: 'personal-content'; ok: false }
  | { id: 'unusual-place'; ok: false }
  | { id: 'changed-since-scan'; ok: false };

export type InspectFormat =
  | { kind: 'web-cache'; engine: 'chromium' | 'firefox'; version?: string; entries: number; createdMs?: number }
  | { kind: 'crashes'; crashes: Array<CrashFacts & { file: string }>; total: number }
  | { kind: 'reports'; reports: ReportFacts[]; total: number }
  /** `orphans`: records of deleted items whose files are not there any more. */
  | { kind: 'deleted'; items: DeletedFacts[]; total: number; orphans: number }
  | { kind: 'installer'; file: string; product: string | null; version: string | null; company: string | null }
  | { kind: 'packages'; count: number; project: string | null; lockfile: string | null };

export interface ItemInspection {
  path: string;
  inspectedAt: number;
  /** False when there is nothing at the path any more, or it cannot be read. */
  readable: boolean;
  gone: boolean;
  files: number;
  folders: number;
  bytes: number;
  oldestMs: number | null;
  newestMs: number | null;
  /** False when there was more than could be read in the time. The counts are then only part of it. */
  complete: boolean;
  largest: FileFact[];
  /** What is directly in the folder, largest first. */
  parts: PartFact[];
  partsTotal: number;
  /** File endings by size, largest first. */
  types: Array<{ type: string; files: number; bytes: number }>;
  /** What the first bytes of some of the files say they are. Left out when that says nothing useful. */
  content?: { looked: number; kinds: Array<{ kind: ContentKind; files: number }> };
  format?: InspectFormat;
  checks: InspectCheck[];
  /** Data of the same program that lies next to the item and is not part of it. */
  beside?: { folder: string; names: string[] };
}

export interface InspectInput {
  path: string;
  kind?: AboutKind;
}

export interface InspectOptions {
  env: RuleEnv;
  now?: () => number;
  probe?: FsProbe;
  maxFiles?: number;
  maxMs?: number;
}

const MAX_FILES = 40_000;
const MAX_MS = 2_500;
const BATCH = 64;
const LISTED = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

interface Survey {
  files: number;
  folders: number;
  links: number;
  bytes: number;
  oldestMs: number;
  newestMs: number;
  complete: boolean;
  largest: FileFact[];
  parts: Map<string, PartFact & { touchedMs: number }>;
  types: Map<string, { files: number; bytes: number }>;
}

function keepLargest(list: FileFact[], file: FileFact): void {
  if (list.length >= LISTED && file.bytes <= list[list.length - 1]!.bytes) return;
  list.push(file);
  list.sort((a, b) => b.bytes - a.bytes);
  if (list.length > LISTED) list.pop();
}

/** Counts what is in the item, nearest folders first, and stops at the limits. Links are counted, never followed. */
async function survey(root: string, maxFiles: number, maxMs: number): Promise<Survey> {
  const out: Survey = {
    files: 0,
    folders: 0,
    links: 0,
    bytes: 0,
    oldestMs: Number.POSITIVE_INFINITY,
    newestMs: 0,
    complete: true,
    largest: [],
    parts: new Map(),
    types: new Map(),
  };
  const started = performance.now();
  const partOf = (name: string, folder: boolean) => {
    let part = out.parts.get(name);
    if (part === undefined) {
      part = { name, folder, files: 0, bytes: 0, modifiedMs: 0, touchedMs: 0 };
      out.parts.set(name, part);
    }
    return part;
  };
  const queue: string[] = [root];
  for (let head = 0; head < queue.length; head += 1) {
    if (out.files >= maxFiles || performance.now() - started > maxMs) {
      out.complete = false;
      break;
    }
    const folder = queue[head]!;
    let entries: Dirent[];
    try {
      entries = await readdir(folder, { withFileTypes: true });
    } catch {
      if (head === 0) throw new Error('unreadable');
      out.complete = false;
      continue;
    }
    const files: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) out.links += 1;
      else if (entry.isDirectory()) {
        out.folders += 1;
        queue.push(join(folder, entry.name));
        if (head === 0) partOf(entry.name, true);
      } else files.push(entry.name);
    }
    for (let at = 0; at < files.length; at += BATCH) {
      if (out.files >= maxFiles || performance.now() - started > maxMs) {
        out.complete = false;
        break;
      }
      const names = files.slice(at, at + BATCH);
      const stats = await Promise.all(names.map((name) => lstat(join(folder, name)).catch(() => null)));
      stats.forEach((stat, index) => {
        if (stat === null) return;
        const name = relative(root, join(folder, names[index]!));
        out.files += 1;
        out.bytes += stat.size;
        out.oldestMs = Math.min(out.oldestMs, stat.mtimeMs);
        out.newestMs = Math.max(out.newestMs, stat.mtimeMs);
        keepLargest(out.largest, { name, bytes: stat.size, modifiedMs: stat.mtimeMs });
        const top = name.split('\\')[0]!;
        const part = partOf(top, top !== name);
        part.files += 1;
        part.bytes += stat.size;
        part.modifiedMs = Math.max(part.modifiedMs, stat.mtimeMs);
        part.touchedMs = Math.max(part.touchedMs, stat.mtimeMs, stat.ctimeMs, stat.birthtimeMs);
        const ending = extensionOf(names[index]!);
        const type = /^[a-z][a-z0-9_-]{0,11}$/.test(ending) ? ending : '';
        const seen = out.types.get(type) ?? { files: 0, bytes: 0 };
        out.types.set(type, { files: seen.files + 1, bytes: seen.bytes + stat.size });
      });
    }
  }
  return out;
}

/** Runs `use` with a reader for parts of one file. Null when it cannot be opened, and for a file only in the cloud. */
function withFile<T>(path: string, use: (read: (offset: number, length: number) => Buffer | null) => T): T | null {
  let file: number | null = null;
  try {
    file = openSync(path, 'r');
    const { size, blocks } = fstatSync(file);
    if (size > 4096 && blocks === 0) return null;
    const handle = file;
    return use((offset, length) => {
      if (length <= 0 || offset < 0 || offset >= size) return null;
      const buffer = Buffer.alloc(Math.min(length, size - offset));
      return buffer.subarray(0, readSync(handle, buffer, 0, buffer.length, offset));
    });
  } catch {
    return null;
  } finally {
    if (file !== null) closeSync(file);
  }
}

/** The folder itself, or the caches directly in it when it only groups them. */
function cacheFolders(look: Look, path: string): string[] {
  const inside = look.list(path)?.folders ?? [];
  const isCache = (folder: string): boolean => look.has(folder, 'index') || look.hasFolder(folder, 'index-dir');
  return isCache(path) ? [path] : inside.map((name) => join(path, name)).filter(isCache);
}

function inspectWebCache(look: Look, path: string): { format: InspectFormat; checks: InspectCheck[] } | null {
  if (webCache(look, path, true) === null) return null;
  let entries = 0;
  let names = 0;
  let createdMs: number | undefined;
  let version: string | undefined;
  let format: 'chromium-blocks' | 'chromium-entries' | 'hashed-entries' = 'chromium-entries';
  for (const folder of cacheFolders(look, path)) {
    const files = look.list(folder)?.files ?? [];
    names += files.length;
    if (look.has(folder, 'data_0')) {
      format = 'chromium-blocks';
      const header = readBlockCacheHeader(look.header(join(folder, 'index'), 48) ?? Buffer.alloc(0));
      if (header === null) continue;
      entries += header.entries;
      version = header.version;
      if (header.createdMs !== null) createdMs = Math.min(createdMs ?? header.createdMs, header.createdMs);
    } else if (look.hasFolder(folder, 'entries')) {
      format = 'hashed-entries';
      const saved = look.list(join(folder, 'entries'))?.files.length ?? 0;
      names += saved;
      entries += saved;
    } else {
      entries += new Set(files.map((name) => /^([0-9a-f]{16})_/i.exec(name)?.[1]).filter(Boolean)).size;
    }
  }
  return {
    format: {
      kind: 'web-cache',
      engine: format === 'hashed-entries' ? 'firefox' : 'chromium',
      entries,
      ...(version === undefined ? {} : { version }),
      ...(createdMs === undefined ? {} : { createdMs }),
    },
    checks: [
      { id: 'signature', ok: true, format },
      { id: 'names', ok: true, total: names },
    ],
  };
}

/** Looks at the start of up to 120 files, taken evenly over the item. */
function contentOf(look: Look, path: string): ItemInspection['content'] {
  const files = (sample(look, path)?.files ?? []).filter(({ name }) => !/^(index|data_\d|.*_s|.*\.json)$/i.test(name));
  const counts = new Map<ContentKind, number>();
  let looked = 0;
  for (const { folder, name } of spread(files, 120)) {
    const kind = withFile(join(folder, name), (read) => {
      const start = read(0, 32);
      if (start === null) return null;
      const body = entryBodyOffset(start);
      const data = body === null ? start : read(body, 32);
      return data === null ? null : contentKind(data);
    });
    if (kind === null) continue;
    looked += 1;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const known = looked - (counts.get('other') ?? 0);
  if (looked < 3 || known === 0) return undefined;
  return {
    looked,
    kinds: CONTENT_KINDS.flatMap((kind) => (counts.has(kind) ? [{ kind, files: counts.get(kind)! }] : [])).sort(
      (a, b) => Number(a.kind === 'other') - Number(b.kind === 'other') || b.files - a.files,
    ),
  };
}

function inspectCrashes(look: Look, path: string, isFile: boolean): InspectFormat {
  const all = isFile
    ? [{ folder: dirname(path), name: basename(path) }]
    : (sample(look, path)?.files ?? []).filter(({ name }) => /\.(dmp|mdmp|hdmp)$/i.test(name));
  const newest = all
    .map((file) => ({ ...file, at: look.stat(join(file.folder, file.name))?.mtimeMs ?? 0 }))
    .sort((a, b) => b.at - a.at)
    .slice(0, LISTED);
  const crashes = newest.flatMap(({ folder, name, at }) => {
    const facts = withFile(join(folder, name), (read) => readMinidump(read) ?? readSystemDump(read(0, 0x1000)!));
    // Windows names its own crash files after the program: "name.exe.1234.dmp".
    const named = /^(.+\.exe)\.\d+\.dmp$/i.exec(name)?.[1] ?? null;
    return facts === null && named === null
      ? []
      : [
          {
            file: name,
            program: facts?.program ?? named,
            atMs: facts?.atMs ?? (at || null),
            code: facts?.code ?? null,
          },
        ];
  });
  return { kind: 'crashes', crashes, total: all.length };
}

function inspectReports(look: Look, path: string): InspectFormat {
  const all = (sample(look, path, 400)?.files ?? []).filter(({ name }) => /^report\.wer$/i.test(name));
  const reports = all
    .slice(0, 200)
    .flatMap(({ folder, name }) => {
      const facts = readErrorReport(look.header(join(folder, name), 16_384) ?? Buffer.alloc(0));
      return facts === null ? [] : [facts];
    })
    .sort((a, b) => (b.atMs ?? 0) - (a.atMs ?? 0));
  return { kind: 'reports', reports: reports.slice(0, LISTED), total: all.length };
}

function inspectRecycleBin(look: Look, path: string): { items: DeletedFacts[]; orphans: number } {
  const items: DeletedFacts[] = [];
  let orphans = 0;
  // Windows only lets everyone read their own folder in here.
  for (const user of look.list(path)?.folders ?? []) {
    const folder = join(path, user);
    const inside = look.list(folder);
    const present = new Set([...(inside?.files ?? []), ...(inside?.folders ?? [])].map((name) => name.toLowerCase()));
    for (const name of inside?.files ?? []) {
      if (!/^\$I/i.test(name)) continue;
      // "$Iabc" remembers the name and place, "$Rabc" is what was deleted. Without it there is only the record.
      if (!present.has(`$r${name.slice(2).toLowerCase()}`)) {
        orphans += 1;
        continue;
      }
      const record = readDeletedRecord(look.header(join(folder, name), 1200) ?? Buffer.alloc(0));
      if (record !== null) items.push(record);
    }
  }
  return { items: items.sort((a, b) => b.bytes - a.bytes), orphans };
}

function inspectInstaller(path: string, largest: readonly FileFact[], isFile: boolean): InspectFormat | undefined {
  const name = isFile ? basename(path) : largest.find((file) => /\.(exe|msi|msix)$/i.test(file.name))?.name;
  if (name === undefined) return undefined;
  const values = readFileVersionStrings(isFile ? path : join(path, name), [
    'ProductName',
    'ProductVersion',
    'CompanyName',
  ]);
  return { kind: 'installer', file: name, product: values[0]!, version: values[1]!, company: values[2]! };
}

function inspectPackages(look: Look, path: string): InspectFormat {
  const top = look.list(path)?.folders ?? [];
  const count = top
    .filter((name) => !name.startsWith('.'))
    .reduce((sum, name) => sum + (name.startsWith('@') ? (look.list(join(path, name))?.folders.length ?? 0) : 1), 0);
  const project = dirname(path);
  const beside = look.list(project)?.files ?? [];
  const lockfile = beside.find((name) =>
    /^(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/i.test(name),
  );
  return { kind: 'packages', count, project: basename(project), lockfile: lockfile ?? null };
}

/** Data people care about, as web engines and many programs name it. */
const BESIDE = [
  'Bookmarks',
  'History',
  'Login Data',
  'Cookies',
  'Network\\Cookies',
  'Web Data',
  'places.sqlite',
  'logins.json',
  'cookies.sqlite',
  'Preferences',
  'settings.json',
  'Local Storage',
  'IndexedDB',
  'Extensions',
];

function besideOf(look: Look, path: string, env: RuleEnv): ItemInspection['beside'] {
  const stops = new Set(
    [env.localAppData, env.appData, env.programData, env.userProfile].map((folder) => folder.toLowerCase()),
  );
  for (let at = dirname(path), up = 0; up < 4 && !stops.has(at.toLowerCase()) && dirname(at) !== at; up += 1) {
    // Some programs keep the cache of a profile in Local and the profile itself in Roaming.
    const local = env.localAppData.toLowerCase();
    const mirrored =
      env.appData.length > 0 && local.length > 0 && at.toLowerCase().startsWith(`${local}\\`)
        ? join(env.appData, at.slice(local.length + 1))
        : null;
    for (const folder of mirrored === null ? [at] : [at, mirrored]) {
      const names = BESIDE.filter((name) => look.has(folder, name)).map((name) => basename(name));
      // One of these alone can be anything; two are a profile.
      if (names.length >= 2) return { folder, names: [...new Set(names)] };
    }
    at = dirname(at);
  }
  return undefined;
}

function checksFor(
  kind: AboutKind | undefined,
  path: string,
  look: Look,
  found: Survey,
  now: number,
): { checks: InspectCheck[]; format?: InspectFormat } {
  const looked = (): number => sample(look, path, 96)?.files.length ?? 0;
  const changed: InspectCheck[] = [{ id: 'changed-since-scan', ok: false }];
  const idle: InspectCheck = { id: 'idle', ok: now - found.newestMs >= 7 * DAY_MS, newestMs: found.newestMs };
  switch (kind) {
    case 'web-data':
    case 'web-scripts':
    case 'graphics': {
      const web = inspectWebCache(look, path);
      if (web !== null) return web;
      if (kind !== 'graphics' || shaderCache(look, path) === null) return { checks: changed };
      return { checks: [{ id: 'only-types', ok: true, types: [...found.types.keys()].filter(Boolean) }] };
    }
    case 'tagged-cache':
      if (taggedCache(look, path) === null || !hasCacheTag(look, path)) return { checks: changed };
      return { checks: [{ id: 'cache-tag', ok: true }] };
    case 'downloads':
    case 'downloads-personal':
    case 'downloads-place': {
      const verdict = hashedStore(look, path);
      if (verdict === null) return { checks: changed };
      const checks: InspectCheck[] = [{ id: 'hashed-names', ok: true, looked: looked() }];
      if (verdict.about === 'downloads-personal') checks.push({ id: 'personal-content', ok: false });
      else checks.push({ id: 'no-personal-files', ok: true, looked: looked() });
      if (kind === 'downloads-place') checks.push({ id: 'unusual-place', ok: false });
      return { checks };
    }
    case 'named-cache':
    case 'named-temp':
      if ((kind === 'named-cache' ? namedCache : tempFolder)(look, path) === null) return { checks: changed };
      return {
        checks: [
          { id: 'no-personal-files', ok: true, looked: looked() },
          { id: 'name-only', ok: false },
        ],
      };
    case 'crash-files': {
      if (crashFolder(look, path, true) === null) return { checks: changed };
      const total = (sample(look, path)?.files ?? []).filter(({ name }) => /\.(dmp|mdmp|hdmp)$/i.test(name)).length;
      return { checks: [{ id: 'dump-headers', ok: true, total: Math.min(total, 8) }, idle] };
    }
    case 'logs': {
      if (logFolder(look, path) === null) return { checks: changed };
      const files = sample(look, path, 96)?.files ?? [];
      const matching = files.filter(({ name }) => /(\.(log|etl|trace)|log\.txt|log[\w-]*\.txt)/i.test(name)).length;
      return { checks: [{ id: 'log-names', ok: true, matching, looked: files.length }, idle] };
    }
    case 'installer':
      return { checks: installerFolder(look, path, now, 7 * DAY_MS) === null ? changed : [idle] };
    case 'temp': {
      const parts = [...found.parts.values()];
      const recent = parts.filter((part) => now - part.touchedMs < TEMP_KEEP_NEWER_THAN_MS).length;
      return {
        checks: [
          { id: 'windows-place', ok: true },
          { id: 'age-limit', ok: true, old: parts.length - recent, recent },
        ],
      };
    }
    case 'setup-logs': {
      const files = look.list(path)?.files ?? [];
      const matching = files.filter((name) => /\.(log|etl)$/i.test(name)).length;
      const parts = [...found.parts.values()];
      const recent = parts.filter((part) => now - part.touchedMs < SETUP_LOGS_KEEP_NEWER_THAN_MS).length;
      return {
        checks: [
          { id: 'windows-place', ok: true },
          { id: 'log-names', ok: true, matching, looked: files.length },
          { id: 'age-limit', ok: true, old: parts.length - recent, recent, days: 7 },
        ],
      };
    }
    case 'app-crashes':
    case 'system-crash':
      return { checks: [{ id: 'windows-place', ok: true }, idle] };
    case 'error-reports':
      return { checks: [{ id: 'windows-place', ok: true }] };
    default:
      return { checks: [] };
  }
}

export async function inspectItem(input: InspectInput, options: InspectOptions): Promise<ItemInspection> {
  const now = (options.now ?? Date.now)();
  const { path, kind } = input;
  const look = new Look(options.probe ?? createNodeFsProbe());
  const result: ItemInspection = {
    path,
    inspectedAt: now,
    readable: false,
    gone: false,
    files: 0,
    folders: 0,
    bytes: 0,
    oldestMs: null,
    newestMs: null,
    complete: false,
    largest: [],
    parts: [],
    partsTotal: 0,
    types: [],
    checks: [],
  };
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    result.gone = error.code === 'ENOENT';
    return null;
  });
  if (stat === null || stat.isSymbolicLink()) return result;

  if (kind === 'recycle-bin') {
    const { items, orphans } = inspectRecycleBin(look, path);
    const times = items.map((item) => item.deletedMs).filter((ms): ms is number => ms !== null);
    return {
      ...result,
      readable: true,
      complete: true,
      files: items.length,
      bytes: items.reduce((sum, item) => sum + item.bytes, 0),
      newestMs: times.length > 0 ? times.reduce((a, b) => Math.max(a, b)) : null,
      format: { kind: 'deleted', items: items.slice(0, LISTED), total: items.length, orphans },
      checks: [{ id: 'windows-place', ok: true }],
    };
  }

  if (stat.isFile()) {
    const facts = { name: basename(path), bytes: stat.size, modifiedMs: stat.mtimeMs };
    const idle: InspectCheck = { id: 'idle', ok: now - stat.mtimeMs >= 7 * DAY_MS, newestMs: stat.mtimeMs };
    const checks: InspectCheck[] = [];
    let format: InspectFormat | undefined;
    if (kind === 'thumbnails' || kind === 'icons') {
      checks.push({ id: 'windows-place', ok: true });
      if (look.header(path, 4)?.toString('latin1') === 'CMMM') {
        checks.push({ id: 'signature', ok: true, format: 'windows-images' });
      }
    } else if (kind === 'crash-files' || kind === 'system-crash') {
      format = inspectCrashes(look, path, true);
      if (kind === 'system-crash') checks.push({ id: 'windows-place', ok: true });
      else checks.push({ id: 'dump-headers', ok: true, total: 1 });
      checks.push(idle);
    } else {
      checks.push(idle);
      if (kind === 'large-temp') checks.push({ id: 'name-only', ok: false });
      if (kind === 'large-file') {
        checks.push({ id: 'your-file', ok: false });
        if (/\.(exe|msi|msix)$/i.test(path)) format = inspectInstaller(path, [], true);
      }
    }
    return {
      ...result,
      readable: true,
      complete: true,
      files: 1,
      bytes: stat.size,
      oldestMs: stat.mtimeMs,
      newestMs: stat.mtimeMs,
      largest: [facts],
      ...(format === undefined ? {} : { format }),
      checks,
    };
  }

  let found: Survey;
  try {
    found = await survey(path, options.maxFiles ?? MAX_FILES, options.maxMs ?? MAX_MS);
  } catch {
    return result;
  }
  const { checks, format: known } = checksFor(kind, path, look, found, now);
  let format = known;
  if (kind === 'crash-files' || kind === 'app-crashes' || kind === 'system-crash') {
    format = inspectCrashes(look, path, false);
  } else if (kind === 'error-reports') format = inspectReports(look, path);
  else if (kind === 'installer') format = inspectInstaller(path, found.largest, false);
  else if (kind === 'node-modules') format = inspectPackages(look, path);
  // Links are never followed when something is deleted, and this shows whether there are any.
  if (kind !== 'node-modules') checks.push({ id: 'no-links', ok: found.links === 0, links: found.links });

  const web =
    kind === 'web-data' || kind === 'downloads' || kind === 'downloads-personal' || kind === 'downloads-place';
  const content = web ? contentOf(look, path) : undefined;
  const beside = kind?.startsWith('web-') || kind === 'graphics' ? besideOf(look, path, options.env) : undefined;
  const parts = [...found.parts.values()].sort((a, b) => b.bytes - a.bytes);
  return {
    ...result,
    readable: true,
    complete: found.complete,
    files: found.files,
    folders: found.folders,
    bytes: found.bytes,
    oldestMs: found.files > 0 ? found.oldestMs : null,
    newestMs: found.files > 0 ? found.newestMs : null,
    largest: found.largest,
    parts: parts.slice(0, LISTED).map(({ touchedMs: _touched, ...part }) => part),
    partsTotal: parts.length,
    types: [...found.types]
      .map(([type, count]) => ({ type, ...count }))
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, LISTED),
    ...(content === undefined ? {} : { content }),
    ...(format === undefined ? {} : { format }),
    checks,
    ...(beside === undefined ? {} : { beside }),
  };
}
