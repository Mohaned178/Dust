import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteUnprotectedPath } from '../src/cleaner/browse-delete';
import { Cleaner } from '../src/cleaner/cleaner';
import { deleteContained } from '../src/cleaner/contained';
import { deletePathTree, deletePathTreeAsync, executeItemAsync } from '../src/cleaner/executor';
import type { GuardOptions } from '../src/cleaner/guard';
import { HoldingStore } from '../src/cleaner/holding';
import { createManagedProbe, hasManagedInside, readReparseEntry } from '../src/cleaner/managed-live';
import { deleteOldChildrenAsync, holdOldChildrenAsync } from '../src/cleaner/old-children';
import type { PlanItem } from '../src/cleaner/plan';
import { stageManyToRecycleBin, stageToRecycleBin } from '../src/cleaner/recycle';
import { findDuplicates } from '../src/duplicates/find';
import type { Marker } from '../src/model/types';
import { classifyProjects, MANAGED_REASON } from '../src/projects/classify';
import { detectRemovable } from '../src/rules/detect';
import { createManagedCheck } from '../src/rules/managed';
import type { Rule } from '../src/rules/types';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import { createInventoryRules } from '../src/rules/inventory';
import { findSpaceNotes, largeFilesRule } from '../src/rules/inventory/large-files';
import { dropNeverOffered } from '../src/rules/never-offer';
import { projectFileKind } from '../src/scanner/project-files';
import { Fixture } from './fixtures';
import { CLOUD_TAG, REAL_FOLDER_TAG, removeTag, setTag } from './reparse-fixtures';
import { layouts, profileEnv, put, scannedContext } from './rule-coverage-fixtures';

// From the listing of the folder: asking about a tagged file itself fails, as no program answers for these tags.
const existsSync = (path: string): boolean => {
  try {
    return readdirSync(dirname(path)).includes(basename(path));
  } catch {
    return false;
  }
};

const managed = (...paths: string[]): Marker[] => paths.map((path) => ({ kind: 'managed-folder', path }));

