import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import {
  lstat as lstatAsync,
  readdir as readdirAsync,
  rmdir as rmdirAsync,
  unlink as unlinkAsync,
} from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import type { PlanItem } from './plan';
import { checkDeletable } from './guard';
import type { GuardOptions } from './guard';

const execFileAsync = promisify(execFile);

export interface DeleteError {
  path: string;
  code: string;
}

export interface DeleteOutcome {
  status: 'done' | 'partial' | 'failed' | 'already-gone';
  deletedBytes: number;
  skippedLocked: number;
  errors: DeleteError[];
}

export interface DeleteTreeDeps {
  readdir?: typeof readdirSync;
  lstat?: typeof lstatSync;
}

export interface ItemResult extends DeleteOutcome {
  ruleId: string;
  path: string;
  action: PlanItem['action']['kind'];
  plannedBytes: number;
  /** Bytes moved to the holding area instead of deleted (review items only). */
  heldBytes?: number;
}

export interface EmptyRecycleBinResult {
  ok: boolean;
  code?: string;
  detail?: string;
}

function resolvePowerShell(): string {
  const candidate = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  return existsSync(candidate) ? candidate : 'powershell.exe';
}

export function defaultEmptyRecycleBin(): EmptyRecycleBinResult {
  if (process.platform !== 'win32') return { ok: false, code: 'RECYCLE-BIN-UNSUPPORTED' };
  try {
    execFileSync(
      resolvePowerShell(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Clear-RecycleBin -Force -Confirm:$false -ErrorAction Stop -DriveLetter $env:SystemDrive',
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'RECYCLE-BIN-ERROR', detail: codeOf(error) };
  }
}

export async function defaultEmptyRecycleBinAsync(): Promise<EmptyRecycleBinResult> {
  if (process.platform !== 'win32') return { ok: false, code: 'RECYCLE-BIN-UNSUPPORTED' };
  try {
    await execFileAsync(
      resolvePowerShell(),
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Clear-RecycleBin -Force -Confirm:$false -ErrorAction Stop -DriveLetter $env:SystemDrive',
      ],
      {
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, code: 'RECYCLE-BIN-ERROR', detail: codeOf(error) };
  }
}

const FILE_LOCKED_CODES = new Set(['EBUSY', 'EPERM']);

export function deletePathTree(target: string, deps: DeleteTreeDeps = {}): DeleteOutcome {
  const readdir = deps.readdir ?? readdirSync;
  const lstat = deps.lstat ?? lstatSync;
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [] };

  if (!isAbsolute(target)) {
    outcome.errors.push({ path: target, code: 'RELATIVE-PATH' });
    outcome.status = 'failed';
    return outcome;
  }

  let rootStat;
  try {
    rootStat = lstat(normalize(target));
  } catch (error) {
    if (codeOf(error) === 'ENOENT') {
      return { status: 'already-gone', deletedBytes: 0, skippedLocked: 0, errors: [] };
    }
    outcome.errors.push({ path: target, code: codeOf(error) });
    outcome.status = 'failed';
    return outcome;
  }

  if (rootStat.isSymbolicLink()) {
    outcome.errors.push({ path: target, code: 'ELINK' });
    outcome.status = 'failed';
    return outcome;
  }

  if (rootStat.isDirectory()) {
    walkDirectory(normalize(target), outcome, { readdir, lstat });
    try {
      rmdirSync(normalize(target));
    } catch (error) {
      const code = codeOf(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        outcome.errors.push({ path: target, code });
      }
    }
  } else {
    removeFile(normalize(target), rootStat.size, outcome);
  }

  outcome.status = deriveStatus(outcome);
  return outcome;
}

/**
 * The same walk as deletePathTree, with the same rules (links are refused, never followed; locked files are
 * skipped), but asynchronous so a large tree never blocks the process it runs in.
 */
