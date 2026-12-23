import { execFile, execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { lstat as lstatAsync, readdir as readdirAsync } from 'node:fs/promises';
import { isAbsolute, join, normalize } from 'node:path';
import { promisify } from 'node:util';
import type { PlanItem } from './plan';
import { checkDeletable } from './guard';
import type { GuardOptions } from './guard';
import { deleteContained } from './contained';
import type { ContainedDeps } from './contained';
import { SYSTEM_TEMP_RULE_ID, isUsableAgeLimit } from './action';
import { deleteOldChildrenAsync } from './old-children';
import { createManagedProbe } from './managed-live';
import type { ManagedProbe, ReparseReader } from './managed-live';
import { codeOf, deriveStatus, isLockedCode, isStopped, removeDirectoryAsync, removeFileAsync } from './remove';
import type { DeleteWatch } from './remove';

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
  /**
   * Set when the action has an age limit: how many direct children were kept because something in them is new, or
   * could not be read. Not errors.
   */
  keptRecent?: number;
  /** Some of the files that were in use, as examples. */
  locked?: string[];
  /** The person stopped the clean before this item was finished. */
  stopped?: boolean;
}

export interface DeleteTreeDeps {
  readdir?: typeof readdirSync;
  lstat?: typeof lstatSync;
  /** How Windows is asked whether another program looks after an entry. Replaced in tests. */
  reparse?: ReparseReader;
}

export interface ItemResult extends DeleteOutcome {
  ruleId: string;
  path: string;
  action: PlanItem['action']['kind'];
  plannedBytes: number;
  /** Bytes moved to the holding area instead of deleted (review items only). */
  heldBytes?: number;
  /** The folder at `path` is still there: only its old contents were taken, whatever `status` says. */
  folderKept?: boolean;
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

export function deletePathTree(target: string, deps: DeleteTreeDeps = {}): DeleteOutcome {
  const readdir = deps.readdir ?? readdirSync;
  const lstat = deps.lstat ?? lstatSync;
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [] };

  if (!isAbsolute(target)) {
    outcome.errors.push({ path: target, code: 'RELATIVE-PATH' });
    outcome.status = 'failed';
    return outcome;
  }

