import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { DAY_MS, HOLDING_DIR_NAME, HoldingStore } from '@dust/core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EngineHost } from '../src/main/host/engine-host';
import { createHoldingService } from '../src/main/host/holding-host';
import type { HoldingPreferences } from '../src/main/host/holding-host';
import { subtractCategories } from '../src/main/host/cleanup';
import { registerIpcHandlers } from '../src/main/ipc';
import type { IpcRegistrar } from '../src/main/ipc';
import { IPC } from '../src/shared/ipc';
import type { CleanReport } from '../src/shared/ipc';
import { TempTree } from './fixtures';

function memoryPreferences(initial = 3): HoldingPreferences & { days: number } {
  return {
    days: initial,
    getHoldRetentionDays() {
      return this.days;
    },
    setHoldRetentionDays(days: number) {
      if (![1, 3, 7, 30].includes(days)) return { ok: false };
      this.days = days;
      return { ok: true };
    },
  };
}

describe('holding service', () => {
  let tree: TempTree;
  let clock: number;
  let store: HoldingStore;
  let errors: string[];

  beforeEach(() => {
    tree = new TempTree();
    clock = 10 * DAY_MS;
    errors = [];
    store = new HoldingStore({
      manifestDir: join(tree.root, 'holding'),
      systemHoldingRoot: join(tree.root, 'local', HOLDING_DIR_NAME),
      now: () => clock,
      hide: () => {},
    });
  });

  afterEach(() => {
    tree.cleanup();
  });

  function service(preferences = memoryPreferences()) {
    return createHoldingService({ store, preferences, onError: (scope) => errors.push(scope) });
  }

  it('reports each session with its expiry date from the retention setting', () => {
    store.hold('s1', tree.file('a.txt', 'aaaa'), 4);
    const state = service(memoryPreferences(7)).state();
    expect(state).toEqual({
      sessions: [{ id: 's1', createdAt: clock, expiresAt: clock + 7 * DAY_MS, bytes: 4, items: 1 }],
      totalBytes: 4,
      retentionDays: 7,
      retentionChoices: [1, 3, 7, 30],
    });
  });

  it('undoes and empties sessions', async () => {
    const restored = tree.file('docs/one.txt', '1');
    store.hold('s1', restored, 1);
    store.hold('s2', tree.file('docs/two.txt', '22'), 2);
    const holding = service();

    expect(holding.undo('s1')).toEqual({ ok: true, restored: 1, conflicts: [], failed: 0 });
    expect(readFileSync(restored, 'utf8')).toBe('1');
    expect(await holding.empty(null)).toEqual({ ok: true, freedBytes: 2, failed: 0 });
    expect(holding.state().totalBytes).toBe(0);
  });

  it('turns an invalid session id into a failed result instead of throwing', () => {
    expect(service().undo('..\\escape')).toEqual({ ok: false, restored: 0, conflicts: [], failed: 0 });
    expect(errors).toEqual(['holding.undo']);
  });

  it('keeps the retention setting to the offered choices', () => {
    const preferences = memoryPreferences();
    const holding = service(preferences);
    expect(holding.setRetention(30).retentionDays).toBe(30);
    expect(holding.setRetention(5).retentionDays).toBe(30);
  });

  it('frees expired sessions and keeps recent ones during startup maintenance', async () => {
    const old = tree.file('old.txt', 'old');
    store.hold('old', old, 3);
    clock += 4 * DAY_MS;
    store.hold('recent', tree.file('recent.txt', 'r'), 1);

    await service().maintain();
    expect(store.list().map((session) => session.id)).toEqual(['recent']);
    expect(existsSync(old)).toBe(false);
  });
});

describe('subtractCategories with held items', () => {
  it('removes held bytes from the category, since the item left its place', () => {
    const report = {
      items: [
        {
          ruleId: 'npm-project-modules',
          path: 'C:\\dev\\old\\node_modules',
          category: 'npm-projects',
          action: 'delete-path',
          status: 'done',
          plannedBytes: 50,
          deletedBytes: 0,
          heldBytes: 50,
          skippedLocked: 0,
          errorCount: 0,
          restoreCommand: null,
        },
      ],
    } as unknown as CleanReport;
    const categories = [{ ruleId: 'npm-project-modules', category: 'npm-projects' as const, bytes: 80, items: 2 }];
    expect(subtractCategories(categories, report)).toEqual([
      { ruleId: 'npm-project-modules', category: 'npm-projects', bytes: 30, items: 1 },
    ]);
  });
});

describe('holding IPC', () => {
  class Registrar implements IpcRegistrar {
    readonly handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
    handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown): void {
      this.handlers.set(channel, listener);
    }
    invoke(channel: string, ...args: unknown[]): unknown {
      return this.handlers.get(channel)!({}, ...args);
    }
  }

  const off = () => () => {};
  const undone: string[] = [];
  const host = {
    onEvent: off,
    onUninstallEvent: off,
    onStartupEvent: off,
    duplicates: { undone: (id: string) => void undone.push(id) },
  } as unknown as EngineHost;
  const shell = { revealPath: async () => {}, relaunchElevated: async () => 'started' as const };

  it('passes valid arguments through and refuses the rest', async () => {
    const calls: unknown[][] = [];
    const holding = {
      state: () => ({ sessions: [], totalBytes: 0, retentionDays: 3, retentionChoices: [1, 3, 7, 30] }),
      undo: (id: string) => (calls.push(['undo', id]), { ok: true, restored: 1, conflicts: [], failed: 0 }),
      empty: async (id: string | null) => (calls.push(['empty', id]), { ok: true, freedBytes: 5, failed: 0 }),
      setRetention: (days: number) => (
        calls.push(['retention', days]),
        { sessions: [], totalBytes: 0, retentionDays: days, retentionChoices: [1, 3, 7, 30] }
      ),
      maintain: async () => {},
    };
    const registrar = new Registrar();
    registerIpcHandlers(registrar, host, { send: () => {} }, shell, undefined, null, holding);

    expect(registrar.invoke(IPC.holdingUndo, 's1')).toMatchObject({ ok: true, restored: 1 });
    expect(registrar.invoke(IPC.holdingUndo, 42)).toEqual({ ok: false, restored: 0, conflicts: [], failed: 0 });
    expect(await registrar.invoke(IPC.holdingEmpty, null)).toMatchObject({ ok: true, freedBytes: 5 });
    expect(registrar.invoke(IPC.holdingEmpty, { all: true })).toEqual({ ok: false, freedBytes: 0, failed: 0 });
    expect(registrar.invoke(IPC.holdingRetentionSet, 7)).toMatchObject({ retentionDays: 7 });
    expect(registrar.invoke(IPC.holdingRetentionSet, '7')).toMatchObject({ retentionDays: 3 });
    expect(undone).toEqual(['s1']);
    expect(calls).toEqual([
      ['undo', 's1'],
      ['empty', null],
      ['retention', 7],
    ]);
  });

  it('answers with an empty state when no holding service is wired', () => {
    const registrar = new Registrar();
    registerIpcHandlers(registrar, host, { send: () => {} }, shell);
    expect(registrar.invoke(IPC.holdingGet)).toMatchObject({ sessions: [], totalBytes: 0 });
  });
});
