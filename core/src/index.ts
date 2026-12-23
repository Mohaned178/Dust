export { AggregateTree } from './model/tree';
export type { TreeNode } from './model/tree';
export type { Entry, FolderRecord, Marker, NodeKind, NotableFile, ProgressUpdate } from './model/types';
export { NodeFsEnumerator } from './scanner/enumerator';
export type { Enumerator, ListResult } from './scanner/enumerator';
export { createExclusionPredicate } from './scanner/exclusions';
export type { ExclusionConfig } from './scanner/exclusions';
export { ScanSession, ScanUnreadableError } from './scanner/session';
export type { PoolOptions, ScanMethod, ScanResult, SessionOptions } from './scanner/session';
export type { PoolLimits } from './scan/protocol';
export { defaultWorkerCount, defaultWorkersForVolume, DEFAULT_POOL_LIMITS, HDD_WORKERS } from './scan/limits';
export { scanTree } from './scanner/scanner';
export type { ScanConfig, ScanStats } from './scanner/scanner';
export { buildPlan } from './cleaner/plan';
export type { BuildPlanOptions, CleanupPlan, PlanItem, PlanTotals, RefusedMatch, RefusedReason } from './cleaner/plan';
export { SYSTEM_TEMP_RULE_ID, TEMP_KEEP_NEWER_THAN_MS, actionForRule } from './cleaner/action';
export { checkDeletable, defaultProtectedPaths, gradeTempLocation } from './cleaner/guard';
export type { GuardDenial, GuardOptions, GuardResult } from './cleaner/guard';
export { Cleaner, PlanTokenError } from './cleaner/cleaner';
export type { CleanerOptions, CleanupReport, ExecuteOptions, PlanTokenErrorCode } from './cleaner/cleaner';
export { executeItem, executeItemAsync } from './cleaner/executor';
export type { DeleteError, DeleteOutcome, ItemResult } from './cleaner/executor';
export {
  DAY_MS,
  DEFAULT_RETENTION_DAYS,
  HOLDING_DIR_NAME,
  HoldingStore,
  RETENTION_DAY_CHOICES,
} from './cleaner/holding';
export type { EmptyResult, HoldingOptions, HoldingSession, HoldResult, UndoResult } from './cleaner/holding';
export { deleteUnprotectedPath } from './cleaner/browse-delete';
export type { BrowseDeleteResult, BrowseDeleteStatus } from './cleaner/browse-delete';
export { createNodeFsProbe } from './rules/probe';
export { RuleValidationError, validateRules } from './rules/validate';
export type { Action, ActionGrade, CategoryId, FsProbe, Recovery, Rule, RuleContext, RuleMatch } from './rules/types';
export { createInventoryRules } from './rules/inventory';
export { scopeRuleToRoot } from './rules/scope';
export { systemTempRule } from './rules/inventory/system-temp';
export { recycleBinRule, defaultRecycleBinEnumeration } from './rules/inventory/recycle-bin';
export type { RecycleBinInfo } from './rules/inventory/recycle-bin';
export { windowsLeftoverRules } from './rules/inventory/windows-leftovers';
export { isNeverOffered } from './rules/never-offer';
export { defaultRuleRecovery } from './rules/recovery';
export { ABOUT_KINDS, aboutMatch } from './rules/about';
export type { AboutKind, MatchAbout } from './rules/about';
export { DETECTED_RULES, detectRemovable } from './rules/detect';
export type { DetectedMatch, DetectOptions, DetectResult } from './rules/detect';
export type { CacheFinding, CacheFindingKind } from './rules/findings';
export { findSpaceNotes } from './rules/inventory/large-files';
export { createOwners } from './inspect/owner';
export type { ItemOwner } from './inspect/owner';
export { inspectItem } from './inspect/inspect';
export type {
  FileFact,
  InspectCheck,
  InspectFormat,
  InspectInput,
  InspectOptions,
  ItemInspection,
  PartFact,
} from './inspect/inspect';
export { CONTENT_KINDS } from './inspect/formats';
export type { ContentKind, CrashFacts, DeletedFacts, ReportFacts } from './inspect/formats';
export {
  INSTALLED_APPS_TTL_MS,
  appId,
  appMatchesTokens,
  listInstalledApps,
  matchInstalledApp,
  parseInstalledApps,
  readInstalledAppsNative,
  resetInstalledAppsCache,
  vendorKey,
} from './system/installed-apps';
export type {
  InstalledApp,
  InstalledAppMatch,
  InstalledAppsOptions,
  InstalledAppsSnapshot,
} from './system/installed-apps';
export { defaultRuleEnv } from './rules/paths';
export type { RuleEnv } from './rules/paths';
export { classifyDisplayGrade, createDisplayGrader } from './display/display-grade';
export type { DisplayGrade, DisplayGradeReason } from './display/display-grade';
export { defaultEmptyRecycleBin, defaultEmptyRecycleBinAsync } from './cleaner/executor';
export type { EmptyRecycleBinResult } from './cleaner/executor';
export { projectPlaces } from './projects/places';
export { classifyProjects, DEFAULT_RECENCY_THRESHOLDS } from './projects/classify';
export { INSTALLED_SOFTWARE_REASON, isInstalledSoftwarePath } from './projects/installed-software';
export { discoverProjects } from './projects/discover';
export { PROJECT_TYPE_LABELS } from './projects/build-folders';
export type { DiscoveredOrphan, DiscoveredUnit } from './projects/discover';
export {
  PUBLIC_REGISTRY_HOSTS,
  hasPnp,
  hasWorkspaceSignals,
  parsePackageManager,
  readManifest,
  sampleRegistryHosts,
} from './projects/manifest';
export type { LockfileName, ManifestInfo } from './projects/manifest';
export type {
  ActivitySource,
  ClassifyInput,
  NodeModulesLocation,
  PackageManager,
  ProjectActivity,
  ProjectAnalysis,
  ProjectKind,
  ProjectOptions,
  ProjectRecord,
  ProjectType,
  RecencyGroup,
  RecencyThresholds,
  Restorability,
  RestorabilityGrade,
} from './projects/types';
export { npmProjectModulesRule } from './rules/inventory/npm-project-modules';
export { SNAPSHOT_SCHEMA_VERSION, parseSnapshot, SnapshotCorruptError } from './snapshot/schema';
export type {
  ScanStatus,
  SnapshotCategory,
  SnapshotData,
  SnapshotDisk,
  SnapshotFinding,
  SnapshotFindingKind,
  SnapshotFolder,
  SnapshotMatch,
} from './snapshot/schema';
export { applyCleanupReport, buildFolderMap, buildSnapshot } from './snapshot/build';
export { pruneSnapshotAfterCleanup } from './snapshot/prune';
export type { FolderMapOptions, SnapshotInput } from './snapshot/build';
export { SnapshotStore } from './snapshot/store';
export type { SaveResult, SnapshotLoadResult, StorePaths, UserPreferences } from './snapshot/store';
export { RULES_VERSION } from './rules/version';
export { getVolumeUsage, getVolumeUsageAsync, listFixedVolumes } from './system/volumes';
export type { VolumeUsage } from './system/volumes';
export {
  MEDIA_TYPE_TTL_MS,
  createExternalPredicate,
  listVolumes,
  listVolumesAsync,
  resetVolumeCache,
  systemDriveRoot,
  volumeRootOf,
} from './system/drive-type';
export type { DriveType, ListVolumesOptions, MediaType, VolumeInfo } from './system/drive-type';
export {
  RegistryUnavailableError,
  listRegistrySubkeys,
  readRegistryValues,
  registryValueToBool,
  registryValueToString,
} from './system/win-registry';
export type { RegistryHive, RegistryValue, RegistryValueType } from './system/win-registry';
export { readPersistentCache, removePersistentCache, writePersistentCache } from './system/persistent-cache';
export { readFileCompanyName, readFileCompanyNames } from './system/file-version';
export { personalFolders } from './system/known-folders';
export { machineFolders } from './system/machine-folders';
export type { MachineFolders } from './system/machine-folders';
export { currentUserSid, isProcessElevated, refuseUntrustedLinks, SID_PATTERN } from './system/process-rights';
export {
  buildCommandLine,
  launchProgram,
  MAX_COMMAND_LINE_CHARS,
  prepareNativeCalls,
  quoteWindowsArgument,
} from './system/shell-launch';
export type { LaunchedProcess, LaunchRequest, LaunchResult, ProgramLauncher } from './system/shell-launch';
export { deleteRegistryValue, writeRegistryValue } from './system/win-registry-write';
export { DEFAULT_CLUSTER_SIZE, roundUpToCluster, volumeClusterSize } from './system/cluster';
export {
  entryId,
  FOLDER_SOURCES,
  isFolderSource,
  isRunSource,
  requiresAdministrator,
  RUN_SOURCES,
  STARTUP_SOURCES,
} from './startup/types';
export type {
  FolderSource,
  RunSource,
  RunValue,
  StartupDisabledKind,
  StartupEntryRecord,
  StartupEntryState,
  StartupShortcut,
  StartupSource,
  StartupToggleRefusal,
  StartupToggleResult,
} from './startup/types';
export { BACKUP_ENVELOPE_VERSION, encodeBackupEnvelope, parseBackupEnvelope } from './startup/envelope';
export type { StartupBackupEnvelope } from './startup/envelope';
export { isProtectedStartupEntry } from './startup/protected';
export type { ProtectedEntryInput } from './startup/protected';
export {
  approvedDisabledValue,
  BACKUP_REGISTRY_KEYS,
  createMachineRegistryStore,
  createPowerShellRegistryStore,
  parseRegistrySnapshot,
  readNativeRegistrySnapshot,
  RUN_REGISTRY_KEYS,
} from './startup/registry';
export type { RegistrySnapshot, RegistryStore } from './startup/registry';
export { createFsFolderStore, resolveStartupFolderPaths } from './startup/folders';
export type {
  FolderSnapshot,
  FolderStore,
  FsFolderStoreOptions,
  ShortcutDetails,
  ShortcutResolver,
  StartupFolderPaths,
} from './startup/folders';
export { disableStartupEntry, enableStartupEntry, listStartupEntries, removeStartupBackup } from './startup/startup';
export type { StartupStore } from './startup/startup';
export { createMachineStartupStore, createWindowsStartupStore } from './startup/index';
export type { WindowsStartupStoreOptions } from './startup/index';
export {
  SYSTEM_HARDWARE_SCRIPT,
  SYSTEM_INFO_SCRIPT,
  composeSystemInfo,
  createCpuUsageSampler,
  getSystemInfoStatic,
  mapProcessorArchitecture,
  normalizeOsArch,
  parseSystemInfoJson,
  querySystemHardware,
  readCpuTimes,
  readMemoryInfo,
  readSystemInfoBase,
} from './system/system-info';
export type {
  ComposeSystemInfoOptions,
  CpuTimesSample,
  MemoryInfo,
  NativeSystemInfo,
  ParsedSystemInfo,
  SystemHardware,
  SystemHardwareOptions,
  SystemInfoBase,
  SystemInfoBaseOptions,
  SystemInfoBios,
  SystemInfoBoard,
  SystemInfoCpu,
  SystemInfoGpu,
  SystemInfoLive,
  SystemInfoOs,
  SystemInfoOsInfo,
  SystemInfoStatic,
  SystemInfoStaticOptions,
} from './system/system-info';
export {
  UNINSTALL_BACKUP_TTL_MS,
  UNINSTALL_JOURNAL_VERSION,
  UNINSTALL_PENDING_TTL_MS,
  UNINSTALL_VERIFY_GRACE_MS,
  UNINSTALL_VERIFY_POLL_MS,
  uninstallItemId,
} from './uninstall/types';
export {
  dedupeApps,
  isHiddenReleaseType,
  isUninstallableApp,
  listRemovalApps,
  matchAppName,
  toRemovalApp,
} from './uninstall/apps';
export { appIdentity, cleanDisplayName, matchIdentity } from './uninstall/identity';
export type { AppIdentity, IdentityMatch } from './uninstall/identity';
export { ProcessTreeTracker, listProcesses } from './uninstall/process-tree';
export type { ProcessEntry } from './uninstall/process-tree';
export type { AppNameMatchStrength, RemovalAppsOptions } from './uninstall/apps';
export { appCaution, isProtectedApp, isWindowsUpdate, protectedAppReason } from './uninstall/protected';
export type { AppCaution, ProtectedAppInput, ProtectedAppOptions } from './uninstall/protected';
export { buildSilentOption, parseUninstallCommand, tokenizeCommandLine } from './uninstall/command';
export type { ParseUninstallCommandOptions, SilentOptionInput } from './uninstall/command';
export {
  assertLeftoverNameComponent,
  assertUninstallTarget,
  defaultUninstallParents,
  normalizePlanPath,
} from './uninstall/path-policy';
export type { UninstallTargetDenial, UninstallTargetOptions, UninstallTargetResult } from './uninstall/path-policy';
export {
  LEFTOVER_MAX_DEPTH,
  defaultDirectorySize,
  defaultDirectorySizeAsync,
  defaultStartMenuRoots,
  discoverLeftovers,
} from './uninstall/leftovers';
export type { LeftoverDiscoveryOptions, LeftoverRoots, LeftoversResult } from './uninstall/leftovers';
export {
  parseRegistryKeySnapshot,
  readRegistryKeySnapshot,
  readRegistryKeySnapshotCached,
  resetRegistrySnapshotCache,
  scanRegistry,
  UNINSTALL_KEY_PREFIX,
} from './uninstall/registry-scan';
export type {
  RegistryHiveKeys,
  RegistryKeySnapshot,
  RegistryScanOptions,
  RegistryScanResult,
  RegistryVendor,
} from './uninstall/registry-scan';
export {
  buildRemovalPlan,
  defaultSelection,
  missingAcknowledgements,
  planRequiresAdmin,
  resolveUninstallerCommand,
  uninstallerRequiresAdmin,
} from './uninstall/plan';
export type { RemovalPlanEnv, RemovalPlanInput } from './uninstall/plan';
export {
  REG_HEADER,
  backupDirFor,
  backupFileName,
  createRegistryBackup,
  fullRegistryPath,
  mergeRegistryExports,
  pruneRegistryBackups,
  restoreCommandFor,
} from './uninstall/backup';
export type { BackupEnv, BackupResult, PruneOptions } from './uninstall/backup';
export { Journal, journalPathFor, parseJournal } from './uninstall/journal';
export type { JournalKind, JournalLine, JournalOptions } from './uninstall/journal';
export { createPowerShellRecycleRunner, RECYCLE_SCRIPT, stageToRecycleBin } from './cleaner/recycle';
export type { RecycleRunner, StageResult } from './cleaner/recycle';
export { waitForRemoval } from './uninstall/verify';
export type { VerifyOptions, VerifyResult } from './uninstall/verify';
export { createUninstallerRunner, executeRemoval } from './uninstall/execute';
export type {
  FileRemoveMode,
  FileRemoveOutcome,
  FileRemover,
  RemovalEvent,
  RemovalExecutionDeps,
  RemovalExecutionRequest,
  RemovalExecutionResult,
  StartupActions,
  UninstallerRunInput,
  UninstallerRunOutcome,
  UninstallerRunner,
} from './uninstall/execute';
export type {
  FileRemovalReport,
  KeptItem,
  LeftoverCandidate,
  LeftoverClass,
  RegistryCandidate,
  RegistryRemovalReport,
  RemovalApp,
  RemovalPlan,
  RemovalReport,
  RemovalTotals,
  SilentOption,
  StartupCandidate,
  StartupRemovalReport,
  UninstallCommand,
  UninstallCommandBlock,
  UninstallGrade,
  UninstallHive,
  UninstallItemKind,
  UninstallKind,
  UninstallOutcome,
  UninstallPhase,
  UninstallPlannedCommand,
  UninstallerReport,
} from './uninstall/types';
export { checkDisk, shrinkDisk } from './vdisk/shrink';
export type { DiskCheck, DiskRefusal, ShrinkResult } from './vdisk/shrink';
export { wakeWindows } from './system/wake-windows';
export type {
  DuplicateFile,
  DuplicateGroup,
  DuplicateProgress,
  DuplicateSearchRequest,
  DuplicateSearchResult,
} from './duplicates/types';
export { isUnchangedCopy, searchDuplicates } from './duplicates/search';
export type { DuplicateSearchOptions } from './duplicates/search';
export { isSyncedName, syncedFolders } from './rules/never-offer';
