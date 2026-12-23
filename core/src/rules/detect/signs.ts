/**
 * What people would miss, said as kinds of data. Everything in this file only stops an offer, and that is why file names
 * of tools may appear here. One of these signs is enough to leave a folder alone: missing some space is better than
 * offering something that cannot come back.
 */

const words = (list: string): string => `(^|[^a-z])(${list})($|[^a-z])`;

/** Folders that hold sign-ins, site data, saves, backups or originals. Nothing at or below them is ever looked at. */
const KEPT_FOLDERS = new Set([
  // Site and sign-in storage of web engines. Offline pages, drafts and accounts live here, partly in cache formats.
  'service worker',
  'cachestorage',
  'indexeddb',
  'local storage',
  'session storage',
  'localstorage',
  'webstorage',
  'file system',
  'databases',
  'blob_storage',
  'sessions',
  'sync data',
  'extensions',
  'local extension settings',
  'morgue',
  // Installed add-ons. Some programs run them straight from a folder called a cache.
  'plugins',
  'plug-ins',
  'addons',
  'add-ons',
  'mods',
  // Version control and installed packages.
  '.git',
  '.svn',
  '.hg',
  'node_modules',
  'site-packages',
  // Kept by Windows itself.
  '$recycle.bin',
  'system volume information',
]);

const KEPT_WORDS = new RegExp(
  words(
    'back-?ups?|saves?|save-?games?|saved-?games|mail|mailbox(es)?|vaults?|wallets?|key-?stores?|keys|credentials?|' +
      'sso|o?auth|identity|identities|tokens?|logins?|snapshots?|originals?|masters?|offline|drafts?|outbox|uploads?|unsynced|unsent|recovery|autosaves?|history',
  ),
  'i',
);

/** The names in "MediaCache" and "OfflineStore" are words too. */
export function splitWords(name: string): string {
  return name.replace(/([a-z\d])([A-Z])/g, '$1 $2').replace(/[_.]/g, ' ');
}

/** Parts of environments, installed tools and build output: programs run from the folder that holds one of these. */
const IN_USE = new Set(
  'pyvenv.cfg conda-meta scripts bin lib debug release .rustc_info.json .git node_modules'.split(' '),
);

export function isInUse(name: string): boolean {
  return IN_USE.has(name.toLowerCase());
}

export function isKeptFolder(name: string): boolean {
  return KEPT_FOLDERS.has(name.toLowerCase()) || KEPT_WORDS.test(splitWords(name));
}

const extensions = (list: string): Set<string> => new Set(list.split(' '));

const DOCUMENTS = extensions(
  'doc docx docm xls xlsx xlsm xlsb ppt pptx pps odt ods odp rtf pdf csv tex md epub mobi gpx kml kmz one onepkg vsd vsdx pub psd ai indd ' +
    'sketch fig xd dwg dxf blend max skp prproj aep als flp cpr logicx sav save slot',
);
const MEDIA = extensions(
  'jpg jpeg png gif webp bmp tif tiff heic heif avif raw cr2 cr3 nef arw dng orf raf mp4 mov mkv avi wmv m4v webm mp3 ' +
    'm4a flac wav ogg opus aac wma aif aiff m4b aax',
);
const DATABASES = extensions(
  'db db3 sqlite sqlite3 sqlitedb mdb accdb edb sdf ldb realm fdb ibd frm myd ndf mdf ldf nsf',
);
const MAIL = extensions('pst ost eml msg mbox dbx nst emlx olm');
const KEYS = extensions('kdbx kdb key pem pfx p12 ppk gpg asc jks keystore wallet crt cer ovpn agilekeychain');
const DISKS = extensions('vhd vhdx vmdk vdi qcow2 hdd vmem iso img wim esd dmg avhdx vmcx');
const SETTINGS = extensions('ini cfg conf config toml yaml yml plist reg');
const SOURCE = extensions(
  'c cc cpp cxx h hpp cs vb fs java kt scala py pyw rb php go rs swift ts tsx jsx vue sln csproj vcxproj ipynb sql r jl lua',
);
const PROGRAMS = extensions('exe dll sys msi msix ocx node pyd so jar asar bat cmd ps1 vbs com scr drv nupkg');
const BACKUPS = extensions('bak backup orig');

