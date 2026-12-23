import type {
  AboutKind,
  ActionGrade,
  CategoryId,
  DuplicateProgress,
  DuplicateSearchResult,
  DisplayGrade,
  DriveType,
  ItemInspection,
  ItemOwner,
  LeftoverClass,
  MatchAbout,
  ProjectRecord,
  RemovalReport,
  RemovalTotals,
  StartupSource,
  SystemInfoLive,
  SystemInfoStatic,
  UninstallHive,
  UninstallKind,
} from '@dust/core';

export const IPC = {
  dashboardGet: 'dust:dashboard:get',
  scanStart: 'dust:scan:start',
  scanCancel: 'dust:scan:cancel',
  scanEvent: 'dust:scan:event',
  resultsCategoriesGet: 'dust:results:categories',
  resultsSummaryGet: 'dust:results:summary',
  resultsChildrenGet: 'dust:results:children',
  resultsSearch: 'dust:results:search',
  itemOwners: 'dust:items:owners',
  itemInspect: 'dust:items:inspect',
  windowsCleanupGet: 'dust:windows-cleanup:get',
  windowsCleanupRun: 'dust:windows-cleanup:run',
  diskCheck: 'dust:disks:check',
  diskShrink: 'dust:disks:shrink',
  diskShrinkGet: 'dust:disks:progress',
  diskShrinkStop: 'dust:disks:stop',
  duplicatesFind: 'dust:duplicates:find',
  duplicatesGet: 'dust:duplicates:get',
  duplicatesStop: 'dust:duplicates:stop',
  appIconsGet: 'dust:apps:icons',
  revealPath: 'dust:shell:reveal',
  cleanPreview: 'dust:clean:preview',
  cleanExecute: 'dust:clean:execute',
  cleanStop: 'dust:clean:stop',
  devCleanupGet: 'dust:dev-cleanup:get',
  pinsSet: 'dust:pins:set',
  startupList: 'dust:startup:list',
  startupDisable: 'dust:startup:disable',
  startupEnable: 'dust:startup:enable',
  startupEvent: 'dust:startup:event',
  systemInfoGet: 'dust:system-info:get',
  systemInfoLive: 'dust:system-info:live',
  relaunchElevated: 'dust:app:relaunch-elevated',
  uninstallList: 'dust:uninstall:list',
  uninstallPreview: 'dust:uninstall:preview',
  uninstallExecute: 'dust:uninstall:execute',
  uninstallRun: 'dust:uninstall:run',
  uninstallSkipWaiting: 'dust:uninstall:skip-waiting',
  uninstallEvent: 'dust:uninstall:event',
  uninstallHint: 'dust:uninstall:hint',
  relaunchElevatedUninstall: 'dust:app:relaunch-elevated-uninstall',
  updatesGet: 'dust:updates:get',
  updatesCheck: 'dust:updates:check',
  updatesInstall: 'dust:updates:install',
  updatesEvent: 'dust:updates:event',
  holdingGet: 'dust:holding:get',
  holdingUndo: 'dust:holding:undo',
  holdingEmpty: 'dust:holding:empty',
  holdingRetentionSet: 'dust:holding:retention',
} as const;

export type { ItemInspection, ItemOwner, RemovalReport, StartupSource, SystemInfoLive, SystemInfoStatic };

export type ScanKind = 'analyze' | 'quick-clean' | 'uninstall';

export interface ScanState {
  kind: ScanKind;
  root: string;
  startedAt: number;
}

export interface ScanProgressPayload {
  filesScanned: number;
  bytesSeen: number;
  currentPath: string;
  dirsCompleted: number;
  errors: number;
  elapsedMs: number;
  /** The largest folders directly on the drive, by what has been read of them. */
  areas?: ScanArea[];
}

export interface ScanArea {
  name: string;
  bytes: number;
}

/** Something that can be cleaned, right when the scan recognises it. */
export interface FoundItem {
  path: string;
  owner: string;
  kind: AboutKind | null;
  bytes: number;
  grade: ActionGrade;
}

export interface FoundPayload {
  items: number;
  bytes: number;
  /** The last few, newest first. */
  latest: FoundItem[];
}

