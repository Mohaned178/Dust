import { basename, dirname, join } from 'node:path';
import type { TreeNode } from '../../model/tree';
import { mentions, mentionsProgramIn, normalizeReference, pacer } from '../../system/references';
import type { ReferenceReader, ReferenceSource } from '../../system/references';
import type { CacheFinding } from '../findings';
import { createManagedCheck, projectFolders } from '../managed';
import type { RuleContext } from '../types';
import { Look } from './look';
import { placeOf } from './places';
import type { Place, Places } from './places';
import { extensionOf, isKeptFolder } from './signs';

// Program versions that a newer one replaced: folders next to each other that differ only in a version number. They are
// only ever reported. Many programs keep several versions on purpose, so one is listed only when nothing that could be
// read still points to it, and something does point to what replaced it.

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 30 * DAY_MS;
const MAX_LISTED = 50;
const SLICE_MS = 20;
/** Enough of the folders inside a version to find its program. */
const MAX_PROGRAM_FOLDERS = 16;

export interface VersionName {
  /** Before and after the number, lower case. Folders are versions of one thing only when both agree. */
  prefix: string;
  suffix: string;
  text: string;
  parts: number[];
}

/** A number of at least two parts. A single number is how copies and downloads are told apart, not versions. */
export function splitVersion(name: string): VersionName | null {
  const found = /^(.*?)(\d+(?:\.\d+)+)(.*)$/.exec(name);
  if (found === null) return null;
  const [, prefix = '', text = '', suffix = ''] = found;
  return { prefix: prefix.toLowerCase(), suffix: suffix.toLowerCase(), text, parts: text.split('.').map(Number) };
}

export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** At least half of the names directly inside are in both, once version numbers are left out of them. */
export function similarContents(a: readonly string[], b: readonly string[]): boolean {
  const plain = (names: readonly string[]): Set<string> =>
    new Set(names.map((name) => name.toLowerCase().replace(/\d+(\.\d+)+/g, '#')));
  const left = plain(a);
  const right = plain(b);
  const shared = [...left].filter((name) => right.has(name)).length;
  return shared > 0 && shared * 2 >= left.size + right.size - shared;
}

export interface SupersededOptions {
  now: number;
  minBytes: number;
  places: Places;
  userProfile: string;
  references: ReferenceReader;
  /** The path must be left alone: protected, or already offered by another rule. */
  excluded: (path: string) => boolean;
  /** Told why a folder with a newer version beside it is not listed. */
  onSkipped?: (path: string, reason: string) => void;
}

interface Version {
  node: TreeNode;
  name: VersionName;
}

interface Candidate {
  old: Version;
  /** Every newer version beside it, newest first. */
  newer: Version[];
  place: Place;
}

export async function findSuperseded(ctx: RuleContext, options: SupersededOptions): Promise<CacheFinding[]> {
  const look = new Look(ctx.probe, ctx.tree);
  const candidates: Candidate[] = [];
  const pause = pacer(SLICE_MS);
  for (const candidate of await versionedSiblings(ctx, options)) {
    await pause();
    const reason = whyKept(look, candidate, options);
    if (reason === null) candidates.push(candidate);
    else options.onSkipped?.(candidate.old.node.path, reason);
  }
  if (candidates.length === 0) return [];

  const machine = await options.references.machine();
  let registered: ReferenceSource[] | undefined;
  const beside = new Map<string, ReferenceSource>();
  const findings: CacheFinding[] = [];
  // Largest first, so that what is inside a listed folder is not listed again.
  candidates.sort((a, b) => b.old.node.bytes - a.old.node.bytes);
  for (const { old, newer } of candidates) {
    await pause();
    const path = old.node.path;
    if (findings.some((finding) => path.toLowerCase().startsWith(`${finding.path.toLowerCase()}\\`))) continue;
    const parent = dirname(path);
    let local = beside.get(parent);
    if (local === undefined) beside.set(parent, (local = await options.references.beside(parent)));
    let sources = [...machine, local];
    let reason = whyUsed(sources, old, newer, options.references);
    if (reason === null && options.references.registered) {
      // Slow to read, so last. It can only add a reason to keep the folder.
      registered ??= await options.references.registered();
      sources = [...machine, ...registered, local];
      reason = whyUsed(sources, old, newer, options.references);
    }
    if (reason !== null) {
      options.onSkipped?.(path, reason);
      continue;
    }
    findings.push(describe(old, newer[0]!, sources));
    if (findings.length === MAX_LISTED) break;
  }
  return findings.sort((a, b) => b.bytes - a.bytes);
}

