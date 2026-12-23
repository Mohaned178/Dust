import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join, parse } from 'node:path';
import { AggregateTree, HoldingStore, SnapshotStore, buildSnapshot, volumeRootOf } from '@dust/core';
import type {
  InstalledAppsSnapshot,
  ProjectOptions,
  Rule,
  RuleContext,
  RuleEnv,
  SystemInfoStatic,
  VolumeInfo,
} from '@dust/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { scopeRules, snapshotRules } from '../src/main/host/cleanup';
import type { DuplicateTools } from '../src/main/host/duplicates';
import { createHoldingService } from '../src/main/host/holding-host';
import { registerIpcHandlers } from '../src/main/ipc';
import { createEngineHost } from '../src/main/host/engine-host';
import { CATEGORY_ORDER } from '../src/shared/categories';
import { IPC } from '../src/shared/ipc';
import type { CleanPreview, ScanEvent } from '../src/shared/ipc';
import { FakeSession, emptyScanResult, nextEvent } from './fakes';
import { TempTree } from './fixtures';

function ruleEnvFor(root: string): RuleEnv {
  return {
    temp: join(root, 'local', 'Temp'),
    localAppData: join(root, 'local'),
    appData: join(root, 'roaming'),
    userProfile: join(root, 'profile'),
    windowsDir: join(root, 'windows'),
    programData: join(root, 'program-data'),
  };
}

const MB = 1024 * 1024;

/** A web cache with the files and headers of a real one. */
function webCache(tree: { root: string }, rel: string): { path: string; bytes: number } {
  const path = join(tree.root, rel);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'index'), Buffer.concat([Buffer.from('c3ca03c1', 'hex'), Buffer.alloc(2 * MB)]));
  writeFileSync(join(path, 'data_0'), Buffer.from('c3ca04c1', 'hex'));
  return { path, bytes: 2 * MB + 8 };
}

function tempRule(root: string): Rule {
  return {
    id: 'fixture-temp',
    category: 'temp',
    title: 'Fixture temp',
    action: { kind: 'delete-path' },
    match: (ctx: RuleContext) => {
      const path = join(root, 'temp');
      return [
        {
          path,
          bytes: ctx.tree.get(path)?.bytes ?? 0,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture junk' },
          evidence: 'fixture',
        },
      ];
    },
  };
}