  const probe = createManagedProbe(deps.reparse);
  // Before anything else: a tagged folder reads as an ordinary one.
  if (probe.within(normalize(target))) {
    outcome.errors.push({ path: target, code: 'MANAGED' });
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
    walkDirectory(normalize(target), outcome, { readdir, lstat }, probe);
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
export async function deletePathTreeAsync(
  target: string,
  watch?: DeleteWatch,
  reparse?: ReparseReader,
): Promise<DeleteOutcome> {
  const outcome: DeleteOutcome = { status: 'done', deletedBytes: 0, skippedLocked: 0, errors: [] };
  if (!isAbsolute(target)) {
    return { ...outcome, status: 'failed', errors: [{ path: target, code: 'RELATIVE-PATH' }] };
  }
  const root = normalize(target);
  const probe = createManagedProbe(reparse);
  if (probe.within(root)) return { ...outcome, status: 'failed', errors: [{ path: target, code: 'MANAGED' }] };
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
    await walkDirectoryAsync(root, outcome, probe, watch);
    if (outcome.stopped !== true) await removeDirectoryAsync(root, outcome);
  } else {
    await removeFileAsync(root, rootStat.size, outcome, watch);
  }
  outcome.status = deriveStatus(outcome);
  return outcome;
}

/** A link is left where it is. What another program looks after is too, and is named as that. */
function leftAlone(path: string, probe: ManagedProbe): DeleteError {
  return { path, code: probe.entry(path) ? 'MANAGED' : 'ELINK' };
}

async function walkDirectoryAsync(
  dir: string,
  outcome: DeleteOutcome,
  probe: ManagedProbe,
  watch?: DeleteWatch,
): Promise<void> {
  let dirents;
  try {
    dirents = await readdirAsync(dir, { withFileTypes: true });
  } catch (error) {
    outcome.errors.push({ path: dir, code: codeOf(error) });
    return;
  }
  // A cloud file makes all of its folder managed, so nothing next to it goes either.
  if (probe.holdsCloudFile(dir, dirents)) {
    outcome.errors.push({ path: dir, code: 'MANAGED' });
    return;
  }
  for (const dirent of dirents) {
    if (isStopped(outcome, watch)) return;
    const abs = join(dir, dirent.name);
    if (dirent.isSymbolicLink()) {
      outcome.errors.push(leftAlone(abs, probe));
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
      outcome.errors.push(leftAlone(abs, probe));
      continue;
    }
    if (stat.isDirectory()) {
      await walkDirectoryAsync(abs, outcome, probe, watch);
      if (outcome.stopped === true) return;
      await removeDirectoryAsync(abs, outcome);
      continue;
    }
    await removeFileAsync(abs, stat.size, outcome, watch);
  }
}

export function executeItem(
  item: PlanItem,
  options: { guard?: GuardOptions; runEmptyRecycleBin?: () => EmptyRecycleBinResult; reparse?: ReparseReader } = {},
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

  const denied = guardDenial(item, options.guard, options.reparse);
  if (denied) return denied;

  if (item.action.keepNewerThanMs !== undefined) return refusal(item, 'AGE-LIMIT-NEEDS-ASYNC');
  const outcome = deletePathTree(item.path, { reparse: options.reparse });
  return { ...outcome, ...baseResult(item), action: 'delete-path' };
}

/**
 * executeItem for the clean flow: a delete-path item is deleted with the asynchronous walk so a large folder never
 * blocks the process. The guard checks and the result shape are the same. The Recycle Bin item is unchanged.
 */
export async function executeItemAsync(
  item: PlanItem,
  options: {
    guard?: GuardOptions;
    runEmptyRecycleBin?: () => EmptyRecycleBinResult;
    now?: () => number;
    contained?: boolean | ContainedDeps;
    watch?: DeleteWatch;
    reparse?: ReparseReader;
  } = {},
): Promise<ItemResult> {
  if (item.action.kind === 'empty-recycle-bin') return executeItem(item, options);

  const denied = guardDenial(item, options.guard, options.reparse);
  if (denied) return denied;

  if (options.contained) {
    const { keepNewerThanMs } = item.action;
    const outcome = await deleteContained(item.path, {
      ...(options.contained === true ? {} : options.contained),
      keepNewerThanMs,
      now: options.now,
      guard: options.guard,
      watch: options.watch,
      reparse: options.reparse,
    });
    const folderKept = keepNewerThanMs !== undefined && outcome.status !== 'already-gone';
    return { ...outcome, ...baseResult(item), action: 'delete-path', ...(folderKept ? { folderKept } : {}) };
  }
  if (item.action.keepNewerThanMs !== undefined) {
    const outcome = await deleteOldChildrenAsync(item.path, item.action.keepNewerThanMs, {
      now: options.now,
      guard: options.guard,
      watch: options.watch,
      reparse: options.reparse,
    });
    return { ...outcome, ...baseResult(item), action: 'delete-path', folderKept: outcome.status !== 'already-gone' };
  }
  const outcome = await deletePathTreeAsync(item.path, options.watch, options.reparse);
  return { ...outcome, ...baseResult(item), action: 'delete-path' };
}

/** The refusal for a delete-path item that must not run, or null. Checked again right before anything is removed. */
export function guardDenial(
  item: PlanItem,
  guard: GuardOptions | undefined,
  reparse?: ReparseReader,
): ItemResult | null {
  const limit = item.action.kind === 'delete-path' ? item.action.keepNewerThanMs : undefined;
  const guardResult = checkDeletable(item.path, {
    ...(guard ?? {}),
    exemptExact: [item.path],
    keepNewerThanMs: limit,
  });
  if (!guardResult.allowed) return refusal(item, `GUARD-${(guardResult.reason ?? 'denied').toUpperCase()}`);
  if (limit !== undefined && !isUsableAgeLimit(limit)) return refusal(item, 'INVALID-AGE-LIMIT');
  if (limit === undefined && item.ruleId === SYSTEM_TEMP_RULE_ID) return refusal(item, 'GUARD-TEMP-WITHOUT-LIMIT');
  if (createManagedProbe(reparse).within(item.path)) return refusal(item, 'MANAGED');
  return null;
}

export function refusal(item: PlanItem, code: string): ItemResult {
  return {
    ...baseResult(item),
    action: 'delete-path',
    status: 'failed',
    deletedBytes: 0,
    skippedLocked: 0,
    errors: [{ path: item.path, code }],
  };
}

function baseResult(item: PlanItem): Pick<ItemResult, 'ruleId' | 'path' | 'plannedBytes'> {
  return { ruleId: item.ruleId, path: item.path, plannedBytes: item.bytes };
}

function walkDirectory(
  dir: string,
  outcome: DeleteOutcome,
  deps: Required<Pick<DeleteTreeDeps, 'readdir' | 'lstat'>>,
  probe: ManagedProbe,
): void {
  let dirents;
  try {
    dirents = deps.readdir(dir, { withFileTypes: true });
  } catch (error) {
    outcome.errors.push({ path: dir, code: codeOf(error) });
    return;
  }

  if (probe.holdsCloudFile(dir, dirents)) {
    outcome.errors.push({ path: dir, code: 'MANAGED' });
    return;
  }

  for (const dirent of dirents) {
    const abs = join(dir, dirent.name);

    if (dirent.isSymbolicLink()) {
      outcome.errors.push(leftAlone(abs, probe));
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
        outcome.errors.push(leftAlone(abs, probe));
        continue;
      }
      walkDirectory(abs, outcome, deps, probe);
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
    if (isLockedCode(code)) {
      outcome.skippedLocked += 1;
    } else {
      outcome.errors.push({ path: abs, code });
    }
  }
}
