import { AggregateTree, TEMP_KEEP_NEWER_THAN_MS, actionForRule, createNodeFsProbe, validateRules } from '@dust/core';
import type {
  CategoryId,
  CleanupPlan,
  PlanItem,
  ProjectRecord,
  Rule,
  RuleContext,
  RuleMatch,
  SnapshotData,
} from '@dust/core';
import { describe, expect, it } from 'vitest';
import {
  isUnderAny,
  needsElevation,
  samePath,
  scopeRules,
  snapshotRules,
  subtractCategories,
  toCleanItemResult,
  toCleanPreview,
  toCleanReport,
} from '../src/main/host/cleanup';
import { withQuickBytes } from '../src/main/host/quick-figure';
import { summarizeCategories } from '../src/main/host/results';
import type { CleanReport } from '../src/shared/ipc';

function match(path: string, overrides: Partial<RuleMatch> = {}): RuleMatch {
  return {
    path,
    bytes: 1,
    grade: 'safe',
    recovery: { kind: 'junk', reason: 'fixture' },
    evidence: 'fixture',
    ...overrides,
  };
}

function rule(id: string, category: Rule['category'], matches: RuleMatch[]): Rule {
  return { id, category, title: id, action: { kind: 'delete-path' }, match: () => matches };
}

function planItem(path: string, overrides: Partial<PlanItem> = {}): PlanItem {
  return {
    ruleId: 'system-temp',
    category: 'temp',
    path,
    bytes: 10,
    grade: 'safe',
    recovery: { kind: 'junk', reason: 'junk' },
    evidence: 'evidence',
    action: { kind: 'delete-path' },
    ...overrides,
  };
}

function project(path: string, nodeModulesPath: string, overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    path,
    name: 'app',
    kind: 'project',
    packageManager: 'npm',
    pinned: false,
    workspaceCount: 0,
    nodeModules: { paths: [{ path: nodeModulesPath, bytes: 10 }], bytes: 10 },
    activity: { ms: 100, source: 'files' },
    recency: 'dead',
    restorability: { grade: 'green', reasons: [], restoreCommand: 'npm ci' },
    offered: true,
    evidence: ['npm'],
    ...overrides,
  };
}

function snapshot(overrides: Partial<SnapshotData> = {}): SnapshotData {
  return {
    schemaVersion: 2,
    rulesVersion: '1',
    root: 'C:\\',
    startedAt: 1,
    finishedAt: 2,
    status: 'complete',
    cleanedAt: null,
    disks: [],
    categories: [],
    matches: [],
    projects: [],
    folders: [],
    ...overrides,
  };
}

const ctx: RuleContext = { root: 'C:\\', tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() };

describe('path helpers', () => {
  it('compares and nests Windows paths case-insensitively', () => {
    expect(samePath('C:\\Temp\\', 'c:\\temp')).toBe(true);
    expect(isUnderAny('C:\\Users\\x\\Temp', ['C:\\Users'])).toBe(true);
    expect(isUnderAny('C:\\Users', ['C:\\Users'])).toBe(true);
    expect(isUnderAny('C:\\Users2', ['C:\\Users'])).toBe(false);
    expect(isUnderAny('C:\\Temp', ['C:\\'])).toBe(true);
    expect(isUnderAny('D:\\Temp', ['C:\\'])).toBe(false);
  });
});

describe('needsElevation', () => {
  it('flags paths under the Windows directory only', () => {
    expect(needsElevation('C:\\Windows\\Temp', { windowsDir: 'c:\\windows' })).toBe(true);
    expect(needsElevation('C:\\Users\\x\\AppData\\Local\\Temp', { windowsDir: 'C:\\Windows' })).toBe(false);
    expect(needsElevation('C:\\Windows\\Temp', {})).toBe(false);
  });
});