export async function deletePathTreeAsync(target: string): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [] };
  if (!isAbsolute(target)) {
    return { ...outcome, status: 'failed', errors: [{ path: target, code: 'RELATIVE-PATH' }] };
  }
  const root = normalize(target);
  let rootStat;
  try {
    rootStat = await lstatAsync(root);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return { status: 'already-gone', deletedBytes: 0, skippedLocked: 0, errors: [] };
    return { ...outcome, status: 'failed', errors: [{ path: target, code: codeOf(error) }] };
  }
  if (rootStat.isSymbolicLink()) {
    return { ...outcome, status: 'failed', errors: [{ path: target, code: 'ELINK' }] };
  }
  if (rootStat.isDirectory()) {
    await walkDirectoryAsync(root, outcome);
    await removeDirectoryAsync(root, outcome);
  } else {
    await removeFileAsync(root, rootStat.size, outcome);
  }
  outcome.status = deriveStatus(outcome);
  return outcome;
}

async function walkDirectoryAsync(dir: string, outcome: DeleteOutcome): Promise<void> {
  let dirents;
  try {
    dirents = await readdirAsync(dir, { withFileTypes: true });
  } catch (error) {
    outcome.errors.push({ path: dir, code: codeOf(error) });
    return;
  }
  for (const dirent of dirents) {
    const abs = join(dir, dirent.name);
    if (dirent.isSymbolicLink()) {
      outcome.errors.push({ path: abs, code: 'ELINK' });
      continue;
    }
    let stat;
    try {
      stat = await lstatAsync(abs);
    } catch (error) {
      outcome.errors.push({ path: abs, code: codeOf(error) });
      continue;
    }
    // A junction can read as a directory in the dirent; lstat is the authority.
    if (stat.isSymbolicLink()) {
      outcome.errors.push({ path: abs, code: 'ELINK' });
      continue;
    }
    if (stat.isDirectory()) {
      await walkDirectoryAsync(abs, outcome);
      await removeDirectoryAsync(abs, outcome);
      continue;
    }
    await removeFileAsync(abs, stat.size, outcome);
  }
}

async function removeDirectoryAsync(dir: string, outcome: DeleteOutcome): Promise<void> {
  try {
    await rmdirAsync(dir);
  } catch (error) {
    const code = codeOf(error);
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') outcome.errors.push({ path: dir, code });
  }
}

async function removeFileAsync(abs: string, size: number, outcome: DeleteOutcome): Promise<void> {
  try {
    await unlinkAsync(abs);
    outcome.deletedBytes += size;
  } catch (error) {
    const code = codeOf(error);
    if (FILE_LOCKED_CODES.has(code)) outcome.skippedLocked += 1;
    else outcome.errors.push({ path: abs, code });
  }
}

export function executeItem(
  item: PlanItem,
  options: { guard?: GuardOptions; runEmptyRecycleBin?: () => EmptyRecycleBinResult } = {},
): ItemResult {
  if (item.action.kind === 'empty-recycle-bin') {
    const guardResult = checkDeletable(item.path, {
      ...(options.guard ?? {}),
      exemptExact: [item.path],
    });
    if (!guardResult.allowed) {
      return {
        ...baseResult(item),
        action: 'empty-recycle-bin',
        status: 'failed',
        deletedBytes: 0,
        skippedLocked: 0,
        errors: [{ path: item.path, code: `GUARD-${(guardResult.reason ?? 'denied').toUpperCase()}` }],
      };
    }
    const run = options.runEmptyRecycleBin ?? defaultEmptyRecycleBin;
    const result = run();
    if (result.ok) {
      return {
        ...baseResult(item),
        action: 'empty-recycle-bin',
        status: 'done',
        deletedBytes: 0,
        skippedLocked: 0,
        errors: [],
      };
    }
    return {
      ...baseResult(item),
      action: 'empty-recycle-bin',
      status: 'failed',
      deletedBytes: 0,
      skippedLocked: 0,
      errors: [{ path: item.path, code: result.code ?? 'RECYCLE-BIN-ERROR' }],
    };
  }

  const denied = guardDenial(item, options.guard);
  if (denied) return denied;

  const outcome = deletePathTree(item.path);
  return { ...outcome, ...baseResult(item), action: 'delete-path' };
}

