import { realpathSync } from 'node:fs';
import { isAbsolute, normalize, parse } from 'node:path';
import koffi from 'koffi';
import { machineFolders } from './machine-folders';

// Documents, Desktop and the other personal folders can be moved to another folder or drive. Windows knows where they
// really are; the defaults under the user profile are only a guess. This module never throws: when Windows cannot be
// asked it returns what it has, and the guard still protects the default places.

/** FOLDERID_* values of the personal folders Dust protects. */
const PERSONAL_FOLDER_IDS = [
  'FDD39AD0-238F-46AF-ADB4-6C85480369C7', // Documents
  'B4BFCC3A-DB2C-424C-B029-7FE99A87C641', // Desktop
  '374DE290-123F-4565-9164-39C4925E467B', // Downloads
  '33E28130-4E1E-4676-835A-98395C3BC3BB', // Pictures
  '4BD8D571-6D19-48D3-BE97-422220080E43', // Music
  '18989B1D-99B5-455B-841C-AB7C74E4DDFC', // Videos
  'A52BBA46-E9E1-435F-B3D9-28DAA648C0F6', // OneDrive
] as const;

const ONEDRIVE_VARIABLES = ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial'] as const;

/** Return the path without checking that it exists, so an unreachable network folder cannot cause a wait. */
const KF_FLAG_DONT_VERIFY = 0x4000;
/** The usual place of a folder, without asking where it was moved to. */
const KF_FLAG_DEFAULT_PATH = 0x400;

/** Starts with a drive or a network share. Only the start is checked: "%" is allowed in a folder's name. */
const FULL_PATH = /^(?:[A-Za-z]:\\|\\\\)/;

/** Folders can be moved while Dust is open, so the answer is asked again after a minute. */
const CACHE_TTL_MS = 60_000;

interface ShellApi {
  get: (id: Buffer, flags: number, token: null, out: unknown[]) => number;
  free: (pointer: unknown) => void;
}

let cachedApi: ShellApi | null = null;

function loadApi(): ShellApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    cachedApi = {
      get: koffi
        .load('shell32.dll')
        .func(
          'int32 __stdcall SHGetKnownFolderPath(const void *rfid, uint32 dwFlags, void *hToken, _Out_ void **ppszPath)',
        ) as ShellApi['get'],
      free: koffi.load('ole32.dll').func('void __stdcall CoTaskMemFree(void *pv)') as ShellApi['free'],
    };
  } catch {
    return null;
  }
  return cachedApi;
}

/** The in-memory layout of a GUID: the first three groups are little-endian. */
function guidBytes(id: string): Buffer {
  const bytes = Buffer.from(id.replaceAll('-', ''), 'hex');
  bytes.subarray(0, 4).reverse();
  bytes.subarray(4, 6).reverse();
  bytes.subarray(6, 8).reverse();
  return bytes;
}

function readFolder(id: string, flags: number): string | null {
  const api = loadApi();
  if (api === null) return null;
  const out: unknown[] = [null];
  try {
    const result = api.get(guidBytes(id), flags, null, out);
    if (result !== 0 || out[0] === null) return null;
    return koffi.decode(out[0], 'char16_t', -1) as string;
  } catch {
    return null;
  } finally {
    // Windows asks for the memory to be freed whether or not the call succeeded.
    if (out[0] !== null) {
      try {
        api.free(out[0]);
      } catch {
        /* nothing more can be done */
      }
    }
  }
}

// Windows builds some of these from the environment. With USERPROFILE set but empty it answers "\AppData\Local"; asked
// for the usual place it still gives the full path. A refused question is not asked a second way.
function askWindows(id: string): string | null {
  const path = readFolder(id, KF_FLAG_DONT_VERIFY);
  if (path === null || FULL_PATH.test(path)) return path;
  const usual = readFolder(id, KF_FLAG_DONT_VERIFY | KF_FLAG_DEFAULT_PATH);
  return usual !== null && FULL_PATH.test(usual) ? usual : null;
}

