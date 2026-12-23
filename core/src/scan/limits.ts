import { availableParallelism } from 'node:os';
import type { PoolLimits } from './protocol';

export const DEFAULT_POOL_LIMITS: PoolLimits = {
  splitAfterEntries: 2_000,
  batchIntervalMs: 200,
  batchMaxItems: 500,
};

// One core stays free for the window. Two workers is the least that still keeps
// a disk busy while the other one adds up sizes.
export function defaultWorkerCount(parallelism = availableParallelism()): number {
  return Math.min(8, Math.max(2, parallelism - 1));
}

export const HDD_WORKERS = 2;

export function defaultWorkersForVolume(mediaType: 'ssd' | 'hdd' | 'unknown' | undefined): number {
  return mediaType === 'hdd' ? HDD_WORKERS : defaultWorkerCount();
}
