import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Cleaner } from '../src/cleaner/cleaner';
import type { RuleContext } from '../src/rules/types';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import { Fixture } from './fixtures';
import { makeMatch, makeRule } from './rule-fixtures';

describe('Cleaner', () => {
  let fixture: Fixture;
  let ctx: RuleContext;

  beforeEach(() => {
    fixture = new Fixture();
    ctx = { root: fixture.root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };
  });

  afterEach(() => {
    fixture.cleanup();
  });

  function makeCleaner(): Cleaner {
    return new Cleaner({
      guard: { userProfile: 'C:\\Users\\x', userFolders: [] },
      makeId: () => 'plan-1',
      now: () => 1000,
    });
  }

  it('previews and executes a plan, deleting files and reporting bytes', async () => {
    const junk = fixture.dir('junk');
    fixture.file('junk/a.txt', 'aaaaa');
    fixture.file('junk/b.txt', 'bbbbbbb');

    const cleaner = makeCleaner();
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: junk, bytes: 12 })] })];
    const plan = await cleaner.preview(rules, ctx);
    expect(plan.items).toHaveLength(1);

    const report = await cleaner.execute(plan.id);
    expect(report.deletedBytes).toBe(12);
    expect(report.skippedLocked).toBe(0);
    expect(report.items[0]).toMatchObject({ ruleId: 'fixture', status: 'done' });
    expect(existsSync(junk)).toBe(false);
  });

  it('leaves skipped items alone, without asking about them', async () => {
    const junk = fixture.dir('junk');
    const other = fixture.dir('other');
    const cleaner = makeCleaner();
    const matches = [makeMatch({ path: junk }), makeMatch({ path: other, grade: 'review' })];
    const plan = await cleaner.preview([makeRule({ id: 'fixture', matches })], ctx);
    const report = await cleaner.execute(plan.id, { skip: [other.toUpperCase()] });
    expect(report.items.map((item) => item.path)).toEqual([junk]);
    expect(existsSync(other)).toBe(true);
  });

  it('reports every deleted file, and stops before the next one when asked', async () => {
    const first = fixture.dir('first');
    const second = fixture.dir('second');
    for (const name of ['a', 'b', 'c']) fixture.file(`first/${name}.txt`, 'xxxx');
    fixture.file('second/d.txt', 'xxxx');
    const cleaner = makeCleaner();
    const matches = [makeMatch({ path: first }), makeMatch({ path: second })];
    const plan = await cleaner.preview([makeRule({ id: 'fixture', matches })], ctx);
    const stop = new AbortController();
    const files: string[] = [];
    const started: string[] = [];
    const report = await cleaner.execute(plan.id, {
      signal: stop.signal,
      onStart: (item) => started.push(item.path),
      onFile: (path) => {
        files.push(path);
        if (files.length === 2) stop.abort();
      },
    });
    expect(files).toHaveLength(2);
    expect(started).toEqual([first]);
    expect(report).toMatchObject({ stopped: true, deletedBytes: 8, itemErrors: 0 });
    // Only what was started is reported, and what is left of it is still there.
    expect(report.items).toMatchObject([{ path: first, status: 'partial', stopped: true }]);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(join(second, 'd.txt'))).toBe(true);
  });

  it('does not let an observer that throws end the clean', async () => {
    const junk = fixture.dir('junk');
    fixture.file('junk/a.txt', 'a');
    const cleaner = makeCleaner();
    const plan = await cleaner.preview([makeRule({ id: 'fixture', matches: [makeMatch({ path: junk })] })], ctx);
    const report = await cleaner.execute(plan.id, {
      onFile: () => {
        throw new Error('view closed');
      },
    });
    expect(report.items[0]).toMatchObject({ status: 'done' });
    expect(report.stopped).toBeUndefined();
  });

  it('rejects unknown and replayed plan tokens', async () => {
    const cleaner = makeCleaner();
    await expect(cleaner.execute('nope')).rejects.toMatchObject({ code: 'unknown-plan' });

    const junk = fixture.dir('junk');
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: junk })] })];
    const plan = await cleaner.preview(rules, ctx);
    await cleaner.execute(plan.id);
    await expect(cleaner.execute(plan.id)).rejects.toMatchObject({ code: 'consumed-plan' });
  });

  it('requires an explicit acknowledge for review-grade items', async () => {
    const file = fixture.file('review.txt', 'abc');
    const cleaner = makeCleaner();
    const rules = [
      makeRule({
        id: 'reviewer',
        matches: [
          makeMatch({
            path: file,
            bytes: 3,
            grade: 'review',
            recovery: { kind: 'regenerate', command: 'npm ci' },
          }),
        ],
      }),
    ];
    const plan = await cleaner.preview(rules, ctx);

    await expect(cleaner.execute(plan.id)).rejects.toMatchObject({
      code: 'unacknowledged-review',
    });
    expect(existsSync(file)).toBe(true);

    const report = await cleaner.execute(plan.id, { acknowledge: [file] });
    expect(report.deletedBytes).toBe(3);
    expect(existsSync(file)).toBe(false);
  });

  it('reports already-gone items without failing the batch', async () => {
    const file = fixture.file('vanishing.txt', 'abcd');
    const cleaner = makeCleaner();
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: file, bytes: 4 })] })];
    const plan = await cleaner.preview(rules, ctx);
    fixture.cleanup();
    fixture = new Fixture();
    ctx = { root: fixture.root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };

    const report = await cleaner.execute(plan.id);
    expect(report.items[0]?.status).toBe('already-gone');
    expect(report.deletedBytes).toBe(0);
  });

  it('streams per-item results through onItem', async () => {
    const dir = fixture.dir('junk');
    fixture.file('junk/a.txt', 'aa');
    const cleaner = makeCleaner();
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: dir, bytes: 2 })] })];
    const plan = await cleaner.preview(rules, ctx);

    const seen: string[] = [];
    await cleaner.execute(plan.id, { onItem: (result) => seen.push(`${result.ruleId}:${result.status}`) });
    expect(seen).toEqual(['fixture:done']);
  });

  it('does not execute an unacknowledged plan even partially', async () => {
    const first = fixture.file('first.txt', 'aa');
    const second = fixture.file('second.txt', 'bb');
    const cleaner = makeCleaner();
    const rules = [
      makeRule({
        id: 'mixed',
        matches: [
          makeMatch({ path: first, bytes: 2, grade: 'safe' }),
          makeMatch({ path: second, bytes: 2, grade: 'review', recovery: { kind: 'junk', reason: 'doomed' } }),
        ],
      }),
    ];
    const plan = await cleaner.preview(rules, ctx);
    await expect(cleaner.execute(plan.id)).rejects.toMatchObject({ code: 'unacknowledged-review' });
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  it('matches review acknowledgements despite trailing-separator mismatch in either direction', async () => {
    const first = fixture.file('stale-a.tmp', 'abc');
    const second = fixture.file('stale-b.tmp', 'def');
    const cleaner = makeCleaner();
    const rules = [
      makeRule({
        id: 'reviewer',
        matches: [
          makeMatch({
            path: first,
            bytes: 3,
            grade: 'review',
            recovery: { kind: 'regenerate', command: 'npm ci' },
          }),
        ],
      }),
    ];
    const plan = await cleaner.preview(rules, ctx);
    const report = await cleaner.execute(plan.id, { acknowledge: [`${first}\\`] });
    expect(report.deletedBytes).toBe(3);
    expect(existsSync(first)).toBe(false);

    const trailingRules = [
      makeRule({
        id: 'reviewer',
        matches: [
          makeMatch({
            path: `${second}\\`,
            bytes: 3,
            grade: 'review',
            recovery: { kind: 'regenerate', command: 'npm ci' },
          }),
        ],
      }),
    ];
    const trailingPlan = await cleaner.preview(trailingRules, ctx);
    expect(trailingPlan.items[0]?.path).toBe(second);
    const trailingReport = await cleaner.execute(trailingPlan.id, { acknowledge: [second] });
    expect(trailingReport.deletedBytes).toBe(3);
    expect(existsSync(second)).toBe(false);
  });

  it('still returns a complete report when onItem throws', async () => {
    const first = fixture.file('first.txt', 'aa');
    const second = fixture.file('second.txt', 'bb');
    const cleaner = makeCleaner();
    const rules = [
      makeRule({
        id: 'fixture',
        matches: [makeMatch({ path: first, bytes: 2 }), makeMatch({ path: second, bytes: 2 })],
      }),
    ];
    const plan = await cleaner.preview(rules, ctx);

    let calls = 0;
    const report = await cleaner.execute(plan.id, {
      onItem: () => {
        calls += 1;
        if (calls === 1) throw new Error('observer boom');
      },
    });
    expect(calls).toBe(2);
    expect(report.items).toHaveLength(2);
    expect(report.items.every((item) => item.status === 'done')).toBe(true);
    expect(report.deletedBytes).toBe(4);
    expect(report.itemErrors).toBe(0);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(false);
  });

  it('leaves a junction target untouched when a cleaned folder contains a junction', async (testCtx) => {
    const real = fixture.file('real/data.bin', '1234567890');
    const junk = fixture.dir('junk');
    fixture.file('junk/a.txt', 'aaa');
    try {
      fixture.link('junk/alias', join(fixture.root, 'real'));
    } catch {
      testCtx.skip();
      return;
    }

    const cleaner = makeCleaner();
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: junk, bytes: 3 })] })];
    const plan = await cleaner.preview(rules, ctx);
    const report = await cleaner.execute(plan.id);

    expect(existsSync(real)).toBe(true);
    expect(existsSync(join(junk, 'a.txt'))).toBe(false);
    expect(report.items[0]?.errors.some((error) => error.code === 'ELINK')).toBe(true);
  });

  it('keeps the event loop free while a large tree is deleted', async () => {
    const junk = fixture.dir('big');
    for (let folder = 0; folder < 20; folder += 1) {
      for (let file = 0; file < 50; file += 1) fixture.file(`big/d${folder}/f${file}.txt`, 'x');
    }

    const cleaner = makeCleaner();
    const rules = [makeRule({ id: 'fixture', matches: [makeMatch({ path: junk, bytes: 1000 })] })];
    const plan = await cleaner.preview(rules, ctx);

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 0);
    const report = await cleaner.execute(plan.id);
    clearInterval(timer);

    expect(report.deletedBytes).toBe(1000);
    expect(existsSync(junk)).toBe(false);
    expect(ticks).toBeGreaterThan(0);
  }, 30_000);
});