export type InspectItemResult =
  | { ok: true; inspection: ItemInspection }
  /** Only items of the last scan or plan can be looked at. */
  | { ok: false; reason: 'not-listed' | 'failed' };

export interface CleanProgressPayload {
  /** The item being cleaned now. */
  itemPath: string;
  currentPath: string;
  /** Files deleted and bytes freed so far, in all items together. */
  files: number;
  bytes: number;
  /** What the plan expects to delete. */
  plannedBytes: number;
}

export interface ResultAction {
  ruleId: string;
  category: CategoryId;
  grade: ActionGrade;
  evidence: string;
  /** What it is. Unset only for an item of an older saved scan. */
  about?: MatchAbout;
  origin?: 'detected';
}

export interface ResultMatch extends ResultAction {
  path: string;
  bytes: number;
  adminRequired?: boolean;
}

export interface ResultRow {
  path: string;
  name: string;
  parent: string | null;
  bytes: number;
  allocatedBytes: number;
  fileCount: number;
  folderCount: number;
  linkCount: number;
  newestMtimeMs: number;
  errorCount: number;
  partial: boolean;
  complete: boolean;
  childCount: number;
  grade: DisplayGrade;
  gradeReason: string;
  action: ResultAction | null;
  detected?: boolean;
}

export interface CategorySummaryRow {
  category: CategoryId;
  label: string;
  bytes: number;
  /** How much of `bytes` Quick clean takes: no review items but the Recycle Bin, nothing that needs an administrator. */
  quickBytes?: number;
  items: number;
  ruleIds: string[];
}

export interface ResultsState {
  source: 'live' | 'snapshot' | 'empty';
  root: string;
  finishedAt: number | null;
  status: 'complete' | 'cancelled' | null;
  rulesStale: boolean;
  depthLimited: boolean;
  categories: CategorySummaryRow[];
  rows: ResultRow[];
}

export interface ResultsCategoriesState {
  source: 'live' | 'snapshot' | 'empty';
  root: string;
  finishedAt: number | null;
  status: 'complete' | 'cancelled' | null;
  rulesStale: boolean;
  depthLimited: boolean;
  categories: CategorySummaryRow[];
}

/** Category summary plus the largest cleanup targets per category, without the full folder tree. */
export interface ResultsSummaryState extends ResultsCategoriesState {
  /** Up to 200 rows per category, largest first. */
  contributors: Record<CategoryId, ResultRow[]>;
  /** Large things that Dust shows but never offers. */
  notes: SpaceNote[];
  /** Folders and files under the drive that the scan could not read, so their sizes are missing. */
  unreadable: number;
  /** Ids of the rules that could not look, so what they would offer is missing. Not known for a saved scan. */
  unchecked: string[];
}

export interface SpaceNote {
  path: string;
  bytes: number;
  kind: 'virtual-disk' | 'old-windows' | 'old-version';
  /** What was found out about this one, in words. */
  reason?: string;
}

export type WindowsPart = 'updates' | 'drivers' | 'previous-windows';

export type WindowsCleanupResult =
  | { ok: true; freedBytes: number }
  | {
      ok: false;
      reason: 'declined' | 'no-rights' | 'restart-needed' | 'unavailable' | 'stopped' | 'failed' | 'busy';
      freedBytes: number;
    };

export interface WindowsCleanupState {
  /** The drive Windows is on. */
  root: string;
  /** What Windows' own Disk Cleanup can remove on this PC. */
  parts: WindowsPart[];
  restartNeeded: boolean;
  running: boolean;
  /** How the last one since Dust started ended. */
  last: WindowsCleanupResult | null;
}

type DiskProblem = 'in-use' | 'no-access' | 'unsupported' | 'gone' | 'not-listed';

export type DiskCheckResult = { ok: true; bytes: number; freeBytes: number } | { ok: false; reason: DiskProblem };

export type DiskShrinkResult =
  | { ok: true; stopped: boolean; bytesBefore: number; bytesAfter: number }
  | { ok: false; reason: DiskProblem | 'busy' | 'failed' };

