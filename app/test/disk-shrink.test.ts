import { describe, expect, it, vi } from 'vitest';
import { createDiskShrinker } from '../src/main/host/disk-shrink';
import type { DiskTools } from '../src/main/host/disk-shrink';

const DISK = 'C:\\wsl\\ext4.vhdx';

describe('disk shrinker', () => {
  it('works only on disks from the scan, one at a time, and can be stopped', async () => {
    const shrink = vi.fn<DiskTools['shrink']>(
      (_path, options) =>
        new Promise((resolve) => {
          options?.onProgress?.(0.4);
          options?.signal?.addEventListener('abort', () =>
            resolve({ ok: true, stopped: true, bytesBefore: 9, bytesAfter: 9 }),
          );
        }),
    );
    const check = vi.fn<DiskTools['check']>(() => ({ ok: true, bytes: 9, freeBytes: 5 }));
    const disks = createDiskShrinker(() => [DISK], { check, shrink });

    const refused = { ok: false, reason: 'not-listed' };
    expect(disks.check('C:\\', 'C:\\other.vhdx')).toEqual(refused);
    expect(await disks.shrink('C:\\', 'C:\\wsl\\..\\other.vhdx')).toEqual(refused);
    expect(check).not.toHaveBeenCalled();
    expect(disks.check('C:\\', DISK.toUpperCase())).toMatchObject({ ok: true });
    expect(check).toHaveBeenCalledExactlyOnceWith(DISK);

    expect(disks.progress()).toBeNull();
    const first = disks.shrink('C:\\', DISK);
    expect(disks.progress()).toEqual({ path: DISK, fraction: 0.4 });
    expect(await disks.shrink('C:\\', DISK)).toEqual({ ok: false, reason: 'busy' });
    disks.stop();
    expect(await first).toMatchObject({ ok: true, stopped: true });
    expect(disks.progress()).toBeNull();
    expect(shrink).toHaveBeenCalledOnce();
  });

  it('turns an unexpected error into an answer', async () => {
    const broken = () => {
      throw new Error('boom');
    };
    const disks = createDiskShrinker(() => [DISK], { check: broken, shrink: broken });
    expect(disks.check('C:\\', DISK)).toEqual({ ok: false, reason: 'unsupported' });
    expect(await disks.shrink('C:\\', DISK)).toEqual({ ok: false, reason: 'failed' });
  });
});