describe('what the scan marked as managed', () => {
  it('covers the folder and everything below it, and knows what holds one', () => {
    const check = createManagedCheck(managed('C:\\Users\\a\\Cloud', 'D:\\'));
    for (const path of ['C:\\Users\\a\\Cloud', 'c:\\users\\A\\cloud\\x\\y.txt', 'D:\\anything']) {
      expect(check.isManaged(path), path).toBe(true);
    }
    for (const path of ['C:\\Users\\a', 'C:\\Users\\a\\Cloudy', 'C:\\Users\\a\\Clou', 'E:\\x']) {
      expect(check.isManaged(path), path).toBe(false);
    }
    expect(['C:\\', 'C:\\Users', 'c:\\users\\a'].map(check.holdsManaged)).toEqual([true, true, true]);
    expect(['C:\\Users\\a\\Cloud', 'C:\\Users\\b', 'C:\\Users\\a\\Clo'].map(check.holdsManaged)).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('sees markers that were added to the same list later', () => {
    const markers = managed('C:\\one');
    expect(createManagedCheck(markers).isManaged('C:\\two')).toBe(false);
    markers.push(...managed('C:\\two'));
    expect(createManagedCheck(markers).isManaged('C:\\two')).toBe(true);
  });
});

describe('rules and managed folders', () => {
  let fixture: Fixture;
  beforeEach(() => {
    fixture = new Fixture();
  });
  afterEach(() => fixture.cleanup());

  const LOCAL = 'user/AppData/Local';

  it('offers nothing managed or holding something managed, but looks further into the latter', async () => {
    const env = profileEnv(fixture);
    layouts.entryCache(fixture, `${LOCAL}/a/inside/cache`);
    layouts.entryCache(fixture, `${LOCAL}/b/whole`);
    layouts.entryCache(fixture, `${LOCAL}/c/plain`);
    const ctx = await scannedContext(fixture, []);
    const options = { minBytes: 1, minFileBytes: 1, personalFolders: [] };
    const offered = async (markers: Marker[]): Promise<string[]> => {
      const { matches, findings } = await detectRemovable({ ...ctx, markers }, env, options);
      return [...matches, ...findings].map((entry) => entry.path);
    };
    const inside = join(fixture.root, LOCAL, 'a', 'inside');
    const whole = join(fixture.root, LOCAL, 'b', 'whole');
    const plain = join(fixture.root, LOCAL, 'c', 'plain');
    const before = await offered([]);
    expect(before).toEqual(expect.arrayContaining([join(inside, 'cache'), whole, plain]));

    const after = await offered(managed(inside, join(whole, 'kept')));
    expect(after).toContain(plain);
    expect(after.filter((path) => path.startsWith(inside) || path === whole)).toEqual([]);
  });

  it('drops large files, packages of projects and notes about them', async () => {
    const env = profileEnv(fixture);
    const film = put(fixture, 'user/Videos/Cloud/film.mkv', Buffer.alloc(5_000, 1), 30);
    put(fixture, 'work/app/package.json', '{}');
    put(fixture, 'work/app/package-lock.json', '{}');
    put(fixture, 'work/app/node_modules/dep/index.js', 'x'.repeat(100));
    const ctx = await scannedContext(fixture, []);
    const rules = createInventoryRules(env, {
      recycleBin: { enumerate: () => ({ fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null }) },
    });
    const npm = rules.find((rule) => rule.category === 'npm-projects')!;
    const large = dropNeverOffered(
      largeFilesRule(env, { minBytes: 1_000, personalFolders: [], syncedFolders: [] }),
      env,
    );
    const withFilm = { ...ctx, notableFiles: [{ path: film, size: 5_000, mtimeMs: 1 }] };

    const app = join(fixture.root, 'work', 'app');
    expect((await npm.match(ctx)).map((match) => match.path)).toEqual([join(app, 'node_modules')]);
    for (const folder of [app, join(app, 'node_modules', 'dep')]) {
      expect(await npm.match({ ...ctx, markers: [...ctx.markers, ...managed(folder)] })).toEqual([]);
    }
    const markers = [...ctx.markers, ...managed(dirname(film))];
    expect((await large.match(withFilm)).map((match) => match.path)).toEqual([film]);
    expect(await large.match({ ...withFilm, markers })).toEqual([]);

    const vhdx = put(fixture, 'user/Videos/Cloud/a.vhdx', Buffer.alloc(5_000, 1), 30);
    const disk = { ...ctx, notableFiles: [{ path: vhdx, size: 5_000, mtimeMs: 1 }] };
    expect(findSpaceNotes(disk, 1_000).map((note) => note.path)).toEqual([vhdx]);
    expect(findSpaceNotes({ ...disk, markers }, 1_000)).toEqual([]);
  });

  it('lists a project in a managed folder, but offers nothing of it', async () => {
    put(fixture, 'r/Cargo.toml', 'x');
    put(fixture, 'r/target/.rustc_info.json', 'x');
    put(fixture, 'n/package.json', '{}');
    put(fixture, 'n/node_modules/dep/index.js', 'x');
    put(fixture, 'o/node_modules/dep/index.js', 'x');
    const ctx = await scannedContext(fixture, []);
    const file = join(fixture.root, 'r', 'Cargo.toml');
    ctx.markers.push({ kind: projectFileKind(basename(file))!, path: file });
    const classify = (markers: Marker[]) =>
      classifyProjects({ ...ctx, markers, minBuildBytes: 0, userProfile: join(fixture.root, 'nobody') }).projects;

    expect(classify(ctx.markers).map((project) => project.offered)).toEqual([true, true, true]);
    const marked = classify([
      ...ctx.markers,
      ...managed(join(fixture.root, 'r', 'target'), join(fixture.root, 'n'), join(fixture.root, 'o')),
    ]);
    expect(marked.map((project) => project.offered)).toEqual([false, false, false]);
    expect(marked.every((project) => project.restorability.reasons.includes(MANAGED_REASON))).toBe(true);
  });
});

// Real reparse tags, set without administrator rights. "cloud" is a tagged folder; "mixed" is an ordinary folder with a
// cloud file in it.
describe.runIf(process.platform === 'win32')('asking Windows before deleting', () => {
  let root: string;
  let tagged: Array<[string, number]>;
  let junctions: string[];
  let guard: GuardOptions;

  const at = (rel: string): string => join(root, rel);
  const file = (rel: string): string => {
    mkdirSync(dirname(at(rel)), { recursive: true });
    // Small files lie in the file table and take no space, which the search for duplicates reads as "only in the cloud".
    writeFileSync(at(rel), Buffer.alloc(100_000, 1));
    return at(rel);
  };
  const tag = (rel: string, value: number): void => {
    setTag(at(rel), value);
    tagged.push([at(rel), value]);
  };
  const item = (path: string): PlanItem => ({
    ruleId: 'x',
    category: 'temp',
    path,
    bytes: 1,
    grade: 'safe',
    recovery: { kind: 'junk', reason: 'x' },
    evidence: 'x',
    action: { kind: 'delete-path' },
  });

  beforeEach(() => {
    // The rules offer the resolved path; TEMP can be a short one (C:\Users\RUNNER~1).
    root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dust-managed-')));
    tagged = [];
    junctions = [];
    guard = {
      userProfile: 'Z:\\nobody',
      knownFolders: [],
      systemRoot: 'Z:\\w',
      programFiles: [],
      programData: 'Z:\\p',
    };
    for (const rel of ['target/plain.txt', 'target/sub/a.txt']) file(rel);
    for (const rel of ['target/cloud/inside.txt', 'target/mixed/ordinary.txt', 'target/mixed/sub/deep.txt']) file(rel);
    file('target/mixed/cloud.bin');
    file('outside/keep.txt');

    mkdirSync(at('target/links'));
    symlinkSync(at('outside'), at('target/links/junction'), 'junction');
    junctions.push(at('target/links/junction'));
    tag('target/cloud', CLOUD_TAG);
    tag('target/mixed/cloud.bin', CLOUD_TAG);
  });

  afterEach(() => {
    for (const [path, value] of tagged) removeTag(path, value);
    for (const link of junctions) if (existsSync(link)) unlinkSync(link);
    rmSync(root, { recursive: true, force: true });
  });

  const inTarget = (): void => {
    const gone = ['cloud/inside.txt', 'mixed/ordinary.txt', 'mixed/sub/deep.txt', 'mixed/cloud.bin'];
    expect(gone.filter((rel) => !existsSync(at(`target/${rel}`)))).toEqual([]);
    expect(existsSync(at('outside/keep.txt'))).toBe(true);
    expect(existsSync(at('target/links/junction'))).toBe(true);
  };
  const codes = (errors: ReadonlyArray<{ path: string; code: string }>): string[] =>
    errors.map(({ path, code }) => `${code} ${path.slice(root.length + 1)}`).sort();
  const LEFT = ['ELINK target\\links\\junction', 'MANAGED target\\cloud', 'MANAGED target\\mixed'];

  it('tells the tagged folder, the cloud file and what lies below them from the rest', () => {
    const probe = createManagedProbe();
    expect(readReparseEntry(at('target/plain.txt'))).toBeNull();
    expect(readReparseEntry(at('target/cloud'))).toEqual({ tag: CLOUD_TAG, isFolder: true });
    for (const rel of ['target/cloud', 'target/cloud/inside.txt', 'target/mixed', 'target/mixed/sub/deep.txt']) {
      expect(probe.within(at(rel)), rel).toBe(true);
    }
    for (const rel of ['target', 'target/plain.txt', 'target/sub/a.txt', 'target/links/junction', 'target/missing']) {
      expect(probe.within(at(rel)), rel).toBe(false);
    }
  });

  it('sees a managed folder behind a junction', () => {
    symlinkSync(at('target/cloud'), at('outside/way'), 'junction');
    junctions.push(at('outside/way'));
    expect(createManagedProbe().within(at('outside/way/inside.txt'))).toBe(true);
  });

  it.each([
    ['the walk', (path: string) => Promise.resolve(deletePathTree(path))],
    ['the asynchronous walk', (path: string) => deletePathTreeAsync(path)],
    ['the contained walk', (path: string) => deleteContained(path)],
  ])('%s leaves them alone and deletes the rest', async (_, remove) => {
    const outcome = await remove(at('target'));
    expect(codes(outcome.errors)).toEqual(LEFT);
    expect(outcome.status).toBe('partial');
    expect([existsSync(at('target/plain.txt')), existsSync(at('target/sub'))]).toEqual([false, false]);
    inTarget();
    for (const rel of ['target/cloud', 'target/cloud/inside.txt', 'target/mixed', 'target/mixed/sub/deep.txt']) {
      expect(codes((await remove(at(rel))).errors), rel).toEqual([`MANAGED ${rel.replaceAll('/', '\\')}`]);
    }
    inTarget();
  });

  it('refuses in Explore and in a plan', async () => {
    for (const rel of ['target/cloud', 'target/cloud/inside.txt', 'target/mixed/ordinary.txt']) {
      expect(deleteUnprotectedPath(at(rel), { guard })).toMatchObject({ status: 'refused', refusal: 'managed' });
      for (const contained of [false, true]) {
        const result = await executeItemAsync(item(at(rel)), { guard, contained });
        expect(codes(result.errors)).toEqual([`MANAGED ${rel.replaceAll('/', '\\')}`]);
      }
    }
    inTarget();
  });

  it.each([false, true])('keeps a child of a Temp folder with anything managed in it (contained: %s)', async (held) => {
    const limit = 1_000;
    const later = () => Date.now() + 60_000;
    const run = (path: string) =>
      held
        ? deleteContained(path, { keepNewerThanMs: limit, now: later, guard })
        : deleteOldChildrenAsync(path, limit, { now: later, guard });
    const outcome = await run(at('target'));
    expect(outcome.errors.filter((error) => error.code === 'MANAGED').length).toBeGreaterThanOrEqual(2);
    expect(existsSync(at('target/plain.txt'))).toBe(false);
    inTarget();
    for (const rel of ['target/cloud', 'target/mixed']) {
      expect((await run(at(rel))).errors.map((error) => error.code)).toEqual(['MANAGED']);
    }
    inTarget();
  });

  it('does not move anything of them to the holding area', async () => {
    const store = new HoldingStore({ manifestDir: at('manifests'), systemHoldingRoot: at('held') });
    for (const rel of ['target/cloud', 'target/cloud/inside.txt', 'target/mixed', 'target/mixed/ordinary.txt']) {
      expect(store.hold('s1', at(rel), 1)).toEqual({ status: 'failed', code: 'MANAGED' });
    }
    const moved: string[] = [];
    await holdOldChildrenAsync(at('target'), 1_000, { now: () => Date.now() + 60_000, guard }, (children) => {
      moved.push(...children.map((child) => basename(child.path)));
      return children.map(() => ({ status: 'held' }));
    });
    expect(moved.sort()).toEqual(['links', 'plain.txt', 'sub']);
    inTarget();
  });

  it('does not move a folder that has one deeper inside', async () => {
    // Many folders are read at once, and only one of them has something in it.
    for (let index = 0; index < 40; index += 1) file(`wide/${index}/x/y.txt`);
    expect(await hasManagedInside(at('wide'))).toBe(false);
    mkdirSync(at('wide/7/x/cloud'));
    tag('wide/7/x/cloud', CLOUD_TAG);
    for (const rel of ['wide', 'target']) expect(await hasManagedInside(at(rel)), rel).toBe(true);
    // Neither a link nor a file is looked into.
    for (const rel of ['target/links', 'target/plain.txt', 'missing']) {
      expect(await hasManagedInside(at(rel)), rel).toBe(false);
    }

    const sent: string[] = [];
    const run = (path: string) => (sent.push(path), Promise.resolve({ ok: true }));
    expect(await stageToRecycleBin(at('wide'), { run })).toEqual({ ok: false, code: 'MANAGED' });

    const holding = new HoldingStore({ manifestDir: at('manifests'), systemHoldingRoot: at('held') });
    const rule: Rule = {
      id: 'x',
      category: 'temp',
      title: 'x',
      action: { kind: 'delete-path' },
      match: () => [
        { path: at('wide'), bytes: 1, grade: 'review', recovery: { kind: 'junk', reason: 'x' }, evidence: 'x' },
      ],
    };
    const cleaner = new Cleaner({ guard, holding });
    const ctx = { root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };
    const plan = await cleaner.preview([rule], ctx);
    const report = await cleaner.execute(plan.id, { acknowledge: [at('wide')] });
    expect(report.items.map((result) => result.errors)).toEqual([[{ path: at('wide'), code: 'MANAGED' }]]);
    expect([sent, existsSync(at('wide/7/x/y.txt'))]).toEqual([[], true]);
    inTarget();
  });

  it('does not send anything of them to the Recycle Bin', async () => {
    const sent: string[] = [];
    const run = (path: string) => (sent.push(path), Promise.resolve({ ok: true }));
    expect(await stageToRecycleBin(at('target/cloud/inside.txt'), { run })).toEqual({ ok: false, code: 'MANAGED' });
    const batch = await stageManyToRecycleBin([at('target/mixed/ordinary.txt'), at('target/plain.txt')], {
      run: (paths) => Promise.all(paths.map(run)),
    });
    expect([...batch.values()].map((result) => result.ok)).toEqual([false, true]);
    expect(sent).toEqual([at('target/plain.txt')]);
  });

  it('finds no duplicates in them, neither on the way nor among the extra files', async () => {
    const result = await findDuplicates({
      folders: [at('target')],
      extraFiles: [at('target/cloud/inside.txt'), at('target/mixed/ordinary.txt')],
      excluded: [],
      minBytes: 1,
    });
    const found = result.groups.flatMap((group) => group.files.map((entry) => entry.path));
    expect(found.sort()).toEqual([at('target/plain.txt'), at('target/sub/a.txt')]);
  });

  it('counts a folder with a tag of nobody as managed too', async () => {
    file('other/folder/x.txt');
    tag('other/folder', REAL_FOLDER_TAG);
    expect(codes((await deletePathTreeAsync(at('other'))).errors)).toEqual(['MANAGED other\\folder']);
    expect(existsSync(at('other/folder/x.txt'))).toBe(true);
  });

  it('deletes as before when Windows cannot be asked', async () => {
    file('old/x.txt');
    tag('old', REAL_FOLDER_TAG);
    expect((await deletePathTreeAsync(at('old'), undefined, () => null)).status).toBe('done');
    expect(existsSync(at('old'))).toBe(false);
    tagged = tagged.filter(([path]) => path !== at('old'));
  });
});
