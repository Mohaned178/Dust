import type { AboutKind, ActionGrade, ContentKind, InspectCheck, MatchAbout } from '@dust/core';
import type { ItemOwner } from '../../../src/shared/ipc';
import { formatCount, formatDate } from './format';
import { leafOf } from './paths';

/** What an item is and what follows from cleaning it, in as few words as possible. The measured facts stand beside it. */
export interface Explanation {
  title: string;
  what: string;
  /** What happens after it is gone. */
  after: string;
  comesBack: 'Yes' | 'Probably' | 'No';
}

interface Names {
  /** Mid-sentence: "Discord", or "its program" when no installed program was found. */
  who: string;
  /** At the start of a sentence. */
  Who: string;
  /** The name of the folder or file itself. */
  name: string;
}

type Copy = Omit<Explanation, 'what' | 'after'> & Record<'what' | 'after', (names: Names) => string>;

/**
 * The words for every kind of item. Only say what the rules in core/src/rules really check, never call a review item
 * safe, and leave every number, date and file name to the facts.
 */
const COPY: Record<AboutKind, Copy> = {
  'web-data': {
    title: 'Web cache',
    what: ({ who }) => `Pages, images and scripts that ${who} saved to avoid downloading them twice.`,
    after: ({ Who }) => `${Who} downloads what it needs again. The first pages can load slower.`,
    comesBack: 'Yes',
  },
  'web-scripts': {
    title: 'Compiled scripts',
    what: ({ who }) => `Scripts that ${who} compiled in advance to start faster.`,
    after: () => 'Scripts are compiled again the first time they run.',
    comesBack: 'Yes',
  },
  graphics: {
    title: 'Graphics cache',
    what: () => 'Shaders compiled for this PC’s graphics card and driver.',
    after: () => 'Compiled again when an app or game needs them. Its first start can take longer or stutter.',
    comesBack: 'Yes',
  },
  'tagged-cache': {
    title: 'Declared cache',
    what: ({ who }) => `A folder that ${who} itself marked as a cache.`,
    after: () => 'Downloaded or built again by the next task that needs it.',
    comesBack: 'Yes',
  },
  downloads: {
    title: 'Download cache',
    what: ({ who }) => `Packages and results that ${who} already used once and kept for next time.`,
    after: () => 'Downloaded or built again when needed. That takes time and can need the internet.',
    comesBack: 'Yes',
  },
  'downloads-personal': {
    title: 'Stored media and records',
    what: ({ who }) => `Files that ${who} keeps under a code instead of a name. Some are media, documents or records.`,
    after: ({ who }) => `Only comes back if ${who} can load it from the internet again. Media sent to you may not.`,
    comesBack: 'Probably',
  },
  'downloads-place': {
    title: 'Download cache',
    what: () => 'Packages and results kept for next time, in a folder outside the usual places for program data.',
    after: () => 'Downloaded again by the program that uses it. Without internet, that program may stop working.',
    comesBack: 'Probably',
  },
  'named-cache': {
    title: 'Cache folder',
    what: ({ name, who }) => `The folder “${name}” of ${who}. It is probably a cache, but only its name says so.`,
    after: ({ who }) => `Most caches are built again. Anything ${who} keeps only here is lost.`,
    comesBack: 'Probably',
  },
  thumbnails: {
    title: 'Thumbnail cache',
    what: () => 'Previews of pictures, videos and documents that File Explorer made. The originals are not in it.',
    after: () => 'Windows makes previews again as you open folders.',
    comesBack: 'Yes',
  },
  icons: {
    title: 'Icon cache',
    what: () => 'Copies of app and file icons. Every icon is still in its own program.',
    after: () => 'Windows collects the icons again. Some can look blank for a moment.',
    comesBack: 'Yes',
  },
  temp: {
    title: 'Temporary files',
    what: () => 'The folder that Windows gives programs and installers for files they need only while they work.',
    after: () => 'Nothing recreates these files. Something you saved in this folder yourself would be lost.',
    comesBack: 'No',
  },
  'named-temp': {
    title: 'Temporary files',
    what: ({ name, who }) => `The folder “${name}” of ${who}. Only its name says that the files are temporary.`,
    after: ({ who }) =>
      `${who === 'its program' ? 'The program' : who} makes new files when it needs them. Close it first.`,
    comesBack: 'No',
  },
  'large-temp': {
    title: 'Large temporary file',
    what: ({ name }) => `“${name}” ends like a temporary file. Dust does not know what is in it.`,
    after: () => 'An interrupted download or repair that needs it has to start again.',
    comesBack: 'No',
  },
  installer: {
    title: 'Used installer',
    what: ({ who }) => `A setup file that ${who} downloaded. The folder holds only that and notes about it.`,
    after: () => 'The installed program stays as it is. Its next update downloads a new installer.',
    comesBack: 'Probably',
  },
  'crash-files': {
    title: 'Crash dumps',
    what: ({ who }) =>
      `Parts of the memory of ${who} at the moment it crashed. This can include some of what was open.`,
    after: () => 'These crashes can no longer be reported or investigated. Nothing else needs the files.',
    comesBack: 'No',
  },
  'app-crashes': {
    title: 'App crash dumps',
    what: () =>
      'Parts of the memory of apps at the moment they crashed, saved by Windows. This can include some of what was open.',
    after: () => 'These crashes can no longer be reported or investigated. Nothing else needs the files.',
    comesBack: 'No',
  },
  'system-crash': {
    title: 'Windows crash dump',
    what: () => 'What Windows had in memory when the PC stopped with a blue or black screen.',
    after: () => 'The cause of these crashes is harder to find. Keep them if the PC still crashes.',
    comesBack: 'No',
  },
  'error-reports': {
    title: 'Error reports',
    what: () => 'Reports that Windows wrote about programs that stopped or failed.',
    after: () => 'Reports that were not sent yet will not be sent. Nothing else needs them.',
    comesBack: 'No',
  },
  logs: {
    title: 'Log files',
    what: ({ who }) => `Records that ${who} writes about its own work.`,
    after: () => 'New logs are started. A history that the program shows from these files gets shorter.',
    comesBack: 'No',
  },
  'large-log': {
    title: 'Large log file',
    what: ({ name }) => `“${name}” is a log that nothing has written to for at least a week.`,
    after: () => 'The program starts a new log if it still runs. The old entries are gone.',
    comesBack: 'No',
  },
  'setup-logs': {
    title: 'Windows setup logs',
    what: () => 'Records that Windows wrote while it installed or updated itself.',
    after: () => 'A problem with an earlier update is harder to look into. The logs of the last 7 days stay.',
    comesBack: 'No',
  },
  'large-file': {
    title: 'Large file',
    what: () => 'One of your own files. It is listed for its size, not because it is unnecessary.',
    after: () => 'It is gone, unless you have a copy somewhere else.',
    comesBack: 'No',
  },
  'recycle-bin': {
    title: 'Recycle Bin',
    what: () => 'Files and folders that you deleted. They take up space until the Recycle Bin is emptied.',
    after: () => 'They cannot be restored any more, not by Windows and not by Dust.',
    comesBack: 'No',
  },
  'node-modules': {
    title: 'Project packages',
    what: () => 'Packages that a software project installed. Your own source code is not in this folder.',
    after: () => 'The project does not run until its packages are installed again. That needs the internet.',
    comesBack: 'Yes',
  },
};

