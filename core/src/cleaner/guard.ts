import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, parse, sep } from 'node:path';
import { personalFolders } from '../system/known-folders';
import { TEMP_KEEP_NEWER_THAN_MS } from './action';

export interface GuardEnvironment {
  systemRoot?: string;
  programFiles?: string[];
  programData?: string;
  userProfile?: string;
  localAppData?: string;
  /** Names under `userProfile` that are protected in their default place. */
  userFolders?: string[];
  /** Where the personal folders really are. Unset: Windows is asked. Added to the default places, never instead. */
  knownFolders?: readonly string[];
  /** More Temp folders, on top of the ones this process and Windows use. */
  tempRoots?: readonly string[];
  dustInstallPath?: string;
}

export interface GuardOptions extends GuardEnvironment {
  extraProtected?: string[];
}

export type GuardDenial =
  | 'volume-root'
  | 'protected-root'
  | 'protected-ancestor'
  | 'inside-protected'
  /** A Temp folder may only be cleaned with the age limit, which also keeps the folder itself. */
  | 'temp-without-limit';

export interface GuardResult {
  allowed: boolean;
  reason?: GuardDenial;
}

export const DEFAULT_USER_FOLDERS = ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos', 'OneDrive'];

function isVolumeRoot(path: string): boolean {
  return parse(path).root.toLowerCase() === path.toLowerCase();
}

/**
 * Personal folders that are a whole drive (Documents moved to D:\). Protecting everything on the drive would switch
 * Dust off for it: every row would be read-only and no cache could be cleaned. Leaving it out would let a plain delete
 * remove personal files. So it is kept out of the protected folders and handled in checkDeletable instead: the drive
 * itself is never deletable, and inside it only the exact places a clean-up rule names are.
 */
function personalVolumeRoots(env: GuardOptions): string[] {
  return (env.knownFolders ?? personalFolders()).map(canonicalizePath).filter(isVolumeRoot);
}

