import { lstatSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import {
  AggregateTree,
  Cleaner,
  DETECTED_RULES,
  PlanTokenError,
  RULES_VERSION,
  ScanSession,
  buildSnapshot,
  aboutMatch,
  classifyProjects,
  createOwners,
  projectPlaces,
  createExternalPredicate,
  createInventoryRules,
  createNodeFsProbe,
  HOLDING_DIR_NAME,
  defaultRecycleBinEnumeration,
  defaultRuleEnv,
  defaultWorkersForVolume,
  detectRemovable,
  findSpaceNotes,
  getVolumeUsageAsync,
  inspectItem as inspectItemOnDisk,
  listInstalledApps,
  listVolumesAsync,
  pruneSnapshotAfterCleanup,
  systemDriveRoot,
  volumeRootOf,
} from '@dust/core';
import type {
  HoldingStore,
  CacheFinding,
  CleanupPlan,
  CleanupReport as CoreCleanupReport,
  DuplicateGroup,
  FolderRecord,
  GuardOptions,
  InstalledAppsSnapshot,
  ItemOwner,
  ItemResult,
  MatchAbout,
  Marker,
  PlanItem,
  ProjectOptions,
  ProjectRecord,
  RecycleBinInfo,
  Rule,
  RuleContext,
  RuleEnv,
  ScanResult,
  SessionOptions,
  SnapshotCategory,
  SnapshotData,
  SnapshotFinding,
  SnapshotMatch,
  SystemInfoLive,
  SystemInfoStatic,
  VolumeInfo,
  VolumeUsage,
} from '@dust/core';
import type {
  CategorySummaryRow,
  CleanExecuteRequest,
  CleanExecuteResult,
  CleanPreview,
  CleanPreviewRequest,
  CleanPreviewResult,
  CleanReport,
  CleanScope,
  DashboardState,
  DevCleanupState,
  FoundItem,
  InspectItemResult,
  RecentlyCleanedProject,
  ResultMatch,
  ResultRow,
  ResultsCategoriesState,
  ResultsState,
  ScanEvent,
  ScanProgressPayload,
  SetPinResult,
  StartAnalyzeResult,
  StartupDetailsEvent,
  StartupListResult,
  StartupToggleResult,
  UninstallEvent,
  UninstallExecuteRequest,
  UninstallExecuteResult,
  UninstallListResult,
  UninstallPreviewOptions,
  UninstallPreviewResult,
  UninstallRunRequest,
  UninstallRunResult,
  FolderChildrenOptions,
  FolderChildrenResult,
  ResultsSearchOptions,
  ResultsSearchResult,
  ResultsSummaryState,
  SpaceNote,
} from '../../shared/ipc';
import type { StartupService } from './startup';
import { createUninstallService, iconPathOf } from './uninstall';
import type { UninstallService, UninstallServiceDeps } from './uninstall';
import { aggregateCategories, collectRuleMatches } from './analyze';
import type { RuleMatchWithRule } from './analyze';
import { buildDashboardState } from './dashboard';
import type { SnapshotStoreLike } from './volume-store';
import { instrument, instrumentAsync } from './instrument';
import { ScanLock } from './scan-lock';
import { cleanableBytes } from '../../shared/categories';
import { AreaTally } from './areas';
import { ThrottledEmitter } from './throttler';
import { createVolumeCache } from './volumes';
import { createSystemInfoService } from './system-info';
import type { SystemInfoService } from './system-info';
import {
  applyFindingsToRows,
  applyMatchesToRows,
  buildRowsFromSnapshot,
  pathKey,
  rowsForMatches,
  sameRoot,
  summarizeCategories,
  toResultRow,
} from './results';
import { folderChildren, searchRows, topContributors } from './results-index';
import { applyCleanReport, isItemGone } from './cleanup-rows';
import { withQuickBytes } from './quick-figure';
import {
  canonicalKey,
  needsHelper,
  samePath,
  scopeRules,
  snapshotRules,
  subtractCategories,
  toCleanItemResult,
  toCleanPreview,
  toCleanReport,
} from './cleanup';
import type { CleanupEnv } from './cleanup';
import { adminItemResults, withAdminResults } from './admin-clean';
import type { ElevatedTasks, MachineCleanOutcome } from '../elevated/tasks';
import { groupDevProjects, projectIdOf, projectNameOf, toDevProjects } from './dev-cleanup';
import { DUPLICATE_RULE_ID, createDuplicateFinder, duplicateRules } from './duplicates';
import type { DuplicateFinder, DuplicateTools } from './duplicates';
import { createDiskShrinker } from './disk-shrink';
import type { DiskShrinker, DiskTools } from './disk-shrink';
import { measureDirectories } from './targeted';

const PREWARM_DELAY_MS = 300;

export interface ScanSessionLike {
  start(): Promise<ScanResult>;
  cancel(): void;
}

export interface EngineHostDeps {
  store: SnapshotStoreLike;
  diskTools?: DiskTools;
  duplicateTools?: DuplicateTools;
  duplicatesWorkerPath?: string;
  /** Dust's own data folder, which is never searched for duplicates. */
  dataDir?: string;
  workerPath?: string;
  /** Where dust-scan.exe is. Without it, or when it fails, the TypeScript scanner runs. */
  nativeScannerPath?: string;
  pool?: SessionOptions['pool'];
  env?: RuleEnv;
  systemRoot?: string;
  dustInstallPath?: string;
  now?: () => number;
  progressIntervalMs?: number;
  categoryIntervalMs?: number;
  /** Build each folder's result row as the scan goes, instead of once at the end. Default on; Dust turns it off. */
  streamLiveRows?: boolean;
  volumesTtlMs?: number;
  listVolumes?: () => VolumeInfo[];
  volumesCacheFile?: string;
  installedAppsCacheFile?: string;
  getVolumeUsage?: (volumes: string[]) => VolumeUsage[] | Promise<VolumeUsage[]>;
  createSession?: (options: SessionOptions) => ScanSessionLike;
  createRules?: (
    env: RuleEnv,
    projects: ProjectOptions,
    options: { recycleBin?: { enumerate?: () => RecycleBinInfo | Promise<RecycleBinInfo> } },
  ) => Rule[];
  createCleaner?: () => Cleaner;
  /** Review-grade cleanups are moved here (undoable) instead of deleted. */
  holding?: HoldingStore;
  quickRoot?: () => string;
  listInstalledApps?: () => Promise<InstalledAppsSnapshot>;
  startup?: StartupService;
  /** Dust itself runs as administrator. */
  elevated?: boolean;
  /** Cleans items that need an administrator, after one Windows prompt. */
  cleanMachineItems?: ElevatedTasks['cleanMachineItems'];
  systemInfo?: SystemInfoService;
  systemHardwareCacheFile?: string;
  uninstall?: UninstallService;
  uninstallDeps?: Omit<UninstallServiceDeps, 'lock'>;
  /** After the first dashboard resolves, warm the volume, System Info and Startup data in the background. */
  prewarmAfterFirstDashboard?: boolean;
}

export interface EngineHost {
  getDashboard(): Promise<DashboardState>;
  startAnalyze(volume: string): Promise<StartAnalyzeResult>;
  cancelScan(): Promise<boolean>;
  getResults(root: string): ResultsState;
  getResultCategories(root: string): ResultsCategoriesState;
  getResultsSummary(root: string): ResultsSummaryState;
  getFolderChildren(root: string, path: string, options?: FolderChildrenOptions): FolderChildrenResult;
  searchResults(root: string, query: string, options?: ResultsSearchOptions): ResultsSearchResult;
  getItemOwners(paths: readonly string[]): Promise<ItemOwner[]>;
  inspectItem(root: string, path: string): Promise<InspectItemResult>;
  /** Shrinks virtual disks that the scan listed. */
  disks: DiskShrinker;
  duplicates: Pick<DuplicateFinder, 'find' | 'state' | 'stop' | 'undone'>;
  getAppIcons(appIds: readonly string[]): Promise<Record<string, string>>;
  previewClean(request: CleanPreviewRequest): Promise<CleanPreviewResult>;
  executeClean(request: CleanExecuteRequest): Promise<CleanExecuteResult>;
  stopClean(cleanId: string): void;
  getDevCleanup(root: string): DevCleanupState;
  setPin(path: string, pinned: boolean): SetPinResult;
  getStartup(): Promise<StartupListResult>;
  disableStartup(id: string): Promise<StartupToggleResult>;
  enableStartup(id: string): Promise<StartupToggleResult>;
  getSystemInfo(force?: boolean): Promise<SystemInfoStatic>;
  getSystemInfoLive(): SystemInfoLive;
  listUninstall(force?: boolean): Promise<UninstallListResult>;
  previewUninstall(appId: string, options?: UninstallPreviewOptions): Promise<UninstallPreviewResult>;
  runUninstaller(request: UninstallRunRequest): Promise<UninstallRunResult>;
  executeUninstall(request: UninstallExecuteRequest): Promise<UninstallExecuteResult>;
  skipUninstallWaiting(): void;
  elevatedUninstallHandoff(jobId: string): { jobId: string; appId: string } | null;
  onUninstallEvent(listener: (event: UninstallEvent) => void): () => void;
  onStartupEvent(listener: (event: StartupDetailsEvent) => void): () => void;
  prewarm(): Promise<void>;
  onEvent(listener: (event: ScanEvent) => void): () => void;
  dispose(): void;
}

function guardEnv(env: RuleEnv, dustInstallPath?: string): GuardOptions {
  return {
    systemRoot: env.windowsDir || undefined,
    programData: env.programData || undefined,
    userProfile: env.userProfile || undefined,
    localAppData: env.localAppData || undefined,
    tempRoots: env.temp ? [env.temp] : [],
    dustInstallPath,
  };
}

interface PlanSource {
  source: CleanPreview['source'];
  root: string;
  scanAgeMs: number | null;
  rules: Rule[];
  ctx: RuleContext;
}

interface PendingPlan {
  plan: CleanupPlan;
  scope: CleanScope;
  root: string;
  selection: string[];
  /** For copies: the groups the plan was made from, to look again right before deleting. */
  groups?: DuplicateGroup[];
}

export function createEngineHost(deps: EngineHostDeps): EngineHost {
  const now = deps.now ?? Date.now;
  const volumeSource = deps.listVolumes ?? (() => listVolumesAsync({ cacheFile: deps.volumesCacheFile }));
  const volumes = createVolumeCache(() => Promise.resolve(volumeSource()), deps.volumesTtlMs ?? 30_000, now);
  const getVolumeUsageFn = deps.getVolumeUsage ?? getVolumeUsageAsync;
  const env = deps.env ?? defaultRuleEnv();
  const systemRoot = deps.systemRoot ?? systemDriveRoot(env) ?? 'C:\\';
  const installsSource =
    deps.listInstalledApps ?? (() => listInstalledApps({ cacheFile: deps.installedAppsCacheFile }));
  const createSession = deps.createSession ?? ((options: SessionOptions) => new ScanSession(options));
  const createRules =
    deps.createRules ??
    ((ruleEnv: RuleEnv, projects: ProjectOptions, options) =>
      createInventoryRules(ruleEnv, { projects, recycleBin: options.recycleBin }));
  const listeners = new Set<(event: ScanEvent) => void>();
  const lock = new ScanLock();
  const guard = guardEnv(env, deps.dustInstallPath);
  const cleanupEnv: CleanupEnv = { windowsDir: env.windowsDir || undefined, guard, elevated: deps.elevated };
  const streamLiveRows = deps.streamLiveRows ?? true;
  let disposed = false;
  let prewarmScheduled = false;
  let prewarmTimer: ReturnType<typeof setTimeout> | null = null;
  let prewarmRun: Promise<void> | null = null;

  function yieldToEventLoop(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
  }

  const native: SessionOptions['native'] = deps.nativeScannerPath ? { exePath: deps.nativeScannerPath } : undefined;

  function poolForVolume(volume: VolumeInfo): SessionOptions['pool'] {
    if (deps.pool !== undefined) return deps.pool;
    if (!deps.workerPath) return false;
    return { workerPath: deps.workerPath, workers: defaultWorkersForVolume(volume.mediaType) };
  }

  // A first launch has no SSD/HDD answer yet, and an HDD must not get the SSD worker count.
  async function withKnownMedia(volume: VolumeInfo): Promise<VolumeInfo> {
    if (deps.listVolumes !== undefined || volume.driveType !== 'fixed' || volume.mediaType !== 'unknown') return volume;
    try {
      const fresh = await listVolumesAsync({ cacheFile: deps.volumesCacheFile, awaitMediaTypes: true });
      return fresh.find((entry) => entry.root.toLowerCase() === volume.root.toLowerCase()) ?? volume;
    } catch {
      return volume;
    }
  }

  let active: { runId: string; session: ScanSessionLike; settled: Promise<void> } | null = null;
  let quickPreviewActive = false;
  let quickCancelRequested = false;

  let lastResults: {
    root: string;
    status: 'complete' | 'cancelled';
    finishedAt: number;
    categories: CategorySummaryRow[];
    rows: ResultRow[];
    /** What each cleanup rule matched, with the size it counted. */
    matches: ResultMatch[];
    findings: CacheFinding[];
    /** Rules of this drive that could not look. */
    unchecked: string[];
  } | null = null;

  let lastRun: {
    root: string;
    tree: AggregateTree;
    markers: Marker[];
    notableFiles: ScanResult['notableFiles'];
    probe: RuleContext['probe'];
    rules: Rule[];
    projects: ProjectRecord[];
    ruleCategories: SnapshotCategory[];
    installs?: InstalledAppsSnapshot;
    finishedAt: number;
  } | null = null;

  let recentlyCleaned: RecentlyCleanedProject[] = [];
  // Project folders cleaned away since the last scan. A saved record can still list one beside folders that remain.
  const cleanedFolders = new Set<string>();
  const snapshotResultsCache = new WeakMap<SnapshotData, ResultsState>();
  const pendingPlans = new Map<string, PendingPlan>();
  let activeClean: { cleanId: string; stop: AbortController } | null = null;
  const unavailableStartupMessage = 'Startup Manager is only available on Windows.';
  const startupService: StartupService = deps.startup ?? {
    list: async () => ({ ok: false, message: unavailableStartupMessage }),
    disable: async () => ({ ok: false, reason: 'failed', message: unavailableStartupMessage }),
    enable: async () => ({ ok: false, reason: 'failed', message: unavailableStartupMessage }),
    removeBackup: async () => ({ ok: false, reason: 'failed', message: unavailableStartupMessage }),
    records: async () => [],
    onDetails: () => () => {},
  };
  const systemInfoService =
    deps.systemInfo ?? createSystemInfoService({ hardwareCacheFile: deps.systemHardwareCacheFile });
  const unavailableUninstallMessage = 'Deep Uninstall is only available on Windows.';
  const unavailableUninstall: UninstallService = {
    list: async () => ({ ok: false, message: unavailableUninstallMessage }),
    preview: async () => ({ ok: false, reason: 'failed', message: unavailableUninstallMessage }),
    runUninstaller: async () => ({ ok: false, reason: 'failed', message: unavailableUninstallMessage }),
    execute: async () => ({ ok: false, reason: 'failed', message: unavailableUninstallMessage }),
    skipWaiting: () => {},
    elevatedHandoff: () => null,
    onEvent: () => () => {},
  };
  const uninstallService: UninstallService =
    deps.uninstall ??
    (deps.uninstallDeps === undefined ? unavailableUninstall : createUninstallService({ ...deps.uninstallDeps, lock }));
  const cleaner = deps.createCleaner?.() ?? new Cleaner({ guard, now, holding: deps.holding });

  function onSystemDrive(path: string): boolean {
    const volume = volumeRootOf(path);
    return volume !== null && sameRoot(volume, systemRoot);
  }

  function emit(event: ScanEvent): void {
    for (const listener of [...listeners]) {
      try {
        listener(event);
      } catch {
        /* a broken listener must not corrupt the run */
      }
    }
  }

  async function getDashboard(): Promise<DashboardState> {
    const volumeList = await volumes.get();
    const usage = await getVolumeUsageFn(volumeList.map((volume) => volume.root));
    const state = buildDashboardState({
      volumes: volumeList,
      usage,
      snapshot: deps.store.load(systemRoot),
      snapshotFor: (root) => deps.store.load(root),
      scan: lock.current(),
      systemRoot,
      appsChangedAt: deps.store.getAppsChangedAt(),
      live:
        lastResults !== null
          ? {
              root: lastResults.root,
              finishedAt: lastResults.finishedAt,
              reclaimableBytes: cleanableBytes(lastResults.categories),
            }
          : null,
    });
    schedulePrewarm();
    return state;
  }

  function schedulePrewarm(): void {
    if (!deps.prewarmAfterFirstDashboard || prewarmScheduled || disposed) return;
    prewarmScheduled = true;
    prewarmTimer = setTimeout(() => {
      prewarmTimer = null;
      void prewarm();
    }, PREWARM_DELAY_MS);
  }

  // One after the other, so the warm-up does not compete with itself or with Home.
  function prewarm(): Promise<void> {
    if (disposed) return Promise.resolve();
    prewarmRun ??= (async () => {
      const steps: Array<() => Promise<unknown>> = [
        async () => {
          const volumeList = await volumes.get();
          await getVolumeUsageFn(volumeList.map((volume) => volume.root));
        },
        () => systemInfoService.get(),
        () => startupService.list(),
      ];
      for (const step of steps) {
        if (disposed) return;
        try {
          await step();
        } catch {
          /* a failed warm-up only means the page loads on demand */
        }
      }
    })();
    return prewarmRun;
  }

  function liveSource(): PlanSource | null {
    if (lastRun === null) return null;
    return {
      source: 'live',
      root: lastRun.root,
      scanAgeMs: Math.max(now() - lastRun.finishedAt, 0),
      rules: lastRun.rules,
      ctx: {
        root: lastRun.root,
        tree: lastRun.tree,
        markers: lastRun.markers,
        notableFiles: lastRun.notableFiles,
        probe: lastRun.probe,
        projects: lastRun.projects,
        installs: lastRun.installs,
      },
    };
  }

  function snapshotSource(snapshot: SnapshotData): PlanSource {
    return {
      source: 'snapshot',
      root: snapshot.root,
      scanAgeMs: Math.max(now() - snapshot.finishedAt, 0),
      rules: snapshotRules(snapshot, deps.store.getPins()),
      ctx: { root: snapshot.root, tree: new AggregateTree(), markers: [], probe: createNodeFsProbe() },
    };
  }

  // Quick Clean always means the system drive, whichever drive was analyzed last.
  function quickCleanRoot(): string {
    if (lastRun !== null && onSystemDrive(lastRun.root)) return lastRun.root;
    const loaded = deps.store.load(systemRoot);
    if (loaded.kind === 'ok' && onSystemDrive(loaded.snapshot.root)) return loaded.snapshot.root;
    return deps.quickRoot?.() ?? systemRoot;
  }

  async function targetedSource(root: string): Promise<PlanSource> {
    const probe = createNodeFsProbe();
    const volumeList = await volumes.get();
    if (quickCancelRequested) throw new Error('Quick clean cancelled');
    const rules = createRules(
      env,
      { pins: deps.store.getPins(), isExternal: createExternalPredicate(volumeList), now },
      { recycleBin: { enumerate: () => defaultRecycleBinEnumeration() } },
    );
    const actions = new Map(rules.map((rule) => [rule.id, rule.action.kind]));
    const discovery = await collectRuleMatches(scopeRules(rules, 'quick', [], cleanupEnv), {
      root,
      tree: new AggregateTree(),
      markers: [],
      probe,
    });
    if (quickCancelRequested) throw new Error('Quick clean cancelled');

    const quickRunId = randomUUID();
    const startedAt = now();
    let cancelled = false;
    const markers: Marker[] = [];

    const tree = await measureDirectories(
      discovery.filter((match) => actions.get(match.ruleId) !== 'empty-recycle-bin').map((match) => match.path),
      async (path) => {
        if (cancelled || quickCancelRequested) {
          cancelled = true;
          return null;
        }
        const session = createSession({
          root: path,
          pool: deps.pool ?? (deps.workerPath ? { workerPath: deps.workerPath } : false),
          native,
          onProgress: (update) => {
            emit({
              type: 'quick-clean-progress',
              progress: {
                filesScanned: update.filesScanned,
                bytesSeen: update.bytesSeen,
                currentPath: update.currentPath,
                dirsCompleted: update.dirsCompleted,
                errors: update.errors,
                elapsedMs: Math.max(now() - startedAt, 0),
              },
            });
          },
        });
        let settle!: () => void;
        const settled = new Promise<void>((resolve) => {
          settle = resolve;
        });
        active = { runId: quickRunId, session, settled };
        try {
          const result = await session.start();
          if (result.status === 'cancelled' || quickCancelRequested) {
            cancelled = true;
            return null;
          }
          // Without these the plan would not know which folders another program looks after.
          for (const marker of result.markers) if (marker.kind === 'managed-folder') markers.push(marker);
          return result.tree.get(result.root) ?? null;
        } catch (error) {
          // One folder that cannot be read is left out; the others can still be cleaned.
          if (isUnreadable(error)) return null;
          throw error;
        } finally {
          active = null;
          settle();
        }
      },
    );

    if (cancelled || quickCancelRequested) throw new Error('Quick clean cancelled');
    return { source: 'targeted', root, scanAgeMs: null, rules, ctx: { root, tree, markers, probe } };
  }

  async function resolveQuickSource(): Promise<PlanSource> {
    const live = liveSource();
    if (live !== null && onSystemDrive(live.root)) return live;
    const loaded = deps.store.load(systemRoot);
    if (loaded.kind === 'ok' && onSystemDrive(loaded.snapshot.root)) return snapshotSource(loaded.snapshot);
    return targetedSource(quickCleanRoot());
  }

  async function resolveRootSource(root: string): Promise<PlanSource | null> {
    const live = liveSource();
    if (live !== null && sameRoot(live.root, root)) return live;
    const loaded = deps.store.load(root);
    if (loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, root)) return snapshotSource(loaded.snapshot);
    return null;
  }

  /** Copies come from the last search for duplicates, not from a scan. */
  async function previewDuplicates(root: string, paths: string[]): Promise<CleanPreviewResult> {
    // Without a holding area the cleaner would delete for good.
    if (deps.holding === undefined) {
      return { ok: false, reason: 'failed', message: 'Copies can only be removed when they can be undone' };
    }
    const found = duplicates.groups(root);
    if (found === null) return { ok: false, reason: 'invalid-root', message: 'Search for duplicates first' };
    const acquired = lock.acquire('quick-clean', root, now());
    if (!acquired.ok) return { ok: false, reason: 'busy', running: acquired.holder.kind };
    try {
      const judged = duplicates.judge(found.groups, paths);
      const plan = await cleaner.preview(duplicateRules(judged.accepted), {
        root,
        tree: new AggregateTree(),
        markers: [],
        probe: createNodeFsProbe(),
      });
      if (plan.items.length === 0) {
        return {
          ok: false,
          reason: 'empty-selection',
          message: 'Nothing to remove. One unchanged copy of each file has to stay.',
        };
      }
      const groups = [...new Set(judged.accepted.map((copy) => copy.group))];
      pendingPlans.set(plan.id, { plan, scope: 'duplicates', root, selection: [...paths], groups });
      const preview = toCleanPreview(plan, 'live', root, Math.max(now() - found.finishedAt, 0), cleanupEnv);
      const left = judged.refused.map((path) => ({ ruleId: DUPLICATE_RULE_ID, path, reason: 'no-longer-offered' }));
      return { ok: true, preview: { ...preview, refused: [...preview.refused, ...left] } };
    } catch (error) {
      return { ok: false, reason: 'failed', message: messageOf(error) };
    } finally {
      lock.release();
    }
  }

  async function previewClean(request: CleanPreviewRequest): Promise<CleanPreviewResult> {
    const scope = request.scope;
    if (scope !== 'quick' && request.paths.length === 0) {
      return { ok: false, reason: 'empty-selection', message: 'Select at least one item to clean' };
    }
    const lockRoot = scope === 'quick' ? quickCleanRoot() : request.root;
    if (volumeRootOf(lockRoot) === null) {
      return { ok: false, reason: 'invalid-root', message: `Not a drive path: ${lockRoot}` };
    }
    if (request.scope === 'duplicates') return previewDuplicates(request.root, request.paths);
    const acquired = lock.acquire('quick-clean', lockRoot, now());
    if (!acquired.ok) return { ok: false, reason: 'busy', running: acquired.holder.kind };
    const quick = scope === 'quick';
    if (quick) {
      quickPreviewActive = true;
      quickCancelRequested = false;
    }
    try {
      const base = scope === 'quick' ? await resolveQuickSource() : await resolveRootSource(request.root);
      if (quick && quickCancelRequested) throw new Error('Quick clean cancelled');
      if (base === null) {
        return {
          ok: false,
          reason: 'invalid-root',
          message: `No scan data for ${lockRoot} - run an Analyze first`,
        };
      }
      const selection = scope === 'quick' ? [] : request.paths;
      const plan = await cleaner.preview(scopeRules(base.rules, scope, selection, cleanupEnv), base.ctx);
      if (quick && quickCancelRequested) throw new Error('Quick clean cancelled');
      if (plan.items.length === 0) {
        return { ok: false, reason: 'empty-selection', message: 'Nothing to clean here' };
      }
      pendingPlans.set(plan.id, { plan, scope, root: base.root, selection: [...selection] });
      return {
        ok: true,
        preview: toCleanPreview(plan, base.source, base.root, base.scanAgeMs, cleanupEnv),
      };
    } catch (error) {
      return { ok: false, reason: 'failed', message: messageOf(error) };
    } finally {
      if (quick) quickPreviewActive = false;
      lock.release();
    }
  }

  /** The last scan of a drive counts a removed copy under 'large-files' when it listed it there. */
  function asScanned(root: string, coreReport: CoreCleanupReport): CoreCleanupReport {
    const listed = new Set(largeFiles(root).map(pathKey));
    return {
      ...coreReport,
      items: coreReport.items.map((item) =>
        item.ruleId === DUPLICATE_RULE_ID && listed.has(pathKey(item.path)) ? { ...item, ruleId: 'large-files' } : item,
      ),
    };
  }

  function largeFiles(root: string): string[] {
    const loaded = lastResults !== null && sameRoot(lastResults.root, root) ? null : deps.store.load(root);
    const matches =
      loaded === null
        ? lastResults!.matches
        : loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, root)
          ? loaded.snapshot.matches
          : [];
    return matches.flatMap((match) => (match.ruleId === 'large-files' ? [match.path] : []));
  }

  function applyCleanupEffects(pending: PendingPlan, cleanReport: CoreCleanupReport): number {
    const coreReport = asScanned(pending.root, cleanReport);
    const loaded = deps.store.load(pending.root);
    const baseCategories: SnapshotCategory[] =
      lastRun !== null && sameRoot(lastRun.root, pending.root)
        ? lastRun.ruleCategories
        : loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, pending.root)
          ? loaded.snapshot.categories
          : [];

    const report = toCleanReport(pending.plan, pending.scope, pending.root, coreReport, 0);

    if (lastResults !== null && sameRoot(lastResults.root, pending.root)) {
      const cleaned = new Map(report.items.map((item) => [pathKey(item.path), item]));
      lastResults = {
        ...lastResults,
        rows: applyCleanReport(lastResults.rows, report),
        // What was removed is no longer a match; what was partly removed is smaller.
        matches: lastResults.matches.flatMap((match) => {
          const item = cleaned.get(pathKey(match.path));
          if (item === undefined) return [match];
          if (isItemGone(item)) return [];
          return [{ ...match, bytes: Math.max(match.bytes - item.deletedBytes - item.heldBytes, 0) }];
        }),
        categories: summarizeCategories(subtractCategories(baseCategories, report)),
      };
    }

    if (loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, pending.root)) {
      deps.store.save(pruneSnapshotAfterCleanup(loaded.snapshot, coreReport, now()));
    }

    lastRun = null;
    return summarizeCategories(subtractCategories(baseCategories, report)).reduce((sum, row) => sum + row.bytes, 0);
  }

  function projectsFor(root: string): ProjectRecord[] {
    if (lastRun !== null && sameRoot(lastRun.root, root)) return lastRun.projects;
    const loaded = deps.store.load(root);
    return loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, root) ? loaded.snapshot.projects : [];
  }

  /** `projects` are the records from before the clean: the clean drops them from the run and the saved scan. */
  function recordRecentlyCleaned(pending: PendingPlan, report: CleanReport, projects: ProjectRecord[]): void {
    const byProject = new Map<string, RecentlyCleanedProject>();
    for (const item of report.items) {
      if (item.ruleId !== 'npm-project-modules') continue;
      if (isItemGone(item)) cleanedFolders.add(canonicalKey(item.path));
      if (item.deletedBytes <= 0) continue;
      const owner = projects.find((entry) =>
        entry.nodeModules.paths.some((location) => samePath(location.path, item.path)),
      );
      if (owner === undefined) continue;
      const id = projectIdOf(owner);
      const existing = byProject.get(id);
      if (existing) {
        existing.bytes += item.deletedBytes;
        continue;
      }
      byProject.set(id, {
        id,
        type: owner.type ?? 'node',
        root: pending.root,
        path: owner.path,
        name: projectNameOf(owner.path),
        bytes: item.deletedBytes,
        restoreCommand: item.restoreCommand,
        cleanedAt: report.finishedAt,
      });
    }
    for (const entry of byProject.values()) {
      recentlyCleaned = [entry, ...recentlyCleaned.filter((row) => row.id !== entry.id)];
    }
  }

  /** Never throws: what was cleaned before this step has to be reported, whatever happens to the helper. */
  async function cleanWithHelper(items: readonly PlanItem[]): Promise<MachineCleanOutcome> {
    const nothing: MachineCleanOutcome = { end: 'not-started', results: items.map(() => null) };
    try {
      return (await deps.cleanMachineItems?.(items.map(({ ruleId, path }) => ({ ruleId, path })))) ?? nothing;
    } catch {
      return nothing;
    }
  }

  async function executeClean(request: CleanExecuteRequest): Promise<CleanExecuteResult> {
    const pending = pendingPlans.get(request.planId);
    if (!pending) return { ok: false, reason: 'unknown-plan' };
    const acquired = lock.acquire('quick-clean', pending.root, now());
    if (!acquired.ok) return { ok: false, reason: 'busy', running: acquired.holder.kind };
    const stop = new AbortController();
    activeClean = { cleanId: request.cleanId, stop };
    const progress = new ThrottledEmitter<ScanEvent>((event) => emit(event), {
      intervalMs: deps.progressIntervalMs ?? 100,
    });
    const done = { itemPath: '', currentPath: '', files: 0, bytes: 0, plannedBytes: 0 };
    const pushProgress = (): void =>
      progress.push({ type: 'clean-progress', cleanId: request.cleanId, progress: { ...done } });
    try {
      const reportItem = (result: ItemResult): void =>
        emit({ type: 'clean-item', cleanId: request.cleanId, item: toCleanItemResult(pending.plan, result) });
      // Items that need an administrator are only cleaned when the user ticked them, after everything else.
      const adminItems = pending.plan.items.filter((item) => needsHelper(item, cleanupEnv));
      const ticked = new Set((request.adminPaths ?? []).map(canonicalKey));
      const chosen = adminItems.filter((item) => ticked.has(canonicalKey(item.path)));
      const acknowledged = new Set((request.acknowledge ?? []).map(canonicalKey));
      if (chosen.some((item) => item.grade === 'review' && !acknowledged.has(canonicalKey(item.path)))) {
        return { ok: false, reason: 'unacknowledged-review' };
      }
      // Looked at again: a copy that changed, or whose last other copy went, is left alone.
      let changed: PlanItem[] = [];
      if (pending.groups !== undefined) {
        const paths = pending.plan.items.map((item) => item.path);
        const refused = new Set(duplicates.judge(pending.groups, paths).refused.map(pathKey));
        changed = pending.plan.items.filter((item) => refused.has(pathKey(item.path)));
      }
      const running = pending.plan.items.filter(
        (item) => !changed.includes(item) && (!adminItems.includes(item) || chosen.includes(item)),
      );
      done.plannedBytes = running.reduce((sum, item) => sum + item.bytes, 0);
      let coreReport: CoreCleanupReport;
      try {
        coreReport = await cleaner.execute(request.planId, {
          acknowledge: request.acknowledge,
          skip: [...adminItems, ...changed].map((item) => item.path),
          onStart: (item) => {
            done.itemPath = item.path;
            done.currentPath = item.path;
            pushProgress();
          },
          onFile: (path, bytes) => {
            done.currentPath = path;
            done.files += 1;
            done.bytes += bytes;
            pushProgress();
          },
          signal: stop.signal,
          onItem: reportItem,
        });
      } catch (error) {
        if (error instanceof PlanTokenError) return { ok: false, reason: error.code };
        return { ok: false, reason: 'failed', message: messageOf(error) };
      }
      progress.flush();
      pendingPlans.delete(request.planId);
      if (changed.length > 0) {
        const left = changed.map((item): ItemResult => ({
          ruleId: item.ruleId,
          path: item.path,
          action: item.action.kind,
          plannedBytes: item.bytes,
          status: 'failed',
          deletedBytes: 0,
          skippedLocked: 0,
          errors: [{ path: item.path, code: 'NOT-OFFERED' }],
        }));
        left.forEach(reportItem);
        coreReport = withAdminResults(coreReport, left, now());
      }
      if (chosen.length > 0 && stop.signal.aborted) coreReport = { ...coreReport, stopped: true };
      else if (chosen.length > 0) {
        const results = adminItemResults(chosen, await cleanWithHelper(chosen));
        results.forEach(reportItem);
        coreReport = withAdminResults(coreReport, results, now());
      }
      const projects = pending.scope === 'dev' ? projectsFor(pending.root) : [];
      const remaining = applyCleanupEffects(pending, coreReport);
      const report = toCleanReport(pending.plan, pending.scope, pending.root, coreReport, remaining);
      if (pending.scope === 'dev') recordRecentlyCleaned(pending, report, projects);
      duplicates.cleaned(report.holdSessionId);
      emit({ type: 'cleaned', cleanId: request.cleanId, root: pending.root });
      return { ok: true, report };
    } finally {
      progress.cancel();
      emit({ type: 'clean-ended', cleanId: request.cleanId });
      activeClean = null;
      lock.release();
    }
  }

  function stopClean(cleanId: string): void {
    if (activeClean?.cleanId === cleanId) activeClean.stop.abort();
  }

  /** The programs known from the last scan, or the saved list. */
  async function knownApps(): Promise<InstalledAppsSnapshot['apps']> {
    if (lastRun?.installs !== undefined) return lastRun.installs.apps;
    return (await installsSource().catch((): InstalledAppsSnapshot => ({ apps: [], trusted: false }))).apps;
  }

  async function getItemOwners(paths: readonly string[]): Promise<ItemOwner[]> {
    return paths.map(createOwners(env, await knownApps()));
  }

  async function getAppIcons(appIds: readonly string[]): Promise<Record<string, string>> {
    const loadIcon = deps.uninstallDeps?.loadIcon;
    const icons: Record<string, string> = {};
    if (loadIcon === undefined) return icons;
    const wanted = new Set(appIds);
    const queue = (await knownApps()).filter((app) => wanted.has(app.id));
    const worker = async (): Promise<void> => {
      for (let app = queue.shift(); app !== undefined; app = queue.shift()) {
        const path = iconPathOf(app.displayIcon);
        const icon = path === null ? null : await loadIcon(path).catch(() => null);
        if (icon !== null) icons[app.id] = icon;
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return icons;
  }

  /** What the last scan or an open plan says about a path, or null when Dust never offered it. */
  function offeredAbout(root: string, path: string): { about: MatchAbout | undefined } | null {
    const key = pathKey(path);
    const loaded = deps.store.load(root);
    const offered = [
      ...(lastResults !== null && sameRoot(lastResults.root, root) ? lastResults.matches : []),
      ...(loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, root) ? loaded.snapshot.matches : []),
      ...[...pendingPlans.values()].flatMap((pending) => pending.plan.items),
    ].find((match) => pathKey(match.path) === key);
    return offered === undefined ? null : { about: aboutMatch(offered.ruleId, offered.path, offered.about) };
  }

  async function inspectItem(root: string, path: string): Promise<InspectItemResult> {
    const offered = offeredAbout(root, path);
    if (offered === null) return { ok: false, reason: 'not-listed' };
    try {
      return { ok: true, inspection: await inspectItemOnDisk({ path, kind: offered.about?.kind }, { env, now }) };
    } catch {
      return { ok: false, reason: 'failed' };
    }
  }

  function getDevCleanup(root: string): DevCleanupState {
    if (volumeRootOf(root) === null) {
      return { source: 'empty', root, finishedAt: null, groups: [], recentlyCleaned: [] };
    }
    const pins = deps.store.getPins();
    let source: DevCleanupState['source'] = 'empty';
    let finishedAt: number | null = null;
    let projects: ProjectRecord[] = [];

    if (lastRun !== null && sameRoot(lastRun.root, root)) {
      source = 'live';
      finishedAt = lastRun.finishedAt;
      projects = lastRun.projects;
    } else {
      const loaded = deps.store.load(root);
      if (loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, root)) {
        source = 'snapshot';
        finishedAt = loaded.snapshot.finishedAt;
        projects = loaded.snapshot.projects;
      }
    }

    const cleaned = recentlyCleaned.filter((entry) => sameRoot(entry.root, root));
    const remaining = projects.flatMap((entry) => {
      const { paths, bytes } = entry.nodeModules;
      const kept = paths.filter((location) => !cleanedFolders.has(canonicalKey(location.path)));
      if (kept.length === paths.length) return [entry];
      if (kept.length === 0) return [];
      const gone = paths
        .filter((location) => !kept.includes(location))
        .reduce((sum, location) => sum + location.bytes, 0);
      return [{ ...entry, nodeModules: { paths: kept, bytes: Math.max(bytes - gone, 0) } }];
    });
    const visible = toDevProjects(remaining, pins);
    return { source, root, finishedAt, groups: groupDevProjects(visible), recentlyCleaned: cleaned };
  }

  function setPin(path: string, pinned: boolean): SetPinResult {
    if (volumeRootOf(path) === null) {
      return { ok: false, message: `Not a drive path: ${path}` };
    }
    const current = deps.store.getPins();
    const remaining = current.filter((pin) => !samePath(pin, path));
    const next = pinned ? [...remaining, path] : remaining;
    const saved = deps.store.setPins(next);
    return saved.ok ? { ok: true, pins: next } : { ok: false, message: saved.error ?? 'could not save pins' };
  }

  function getStartup(): Promise<StartupListResult> {
    return startupService.list();
  }

  function disableStartup(id: string): Promise<StartupToggleResult> {
    return startupService.disable(id, { ask: true });
  }

  function enableStartup(id: string): Promise<StartupToggleResult> {
    return startupService.enable(id, { ask: true });
  }

  function getSystemInfo(force = false): Promise<SystemInfoStatic> {
    return systemInfoService.get(force);
  }

  function getSystemInfoLive(): SystemInfoLive {
    return systemInfoService.live();
  }

  function listUninstall(force = false): Promise<UninstallListResult> {
    return uninstallService.list(force);
  }

  function previewUninstall(appId: string, options?: UninstallPreviewOptions): Promise<UninstallPreviewResult> {
    return uninstallService.preview(appId, options);
  }

  function runUninstaller(request: UninstallRunRequest): Promise<UninstallRunResult> {
    return uninstallService.runUninstaller(request);
  }

  function executeUninstall(request: UninstallExecuteRequest): Promise<UninstallExecuteResult> {
    return uninstallService.execute(request);
  }

  function skipUninstallWaiting(): void {
    uninstallService.skipWaiting();
  }

  function elevatedUninstallHandoff(jobId: string): { jobId: string; appId: string } | null {
    return uninstallService.elevatedHandoff(jobId);
  }

  function onUninstallEvent(listener: (event: UninstallEvent) => void): () => void {
    return uninstallService.onEvent(listener);
  }

  function onStartupEvent(listener: (event: StartupDetailsEvent) => void): () => void {
    return startupService.onDetails(listener);
  }

  function messageOf(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /** By name, so that a fake or another copy of core is recognised too. */
  function isUnreadable(error: unknown): boolean {
    return error instanceof Error && error.name === 'ScanUnreadableError';
  }

  /** What detection found, as rules, so the live plan offers exactly what the scan showed. */
  function capturedDetectedRules(matches: RuleMatchWithRule[]): Rule[] {
    return Object.values(DETECTED_RULES).map(({ id, category, title }) => ({
      id,
      category,
      title,
      action: { kind: 'delete-path' },
      match: () =>
        matches
          .filter((match) => match.ruleId === id)
          .map((match) => ({
            path: match.path,
            bytes: match.bytes,
            grade: match.grade,
            recovery: match.recovery,
            evidence: match.evidence,
            about: match.about,
            origin: match.origin,
            adminRequired: match.adminRequired,
          })),
    }));
  }

  async function startAnalyze(volume: string): Promise<StartAnalyzeResult> {
    const requestedRoot = volumeRootOf(volume);
    const volumeList = requestedRoot === null ? [] : await instrumentAsync('start.listVolumes', () => volumes.get());
    const found =
      requestedRoot === null
        ? undefined
        : volumeList.find((entry) => entry.root.toLowerCase() === requestedRoot.toLowerCase());
    if (!found) return { ok: false, reason: 'invalid-volume', message: `unknown volume: ${volume}` };
    const target = await withKnownMedia(found);
    const targetRoot = target.root;

    const acquired = lock.acquire('analyze', targetRoot, now());
    if (!acquired.ok) return { ok: false, reason: 'busy', running: acquired.holder.kind };

    const runId = randomUUID();
    const startedAt = now();
    const progress = new ThrottledEmitter<ScanEvent>((event) => emit(event), {
      intervalMs: deps.progressIntervalMs ?? 100,
    });

    const categoryIntervalMs = deps.categoryIntervalMs ?? 5000;
    const probe = createNodeFsProbe();
    const liveTree = new AggregateTree();
    const liveMarkers: Marker[] = [];
    const installsPromise = installsSource().catch((): InstalledAppsSnapshot => ({ apps: [], trusted: false }));
    let installsReady: InstalledAppsSnapshot | undefined;
    void installsPromise.then((snapshot) => {
      installsReady = snapshot;
    });
    const liveRows: ResultRow[] = [];
    const deferredRecords: FolderRecord[] = [];
    const areas = new AreaTally(targetRoot);
    let lastProgress: ScanProgressPayload | null = null;
    /** The figures of the finished reading. A scanner that hands over its folders at the end has no areas before. */
    const finalProgress = (result: ScanResult): void => {
      if (lastProgress === null) return;
      const { filesScanned, bytesSeen } = result;
      const found = areas.largest(12);
      progress.push({
        type: 'progress',
        runId,
        progress: { ...lastProgress, filesScanned, bytesSeen, ...(found.length === 0 ? {} : { areas: found }) },
      });
    };
    let lastCategoryRun = 0;
    let categoryRunning = false;
    let liveEnded = false;

    let rules: Rule[];

    function maybeLiveCategories(): void {
      if (liveEnded || categoryRunning) return;
      const stamp = now();
      if (stamp - lastCategoryRun < categoryIntervalMs) return;
      lastCategoryRun = stamp;
      categoryRunning = true;
      const liveRules = rules.filter((rule) => rule.category !== 'npm-projects' && rule.id !== 'recycle-bin');
      const liveCtx: RuleContext = { root: targetRoot, tree: liveTree, markers: liveMarkers, probe };
      if (installsReady !== undefined) liveCtx.installs = installsReady;
      void collectRuleMatches(liveRules, liveCtx)
        .then((matches) => {
          if (liveEnded) return;
          emit({ type: 'categories', runId, categories: summarizeCategories(aggregateCategories(matches)) });
        })
        .catch(() => {})
        .finally(() => {
          categoryRunning = false;
        });
    }

    function onLiveFolder(record: FolderRecord): void {
      if (liveEnded) return;
      instrument('tree.live.addFolder', () => {
        liveTree.addFolder(record);
        areas.add(record);
      });
      if (!streamLiveRows) {
        // Rows are built once at the end instead: nothing shows them during
        // the scan, and building them here competes with the scan's
        // coordinator for the main thread.
        deferredRecords.push(record);
        maybeLiveCategories();
        return;
      }
      const row = instrument('row.build.live', () =>
        toResultRow(record, {
          root: targetRoot,
          complete: true,
          childCount: liveTree.children(record.path).length,
          env: guard,
        }),
      );
      liveRows.push(row);
      maybeLiveCategories();
    }

    function finishLive(result: ScanResult | null): void {
      liveEnded = true;
      instrument('row.build.deferred', () => {
        for (const record of deferredRecords) {
          liveRows.push(
            toResultRow(record, {
              root: targetRoot,
              complete: true,
              childCount: liveTree.children(record.path).length,
              env: guard,
            }),
          );
        }
      });
      deferredRecords.length = 0;
      if (result !== null) {
        const rootNode = result.tree.get(result.root);
        if (rootNode) {
          const row = toResultRow(rootNode, {
            root: result.root,
            complete: rootNode.complete,
            childCount: result.tree.children(result.root).length,
            env: guard,
          });
          liveRows.push(row);
        }
      }
    }

    let session: ScanSessionLike;
    try {
      let recycleBinInfo: RecycleBinInfo | Promise<RecycleBinInfo> | null = null;
      rules = createRules(
        env,
        {
          pins: deps.store.getPins(),
          isExternal: createExternalPredicate(volumeList),
          now,
        },
        {
          recycleBin: {
            enumerate: () => (recycleBinInfo ??= defaultRecycleBinEnumeration()),
          },
        },
      );
      session = createSession({
        root: volume,
        pool: poolForVolume(target),
        native,
        tree: liveTree,
        onFolder: onLiveFolder,
        onMarker: (marker) => liveMarkers.push(marker),
        onProgress: (update) => {
          lastProgress = {
            filesScanned: update.filesScanned,
            bytesSeen: update.bytesSeen,
            currentPath: update.currentPath,
            dirsCompleted: update.dirsCompleted,
            errors: update.errors,
            elapsedMs: Math.max(now() - startedAt, 0),
            areas: update.areas ?? areas.largest(12),
          };
          progress.push({ type: 'progress', runId, progress: lastProgress });
        },
      });
    } catch (error) {
      lock.release();
      return {
        ok: false,
        reason: 'start-failed',
        message: error instanceof Error ? error.message : String(error),
      };
    }
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const before = { lastResults, lastRun, recentlyCleaned, cleanedFolders: [...cleanedFolders] };
    const restoreResults = (): void => {
      ({ lastResults, lastRun, recentlyCleaned } = before);
      for (const folder of before.cleanedFolders) cleanedFolders.add(folder);
    };
    lastResults = null;
    lastRun = null;
    pendingPlans.clear();
    recentlyCleaned = [];
    cleanedFolders.clear();
    active = { runId, session, settled };
    emit({ type: 'started', runId, root: target.root, startedAt });

    void runAnalysis({
      session,
      runId,
      startedAt,
      progress,
      finalProgress,
      settle,
      rules,
      probe,
      liveRows,
      finishLive,
      volumeList,
      installsPromise,
      restoreResults,
    });

    return { ok: true, runId };
  }

  async function runAnalysis(input: {
    session: ScanSessionLike;
    runId: string;
    startedAt: number;
    progress: ThrottledEmitter<ScanEvent>;
    finalProgress: (result: ScanResult) => void;
    settle: () => void;
    rules: Rule[];
    probe: RuleContext['probe'];
    liveRows: ResultRow[];
    finishLive: (result: ScanResult | null) => void;
    volumeList: VolumeInfo[];
    installsPromise: Promise<InstalledAppsSnapshot>;
    restoreResults: () => void;
  }): Promise<void> {
    try {
      const result = await input.session.start();
      input.finishLive(result);
      input.finalProgress(result);
      input.progress.flush();
      emit({ type: 'finalizing', runId: input.runId });
      const summary = await finalize(
        result,
        input.startedAt,
        input.rules,
        input.probe,
        input.liveRows,
        input.runId,
        input.volumeList,
        input.installsPromise,
      );
      emit({ type: 'categories', runId: input.runId, categories: summary.categories });
      emit({
        type: 'finished',
        runId: input.runId,
        status: result.status,
        startedAt: input.startedAt,
        finishedAt: summary.finishedAt,
        filesScanned: result.filesScanned,
        bytesSeen: result.bytesSeen,
        errors: result.errors,
        projects: summary.projects,
        reclaimableBytes: summary.reclaimableBytes,
        saved: summary.saved,
      });
    } catch (error) {
      input.finishLive(null);
      input.progress.cancel();
      // Nothing was read, so what the last scan found still stands.
      const unreadable = isUnreadable(error);
      if (unreadable) input.restoreResults();
      emit({
        type: 'failed',
        runId: input.runId,
        message: messageOf(error),
        ...(unreadable ? { reason: 'unreadable' as const } : {}),
      });
    } finally {
      active = null;
      lock.release();
      input.settle();
    }
  }

  async function finalize(
    result: ScanResult,
    startedAt: number,
    rules: Rule[],
    probe: RuleContext['probe'],
    liveRows: ResultRow[],
    runId: string,
    volumeList: VolumeInfo[],
    installsPromise: Promise<InstalledAppsSnapshot>,
  ): Promise<{
    finishedAt: number;
    projects: number;
    reclaimableBytes: number;
    saved: boolean;
    categories: CategorySummaryRow[];
    matches: ResultMatch[];
  }> {
    emit({ type: 'finalize-progress', runId, step: 'projects' });
    const existing = instrument('finalize.store.load', () => deps.store.load(result.root));
    const priorCleanedAt =
      existing.kind === 'ok' && sameRoot(existing.snapshot.root, result.root) ? existing.snapshot.cleanedAt : null;
    const external = createExternalPredicate(volumeList);
    const pins = deps.store.getPins();

    const analysis = instrument('finalize.classifyProjects', () =>
      classifyProjects({
        root: result.root,
        tree: result.tree,
        markers: result.markers,
        probe,
        pins,
        isExternal: external,
        now,
        ...projectPlaces(env),
      }),
    );
    await yieldToEventLoop();

    emit({ type: 'finalize-progress', runId, step: 'rules' });
    const installs = await installsPromise;
    const unchecked = new Set<string>();
    const ctx: RuleContext = {
      root: result.root,
      tree: result.tree,
      markers: result.markers,
      notableFiles: result.notableFiles,
      probe,
      projects: analysis.projects,
      installs,
      unchecked: (ruleId) => unchecked.add(ruleId),
    };
    const curatedMatches = await instrumentAsync('finalize.collectRuleMatches', () => collectRuleMatches(rules, ctx));
    const ownerOf = createOwners(env, installs.apps);
    const found = { items: 0, bytes: 0, latest: [] as FoundItem[] };
    const foundEvents = new ThrottledEmitter<ScanEvent>((event) => emit(event), {
      intervalMs: deps.progressIntervalMs ?? 100,
    });
    const addFound = (match: RuleMatchWithRule): void => {
      // Developer projects have their own page, and the user's own large files are not something to clean up.
      if (match.category === 'npm-projects' || match.category === 'large-files') return;
      const kind = aboutMatch(match.ruleId, match.path, match.about)?.kind ?? null;
      const item = { path: match.path, owner: ownerOf(match.path).name, kind, bytes: match.bytes, grade: match.grade };
      found.items += 1;
      found.bytes += match.bytes;
      found.latest = [item, ...found.latest].slice(0, 6);
      foundEvents.push({ type: 'found', runId, found: { ...found } });
    };
    curatedMatches.forEach(addFound);
    await yieldToEventLoop();

    emit({ type: 'finalize-progress', runId, step: 'detection' });
    const taken = curatedMatches.map((match) => match.path);
    const detected = await instrumentAsync('finalize.discovery', () =>
      detectRemovable(ctx, env, { taken, onMatch: addFound }),
    );
    foundEvents.flush();
    const matches: RuleMatchWithRule[] = [...curatedMatches, ...detected.matches];
    const findings: CacheFinding[] = [...findSpaceNotes(ctx), ...detected.findings];
    await yieldToEventLoop();

    emit({ type: 'finalize-progress', runId, step: 'rows' });
    const ruleCategories = instrument('finalize.categories', () => aggregateCategories(matches));
    const categories = instrument('finalize.categories', () => summarizeCategories(ruleCategories));
    const finishedAt = now();

    const rows = instrument('row.applyMatches', () => applyMatchesToRows(liveRows, matches));
    instrument('row.applyFindings', () => applyFindingsToRows(rows, findings));

    lastResults = {
      root: result.root,
      status: result.status,
      finishedAt,
      categories,
      rows,
      matches,
      findings,
      // Every rule runs on every drive and another drive's matches are dropped, so a failure there says nothing.
      unchecked: onSystemDrive(result.root) ? [...unchecked] : [],
    };

    lastRun = {
      root: result.root,
      tree: result.tree,
      markers: result.markers,
      notableFiles: result.notableFiles,
      probe,
      rules: [...rules, ...capturedDetectedRules(detected.matches)],
      projects: analysis.projects,
      ruleCategories,
      installs,
      finishedAt,
    };
    await yieldToEventLoop();

    emit({ type: 'finalize-progress', runId, step: 'snapshot' });
    const usage = await instrumentAsync('finalize.volumes', async () =>
      getVolumeUsageFn(volumeList.map((volume) => volume.root)),
    );
    const snapshot = instrument('finalize.buildSnapshot', () =>
      buildSnapshot({
        root: result.root,
        startedAt,
        finishedAt,
        status: result.status,
        tree: result.tree,
        projects: analysis.projects,
        categories: ruleCategories,
        matches: matches.map((match): SnapshotMatch => ({
          path: match.path,
          ruleId: match.ruleId,
          category: match.category,
          bytes: match.bytes,
          grade: match.grade,
          evidence: match.evidence,
          about: match.about,
          origin: match.origin,
          adminRequired: match.adminRequired,
          recovery: match.recovery,
        })),
        findings: findings.map((finding): SnapshotFinding => ({
          path: finding.path,
          bytes: finding.bytes,
          kind: finding.kind,
          grade: finding.grade,
          label: finding.label,
          reason: finding.reason,
        })),
        disks: usage.map((entry) => ({
          volume: entry.volume,
          totalBytes: entry.totalBytes,
          freeBytes: entry.freeBytes,
        })),
        priorCleanedAt,
      }),
    );
    const save = await instrumentAsync('finalize.store.save', () => deps.store.saveAsync(snapshot));

    return {
      finishedAt,
      projects: analysis.projects.length,
      reclaimableBytes: cleanableBytes(categories),
      saved: save.ok,
      categories,
      matches,
    };
  }

  async function cancelScan(): Promise<boolean> {
    const run = active;
    if (run) {
      if (quickPreviewActive) quickCancelRequested = true;
      run.session.cancel();
      await run.settled;
      return true;
    }
    if (quickPreviewActive) {
      quickCancelRequested = true;
      return true;
    }
    return false;
  }

  function getResults(requestedRoot: string): ResultsState {
    if (lastResults !== null && sameRoot(lastResults.root, requestedRoot)) {
      return {
        source: 'live',
        root: lastResults.root,
        finishedAt: lastResults.finishedAt,
        status: lastResults.status,
        rulesStale: false,
        depthLimited: false,
        categories: lastResults.categories,
        rows: lastResults.rows,
      };
    }

    const loaded = deps.store.load(requestedRoot);
    if (loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, requestedRoot)) {
      const cached = snapshotResultsCache.get(loaded.snapshot);
      if (cached !== undefined) return cached;
      const state: ResultsState = {
        source: 'snapshot',
        root: loaded.snapshot.root,
        finishedAt: loaded.snapshot.finishedAt,
        status: loaded.snapshot.status,
        rulesStale: loaded.snapshot.rulesVersion !== RULES_VERSION,
        depthLimited: true,
        categories: summarizeCategories(loaded.snapshot.categories),
        rows: buildRowsFromSnapshot(loaded.snapshot, guard),
      };
      snapshotResultsCache.set(loaded.snapshot, state);
      return state;
    }

    return {
      source: 'empty',
      root: requestedRoot,
      finishedAt: null,
      status: null,
      rulesStale: false,
      depthLimited: false,
      categories: summarizeCategories([]),
      rows: [],
    };
  }

  function getResultCategories(requestedRoot: string): ResultsCategoriesState {
    if (lastResults !== null && sameRoot(lastResults.root, requestedRoot)) {
      return {
        source: 'live',
        root: lastResults.root,
        finishedAt: lastResults.finishedAt,
        status: lastResults.status,
        rulesStale: false,
        depthLimited: false,
        categories: withQuickBytes(lastResults.categories, lastResults.matches, cleanupEnv),
      };
    }

    const loaded = deps.store.load(requestedRoot);
    if (loaded.kind === 'ok' && sameRoot(loaded.snapshot.root, requestedRoot)) {
      return {
        source: 'snapshot',
        root: loaded.snapshot.root,
        finishedAt: loaded.snapshot.finishedAt,
        status: loaded.snapshot.status,
        rulesStale: loaded.snapshot.rulesVersion !== RULES_VERSION,
        depthLimited: true,
        categories: withQuickBytes(
          summarizeCategories(loaded.snapshot.categories),
          loaded.snapshot.matches,
          cleanupEnv,
        ),
      };
    }

    return {
      source: 'empty',
      root: requestedRoot,
      finishedAt: null,
      status: null,
      rulesStale: false,
      depthLimited: false,
      categories: summarizeCategories([]),
    };
  }

  // The rows the Clean up summary lists: one per cleanup match, sized by what the rule counted (a folder's own size
  // can differ, as with Windows temp files). Cached for as long as the results they come from stay the same.
  const summaryRowsCache = new WeakMap<ResultRow[], ResultRow[]>();
  function summaryRows(state: ResultsState, requestedRoot: string): ResultRow[] {
    const cached = summaryRowsCache.get(state.rows);
    if (cached !== undefined) return cached;
    let rows: ResultRow[];
    if (state.source === 'live' && lastResults !== null) {
      const matchBytes = new Map(lastResults.matches.map((match) => [pathKey(match.path), match.bytes]));
      // After a clean a row is smaller than its match was; the smaller figure wins.
      const withRows = state.rows
        .filter((row) => row.action !== null)
        .map((row) => ({ ...row, bytes: Math.min(row.bytes, matchBytes.get(pathKey(row.path)) ?? row.bytes) }));
      rows = [
        ...withRows,
        ...rowsForMatches(
          lastResults.matches,
          lastResults.root,
          guard,
          new Set(withRows.map((row) => pathKey(row.path))),
        ),
      ];
    } else if (state.source === 'snapshot') {
      const loaded = deps.store.load(requestedRoot);
      if (loaded.kind !== 'ok') return state.rows;
      rows = rowsForMatches(loaded.snapshot.matches, loaded.snapshot.root, guard);
    } else {
      return state.rows;
    }
    summaryRowsCache.set(state.rows, rows);
    return rows;
  }

  function spaceNotes(state: ResultsState, requestedRoot: string): SpaceNote[] {
    const loaded = state.source === 'snapshot' ? deps.store.load(requestedRoot) : null;
    const findings =
      state.source === 'live'
        ? (lastResults?.findings ?? [])
        : loaded?.kind === 'ok'
          ? (loaded.snapshot.findings ?? [])
          : [];
    return findings.flatMap(({ path, bytes, kind, reason }): SpaceNote[] => {
      if (kind === 'old-windows') return [{ path, bytes, kind }];
      if (kind === 'old-version') {
        // It may have been removed by its program since the scan.
        return lstatSync(path, { throwIfNoEntry: false }) === undefined ? [] : [{ path, bytes, kind, reason }];
      }
      if (kind !== 'virtual-disk') return [];
      // A disk may have been shrunk, or have grown, since the scan.
      const now = lstatSync(path, { throwIfNoEntry: false });
      return now === undefined ? [] : [{ path, bytes: now.blocks * 512, kind }];
    });
  }

  const disks = createDiskShrinker(
    (root) =>
      volumeRootOf(root) === null
        ? []
        : spaceNotes(getResults(root), root).flatMap(({ kind, path }) => (kind === 'virtual-disk' ? [path] : [])),
    deps.diskTools,
  );

  const duplicates = createDuplicateFinder({
    userProfile: env.userProfile,
    largeFiles,
    ownFolders: (root) => [
      deps.holding?.holdingRootFor(root) ?? join(root, HOLDING_DIR_NAME),
      join(root, HOLDING_DIR_NAME),
      ...(env.localAppData ? [join(env.localAppData, 'Dust')] : []),
      ...(deps.dataDir ? [deps.dataDir] : []),
    ],
    workerPath: deps.duplicatesWorkerPath,
    tools: deps.duplicateTools,
  });

  function getResultsSummary(requestedRoot: string): ResultsSummaryState {
    const state = getResults(requestedRoot);
    return {
      source: state.source,
      root: state.root,
      finishedAt: state.finishedAt,
      status: state.status,
      rulesStale: state.rulesStale,
      depthLimited: state.depthLimited,
      categories: state.categories,
      contributors: topContributors(summaryRows(state, requestedRoot)),
      notes: spaceNotes(state, requestedRoot),
      // The root folder counts everything below it, and is the same figure in a saved scan.
      unreadable: state.rows.find((row) => row.parent === null)?.errorCount ?? 0,
      // The saved scan does not record it, and its format is not changed for one sentence.
      unchecked: state.source === 'live' ? (lastResults?.unchecked ?? []) : [],
    };
  }

  function getFolderChildren(requestedRoot: string, path: string, options?: FolderChildrenOptions) {
    return folderChildren(getResults(requestedRoot).rows, path, options);
  }

  function searchResults(requestedRoot: string, query: string, options?: ResultsSearchOptions) {
    return searchRows(getResults(requestedRoot).rows, query, options);
  }

  function onEvent(listener: (event: ScanEvent) => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function dispose(): void {
    disposed = true;
    if (prewarmTimer !== null) clearTimeout(prewarmTimer);
    prewarmTimer = null;
    active?.session.cancel();
    disks.stop();
    duplicates.stop();
    listeners.clear();
  }

  return {
    getDashboard,
    startAnalyze,
    cancelScan,
    getResults,
    getResultCategories,
    getResultsSummary,
    getFolderChildren,
    searchResults,
    getItemOwners,
    inspectItem,
    disks,
    duplicates,
    getAppIcons,
    previewClean,
    executeClean,
    stopClean,
    getDevCleanup,
    setPin,
    getStartup,
    disableStartup,
    enableStartup,
    getSystemInfo,
    getSystemInfoLive,
    listUninstall,
    previewUninstall,
    runUninstaller,
    executeUninstall,
    skipUninstallWaiting,
    elevatedUninstallHandoff,
    onUninstallEvent,
    onStartupEvent,
    prewarm,
    onEvent,
    dispose,
  };
}