export interface DiskShrinkProgress {
  path: string;
  /** 0 to 1. */
  fraction: number;
}

export interface FolderChildrenOptions {
  limit?: number;
  offset?: number;
  sort?: 'size' | 'name';
  /** Leave out system-critical (danger-graded) rows. */
  hideDanger?: boolean;
}

export interface FolderChildrenResult {
  rows: ResultRow[];
  /** Direct children available after filtering, before limit and offset. */
  total: number;
}

export interface ResultsSearchOptions {
  limit?: number;
  hideDanger?: boolean;
}

export interface ResultsSearchResult {
  rows: ResultRow[];
  /** Every match, even when `rows` is capped. */
  total: number;
}

export type CleanScope = 'quick' | 'dev' | 'row' | 'duplicates';

export type CleanPreviewRequest =
  | { scope: 'quick' }
  | { scope: 'dev'; root: string; paths: string[] }
  | { scope: 'row'; root: string; paths: string[] }
  /** Copies found by the last search for duplicates. Refused when it would take every copy of a file. */
  | { scope: 'duplicates'; root: string; paths: string[] };

export interface CleanRecovery {
  kind: 'regenerate' | 'junk';
  text: string;
}

export interface CleanItemPreview {
  ruleId: string;
  category: CategoryId;
  path: string;
  name: string;
  bytes: number;
  grade: ActionGrade;
  recovery: CleanRecovery;
  evidence: string;
  about?: MatchAbout;
  action: 'delete-path' | 'empty-recycle-bin';
  adminRequired: boolean;
}

export interface CleanPlanTotals {
  bytes: number;
  items: number;
  reviewBytes: number;
  reviewItems: number;
}

export interface CleanPreview {
  planId: string;
  createdAt: number;
  root: string;
  source: 'live' | 'snapshot' | 'targeted';
  scanAgeMs: number | null;
  items: CleanItemPreview[];
  totals: CleanPlanTotals;
  refused: Array<{ ruleId: string; path: string; reason: string }>;
}

export type CleanPreviewResult =
  | { ok: true; preview: CleanPreview }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | { ok: false; reason: 'empty-selection' | 'invalid-root'; message: string }
  | { ok: false; reason: 'failed'; message: string };

export interface CleanExecuteRequest {
  cleanId: string;
  planId: string;
  acknowledge?: string[];
  /** Items marked `adminRequired` that the user ticked. Without it those items are left alone. */
  adminPaths?: string[];
}

/** Why an item that needs an administrator was not cleaned. */
export type CleanItemReason =
  /** The user answered No to the Windows prompt. */
  | 'admin-declined'
  /** Windows did not give administrator rights, or could not start the helper. */
  | 'admin-unavailable'
  /** The helper stopped before it got to this item, or took too long. */
  | 'admin-stopped'
  /** It may still be needed, and an undoable copy cannot be kept this way. */
  | 'kept-for-review'
  /** The helper looked again and this is no longer something to clean. */
  | 'no-longer-offered'
  /** Another program, such as a cloud service, looks after some of it, so that part was not deleted. */
  | 'managed'
  /** It is protected, or could not be deleted in a safe way. */
  | 'not-safe'
  /** The user pressed Stop before it was finished. What was deleted until then stays deleted. */
  | 'stopped';

export interface CleanItemResult {
  ruleId: string;
  path: string;
  category: CategoryId;
  action: 'delete-path' | 'empty-recycle-bin';
  status: 'done' | 'partial' | 'failed' | 'already-gone';
  plannedBytes: number;
  deletedBytes: number;
  skippedLocked: number;
  errorCount: number;
  restoreCommand: string | null;
  /** Bytes moved to the holding area (undoable) instead of deleted. */
  heldBytes: number;
  /** The folder itself is still there: only its old contents were taken, whatever the status says. */
  folderKept?: boolean;
  /** Entries kept because they are recent and may still be in use. Not errors. */
  keptRecent?: number;
  /** Some of the files that were in use. `skippedLocked` is the exact number. */
  locked?: string[];
  reason?: CleanItemReason;
}