export function defaultProtectedPaths(env: GuardOptions = {}): string[] {
  const paths: string[] = [];
  const systemRoot = env.systemRoot ?? process.env.SystemRoot;
  if (systemRoot) paths.push(systemRoot);

  const programFiles =
    env.programFiles ??
    ([process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(
      (value): value is string => typeof value === 'string' && value.length > 0,
    ) as string[]);
  paths.push(...programFiles);

  const programData = env.programData ?? process.env.ProgramData;
  if (programData) paths.push(programData);

  const profile = env.userProfile ?? process.env.USERPROFILE;
  if (profile) {
    paths.push(profile);
    for (const folder of env.userFolders ?? DEFAULT_USER_FOLDERS) {
      paths.push(join(profile, folder));
    }
  }
  paths.push(...(env.knownFolders ?? personalFolders()).filter((path) => !isVolumeRoot(canonicalizePath(path))));

  if (env.dustInstallPath) paths.push(env.dustInstallPath);
  paths.push(...(env.extraProtected ?? []));

  return paths.map((path) => normalize(path)).filter((path) => path.length > 0);
}

export function canonicalizePath(target: string): string {
  const normalized = normalize(target);
  const root = parse(normalized).root;
  let end = normalized.length;
  while (end > root.length && (normalized[end - 1] === '/' || normalized[end - 1] === '\\')) {
    end -= 1;
  }
  return normalized.slice(0, end);
}

const SHORT_NAME = /~\d/;

/** The path, plus its long form when it contains an 8.3 short name (C:\Users\MOHANE~1), both as comparable keys. */
function comparableForms(path: string): string[] {
  const key = canonicalizePath(path).toLowerCase();
  if (!SHORT_NAME.test(key)) return [key];
  try {
    const long = canonicalizePath(realpathSync.native(path)).toLowerCase();
    return long === key ? [key] : [key, long];
  } catch {
    return [key];
  }
}

function under(path: string, parent: string): boolean {
  return path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

/** Every folder that is a Temp folder in use on this computer, as lower-case paths. */
export function tempRootKeys(options: GuardOptions = {}): string[] {
  const child = (parent: string | undefined, ...names: string[]): string => (parent ? join(parent, ...names) : '');
  const roots = [
    ...(options.tempRoots ?? []),
    process.env.TEMP ?? '',
    process.env.TMP ?? '',
    child(process.env.LOCALAPPDATA, 'Temp'),
    child(process.env.SystemRoot, 'Temp'),
    child(options.localAppData, 'Temp'),
    child(options.userProfile, 'AppData', 'Local', 'Temp'),
    child(options.systemRoot, 'Temp'),
  ].filter((path) => isAbsolute(path) && !isVolumeRoot(canonicalizePath(path)));
  return [...new Set(roots.flatMap(comparableForms))];
}

export interface CheckOptions extends GuardOptions {
  exemptExact?: string[];
  /** The age limit of the action this path is checked for. */
  keepNewerThanMs?: number;
}

export function checkDeletable(target: string, options: CheckOptions = {}): GuardResult {
  const forms = comparableForms(target);
  const exempt = (options.exemptExact ?? []).some((path) => canonicalizePath(path).toLowerCase() === forms[0]);
  const protectedPaths = defaultProtectedPaths(options).flatMap(comparableForms);
  const personalVolumes = personalVolumeRoots(options).map((path) => path.toLowerCase());
  const tempRoots = tempRootKeys(options);
  const limited = options.keepNewerThanMs !== undefined && options.keepNewerThanMs >= TEMP_KEEP_NEWER_THAN_MS;

  for (const candidate of forms) {
    const reason = denialFor(candidate);
    if (reason !== null) return { allowed: false, reason };
  }
  return { allowed: true };

  function denialFor(candidate: string): GuardDenial | null {
    if (isVolumeRoot(candidate)) return 'volume-root';
    if (protectedPaths.includes(candidate)) return 'protected-root';
    if (protectedPaths.some((path) => under(path, candidate))) return 'protected-ancestor';
    if (!exempt && [...protectedPaths, ...personalVolumes].some((path) => under(candidate, path))) {
      return 'inside-protected';
    }
    if (tempRoots.some((path) => under(path, candidate))) return 'protected-ancestor';
    if (tempRoots.includes(candidate) && !limited) return 'temp-without-limit';
    return null;
  }
}

/**
 * How far a folder can be trusted to be a Temp folder. `safe` is only for the places Windows itself uses: the user's
 * own Temp folder (or a numbered session folder in it) and the Windows folder's Temp. A custom Temp folder is `review`,
 * and only when it is named like one and is not a protected or personal folder, inside one, or a parent of one.
 * Null: not to be cleaned as Temp. Looks at the path only; links are checked where the disk is read.
 */
export function gradeTempLocation(path: string, options: GuardOptions = {}): 'safe' | 'review' | null {
  if (!/^[a-z]:[\\/]/i.test(path)) return null;
  const forms = comparableForms(path);
  const candidate = forms[forms.length - 1]!;
  if (isVolumeRoot(candidate)) return null;

  const tempIn = (parent: string | undefined): string[] =>
    parent && !isVolumeRoot(canonicalizePath(parent)) ? comparableForms(join(parent, 'Temp')) : [];
  if (tempIn(options.systemRoot ?? process.env.SystemRoot).includes(candidate)) return 'safe';

  const profile = options.userProfile ?? process.env.USERPROFILE;
  const profileKeys = profile ? comparableForms(profile) : [];
  const protectedPaths = defaultProtectedPaths(options).flatMap(comparableForms);
  if (protectedPaths.some((entry) => entry === candidate || under(entry, candidate))) return null;
  if (protectedPaths.some((entry) => !profileKeys.includes(entry) && under(candidate, entry))) return null;

  const localAppData =
    options.localAppData ??
    (options.userProfile ? join(options.userProfile, 'AppData', 'Local') : process.env.LOCALAPPDATA);
  const parent = dirname(candidate);
  const isSession = /^\d+$/.test(basename(candidate));
  if (tempIn(localAppData).some((entry) => entry === candidate || (isSession && entry === parent))) return 'safe';

  if (personalVolumeRoots(options).some((root) => under(candidate, root.toLowerCase()))) return null;
  return /^te?mp$/.test(basename(candidate)) ? 'review' : null;
}
