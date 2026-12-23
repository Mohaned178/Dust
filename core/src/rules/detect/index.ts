import { basename, dirname, join } from 'node:path';
import type { TreeNode } from '../../model/tree';
import { matchInstalledApp } from '../../system/installed-apps';
import { personalFolders } from '../../system/known-folders';
import { createReferenceReader } from '../../system/references';
import type { ReferenceReader } from '../../system/references';
import type { MatchAbout } from '../about';
import type { CacheFinding } from '../findings';
import { createManagedCheck, projectFolders } from '../managed';
import { isNeverOffered } from '../never-offer';
import type { RuleEnv } from '../paths';
import type { CategoryId, RuleContext, RuleMatch } from '../types';
import {
  crashFolder,
  hashedStore,
  installerFolder,
  isDumpFile,
  logFolder,
  namedCache,
  shaderCache,
  taggedCache,
  tempFolder,
  webCache,
  whyNot,
} from './layouts';
import type { Verdict } from './layouts';
import { Look, sample } from './look';
import { createPlaces, placeOf } from './places';
import type { Place } from './places';
import { extensionOf, isKeptFolder, signInHeader, signInName, splitWords } from './signs';
import { findSuperseded } from './superseded';

// Finds what can be removed by what it is, not by which program made it. Nothing here may name a program: the test
// "names no program" checks that. The scan gives cheap candidates; each is then looked at on the disk, within limits.

export const DETECTED_RULES = {
  cache: { id: 'detected-caches', category: 'app-caches', title: 'Caches' },
  crash: { id: 'detected-crashes', category: 'logs', title: 'Crash files' },
  log: { id: 'detected-logs', category: 'logs', title: 'Log files' },
  installer: { id: 'detected-leftovers', category: 'temp', title: 'Leftover files' },
} as const satisfies Record<Verdict['kind'], { id: string; category: CategoryId; title: string }>;

const MB = 1024 * 1024;
const DAY_MS = 24 * 60 * 60 * 1000;
const WEEK_MS = 7 * DAY_MS;
/** Smaller finds only make the list longer. */
const MIN_BYTES = MB;
const MIN_FILE_BYTES = 10 * MB;
const MIN_INSTALLER_BYTES = 5 * MB;
const MAX_FINDINGS = 100;
/** How long to work before letting the window respond. */
const SLICE_MS = 20;

export interface DetectOptions {
  /** Paths other rules already match. Nothing in or around them is offered a second time. */
  taken?: readonly string[];
  now?: () => number;
  minBytes?: number;
  minFileBytes?: number;
  personalFolders?: readonly string[];
  /** Called for each match as it is found. Must be cheap. */
  onMatch?: (match: DetectedMatch) => void;
  /** Where to look up what still uses an older version of a program. */
  references?: ReferenceReader;
  /** Told why a folder with a newer version beside it is not listed. */
  onVersionSkipped?: (path: string, reason: string) => void;
}

export type DetectedMatch = RuleMatch & { ruleId: string; category: CategoryId };

export interface DetectResult {
  matches: DetectedMatch[];
  /** Shown as information. Never offered for cleaning. */
  findings: CacheFinding[];
}

const isCacheName = (name: string): boolean =>
  /(?<!geo)cache/i.test(name) && !/^((local|no)[ _-]?cache|__.*)$/i.test(name);
const isShaderName = (name: string): boolean => /shader|(dx|gl|d3ds?|vk|vulkan|pipeline)[ _-]?cache/i.test(name);
const isCrashName = (name: string): boolean =>
  /(^|[^a-z])(crash|crashes|crash ?dumps?|crash ?reports?|dumps?|mini ?dumps?|reports)($|[^a-z])/i.test(
    splitWords(name),
  );
const isLogName = (name: string): boolean => /(^|[^a-z])(logs?|log ?files)($|[^a-z])/i.test(splitWords(name));
const isTempName = (name: string): boolean => /^(temp|tmp|temporary( files)?)$/i.test(name);

interface Step {
  node: TreeNode;
  name: string;
  place: Place;
  inProject: boolean;
  /** The folder it is in is called a cache, but could not be offered as a whole. */
  inCache: boolean;
}

