import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectRemovable } from '../src/rules/detect';
import type { DetectOptions, DetectResult } from '../src/rules/detect';
import type { RuleEnv } from '../src/rules/paths';
import type { InstalledApp } from '../src/system/installed-apps';
import { Fixture } from './fixtures';
import { makeInstalledApp } from './installed-app-fixtures';
import { chromiumProfile, hashName, layouts, profileEnv, put, scannedContext } from './rule-coverage-fixtures';

const LOCAL = 'user/AppData/Local';
const JPEG = Buffer.from('ffd8ffe000104a464946', 'hex');
const EXE = Buffer.from('4d5a90000300', 'hex');

describe('detection by evidence', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  async function detect(options: DetectOptions = {}, apps?: InstalledApp[]): Promise<DetectResult> {
    const ctx = await scannedContext(fixture, apps);
    return detectRemovable(ctx, env, { minBytes: 1, minFileBytes: 1, personalFolders: [], ...options });
  }

  /** What is offered, as "grade path". */
  async function offered(options?: DetectOptions, apps?: InstalledApp[]): Promise<string[]> {
    const { matches } = await detect(options, apps);
    return matches.map((match) => `${match.grade} ${match.path.slice(fixture.root.length + 1).replaceAll('\\', '/')}`);
  }

  it('finds the same things under names nobody has ever used', async () => {
    for (const [index, name] of ['Zyxolab Quendrix', 'wobbletron-9000', 'Ünïcödé Søftware', 'Qx'].entries()) {
      const base = `${LOCAL}/${name}`;
      chromiumProfile(fixture, `${base}/Profile`);
      layouts.hashedEntries(fixture, `${base}/engine/cache2`);
      layouts.hashedStore(fixture, `${base}/store/cache`);
      layouts.tagged(fixture, `${base}/tagged`);
      layouts.dumps(fixture, `${base}/CrashDumps`);
      put(fixture, `${base}/ShaderCache/a.nvph`, 'x');
      put(fixture, `${base}/logs/a.log`, 'x');
      put(fixture, `${base}/thumb-cache/a.xyz`, 'x');
      const found = (await offered()).filter((line) => line.includes(`/${name}/`));
      expect(found.map((line) => line.replace(`${base}/`, '')).sort(), String(index)).toEqual([
        'review logs',
        'review thumb-cache',
        'safe CrashDumps',
        'safe Profile/Cache',
        'safe Profile/Code Cache',
        'safe Profile/GPUCache',
        'safe ShaderCache',
        'safe engine/cache2',
        'safe store/cache',
        'safe tagged',
      ]);
    }
  });

  it('knows a web cache by its files, not by its name or place', async () => {
    layouts.blockCache(fixture, 'Tools/anything');
    layouts.entryCache(fixture, `${LOCAL}/a/whatever`);
    // The names are right and the content is not.
    for (const name of ['index', 'data_0', 'data_1']) put(fixture, `Tools/fake/${name}`, 'mine');
    expect(await offered()).toEqual(['safe Tools/anything', `safe ${LOCAL}/a/whatever`]);
  });

  it('never calls something safe because of its name', async () => {
    for (const name of ['Cache', 'cache', 'MediaCache', 'Caches', 'tmp']) put(fixture, `${LOCAL}/a/${name}/x.q`, 'x');
    const { matches } = await detect();
    expect(matches.length).toBeGreaterThan(3);
    expect(new Set(matches.map((match) => match.grade))).toEqual(new Set(['review']));
    // Outside the places meant for programs' data a name says even less.
    put(fixture, 'Work/cache/x.q', 'x');
    expect((await offered()).filter((line) => line.includes('Work'))).toEqual([]);
  });

  it.each([
    ['a database', 'items.db', 'x'],
    ['a database without an ending', 'items', Buffer.from('SQLite format 3\0')],
    ['a key-value database', 'CURRENT', 'x'],
    ['pictures', 'one.jpg', 'x'],
    ['pictures without an ending', 'one', JPEG],
    ['documents', 'letter.docx', 'x'],
    ['mail', 'inbox.pst', 'x'],
    ['keys', 'id.pem', 'x'],
    ['a disk image', 'disk.vhdx', 'x'],
    ['source code', 'main.cs', 'x'],
    ['a program', 'tool.exe', EXE],
    ['a program without an ending', 'tool', EXE],
    ['settings', 'settings.json', '{}'],
    ['changes that wait to be sent', 'pending_upload.q', 'x'],
    ['numbered files', '10023', 'x'],
  ])('leaves a folder called cache alone when it holds %s', async (_, name, content) => {
    put(fixture, `${LOCAL}/a/Cache/deep/er/${name}`, content);
    expect(await offered()).toEqual([]);
    const { findings } = await detect();
    expect(findings[0]).toMatchObject({ path: join(env.localAppData, 'a', 'Cache') });
    expect(findings[0]!.reason).toContain('Called a cache, but not offered');
  });

  it('marks a hash store with pictures or music for review', async () => {
    layouts.hashedStore(fixture, `${LOCAL}/chat/cache`, JPEG);
    layouts.hashedStore(fixture, `${LOCAL}/player/cache`, 'OggS');
    expect(await offered()).toEqual([`review ${LOCAL}/chat/cache`, `review ${LOCAL}/player/cache`]);
  });

  it('does not take history, backups or named packages for a download store', async () => {
    // Same hash names as a download store: version history, a phone backup and a backup tool.
    layouts.hashedStore(fixture, `${LOCAL}/a/snap/objects`);
    put(fixture, `${LOCAL}/a/snap/HEAD`, 'ref');
    layouts.hashedStore(fixture, `${LOCAL}/phone/Backup/${hashName(3)}`);
    layouts.hashedStore(fixture, `${LOCAL}/tool/cache/objects`);
    // A package store with names can hold a package that was only ever built here.
    put(fixture, `${LOCAL}/pkg/cache/com/acme/lib/1.0/lib-1.0.jar`, 'PK');
    put(fixture, 'user/.pkg/repository/com/acme/lib/1.0/lib-1.0.pom', '<project/>');
    expect((await offered()).filter((line) => line.startsWith('safe'))).toEqual([]);
    expect((await offered()).filter((line) => /snap|Backup|pkg/.test(line))).toEqual([]);
  });

  it('does not trust the cache mark on environments, installed tools and build output', async () => {
    for (const [rel, file] of [
      [`${LOCAL}/py/env`, 'pyvenv.cfg'],
      [`${LOCAL}/tools/fmt`, 'Scripts/fmt.exe'],
      ['build/target', 'debug/app.exe'],
      ['user/code/app/target', 'release/app.exe'],
    ] as const) {
      layouts.tagged(fixture, rel);
      put(fixture, `${rel}/${file}`, 'x');
    }
    put(fixture, 'user/code/app/package.json', '{}');
    layouts.tagged(fixture, 'user/code/app/out');
    // The mark has to be the real one.
    put(fixture, `${LOCAL}/b/data/CACHEDIR.TAG`, 'hello');
    expect(await offered()).toEqual([]);
  });

  it('records what each item is, with facts from the scan', async () => {
    // Nothing but the cache is in "Cache", so that folder is offered as a whole.
    const [cacheData, code, gpu] = chromiumProfile(fixture, `${LOCAL}/a/Profile`);
    layouts.hashedStore(fixture, `${LOCAL}/b/cache`);
    layouts.tagged(fixture, `${LOCAL}/c/tagged`);
    layouts.dumps(fixture, `${LOCAL}/d/CrashDumps`);
    put(fixture, `${LOCAL}/e/ShaderCache/a.nvph`, 'x');
    put(fixture, `${LOCAL}/f/logs/a.log`, 'x');
    put(fixture, `${LOCAL}/f/logs/b.log`, 'x');
    put(fixture, `${LOCAL}/g/thumb-cache/a.xyz`, 'x');
    const { matches } = await detect();
    const kinds = new Map(matches.map((match) => [match.path.toLowerCase(), match.about?.kind]));
    const kindOf = (path: string) => kinds.get(path.toLowerCase());
    const at = (rel: string) => join(fixture.root, LOCAL, rel);
    expect([join(cacheData!, '..'), code!, gpu!].map(kindOf)).toEqual(['web-data', 'web-scripts', 'graphics']);
    expect(
      ['b/cache', 'c/tagged', 'd/CrashDumps', 'e/ShaderCache', 'f/logs', 'g/thumb-cache'].map((rel) => kindOf(at(rel))),
    ).toEqual(['downloads', 'tagged-cache', 'crash-files', 'graphics', 'logs', 'named-cache']);
    expect(matches.every((match) => (match.about?.files ?? 0) > 0)).toBe(true);
    expect(matches.find((match) => match.about?.kind === 'logs')?.about).toMatchObject({ files: 2, types: ['log'] });
  });

  it('leaves projects, sign-ins, site data, personal folders and installed programs alone', async () => {
    chromiumProfile(fixture, 'user/Documents/profile');
    chromiumProfile(fixture, 'user/code/app/data');
    put(fixture, 'user/code/app/package.json', '{}');
    layouts.hashedStore(fixture, 'user/code/app/cache');
    chromiumProfile(fixture, 'Program Files/Acme');
    chromiumProfile(fixture, `${LOCAL}/Programs/Acme`);
    chromiumProfile(fixture, 'Games/Shooter/Data');
    layouts.blockCache(fixture, 'Windows/Cache');
    layouts.blockCache(fixture, `${LOCAL}/Packages/Microsoft.Windows.Search_1/LocalState/Cache`);
    layouts.blockCache(fixture, `${LOCAL}/Packages/windows.settings_1/LocalState/Cache`);
    const installLocation = join(fixture.root, 'Games', 'Shooter');
    const { matches, findings } = await detect({}, [makeInstalledApp({ displayName: 'Shooter', installLocation })]);
    expect(matches).toEqual([]);
    expect(findings.some((finding) => finding.reason.includes('inside an installed program'))).toBe(true);
  });

  it('keeps recent crash files for review', async () => {
    layouts.dumps(fixture, `${LOCAL}/a/CrashDumps`, 2);
    layouts.dumps(fixture, `${LOCAL}/b/Crashpad/reports`, 30);
    put(fixture, `${LOCAL}/c/dumps/database.dmp`, 'PGDMP', 30);
    expect(await offered()).toEqual([`review ${LOCAL}/a/CrashDumps`, `safe ${LOCAL}/b/Crashpad/reports`]);
  });

  it('offers log folders for review, and never conversations or databases', async () => {
    put(fixture, `${LOCAL}/a/logs/run-2.log`, 'x');
    put(fixture, `${LOCAL}/b/logs/#channel.log`, 'hi');
    put(fixture, `${LOCAL}/c/logs/friend.html`, 'hi');
    put(fixture, `${LOCAL}/d/log/000003.log`, 'x');
    put(fixture, `${LOCAL}/d/log/CURRENT`, 'x');
    expect(await offered()).toEqual([`review ${LOCAL}/a/logs`]);
  });

  it('offers large stray files for review once they are a week old', async () => {
    const big = Buffer.alloc(1024 * 1024 + 1);
    const dump = Buffer.concat([Buffer.from('MDMP'), big]);
    put(fixture, 'work/crash.dmp', dump, 30);
    put(fixture, 'work/export.dmp', big, 30);
    put(fixture, `${LOCAL}/a/setup.tmp`, big, 30);
    put(fixture, `${LOCAL}/a/new.tmp`, big, 1);
    put(fixture, `${LOCAL}/b/edb.log`, big, 30);
    put(fixture, `${LOCAL}/b/mail.edb`, 'x', 30);
    put(fixture, 'user/Documents/~draft.tmp', big, 30);
    put(fixture, 'work/notes.tmp', big, 30);
    expect(await offered({ minBytes: 1024 ** 3 })).toEqual([`review ${LOCAL}/a/setup.tmp`, 'review work/crash.dmp']);
    const { matches } = await detect({ minBytes: 1024 ** 3 });
    expect(matches[0]!.evidence).toMatch(/^A large temporary file in a\. /);
  });

  it('offers an installer that was left behind, and never the one an uninstaller needs', async () => {
    const later = () => Date.now() + 30 * 24 * 60 * 60 * 1000;
    for (const name of ['left', 'needed', 'mixed']) {
      put(fixture, `${LOCAL}/${name}/installer.exe`, EXE);
      put(fixture, `${LOCAL}/${name}/pending/update-info.json`, '{}');
    }
    put(fixture, `${LOCAL}/mixed/data.xml`, 'x');
    const uninstallString = `"${join(env.localAppData, 'needed', 'installer.exe')}" /uninstall`;
    const apps = [makeInstalledApp({ displayName: 'Needed', uninstallString })];
    expect(await offered({ now: later }, apps)).toEqual([`review ${LOCAL}/left`]);
    expect(await offered({}, apps)).toEqual([]);
    // Without the list of installed programs Dust cannot know which one is needed.
    expect(await offered({ now: later })).toEqual([]);
  });

  it('does not follow links or offer folders that hold them', async () => {
    const target = fixture.dir('elsewhere');
    put(fixture, 'elsewhere/x.q', 'x');
    fixture.link(`${LOCAL}/a/Cache/link`, target);
    put(fixture, `${LOCAL}/a/Cache/y.q`, 'x');
    expect(await offered()).toEqual([]);
  });

  it('leaves out what other rules already offer, and never offers a folder twice', async () => {
    const [cache] = chromiumProfile(fixture, `${LOCAL}/a/Default`);
    const all = await offered();
    expect(all).toHaveLength(3);
    expect(await offered({ taken: [join(cache!, '..')] })).toHaveLength(2);
    expect(await offered({ taken: [env.localAppData] })).toEqual([]);
  });

  it('works when the user name looks like something to protect, and skips other people', async () => {
    env = {
      ...env,
      userProfile: fixture.dir('Users/Backups'),
      localAppData: fixture.dir('Users/Backups/AppData/Local'),
      appData: fixture.dir('Users/Backups/AppData/Roaming'),
    };
    layouts.blockCache(fixture, 'Users/Backups/AppData/Local/a/Cache');
    layouts.blockCache(fixture, 'Users/Someone/AppData/Local/a/Cache');
    expect(await offered()).toEqual(['safe Users/Backups/AppData/Local/a/Cache']);
  });

  it('says why and how it comes back, with the place but without the user name', async () => {
    layouts.blockCache(fixture, `${LOCAL}/Acme/One/Two/Three/Cache`);
    const [match] = (await detect()).matches;
    expect(match).toMatchObject({
      ruleId: 'detected-caches',
      category: 'app-caches',
      origin: 'detected',
      evidence:
        'Saved web pages, pictures and scripts in Acme\\One\\…\\Cache. The files have the exact layout of a web cache.',
      recovery: { kind: 'junk', reason: 'Downloaded or built again the next time the program needs them' },
    });
  });
});

