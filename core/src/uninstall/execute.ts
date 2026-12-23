import { execFile, spawn } from 'node:child_process';
import { lstatSync, rmdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { deletePathTree } from '../cleaner/executor';
import { createManagedProbe, hasManagedInside } from '../cleaner/managed-live';
import { stageManyToRecycleBin, stageToRecycleBin } from '../cleaner/recycle';
import type { HoldingStore } from '../cleaner/holding';
import { createRegistryBackup, fullRegistryPath } from './backup';
import type { BackupResult } from './backup';
import type { Journal } from './journal';
import { assertUninstallTarget, defaultUninstallParents } from './path-policy';
import type { UninstallTargetOptions } from './path-policy';
import { missingAcknowledgements } from './plan';
import { machineFolders } from '../system/machine-folders';
import { launchProgram } from '../system/shell-launch';
import type { ProgramLauncher } from '../system/shell-launch';
import { ProcessTreeTracker, listProcesses } from './process-tree';
import type { ProcessEntry } from './process-tree';
import type { VerifyResult } from './verify';
import { waitForRemoval } from './verify';
import type {
  FileRemovalReport,
  KeptItem,
  RegistryCandidate,
  RemovalPlan,
  RemovalReport,
  UninstallCommand,
  UninstallPhase,
  UninstallerReport,
  StartupRemovalReport,
} from './types';

export interface UninstallerRunInput {
  command: UninstallCommand;
  argv: string[];
  cwd?: string;
  quiet: boolean;
  /** The app belongs to the whole PC and Dust itself has no administrator rights. */
  needsAdmin: boolean;
  shouldStopWaiting: () => boolean;
  onSpawned: (pid: number | null) => void;
}

export interface UninstallerRunOutcome {
  exitCode: number | null;
  skippedWaiting: boolean;
  /** The user answered No to the Windows prompt, so the uninstaller never ran. */
  declined?: boolean;
}

export type UninstallerRunner = (input: UninstallerRunInput) => Promise<UninstallerRunOutcome>;

export type FileRemoveMode = 'delete' | 'recycle';

export interface FileRemoveOutcome {
  status: 'deleted' | 'recycled' | 'held' | 'already-gone' | 'partial' | 'failed' | 'kept' | 'skipped-locked';
  bytes: number;
  skippedLocked: number;
  code?: string;
}

export type FileRemover = (path: string, mode: FileRemoveMode) => Promise<FileRemoveOutcome>;

export interface StartupActions {
  disable(entryId: string): Promise<boolean>;
  purgeEnvelope(entryId: string): Promise<boolean>;
}

export interface RemovalExecutionRequest {
  plan: RemovalPlan;
  selection: readonly string[];
  acknowledge?: readonly string[];
  includeUserData: boolean;
  runUninstaller: boolean;
  quiet: boolean;
  degraded: boolean;
  elevated: boolean;
}

export interface RemovalExecutionDeps {
  backupDir: string;
  journalPath: string;
  journal: Pick<Journal, 'append'>;
  pathPolicy?: Omit<UninstallTargetOptions, 'extraBlocked'>;
  now?: () => number;
  createBackup?: (candidates: readonly RegistryCandidate[], appId: string) => Promise<BackupResult>;
  runUninstaller?: UninstallerRunner;
  checkAppKeyPresent?: () => Promise<boolean>;
  waitForRemoval?: (options: { check: () => Promise<boolean>; shouldStop: () => boolean }) => Promise<VerifyResult>;
  removeFile?: FileRemover;
  /**
   * When set, items that would go to the Recycle Bin (review grade, user data) are moved here instead, under the
   * plan id, so the uninstall can be undone. A failed move keeps the item; it never falls back to a delete.
   */
  holding?: HoldingStore;
  deleteRegistryKey?: (fullKeyPath: string) => Promise<boolean>;
  startup?: StartupActions;
  shouldStopWaiting?: () => boolean;
  onEvent?: (event: RemovalEvent) => void;
}

export type RemovalEvent =
  | { type: 'phase'; phase: UninstallPhase; status: 'started' | 'done' | 'failed' | 'skipped'; note?: string }
  | { type: 'uninstaller-started'; pid: number | null; argv: string[] }
  | { type: 'uninstaller-exited'; exitCode: number | null }
  | { type: 'reboot-required' }
  | { type: 'verify'; gone: boolean; attempt: number }
  | { type: 'item'; itemId: string; status: FileRemoveOutcome['status']; bytes: number };

export type RemovalExecutionResult =
  | { ok: true; report: RemovalReport }
  | { ok: false; reason: 'unacknowledged-review'; items: string[] }
  | { ok: false; reason: 'no-selection' };

const REBOOT_EXIT_CODES = new Set([3010, 1641]);

const SCOPE_ORDER: Record<RegistryCandidate['scope'], number> = {
  'vendor-root': 0,
  product: 1,
  'uninstall-key': 2,
};

function execFileAsync(executable: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(executable, args, { encoding: 'utf8', timeout: 60_000, windowsHide: true }, (error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function defaultPresenceCheck(plan: RemovalPlan): () => Promise<boolean> {
  const candidate = plan.registry.find((entry) => entry.scope === 'uninstall-key');
  if (candidate === undefined) return async () => false;
  const key = fullRegistryPath(candidate.hive, candidate.path);
  return async () => {
    try {
      await execFileAsync('reg.exe', ['query', key]);
      return true;
    } catch {
      return false;
    }
  };
}

function defaultDeleteRegistryKey(fullKeyPath: string): Promise<boolean> {
  return execFileAsync('reg.exe', ['delete', fullKeyPath, '/f']).then(
    () => true,
    () => false,
  );
}

function precheckRemovable(path: string): FileRemoveOutcome | null {
  try {
    if (lstatSync(path).isSymbolicLink()) {
      return { status: 'kept', bytes: 0, skippedLocked: 0, code: 'reparse-point' };
    }
  } catch (error) {
    const code = codeOf(error);
    if (code === 'ENOENT') return { status: 'already-gone', bytes: 0, skippedLocked: 0 };
    return { status: 'failed', bytes: 0, skippedLocked: 0, code };
  }
  return null;
}

async function safelyRemove(remove: FileRemover, path: string, mode: FileRemoveMode): Promise<FileRemoveOutcome> {
  try {
    return await remove(path, mode);
  } catch {
    return { status: 'failed', bytes: 0, skippedLocked: 0, code: 'UNKNOWN' };
  }
}

export function defaultFileRemover(): FileRemover {
  return async (path, mode) => {
    const precheck = precheckRemovable(path);
    if (precheck !== null) return precheck;
    if (mode === 'recycle') {
      const staged = await stageToRecycleBin(path);
      return staged.ok
        ? { status: 'recycled', bytes: 0, skippedLocked: 0 }
        : { status: 'kept', bytes: 0, skippedLocked: 0, code: staged.code ?? 'RECYCLE-ERROR' };
    }
    const outcome = deletePathTree(path);
    switch (outcome.status) {
      case 'done':
        return { status: 'deleted', bytes: outcome.deletedBytes, skippedLocked: 0 };
      case 'already-gone':
        return { status: 'already-gone', bytes: 0, skippedLocked: 0 };
      case 'partial':
        return {
          status: 'partial',
          bytes: outcome.deletedBytes,
          skippedLocked: outcome.skippedLocked,
          code: outcome.errors[0]?.code,
        };
      default:
        return {
          status: 'failed',
          bytes: outcome.deletedBytes,
          skippedLocked: outcome.skippedLocked,
          code: outcome.errors[0]?.code ?? 'DELETE-FAILED',
        };
    }
  };
}

async function holdLeftover(
  holding: HoldingStore,
  sessionId: string,
  action: { path: string; bytes: number },
): Promise<FileRemoveOutcome> {
  let result;
  try {
    if (await hasManagedInside(action.path)) return { status: 'kept', bytes: 0, skippedLocked: 0, code: 'MANAGED' };
    result = holding.hold(sessionId, action.path, action.bytes);
  } catch {
    return { status: 'kept', bytes: 0, skippedLocked: 0, code: 'HOLD-FAILED' };
  }
  if (result.status === 'held') return { status: 'held', bytes: action.bytes, skippedLocked: 0 };
  if (result.status === 'already-gone') return { status: 'already-gone', bytes: 0, skippedLocked: 0 };
  return { status: 'kept', bytes: 0, skippedLocked: 0, code: result.code ?? 'HOLD-FAILED' };
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

function cwdFor(executable: string): string | undefined {
  if (!/[\\/]/.test(executable)) return undefined;
  return dirname(executable);
}

const TREE_POLL_MS = 1_000;

export interface UninstallerRunnerDeps {
  spawnProcess?: typeof spawn;
  listProcesses?: () => ProcessEntry[] | null;
  /** Starts what a program without administrator rights cannot start itself. Windows shows its prompt. */
  launch?: ProgramLauncher;
  pollMs?: number;
}

// Runs the uninstaller and resolves when its whole process tree has exited,
// not just the spawned process: self-relaunching uninstallers hand off to a
// temp copy and exit immediately.
export function createUninstallerRunner(runnerDeps: UninstallerRunnerDeps = {}): UninstallerRunner {
  const spawnProcess = runnerDeps.spawnProcess ?? spawn;
  const snapshot = runnerDeps.listProcesses ?? listProcesses;
  const pollMs = runnerDeps.pollMs ?? TREE_POLL_MS;
  const launch = runnerDeps.launch ?? launchProgram;

  async function runThroughWindows(input: UninstallerRunInput, elevate: boolean): Promise<UninstallerRunOutcome> {
    // With administrator rights, Windows Installer is named in full, so no other program of that name can be found first.
    const windowsDir = input.command.kind === 'msi' ? machineFolders()?.windowsDir : undefined;
    const result = await launch({
      file: windowsDir === undefined ? input.command.executable : join(windowsDir, 'System32', 'msiexec.exe'),
      args: input.argv,
      directory: input.cwd ?? windowsDir ?? '',
      elevate,
      hidden: input.quiet,
    });
    if (result.status === 'declined') return { exitCode: null, skippedWaiting: false, declined: true };
    if (result.status === 'failed') return { exitCode: null, skippedWaiting: false };
    const { process: launched } = result;
    input.onSpawned(launched.pid);
    const tracker = launched.pid === null ? null : new ProcessTreeTracker(launched.pid);
    try {
      for (;;) {
        const processes = tracker === null ? null : snapshot();
        const running = processes !== null && tracker!.update(processes);
        const exitCode = launched.exitCode();
        if (input.shouldStopWaiting()) return { exitCode, skippedWaiting: true };
        if (exitCode !== null && !running) return { exitCode, skippedWaiting: false };
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    } finally {
      launched.close();
    }
  }

  return (input) => {
    // Windows Installer only asks for rights in its own window, so without one it would simply fail.
    if (input.needsAdmin && input.quiet && input.command.kind === 'msi') return runThroughWindows(input, true);
    const child = spawnProcess(input.command.executable, input.argv, {
      cwd: input.cwd,
      windowsHide: input.quiet,
      stdio: 'ignore',
    });
    input.onSpawned(child.pid ?? null);
    const tracker = child.pid === undefined ? null : new ProcessTreeTracker(child.pid);
    return new Promise((resolve) => {
      let settled = false;
      let exitCode: number | null = null;
      let exited = false;
      const finish = (outcome: UninstallerRunOutcome): void => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolve(outcome);
      };
      const check = (): void => {
        if (input.shouldStopWaiting()) {
          try {
            child.unref();
          } catch {
            /* the child may already be gone */
          }
          finish({ exitCode, skippedWaiting: true });
          return;
        }
        if (!exited) return;
        const processes = tracker === null ? null : snapshot();
        // Without a process list there is nothing more to wait on.
        if (processes === null || !tracker!.update(processes)) finish({ exitCode, skippedWaiting: false });
      };
      const timer = setInterval(check, pollMs);
      child.once('error', (error: NodeJS.ErrnoException) => {
        if (settled) return;
        // Windows answers this way when the uninstaller itself asks for administrator rights. The Windows shell can
        // start it, with the prompt that the uninstaller asks for.
        if (error.code !== 'EACCES' || child.pid !== undefined) {
          finish({ exitCode: null, skippedWaiting: false });
          return;
        }
        settled = true;
        clearInterval(timer);
        resolve(runThroughWindows(input, false));
      });
      child.once('exit', (code) => {
        exitCode = code;
        exited = true;
        check();
      });
      // Adopt children early, while their parent is still alive and visible.
      if (tracker !== null) {
        const processes = snapshot();
        if (processes !== null) tracker.update(processes);
      }
    });
  };
}

const defaultUninstallerRunner = createUninstallerRunner();

export async function executeRemoval(
  request: RemovalExecutionRequest,
  deps: RemovalExecutionDeps,
): Promise<RemovalExecutionResult> {
  const { plan } = request;
  const now = deps.now ?? Date.now;
  const emit = (event: RemovalEvent): void => {
    try {
      deps.onEvent?.(event);
    } catch {
      /* observers must never break a removal run */
    }
  };
  const phase = (name: UninstallPhase, status: 'started' | 'done' | 'failed' | 'skipped', note?: string): void => {
    emit(note === undefined ? { type: 'phase', phase: name, status } : { type: 'phase', phase: name, status, note });
    deps.journal.append('phase', note === undefined ? { phase: name, status } : { phase: name, status, note });
  };

  const missing = missingAcknowledgements(plan, request.selection, request.acknowledge ?? []);
  if (missing.length > 0) return { ok: false, reason: 'unacknowledged-review', items: missing };

  const degraded = request.degraded && !request.elevated;
  const selection = new Set(request.selection);
  const selectionKept: KeptItem[] = [];
  const degradedRegistry: Array<{ path: string; code: string }> = [];

  const selectedLeftovers = plan.leftovers.filter((item) => {
    if (!selection.has(item.id)) return false;
    if (item.class === 'user-data' && !request.includeUserData) {
      selectionKept.push({ target: item.path, reason: 'user-data-not-included' });
      return false;
    }
    if (degraded && item.adminRequired) {
      selectionKept.push({ target: item.path, reason: 'needs-admin' });
      return false;
    }
    return true;
  });
  const selectedRegistry = plan.registry.filter((item) => {
    if (!selection.has(item.id)) return false;
    if (degraded && item.adminRequired) {
      degradedRegistry.push({ path: fullRegistryPath(item.hive, item.path), code: 'NEEDS-ADMIN' });
      return false;
    }
    return true;
  });
  const selectedStartup = plan.startup.filter((item) => selection.has(item.entryId) && item.action !== 'none');

  const uninstaller = plan.uninstaller;
  const uninstallerSelected = request.runUninstaller && uninstaller !== null;

  if (
    selectedLeftovers.length === 0 &&
    selectedRegistry.length === 0 &&
    selectedStartup.length === 0 &&
    !uninstallerSelected
  ) {
    return { ok: false, reason: 'no-selection' };
  }

  const startedAt = now();
  const uninstallerReport: UninstallerReport = {
    ran: false,
    command: uninstaller?.command.raw ?? '',
    argv: [],
    exitCode: null,
    rebootCode: false,
    skippedWaiting: false,
    verifiedGone: false,
    skippedReason: null,
    launchedAt: null,
    finishedAt: null,
  };
  const fileKept: KeptItem[] = [...selectionKept];
  const filesReport: FileRemovalReport = {
    deletedBytes: 0,
    recycledBytes: 0,
    deletedItems: 0,
    recycledItems: 0,
    heldItems: 0,
    heldBytes: 0,
    alreadyGone: 0,
    skippedLocked: 0,
    errors: [],
    kept: fileKept,
  };
  const registryDeleted: string[] = [];
  const registryFailures: Array<{ path: string; code: string }> = [];
  const startupReport: StartupRemovalReport = { disabled: [], purgedEnvelopes: [], failed: [] };
  let backup: BackupResult | null = null;

  phase('prepare', 'started');
  deps.journal.append('started', { appName: plan.app.displayName });
  phase('prepare', 'done');

  if (selectedRegistry.length > 0) {
    phase('backup', 'started');
    const createBackup =
      deps.createBackup ??
      ((candidates: readonly RegistryCandidate[], appId: string) =>
        createRegistryBackup(candidates, appId, { backupDir: deps.backupDir, now }));
    try {
      backup = await createBackup(selectedRegistry, plan.appId);
    } catch (error) {
      backup = {
        ok: false,
        reason: 'export-failed',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (backup.ok) {
      deps.journal.append('backup', { path: backup.path, keys: backup.exportedKeys.length });
      phase('backup', 'done');
    } else {
      deps.journal.append('error', { phase: 'backup', reason: backup.reason, detail: backup.detail ?? null });
      phase('backup', 'failed', backup.reason);
    }
  } else {
    phase('backup', 'skipped');
  }

  if (uninstallerSelected && uninstaller !== null) {
    if (!uninstaller.command.launchable) {
      uninstallerReport.skippedReason = uninstaller.command.blockReason ?? 'not-launchable';
      phase('uninstaller', 'skipped', uninstallerReport.skippedReason);
    } else {
      phase('uninstaller', 'started');
      const useSilent = request.quiet && uninstaller.silent !== null;
      const argv = useSilent ? uninstaller.silent!.args : uninstaller.command.args;
      uninstallerReport.ran = true;
      uninstallerReport.argv = argv;
      uninstallerReport.launchedAt = now();
      deps.journal.append('uninstaller-spawned', { argv, quiet: useSilent });
      const run = deps.runUninstaller ?? defaultUninstallerRunner;
      const outcome = await run({
        command: uninstaller.command,
        argv,
        cwd: cwdFor(uninstaller.command.executable),
        quiet: useSilent,
        needsAdmin: uninstaller.requiresAdmin && !request.elevated,
        shouldStopWaiting: () => deps.shouldStopWaiting?.() === true,
        onSpawned: (pid) => emit({ type: 'uninstaller-started', pid, argv }),
      });
      if (outcome.declined === true) {
        uninstallerReport.ran = false;
        uninstallerReport.skippedReason = 'declined';
      }
      uninstallerReport.exitCode = outcome.exitCode;
      uninstallerReport.skippedWaiting = outcome.skippedWaiting;
      uninstallerReport.finishedAt = now();
      uninstallerReport.rebootCode = outcome.exitCode !== null && REBOOT_EXIT_CODES.has(outcome.exitCode);
      deps.journal.append('uninstaller-exited', {
        exitCode: outcome.exitCode,
        skippedWaiting: outcome.skippedWaiting,
      });
      emit({ type: 'uninstaller-exited', exitCode: outcome.exitCode });
      if (uninstallerReport.rebootCode) {
        emit({ type: 'reboot-required' });
        phase('uninstaller', 'done', 'reboot-required');
      } else {
        phase('uninstaller', 'done');
      }
    }
  } else {
    phase('uninstaller', 'skipped');
  }

  if (uninstallerReport.rebootCode) {
    for (const name of ['verify', 'files', 'registry', 'startup'] as const) {
      phase(name, 'skipped', 'reboot-required');
    }
    phase('finish', 'started');
    deps.journal.append('finished', { outcome: 'reboot-required' });
    phase('finish', 'done');
    return {
      ok: true,
      report: buildReport('reboot-required'),
    };
  }

  if (uninstallerReport.ran) {
    phase('verify', 'started');
    const check = deps.checkAppKeyPresent ?? defaultPresenceCheck(plan);
    let verify: VerifyResult;
    if (uninstallerReport.skippedWaiting) {
      const present = await check();
      verify = { gone: !present, attempts: 1, skipped: true, elapsedMs: 0 };
    } else {
      const wait =
        deps.waitForRemoval ??
        ((options: { check: () => Promise<boolean>; shouldStop: () => boolean }) => waitForRemoval(options));
      verify = await wait({
        check,
        shouldStop: () => deps.shouldStopWaiting?.() === true,
      });
    }
    uninstallerReport.verifiedGone = verify.gone;
    deps.journal.append('verify', { gone: verify.gone, attempts: verify.attempts, skipped: verify.skipped });
    emit({ type: 'verify', gone: verify.gone, attempt: verify.attempts });
    phase('verify', 'done');
  } else {
    phase('verify', 'skipped');
  }

  // Removing the files of an app that is still installed would leave it broken.
  const stoppedForUninstaller =
    (uninstallerReport.ran && uninstallerReport.skippedWaiting) || uninstallerReport.skippedReason === 'declined';

  if (selectedLeftovers.length > 0 && !stoppedForUninstaller) {
    phase('files', 'started');
    const policy: UninstallTargetOptions = deps.pathPolicy ?? {
      roots: defaultUninstallParents(),
      systemRoot: process.env.SystemRoot,
      userProfile: process.env.USERPROFILE,
    };
    const journalReady = deps.journal.append('files-started', { items: selectedLeftovers.length });
    if (!journalReady) {
      for (const item of selectedLeftovers) {
        fileKept.push({ target: item.path, reason: 'journal-unavailable' });
      }
      phase('files', 'failed', 'journal-unavailable');
    }
    interface PlannedRemoval {
      id: string;
      path: string;
      mode: FileRemoveMode;
      bytes: number;
    }
    const planned: PlannedRemoval[] = [];

    for (const item of journalReady ? selectedLeftovers : []) {
      if (item.link !== null) {
        fileKept.push({ target: item.path, reason: 'reparse-point' });
        emit({ type: 'item', itemId: item.id, status: 'kept', bytes: 0 });
        continue;
      }
      if (item.syncRoot) {
        fileKept.push({ target: item.path, reason: 'synced-folder' });
        emit({ type: 'item', itemId: item.id, status: 'kept', bytes: 0 });
        continue;
      }
      const target = assertUninstallTarget(item.path, policy);
      if (!target.ok) {
        fileKept.push({ target: item.path, reason: `unsafe-path:${target.reason}` });
        emit({ type: 'item', itemId: item.id, status: 'kept', bytes: 0 });
        continue;
      }
      const mode: FileRemoveMode = item.grade === 'review' || item.class === 'user-data' ? 'recycle' : 'delete';
      if (!deps.journal.append('file-item', { path: target.path, mode })) {
        fileKept.push({ target: item.path, reason: 'journal-unavailable' });
        emit({ type: 'item', itemId: item.id, status: 'kept', bytes: 0 });
        continue;
      }
      planned.push({ id: item.id, path: target.path, mode, bytes: item.bytes ?? 0 });
    }

    const injectedRemover = deps.removeFile;
    const remove = injectedRemover ?? defaultFileRemover();
    const outcomes = new Map<string, FileRemoveOutcome>();
    const recycleTargets: string[] = [];

    for (const action of planned) {
      if (injectedRemover !== undefined || action.mode === 'delete') {
        outcomes.set(action.path, await safelyRemove(remove, action.path, action.mode));
        continue;
      }
      const precheck = precheckRemovable(action.path);
      if (precheck !== null) outcomes.set(action.path, precheck);
      else if (deps.holding !== undefined) outcomes.set(action.path, await holdLeftover(deps.holding, plan.id, action));
      else recycleTargets.push(action.path);
    }

    if (recycleTargets.length > 0) {
      const staged = await stageManyToRecycleBin(recycleTargets);
      for (const path of recycleTargets) {
        const result = staged.get(path) ?? { ok: false, code: 'RECYCLE-ERROR' };
        outcomes.set(
          path,
          result.ok
            ? { status: 'recycled', bytes: 0, skippedLocked: 0 }
            : { status: 'kept', bytes: 0, skippedLocked: 0, code: result.code ?? 'RECYCLE-ERROR' },
        );
      }
    }

    for (const action of planned) {
      const outcome = outcomes.get(action.path) ?? {
        status: 'failed' as const,
        bytes: 0,
        skippedLocked: 0,
        code: 'UNKNOWN',
      };
      switch (outcome.status) {
        case 'deleted':
          filesReport.deletedItems += 1;
          filesReport.deletedBytes += outcome.bytes;
          break;
        case 'recycled':
          filesReport.recycledItems += 1;
          filesReport.recycledBytes += outcome.bytes;
          break;
        case 'held':
          filesReport.heldItems += 1;
          filesReport.heldBytes += outcome.bytes;
          break;
        case 'already-gone':
          filesReport.alreadyGone += 1;
          break;
        case 'partial':
          filesReport.deletedBytes += outcome.bytes;
          filesReport.skippedLocked += outcome.skippedLocked;
          if (outcome.code !== undefined) filesReport.errors.push({ path: action.path, code: outcome.code });
          break;
        case 'skipped-locked':
          filesReport.skippedLocked += Math.max(outcome.skippedLocked, 1);
          break;
        case 'kept':
          fileKept.push({ target: action.path, reason: outcome.code ?? 'kept' });
          break;
        case 'failed':
          filesReport.errors.push({ path: action.path, code: outcome.code ?? 'UNKNOWN' });
          break;
      }
      emit({ type: 'item', itemId: action.id, status: outcome.status, bytes: outcome.bytes });
    }
    // Vendor folders that held only this app's folders: remove them once
    // emptied. rmdir is non-recursive, so anything still inside keeps them.
    const removedPaths = new Set(
      planned
        .filter((action) => {
          const status = outcomes.get(action.path)?.status;
          return status === 'deleted' || status === 'recycled' || status === 'held' || status === 'already-gone';
        })
        .map((action) => action.id),
    );
    const emptyParents = new Set(
      selectedLeftovers
        .filter((item) => item.emptyParent !== undefined && removedPaths.has(item.id))
        .map((item) => item.emptyParent!),
    );
    for (const parent of emptyParents) {
      const target = assertUninstallTarget(parent, policy);
      if (!target.ok || createManagedProbe().within(target.path)) continue;
      try {
        rmdirSync(target.path);
        deps.journal.append('file-item', { path: target.path, mode: 'rmdir-empty' });
      } catch {
        /* not empty, or already gone: either way nothing to do */
      }
    }
    deps.journal.append('files', {
      deleted: filesReport.deletedItems,
      recycled: filesReport.recycledItems,
      held: filesReport.heldItems,
      locked: filesReport.skippedLocked,
      errors: filesReport.errors.length,
    });
    phase('files', 'done');
  } else {
    phase('files', 'skipped', stoppedForUninstaller ? 'uninstaller-running' : undefined);
  }

  if (selectedRegistry.length > 0 && !stoppedForUninstaller) {
    if (backup === null || !backup.ok) {
      phase('registry', 'skipped', 'no-backup');
    } else {
      phase('registry', 'started');
      const allowed = new Set(backup.exportedKeys);
      const ordered = [...selectedRegistry].sort((a, b) => SCOPE_ORDER[a.scope] - SCOPE_ORDER[b.scope]);
      const removeKey = deps.deleteRegistryKey ?? defaultDeleteRegistryKey;
      for (const item of ordered) {
        const full = fullRegistryPath(item.hive, item.path);
        if (!allowed.has(full)) {
          registryFailures.push({ path: full, code: 'NOT-BACKED-UP' });
          emit({ type: 'item', itemId: item.id, status: 'failed', bytes: 0 });
          continue;
        }
        const deleted = await removeKey(full);
        if (deleted) {
          registryDeleted.push(full);
          emit({ type: 'item', itemId: item.id, status: 'deleted', bytes: 0 });
        } else {
          registryFailures.push({ path: full, code: 'DELETE-FAILED' });
          emit({ type: 'item', itemId: item.id, status: 'failed', bytes: 0 });
        }
      }
      deps.journal.append('registry', {
        deleted: registryDeleted.length,
        failed: registryFailures.length,
      });
      phase('registry', 'done');
    }
  } else {
    phase('registry', 'skipped', stoppedForUninstaller ? 'uninstaller-running' : undefined);
  }

  if (selectedStartup.length > 0 && !stoppedForUninstaller) {
    if (deps.startup === undefined) {
      startupReport.failed.push(...selectedStartup.map((item) => item.name));
      phase('startup', 'failed', 'unavailable');
    } else {
      phase('startup', 'started');
      for (const item of selectedStartup) {
        const ok =
          item.action === 'disable'
            ? await deps.startup.disable(item.entryId)
            : await deps.startup.purgeEnvelope(item.entryId);
        if (!ok) {
          startupReport.failed.push(item.name);
          continue;
        }
        if (item.action === 'disable') startupReport.disabled.push(item.name);
        else startupReport.purgedEnvelopes.push(item.name);
      }
      deps.journal.append('startup', {
        disabled: startupReport.disabled.length,
        purged: startupReport.purgedEnvelopes.length,
        failed: startupReport.failed.length,
      });
      phase('startup', 'done');
    }
  } else {
    phase('startup', 'skipped', stoppedForUninstaller ? 'uninstaller-running' : undefined);
  }

  const allRegistryFailures = [...registryFailures, ...degradedRegistry];
  const hasFailures =
    filesReport.errors.length > 0 ||
    filesReport.skippedLocked > 0 ||
    allRegistryFailures.length > 0 ||
    startupReport.failed.length > 0 ||
    (backup !== null && !backup.ok) ||
    uninstallerReport.skippedReason !== null ||
    stoppedForUninstaller ||
    (uninstallerReport.ran && !uninstallerReport.verifiedGone);
  const removedSomething =
    filesReport.deletedItems + filesReport.recycledItems + filesReport.heldItems > 0 ||
    registryDeleted.length > 0 ||
    startupReport.disabled.length + startupReport.purgedEnvelopes.length > 0 ||
    uninstallerReport.verifiedGone;

  phase('finish', 'started');
  const outcome = !hasFailures ? 'complete' : removedSomething ? 'partial' : 'failed';
  deps.journal.append('finished', { outcome });
  phase('finish', 'done');

  function buildReport(finalOutcome: RemovalReport['outcome']): RemovalReport {
    return {
      planId: plan.id,
      appId: plan.appId,
      appName: plan.app.displayName,
      startedAt,
      finishedAt: now(),
      outcome: finalOutcome,
      uninstaller: uninstallerReport,
      files: filesReport,
      registry: {
        backupPath: backup !== null && backup.ok ? backup.path : '',
        restoreCommand: backup !== null && backup.ok ? backup.restoreCommand : '',
        deletedKeys: registryDeleted,
        failedKeys: [...registryFailures, ...degradedRegistry],
      },
      startup: startupReport,
      elevation: request.elevated ? 'elevated' : 'none',
      degraded,
      journalPath: deps.journalPath,
      holdSessionId: filesReport.heldItems > 0 ? plan.id : null,
    };
  }

  return { ok: true, report: buildReport(outcome) };
}
