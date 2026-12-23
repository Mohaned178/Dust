import { describe, expect, it } from 'vitest';
import { defaultWorkerCount, defaultWorkersForVolume } from '../src/scan/limits';

describe('defaultWorkerCount', () => {
  it('leaves one core free, between two and eight workers', () => {
    expect([1, 2, 3, 4, 6, 9, 32].map((cores) => defaultWorkerCount(cores))).toEqual([2, 2, 2, 3, 5, 8, 8]);
  });
});

describe('defaultWorkersForVolume', () => {
  it('uses two workers for spinning disks', () => {
    expect(defaultWorkersForVolume('hdd')).toBe(2);
  });

  it('falls back to the default count for ssd and unknown media', () => {
    const ssd = defaultWorkersForVolume('ssd');
    const unknown = defaultWorkersForVolume(undefined);
    expect(ssd).toBe(defaultWorkerCount());
    expect(unknown).toBe(ssd);
  });
});