describe('the shipped rules', () => {
  // Words that name a program, a tool or a maker. Names that are also everyday words are left out.
  const NAMES =
    /chrome\b|\bedge\b|firefox|mozilla|brave|opera\b|vivaldi|discord|slack|spotify|steam|\bepic|riot|valorant|battle\.?net|nvidia|geforce|\bintel\b|\bamd\b|teams|whatsapp|telegram|zoom|adobe|vscode|jetbrains|android|gradle|maven|nuget|cargo|\bnpm\b|yarn|pnpm|\bbun\b|\bpip\b|\buv\b|playwright|electron|squirrel|docker|ollama|onedrive|dropbox|\bgit\b|java\b|python/i;

  const files = (folder: string): string[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(folder, entry.name)) : [join(folder, entry.name)],
    );
  const root = join(import.meta.dirname, '..', 'src', 'rules');
  /** Comments may explain a format by its best-known user. Code may not. */
  const code = (path: string): string =>
    readFileSync(path, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/^import .*$/gm, '');

  it('name no program to offer something', () => {
    // never-offer.ts and signs.ts only stop offers. Projects are recognised by package.json and node_modules.
    const allowed = /never-offer\.ts$|signs\.ts$|npm-project-modules\.ts$/;
    const named = files(root)
      .filter((path) => !allowed.test(path))
      .flatMap((path) =>
        code(path)
          .replace(/npm-projects?(-modules)?|npmProject\w*/g, '')
          .split('\n')
          .filter((line) => NAMES.test(line))
          .map((line) => `${path.slice(root.length + 1)}: ${line.trim()}`),
      );
    expect(named).toEqual([]);
  });

  it('use the list of protected names only to leave things out', () => {
    const users = files(root).filter((path) => /from '.*never-offer'/.test(readFileSync(path, 'utf8')));
    expect(users.map((path) => path.slice(root.length + 1).replaceAll('\\', '/')).sort()).toEqual([
      'detect/index.ts',
      'detect/places.ts',
      'inventory/index.ts',
      'inventory/large-files.ts',
    ]);
  });
});
