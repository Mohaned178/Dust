import { rmdir, unlink } from 'node:fs/promises';
import type { DeleteOutcome } from './executor';

/** Follows a delete file by file, and can end it early. What was deleted until then stays deleted. */
export interface DeleteWatch {
  onFile?: (path: string, bytes: number) => void;
  stopped?: () => boolean;
}

/** Shown to the person as examples; the count is exact. */
const MAX_LOCKED_NAMES = 5;

export function noteLocked(outcome: DeleteOutcome, path: string): void {
  outcome.skippedLocked += 1;
  if ((outcome.locked?.length ?? 0) < MAX_LOCKED_NAMES) outcome.locked = [...(outcome.locked ?? []), path];
}

/** True when the person asked to stop; the outcome then says so. */
export function isStopped(outcome: DeleteOutcome, watch: DeleteWatch | undefined): boolean {
  if (watch?.stopped?.() !== true) return false;
  outcome.stopped = true;
  return true;
}

const FILE_LOCKED_CODES = new Set(['EBUSY', 'EPERM']);

export function isLockedCode(code: string): boolean {
  return FILE_LOCKED_CODES.has(code);
}

export function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

export async function removeDirectoryAsync(dir: string, outcome: DeleteOutcome): Promise<void> {
  try {
    await rmdir(dir);
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') outcome.errors.push({ path: dir, code });
  }
}

export async function removeFileAsync(
  abs: string,
  size: number,
  outcome: DeleteOutcome,
  watch?: DeleteWatch,
): Promise<void> {
  try {
    await unlink(abs);
    outcome.deletedBytes += size;
    watch?.onFile?.(abs, size);
  } catch (error) {
    const code = codeOf(error);
    if (isLockedCode(code)) noteLocked(outcome, abs);
    else outcome.errors.push({ path: abs, code });
  }
}

export function deriveStatus(outcome: DeleteOutcome): DeleteOutcome['status'] {
  if (outcome.stopped === true) return 'partial';
  const hasFailures = outcome.skippedLocked > 0 || outcome.errors.length > 0;
  if (!hasFailures) return 'done';
  if (outcome.errors.length > 0 && outcome.deletedBytes === 0 && outcome.skippedLocked === 0) return 'failed';
  return 'partial';
}