describe('scopeRules', () => {
  const rules = [
    rule('system-temp', 'temp', [match('C:\\Temp'), match('C:\\Windows\\Temp')]),
    rule('npm-project-modules', 'npm-projects', [match('C:\\dev\\app\\node_modules')]),
    rule('npm-project-modules-b', 'npm-projects', [match('C:\\dev\\other\\node_modules')]),
  ];

  it('takes safe items of the quick categories only, from a live scan and from a saved one', async () => {
    const nodeModules = 'C:\\dev\\app\\node_modules';
    const temp = 'C:\\Users\\x\\AppData\\Local\\Temp';
    const live: Rule[] = [
      rule('system-temp', 'temp', [
        match(temp),
        match('C:\\Windows\\Temp', { adminRequired: true }),
        // Called safe by an old saved scan; the plan would mark it Review.
        match('D:\\Temp'),
      ]),
      {
        ...rule('recycle-bin', 'recycle-bin', [match('C:\\$Recycle.Bin', { grade: 'review' })]),
        action: { kind: 'empty-recycle-bin' },
      },
      rule('detected-caches', 'app-caches', [match('C:\\Users\\x\\Cache'), match('C:\\Windows\\Cache')]),
      rule('detected-logs', 'logs', [match('C:\\Users\\x\\Logs', { grade: 'review' })]),
      rule('error-reports', 'logs', [
        match('C:\\Users\\x\\WER'),
        match('C:\\ProgramData\\WER', { adminRequired: true }),
      ]),
      rule('npm-project-modules', 'npm-projects', [match(nodeModules)]),
      rule('from-the-future', 'brand-new' as Rule['category'], [match('C:\\Users\\x\\New')]),
    ];
    const matches = (await Promise.all(live.map(async (entry) => ({ entry, found: await entry.match(ctx) })))).flatMap(
      ({ entry, found }) =>
        found.map((item) => ({
          path: item.path,
          ruleId: entry.id,
          category: entry.category,
          bytes: item.bytes,
          grade: item.grade,
          evidence: item.evidence,
          adminRequired: item.adminRequired,
        })),
    );
    const saved = snapshotRules(snapshot({ matches, projects: [project('C:\\dev\\app', nodeModules)] }), []);
    const env = {
      windowsDir: 'C:\\Windows',
      guard: { systemRoot: 'C:\\Windows', userProfile: 'C:\\Users\\x', localAppData: 'C:\\Users\\x\\AppData\\Local' },
    };

    for (const source of [live, saved]) {
      const scoped = scopeRules(source, 'quick', [], env);
      const paths = (await Promise.all(scoped.map((entry) => entry.match(ctx)))).flat().map((entry) => entry.path);
      expect(paths.sort()).toEqual(['C:\\$Recycle.Bin', temp, 'C:\\Users\\x\\Cache', 'C:\\Users\\x\\WER'].sort());
      expect(scoped.map((entry) => entry.category)).not.toContain('npm-projects');
    }
  });

  it('keeps only the exact path for row clean', async () => {
    const scoped = scopeRules(rules, 'row', ['c:\\windows\\temp'], {});
    const matches = await scoped[0]!.match(ctx);
    expect(matches.map((entry) => entry.path)).toEqual(['C:\\Windows\\Temp']);
  });

  it('keeps every exact path when several rows are selected', async () => {
    const scoped = scopeRules(rules, 'row', ['c:\\temp', 'c:\\windows\\temp'], {});
    const matches = await scoped[0]!.match(ctx);
    expect(matches.map((entry) => entry.path)).toEqual(['C:\\Temp', 'C:\\Windows\\Temp']);
  });

  it('keeps only the exact folders for dev clean, not what lies below a selected path', async () => {
    const around = scopeRules(rules, 'dev', ['C:\\dev\\app'], {});
    expect(await around[1]!.match(ctx)).toHaveLength(0);
    const scoped = scopeRules(rules, 'dev', ['c:\\dev\\app\\node_modules'], {});
    expect(await scoped[1]!.match(ctx)).toHaveLength(1);
    expect(await scoped[2]!.match(ctx)).toHaveLength(0);
  });

  it('returns nothing without a selection', () => {
    expect(scopeRules(rules, 'dev', [], {})).toEqual([]);
    expect(scopeRules(rules, 'row', [], {})).toEqual([]);
  });
});