describe('createEngineHost', () => {
  let tree: TempTree;
  let storeTree: TempTree;
  let store: SnapshotStore;

  beforeEach(() => {
    tree = new TempTree();
    storeTree = new TempTree();
    store = new SnapshotStore({
      snapshotPath: join(storeTree.root, 'snapshot.json'),
      userPath: join(storeTree.root, 'user.json'),
    });
  });

  afterEach(() => {
    tree.cleanup();
    storeTree.cleanup();
  });

  function volumeList(): VolumeInfo[] {
    return [{ root: volumeRootOf(tree.root)!, label: 'Fixtures', driveType: 'fixed', mediaType: 'unknown' }];
  }

  it('runs a real scan end to end and persists the snapshot', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    tree.file('proj/package.json', JSON.stringify({ name: 'proj' }));
    tree.file('proj/package-lock.json', '{}');
    tree.file('proj/node_modules/dep/index.js', '0123');

    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [{ volume: volumeList()[0]!.root, label: 'Fixtures', totalBytes: 1000, freeBytes: 400 }],
      createRules: () => [tempRule(tree.root)],
    });

    const finished = nextEvent(host, 'finished');
    const started = await host.startAnalyze(tree.root);
    expect(started.ok).toBe(true);

    const event = await finished;
    expect(event).toMatchObject({
      type: 'finished',
      status: 'complete',
      saved: true,
      projects: 1,
      reclaimableBytes: 10,
    });

    // The summary lists each match once, sized by what the rule counted.
    const summary = host.getResultsSummary(tree.root);
    expect(summary.source).toBe('live');
    expect(summary.contributors.temp.map((row) => row.bytes)).toEqual([10]);

    const loaded = store.load();
    expect(loaded.kind).toBe('ok');
    if (loaded.kind !== 'ok') return;
    expect(loaded.snapshot.root).toBe(tree.root);
    expect(loaded.snapshot.categories).toEqual([{ ruleId: 'fixture-temp', category: 'temp', bytes: 10, items: 1 }]);
    expect(loaded.snapshot.projects.map((project) => project.name)).toContain('proj');
    expect(loaded.snapshot.folders.some((folder) => folder.path === join(tree.root, 'temp'))).toBe(true);

    const card = (await host.getDashboard()).volumes.find(
      (volume) => volume.root.toLowerCase() === volumeList()[0]!.root.toLowerCase(),
    );
    expect(card?.lastAnalyzedAt).not.toBeNull();
    expect(card?.reclaimableBytes).toBe(10);
  });

  it('detects caches by their layout and keeps what it cannot offer as information', async () => {
    const cache = webCache(tree, 'local/Acme/Default/Cache');
    tree.file('local/Acme/Media Cache/clip.mp4', 'v'.repeat(11 * MB));

    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [{ volume: volumeList()[0]!.root, label: 'Fixtures', totalBytes: 1000, freeBytes: 400 }],
      createRules: () => [],
      listInstalledApps: async () => ({ apps: [], trusted: true }),
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    const event = await finished;
    expect(event).toMatchObject({ type: 'finished', status: 'complete', saved: true, reclaimableBytes: cache.bytes });

    const loaded = store.load();
    expect(loaded.kind).toBe('ok');
    if (loaded.kind !== 'ok') return;
    expect(loaded.snapshot.matches.map((match) => match.ruleId)).toEqual(['detected-caches']);
    expect(loaded.snapshot.matches[0]).toMatchObject({ grade: 'safe', origin: 'detected' });

    const findings = loaded.snapshot.findings ?? [];
    expect(findings.map((finding) => finding.path)).toEqual([join(tree.root, 'local', 'Acme', 'Media Cache')]);
    expect(findings[0]!.reason).toContain('pictures, video or music');
    expect(findings.every((finding) => finding.grade === 'review')).toBe(true);

    const results = host.getResults(tree.root);
    const cacheRow = results.rows.find((row) => row.path === cache.path);
    expect(cacheRow).toMatchObject({ action: { ruleId: 'detected-caches', origin: 'detected' } });

    const leftoverRow = results.rows.find((row) => row.path.endsWith('Media Cache'));
    expect(leftoverRow).toMatchObject({ detected: true, action: null, grade: 'review' });
  });

  it('keeps how items come back, who can remove them and what Quick clean takes, after a reload', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    const item = (rel: string, bytes: number, rest: object = {}) => ({
      path: tree.file(`${rel}/a.bin`, 'x'.repeat(bytes)).slice(0, -6),
      bytes,
      grade: 'safe' as const,
      recovery: { kind: 'junk' as const, reason: 'Windows makes new reports' },
      evidence: 'fixture',
      ...rest,
    });
    const reports = [
      item('reports', 5),
      item('shared', 7, { adminRequired: true }),
      item('old', 11, { grade: 'review', recovery: { kind: 'regenerate', command: 'make reports' } }),
    ];
    const reportRule: Rule = {
      id: 'error-reports',
      category: 'logs',
      title: 'Reports',
      action: { kind: 'delete-path' },
      match: () => reports,
    };
    const deps = {
      pool: false as const,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root), reportRule],
      listInstalledApps: async () => ({ apps: [], trusted: true }),
    };
    const host = createEngineHost({ store, ...deps });
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;

    const saved = new SnapshotStore({
      snapshotPath: join(storeTree.root, 'snapshot.json'),
      userPath: join(storeTree.root, 'user.json'),
    });
    const loaded = saved.load();
    if (loaded.kind !== 'ok') throw new Error(loaded.kind);
    const matches = loaded.snapshot.matches.filter((match) => match.ruleId === 'error-reports');
    expect(matches.map((match) => [match.bytes, match.adminRequired, match.recovery])).toEqual([
      [5, undefined, reports[0]!.recovery],
      [7, true, reports[1]!.recovery],
      [11, undefined, reports[2]!.recovery],
    ]);

    // The figure on Home, right after the scan and from the saved one, is what a real Quick clean plan holds.
    const reopened = createEngineHost({ store: saved, ...deps });
    for (const [label, from] of [
      ['live', host],
      ['saved', reopened],
    ] as const) {
      const row = from.getResultCategories(tree.root).categories.find((entry) => entry.category === 'logs');
      expect(row, label).toMatchObject({ bytes: 23, quickBytes: 5 });
    }
    const quick = scopeRules(snapshotRules(loaded.snapshot, []), 'quick', [], {});
    const quickItems = (await Promise.all(quick.map((rule) => rule.match({} as RuleContext)))).flat();
    const total = host.getResultCategories(tree.root).categories.reduce((sum, row) => sum + (row.quickBytes ?? 0), 0);
    expect(total).toBe(quickItems.reduce((sum, match) => sum + match.bytes, 0));
  });

  it('marks a tool’s own packages for review and leaves packages in Temp to the Temp rule', async () => {
    for (const folder of ['profile/.config/tool', 'profile/code/app', 'local/Temp/scratch']) {
      tree.file(`${folder}/package.json`, '{"name":"x"}');
      tree.file(`${folder}/package-lock.json`, '{}');
      tree.file(`${folder}/node_modules/a/index.js`, '12345');
    }
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      listInstalledApps: async () => ({ apps: [], trusted: true }),
    });
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;
    const loaded = store.load();
    if (loaded.kind !== 'ok') throw new Error(loaded.kind);
    const modules = loaded.snapshot.matches.filter((match) => match.ruleId === 'npm-project-modules');
    expect(modules.map((match) => [match.path, match.grade]).sort()).toEqual(
      [
        [join(tree.root, 'profile/.config/tool/node_modules'), 'review'],
        [join(tree.root, 'profile/code/app/node_modules'), 'safe'],
      ].sort(),
    );
    const projects = host.getDevCleanup(tree.root).groups.flatMap((group) => group.projects);
    expect(projects.map((entry) => [entry.offered, entry.grade]).sort()).toEqual([
      [false, 'not-offered'],
      [true, 'green'],
      [true, 'yellow'],
    ]);
  });

  it('does not offer a detected cache twice when a rule already covers it', async () => {
    const profile = 'local/Notely/Default';
    webCache(tree, `${profile}/Cache/Cache_Data`);
    webCache(tree, `${profile}/GPUCache`);
    const covering: Rule = {
      id: 'fixture-cache',
      category: 'app-caches',
      title: 'Notely',
      action: { kind: 'delete-path' },
      match: () => [
        {
          path: join(tree.root, profile, 'Cache'),
          bytes: 3,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture' },
          evidence: 'fixture',
        },
      ],
    };
    const apps: InstalledAppsSnapshot['apps'] = [
      {
        id: 'hkcu:notely',
        hive: 'hkcu',
        keyName: 'notely',
        displayName: 'Notely',
        publisher: 'Acme',
        installLocation: '',
        version: '',
        installDate: '',
        estimatedSizeKb: null,
        uninstallString: '',
        quietUninstallString: '',
        displayIcon: '',
        windowsInstaller: false,
        systemComponent: false,
        noRemove: false,
        uninstallable: true,
        parentKeyName: '',
        releaseType: '',
      },
    ];
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [covering],
      listInstalledApps: async () => ({ apps, trusted: true }),
    });
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;
    const loaded = store.load();
    if (loaded.kind !== 'ok') throw new Error(loaded.kind);
    expect(loaded.snapshot.matches.map((match) => [match.ruleId, match.path])).toEqual([
      ['fixture-cache', join(tree.root, profile, 'Cache')],
      ['detected-caches', join(tree.root, profile, 'GPUCache')],
    ]);
    expect(loaded.snapshot.findings ?? []).toEqual([]);
  });

  it('keeps session-only results reachable on the dashboard when the snapshot cannot be saved', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    const blocked = join(storeTree.root, 'blocked');
    writeFileSync(blocked, 'not a directory');
    const failingStore = new SnapshotStore({
      snapshotPath: join(blocked, 'snapshot.json'),
      userPath: join(storeTree.root, 'user.json'),
    });

    const host = createEngineHost({
      store: failingStore,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [{ volume: volumeList()[0]!.root, label: 'Fixtures', totalBytes: 1000, freeBytes: 400 }],
      createRules: () => [tempRule(tree.root)],
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    const event = await finished;
    expect(event).toMatchObject({ type: 'finished', status: 'complete', saved: false, reclaimableBytes: 10 });

    expect(failingStore.load().kind).toBe('missing');
    const results = host.getResults(tree.root);
    expect(results.source).toBe('live');
    expect(results.rows.length).toBeGreaterThan(0);

    const card = (await host.getDashboard()).volumes.find(
      (volume) => volume.root.toLowerCase() === volumeList()[0]!.root.toLowerCase(),
    );
    expect(card?.lastAnalyzedAt).not.toBeNull();
    expect(card?.reclaimableBytes).toBe(10);
    expect(card?.sessionOnly).toBe(true);
  });

  it('resolves volumes once per session', async () => {
    const listVolumes = vi.fn(volumeList);
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    await host.getDashboard();
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;

    expect(listVolumes).toHaveBeenCalledTimes(1);
  });

  it('reuses the scan-start volume list when the TTL expires mid-scan', async () => {
    let clock = 0;
    const listVolumes = vi.fn(volumeList);
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      now: () => clock,
      listVolumes,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    await host.getDashboard();
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    clock += 30_001;
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;

    expect(listVolumes).toHaveBeenCalledTimes(1);
  });

  it('refuses a second analyze while the first is running', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    const first = await host.startAnalyze(tree.root);
    expect(first.ok).toBe(true);
    const second = await host.startAnalyze(tree.root);
    expect(second).toEqual({ ok: false, reason: 'busy', running: 'analyze' });
    expect((await host.getDashboard()).scan).toMatchObject({ kind: 'analyze', root: volumeList()[0]!.root });

    const cancelled = host.cancelScan();
    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    await nextEvent(host, 'finished');
    expect(await cancelled).toBe(true);
    expect((await host.getDashboard()).scan).toBeNull();
  });

  it('cancels a running scan and persists a cancelled snapshot', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    const cancelled = host.cancelScan();
    expect(fake.cancelled).toBe(true);
    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    expect(await cancelled).toBe(true);

    const event = await finished;
    expect(event).toMatchObject({ status: 'cancelled', saved: true });
    const loaded = store.load();
    expect(loaded.kind === 'ok' && loaded.snapshot.status).toBe('cancelled');
  });

  it('waits for lock release on cancel so an immediate retry is not busy', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    await host.startAnalyze(tree.root);
    const cancelled = host.cancelScan();
    expect(fake.cancelled).toBe(true);
    expect((await host.getDashboard()).scan).not.toBeNull();

    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    expect(await cancelled).toBe(true);
    expect((await host.getDashboard()).scan).toBeNull();
    expect(await host.startAnalyze(tree.root)).toMatchObject({ ok: true });

    const retried = host.cancelScan();
    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    expect(await retried).toBe(true);
  });

  it('reports a failed run and releases the lock', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    const failed = nextEvent(host, 'failed');
    await host.startAnalyze(tree.root);
    fake.fail(new Error('worker exploded'));
    const event = await failed;

    expect(event).toMatchObject({ type: 'failed', message: 'worker exploded' });
    expect((await host.getDashboard()).scan).toBeNull();
  });

  it('keeps the last scan and its results when the drive cannot be read', async () => {
    let fake!: FakeSession;
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: (options) => (fake = new FakeSession(options)),
    });
    const scanned = new AggregateTree();
    scanned.addFolder({
      path: tree.root,
      bytes: 30,
      allocatedBytes: 8192,
      fileCount: 2,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 3,
      partial: false,
    });
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    fake.finish({ ...emptyScanResult(tree.root, 'complete'), tree: scanned });
    await finished;
    const results = host.getResultsSummary(tree.root);
    expect(results).toMatchObject({ source: 'live', unreadable: 3 });
    const saved = store.load();

    const failed = nextEvent(host, 'failed');
    await host.startAnalyze(tree.root);
    fake.fail(Object.assign(new Error('could not be read'), { name: 'ScanUnreadableError' }));

    expect(await failed).toMatchObject({ reason: 'unreadable' });
    expect(host.getResultsSummary(tree.root)).toEqual(results);
    expect(store.load()).toEqual(saved);
    expect((await host.getDashboard()).scan).toBeNull();

    // The same figure after a restart, read from the saved scan.
    const restarted = createEngineHost({ store, pool: false, listVolumes: volumeList, getVolumeUsage: () => [] });
    expect(restarted.getResultsSummary(tree.root)).toMatchObject({ source: 'snapshot', unreadable: 3 });
  });

  it('passes pins and an external-drive predicate into rule creation', async () => {
    store.setPins([join(tree.root, 'pinned')]);
    const captured: ProjectOptions[] = [];
    const externalRoot = 'R:\\';
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: () => [
        ...volumeList(),
        { root: externalRoot, label: 'USB', driveType: 'removable', mediaType: 'unknown' },
      ],
      getVolumeUsage: () => [],
      createRules: (_env, projects) => {
        captured.push(projects);
        return [];
      },
      createSession: () => fake,
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;

    expect(captured).toHaveLength(1);
    const projects = captured[0]!;
    expect(projects.pins).toEqual([join(tree.root, 'pinned')]);
    expect(projects.isExternal!(join(externalRoot, 'proj'))).toBe(true);
    expect(projects.isExternal!(join(tree.root, 'proj'))).toBe(false);
  });

  it('rejects an unknown volume without acquiring the lock', async () => {
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
    });
    expect(await host.startAnalyze('Z:\\')).toEqual({
      ok: false,
      reason: 'invalid-volume',
      message: 'unknown volume: Z:\\',
    });
    expect((await host.getDashboard()).scan).toBeNull();
  });

  it('reports a start failure and releases the lock', async () => {
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => {
        throw new Error('no worker');
      },
    });

    expect(await host.startAnalyze(tree.root)).toEqual({ ok: false, reason: 'start-failed', message: 'no worker' });
    expect((await host.getDashboard()).scan).toBeNull();
  });

  it('releases the lock when rule creation throws', async () => {
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => {
        throw new Error('no rules');
      },
    });

    expect(await host.startAnalyze(tree.root)).toEqual({ ok: false, reason: 'start-failed', message: 'no rules' });
    expect((await host.getDashboard()).scan).toBeNull();
    expect(await host.startAnalyze(tree.root)).toMatchObject({ ok: false, reason: 'start-failed' });
  });

  it('serves retained live results after a run and reports empty for other roots', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');

    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root)],
    });

    const empty = host.getResults(tree.root);
    expect(empty.source).toBe('empty');
    expect(empty.categories.map((row) => row.category)).toEqual(CATEGORY_ORDER);

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;

    const live = host.getResults(tree.root);
    expect(live.source).toBe('live');
    expect(live.depthLimited).toBe(false);
    expect(live.rows.some((row) => row.path === join(tree.root, 'temp'))).toBe(true);
    expect(live.rows.find((row) => row.path === join(tree.root, 'temp'))?.action?.ruleId).toBe('fixture-temp');
    expect(live.categories.find((row) => row.category === 'temp')?.bytes).toBe(10);

    expect(host.getResults('Z:\\').source).toBe('empty');
  });

  it('keeps retained live results when a later start fails', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    let fake!: FakeSession;
    let failNext = false;
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root)],
      createSession: (options) => {
        if (failNext) throw new Error('no worker');
        return (fake = new FakeSession(options));
      },
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;
    expect(host.getResults(tree.root).source).toBe('live');

    failNext = true;
    expect(await host.startAnalyze(tree.root)).toEqual({ ok: false, reason: 'start-failed', message: 'no worker' });
    expect(host.getResults(tree.root).source).toBe('live');
  });

  it('builds a depth-limited view from a saved snapshot when no live run matches', () => {
    store.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [{ ruleId: 'system-temp', category: 'temp', bytes: 25, items: 1 }],
      projects: [],
      folders: [
        {
          path: 'C:\\',
          name: 'C:\\',
          bytes: 25,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 1,
          newestMtimeMs: 0,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 1,
        },
        {
          path: 'C:\\Temp',
          name: 'Temp',
          bytes: 25,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 0,
          newestMtimeMs: 0,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 0,
        },
      ],
      matches: [
        { path: 'C:\\Temp', ruleId: 'system-temp', category: 'temp', bytes: 25, grade: 'safe', evidence: 'fixture' },
      ],
    });

    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
    });

    const results = host.getResults('c:\\');
    expect(results.source).toBe('snapshot');
    expect(results.depthLimited).toBe(true);
    expect(results.categories.find((row) => row.category === 'temp')?.bytes).toBe(25);
    expect(results.rows.find((row) => row.path === 'C:\\Temp')?.action).toMatchObject({ ruleId: 'system-temp' });
  });

  it('isolates a throwing listener from the run outcome', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: () => fake,
    });

    const seen: string[] = [];
    host.onEvent(() => {
      throw new Error('listener exploded');
    });
    host.onEvent((event) => {
      seen.push(event.type);
    });

    const finished = nextEvent(host, 'finished');
    const started = await host.startAnalyze(tree.root);
    expect(started.ok).toBe(true);
    fake.finish(emptyScanResult(tree.root, 'complete'));
    const event = await finished;

    expect(event).toMatchObject({ type: 'finished', status: 'complete', saved: true });
    expect(seen).toEqual([
      'started',
      'finalizing',
      'finalize-progress',
      'finalize-progress',
      'finalize-progress',
      'finalize-progress',
      'finalize-progress',
      'categories',
      'finished',
    ]);
    expect(seen).not.toContain('failed');
  });

  it('streams completed folders, live categories and final matches during a scan', async () => {
    let fake!: FakeSession;
    let clock = 0;
    const liveRule: Rule = {
      id: 'fixture-live',
      category: 'temp',
      title: 'Fixture live',
      action: { kind: 'delete-path' },
      match: (ctx: RuleContext) => {
        const path = join(tree.root, 'b');
        return [
          {
            path,
            bytes: ctx.tree.get(path)?.bytes ?? 0,
            grade: 'safe',
            recovery: { kind: 'junk', reason: 'fixture junk' },
            evidence: 'live fixture',
          },
        ];
      },
    };
    const host = createEngineHost({
      store,
      pool: false,
      now: () => clock,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [liveRule],
      createSession: (options) => (fake = new FakeSession(options)),
      categoryIntervalMs: 50,
    });

    const events: ScanEvent[] = [];
    host.onEvent((event) => events.push(event));
    const started = await host.startAnalyze(tree.root);
    expect(started.ok).toBe(true);

    const record = (path: string, bytes: number) => ({
      path,
      bytes,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });

    fake.options.onFolder?.(record(join(tree.root, 'a'), 10));
    clock = 500;
    fake.options.onFolder?.(record(join(tree.root, 'b'), 20));

    await new Promise((resolve) => setTimeout(resolve, 0));
    const liveCategories = events.filter((event) => event.type === 'categories');
    expect(liveCategories.length).toBeGreaterThan(0);
    const live = liveCategories.at(-1);
    expect(live?.type === 'categories' && live.categories.find((row) => row.category === 'temp')?.bytes).toBe(20);

    const settledTree = new AggregateTree();
    settledTree.addFolder({
      path: join(tree.root, 'b'),
      bytes: 20,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    settledTree.addFolder({
      path: tree.root,
      bytes: 30,
      allocatedBytes: 8192,
      fileCount: 2,
      folderCount: 1,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    const finished = nextEvent(host, 'finished');
    fake.finish({ ...emptyScanResult(tree.root, 'complete'), tree: settledTree, bytesSeen: 30 });
    await finished;
  });

  it('skips npm-projects rules on live ticks and runs them at finalize', async () => {
    let fake!: FakeSession;
    let clock = 0;
    let projectsCalls = 0;
    const projectsRule: Rule = {
      id: 'fixture-projects',
      category: 'npm-projects',
      title: 'Fixture projects',
      action: { kind: 'delete-path' },
      match: () => {
        projectsCalls += 1;
        return [];
      },
    };
    const host = createEngineHost({
      store,
      pool: false,
      now: () => clock,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [projectsRule],
      createSession: (options) => (fake = new FakeSession(options)),
      categoryIntervalMs: 1,
    });

    await host.startAnalyze(tree.root);
    clock = 100;
    fake.options.onFolder?.({
      path: join(tree.root, 'a'),
      bytes: 10,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(projectsCalls).toBe(0);

    const finished = nextEvent(host, 'finished');
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;
    expect(projectsCalls).toBe(1);
  });

  it('previews and executes a quick clean from live results', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root)],
      now: () => 1000,
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;

    const preview = await host.previewClean({ scope: 'quick' });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.source).toBe('live');
    expect(preview.preview.items.map((entry) => entry.path)).toEqual([join(tree.root, 'temp')]);
    expect(preview.preview.totals.bytes).toBe(10);
    expect(preview.preview.items[0]?.recovery.kind).toBe('junk');

    const result = await host.executeClean({ cleanId: 'clean-1', planId: preview.preview.planId });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.report.deletedBytes).toBe(10);
    expect(result.report.items[0]).toMatchObject({ status: 'done', category: 'temp' });
    expect(existsSync(join(tree.root, 'temp'))).toBe(false);

    const loaded = store.load();
    expect(loaded.kind).toBe('ok');
    if (loaded.kind !== 'ok') return;
    expect(loaded.snapshot.cleanedAt).toBe(1000);
    expect(loaded.snapshot.categories[0]).toMatchObject({ ruleId: 'fixture-temp', bytes: 0, items: 0 });
    expect(loaded.snapshot.folders.some((folder) => folder.path === join(tree.root, 'temp'))).toBe(false);

    const live = host.getResults(tree.root);
    expect(live.rows.some((row) => row.path === join(tree.root, 'temp'))).toBe(false);
  });

  describe('what the screens show while and after a scan', () => {
    async function scanned(files: Record<string, string>) {
      for (const [path, content] of Object.entries(files)) tree.file(path, content);
      const events: ScanEvent[] = [];
      const host = createEngineHost({
        store,
        pool: false,
        env: ruleEnvFor(tree.root),
        listVolumes: volumeList,
        getVolumeUsage: () => [],
        createRules: () => [tempRule(tree.root)],
        progressIntervalMs: 0,
        now: () => 1000,
      });
      host.onEvent((event) => events.push(event));
      const finished = nextEvent(host, 'finished');
      await host.startAnalyze(tree.root);
      await finished;
      return { host, events, temp: join(tree.root, 'temp') };
    }

    it('reports what it found by name, before the results are ready', async () => {
      const { events, temp } = await scanned({ 'temp/junk.bin': 'abcdefghij' });
      const found = events.filter((event) => event.type === 'found');
      expect(found.at(-1)?.found).toMatchObject({ items: 1, bytes: 10, latest: [{ path: temp, bytes: 10 }] });
      expect(events.findIndex((event) => event.type === 'found')).toBeLessThan(
        events.findIndex((event) => event.type === 'finished'),
      );
    });

    it('looks only into items it offered', async () => {
      const { host, temp } = await scanned({ 'temp/junk.bin': 'abcdefghij', 'private/letter.txt': 'x' });
      const looked = await host.inspectItem(tree.root, temp);
      expect(looked).toMatchObject({ ok: true, inspection: { files: 1, bytes: 10 } });
      const refused = { ok: false, reason: 'not-listed' };
      expect(await host.inspectItem(tree.root, join(tree.root, 'private'))).toEqual(refused);
      expect(await host.inspectItem(tree.root, join(temp, 'junk.bin'))).toEqual(refused);
      expect(await host.inspectItem(tree.root, `${temp}\\..\\private`)).toEqual(refused);
      expect(await host.inspectItem(tree.root, '')).toEqual(refused);
    });

    it('reports each file it deletes and stops before the next one when asked', async () => {
      const files = Object.fromEntries([1, 2, 3, 4, 5].map((id) => [`temp/${id}.bin`, 'abcdefghij']));
      const { host, events, temp } = await scanned(files);
      const preview = await host.previewClean({ scope: 'quick' });
      if (!preview.ok) throw new Error('no plan');
      host.onEvent((event) => {
        if (event.type !== 'clean-progress' || event.progress.files !== 2) return;
        // Another clean's id changes nothing.
        host.stopClean('other');
        host.stopClean('clean-s');
      });
      const result = await host.executeClean({ cleanId: 'clean-s', planId: preview.preview.planId });

      expect(result).toMatchObject({
        ok: true,
        report: { stopped: true, deletedBytes: 20, items: [{ status: 'partial', reason: 'stopped' }] },
      });
      expect(readdirSync(temp)).toHaveLength(3);
      const progress = events.filter((event) => event.type === 'clean-progress').map((event) => event.progress);
      expect(progress.at(-1)).toMatchObject({ itemPath: temp, files: 2, bytes: 20, plannedBytes: 50 });
      expect(events.at(-1)).toEqual({ type: 'clean-ended', cleanId: 'clean-s' });
    });
  });

  it('refuses a cleanup while a scan holds the lock', async () => {
    const fake = new FakeSession({ root: tree.root });
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root)],
      createSession: () => fake,
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    expect(await host.previewClean({ scope: 'quick' })).toEqual({ ok: false, reason: 'busy', running: 'analyze' });

    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    await finished;
  });

  it('cleans only the ticked folders and records each type of project on its own', async () => {
    const app = tree.dir('tauri');
    const folders = ['tauri/node_modules', 'tauri/.venv', 'tauri/src-tauri/target', 'tauri/src-tauri/build'];
    for (const folder of folders) tree.file(`${folder}/file.bin`, '0123456789');
    const [modules, venv, target, build] = folders.map((folder) => join(tree.root, ...folder.split('/'))) as [
      string,
      string,
      string,
      string,
    ];
    const record = (path: string, type: 'node' | 'python' | 'rust', paths: string[], restore: string) => ({
      path,
      name: type,
      type,
      kind: 'project' as const,
      packageManager: 'unknown' as const,
      pinned: false,
      workspaceCount: 0,
      nodeModules: { paths: paths.map((location) => ({ path: location, bytes: 10 })), bytes: paths.length * 10 },
      activity: { ms: 100, source: 'files' as const },
      recency: 'dead' as const,
      restorability: { grade: 'green' as const, reasons: [], restoreCommand: restore },
      offered: true,
      evidence: [],
    });
    store.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: tree.root,
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [{ ruleId: 'npm-project-modules', category: 'npm-projects', bytes: 40, items: 4 }],
      matches: [modules, venv, target, build].map((path) => ({
        path,
        ruleId: 'npm-project-modules',
        category: 'npm-projects',
        bytes: 10,
        grade: 'safe' as const,
        evidence: 'Project',
      })),
      projects: [
        record(app, 'node', [modules], 'npm ci'),
        record(app, 'python', [venv], 'pip install -r requirements.txt'),
        record(join(app, 'src-tauri'), 'rust', [target, build], 'cargo build'),
      ],
      folders: [],
    });
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      now: () => 1000,
    });

    const preview = await host.previewClean({ scope: 'dev', root: tree.root, paths: [modules, target] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.items.map((item) => item.path).sort()).toEqual([modules, target].sort());
    await host.executeClean({ cleanId: 'clean-types', planId: preview.preview.planId });

    expect([modules, venv, target, build].map((path) => existsSync(path))).toEqual([false, true, false, true]);
    const after = host.getDevCleanup(tree.root);
    expect(after.recentlyCleaned.map((entry) => [entry.type, entry.path, entry.restoreCommand]).sort()).toEqual([
      ['node', app, 'npm ci'],
      ['rust', join(app, 'src-tauri'), 'cargo build'],
    ]);
    const left = after.groups.flatMap((group) => group.projects);
    expect(left.map((entry) => [entry.type, entry.nodeModulesPaths, entry.nodeModulesBytes]).sort()).toEqual([
      ['python', [venv], 10],
      ['rust', [build], 10],
    ]);
  });

  it('cleans selected projects from a snapshot and records recently cleaned', async () => {
    const projectDir = tree.dir('proj');
    tree.file('proj/package.json', '{}');
    tree.file('proj/node_modules/dep/index.js', '0123456789');
    const nodeModules = join(projectDir, 'node_modules');

    store.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: tree.root,
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [{ ruleId: 'npm-project-modules', category: 'npm-projects', bytes: 10, items: 1 }],
      matches: [
        {
          path: nodeModules,
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          bytes: 10,
          grade: 'safe',
          evidence: 'Project',
        },
      ],
      projects: [
        {
          path: projectDir,
          name: 'proj',
          kind: 'project',
          packageManager: 'npm',
          pinned: false,
          workspaceCount: 0,
          nodeModules: { paths: [{ path: nodeModules, bytes: 10 }], bytes: 10 },
          activity: { ms: 100, source: 'files' },
          recency: 'dead',
          restorability: { grade: 'green', reasons: [], restoreCommand: 'npm ci' },
          offered: true,
          evidence: ['npm'],
        },
      ],
      folders: [
        {
          path: tree.root,
          name: tree.root,
          bytes: 10,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 1,
          newestMtimeMs: 5,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 1,
        },
        {
          path: projectDir,
          name: 'proj',
          bytes: 10,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 1,
          newestMtimeMs: 5,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 1,
        },
        {
          path: nodeModules,
          name: 'node_modules',
          bytes: 10,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 0,
          newestMtimeMs: 5,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 0,
        },
      ],
    });

    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      now: () => 1000,
    });

    const dev = host.getDevCleanup(tree.root);
    expect(dev.source).toBe('snapshot');
    expect(dev.groups.find((group) => group.id === 'dead')?.projects.map((entry) => entry.path)).toEqual([projectDir]);

    const preview = await host.previewClean({ scope: 'dev', root: tree.root, paths: [nodeModules] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.totals.bytes).toBe(10);

    const executed = await host.executeClean({ cleanId: 'clean-2', planId: preview.preview.planId });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.report.items[0]).toMatchObject({ status: 'done', restoreCommand: 'npm ci' });
    expect(existsSync(nodeModules)).toBe(false);

    const after = host.getDevCleanup(tree.root);
    expect(after.recentlyCleaned.map((entry) => [entry.path, entry.restoreCommand])).toEqual([[projectDir, 'npm ci']]);
    expect(after.groups.flatMap((group) => group.projects)).toEqual([]);

    const loaded = store.load();
    expect(loaded.kind).toBe('ok');
    if (loaded.kind !== 'ok') return;
    expect(loaded.snapshot.projects).toEqual([]);
    expect(loaded.snapshot.matches).toEqual([]);
  });

  it('previews a row clean from the saved snapshot', async () => {
    const temp = tree.dir('local/Temp');
    tree.file('local/Temp/junk.bin', '0123456789');
    // Made now, but two days old for the host. This one changed an hour ago on that clock.
    const clock = Date.now() + 48 * 60 * 60 * 1000;
    const recent = tree.file('local/Temp/setup/new.bin', 'new');
    utimesSync(recent, clock / 1000 - 3600, clock / 1000 - 3600);

    store.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: tree.root,
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [{ ruleId: 'system-temp', category: 'temp', bytes: 10, items: 1 }],
      matches: [{ path: temp, ruleId: 'system-temp', category: 'temp', bytes: 10, grade: 'safe', evidence: 'temp' }],
      projects: [],
      folders: [
        {
          path: tree.root,
          name: tree.root,
          bytes: 10,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 1,
          newestMtimeMs: 5,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 1,
        },
        {
          path: temp,
          name: 'Temp',
          bytes: 10,
          allocatedBytes: 4096,
          fileCount: 1,
          folderCount: 0,
          newestMtimeMs: 5,
          errorCount: 0,
          partial: false,
          complete: true,
          childCount: 0,
        },
      ],
    });

    const host = createEngineHost({
      now: () => clock,
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
    });

    const preview = await host.previewClean({ scope: 'row', root: tree.root, paths: [temp] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.source).toBe('snapshot');

    const executed = await host.executeClean({ cleanId: 'clean-3', planId: preview.preview.planId });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.report.items[0]).toMatchObject({ ruleId: 'system-temp', status: 'done', deletedBytes: 10 });
    // The saved scan keeps the age limit: the new file and the Temp folder itself are still there.
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(join(temp, 'junk.bin'))).toBe(false);
    expect(executed.report.items[0]).toMatchObject({ folderKept: true, keptRecent: 1 });
    // So the saved scan keeps them as well, without the bytes that are gone.
    const loaded = store.load();
    const saved = loaded.kind === 'ok' ? loaded.snapshot : undefined;
    expect(saved?.matches.map((match) => [match.path, match.bytes])).toEqual([[temp, 0]]);
    expect(saved?.folders.find((entry) => entry.path === temp)?.bytes).toBe(0);
  });

  it('cleans every selected row in one plan', async () => {
    const temp = tree.dir('temp');
    const cache = tree.dir('cache');
    tree.file('temp/junk.bin', '0123456789');
    tree.file('cache/blob.bin', '0123456789');

    const bothRule: Rule = {
      id: 'fixture-both',
      category: 'temp',
      title: 'Fixture both',
      action: { kind: 'delete-path' },
      match: (ctx: RuleContext) =>
        [temp, cache].map((path) => ({
          path,
          bytes: ctx.tree.get(path)?.bytes ?? 0,
          grade: 'safe' as const,
          recovery: { kind: 'junk' as const, reason: 'fixture junk' },
          evidence: 'fixture',
        })),
    };

    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [bothRule],
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;

    const preview = await host.previewClean({ scope: 'row', root: tree.root, paths: [temp, cache] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.items.map((item) => item.path).sort()).toEqual([cache, temp].sort());

    const executed = await host.executeClean({ cleanId: 'clean-rows', planId: preview.preview.planId });
    expect(executed.ok).toBe(true);
    if (!executed.ok) return;
    expect(executed.report.items.map((item) => item.status)).toEqual(['done', 'done']);
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(cache)).toBe(false);
  });

  it('requires an acknowledgement for review-grade project matches', async () => {
    const appPath = join(tree.root, 'ghost-app');
    const nodeModules = join(appPath, 'node_modules');
    store.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: tree.root,
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [{ ruleId: 'npm-project-modules', category: 'npm-projects', bytes: 5, items: 1 }],
      matches: [
        {
          path: nodeModules,
          ruleId: 'npm-project-modules',
          category: 'npm-projects',
          bytes: 5,
          grade: 'review',
          evidence: 'no lockfile',
        },
      ],
      projects: [
        {
          path: appPath,
          name: 'app',
          kind: 'project',
          packageManager: 'npm',
          pinned: false,
          workspaceCount: 0,
          nodeModules: { paths: [{ path: nodeModules, bytes: 5 }], bytes: 5 },
          activity: { ms: 100, source: 'files' },
          recency: 'dead',
          restorability: { grade: 'yellow', reasons: ['no lockfile'], restoreCommand: 'npm install' },
          offered: true,
          evidence: ['npm'],
        },
      ],
      folders: [],
    });

    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
    });

    const preview = await host.previewClean({ scope: 'dev', root: tree.root, paths: [nodeModules] });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.preview.totals.reviewItems).toBe(1);

    expect(await host.executeClean({ cleanId: 'clean-4', planId: preview.preview.planId })).toEqual({
      ok: false,
      reason: 'unacknowledged-review',
    });

    const acknowledged = await host.executeClean({
      cleanId: 'clean-4',
      planId: preview.preview.planId,
      acknowledge: [nodeModules],
    });
    expect(acknowledged.ok).toBe(true);
    if (!acknowledged.ok) return;
    expect(acknowledged.report.items[0]?.status).toBe('already-gone');
  });

  describe('duplicate copies', () => {
    const rootOf = (): string => volumeRootOf(tree.root)!;
    const stamp = (path: string) => ({ path, modifiedMs: lstatSync(path).mtimeMs });

    async function setup(options: { holding?: boolean; listed?: boolean } = {}) {
      const paths = ['a', 'b', 'c'].map((name) => tree.file(`profile/Documents/${name}.bin`, '12345'));
      const holding = new HoldingStore({
        manifestDir: join(storeTree.root, 'holding'),
        systemHoldingRoot: join(storeTree.root, '.dust-holding'),
      });
      const tools: DuplicateTools = {
        search: async () => ({
          groups: [{ id: 'hash', bytes: 5, files: paths.map(stamp) }],
          files: 3,
          skipped: 0,
          stopped: false,
        }),
        unchanged: (file, bytes) => {
          const stat = lstatSync(file.path, { throwIfNoEntry: false });
          return stat !== undefined && stat.size === bytes && stat.mtimeMs === file.modifiedMs;
        },
        personalFolders: () => [],
        syncedFolders: () => [],
      };
      const listed: Rule = {
        id: 'large-files',
        category: 'large-files',
        title: 'Large files',
        action: { kind: 'delete-path' },
        match: () => [
          {
            path: paths[0]!,
            bytes: 5,
            grade: 'review',
            recovery: { kind: 'junk', reason: 'fixture' },
            evidence: 'fixture',
          },
        ],
      };
      const host = createEngineHost({
        store,
        pool: false,
        env: ruleEnvFor(tree.root),
        listVolumes: volumeList,
        getVolumeUsage: () => [],
        createRules: () => (options.listed ? [listed] : []),
        listInstalledApps: async () => ({ apps: [], trusted: true }),
        duplicateTools: tools,
        // A scan of the whole drive, as in the app, without reading it.
        createSession: () => ({ start: async () => emptyScanResult(rootOf(), 'complete'), cancel: () => {} }),
        ...(options.holding === false ? {} : { holding }),
      });
      if (options.listed) {
        const finished = nextEvent(host, 'finished');
        await host.startAnalyze(rootOf());
        await finished;
      }
      expect(await host.duplicates.find(rootOf())).toMatchObject({ ok: true });
      const preview = (selected: string[]) =>
        host.previewClean({ scope: 'duplicates', root: rootOf(), paths: selected });
      const plan = async (selected: string[]): Promise<CleanPreview> => {
        const made = await preview(selected);
        if (!made.ok) throw new Error(made.reason);
        return made.preview;
      };
      const clean = (made: CleanPreview) =>
        host.executeClean({
          cleanId: 'c',
          planId: made.planId,
          acknowledge: made.items.map((item) => item.path),
        });
      const kept = () => host.duplicates.state(rootOf()).result!.groups.flatMap((group) => group.files);
      return { host, holding, paths, preview, plan, clean, kept };
    }

    it('are held, say which copy stays, leave the kept result and come back with Undo', async () => {
      const { host, holding, paths, plan, clean, kept } = await setup();
      const [a, b, c] = paths as [string, string, string];
      const made = await plan([b.toUpperCase()]);
      expect(made.items).toMatchObject([
        {
          path: b,
          ruleId: 'duplicate-files',
          category: 'large-files',
          grade: 'review',
          adminRequired: false,
          recovery: { kind: 'junk', text: `An identical copy stays at ${a}` },
        },
      ]);
      const cleaned = await clean(made);
      if (!cleaned.ok) throw new Error(cleaned.reason);
      expect(cleaned.report).toMatchObject({ heldBytes: 5, deletedBytes: 0, items: [{ status: 'done' }] });
      expect([a, b, c].map((path) => existsSync(path))).toEqual([true, false, true]);
      expect(kept().map((file) => file.path)).toEqual([a, c]);

      const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
      const off = registerIpcHandlers(
        { handle: (channel, listener) => void handlers.set(channel, listener) },
        host,
        { send: () => {} },
        { revealPath: async () => {}, relaunchElevated: async () => 'failed' },
        undefined,
        null,
        createHoldingService({
          store: holding,
          preferences: { getHoldRetentionDays: () => 3, setHoldRetentionDays: () => ({ ok: true }) },
        }),
      );
      await handlers.get(IPC.holdingUndo)!({}, cleaned.report.holdSessionId);
      off();
      expect(existsSync(b)).toBe(true);
      expect(host.duplicates.state(rootOf()).result).toBeNull();
    });

    it('drop a group once it has one file left', async () => {
      const { paths, plan, clean, kept } = await setup();
      await clean(await plan([paths[0]!, paths[1]!]));
      expect(kept()).toEqual([]);
    });

    it('never take every copy, or a path the search did not find', async () => {
      const { paths, preview, plan } = await setup();
      expect(await preview(paths)).toMatchObject({ ok: false, reason: 'empty-selection' });
      const other = tree.file('profile/Documents/other.bin', '12345');
      expect(await preview([other])).toMatchObject({ ok: false, reason: 'empty-selection' });
      const made = await plan([paths[0]!, other]);
      expect(made.items.map((item) => item.path)).toEqual([paths[0]]);
      expect(made.refused).toEqual([{ ruleId: 'duplicate-files', path: other, reason: 'no-longer-offered' }]);
    });

    it('leave a group alone when the kept copy is gone before deleting', async () => {
      const { paths, plan, clean } = await setup();
      const made = await plan([paths[0]!, paths[1]!]);
      rmSync(paths[2]!);
      const cleaned = await clean(made);
      expect(cleaned.ok && cleaned.report).toMatchObject({
        heldBytes: 0,
        deletedBytes: 0,
        items: [
          { status: 'failed', reason: 'no-longer-offered' },
          { status: 'failed', reason: 'no-longer-offered' },
        ],
      });
      expect(paths.slice(0, 2).map((path) => existsSync(path))).toEqual([true, true]);
    });

    it('leave a changed file alone, at preview and before deleting', async () => {
      const { paths, plan, clean } = await setup();
      writeFileSync(paths[0]!, 'different');
      const made = await plan([paths[0]!, paths[1]!]);
      expect(made.items.map((item) => item.path)).toEqual([paths[1]]);
      writeFileSync(paths[1]!, 'different too');
      const cleaned = await clean(made);
      expect(cleaned.ok && cleaned.report.items).toMatchObject([{ reason: 'no-longer-offered' }]);
      expect(paths.map((path) => existsSync(path))).toEqual([true, true, true]);
    });

    it('are refused when there is no holding area', async () => {
      const { paths, preview } = await setup({ holding: false });
      expect(await preview([paths[0]!])).toMatchObject({ ok: false, reason: 'failed' });
      expect(existsSync(paths[0]!)).toBe(true);
    });

    it('leave the list of large files of the last scan too', async () => {
      const { host, paths, plan, clean } = await setup({ listed: true });
      const saved = () => {
        const loaded = store.load();
        if (loaded.kind !== 'ok') throw new Error(loaded.kind);
        return loaded.snapshot;
      };
      expect(saved().categories).toMatchObject([{ ruleId: 'large-files', bytes: 5, items: 1 }]);
      await clean(await plan([paths[0]!]));
      expect(saved().matches).toEqual([]);
      expect(saved().categories).toMatchObject([{ ruleId: 'large-files', bytes: 0, items: 0 }]);
      const large = host.getResultCategories(rootOf()).categories.find((row) => row.category === 'large-files');
      expect(large).toMatchObject({ bytes: 0 });
    });
  });

  describe('items that need an administrator', () => {
    type Helper = NonNullable<Parameters<typeof createEngineHost>[0]['cleanMachineItems']>;
    const answer = {
      status: 'done' as const,
      deletedBytes: 7,
      skippedLocked: 0,
      errorCount: 0,
      keptRecent: 0,
      folderKept: false,
      code: null as string | null,
    };

    async function plan(cleanMachineItems: Helper, grade: 'safe' | 'review' = 'safe') {
      const mine = tree.dir('mine');
      tree.file('mine/a.bin', '12345');
      const shared = tree.dir('shared');
      tree.file('shared/b.bin', '1234567');
      const rule: Rule = {
        ...tempRule(tree.root),
        match: () =>
          [mine, shared].map((path) => ({
            path,
            bytes: path === mine ? 5 : 7,
            grade: path === mine ? ('safe' as const) : grade,
            recovery: { kind: 'junk' as const, reason: 'fixture junk' },
            evidence: 'fixture',
            adminRequired: path === shared,
          })),
      };
      const host = createEngineHost({
        store,
        pool: false,
        env: ruleEnvFor(tree.root),
        listVolumes: volumeList,
        getVolumeUsage: () => [],
        createRules: () => [rule],
        listInstalledApps: async () => ({ apps: [], trusted: true }),
        cleanMachineItems,
      });
      const finished = nextEvent(host, 'finished');
      await host.startAnalyze(tree.root);
      await finished;
      const preview = await host.previewClean({ scope: 'row', root: tree.root, paths: [mine, shared] });
      if (!preview.ok) throw new Error(preview.reason);
      expect(preview.preview.items.map((item) => [item.path, item.adminRequired])).toEqual(
        expect.arrayContaining([
          [mine, false],
          [shared, true],
        ]),
      );
      return { host, mine, shared, planId: preview.preview.planId };
    }

    it('are left out unless the user ticked them', async () => {
      const helper = vi.fn<Helper>();
      const { host, mine, shared, planId } = await plan(helper);
      const cleaned = await host.executeClean({ cleanId: 'c', planId });
      expect(cleaned.ok && cleaned.report.items.map((item) => item.path)).toEqual([mine]);
      expect(helper).not.toHaveBeenCalled();
      expect(existsSync(shared)).toBe(true);
      expect(await host.executeClean({ cleanId: 'c', planId, adminPaths: [shared] })).toMatchObject({
        reason: 'unknown-plan',
      });
    });

    it('are cleaned by the helper after everything else, and reported with it', async () => {
      const helper = vi.fn<Helper>(async (items) => {
        expect(existsSync(join(tree.root, 'mine'))).toBe(false);
        return { end: 'finished', results: items.map((_item, index) => ({ ...answer, index })) };
      });
      const { host, shared, planId } = await plan(helper);
      // A path that is not in the plan is not passed on.
      const adminPaths = [shared, 'C:\\Windows\\System32'];
      const cleaned = await host.executeClean({ cleanId: 'c', planId, adminPaths });
      expect(helper).toHaveBeenCalledExactlyOnceWith([{ ruleId: 'fixture-temp', path: shared }]);
      expect(cleaned.ok && cleaned.report.deletedBytes).toBe(12);
      expect(cleaned.ok && cleaned.report.items.map((item) => item.status)).toEqual(['done', 'done']);
    });

    it('stay when the user answers No, while everything else is done', async () => {
      const helper: Helper = async (items) => ({ end: 'declined', results: items.map(() => null) });
      const { host, mine, shared, planId } = await plan(helper);
      const cleaned = await host.executeClean({ cleanId: 'c', planId, adminPaths: [shared] });
      if (!cleaned.ok) throw new Error(cleaned.reason);
      expect(cleaned.report.items).toMatchObject([
        { path: mine, status: 'done' },
        { path: shared, status: 'failed', reason: 'admin-declined', deletedBytes: 0 },
      ]);
      expect(cleaned.report.deletedBytes).toBe(5);
      expect(existsSync(mine)).toBe(false);
      expect(existsSync(shared)).toBe(true);
    });

    it.each([
      ['CONTAINED-DELETE-UNAVAILABLE', 'not-safe'],
      ['CHANGED', 'not-safe'],
      ['NT-C0000022', undefined],
    ])('get a plain reason for the code %s, never the code itself', async (code, reason) => {
      const failed = { ...answer, status: 'failed' as const, deletedBytes: 0, errorCount: 1, code };
      const { host, shared, planId } = await plan(async () => ({
        end: 'finished',
        results: [{ ...failed, index: 0 }],
      }));
      const cleaned = await host.executeClean({ cleanId: 'c', planId, adminPaths: [shared] });
      expect(cleaned.ok && cleaned.report.items[1]?.reason).toBe(reason);
      expect(JSON.stringify(cleaned)).not.toContain(code);
    });

    it('never lead to a prompt before a ticked Review item is confirmed', async () => {
      const helper = vi.fn<Helper>(async (items) => ({ end: 'crashed', results: items.map(() => null) }));
      const { host, mine, shared, planId } = await plan(helper, 'review');
      const request = { cleanId: 'c', planId, adminPaths: [shared] };
      expect(await host.executeClean(request)).toEqual({ ok: false, reason: 'unacknowledged-review' });
      expect(helper).not.toHaveBeenCalled();
      expect(existsSync(mine)).toBe(true);
      const cleaned = await host.executeClean({ ...request, acknowledge: [shared] });
      expect(cleaned.ok && cleaned.report.items[1]).toMatchObject({ status: 'failed', reason: 'admin-stopped' });
    });
  });

  it('keeps the recycle-bin rule off live ticks and runs it at finalize', async () => {
    let fake!: FakeSession;
    let clock = 0;
    let recycleCalls = 0;
    const recycleRule: Rule = {
      id: 'recycle-bin',
      category: 'recycle-bin',
      title: 'Recycle Bin',
      action: { kind: 'empty-recycle-bin' },
      match: () => {
        recycleCalls += 1;
        return [];
      },
    };
    const host = createEngineHost({
      store,
      pool: false,
      now: () => clock,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [recycleRule],
      createSession: (options) => (fake = new FakeSession(options)),
      categoryIntervalMs: 1,
    });

    await host.startAnalyze(tree.root);
    clock = 100;
    fake.options.onFolder?.({
      path: join(tree.root, 'a'),
      bytes: 10,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(recycleCalls).toBe(0);

    const finished = nextEvent(host, 'finished');
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;
    expect(recycleCalls).toBe(1);
  });

  it.each([
    ['names a Recycle Bin that could not be checked in the system drive results', true, ['recycle-bin']],
    ['does not name it in the results of another drive', false, []],
  ])('%s', async (_name, system, expected) => {
    let fake!: FakeSession;
    const recycleRule: Rule = {
      id: 'recycle-bin',
      category: 'recycle-bin',
      title: 'Recycle Bin',
      action: { kind: 'empty-recycle-bin' },
      match: (ctx) => {
        ctx.unchecked?.('recycle-bin');
        return [];
      },
    };
    const host = createEngineHost({
      store,
      pool: false,
      systemRoot: system ? parse(tree.root).root : 'Q:\\',
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [recycleRule],
      createSession: (options) => (fake = new FakeSession(options)),
    });

    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;
    expect(host.getResultsSummary(tree.root)).toMatchObject({ source: 'live', unchecked: expected });
  });

  it('runs live category ticks on the slower default interval', async () => {
    let fake!: FakeSession;
    let clock = 0;
    const events: ScanEvent[] = [];
    const rule: Rule = {
      id: 'fixture-temp',
      category: 'temp',
      title: 'Fixture temp',
      action: { kind: 'delete-path' },
      match: () => [],
    };
    const host = createEngineHost({
      store,
      pool: false,
      now: () => clock,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [rule],
      createSession: (options) => (fake = new FakeSession(options)),
    });
    host.onEvent((event) => events.push(event));

    await host.startAnalyze(tree.root);
    clock = 5_000;
    fake.options.onFolder?.({
      path: join(tree.root, 'a'),
      bytes: 10,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.filter((event) => event.type === 'categories')).toHaveLength(1);

    clock = 9_000;
    fake.options.onFolder?.({
      path: join(tree.root, 'b'),
      bytes: 10,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.filter((event) => event.type === 'categories')).toHaveLength(1);

    clock = 10_000;
    fake.options.onFolder?.({
      path: join(tree.root, 'c'),
      bytes: 10,
      allocatedBytes: 4096,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: 1,
      errorCount: 0,
      partial: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events.filter((event) => event.type === 'categories')).toHaveLength(2);

    const finished = nextEvent(host, 'finished');
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;
  });

  it('emits finalize progress steps', async () => {
    let fake!: FakeSession;
    const events: ScanEvent[] = [];
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: (options) => (fake = new FakeSession(options)),
    });
    host.onEvent((event) => events.push(event));

    await host.startAnalyze(tree.root);
    for (let index = 0; index < 4500; index += 1) {
      fake.options.onFolder?.({
        path: join(tree.root, `d${index}`),
        bytes: 1,
        allocatedBytes: 1,
        fileCount: 0,
        folderCount: 0,
        linkCount: 0,
        newestMtimeMs: 0,
        errorCount: 0,
        partial: false,
      });
    }

    const finished = nextEvent(host, 'finished');
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;

    const steps = events
      .filter((event): event is Extract<ScanEvent, { type: 'finalize-progress' }> => event.type === 'finalize-progress')
      .map((event) => event.step);
    expect(steps).toEqual(['projects', 'rules', 'detection', 'rows', 'snapshot']);
  });

  it('keeps the rows of a scan for the results, and finishes', async () => {
    let fake!: FakeSession;
    const events: ScanEvent[] = [];
    const host = createEngineHost({
      store,
      pool: false,
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [],
      createSession: (options) => (fake = new FakeSession(options)),
    });
    host.onEvent((event) => events.push(event));

    await host.startAnalyze(tree.root);
    for (let index = 0; index < 3; index += 1) {
      fake.options.onFolder?.({
        path: join(tree.root, `d${index}`),
        bytes: 1,
        allocatedBytes: 1,
        fileCount: 0,
        folderCount: 0,
        linkCount: 0,
        newestMtimeMs: 0,
        errorCount: 0,
        partial: false,
      });
    }

    const finished = nextEvent(host, 'finished');
    fake.finish(emptyScanResult(tree.root, 'complete'));
    await finished;

    expect(events.some((event) => event.type === 'finished')).toBe(true);
    expect(host.getResults(tree.root).rows.length).toBeGreaterThan(0);
  });

  it('streams quick-clean progress and cancels the targeted measurement', async () => {
    let fake!: FakeSession;
    const events: ScanEvent[] = [];
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [tempRule(tree.root)],
      createSession: (options) => (fake = new FakeSession(options)),
    });
    host.onEvent((event) => events.push(event));

    const pending = host.previewClean({ scope: 'quick' });
    await new Promise((resolve) => setTimeout(resolve, 0));
    fake.options.onProgress?.({
      filesScanned: 5,
      bytesSeen: 10,
      currentPath: join(tree.root, 'temp'),
      dirsCompleted: 1,
      errors: 0,
    });
    expect(events.some((event) => event.type === 'quick-clean-progress')).toBe(true);

    const cancelled = host.cancelScan();
    fake.finish(emptyScanResult(tree.root, 'cancelled'));
    expect(await cancelled).toBe(true);

    const preview = await pending;
    expect(preview).toMatchObject({ ok: false, reason: 'failed', message: 'Quick clean cancelled' });
  });

  it('cancels a quick clean while rule discovery is still running', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached!: () => void;
    const discovered = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let sessions = 0;
    const gatedRule: Rule = {
      id: 'fixture-gated',
      category: 'temp',
      title: 'Fixture gated',
      action: { kind: 'delete-path' },
      match: async () => {
        reached();
        await gate;
        return [
          {
            path: join(tree.root, 'temp'),
            bytes: 0,
            grade: 'safe',
            recovery: { kind: 'junk', reason: 'fixture junk' },
            evidence: 'fixture',
          },
        ];
      },
    };
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [gatedRule],
      createSession: (options) => {
        sessions += 1;
        return new FakeSession(options);
      },
    });

    const pending = host.previewClean({ scope: 'quick' });
    await discovered;
    const cancelled = await host.cancelScan();
    release();

    expect(cancelled).toBe(true);
    expect(await pending).toEqual({ ok: false, reason: 'failed', message: 'Quick clean cancelled' });
    expect(sessions).toBe(0);
  });

  it('tells quick-clean rules which folders another program looks after, and skips one that cannot be read', async () => {
    const seen: string[][] = [];
    const rule: Rule = {
      id: 'fixture-two',
      category: 'temp',
      title: 'Fixture two',
      action: { kind: 'delete-path' },
      match: (ctx) => {
        seen.push(ctx.markers.map((marker) => `${marker.kind} ${marker.path}`));
        return ['temp', 'temp2'].map((name) => ({
          path: join(tree.root, name),
          bytes: ctx.tree.get(join(tree.root, name))?.bytes ?? 0,
          grade: 'safe' as const,
          recovery: { kind: 'junk' as const, reason: 'fixture junk' },
          evidence: 'fixture',
        }));
      },
    };
    const cloud = join(tree.root, 'temp', 'cloud');
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [rule],
      createSession: (options) => {
        const fake = new FakeSession(options);
        queueMicrotask(() => {
          if (options.root.endsWith('temp2')) {
            fake.fail(Object.assign(new Error('could not be read'), { name: 'ScanUnreadableError' }));
            return;
          }
          const markers = [
            { kind: 'managed-folder' as const, path: cloud },
            { kind: 'git-dir' as const, path: join(cloud, '.git') },
          ];
          fake.finish({ ...emptyScanResult(options.root, 'complete'), markers });
        });
        return fake;
      },
    });

    expect(await host.previewClean({ scope: 'quick' })).toMatchObject({ ok: true });
    expect(seen.at(-1)).toEqual([`managed-folder ${cloud}`]);
  });

  it('stops starting targeted sessions after a quick-clean cancel', async () => {
    const sessions: FakeSession[] = [];
    const twoPathRule: Rule = {
      id: 'fixture-two',
      category: 'temp',
      title: 'Fixture two',
      action: { kind: 'delete-path' },
      match: () => [
        {
          path: join(tree.root, 'temp'),
          bytes: 0,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture junk' },
          evidence: 'fixture',
        },
        {
          path: join(tree.root, 'temp2'),
          bytes: 0,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture junk' },
          evidence: 'fixture',
        },
      ],
    };
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [twoPathRule],
      createSession: (options) => {
        const fake = new FakeSession(options);
        sessions.push(fake);
        return fake;
      },
    });

    const pending = host.previewClean({ scope: 'quick' });
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    const cancelled = host.cancelScan();
    sessions[0]!.finish(emptyScanResult(join(tree.root, 'temp'), 'cancelled'));
    expect(await cancelled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessions).toHaveLength(1);
    expect(await pending).toEqual({ ok: false, reason: 'failed', message: 'Quick clean cancelled' });
  });

  it('cancels a quick clean when the in-flight session resolves complete', async () => {
    const sessions: FakeSession[] = [];
    const twoPathRule: Rule = {
      id: 'fixture-two',
      category: 'temp',
      title: 'Fixture two',
      action: { kind: 'delete-path' },
      match: () => [
        {
          path: join(tree.root, 'temp'),
          bytes: 0,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture junk' },
          evidence: 'fixture',
        },
        {
          path: join(tree.root, 'temp2'),
          bytes: 0,
          grade: 'safe',
          recovery: { kind: 'junk', reason: 'fixture junk' },
          evidence: 'fixture',
        },
      ],
    };
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [],
      createRules: () => [twoPathRule],
      createSession: (options) => {
        const fake = new FakeSession(options);
        sessions.push(fake);
        return fake;
      },
    });

    const pending = host.previewClean({ scope: 'quick' });
    await vi.waitFor(() => expect(sessions).toHaveLength(1));
    const cancelled = host.cancelScan();
    sessions[0]!.finish(emptyScanResult(join(tree.root, 'temp'), 'complete'));
    expect(await cancelled).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sessions).toHaveLength(1);
    expect(await pending).toEqual({ ok: false, reason: 'failed', message: 'Quick clean cancelled' });
  });

  it('lists a live match that has no folder row, such as the Recycle Bin, in the Clean up summary', async () => {
    tree.file('temp/junk.bin', 'abcdefghij');
    const virtualRule: Rule = {
      id: 'fixture-bin',
      category: 'recycle-bin',
      title: 'Fixture bin',
      action: { kind: 'delete-path' },
      match: () => [
        {
          path: join(tree.root, 'virtual-bin'),
          bytes: 7,
          grade: 'review',
          recovery: { kind: 'junk', reason: 'fixture bin' },
          evidence: 'fixture bin',
        },
      ],
    };
    const host = createEngineHost({
      store,
      pool: false,
      env: ruleEnvFor(tree.root),
      listVolumes: volumeList,
      getVolumeUsage: () => [{ volume: volumeList()[0]!.root, label: 'Fixtures', totalBytes: 1000, freeBytes: 400 }],
      createRules: () => [tempRule(tree.root), virtualRule],
    });
    const finished = nextEvent(host, 'finished');
    await host.startAnalyze(tree.root);
    await finished;

    const { contributors, categories } = host.getResultsSummary(tree.root);
    expect(contributors['recycle-bin'].map((row) => [row.bytes, row.action?.grade])).toEqual([[7, 'review']]);
    expect(categories.find((row) => row.category === 'recycle-bin')?.items).toBe(1);
    expect(contributors.temp.map((row) => row.bytes)).toEqual([10]);
  });

  it('lists saved matches that have no folder row in the Clean up summary', async () => {
    const root = tree.root;
    store.save(
      buildSnapshot({
        root,
        startedAt: 1,
        finishedAt: 2,
        status: 'complete',
        tree: new AggregateTree(),
        projects: [],
        categories: [{ ruleId: 'fixture-cache', category: 'app-caches', bytes: 300, items: 2 }],
        matches: [
          {
            path: join(root, 'local', 'a'),
            ruleId: 'fixture-cache',
            category: 'app-caches',
            bytes: 100,
            grade: 'safe',
            evidence: 'A',
          },
          {
            path: join(root, 'local', 'b'),
            ruleId: 'fixture-cache',
            category: 'app-caches',
            bytes: 200,
            grade: 'review',
            evidence: 'B',
          },
        ],
        disks: [],
      }),
    );
    const host = createEngineHost({ store, pool: false, env: ruleEnvFor(root), listVolumes: volumeList });

    const summary = host.getResultsSummary(root);
    expect(summary.source).toBe('snapshot');
    expect(summary.categories.find((row) => row.category === 'app-caches')?.items).toBe(2);
    // Both matches are listed, largest first, with their rule's grade and reason, even though the saved folder list
    // has no row for either of them.
    expect(
      summary.contributors['app-caches'].map((row) => [row.bytes, row.action?.grade, row.action?.evidence]),
    ).toEqual([
      [200, 'review', 'B'],
      [100, 'safe', 'A'],
    ]);
    // A second call reuses the same rows.
    expect(host.getResultsSummary(root).contributors['app-caches']).toHaveLength(2);
  });

  it('serves system info through the injected service', async () => {
    const snapshot: SystemInfoStatic = {
      capturedAt: 5,
      hardwareAvailable: true,
      hardwarePending: false,
      os: { name: 'Windows 11 Pro', version: null, build: '26200.9457', arch: 'x64' },
      hostname: 'dev-machine',
      uptimeMs: 1000,
      cpu: null,
      gpus: [],
      board: null,
      bios: null,
    };
    const systemInfo = {
      get: vi.fn(async () => snapshot),
      live: vi.fn(() => ({ cpuPercent: 7, memTotalBytes: 100, memUsedBytes: 40, memAvailableBytes: 60 })),
      invalidate: vi.fn(),
    };
    const host = createEngineHost({ store, systemInfo });

    await expect(host.getSystemInfo(true)).resolves.toEqual(snapshot);
    expect(systemInfo.get).toHaveBeenCalledWith(true);
    expect(host.getSystemInfoLive()).toEqual({
      cpuPercent: 7,
      memTotalBytes: 100,
      memUsedBytes: 40,
      memAvailableBytes: 60,
    });
  });
});
