import { join } from 'node:path';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SnapshotStore } from '../src/snapshot/store';
import { buildSnapshot } from '../src/snapshot/build';
import { ScanSession } from '../src/scanner/session';
import type { SnapshotData } from '../src/snapshot/schema';
import { Fixture } from './fixtures';

describe('SnapshotStore', () => {
  let dir: string;
  let store: SnapshotStore;

  beforeEach(() => {
    dir = join(tmpdir(), `dust-store-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    mkdirSync(dir, { recursive: true });
    store = new SnapshotStore({
      snapshotPath: join(dir, 'snapshot.json'),
      userPath: join(dir, 'user.json'),
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  async function scannedSnapshot(): Promise<SnapshotData> {
    const fixture = new Fixture();
    try {
      fixture.file('a/f1.txt', '0123456789');
      const result = await new ScanSession({ root: fixture.root, pool: false }).start();
      return buildSnapshot({
        root: fixture.root,
        startedAt: 1,
        finishedAt: 2,
        status: 'complete',
        tree: result.tree,
        projects: [],
        categories: [],
        disks: [],
      });
    } finally {
      fixture.cleanup();
    }
  }

  it('reports missing for a fresh store and roundtrips a snapshot', async () => {
    expect(store.load()).toEqual({ kind: 'missing' });

    const snapshot = await scannedSnapshot();
    expect(store.save(snapshot)).toEqual({ ok: true });
    const loaded = store.load();
    expect(loaded).toEqual({ kind: 'ok', snapshot });
  });

  it('reports corrupt for garbage and for wrong shapes without throwing', () => {
    writeFileSync(join(dir, 'snapshot.json'), '{oops');
    expect(store.load()).toEqual({ kind: 'corrupt', reason: 'invalid-json' });

    writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ schemaVersion: 999 }));
    const versioned = store.load();
    expect(versioned).toEqual({ kind: 'corrupt', reason: 'schema-version' });

    writeFileSync(join(dir, 'snapshot.json'), '5');
    expect(store.load()).toEqual({ kind: 'corrupt', reason: 'not-an-object' });
  });

  it('reports save failure instead of throwing when the path is unusable', () => {
    const blocked = new SnapshotStore({
      snapshotPath: join(dir, 'unwritable'),
      userPath: join(dir, 'user.json'),
    });
    mkdirSync(join(dir, 'unwritable'));
    const result = blocked.save({
      schemaVersion: 2,
      rulesVersion: '1',
      root: 'F:\\x',
      startedAt: 0,
      finishedAt: 0,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [],
      matches: [],
      projects: [],
      folders: [],
    });
    expect(result.ok).toBe(false);
    expect(typeof result.error).toBe('string');
  });

  it('stores pins separately so rescans never wipe them', async () => {
    expect(store.getPins()).toEqual([]);
    expect(store.setPins(['C:\\dev\\old'])).toEqual({ ok: true });
    expect(store.getPins()).toEqual(['C:\\dev\\old']);

    const snapshot = await scannedSnapshot();
    expect(store.save(snapshot)).toEqual({ ok: true });
    expect(store.getPins()).toEqual(['C:\\dev\\old']);
  });

  it('keeps the holding retention to the offered choices, next to the pins', () => {
    expect(store.getHoldRetentionDays()).toBe(3);
    expect(store.setPins(['C:\\dev\\old'])).toEqual({ ok: true });
    expect(store.setHoldRetentionDays(7)).toEqual({ ok: true });
    expect(store.getHoldRetentionDays()).toBe(7);
    expect(store.getPins()).toEqual(['C:\\dev\\old']);
    expect(store.setHoldRetentionDays(5).ok).toBe(false);
    expect(store.getHoldRetentionDays()).toBe(7);
  });

  it('returns empty pins for missing or corrupt preference files', () => {
    expect(store.getPins()).toEqual([]);
    writeFileSync(join(dir, 'user.json'), '{oops');
    expect(store.getPins()).toEqual([]);
    writeFileSync(join(dir, 'user.json'), JSON.stringify({ pins: 'not-an-array' }));
    expect(store.getPins()).toEqual([]);
  });

  it('tracks installed-app changes without clobbering pins', () => {
    expect(store.getAppsChangedAt()).toBeNull();
    expect(store.setPins(['C:\\dev\\old'])).toEqual({ ok: true });
    expect(store.markAppsChanged(1234)).toEqual({ ok: true });

    expect(store.getAppsChangedAt()).toBe(1234);
    expect(store.getPins()).toEqual(['C:\\dev\\old']);

    store.setPins(['C:\\dev\\new']);
    expect(store.getAppsChangedAt()).toBe(1234);
  });

  it('ignores corrupt or missing app-change markers', () => {
    expect(store.getAppsChangedAt()).toBeNull();
    writeFileSync(join(dir, 'user.json'), JSON.stringify({ pins: [], appsChangedAt: 'later' }));
    expect(store.getAppsChangedAt()).toBeNull();
    writeFileSync(join(dir, 'user.json'), '{oops');
    expect(store.getAppsChangedAt()).toBeNull();
  });

  it('saves asynchronously and round-trips through load', async () => {
    const snapshot = {
      schemaVersion: 2 as const,
      rulesVersion: '1',
      root: 'C:\\',
      startedAt: 10,
      finishedAt: 20,
      status: 'complete' as const,
      cleanedAt: null,
      disks: [],
      categories: [],
      matches: [],
      projects: [],
      folders: [],
    };
    const result = await store.saveAsync(snapshot);
    expect(result).toEqual({ ok: true });
    const loaded = store.load();
    expect(loaded.kind).toBe('ok');
    if (loaded.kind !== 'ok') return;
    expect(loaded.snapshot.root).toBe('C:\\');
  });

  it('drops what rules for one program found, and moves rules that changed category', () => {
    const match = (ruleId: string, category: string) => ({
      path: `C:\\${ruleId}`,
      ruleId,
      category,
      bytes: 5,
      grade: 'safe' as const,
      evidence: 'x',
    });
    const saved = [
      match('npm-cache', 'npm-cache'),
      match('app-updaters', 'app-caches'),
      match('cache-chrome', 'app-caches'),
      match('cache-discovery', 'app-caches'),
      match('dev-maven', 'dev-caches'),
      match('system-temp', 'temp'),
      match('crash-dumps', 'windows-leftovers'),
      match('explorer-caches', 'windows-leftovers'),
      match('detected-caches', 'app-caches'),
    ];
    store.save({
      schemaVersion: 2,
      rulesVersion: '2',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: saved.map(({ ruleId, category }) => ({ ruleId, category, bytes: 5, items: 1 })),
      matches: saved,
      projects: [],
      folders: [],
    });
    const loaded = store.load();
    if (loaded.kind !== 'ok') throw new Error(loaded.kind);
    const kept = [
      ['system-temp', 'temp'],
      ['crash-dumps', 'logs'],
      ['explorer-caches', 'app-caches'],
      ['detected-caches', 'app-caches'],
    ];
    expect(loaded.snapshot.matches.map(({ ruleId, category }) => [ruleId, category])).toEqual(kept);
    expect(loaded.snapshot.categories.map(({ ruleId, category }) => [ruleId, category])).toEqual(kept);
  });

  it('reports a failed async save instead of throwing', async () => {
    const blocked = new SnapshotStore({
      snapshotPath: join(dir, 'missing-dir'),
      userPath: join(dir, 'user.json'),
    });
    mkdirSync(join(dir, 'missing-dir'));
    const result = await blocked.saveAsync({
      schemaVersion: 2,
      rulesVersion: '1',
      root: 'C:\\',
      startedAt: 0,
      finishedAt: 0,
      status: 'complete',
      cleanedAt: null,
      disks: [],
      categories: [],
      matches: [],
      projects: [],
      folders: [],
    });
    expect(result.ok).toBe(false);
  });
});