export async function detectRemovable(
  ctx: RuleContext,
  env: RuleEnv,
  options: DetectOptions = {},
): Promise<DetectResult> {
  const now = (options.now ?? Date.now)();
  const minBytes = options.minBytes ?? MIN_BYTES;
  const minFileBytes = options.minFileBytes ?? MIN_FILE_BYTES;
  const look = new Look(ctx.probe, ctx.tree);
  const places = createPlaces(ctx, env, options.personalFolders);
  const taken = new Set((options.taken ?? []).map((path) => path.toLowerCase()));
  const holdsTaken = parentsOf(taken);
  const managed = createManagedCheck(ctx.markers);
  const projects = new Set(
    projectFolders(ctx.markers)
      // A stray package.json in the user profile does not make everything in it a project.
      .filter((path) => !places.holdsData(path))
      .map((path) => path.toLowerCase()),
  );
  const tagged = new Set(
    ctx.markers.filter((marker) => marker.kind === 'cachedir-tag').map((marker) => dirname(marker.path).toLowerCase()),
  );
  const apps = ctx.installs?.trusted ? ctx.installs.apps : null;
  const uninstallers = (apps ?? [])
    .map((app) => `${app.uninstallString}\n${app.quietUninstallString}\n${app.displayIcon}`.toLowerCase())
    .join('\n');

  const matches: DetectedMatch[] = [];
  const findings: CacheFinding[] = [];
  const closed: string[] = [];

  const offer = (
    path: string,
    bytes: number,
    verdict: Verdict,
    facts: Omit<MatchAbout, 'kind'>,
    place = path,
  ): void => {
    if (managed.isManaged(path) || managed.holdsManaged(path)) return;
    const rule = DETECTED_RULES[verdict.kind];
    const match: DetectedMatch = {
      ruleId: rule.id,
      category: rule.category,
      path,
      bytes,
      grade: verdict.grade,
      recovery: { kind: 'junk', reason: verdict.back },
      evidence: `${verdict.what} in ${places.label(place)}. ${verdict.because}`,
      about: { kind: verdict.about, ...facts },
      origin: 'detected',
    };
    matches.push(match);
    options.onMatch?.(match);
  };

  const inform = (path: string, bytes: number, reason: string): void => {
    const owner = ownerFolder(path, env);
    const gone = owner !== null && apps !== null && matchInstalledApp(owner, apps) === null;
    findings.push({
      path,
      bytes,
      kind: gone ? 'app-leftover' : 'unrecognized',
      grade: 'review',
      label: owner ?? basename(path),
      reason: gone ? `${reason} No installed program is called "${owner}".` : reason,
    });
  };

  const judge = (step: Step): Verdict | null => {
    const { node, name, place, inProject, inCache } = step;
    const path = node.path;
    const named = isCacheName(name);
    // Build output and environments of a project carry the same mark, so there the name must agree.
    if (tagged.has(path.toLowerCase()) && (named || (place === 'data' && !inProject))) {
      const verdict = taggedCache(look, path);
      if (verdict !== null) return verdict;
    }
    if (inProject) return null;
    // Structure counts everywhere. A folder without a telling name is only looked at when it can be a whole cache.
    const leaf = node.children.length === 0 && node.fileCount >= 3;
    const layout =
      named || isShaderName(name) || leaf || node.children.some((child) => /\\(index-dir|entries)$/i.test(child));
    if (layout) {
      const verdict = webCache(look, path, named) ?? (named || isShaderName(name) ? shaderCache(look, path) : null);
      if (verdict !== null) return verdict;
    }
    if (place !== 'data') return named ? hashedStore(look, path, false) : null;
    if (isCrashName(name)) {
      const verdict = crashFolder(look, path, now - node.newestMtimeMs >= WEEK_MS);
      if (verdict !== null) return verdict;
    }
    if (named || inCache) {
      const verdict = hashedStore(look, path) ?? (named ? namedCache(look, path) : null);
      if (verdict !== null) return verdict;
    }
    if (isLogName(name)) return logFolder(look, path);
    if (isTempName(name)) return tempFolder(look, path);
    if (apps !== null && node.bytes >= Math.min(MIN_INSTALLER_BYTES, minBytes * 5) && node.fileCount <= 16) {
      if (!uninstallers.includes(`${path.toLowerCase()}\\`)) return installerFolder(look, path, now, WEEK_MS);
    }
    return null;
  };

  const start = findRoot(ctx);
  const stack: Step[] = [];
  if (start !== null) {
    stack.push({
      node: start,
      name: basename(start.path),
      place: placeOf(start.path, places),
      inProject: false,
      inCache: false,
    });
  }
  let slice = performance.now();
  while (stack.length > 0) {
    if (performance.now() - slice > SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      slice = performance.now();
    }
    const step = stack.pop()!;
    const { node, name, place } = step;
    const lower = node.path.toLowerCase();
    if (
      place === 'closed' ||
      managed.isManaged(node.path) ||
      taken.has(lower) ||
      (node !== start && isKeptFolder(name) && !places.holdsData(node.path)) ||
      isSiteStore(node)
    ) {
      closed.push(lower);
      continue;
    }
    if (node.complete && node.bytes < minBytes) continue;
    // Never offered or reported as a whole, but what is ordinary in it can still be found.
    const whole = !managed.holdsManaged(node.path);

    if (place === 'program') {
      if (whole && isCacheName(name) && node.bytes >= minFileBytes) {
        inform(node.path, node.bytes, 'A cache inside an installed program. Clear it from the program itself.');
        continue;
      }
    } else if (whole && node !== start && !holdsTaken.has(lower)) {
      const verdict = judge(step);
      if (verdict !== null && !isNeverOffered(node.path, env)) {
        offer(node.path, node.bytes, verdict, folderFacts(look, node, verdict));
        closed.push(lower);
        continue;
      }
      if (isCacheName(name) && place === 'data' && !step.inCache && node.bytes >= minFileBytes) {
        const reason = whyNot(look, node.path);
        if (reason !== null) inform(node.path, node.bytes, `Called a cache, but not offered: ${reason}.`);
      }
    }

    const inProject = step.inProject || projects.has(lower);
    for (const child of ctx.tree.children(node.path)) {
      const childName = basename(child.path);
      stack.push({
        node: child,
        name: childName,
        place: places.below(child.path, childName, place),
        inProject,
        inCache: node !== start && isCacheName(name),
      });
    }
  }

  const inside = (path: string, folders: ReadonlySet<string>): boolean => {
    for (let at = dirname(path); ; at = dirname(at)) {
      if (folders.has(at.toLowerCase())) return true;
      if (dirname(at) === at) return false;
    }
  };
  const shut = new Set(closed);
  for (const file of ctx.notableFiles ?? []) {
    if (file.size < minFileBytes || now - file.mtimeMs < WEEK_MS) continue;
    if (inside(file.path, shut) || taken.has(file.path.toLowerCase()) || managed.isManaged(file.path)) continue;
    const folder = dirname(file.path);
    const place = placeOf(folder, places);
    if (place === 'closed' || place === 'program' || isNeverOffered(file.path, env)) continue;
    const verdict = strayFile(
      look,
      file.path,
      place === 'data' || dirname(folder) === folder,
      inside(file.path, projects),
    );
    if (verdict === null) continue;
    // The size and time in a folder listing can be old while a program still writes to the file.
    const stat = look.probe.stat(file.path);
    if (stat === null || !stat.isFile() || now - stat.mtimeMs < WEEK_MS) continue;
    offer(file.path, stat.size, verdict, { files: 1, newestMs: stat.mtimeMs }, folder);
  }

  // Older versions of programs are only reported, so they join the findings and never the matches.
  const replaced = await findSuperseded(ctx, {
    now,
    minBytes: options.minBytes ?? MIN_BYTES,
    places,
    userProfile: env.userProfile,
    references:
      options.references ?? createReferenceReader(env, desktops(options.personalFolders ?? personalFolders())),
    excluded: (path) => taken.has(path.toLowerCase()) || isNeverOffered(path, env),
    onSkipped: options.onVersionSkipped,
  });

  // What was found inside a folder that is offered as a whole, or offered in part, needs no note of its own.
  const offered = matches.map((match) => match.path.toLowerCase());
  const notes = findings
    .filter((finding) => !offered.some((path) => path.startsWith(`${finding.path.toLowerCase()}\\`)))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, MAX_FINDINGS);
  const versions = new Set(replaced.map((finding) => finding.path.toLowerCase()));
  return {
    matches: matches.sort((a, b) => a.path.localeCompare(b.path)),
    // One note per folder; that it was replaced says more than any other.
    findings: [...notes.filter((finding) => !versions.has(finding.path.toLowerCase())), ...replaced],
  };
}