export type Sign =
  | 'documents'
  | 'pictures, video or music'
  | 'a database'
  | 'mail'
  | 'keys or passwords'
  | 'a disk image'
  | 'settings'
  | 'source code'
  | 'programs'
  | 'backups';

const BY_KIND: ReadonlyArray<[Sign, ReadonlySet<string>]> = [
  ['documents', DOCUMENTS],
  ['pictures, video or music', MEDIA],
  ['a database', DATABASES],
  ['mail', MAIL],
  ['keys or passwords', KEYS],
  ['a disk image', DISKS],
  ['settings', SETTINGS],
  ['source code', SOURCE],
  ['programs', PROGRAMS],
  ['backups', BACKUPS],
];

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot + 1).toLowerCase();
}

/** Files of a key-value database. Its "log" is where the newest data is, not a log. */
const STORE_FILES =
  /^(current|manifest-\d+|\d{4,}\.(log|ldb|sst)|.*\.(sqlite|db)-(wal|shm|journal)|.*\.(jrs|chk|jfm))$/i;
const SETTINGS_NAMES =
  /(^|[^a-z])(settings?|preferences|prefs|config|account|user|users|login|token|credentials?|profile|state|sessions?|cookies?)([^a-z]|$)/i;
const PROJECT_FILES =
  /^(package\.json|cargo\.toml|pyproject\.toml|go\.mod|pom\.xml|build\.gradle.*|makefile|cmakelists\.txt)$/i;

/** Why a file with this name should not be thrown away, or null when the name says nothing against it. */
export function signInName(name: string): Sign | null {
  if (STORE_FILES.test(name)) return 'a database';
  if (PROJECT_FILES.test(name)) return 'source code';
  const extension = extensionOf(name);
  for (const [sign, set] of BY_KIND) if (set.has(extension)) return sign;
  if (KEPT_WORDS.test(splitWords(name))) return 'backups';
  if (SETTINGS_NAMES.test(splitWords(name)) && (extension === '' || extension === 'json' || extension === 'dat')) {
    return 'settings';
  }
  return null;
}

/** The folder's name says it belongs to an account or to settings, whatever else it is called. */
export function isAccountName(name: string): boolean {
  return SETTINGS_NAMES.test(splitWords(name));
}

const SECRET = /"((access|refresh|id|session|auth)_?token|client_?secret|password|private_?key|credentials?)"\s*:/i;

/** The same question for the first bytes of a file, whatever it is called. */
export function signInHeader(header: Buffer): Sign | null {
  const text = header.toString('latin1');
  if (SECRET.test(text)) return 'keys or passwords';
  if (text.startsWith('SQLite format 3') || text.startsWith('\0\x01\0\0Standard ')) return 'a database';
  if (text.startsWith('%PDF') || text.startsWith('{\\rtf') || text.startsWith('\xd0\xcf\x11\xe0')) return 'documents';
  if (text.startsWith('!BDN')) return 'mail';
  if (text.startsWith('\x03\xd9\xa2\x9a') || text.startsWith('-----BEGIN')) return 'keys or passwords';
  if (text.startsWith('MZ')) return 'programs';
  if (text.startsWith('vhdxfile') || text.startsWith('KDMV') || text.startsWith('QFI\xfb')) return 'a disk image';
  if (
    ['\xff\xd8\xff', '\x89PNG', 'GIF8', 'OggS', 'fLaC', 'ID3', '\x1aE\xdf\xa3'].some((start) =>
      text.startsWith(start),
    ) ||
    text.slice(4, 8) === 'ftyp' ||
    (text.startsWith('RIFF') && /^(WEBP|WAVE|AVI )/.test(text.slice(8)))
  ) {
    return 'pictures, video or music';
  }
  return null;
}