/** Every folder that has a higher version of the same name beside it, in the places that are looked at. */
async function versionedSiblings(ctx: RuleContext, options: SupersededOptions): Promise<Candidate[]> {
  const { places } = options;
  const managed = createManagedCheck(ctx.markers);
  const projects = new Set(
    projectFolders(ctx.markers)
      .filter((path) => !places.holdsData(path))
      .map((path) => path.toLowerCase()),
  );
  const start = ctx.tree.get(ctx.root) ?? ctx.tree.get(ctx.root.replace(/[\\/]+$/, ''));
  if (start === undefined) return [];
  const out: Candidate[] = [];
  const stack: Array<{ node: TreeNode; place: Place }> = [{ node: start, place: placeOf(start.path, places) }];
  const pause = pacer(SLICE_MS);
  while (stack.length > 0) {
    await pause();
    const { node, place } = stack.pop()!;
    const groups = new Map<string, Array<Version & { place: Place }>>();
    for (const child of ctx.tree.children(node.path)) {
      const name = basename(child.path);
      const below = places.below(child.path, name, place);
      if (below === 'closed' || managed.isManaged(child.path) || projects.has(child.path.toLowerCase())) continue;
      if (isKeptFolder(name) && !places.holdsData(child.path)) continue;
      const version = splitVersion(name);
      // Nothing inside a folder this small is large enough to be listed.
      if (version === null && child.complete && child.bytes < options.minBytes) continue;
      stack.push({ node: child, place: below });
      if (version === null) continue;
      const key = `${version.prefix}\0${version.suffix}`;
      const group = groups.get(key);
      const entry = { node: child, name: version, place: below };
      if (group === undefined) groups.set(key, [entry]);
      else group.push(entry);
    }
    for (const group of groups.values()) {
      group.sort((a, b) => compareVersions(b.name.parts, a.name.parts));
      for (const old of group) {
        const newer = group.filter((other) => compareVersions(other.name.parts, old.name.parts) > 0);
        if (newer.length > 0 && !managed.holdsManaged(old.node.path)) out.push({ old, newer, place: old.place });
      }
    }
  }
  return out;
}

/** What can be said from the folders alone. */
function whyKept(look: Look, { old, newer, place }: Candidate, options: SupersededOptions): string | null {
  const { node } = old;
  const newest = newer[0]!.node;
  const profile = `${options.userProfile.toLowerCase()}\\`;
  if (
    place !== 'data' &&
    !(place === 'program' && options.userProfile && node.path.toLowerCase().startsWith(profile))
  ) {
    return 'it is not in a place for program data or a program installed for this user';
  }
  if (options.excluded(node.path)) return 'it is protected or already offered';
  if (node.bytes < options.minBytes) return 'it is too small';
  if (!node.complete || node.partial || node.errorCount > 0) return 'not all of it could be read';
  if (options.now - node.newestMtimeMs < RECENT_MS) return 'something in it changed in the last 30 days';
  if (!newest.complete || newest.partial || newest.bytes * 2 < node.bytes) {
    return `the newer ${basename(newest.path)} is much smaller or could not be read, so it may not be complete`;
  }
  const inside = look.list(node.path);
  const beside = look.list(newest.path);
  if (inside === null || beside === null) return 'its contents could not be listed';
  if (!similarContents([...inside.files, ...inside.folders], [...beside.files, ...beside.folders])) {
    return `what is in it differs from ${basename(newest.path)}`;
  }
  if (!hasProgram(look, node.path) || !hasProgram(look, newest.path)) return 'there is no program in it';
  return null;
}

/** A program file in the folder or one level below. */
function hasProgram(look: Look, folder: string): boolean {
  const isProgram = (name: string): boolean => ['exe', 'dll'].includes(extensionOf(name));
  const listing = look.list(folder);
  if (listing === null) return false;
  if (listing.files.some(isProgram)) return true;
  return listing.folders
    .slice(0, MAX_PROGRAM_FOLDERS)
    .some((name) => look.list(join(folder, name))?.files.some(isProgram) === true);
}

/** The last `count` parts of a path, so that a path written with a variable or a device name is still found. */
function tail(path: string, count: number): string {
  const parts = normalizeReference(path)
    .split('\\')
    .filter((part) => part.length > 0);
  return `\\${parts.slice(-count).join('\\')}`;
}

/** Why the references forbid listing the folder, or null when they allow it. */
function whyUsed(
  sources: readonly ReferenceSource[],
  old: Version,
  newer: readonly Version[],
  reader: ReferenceReader,
): string | null {
  const path = old.node.path;
  // Two parts to keep a folder, three to count something as using the newer one: a mistake must not list anything.
  const needles = [tail(path, 2)];
  const short = reader.shortPath?.(path);
  if (short && normalizeReference(short) !== normalizeReference(path)) needles.push(tail(short, 2));
  const leaf = basename(path).toLowerCase();
  const local = sources.at(-1)!;
  for (const source of sources) {
    if (needles.some((needle) => mentions(source.text, needle))) return `a ${source.name} points to it`;
    // Beside the folder its name alone is meant.
    if (source === local && mentions(source.text, leaf, true)) return `a ${source.name} names it`;
  }
  const unread = sources.find((source) => !source.complete);
  if (unread !== undefined) return `could not check: ${unread.name}`;

  const launcher = tail(dirname(path), 2);
  const used = sources.some(
    (source) =>
      newer.some(
        ({ node }) =>
          mentions(source.text, tail(node.path, 3)) ||
          (source === local && mentions(source.text, basename(node.path).toLowerCase(), true)),
      ) ||
      (source.starts && mentionsProgramIn(source.text, launcher)),
  );
  return used ? null : 'nothing refers to the newer version either, so all of them may be in use';
}

function describe(old: Version, newer: Version, sources: readonly ReferenceSource[]): CacheFinding {
  const { path, bytes, newestMtimeMs } = old.node;
  const names = sources.map((source) => source.name);
  const checked = `${names.slice(0, -1).join(', ')} or ${names.at(-1)!}`;
  const changed = new Date(newestMtimeMs).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  return {
    path,
    bytes,
    kind: 'old-version',
    grade: 'review',
    label: `${basename(dirname(path))} ${old.name.text}`,
    reason:
      `Version ${old.name.text} of what is in this folder, last changed on ${changed}. ` +
      `Version ${newer.name.text} lies next to it, and no ${checked} that Dust checked points to the old one. ` +
      'Dust does not delete it.',
  };
}
