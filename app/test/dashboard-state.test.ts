import { RULES_VERSION } from '@dust/core';
import type { SnapshotData, VolumeInfo } from '@dust/core';
import { describe, expect, it } from 'vitest';
import { buildDashboardState } from '../src/main/host/dashboard';

function snapshot(overrides: Partial<SnapshotData> = {}): SnapshotData {
  return {
    schemaVersion: 2,
    rulesVersion: RULES_VERSION,
    root: 'C:\\Data',
    startedAt: 10,
    finishedAt: 20,
    status: 'complete',
    cleanedAt: null,
    disks: [{ volume: 'C:\\', totalBytes: 1000, freeBytes: 400 }],
    categories: [
      { ruleId: 'system-temp', category: 'temp', bytes: 100, items: 2 },
      // The user's own files are listed, but are not space that can be cleaned.
      { ruleId: 'large-files', category: 'large-files', bytes: 9_000, items: 1 },
    ],
    matches: [],
    projects: [],
    folders: [],
    ...overrides,
  };
}

const volumes: VolumeInfo[] = [
  { root: 'C:\\', label: 'System', driveType: 'fixed', mediaType: 'unknown' },
  { root: 'E:\\', label: null, driveType: 'removable', mediaType: 'unknown' },
];

const usage = [
  { volume: 'C:\\', label: 'System', totalBytes: 1000, freeBytes: 400 },
  { volume: 'E:\\', label: null, totalBytes: null, freeBytes: null },
];

describe('buildDashboardState', () => {
  it('attaches snapshot analytics to the analyzed volume only and marks external drives', () => {
    const state = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'ok', snapshot: snapshot() },
      scan: null,
      systemRoot: 'C:\\',
    });
    const system = state.volumes.find((volume) => volume.root === 'C:\\')!;
    const usb = state.volumes.find((volume) => volume.root === 'E:\\')!;

    expect(system).toMatchObject({
      label: 'System',
      external: false,
      role: 'system',
      totalBytes: 1000,
      freeBytes: 400,
      lastAnalyzedAt: 20,
      reclaimableBytes: 100,
    });
    expect(usb).toMatchObject({ external: true, role: 'browse', lastAnalyzedAt: null, reclaimableBytes: null });
    expect(state.snapshot).toMatchObject({ status: 'ok', reclaimableBytes: 100, rulesStale: false });
    expect(state.scan).toBeNull();
  });

  it('flags stale rules and cancelled snapshots', () => {
    const state = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'ok', snapshot: snapshot({ rulesVersion: '999', status: 'cancelled', cleanedAt: 30 }) },
      scan: { kind: 'analyze', root: 'C:\\', startedAt: 5 },
      systemRoot: 'C:\\',
    });
    expect(state.snapshot).toMatchObject({ scanStatus: 'cancelled', rulesStale: true, cleanedAt: 30 });
    expect(state.scan).toEqual({ kind: 'analyze', root: 'C:\\', startedAt: 5 });
  });

  it('reports missing and corrupt snapshots', () => {
    const missing = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'missing' },
      scan: null,
      systemRoot: 'C:\\',
    });
    expect(missing.snapshot).toMatchObject({ status: 'missing', reclaimableBytes: null, rulesStale: false });
    expect(missing.volumes.every((volume) => volume.lastAnalyzedAt === null)).toBe(true);

    const corrupt = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'corrupt', reason: 'invalid-json' },
      scan: null,
      systemRoot: 'C:\\',
    });
    expect(corrupt.snapshot).toEqual({
      status: 'corrupt',
      reason: 'invalid-json',
      root: null,
      finishedAt: null,
      scanStatus: null,
      reclaimableBytes: null,
      cleanedAt: null,
      rulesStale: false,
      installedAppsStale: false,
    });
  });

  it('flags snapshots that predate the last installed-app change', () => {
    const stale = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'ok', snapshot: snapshot() },
      scan: null,
      systemRoot: 'C:\\',
      appsChangedAt: 30,
    });
    expect(stale.snapshot).toMatchObject({ installedAppsStale: true, finishedAt: 20 });

    const fresh = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'ok', snapshot: snapshot() },
      scan: null,
      systemRoot: 'C:\\',
      appsChangedAt: 10,
    });
    expect(fresh.snapshot).toMatchObject({ installedAppsStale: false });

    const none = buildDashboardState({
      volumes,
      usage,
      snapshot: { kind: 'ok', snapshot: snapshot() },
      scan: null,
      systemRoot: 'C:\\',
    });
    expect(none.snapshot).toMatchObject({ installedAppsStale: false });
  });
});
