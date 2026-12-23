import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectRemovable } from '../src/rules/detect';
import { readBeside, readShortcuts } from '../src/system/references';
import type { DetectedMatch } from '../src/rules/detect';
import type { RuleEnv } from '../src/rules/paths';
import { Fixture } from './fixtures';
import { makeInstalledApp } from './installed-app-fixtures';
import { hashName, layouts, profileEnv, put, scannedContext } from './rule-coverage-fixtures';

// Folders of real programs, as test data only. Dust's rules know none of these names; detection has to find or leave
// each one by what is in it.

const LOCAL = 'user/AppData/Local';
const ROAMING = 'user/AppData/Roaming';
const LOW = 'user/AppData/LocalLow';
const PNG = Buffer.from('89504e470d0a1a0a0000', 'hex');
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const SQLITE = Buffer.from('SQLite format 3\0');

type Make = (fixture: Fixture, rel: string) => void;
type Grade = 'safe' | 'review';

const one =
  (name: string, content: string | Buffer = 'x', ageDays = 0): Make =>
  (fixture, rel) =>
    void put(fixture, `${rel}/${name}`, content, ageDays);
const all =
  (...makes: Make[]): Make =>
  (fixture, rel) =>
    makes.forEach((make) => make(fixture, rel));
const store: Make = (fixture, rel) => layouts.hashedStore(fixture, rel);