export interface CleanReport {
  planId: string;
  scope: CleanScope;
  root: string;
  startedAt: number;
  finishedAt: number;
  items: CleanItemResult[];
  deletedBytes: number;
  skippedLocked: number;
  itemErrors: number;
  remainingReclaimableBytes: number;
  cleanedAt: number;
  /** Bytes moved to the holding area; freed when the session is emptied or expires. */
  heldBytes: number;
  /** Holding session to undo, or null when nothing was held. */
  holdSessionId: string | null;
  /** The user stopped it. Items that were not started are not in `items`. */
  stopped?: boolean;
}

export interface HoldingSessionInfo {
  id: string;
  createdAt: number;
  expiresAt: number;
  bytes: number;
  items: number;
}

export interface HoldingState {
  sessions: HoldingSessionInfo[];
  totalBytes: number;
  retentionDays: number;
  retentionChoices: number[];
}

export interface HoldingUndoResult {
  ok: boolean;
  restored: number;
  /** Original paths that exist again; those items stay held. */
  conflicts: string[];
  failed: number;
}

export interface HoldingEmptyResult {
  ok: boolean;
  freedBytes: number;
  failed: number;
}

export type CleanExecuteResult =
  | { ok: true; report: CleanReport }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | {
      ok: false;
      reason: 'unknown-plan' | 'consumed-plan' | 'unacknowledged-review' | 'rule-not-in-plan';
    }
  | { ok: false; reason: 'failed'; message: string };

export type ProjectType = NonNullable<ProjectRecord['type']>;

export interface DevProject {
  /** `${path}|${type}`: one folder can hold two types of project. */
  id: string;
  type: ProjectType;
  path: string;
  name: string;
  kind: 'project' | 'monorepo' | 'orphaned-node-modules';
  packageManager: string;
  recency: 'active' | 'occasional' | 'dead' | 'unknown';
  pinned: boolean;
  offered: boolean;
  nodeModulesBytes: number;
  nodeModulesPaths: string[];
  activityMs: number | null;
  activitySource: 'files' | 'git-reflog' | 'manifest' | 'unknown';
  grade: 'green' | 'yellow' | 'not-offered';
  reasons: string[];
  restoreCommand: string | null;
  workspaceCount: number;
}

export interface DevGroup {
  id: 'dead' | 'occasional' | 'active' | 'orphaned' | 'pinned';
  label: string;
  projects: DevProject[];
}

export interface RecentlyCleanedProject {
  id: string;
  type: ProjectType;
  root: string;
  path: string;
  name: string;
  bytes: number;
  restoreCommand: string | null;
  cleanedAt: number;
}

export interface DevCleanupState {
  source: 'live' | 'snapshot' | 'empty';
  root: string;
  finishedAt: number | null;
  groups: DevGroup[];
  recentlyCleaned: RecentlyCleanedProject[];
}

export type FindDuplicatesResult =
  { ok: true; result: DuplicateSearchResult } | { ok: false; reason: 'busy' | 'invalid-root' | 'failed' };

export interface DuplicatesState {
  /** Null when no search is running. */
  running: { root: string; progress: DuplicateProgress } | null;
  /** Null before the first search on this drive since Dust was started. */
  result: DuplicateSearchResult | null;
}

export type SetPinResult = { ok: true; pins: string[] } | { ok: false; message: string };

export type ScanEvent =
  | { type: 'started'; runId: string; root: string; startedAt: number }
  | { type: 'progress'; runId: string; progress: ScanProgressPayload }
  | { type: 'quick-clean-progress'; progress: ScanProgressPayload }
  | { type: 'categories'; runId: string; categories: CategorySummaryRow[] }
  | { type: 'finalizing'; runId: string }
  | { type: 'found'; runId: string; found: FoundPayload }
  | { type: 'finalize-progress'; runId: string; step: string }
  | {
      type: 'finished';
      runId: string;
      status: 'complete' | 'cancelled';
      startedAt: number;
      finishedAt: number;
      filesScanned: number;
      bytesSeen: number;
      errors: number;
      projects: number;
      reclaimableBytes: number;
      saved: boolean;
    }
  /** `unreadable`: the drive itself could not be read, and what was known about it before is kept. */
  | { type: 'failed'; runId: string; message: string; reason?: 'unreadable' }
  | { type: 'clean-item'; cleanId: string; item: CleanItemResult }
  | { type: 'clean-progress'; cleanId: string; progress: CleanProgressPayload }
  | { type: 'cleaned'; cleanId: string; root: string }
  /** The clean is over, whether it worked or not. */
  | { type: 'clean-ended'; cleanId: string };