export interface KnownFolderDeps {
  /** Asks Windows for one folder; tests replace it. */
  lookup?: (id: string) => string | null;
  env?: NodeJS.ProcessEnv;
  /** The path behind links; null when it cannot be resolved. */
  resolveLinks?: (path: string) => string | null;
}

function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** Reads the real personal folder locations, without a cache. */
export function readPersonalFolders(deps: KnownFolderDeps = {}): string[] {
  const env = deps.env ?? process.env;
  const lookup = deps.lookup ?? askWindows;
  const resolveLinks = deps.resolveLinks ?? realPath;
  const systemDrive = parse(env.USERPROFILE ?? env.SystemRoot ?? '').root.toLowerCase();

  const reported: Array<string | null | undefined> = ONEDRIVE_VARIABLES.map((name) => env[name]);
  for (const id of PERSONAL_FOLDER_IDS) {
    try {
      reported.push(lookup(id));
    } catch {
      /* the default place stays protected */
    }
  }

  const folders = new Map<string, string>();
  const add = (path: string): void => {
    const normalized = normalize(path);
    folders.set(normalized.toLowerCase(), normalized);
  };
  for (const value of reported) {
    const path = value?.trim();
    if (path === undefined || path.length === 0 || !isAbsolute(path)) continue;
    add(path);
    // A folder moved with a junction is still reported in its old place. Only paths on the profile's own drive are
    // resolved: another drive may be a network share that takes long to answer.
    if (systemDrive !== '' && parse(path).root.toLowerCase() === systemDrive) {
      const target = resolveLinks(path);
      if (target !== null && isAbsolute(target)) add(target);
    }
  }
  return [...folders.values()];
}

let cached: { at: number; folders: readonly string[] } | null = null;

/** Where the user's personal folders and OneDrive really are. Cached for a minute; never throws. */
export function personalFolders(): readonly string[] {
  const now = Date.now();
  if (cached !== null && now >= cached.at && now - cached.at < CACHE_TTL_MS) return cached.folders;
  cached = { at: now, folders: readPersonalFolders() };
  return cached.folders;
}

/** Places of the user and the PC that are otherwise read from environment variables. */
export type WindowsPlace = 'localAppData' | 'appData' | 'userProfile' | 'windowsDir' | 'programData';

const USER_PLACE_IDS = {
  localAppData: 'F1B32785-6FBA-4FCF-9D55-7B8E7F157091',
  appData: '3EB685DB-65F9-4CF6-A03A-E3EF65729F3D',
  userProfile: '5E6C858F-0E22-4760-9AFE-EA3317B67173',
} as const;

const WINDOWS_ID = 'F38BF404-1D43-42F2-9305-67DE0B28FC23';

export interface PlaceDeps {
  lookup?: (id: string) => string | null;
  machine?: typeof machineFolders;
}

/** Asks Windows for each place once: these do not move while Dust runs, and a refusal would only be repeated. */
export function createPlaceLookup(deps: PlaceDeps = {}): (place: WindowsPlace) => string | null {
  const lookup = deps.lookup ?? askWindows;
  const machine = deps.machine ?? machineFolders;
  const answers = new Map<WindowsPlace, string | null>();
  return (place) => {
    let answer = answers.get(place);
    if (answer === undefined) {
      try {
        if (place === 'programData') answer = machine()?.programData ?? null;
        // machineFolders() gives nothing at all when one of its folders is missing, so Windows is asked directly then.
        else if (place === 'windowsDir') answer = machine()?.windowsDir ?? lookup(WINDOWS_ID);
        else answer = lookup(USER_PLACE_IDS[place]);
      } catch {
        answer = null;
      }
      answers.set(place, answer);
    }
    return answer;
  };
}

/** Null when Windows cannot be asked. */
export const windowsPlace = createPlaceLookup();