/**
 * executeItem for the clean flow: a delete-path item is deleted with the asynchronous walk so a large folder never
 * blocks the process. The guard checks and the result shape are the same. The Recycle Bin item is unchanged.
 */
export async function executeItemAsync(
  item: PlanItem,
  options: { guard?: GuardOptions; runEmptyRecycleBin?: () => EmptyRecycleBinResult } = {},
): Promise<ItemResult> {
  if (item.action.kind === 'empty-recycle-bin') return executeItem(item, options);

  const denied = guardDenial(item, options.guard);
  if (denied) return denied;

  const outcome = await deletePathTreeAsync(item.path);
  return { ...outcome, ...baseResult(item), action: 'delete-path' };
}

function guardDenial(item: PlanItem, guard: GuardOptions | undefined): ItemResult | null {
  const guardResult = checkDeletable(item.path, { ...(guard ?? {}), exemptExact: [item.path] });
  if (guardResult.allowed) return null;
  return {
    ...baseResult(item),
    action: 'delete-path',
    status: 'failed',
    deletedBytes: 0,
    skippedLocked: 0,
    errors: [{ path: item.path, code: `GUARD-${(guardResult.reason ?? 'denied').toUpperCase()}` }],
  };
}

function baseResult(item: PlanItem): Pick<ItemResult, 'ruleId' | 'path' | 'plannedBytes'> {
  return { ruleId: item.ruleId, path: item.path, plannedBytes: item.bytes };
}

function walkDirectory(dir: string, outcome: DeleteOutcome, deps: Required<DeleteTreeDeps>): void {
  let dirents;
  try {
    dirents = deps.readdir(dir, { withFileTypes: true });
  } catch (error) {
    outcome.errors.push({ path: dir, code: codeOf(error) });
    return;
  }

  for (const dirent of dirents) {
    const abs = join(dir, dirent.name);

    if (dirent.isSymbolicLink()) {
      outcome.errors.push({ path: abs, code: 'ELINK' });
      continue;
    }

    if (dirent.isDirectory()) {
      let childStat;
      try {
        childStat = deps.lstat(abs);
      } catch (error) {
        outcome.errors.push({ path: abs, code: codeOf(error) });
        continue;
      }
      if (childStat.isSymbolicLink()) {
        outcome.errors.push({ path: abs, code: 'ELINK' });
        continue;
      }
      walkDirectory(abs, outcome, deps);
      try {
        rmdirSync(abs);
      } catch (error) {
        const code = codeOf(error);
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
          outcome.errors.push({ path: abs, code });
        }
      }
      continue;
    }

    let size: number;
    try {
      size = deps.lstat(abs).size;
    } catch (error) {
      outcome.errors.push({ path: abs, code: codeOf(error) });
      continue;
    }
    removeFile(abs, size, outcome);
  }
}

function removeFile(abs: string, size: number, outcome: DeleteOutcome): void {
  try {
    unlinkSync(abs);
    outcome.deletedBytes += size;
  } catch (error) {
    const code = codeOf(error);
    if (FILE_LOCKED_CODES.has(code)) {
      outcome.skippedLocked += 1;
    } else {
      outcome.errors.push({ path: abs, code });
    }
  }
}

function deriveStatus(outcome: DeleteOutcome): DeleteOutcome['status'] {
  const hasFailures = outcome.skippedLocked > 0 || outcome.errors.length > 0;
  if (!hasFailures) return 'done';
  if (outcome.errors.length > 0 && outcome.deletedBytes === 0 && outcome.skippedLocked === 0) return 'failed';
  return 'partial';
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}