export type StartAnalyzeResult =
  | { ok: true; runId: string }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | { ok: false; reason: 'invalid-volume'; message: string }
  | { ok: false; reason: 'not-system-drive'; message: string }
  | { ok: false; reason: 'start-failed'; message: string };

export interface DashboardVolumeCard {
  root: string;
  label: string | null;
  driveType: DriveType;
  mediaType?: 'ssd' | 'hdd' | 'unknown';
  role: 'system' | 'browse';
  external: boolean;
  totalBytes: number | null;
  freeBytes: number | null;
  lastAnalyzedAt: number | null;
  lastCleanedAt: number | null;
  reclaimableBytes: number | null;
  sessionOnly?: boolean;
}

export interface DashboardSnapshotInfo {
  status: 'missing' | 'corrupt' | 'ok';
  reason?: string;
  root: string | null;
  finishedAt: number | null;
  scanStatus: 'complete' | 'cancelled' | null;
  reclaimableBytes: number | null;
  cleanedAt: number | null;
  rulesStale: boolean;
  installedAppsStale: boolean;
}

export interface DashboardState {
  volumes: DashboardVolumeCard[];
  scan: ScanState | null;
  snapshot: DashboardSnapshotInfo;
}

export type StartupDisabledKind = 'dust' | 'windows';

export interface StartupEntry {
  id: string;
  name: string;
  publisher: string | null;
  command: string;
  source: StartupSource;
  state: 'enabled' | 'disabled';
  disabledKind: StartupDisabledKind | null;
  protected: boolean;
  requiresAdmin: boolean;
  disabledAt: number | null;
  iconDataUrl: string | null;
}

export interface StartupListState {
  entries: StartupEntry[];
  counts: { total: number; enabled: number; disabled: number };
  loadedAt: number;
}

/** Publishers and icons that became known after the entries were listed. */
export interface StartupDetailsEvent {
  details: Array<{ id: string; publisher: string | null; iconDataUrl: string | null }>;
}

export type StartupListResult = { ok: true; state: StartupListState } | { ok: false; message: string };

export type StartupToggleRefusal =
  | 'not-found'
  | 'protected'
  | 'needs-admin'
  | 'conflict'
  | 'windows-disabled'
  | 'failed'
  /** The user answered No to the Windows prompt. */
  | 'declined';

export type StartupToggleResult =
  { ok: true; state: StartupListState } | { ok: false; reason: StartupToggleRefusal; message: string };

/** What came of restarting Dust with administrator rights. */
export type RelaunchOutcome =
  | 'started'
  | 'declined'
  | 'failed'
  /** The rights came from another Windows account, where Dust would not see this user's apps and files. */
  | 'other-account';

export type UninstallCaution = 'hardware' | 'security' | 'runtime';

export interface UninstallAppSummary {
  id: string;
  displayName: string;
  publisher: string;
  version: string;
  installLocation: string;
  estimatedSizeKb: number | null;
  /** Measured size of the install folder, once known (arrives via 'app-size' events). */
  sizeBytes: number | null;
  /** The app's icon as a data URL, once loaded (arrives via 'app-icon' events). */
  iconDataUrl: string | null;
  hive: UninstallHive;
  kind: UninstallKind;
  requiresAdmin: boolean;
  hasUninstaller: boolean;
  /** Removing this can affect hardware, security, or apps that depend on it. */
  caution: UninstallCaution | null;
}

export interface UninstallRunRequest {
  jobId: string;
  appId: string;
  quiet: boolean;
}