describe('withQuickBytes', () => {
  it('counts exactly what Quick clean takes', async () => {
    const env = {
      windowsDir: 'C:\\Windows',
      guard: { systemRoot: 'C:\\Windows', userProfile: 'C:\\Users\\x', localAppData: 'C:\\Users\\x\\AppData\\Local' },
    };
    const found: Array<[string, CategoryId, string, Partial<RuleMatch>]> = [
      ['system-temp', 'temp', 'C:\\Users\\x\\AppData\\Local\\Temp', {}],
      ['system-temp', 'temp', 'D:\\Temp', {}],
      ['system-temp', 'temp', 'C:\\Windows\\Temp', { adminRequired: true }],
      ['recycle-bin', 'recycle-bin', 'C:\\$Recycle.Bin', { grade: 'review' }],
      ['error-reports', 'logs', 'C:\\ProgramData\\WER', { adminRequired: true }],
      ['crash-dumps', 'logs', 'C:\\Users\\x\\CrashDumps', {}],
      ['old-windows', 'logs', 'C:\\Windows\\Old', {}],
      ['detected-leftovers', 'temp', 'C:\\Users\\x\\a-updater', { grade: 'review' }],
      ['detected-caches', 'app-caches', 'C:\\Users\\x\\Cache', {}],
      ['detected-crashes', 'logs', 'C:\\Users\\x\\Dumps', {}],
      ['detected-logs', 'logs', 'C:\\Users\\x\\Logs', { grade: 'review' }],
      ['npm-project-modules', 'npm-projects', 'C:\\dev\\node_modules', {}],
    ];
    // Every item has its own power of two, so equal totals mean the same items.
    const items = found.map(([ruleId, category, path, rest], index) => ({
      ruleId,
      category,
      ...match(path, { ...rest, bytes: 2 ** index }),
    }));
    const rules = items.map((item) => ({
      ...rule(item.ruleId, item.category, [item]),
      action: actionForRule(item.ruleId),
    }));
    const taken = (
      await Promise.all(scopeRules(rules, 'quick', [], env).map((entry) => entry.match({} as RuleContext)))
    ).flat();

    const rows = withQuickBytes(summarizeCategories(items.map((item) => ({ ...item, items: 1 }))), items, env);
    const total = rows.reduce((sum, row) => sum + (row.quickBytes ?? 0), 0);
    expect(total).toBe(taken.reduce((sum, item) => sum + item.bytes, 0));
    expect(total).toBe(1 + 8 + 32 + 256 + 512);
  });
});