/** Where the Desktop really is, when it was moved. Other personal folders are not searched for shortcuts. */
function desktops(personal: readonly string[]): string[] {
  return personal.filter((path) => /\\desktop$/i.test(path));
}

/** The endings say nothing about a web cache or a file named by a hash, so those are not read for them. */
const PLAIN_NAMES = new Set(['logs', 'named-cache', 'named-temp', 'installer', 'crash-files', 'tagged-cache']);

function folderFacts(look: Look, node: TreeNode, verdict: Verdict): Omit<MatchAbout, 'kind'> {
  const types = PLAIN_NAMES.has(verdict.about) ? commonTypes(look, node.path) : [];
  return {
    files: node.fileCount,
    ...(node.newestMtimeMs > 0 ? { newestMs: node.newestMtimeMs } : {}),
    ...(types.length > 0 ? { types } : {}),
  };
}

/** The endings of at least a tenth of the files that were looked at, most common first. */
function commonTypes(look: Look, folder: string): string[] {
  const files = sample(look, folder)?.files ?? [];
  const counts = new Map<string, number>();
  for (const { name } of files) {
    const type = extensionOf(name);
    // Longer or numeric endings are parts of a name, like a version or a code.
    if (/^[a-z][a-z0-9]{0,8}$/.test(type)) counts.set(type, (counts.get(type) ?? 0) + 1);
  }
  return [...counts]
    .filter(([, count]) => count * 10 >= files.length)
    .sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
    .slice(0, 3)
    .map(([type]) => type);
}