export interface UninstallRunOutcome {
  ran: boolean;
  exitCode: number | null;
  /** The app's registration is gone: the uninstaller finished its job. */
  verifiedGone: boolean;
  rebootRequired: boolean;
  skippedWaiting: boolean;
  skippedReason: string | null;
}

export type UninstallRunResult =
  | { ok: true; outcome: UninstallRunOutcome }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | { ok: false; reason: 'not-found' | 'no-uninstaller' | 'failed'; message: string };

export interface UninstallPreviewOptions {
  /** Scan for what is left after the app's own uninstaller ran; no uninstaller step. */
  leftoversOnly?: boolean;
}

export type UninstallListResult =
  | { ok: true; apps: UninstallAppSummary[]; trusted: boolean; elevated: boolean; loadedAt: number }
  | { ok: false; message: string };

export interface UninstallItemPreview {
  id: string;
  kind: 'file' | 'registry' | 'startup';
  target: string;
  label: string;
  bytes: number | null;
  grade: ActionGrade;
  dataClass?: LeftoverClass;
  evidence: string[];
  adminRequired: boolean;
  defaultSelected: boolean;
  syncRoot?: boolean;
}

export interface UninstallUninstallerPreview {
  raw: string;
  argv: string[];
  kind: UninstallKind;
  launchable: boolean;
  requiresAdmin: boolean;
  interactiveOnly: boolean;
  silent: { argv: string[]; wellFormed: boolean } | null;
  blockReason: string | null;
}

export interface UninstallPreview {
  planId: string;
  createdAt: number;
  app: UninstallAppSummary;
  uninstaller: UninstallUninstallerPreview | null;
  items: UninstallItemPreview[];
  kept: Array<{ target: string; reason: string }>;
  totals: RemovalTotals;
}

export type UninstallPreviewResult =
  | { ok: true; preview: UninstallPreview }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | { ok: false; reason: 'not-found' | 'protected' | 'nothing-to-remove' | 'failed'; message: string };

export interface UninstallExecuteRequest {
  jobId: string;
  planId: string;
  selection: string[];
  includeUserData: boolean;
  runUninstaller: boolean;
  quiet: boolean;
  acknowledge: string[];
}

export type UninstallExecuteResult =
  | { ok: true; report: RemovalReport }
  | { ok: false; reason: 'busy'; running: ScanKind }
  | {
      ok: false;
      reason: 'unknown-plan' | 'consumed-plan' | 'unacknowledged-review' | 'no-selection' | 'failed';
      message?: string;
    };

export type UninstallEvent =
  | { type: 'phase'; jobId: string; phase: string; status: 'started' | 'done' | 'failed' | 'skipped'; note?: string }
  | { type: 'uninstaller-started'; jobId: string; pid: number | null; argv: string[] }
  | { type: 'uninstaller-exited'; jobId: string; exitCode: number | null }
  | { type: 'uninstaller-reboot-required'; jobId: string }
  | { type: 'verify'; jobId: string; gone: boolean; attempt: number }
  | { type: 'item'; jobId: string; itemId: string; status: string; bytes: number }
  | { type: 'finished'; jobId: string; report: RemovalReport }
  | { type: 'failed'; jobId: string; message: string }
  /** Sizes and icons arrive in batches, every 100 ms at most. */
  | { type: 'app-sizes'; sizes: Array<{ appId: string; bytes: number }> }
  | { type: 'app-icons'; icons: Array<{ appId: string; iconDataUrl: string }> };

export interface UninstallLaunchHint {
  open: boolean;
  appId: string | null;
  notice: { appName: string; outcome: RemovalReport['outcome'] } | null;
  stalePending: boolean;
  runningJobId: string | null;
}

export type UpdatePhase = 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'up-to-date' | 'error';

export interface UpdateStatus {
  phase: UpdatePhase;
  version: string | null;
  percent: number | null;
  message: string | null;
}

