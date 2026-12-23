import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listVolumes, listVolumesAsync, querySeekPenalty, resetVolumeCache } from '../src/system/drive-type';
import type { DiskApi, MediaType } from '../src/system/drive-type';
import { readPersistentCache, writePersistentCache } from '../src/system/persistent-cache';

const powershell = vi.hoisted(() => ({ calls: 0, stdout: '[]' }));

vi.mock('node:child_process', () => {
  const execFile = (_file: string, _args: string[], _options: unknown, done: (...a: unknown[]) => void): void => {
    powershell.calls += 1;
    done(null, { stdout: powershell.stdout, stderr: '' });
  };
  const execFileSync = (): string => {
    powershell.calls += 1;
    return powershell.stdout;
  };
  return { execFile, execFileSync };
});

function fakeDisk(answer: { ok?: boolean; returned?: number; penalty?: number; handle?: number }) {
  const closed: Array<number | bigint> = [];
  const opened: Array<[string, number, number]> = [];
  const api: DiskApi = {
    open: (path, access, share) => {
      opened.push([path, access, share]);
      return answer.handle ?? 42;
    },
    control: (_handle, code, input, _inputLength, output, _outputLength, returned) => {
      expect(code).toBe(0x002d1400);
      expect(input.readUInt32LE(0)).toBe(7);
      expect(input.readUInt32LE(4)).toBe(0);
      output[8] = answer.penalty ?? 0;
      returned[0] = answer.returned ?? 12;
      return answer.ok ?? true;
    },
    close: (handle) => closed.push(handle) > 0,
  };
  return { api, closed, opened };
}

describe('querySeekPenalty', () => {
  it('asks the volume without any access rights and reads the answer', () => {
    const ssd = fakeDisk({ penalty: 0 });
    expect(querySeekPenalty('C:\\', ssd.api)).toBe('ssd');
    expect(ssd.opened).toEqual([['\\\\.\\C:', 0, 7]]);
    expect(ssd.closed).toEqual([42]);
    expect(querySeekPenalty('G:\\', fakeDisk({ penalty: 1 }).api)).toBe('hdd');
  });

  it('says unknown when the query is refused or short, and still closes the handle', () => {
    for (const disk of [fakeDisk({ ok: false }), fakeDisk({ returned: 8 })]) {
      expect(querySeekPenalty('C:\\', disk.api)).toBe('unknown');
      expect(disk.closed).toEqual([42]);
    }
  });

  it('says unknown when the volume cannot be opened, the root is not a drive or there is no API', () => {
    const refused = fakeDisk({ handle: -1 });
    expect(querySeekPenalty('C:\\', refused.api)).toBe('unknown');
    expect(refused.closed).toEqual([]);
    expect(querySeekPenalty('\\\\server\\share', fakeDisk({}).api)).toBe('unknown');
    expect(querySeekPenalty('C:\\', null)).toBe('unknown');
  });
});

describe.runIf(process.platform === 'win32')('media types with a native answer', () => {
  const dirs: string[] = [];
  const cacheFile = (): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dust-media-'));
    dirs.push(dir);
    return join(dir, 'volumes.json');
  };
  const ssd = (): MediaType => 'ssd';
  const silent = (): MediaType => 'unknown';
  const fixed = <T extends { driveType: string }>(volumes: T[]): T[] =>
    volumes.filter((volume) => volume.driveType === 'fixed');

  beforeEach(() => {
    resetVolumeCache();
    powershell.calls = 0;
    powershell.stdout = '[]';
  });

  afterEach(() => {
    resetVolumeCache();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('never starts PowerShell when every fixed volume answers', async () => {
    const listed = await listVolumesAsync({ awaitMediaTypes: true, seekPenalty: ssd });
    expect(fixed(listed).length).toBeGreaterThan(0);
    expect(fixed(listed).every((volume) => volume.mediaType === 'ssd')).toBe(true);
    resetVolumeCache();
    expect(fixed(listVolumes({ seekPenalty: ssd })).every((volume) => volume.mediaType === 'ssd')).toBe(true);
    expect(powershell.calls).toBe(0);
  });

  it.each(['hdd', 'unknown'] as const)('prefers the native answer to a persisted "%s"', async (stale) => {
    const path = cacheFile();
    const real = await listVolumesAsync({ seekPenalty: ssd });
    resetVolumeCache();
    writePersistentCache(
      path,
      fixed(real).map((volume) => ({ ...volume, mediaType: stale })),
    );
    const listed = await listVolumesAsync({ cacheFile: path, awaitMediaTypes: true, seekPenalty: ssd });
    expect(fixed(listed).every((volume) => volume.mediaType === 'ssd')).toBe(true);
    expect(powershell.calls).toBe(0);
  });

  it('asks PowerShell only for what the disks do not answer, and keeps the native answers', async () => {
    const path = cacheFile();
    const roots = fixed(await listVolumesAsync({ seekPenalty: ssd })).map((volume) => volume.root);
    resetVolumeCache();
    powershell.stdout = JSON.stringify(roots.map((root) => ({ root, DriveType: 'Fixed', MediaType: 'HDD' })));
    const [first] = roots;
    const listed = await listVolumesAsync({
      cacheFile: path,
      awaitMediaTypes: true,
      seekPenalty: (root) => (root === first ? 'unknown' : 'ssd'),
    });
    expect(powershell.calls).toBe(1);
    const expected = roots.map((root) => (root === first ? 'hdd' : 'ssd'));
    expect(fixed(listed).map((volume) => volume.mediaType)).toEqual(expected);
    expect(readPersistentCache<Array<{ mediaType: string }>>(path, 60_000)?.map((v) => v.mediaType)).toEqual(expected);
  });

  it('falls back to PowerShell in the synchronous list, and keeps the volumes when that says nothing', () => {
    const listed = listVolumes({ seekPenalty: silent });
    expect(powershell.calls).toBe(1);
    expect(fixed(listed).length).toBeGreaterThan(0);
    expect(fixed(listed).every((volume) => volume.mediaType === 'unknown')).toBe(true);
  });
});