/** For a saved scan of an older Dust that did not keep what it found, and for a kind this version does not know. */
const UNKNOWN: Explanation = {
  title: 'Item from an older scan',
  what: 'The saved scan does not say what this is. Scan again to see it.',
  after: 'Unknown until the next scan.',
  comesBack: 'Probably',
};

export interface ExplainInput {
  path: string;
  about?: MatchAbout;
  grade: ActionGrade;
  owner?: ItemOwner;
  /** Known in the plan: whether a command brings it back. */
  recovery?: { kind: 'regenerate' | 'junk'; text: string };
}

/** Rust, .NET, Java and Python folders come from the same rule as node_modules, but are not all packages. */
export function isBuildFolder(path: string): boolean {
  return leafOf(path).toLowerCase() !== 'node_modules';
}

const BUILD_FOLDER = {
  title: 'Project build folder',
  what: 'Files that building or setting up a software project made.',
  after: 'The project has to be built or set up again. That can take a while and may need the internet.',
};

export function explain({ path, about, grade, owner, recovery }: ExplainInput): Explanation {
  if (about === undefined || !Object.hasOwn(COPY, about.kind)) return UNKNOWN;
  const copy = COPY[about.kind];
  const known = owner !== undefined && owner.kind !== 'folder';
  const names: Names = {
    who: known ? owner.name : 'its program',
    Who: known ? owner.name : 'The program',
    name: leafOf(path),
  };
  const text = { title: copy.title, what: copy.what(names), after: copy.after(names), comesBack: copy.comesBack };
  if (about.kind !== 'node-modules') return text;
  if (isBuildFolder(path)) {
    return { ...BUILD_FOLDER, comesBack: recovery?.kind === 'junk' ? 'No' : grade === 'safe' ? 'Yes' : 'Probably' };
  }
  if (recovery?.kind === 'junk') {
    return { ...text, comesBack: 'No', after: 'Dust found no list of packages, so they cannot be installed again.' };
  }
  return { ...text, comesBack: grade === 'safe' ? 'Yes' : 'Probably' };
}