/** One large file that is a crash dump, an old log or an unfinished temporary file. Always for review. */
function strayFile(look: Look, path: string, meant: boolean, inProject: boolean): Verdict | null {
  const extension = extensionOf(path);
  if (['dmp', 'mdmp', 'hdmp'].includes(extension)) {
    if (!isDumpFile(look, path)) return null;
    return {
      kind: 'crash',
      about: 'crash-files',
      grade: 'review',
      what: 'A crash file',
      because: 'Saved when a program crashed. Only needed to find the cause of that crash.',
      back: 'Nothing needs it. The program saves a new one if it crashes again',
    };
  }
  const name = basename(path);
  if (!meant || inProject || (extension !== 'log' && extension !== 'tmp' && extension !== 'temp')) return null;
  if (signInName(name) !== null || signInName(name.slice(0, -extension.length - 1)) !== null || name.startsWith('~'))
    return null;
  // A database keeps its newest data in files that end the same way.
  const beside = look.list(dirname(path));
  const store = /^(current|manifest-\d+|.*\.(db|edb|mdb|mdf|ldf|chk|jrs|ibd|sqlite\d?))$/i;
  if (beside === null || beside.cut || beside.files.some((other) => store.test(other))) return null;
  const header = look.header(path, 512);
  if (header === null || signInHeader(header) !== null) return null;
  if (extension === 'log') {
    if (header.includes(0) && !(header[0] === 0xff && header[1] === 0xfe)) return null;
    return {
      kind: 'log',
      about: 'large-log',
      grade: 'review',
      what: 'A large log file',
      because: 'Nothing was added for a week. Only needed to look into a problem.',
      back: 'The program starts a new log file. The old entries do not come back',
    };
  }
  return {
    kind: 'installer',
    about: 'large-temp',
    grade: 'review',
    what: 'A large temporary file',
    because: 'Nothing changed in it for a week. Dust cannot tell what is in it, so take a look first.',
    back: 'It does not come back. Programs make new temporary files when they need them',
  };
}

/** The storage folder of a web engine keeps one folder per site, with sign-ins and offline data. */
function isSiteStore(node: TreeNode): boolean {
  if (!/\\storage$/i.test(node.path)) return false;
  return node.children.some((child) => /\\(default|permanent|temporary)$/i.test(child));
}

function findRoot(ctx: RuleContext): TreeNode | null {
  return ctx.tree.get(ctx.root) ?? ctx.tree.get(ctx.root.replace(/[\\/]+$/, '')) ?? null;
}

function parentsOf(paths: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const path of paths) {
    for (let at = dirname(path); !out.has(at); at = dirname(at)) out.add(at);
  }
  return out;
}

/** The first folder below the place for programs' data: usually named after the program or its maker. */
function ownerFolder(path: string, env: RuleEnv): string | null {
  const low = env.userProfile ? join(env.userProfile, 'AppData', 'LocalLow') : '';
  for (const root of [env.localAppData, env.appData, low, env.programData]) {
    if (root.length > 0 && path.toLowerCase().startsWith(`${root.toLowerCase()}\\`)) {
      const name = path.slice(root.length + 1).split('\\')[0] ?? null;
      // Shared by all programs of one kind, so the name says nothing about one of them.
      return name === null || /^(packages|programs)$/i.test(name) ? null : name;
    }
  }
  return null;
}