describe('snapshotRules', () => {
  it('keeps the administrator flag of a saved match, also outside the Windows folder', async () => {
    const saved = {
      ruleId: 'error-reports',
      category: 'logs',
      bytes: 1,
      grade: 'safe',
      evidence: 'x',
    } as const;
    const rules = snapshotRules(
      snapshot({
        matches: [
          { ...saved, path: 'C:\\ProgramData\\WER', adminRequired: true },
          { ...saved, path: 'C:\\Users\\x\\WER' },
        ],
      }),
      [],
    );
    const found = await rules[0]!.match(ctx);
    expect(found.map((entry) => entry.adminRequired)).toEqual([true, undefined]);
  });

  it('rebuilds one rule per rule id and restores recovery statements', async () => {
    const app = 'C:\\dev\\app';
    const base = snapshot({
      matches: [
        { path: 'C:\\Temp', ruleId: 'system-temp', category: 'temp', bytes: 10, grade: 'safe', evidence: 'temp' },
        {
          path: 'C:\\$Recycle.Bin',
          ruleId: 'recycle-bin',
          category: 'recycle-bin',
          bytes: 5,
          grade: 'review',
          evidence: 'bin',
        },
        {
          path: `${app}\\node_modules`,
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          bytes: 10,
          grade: 'safe',
          evidence: 'project',
        },
      ],
      projects: [project(app, `${app}\\node_modules`)],
    });

    const rules = snapshotRules(base, []);
    const byId = new Map(rules.map((entry) => [entry.id, entry]));
    expect([...byId.keys()]).toEqual(['npm-project-modules', 'recycle-bin', 'system-temp']);
    expect(byId.get('recycle-bin')?.action).toEqual({ kind: 'empty-recycle-bin' });
    expect(byId.get('npm-project-modules')?.action).toEqual({ kind: 'delete-path' });
    const limited = { kind: 'delete-path', keepNewerThanMs: TEMP_KEEP_NEWER_THAN_MS };
    expect(byId.get('system-temp')?.action).toEqual(limited);
    expect(() => validateRules(rules)).not.toThrow();
    for (const scope of ['quick', 'row'] as const) {
      expect(scopeRules(rules, scope, ['C:\\Temp'], {}).find((entry) => entry.id === 'system-temp')?.action).toEqual(
        limited,
      );
    }

    const projectMatch = (await byId.get('npm-project-modules')!.match(ctx))[0]!;
    expect(projectMatch.recovery).toEqual({ kind: 'regenerate', command: 'npm ci' });

    const tempMatch = (await byId.get('system-temp')!.match(ctx))[0]!;
    expect(tempMatch.recovery).toEqual({
      kind: 'junk',
      reason: 'Temporary files are recreated by the apps that need them',
    });
  });

  it('drops project matches for pinned or unoffered projects', async () => {
    const app = 'C:\\dev\\app';
    const nodeModules = `${app}\\node_modules`;
    const base = snapshot({
      matches: [
        {
          path: nodeModules,
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          bytes: 10,
          grade: 'safe',
          evidence: 'project',
        },
      ],
      projects: [project(app, nodeModules)],
    });

    expect(snapshotRules(base, [app])).toEqual([]);
    expect(snapshotRules(snapshot({ ...base, projects: [project(app, nodeModules, { offered: false })] }), [])).toEqual(
      [],
    );
  });

  it("drops an installed app's node_modules that an older snapshot still marks as offered", () => {
    const app = 'C:\\Program Files\\Docker\\Docker\\resources\\app';
    const nodeModules = `${app}\\node_modules`;
    const base = snapshot({
      matches: [
        {
          path: nodeModules,
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          bytes: 10,
          grade: 'safe',
          evidence: 'project',
        },
      ],
      projects: [project(app, nodeModules)],
    });

    expect(snapshotRules(base, [])).toEqual([]);
  });
});

describe('toCleanPreview', () => {
  it('maps plan items, totals, admin flags and refused entries', () => {
    const plan: CleanupPlan = {
      id: 'plan-1',
      createdAt: 5,
      items: [
        planItem('C:\\Windows\\Temp', { ruleId: 'system-temp' }),
        planItem('C:\\dev\\app\\node_modules', {
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          grade: 'review',
          recovery: { kind: 'regenerate', command: 'npm ci' },
          bytes: 30,
        }),
      ],
      totals: {
        bytes: 40,
        items: 2,
        bytesByGrade: { safe: 10, review: 30 },
        itemsByGrade: { safe: 1, review: 1 },
      },
      refused: [{ ruleId: 'system-temp', path: 'C:\\Windows', reason: 'protected-root' }],
    };

    const preview = toCleanPreview(plan, 'live', 'C:\\', 500, { windowsDir: 'C:\\Windows' });

    expect(preview.totals).toEqual({ bytes: 40, items: 2, reviewBytes: 30, reviewItems: 1 });
    expect(preview.items[0]).toMatchObject({ name: 'Temp', adminRequired: true, action: 'delete-path' });
    expect(preview.items[1]?.recovery).toEqual({ kind: 'regenerate', text: 'npm ci' });
    expect(preview.items[1]?.adminRequired).toBe(false);
    expect(preview.refused).toEqual([{ ruleId: 'system-temp', path: 'C:\\Windows', reason: 'protected-root' }]);
    expect(preview).toMatchObject({ planId: 'plan-1', root: 'C:\\', source: 'live', scanAgeMs: 500 });
  });
});

