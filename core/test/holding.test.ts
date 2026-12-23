import { existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cleaner } from '../src/cleaner/cleaner';
import { DAY_MS, HOLDING_DIR_NAME, HoldingStore } from '../src/cleaner/holding';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import type { RuleContext } from '../src/rules/types';
import { Fixture } from './fixtures';
import { makeMatch, makeRule } from './rule-fixtures';

describe('HoldingStore', () => {
  let fixture: Fixture;
  let clock: number;
  let store: HoldingStore;
  let manifestDir: string;
  let holdingRoot: string;

  beforeEach(() => {
    fixture = new Fixture();
    clock = 1_000_000;
    manifestDir = join(fixture.root, 'manifests');
    holdingRoot = join(fixture.root, 'local', HOLDING_DIR_NAME);
    store = new HoldingStore({ manifestDir, systemHoldingRoot: holdingRoot, now: () => clock, hide: () => {} });
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('moves a folder into the holding area and restores it byte-identical on undo', () => {
    const target = fixture.dir('data/project');
    fixture.file('data/project/a.bin', 'alpha');
    fixture.file('data/project/nested/b.bin', 'bravo-bravo');

    expect(store.hold('s1', target, 16)).toEqual({ status: 'held' });
    expect(existsSync(target)).toBe(false);
    expect(store.list()).toEqual([{ id: 's1', createdAt: clock, bytes: 16, items: 1 }]);

    const undo = store.undo('s1');
    expect(undo).toMatchObject({ restored: 1, restoredBytes: 16, conflicts: [], errors: [] });
    expect(readFileSync(join(target, 'a.bin'), 'utf8')).toBe('alpha');
    expect(readFileSync(join(target, 'nested', 'b.bin'), 'utf8')).toBe('bravo-bravo');
    expect(store.list()).toEqual([]);
    expect(readdirSync(manifestDir)).toEqual([]);
  });

  it('holds many paths with one plan, and one failure does not stop the others', () => {
    const first = fixture.file('many/a/same.txt', 'aa');
    const second = fixture.file('many/b/same.txt', 'bbb');
    const results = store.holdMany('session-many', [
      { path: first, bytes: 2 },
      { path: join(fixture.root, 'many', 'missing.txt'), bytes: 9 },
      { path: 'relative.txt', bytes: 9 },
      { path: second, bytes: 3 },
    ]);
    expect(results.map((result) => result.status)).toEqual(['held', 'already-gone', 'failed', 'held']);
    expect(store.list()).toMatchObject([{ id: 'session-many', items: 2, bytes: 5 }]);
    expect(store.undo('session-many')).toMatchObject({ restored: 2, conflicts: [], errors: [] });
    expect(readFileSync(first, 'utf8')).toBe('aa');
    expect(readFileSync(second, 'utf8')).toBe('bbb');
    expect(store.list()).toEqual([]);
  });

  it('keeps several items in one session and restores missing parent folders', () => {
    const one = fixture.file('deep/one/file.txt', '1');
    const two = fixture.file('deep/two/file.txt', '22');
    store.hold('s1', one, 1);
    store.hold('s1', two, 2);
    expect(store.list()).toEqual([{ id: 's1', createdAt: clock, bytes: 3, items: 2 }]);

    rmSync(join(fixture.root, 'deep'), { recursive: true });
    expect(store.undo('s1')).toMatchObject({ restored: 2, restoredBytes: 3, conflicts: [], errors: [] });
    expect(readFileSync(one, 'utf8')).toBe('1');
    expect(readFileSync(two, 'utf8')).toBe('22');
    expect(store.undo('unknown')).toMatchObject({ restored: 0, conflicts: [] });
  });

  it('leaves the held copy in place when the original path exists again', () => {
    const target = fixture.file('docs/report.txt', 'old');
    store.hold('s1', target, 3);
    writeFileSync(target, 'new');

    const undo = store.undo('s1');
    expect(undo.restored).toBe(0);
    expect(undo.conflicts).toEqual([target]);
    expect(readFileSync(target, 'utf8')).toBe('new');
    expect(store.list()).toHaveLength(1);
  });

  it('frees the space when a session is emptied', async () => {
    const target = fixture.dir('cache');
    fixture.file('cache/x.bin', '12345');
    store.hold('s1', target, 5);

    const emptied = await store.empty('s1');
    expect(emptied).toEqual({ freedBytes: 5, errors: [] });
    expect(store.list()).toEqual([]);
    expect(readdirSync(holdingRoot)).toEqual([]);
    expect(existsSync(target)).toBe(false);
  });

  it('purges only sessions older than the retention period', async () => {
    store.hold('old', fixture.file('a.txt', 'aa'), 2);
    clock += 2 * DAY_MS;
    store.hold('new', fixture.file('b.txt', 'bbb'), 3);
    clock += 1.5 * DAY_MS;

    const purged = await store.purgeExpired(3);
    expect(purged.freedBytes).toBe(2);
    expect(store.list().map((session) => session.id)).toEqual(['new']);
  });

  it('reports already-gone and refuses paths it cannot hold on the same volume', () => {
    expect(store.hold('s1', join(fixture.root, 'missing'), 1)).toEqual({ status: 'already-gone' });
    expect(store.hold('s1', '\\\\server\\share\\file.txt', 1)).toEqual({
      status: 'failed',
      code: 'HOLD-UNSUPPORTED-PATH',
    });
    expect(store.list()).toEqual([]);
  });

  it('uses <drive>:\\.dust-holding for drives other than the system holding root', () => {
    const systemDrive = holdingRoot.slice(0, 3).toLowerCase();
    const other = systemDrive === 'z:\\' ? 'Y:\\' : 'Z:\\';
    expect(store.holdingRootFor(join(other, 'games', 'big.iso'))).toBe(join(other, HOLDING_DIR_NAME));
    expect(store.holdingRootFor(join(fixture.root, 'x'))).toBe(holdingRoot);
  });

  it('refuses Undo while the same session is being emptied, and never deletes through a link', async () => {
    const target = fixture.dir('held');
    fixture.file('held/a.txt', 'aaa');
    const outside = fixture.file('outside/keep.txt', 'keep');
    fixture.link('held/link', join(fixture.root, 'outside'));
    store.hold('s1', target, 3);

    const emptying = store.empty('s1');
    expect(store.undo('s1').errors).toEqual([{ path: 's1', code: 'HOLD-BUSY' }]);
    const emptied = await emptying;
    expect(emptied.freedBytes).toBe(3);
    // The link is refused, not followed, so the folder it points to is untouched and the session stays listed.
    expect(readFileSync(outside, 'utf8')).toBe('keep');
    expect(emptied.errors.map((error) => error.code)).toContain('ELINK');
    expect(store.list()).toHaveLength(1);
  });

  it('rejects session ids that could escape the manifest folder', () => {
    expect(() => store.hold('..\\evil', fixture.file('a.txt'), 0)).toThrow(/invalid holding session id/);
  });

  it('recovers pending entries after a crash from whichever side of the move exists', () => {
    const moved = fixture.file('moved.txt', 'm');
    const notMoved = fixture.file('not-moved.txt', 'n');
    store.hold('s1', moved, 1);
    store.hold('s1', notMoved, 1);

    // Simulate a crash: both entries pending, and the second rename never happened.
    const manifestPath = join(manifestDir, 's1.json');
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
      entries: { held: string; original: string; state: string }[];
    };
    for (const entry of manifest.entries) entry.state = 'pending';
    renameSync(manifest.entries[1]!.held, manifest.entries[1]!.original);
    writeFileSync(manifestPath, JSON.stringify(manifest));

    expect(store.recover()).toBe(2);
    expect(store.list()).toEqual([{ id: 's1', createdAt: clock, bytes: 1, items: 1 }]);
    expect(existsSync(notMoved)).toBe(true);
  });
});

describe('Cleaner with a holding area', () => {
  let fixture: Fixture;
  let ctx: RuleContext;
  let store: HoldingStore;

  beforeEach(() => {
    fixture = new Fixture();
    ctx = { root: fixture.root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };
    store = new HoldingStore({
      manifestDir: join(fixture.root, 'manifests'),
      systemHoldingRoot: join(fixture.root, 'local', HOLDING_DIR_NAME),
      now: () => 1000,
      hide: () => {},
    });
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('holds review items and still deletes safe items permanently', async () => {
    const safe = fixture.dir('safe');
    fixture.file('safe/a.txt', 'aaaa');
    const review = fixture.dir('review');
    fixture.file('review/b.txt', 'bbbbbb');

    const cleaner = new Cleaner({
      guard: { userProfile: 'C:\\Users\\x', userFolders: [] },
      makeId: () => 'plan-1',
      now: () => 1000,
      holding: store,
    });
    const rules = [
      makeRule({
        id: 'fixture',
        matches: [makeMatch({ path: safe, bytes: 4 }), makeMatch({ path: review, bytes: 6, grade: 'review' })],
      }),
    ];
    const plan = await cleaner.preview(rules, ctx);
    const report = await cleaner.execute(plan.id, { acknowledge: [review] });

    expect(report).toMatchObject({ deletedBytes: 4, heldBytes: 6, holdSessionId: 'plan-1' });
    expect(report.items.find((item) => item.path === review)).toMatchObject({ status: 'done', heldBytes: 6 });
    expect(existsSync(safe)).toBe(false);
    expect(existsSync(review)).toBe(false);

    store.undo('plan-1');
    expect(readFileSync(join(review, 'b.txt'), 'utf8')).toBe('bbbbbb');
  });

  it('reports no holding session when nothing was held', async () => {
    const safe = fixture.dir('safe');
    const cleaner = new Cleaner({ makeId: () => 'plan-2', holding: store, guard: { userFolders: [] } });
    const plan = await cleaner.preview([makeRule({ id: 'fixture', matches: [makeMatch({ path: safe })] })], ctx);
    const report = await cleaner.execute(plan.id);
    expect(report).toMatchObject({ heldBytes: 0, holdSessionId: null });
  });
});