export interface DustApi {
  getDashboard(): Promise<DashboardState>;
  startAnalyze(volume: string): Promise<StartAnalyzeResult>;
  cancelScan(): Promise<void>;
  getResultCategories(root: string): Promise<ResultsCategoriesState>;
  getResultsSummary(root: string): Promise<ResultsSummaryState>;
  getFolderChildren(root: string, path: string, options?: FolderChildrenOptions): Promise<FolderChildrenResult>;
  searchResults(root: string, query: string, options?: ResultsSearchOptions): Promise<ResultsSearchResult>;
  /** Whose files these are, in the order of `paths`. */
  getItemOwners(paths: string[]): Promise<ItemOwner[]>;
  /** Reads one offered item from the disk now. Changes nothing. */
  inspectItem(root: string, path: string): Promise<InspectItemResult>;
  getWindowsCleanup(): Promise<WindowsCleanupState | null>;
  /** Asks for administrator rights, then lets Windows remove these. Resolves when Windows is done. */
  runWindowsCleanup(parts: WindowsPart[]): Promise<WindowsCleanupResult>;
  /** How much of a virtual disk from the last scan is marked as empty. Changes nothing. */
  checkDisk(root: string, path: string): Promise<DiskCheckResult>;
  /** Gives the empty part back to the drive. Resolves when it is done, stopped or refused. */
  shrinkDisk(root: string, path: string): Promise<DiskShrinkResult>;
  /** Null when no disk is being shrunk. */
  getDiskShrink(): Promise<DiskShrinkProgress | null>;
  stopDiskShrink(): Promise<void>;
  /** Icons of installed programs as data URLs. Programs without one are left out. */
  getAppIcons(appIds: string[]): Promise<Record<string, string>>;
  revealPath(path: string): Promise<void>;
  previewClean(request: CleanPreviewRequest): Promise<CleanPreviewResult>;
  executeClean(request: CleanExecuteRequest): Promise<CleanExecuteResult>;
  /** Stops before the next file. `executeClean` then answers with what was done. */
  stopClean(cleanId: string): Promise<void>;
  getDevCleanup(root: string): Promise<DevCleanupState>;
  setPin(path: string, pinned: boolean): Promise<SetPinResult>;
  /** Reads files to find copies. Changes nothing. Resolves when it is done or stopped. One search at a time. */
  findDuplicates(root: string): Promise<FindDuplicatesResult>;
  /** What the last search found on this drive, without what was deleted since; or how far a running one is. */
  getDuplicates(root: string): Promise<DuplicatesState>;
  stopDuplicates(): Promise<void>;
  getStartup(): Promise<StartupListResult>;
  disableStartupEntry(id: string): Promise<StartupToggleResult>;
  enableStartupEntry(id: string): Promise<StartupToggleResult>;
  getSystemInfo(force?: boolean): Promise<SystemInfoStatic>;
  getSystemInfoLive(): Promise<SystemInfoLive>;
  /** Dust closes by itself after 'started'; after anything else it simply keeps running. */
  relaunchElevated(): Promise<RelaunchOutcome>;
  listUninstallApps(force?: boolean): Promise<UninstallListResult>;
  previewUninstall(appId: string, options?: UninstallPreviewOptions): Promise<UninstallPreviewResult>;
  runUninstaller(request: UninstallRunRequest): Promise<UninstallRunResult>;
  executeUninstall(request: UninstallExecuteRequest): Promise<UninstallExecuteResult>;
  skipUninstallWaiting(): Promise<void>;
  getUninstallLaunchHint(): Promise<UninstallLaunchHint | null>;
  relaunchElevatedUninstall(jobId: string): Promise<RelaunchOutcome>;
  getUpdateStatus(): Promise<UpdateStatus>;
  checkForUpdates(): Promise<UpdateStatus>;
  installUpdate(): Promise<void>;
  getHolding(): Promise<HoldingState>;
  undoHolding(sessionId: string): Promise<HoldingUndoResult>;
  emptyHolding(sessionId: string | null): Promise<HoldingEmptyResult>;
  setHoldingRetention(days: number): Promise<HoldingState>;
  onUpdateEvent(handler: (status: UpdateStatus) => void): () => void;
  onUninstallEvent(handler: (event: UninstallEvent) => void): () => void;
  onStartupEvent(handler: (event: StartupDetailsEvent) => void): () => void;
  onScanEvent(handler: (event: ScanEvent) => void): () => void;
}