describe('toCleanReport and subtractCategories', () => {
  const plan: CleanupPlan = {
    id: 'plan-1',
    createdAt: 5,
    items: [
      planItem('C:\\Temp'),
      planItem('C:\\dev\\app\\node_modules', {
        ruleId: 'npm-project-modules',
        category: 'npm-projects',
        recovery: { kind: 'regenerate', command: 'npm ci' },
      }),
    ],
    totals: { bytes: 20, items: 2, bytesByGrade: { safe: 20, review: 0 }, itemsByGrade: { safe: 2, review: 0 } },
    refused: [],
  };

  it('joins plan items for category and restore commands', () => {
    const report = toCleanReport(
      plan,
      'dev',
      'C:\\',
      {
        planId: 'plan-1',
        startedAt: 1,
        finishedAt: 2,
        items: [
          {
            ruleId: 'system-temp',
            path: 'C:\\Temp',
            action: 'delete-path',
            status: 'done',
            plannedBytes: 10,
            deletedBytes: 10,
            skippedLocked: 0,
            errors: [],
          },
          {
            ruleId: 'npm-project-modules',
            path: 'C:\\dev\\app\\node_modules',
            action: 'delete-path',
            status: 'partial',
            plannedBytes: 10,
            deletedBytes: 4,
            skippedLocked: 1,
            errors: [],
          },
        ],
        deletedBytes: 14,
        skippedLocked: 1,
        itemErrors: 0,
        heldBytes: 0,
        holdSessionId: null,
      },
      0,
    );

    expect(report.items[0]).toMatchObject({ category: 'temp', restoreCommand: null, heldBytes: 0 });
    expect(report.items[1]).toMatchObject({ category: 'npm-projects', restoreCommand: 'npm ci', skippedLocked: 1 });
    expect(report).toMatchObject({ scope: 'dev', remainingReclaimableBytes: 0, cleanedAt: 2 });
  });

  it('passes on that a folder was kept and how many recent entries were, and keeps its category item', () => {
    const base = {
      ruleId: 'system-temp',
      path: 'C:\\Temp',
      action: 'delete-path' as const,
      status: 'done' as const,
      plannedBytes: 10,
      deletedBytes: 6,
      skippedLocked: 0,
      errors: [],
    };
    const kept = toCleanItemResult(plan, { ...base, folderKept: true, keptRecent: 3 });
    expect(kept).toMatchObject({ folderKept: true, keptRecent: 3 });
    const removed = toCleanItemResult(plan, base);
    expect(removed).not.toHaveProperty('folderKept');
    expect(removed).not.toHaveProperty('keptRecent');

    const categories = [{ ruleId: 'system-temp', category: 'temp', bytes: 10, items: 1 }];
    const report = { items: [kept] } as unknown as Parameters<typeof subtractCategories>[1];
    expect(subtractCategories(categories, report)[0]).toMatchObject({ bytes: 4, items: 1 });
  });

  it('reduces category bytes and item counts', () => {
    const coreReport: CleanReport = {
      planId: 'plan-1',
      scope: 'quick',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      items: [
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp',
          category: 'temp',
          action: 'delete-path',
          status: 'done',
          plannedBytes: 10,
          deletedBytes: 10,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp2',
          category: 'temp',
          action: 'delete-path',
          status: 'partial',
          plannedBytes: 10,
          deletedBytes: 4,
          skippedLocked: 1,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
      ],
      deletedBytes: 14,
      skippedLocked: 1,
      itemErrors: 0,
      remainingReclaimableBytes: 0,
      cleanedAt: 2,
      heldBytes: 0,
      holdSessionId: null,
    };

    const updated = subtractCategories(
      [
        { ruleId: 'system-temp', category: 'temp', bytes: 30, items: 3 },
        { ruleId: 'detected-caches', category: 'app-caches', bytes: 5, items: 1 },
      ],
      coreReport,
    );

    expect(updated[0]).toEqual({ ruleId: 'system-temp', category: 'temp', bytes: 16, items: 2 });
    expect(updated[1]).toEqual({ ruleId: 'detected-caches', category: 'app-caches', bytes: 5, items: 1 });
  });

  it('reduces already-gone bytes by plannedBytes and the item count by one', () => {
    const coreReport: CleanReport = {
      planId: 'plan-1',
      scope: 'quick',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      items: [
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp',
          category: 'temp',
          action: 'delete-path',
          status: 'already-gone',
          plannedBytes: 10,
          deletedBytes: 0,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
      ],
      deletedBytes: 0,
      skippedLocked: 0,
      itemErrors: 0,
      remainingReclaimableBytes: 0,
      cleanedAt: 2,
      heldBytes: 0,
      holdSessionId: null,
    };

    const updated = subtractCategories([{ ruleId: 'system-temp', category: 'temp', bytes: 30, items: 3 }], coreReport);

    expect(updated[0]).toEqual({ ruleId: 'system-temp', category: 'temp', bytes: 20, items: 2 });
  });

  it('uses deletedBytes for done and partial items', () => {
    const coreReport: CleanReport = {
      planId: 'plan-1',
      scope: 'quick',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      items: [
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp',
          category: 'temp',
          action: 'delete-path',
          status: 'done',
          plannedBytes: 20,
          deletedBytes: 8,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp2',
          category: 'temp',
          action: 'delete-path',
          status: 'partial',
          plannedBytes: 10,
          deletedBytes: 5,
          skippedLocked: 1,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
      ],
      deletedBytes: 13,
      skippedLocked: 1,
      itemErrors: 0,
      remainingReclaimableBytes: 0,
      cleanedAt: 2,
      heldBytes: 0,
      holdSessionId: null,
    };

    const updated = subtractCategories([{ ruleId: 'system-temp', category: 'temp', bytes: 30, items: 3 }], coreReport);

    expect(updated[0]).toEqual({ ruleId: 'system-temp', category: 'temp', bytes: 17, items: 2 });
  });

  it('handles mixed done, partial and already-gone items across rules', () => {
    const coreReport: CleanReport = {
      planId: 'plan-1',
      scope: 'quick',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      items: [
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp',
          category: 'temp',
          action: 'delete-path',
          status: 'done',
          plannedBytes: 10,
          deletedBytes: 10,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
        {
          ruleId: 'system-temp',
          path: 'C:\\Temp2',
          category: 'temp',
          action: 'delete-path',
          status: 'partial',
          plannedBytes: 10,
          deletedBytes: 4,
          skippedLocked: 1,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
        {
          ruleId: 'detected-caches',
          path: 'C:\\cache\\x',
          category: 'app-caches',
          action: 'delete-path',
          status: 'already-gone',
          plannedBytes: 7,
          deletedBytes: 0,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
          heldBytes: 0,
        },
      ],
      deletedBytes: 14,
      skippedLocked: 1,
      itemErrors: 0,
      remainingReclaimableBytes: 0,
      cleanedAt: 2,
      heldBytes: 0,
      holdSessionId: null,
    };

    const updated = subtractCategories(
      [
        { ruleId: 'system-temp', category: 'temp', bytes: 40, items: 4 },
        { ruleId: 'detected-caches', category: 'app-caches', bytes: 10, items: 2 },
      ],
      coreReport,
    );

    expect(updated[0]).toEqual({ ruleId: 'system-temp', category: 'temp', bytes: 26, items: 3 });
    expect(updated[1]).toEqual({ ruleId: 'detected-caches', category: 'app-caches', bytes: 3, items: 1 });
  });
});