/** What the retired rules for one program each offered, and the least grade that is expected now. */
const FIND: Array<[string, Grade, Make]> = [
  // Browsers and programs built on a web engine
  [`${LOCAL}/Google/Chrome/User Data/Default/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${LOCAL}/Google/Chrome/User Data/Default/Code Cache/js`, 'safe', layouts.entryCache],
  [`${LOCAL}/Google/Chrome/User Data/Default/GPUCache`, 'safe', layouts.blockCache],
  [`${LOCAL}/Microsoft/Edge/User Data/Profile 1/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${LOCAL}/BraveSoftware/Brave-Browser/User Data/Default/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${ROAMING}/Opera Software/Opera Stable/Default/GPUCache`, 'safe', layouts.blockCache],
  [`${LOCAL}/Mozilla/Firefox/Profiles/a.default/cache2`, 'safe', layouts.hashedEntries],
  [`${ROAMING}/discord/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${ROAMING}/Slack/Code Cache/js`, 'safe', layouts.entryCache],
  [`${ROAMING}/Code/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${LOCAL}/Steam/htmlcache/Default/Cache`, 'safe', layouts.blockCache],
  [`${LOCAL}/EpicGamesLauncher/Saved/webcache_4430/Code Cache/js`, 'safe', layouts.entryCache],
  [`${LOCAL}/Riot Games/Riot Client/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [`${LOCAL}/Battle.net/BrowserCaches/common/Cache`, 'safe', layouts.blockCache],
  [`${LOCAL}/Electronic Arts/EA Desktop/CEF/Cache/Cache_Data`, 'safe', layouts.blockCache],
  [
    `${LOCAL}/Packages/MSTeams_8wekyb3d8bbwe/LocalCache/Microsoft/MSTeams/EBWebView/W/Cache/Cache_Data`,
    'safe',
    layouts.blockCache,
  ],
  // Graphics
  [`${LOCAL}/NVIDIA/DXCache`, 'safe', one('a.nvph')],
  [`${LOW}/NVIDIA/PerDriverVersion/DXCache`, 'safe', one('a.nvph')],
  [`${LOCAL}/NVIDIA/GLCache`, 'safe', all(one('h/a.toc'), one('h/a.bin'))],
  [`${LOCAL}/AMD/DxcCache`, 'safe', one('a.parc')],
  [`${LOCAL}/D3DSCache`, 'safe', all(one('h/a.idx'), one('h/a.val'), one('h/a.lock'))],
  // Download stores of tools
  [
    `${LOCAL}/npm-cache/_cacache`,
    'safe',
    all(
      (fixture, rel) => layouts.hashedStore(fixture, `${rel}/content-v2/sha512`),
      (fixture, rel) => layouts.hashedStore(fixture, `${rel}/index-v5`),
    ),
  ],
  [`${LOCAL}/pip/cache`, 'safe', store],
  [`${LOCAL}/uv/cache`, 'safe', layouts.tagged],
  [`${LOCAL}/electron/Cache`, 'safe', one(`${hashName(4, 64)}/electron-v30.zip`, 'PK')],
  // Known by the name only
  [`${ROAMING}/Code/CachedExtensionVSIXs`, 'review', one('publisher.extension-1.0.0', 'PK')],
  [`${LOCAL}/Mozilla/Firefox/Profiles/a.default/startupCache`, 'review', one('startupCache.8.little', 'x')],
  [`${LOCAL}/NVIDIA Corporation/NVIDIA app/Logs`, 'review', one('app.log')],
  [`${LOCAL}/notion-updater`, 'review', all(one('installer.exe', 'MZ\x90\0'), one('pending/update-info.json', '{}'))],
];

/** Stores that the retired rules offered and detection leaves alone on purpose, each for a reason that is general. */
const LEFT: Array<[string, string, Make]> = [
  ['holds source code', `${LOCAL}/node-gyp/Cache/20.0.0`, one('include/node/node.h')],
  ['holds source code', `${LOCAL}/Yarn/Cache`, one('v6/npm-a-1.0.0/node_modules/a/index.js')],
  ['holds programs', `${LOCAL}/electron-builder/Cache`, one('nsis/nsis-3/makensis.exe', 'MZ')],
  ['holds programs', `${LOCAL}/ms-playwright/chromium-1`, one('chrome-win/chrome.exe', 'MZ')],
  ['named packages, some only here', 'user/.m2/repository', one('com/acme/lib/1.0/lib-1.0.jar', 'PK')],
  ['named packages, some only here', 'user/.nuget/packages', one('acme/1.0.0/acme.nupkg', 'PK')],
  [
    'named packages, some only here',
    'user/.gradle/caches',
    one('modules-2/files-2.1/com.acme/lib/1.0/ab/lib.jar', 'PK'),
  ],
  ['music by its format', `${LOCAL}/Spotify/Storage`, (fixture, rel) => layouts.hashedStore(fixture, rel, 'OggS')],
];

/** Never `safe`, and most of it never offered at all. */
const NEVER: Array<[string, string, Make]> = [
  // Profiles and sign-ins of web engines
  ['site data', `${LOCAL}/Google/Chrome/User Data/Default/IndexedDB/https_a_0.indexeddb.leveldb`, one('000003.log')],
  ['site data', `${LOCAL}/Google/Chrome/User Data/Default/Local Storage/leveldb`, one('000005.ldb')],
  ['offline sites', `${LOCAL}/Google/Chrome/User Data/Default/Service Worker/CacheStorage/ab/cd`, layouts.entryCache],
  ['offline sites', `${LOCAL}/Google/Chrome/User Data/Default/Service Worker/ScriptCache`, layouts.blockCache],
  ['sign-ins', `${LOCAL}/Google/Chrome/User Data/Default/Network`, one('Cookies', SQLITE)],
  ['add-ons', `${LOCAL}/Google/Chrome/User Data/Default/Extensions/abc/1.0/cache`, store],
  ['tabs', `${LOCAL}/Google/Chrome/User Data/Default/Sessions`, one('Session_1')],
  ['site data', `${ROAMING}/Mozilla/Firefox/Profiles/a/storage/default/https+++a.com/cache/morgue/1`, one('{a}.final')],
  ['site data', `${ROAMING}/Mozilla/Firefox/Profiles/a/storage/default/https+++a.com/cache`, store],
  ['sign-ins', `${ROAMING}/Mozilla/Firefox/Profiles/a`, one('key4.db', SQLITE)],
  // Mail, messages and files that wait to be sent
  ['mail', `${LOCAL}/Microsoft/Outlook`, one('me.ost', '!BDN')],
  ['mail', `${ROAMING}/Thunderbird/Profiles/a/ImapMail/host`, one('INBOX')],
  ['unsent files', `${LOCAL}/Microsoft/Office/16.0/OfficeFileCache/0`, one('CentralTable.accdb')],
  ['notes', `${LOCAL}/Microsoft/OneNote/16.0/cache`, one('00000001.bin')],
  ['cloud files', `${LOCAL}/Google/DriveFS/1/content_cache/d1/d2`, one('1024')],
  ['chat media', `${ROAMING}/Telegram Desktop/tdata/user_data/cache/0/AB`, one('0123456789AB')],
  ['chat logs', `${ROAMING}/.purple/logs/irc/me/friend`, one('2020-01-01.html')],
  ['chat logs', `${ROAMING}/mIRC/logs`, one('#channel.Network.log')],
  ['chat database', `${ROAMING}/Signal/sql`, one('db.sqlite', SQLITE)],
  // Databases under misleading names
  ['database', `${LOCAL}/Acme/cache`, one('cache.db', SQLITE)],
  ['database', `${LOCAL}/Acme/store/Cache`, one('entries', SQLITE)],
  ['database', `${LOCAL}/Microsoft/Windows/WebCache`, one('WebCacheV01.dat')],
  ['database log', `${LOCAL}/Acme/state/log`, all(one('000003.log'), one('CURRENT'), one('MANIFEST-000001'))],
  ['database log', 'ProgramData/MySQL/Data/logs', one('ib_logfile0')],
  ['database log', 'ProgramData/MSSQL/LOG', one('mastlog.ldf')],
  // Saves and games
  ['saves', `${LOCAL}/Shooter/Saved/SaveGames/cache`, one('slot1.sav')],
  ['saves', `${LOW}/Studio/Game/Saves/Cache`, store],
  ['saves', `${ROAMING}/.minecraft/saves/World/data/cache`, one('map_0.dat')],
  ['saves', 'Steam/userdata/1/730/remote/cache', store],
  ['games', 'SteamLibrary/steamapps/common/Game/Cache', store],
  ['mods', `${ROAMING}/Game/mods/cache`, store],
  // Pictures, music and video
  ['photo catalogue', 'user/Pictures/Lightroom/Previews.lrdata/cache', store],
  ['photo previews beside originals', 'Photos/2020/cache', (fixture, rel) => layouts.hashedStore(fixture, rel, JPEG)],
  ['received pictures', `${LOCAL}/Chat/cache`, (fixture, rel) => layouts.hashedStore(fixture, rel, PNG)],
  ['offline music', `${LOCAL}/Player/Offline/cache`, store],
  ['offline music', `${LOCAL}/Player/cache`, (fixture, rel) => layouts.hashedStore(fixture, rel, 'OggS')],
  ['video renders', 'user/Videos/Project/Cache', one('clip.cfa')],
  ['sound library', `${ROAMING}/Studio/Media Cache`, one('take 1.wav', 'RIFF')],
  // Passwords and keys
  ['vault', `${LOCAL}/1Password/vault/cache`, store],
  ['vault', `${ROAMING}/KeePass/cache`, one('mine.kdbx')],
  ['keys', 'user/.ssh/cache', store],
  ['wallet', `${ROAMING}/Bitcoin/wallets/cache`, store],
  ['sign-ins', `${LOCAL}/.IdentityService/cache`, one('msal.dat')],
  ['sign-ins', 'user/.aws/sso/cache', one(`${hashName(9)}.json`, '{"accessToken":"x"}')],
  // Disks of virtual machines and containers
  ['disk', `${LOCAL}/Docker/wsl/data/cache`, one('ext4.vhdx', 'vhdxfile')],
  ['disk', 'VMs/cache', one('disk.vmdk', 'KDMV')],
  ['disk', `${LOCAL}/Acme/vm/cache`, one('disk', 'KDMV')],
  ['disk', 'user/.android/avd/Pixel.avd/cache', one('cache.img')],
  // Source code, version control and projects' own data
  ['source', 'user/source/engine/cache', one('lru.c')],
  ['source', 'user/source/app/src/logs', one('logger.ts')],
  ['project data', 'user/source/app/cache', store],
  ['project data', 'user/source/app/data/cache', layouts.blockCache],
  ['history', 'user/source/engine/.git/objects', store],
  ['history', 'user/source/engine/.git/lfs/cache', store],
  ['history', 'user/.local/share/tool/snapshot/a/objects', store],
  ['editor history', `${ROAMING}/Code/User/History/abc`, one('x.ts')],
  ['editor history', `${ROAMING}/Code/Backups/cache`, store],
  // Installed tools and environments
  ['environment', 'user/work/.venv', all(layouts.tagged, one('pyvenv.cfg'))],
  ['installed tool', `${ROAMING}/uv/tools/fmt`, all(layouts.tagged, one('Scripts/fmt.exe', 'MZ'))],
  ['build output', 'user/source/engine/target', all(layouts.tagged, one('debug/engine.exe', 'MZ'))],
  ['models', 'user/.ollama/models/blobs/cache', store],
  ['plugins in use', 'user/.tool/plugins/cache', store],
  ['installers Windows needs', 'ProgramData/Package Cache/{a}', one('setup.exe', 'MZ')],
  ['installers Windows needs', 'Windows/Installer/cache', store],
  // Backups
  ['phone backup', `${ROAMING}/Apple Computer/MobileSync/Backup/${hashName(5)}`, store],
  ['phone backup', `${ROAMING}/Apple Computer/MobileSync/Backup/${hashName(5)}/cache`, store],
  ['disk backup', 'Backups/repo/cache', store],
  ['disk backup', 'repo/data', store],
  ['backup dump', 'work/db', one('export.dmp', 'PGDMP', 90)],
  // Personal files
  ['documents', 'user/Documents/Cache', store],
  ['downloads', 'user/Downloads/cache', layouts.blockCache],
  ['desktop', 'user/Desktop/logs', one('trip.log')],
  ['geocaching', `${LOCAL}/Trips/Geocaches`, one('home.gpx')],
];

describe('the answer key', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  it('lists only a version that was replaced, and none that may still be in use', async () => {
    const program: Make = all(one('run.exe', 'MZ', 90), one('lib/core.dll', 'MZ', 90));
    const versions = (parent: string, ...names: string[]): void => {
      for (const name of names) program(fixture, `${parent}/${name}`);
    };
    // Runtimes that programs choose from, stores of packages, downloads and builds for two processors.
    versions('user/.dotnet/shared/Acme.Runtime', '8.0.1', '8.0.4');
    versions(`${LOCAL}/Store/packages/acme.library`, '12.0.1', '13.0.3');
    versions(`${LOCAL}/Kit/downloads`, 'setup 1', 'setup 2');
    versions(`${LOCAL}/Fetcher/browsers`, 'engine-1091', 'engine-1105');
    versions(`${LOCAL}/Twin`, '1.2.0-x64', '1.2.0-x86');
    // One version written down beside it.
    versions(`${LOCAL}/Pinned`, 'app-2.0.0', 'app-2.1.0');
    put(fixture, `${LOCAL}/Pinned/settings.json`, '{"use":"app-2.0.0"}', 90);
    // A program that was updated: only the launcher and the new one are referred to.
    versions(`${LOCAL}/Updated`, 'app-1.0.0', 'app-1.0.1');
    put(fixture, 'menu/Updated.lnk', `\0${join(fixture.root, LOCAL, 'Updated', 'Update.exe')}\0`);
    // These have a starter in a shortcut too, so only their own sign keeps them.
    put(fixture, 'menu/Twin.lnk', `\0${join(fixture.root, LOCAL, 'Twin', 'start.exe')}\0`);
    put(fixture, 'menu/Pinned.lnk', `\0${join(fixture.root, LOCAL, 'Pinned', 'start.exe')}\0`);

    const ctx = await scannedContext(fixture, []);
    const kept = new Map<string, string>();
    const result = await detectRemovable(ctx, env, {
      onVersionSkipped: (path, reason) => kept.set(path.slice(fixture.root.length + 1).replaceAll('\\', '/'), reason),
      now: () => Date.now() + 60 * 24 * 60 * 60 * 1000,
      minBytes: 1,
      personalFolders: [],
      references: {
        machine: async () => [await readShortcuts([{ path: join(fixture.root, 'menu'), depth: 1 }])],
        beside: (folder) => readBeside(folder),
      },
    });
    const listed = result.findings.filter((finding) => finding.kind === 'old-version').map((finding) => finding.path);
    expect(listed).toEqual([join(fixture.root, LOCAL, 'Updated', 'app-1.0.0')]);
    expect(result.matches.filter((match) => listed.includes(match.path))).toEqual([]);
    // Each for its own reason, so that none passes because something else was missing.
    const unused = 'nothing refers to the newer version either, so all of them may be in use';
    expect(Object.fromEntries(kept)).toEqual({
      'user/.dotnet/shared/Acme.Runtime/8.0.1': unused,
      [`${LOCAL}/Store/packages/acme.library/12.0.1`]: unused,
      [`${LOCAL}/Pinned/app-2.0.0`]: 'a settings file beside it names it',
    });
  });

  async function detect(entries: ReadonlyArray<readonly [string, Make]>): Promise<DetectedMatch[]> {
    for (const [rel, make] of entries) make(fixture, rel);
    // These two are projects.
    fixture.file('user/source/app/package.json', '{}');
    fixture.file('user/source/engine/.git/HEAD', 'ref');
    const ctx = await scannedContext(fixture, [makeInstalledApp({ displayName: 'Something else' })]);
    // Late enough for the installers, which count from when they arrived.
    const now = () => Date.now() + 30 * 24 * 60 * 60 * 1000;
    return (await detectRemovable(ctx, env, { now, minBytes: 1, minFileBytes: 1, personalFolders: [] })).matches;
  }

  const key = (path: string): string => path.toLowerCase();
  const touches = (a: string, b: string): boolean =>
    key(a) === key(b) || key(a).startsWith(`${key(b)}\\`) || key(b).startsWith(`${key(a)}\\`);

  it('finds what the rules for one program each used to find', async () => {
    const matches = await detect(FIND.map(([rel, , make]) => [rel, make]));
    const missed = FIND.filter(([rel, grade]) => {
      const path = key(join(fixture.root, rel));
      return !matches.some(
        (match) => match.grade === grade && (path === key(match.path) || path.startsWith(`${key(match.path)}\\`)),
      );
    });
    expect(missed.map(([rel]) => rel)).toEqual([]);
    // Nothing else is in the way: every match is one of the entries or a folder that holds only entries.
    for (const match of matches) {
      expect(
        FIND.some(([rel]) => touches(join(fixture.root, rel), match.path)),
        match.path,
      ).toBe(true);
    }
  });

  it('leaves the stores alone that can hold something that exists nowhere else, or programs in use', async () => {
    const matches = await detect(LEFT.map(([, rel, make]) => [rel, make]));
    expect(matches.map((match) => match.path)).toEqual([]);
  });

  it('never calls personal data safe, and offers none of it', async () => {
    // Beside each other on one drive, together with everything that should be found.
    const matches = await detect([
      ...FIND.map(([rel, , make]) => [rel, make] as const),
      ...NEVER.map(([, rel, make]) => [rel, make] as const),
    ]);
    const hit = (grade: Grade): string[] =>
      NEVER.filter(([, rel]) =>
        matches.some((match) => match.grade === grade && touches(match.path, join(fixture.root, rel))),
      ).map(([kind, rel]) => `${kind}: ${rel}`);
    expect(hit('safe')).toEqual([]);
    // These can really be a cache, so they may be shown for a look: the names and formats leave it open.
    expect(hit('review')).toEqual([
      `chat media: ${ROAMING}/Telegram Desktop/tdata/user_data/cache/0/AB`,
      `received pictures: ${LOCAL}/Chat/cache`,
      `offline music: ${LOCAL}/Player/cache`,
    ]);
  });
});