/** Kinds that Dust knows only from a name are listed under that name. */
const LISTED_BY_NAME = new Set<AboutKind>(['named-cache', 'large-temp', 'large-log', 'large-file']);

/** The short name of an item in a list. */
export function itemTitle(path: string, about: MatchAbout | undefined): string {
  if (about === undefined || !Object.hasOwn(COPY, about.kind) || LISTED_BY_NAME.has(about.kind)) return leafOf(path);
  if (about.kind === 'node-modules' && isBuildFolder(path)) return BUILD_FOLDER.title;
  return COPY[about.kind].title;
}

/** Review items go to the holding area first. The Recycle Bin and files only an administrator can delete do not. */
export function canUndo({ about, grade }: Pick<ExplainInput, 'about' | 'grade'>): boolean {
  return grade === 'review' && about !== undefined && !['recycle-bin', 'system-crash'].includes(about.kind);
}

const files = (count: number): string => `${formatCount(count)} ${count === 1 ? 'file' : 'files'}`;

/** One finished check as a sentence. Says what was looked at and what was there. */
export function checkText(check: InspectCheck): string {
  switch (check.id) {
    case 'signature':
      switch (check.format) {
        case 'chromium-blocks':
          return 'The index file starts with C3 CA 03 C1, the mark of the Chromium disk cache';
        case 'chromium-entries':
          return 'The index file starts with 30 5C 72 A7, the mark of the Chromium simple cache';
        case 'hashed-entries':
          return 'It has the index and “entries” folder of the Firefox cache';
        case 'windows-images':
          return 'The file starts with CMMM, the mark of a Windows image cache';
      }
      break;
    case 'names':
      return 'Every file name follows that format, so nothing else is mixed in';
    case 'only-types':
      return `It holds only compiled shader files (${check.types.map((type) => `.${type}`).join(', ')})`;
    case 'cache-tag':
      return 'Its CACHEDIR.TAG file has the standard signature that marks a folder as a cache';
    case 'hashed-names':
      return `${files(check.looked)} checked, all stored by hash the way caches store them`;
    case 'dump-headers':
      return `${files(check.total)} checked, ${check.total === 1 ? 'it starts' : 'all start'} with a valid crash dump header`;
    case 'log-names':
      return `${formatCount(check.matching)} of ${files(check.looked)} checked are named as logs`;
    case 'windows-place':
      return 'This is the place that Windows itself uses for these files';
    case 'no-personal-files':
      return `${files(check.looked)} checked by name, with no documents, photos, databases, mail or keys among them`;
    case 'no-links':
      return check.ok
        ? 'It contains no links to other folders'
        : `It contains ${formatCount(check.links)} ${check.links === 1 ? 'link' : 'links'} to other places. Dust does not follow them`;
    case 'idle':
      return check.ok
        ? `Nothing in it changed since ${formatDate(check.newestMs)}`
        : `Last changed on ${formatDate(check.newestMs)}, so it may still be needed`;
    case 'age-limit':
      return `${formatCount(check.old)} of ${formatCount(check.old + check.recent)} entries are older than ${
        check.days === undefined ? '24 hours' : `${formatCount(check.days)} days`
      }. ${check.recent === 1 ? 'The newer one stays' : `The ${formatCount(check.recent)} newer ones stay`}`;
    case 'name-only':
      return 'Only the name says what it is. There is no format that Dust could verify';
    case 'your-file':
      return 'Dust cannot tell whether you still need it. Open its folder and look first';
    case 'personal-content':
      return 'Some of the files are pictures, music, documents or data records';
    case 'unusual-place':
      return 'It is not where programs normally keep a cache';
    case 'changed-since-scan':
      return 'The files no longer match what the scan found. Scan again before you clean this';
  }
}

export const CONTENT_NAMES: Record<ContentKind, string> = {
  images: 'Images',
  video: 'Video',
  audio: 'Audio',
  fonts: 'Fonts',
  packed: 'Compressed',
  programs: 'Program code',
  text: 'Text',
  other: 'Not recognised',
};

const CRASH_CODES: Record<string, string> = {
  '0xC0000005': 'Access violation',
  '0xC0000094': 'Division by zero',
  '0xC00000FD': 'Stack overflow',
  '0xC0000374': 'Heap corruption',
  '0xC0000409': 'Failed a security check',
  '0xC000001D': 'Illegal instruction',
  '0x80000003': 'Stopped at a breakpoint',
  '0xE0434352': 'Unhandled .NET error',
  '0xE06D7363': 'Unhandled C++ error',
};

/** "Access violation (0xC0000005)", or just the code when it is not a common one. */
export function crashCause(code: string | null): string | null {
  if (code === null) return null;
  const name = CRASH_CODES[code];
  return name === undefined ? `Code ${code}` : `${name} (${code})`;
}
