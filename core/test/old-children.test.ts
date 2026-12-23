import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, readFileSync, utimesSync } from 'node:fs';
import type { Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TEMP_KEEP_NEWER_THAN_MS, actionForRule } from '../src/cleaner/action';
import { Cleaner } from '../src/cleaner/cleaner';
import { executeItem, executeItemAsync } from '../src/cleaner/executor';
import { HoldingStore } from '../src/cleaner/holding';
import { deleteOldChildrenAsync, isOldEntry } from '../src/cleaner/old-children';
import type { PlanItem } from '../src/cleaner/plan';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import { Fixture } from './fixtures';
import { makeMatch, makeRule } from './rule-fixtures';

const HOUR = 60 * 60 * 1000;
const LIMIT = TEMP_KEEP_NEWER_THAN_MS;
const guard = { userProfile: 'C:\\Users\\x', userFolders: [], knownFolders: [] };

describe('deleting the old contents of a folder', () => {
  let fixture: Fixture;
  let temp: string;
  // Created and changed times cannot be set from here, so the clock moves instead: files made now are two days old.
  const clock = Date.now() + 48 * HOUR;
  const now = (): number => clock;
  const old = (rel: string, content = 'old'): string => fixture.file(rel, content, Date.now() - 100 * HOUR);
  const recent = (rel: string, content = 'new'): string => fixture.file(rel, content, clock - HOUR);
  /** lstat with other times for one file. */
  const withTimes =
    (name: string, times: Partial<Stats>) =>
    async (path: string): Promise<Stats> => {
      const stat = await lstat(path);
      return basename(path) === name ? Object.assign(stat, times) : stat;
    };

  beforeEach(() => {
    fixture = new Fixture();
    temp = fixture.dir('Temp');
  });

  afterEach(() => {
    fixture.cleanup();
  });

  function item(overrides: Partial<PlanItem> = {}): PlanItem {
    return {
      ruleId: 'system-temp',
      category: 'temp',
      path: temp,
      bytes: 0,
      grade: 'safe',
      recovery: { kind: 'junk', reason: 'fixture' },
      evidence: 'fixture',
      action: actionForRule('system-temp'),
      ...overrides,
    };
  }

  it('deletes old children, keeps new ones and never removes the folder itself', async () => {
    old('Temp/a.tmp', 'aaaa');
    old('Temp/pack/deep/b.tmp', 'bbbbbb');
    recent('Temp/new.tmp');

    const result = await executeItemAsync(item(), { guard, now });

    expect(result).toMatchObject({ status: 'done', deletedBytes: 10, keptRecent: 1, folderKept: true, errors: [] });
    expect(await readdir(temp)).toEqual(['new.tmp']);
    expect(await executeItemAsync(item(), { guard, now: () => clock + LIMIT })).toMatchObject({ deletedBytes: 3 });
    expect(await readdir(temp)).toEqual([]);
  });

  it('keeps everything made just now, whatever the modified time says', async () => {
    old('Temp/setup/extracted.dll');
    const outcome = await deleteOldChildrenAsync(temp, LIMIT);
    expect(outcome).toMatchObject({ status: 'done', deletedBytes: 0, keptRecent: 1 });
    expect(existsSync(join(temp, 'setup', 'extracted.dll'))).toBe(true);
  });

  it('keeps an old folder with one new file deep inside, untouched', async () => {
    old('Temp/pack/a.tmp');
    old('Temp/pack/one/two/b.tmp');
    recent('Temp/pack/one/two/three/new.tmp');

    const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now });

    expect(outcome).toMatchObject({ status: 'done', deletedBytes: 0, keptRecent: 1 });
    expect(existsSync(join(temp, 'pack', 'a.tmp'))).toBe(true);
    expect(existsSync(join(temp, 'pack', 'one', 'two', 'b.tmp'))).toBe(true);
  });

  it.each([
    ['created', { birthtimeMs: clock - HOUR }],
    ['changed', { ctimeMs: clock - HOUR }],
    ['future modified', { mtimeMs: clock + HOUR }],
    ['unknown', { mtimeMs: Number.NaN }],
  ])('keeps a folder when a file in it has a new %s time', async (_name, times) => {
    old('Temp/pack/deep/file.dll');
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now, lstat: withTimes('file.dll', times) });
    expect(outcome).toMatchObject({ status: 'done', deletedBytes: 0, keptRecent: 1 });
    expect(existsSync(join(temp, 'pack', 'deep', 'file.dll'))).toBe(true);
  });

  it('keeps a child when something in it cannot be read, and goes on with the others', async () => {
    old('Temp/pack/a.tmp');
    old('Temp/pack/closed/b.tmp');
    old('Temp/z.tmp');
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, {
      now,
      readdir: async (path) => {
        if (basename(path) === 'closed') throw Object.assign(new Error('denied'), { code: 'EPERM' });
        return readdir(path);
      },
    });
    expect(outcome).toMatchObject({ status: 'done', deletedBytes: 3, keptRecent: 1, errors: [] });
    expect(existsSync(join(temp, 'pack', 'a.tmp'))).toBe(true);
    expect(existsSync(join(temp, 'z.tmp'))).toBe(false);
  });

  it('stops when a file turns new between the check and the delete', async () => {
    old('Temp/pack/a.tmp');
    old('Temp/pack/b.tmp');
    let looks = 0;
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, {
      now,
      lstat: async (path) => {
        if (basename(path) === 'a.tmp') {
          looks += 1;
          if (looks === 2) utimesSync(path, clock / 1000, clock / 1000);
        }
        return lstat(path);
      },
    });
    expect(outcome).toMatchObject({ deletedBytes: 0, keptRecent: 1 });
    expect(existsSync(join(temp, 'pack', 'a.tmp'))).toBe(true);
    expect(existsSync(join(temp, 'pack', 'b.tmp'))).toBe(true);
  });

  it('never follows a junction, directly in the folder or deeper', async () => {
    old('real/data.bin', '1234567890');
    old('Temp/pack/a.tmp');
    fixture.link('Temp/alias', join(fixture.root, 'real'));
    fixture.link('Temp/pack/inner', join(fixture.root, 'real'));

    const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now });

    expect(outcome.status).toBe('partial');
    expect(outcome.errors.map((error) => error.code)).toEqual(['ELINK', 'ELINK']);
    expect(existsSync(join(fixture.root, 'real', 'data.bin'))).toBe(true);
    expect(existsSync(join(temp, 'alias'))).toBe(true);
    expect(existsSync(join(temp, 'pack', 'a.tmp'))).toBe(false);
  });

  it('refuses a folder that is a link, or is reached through one', async () => {
    old('real/sub/data.bin');
    const link = fixture.link('link', join(fixture.root, 'real'));
    for (const target of [link, join(link, 'sub')]) {
      const outcome = await deleteOldChildrenAsync(target, LIMIT, { now });
      expect(outcome).toMatchObject({ status: 'failed', errors: [{ code: 'ELINK' }] });
    }
    expect(existsSync(join(fixture.root, 'real', 'sub', 'data.bin'))).toBe(true);
  });

  it('removes hard-linked files together', async () => {
    const first = old('Temp/build/a.o', '12345');
    linkSync(first, join(temp, 'build', 'b.o'));
    // Losing one name updates the changed time of the file, here to a moment that is new for the moved clock.
    let removed = false;
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, {
      now,
      lstat: async (path) => {
        const stat = await lstat(path);
        removed ||= !existsSync(first);
        return removed && basename(path) === 'b.o' ? Object.assign(stat, { ctimeMs: clock }) : stat;
      },
    });
    expect(outcome).toMatchObject({ status: 'done', keptRecent: 0 });
    expect(await readdir(temp)).toEqual([]);
  });

  it('leaves a running program and reports it as in use', async () => {
    fixture.dir('Temp/app');
    const exe = join(temp, 'app', 'sleeper.exe');
    copyFileSync(process.execPath, exe);
    old('Temp/app/free.txt', 'defg');
    const child = spawn(exe, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exit = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('sleeper never became ready')), 15_000);
        child.on('error', reject);
        child.stdout?.on('data', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now });
      expect(outcome).toMatchObject({ status: 'partial', skippedLocked: 1, deletedBytes: 4 });
      expect(existsSync(exe)).toBe(true);
    } finally {
      child.kill();
      await exit;
    }
  }, 30_000);

  it('keeps a session Temp folder that is inside the target', async () => {
    const session = fixture.dir('Temp/2');
    old('Temp/2/a.tmp');
    old('Temp/b.tmp');
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now, guard: { tempRoots: [session] } });
    expect(outcome).toMatchObject({ keptRecent: 1, deletedBytes: 3 });
    expect(await readdir(temp)).toEqual(['2']);
  });

  it('refuses an unusable limit, a missing limit for the Temp rule, and the blocking delete', async () => {
    old('Temp/a.tmp');
    for (const limit of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const result = await executeItemAsync(
        item({ ruleId: 'fixture', action: { kind: 'delete-path', keepNewerThanMs: limit } }),
        { guard, now },
      );
      expect(result, String(limit)).toMatchObject({ status: 'failed', errors: [{ code: 'INVALID-AGE-LIMIT' }] });
    }
    const unlimited = item({ action: { kind: 'delete-path' } });
    const code = 'GUARD-TEMP-WITHOUT-LIMIT';
    expect(await executeItemAsync(unlimited, { guard, now })).toMatchObject({ errors: [{ code }] });
    expect(executeItem(unlimited, { guard })).toMatchObject({ errors: [{ code }] });
    const byPath = { guard: { ...guard, tempRoots: [temp] } };
    expect(await executeItemAsync({ ...unlimited, ruleId: 'fixture' }, byPath)).toMatchObject({ errors: [{ code }] });
    expect(executeItem(item(), { guard })).toMatchObject({ errors: [{ code: 'AGE-LIMIT-NEEDS-ASYNC' }] });
    expect(existsSync(join(temp, 'a.tmp'))).toBe(true);
  });

  it('lets other work run while a large folder is cleaned', async () => {
    for (let index = 0; index < 1500; index += 1) old(`Temp/f${index}.tmp`, 'x');
    let turns = 0;
    let running = true;
    const count = (): void => {
      turns += 1;
      if (running) setImmediate(count);
    };
    setImmediate(count);
    const outcome = await deleteOldChildrenAsync(temp, LIMIT, { now });
    running = false;
    expect(outcome.deletedBytes).toBe(1500);
    expect(turns).toBeGreaterThan(1000);
  }, 30_000);

  it('holds old children of a review folder one by one, and can put them back', async () => {
    old('Temp/pack/a.tmp', 'aaaa');
    old('Temp/b.tmp', 'bb');
    recent('Temp/new.tmp');
    const holding = new HoldingStore({
      manifestDir: join(fixture.root, 'manifests'),
      systemHoldingRoot: join(fixture.root, 'holding'),
    });
    const cleaner = new Cleaner({ guard, now, holding, makeId: () => 'plan-1' });
    const rule = makeRule({
      id: 'fixture',
      action: actionForRule('system-temp'),
      matches: [makeMatch({ path: temp, bytes: 6, grade: 'review' })],
    });
    const ctx = { root: fixture.root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };
    const plan = await cleaner.preview([rule], ctx);
    const report = await cleaner.execute(plan.id, { acknowledge: [temp] });

    expect(report).toMatchObject({ deletedBytes: 0, heldBytes: 6, keptRecent: 1, holdSessionId: 'plan-1' });
    expect(report.items[0]).toMatchObject({ status: 'done', folderKept: true, keptRecent: 1 });
    expect(await readdir(temp)).toEqual(['new.tmp']);
    expect(holding.undo('plan-1')).toMatchObject({ restored: 2, conflicts: [], errors: [] });
    expect(readFileSync(join(temp, 'pack', 'a.tmp'), 'utf8')).toBe('aaaa');
  });
});

describe('isOldEntry', () => {
  it('needs every time to be old, known and in the past', () => {
    const times = { mtimeMs: 1000, birthtimeMs: 1000, ctimeMs: 1000 };
    expect(isOldEntry(times, 1100, 100)).toBe(true);
    expect(isOldEntry(times, 1099, 100)).toBe(false);
    expect(isOldEntry({ ...times, ctimeMs: 1050 }, 1100, 100)).toBe(false);
    expect(isOldEntry({ mtimeMs: 0, birthtimeMs: 0, ctimeMs: 0 }, 1100, 100)).toBe(false);
  });
});
