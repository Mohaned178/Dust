import { contextBridge, ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc';
import type {
  WindowsCleanupResult,
  WindowsCleanupState,
  WindowsPart,
  DiskCheckResult,
  DiskShrinkProgress,
  DiskShrinkResult,
  DuplicatesState,
  FindDuplicatesResult,
  CleanExecuteRequest,
  CleanExecuteResult,
  CleanPreviewRequest,
  CleanPreviewResult,
  DashboardState,
  DevCleanupState,
  DustApi,
  FolderChildrenOptions,
  FolderChildrenResult,
  InspectItemResult,
  ItemOwner,
  ResultsCategoriesState,
  ResultsSearchOptions,
  ResultsSearchResult,
  ResultsSummaryState,
  ScanEvent,
  SetPinResult,
  StartAnalyzeResult,
  RelaunchOutcome,
  StartupDetailsEvent,
  StartupListResult,
  StartupToggleResult,
  SystemInfoLive,
  SystemInfoStatic,
  UninstallEvent,
  UninstallExecuteRequest,
  UninstallExecuteResult,
  HoldingEmptyResult,
  HoldingState,
  HoldingUndoResult,
  UninstallLaunchHint,
  UninstallListResult,
  UninstallPreviewOptions,
  UninstallPreviewResult,
  UninstallRunRequest,
  UninstallRunResult,
  UpdateStatus,
} from '../shared/ipc';

const api: DustApi = {
  getDashboard: () => ipcRenderer.invoke(IPC.dashboardGet) as Promise<DashboardState>,
  startAnalyze: (volume: string) => ipcRenderer.invoke(IPC.scanStart, volume) as Promise<StartAnalyzeResult>,
  cancelScan: () => ipcRenderer.invoke(IPC.scanCancel) as Promise<void>,
  getResultCategories: (root: string) =>
    ipcRenderer.invoke(IPC.resultsCategoriesGet, root) as Promise<ResultsCategoriesState>,
  getResultsSummary: (root: string) => ipcRenderer.invoke(IPC.resultsSummaryGet, root) as Promise<ResultsSummaryState>,
  getFolderChildren: (root: string, path: string, options?: FolderChildrenOptions) =>
    ipcRenderer.invoke(IPC.resultsChildrenGet, root, path, options ?? {}) as Promise<FolderChildrenResult>,
  searchResults: (root: string, query: string, options?: ResultsSearchOptions) =>
    ipcRenderer.invoke(IPC.resultsSearch, root, query, options ?? {}) as Promise<ResultsSearchResult>,
  getItemOwners: (paths: string[]) => ipcRenderer.invoke(IPC.itemOwners, paths) as Promise<ItemOwner[]>,
  getWindowsCleanup: () => ipcRenderer.invoke(IPC.windowsCleanupGet) as Promise<WindowsCleanupState | null>,
  runWindowsCleanup: (parts: WindowsPart[]) =>
    ipcRenderer.invoke(IPC.windowsCleanupRun, parts) as Promise<WindowsCleanupResult>,
  checkDisk: (root: string, path: string) => ipcRenderer.invoke(IPC.diskCheck, root, path) as Promise<DiskCheckResult>,
  shrinkDisk: (root: string, path: string) =>
    ipcRenderer.invoke(IPC.diskShrink, root, path) as Promise<DiskShrinkResult>,
  getDiskShrink: () => ipcRenderer.invoke(IPC.diskShrinkGet) as Promise<DiskShrinkProgress | null>,
  stopDiskShrink: () => ipcRenderer.invoke(IPC.diskShrinkStop) as Promise<void>,
  inspectItem: (root: string, path: string) =>
    ipcRenderer.invoke(IPC.itemInspect, root, path) as Promise<InspectItemResult>,
  findDuplicates: (root: string) => ipcRenderer.invoke(IPC.duplicatesFind, root) as Promise<FindDuplicatesResult>,
  getDuplicates: (root: string) => ipcRenderer.invoke(IPC.duplicatesGet, root) as Promise<DuplicatesState>,
  stopDuplicates: () => ipcRenderer.invoke(IPC.duplicatesStop) as Promise<void>,
  getAppIcons: (appIds: string[]) => ipcRenderer.invoke(IPC.appIconsGet, appIds) as Promise<Record<string, string>>,
  revealPath: (path: string) => ipcRenderer.invoke(IPC.revealPath, path) as Promise<void>,
  previewClean: (request: CleanPreviewRequest) =>
    ipcRenderer.invoke(IPC.cleanPreview, request) as Promise<CleanPreviewResult>,
  executeClean: (request: CleanExecuteRequest) =>
    ipcRenderer.invoke(IPC.cleanExecute, request) as Promise<CleanExecuteResult>,
  stopClean: (cleanId: string) => ipcRenderer.invoke(IPC.cleanStop, cleanId) as Promise<void>,
  getDevCleanup: (root: string) => ipcRenderer.invoke(IPC.devCleanupGet, root) as Promise<DevCleanupState>,
  setPin: (path: string, pinned: boolean) => ipcRenderer.invoke(IPC.pinsSet, path, pinned) as Promise<SetPinResult>,
  getStartup: () => ipcRenderer.invoke(IPC.startupList) as Promise<StartupListResult>,
  disableStartupEntry: (id: string) => ipcRenderer.invoke(IPC.startupDisable, id) as Promise<StartupToggleResult>,
  enableStartupEntry: (id: string) => ipcRenderer.invoke(IPC.startupEnable, id) as Promise<StartupToggleResult>,
  getSystemInfo: (force?: boolean) =>
    ipcRenderer.invoke(IPC.systemInfoGet, force === true) as Promise<SystemInfoStatic>,
  getSystemInfoLive: () => ipcRenderer.invoke(IPC.systemInfoLive) as Promise<SystemInfoLive>,
  relaunchElevated: () => ipcRenderer.invoke(IPC.relaunchElevated) as Promise<RelaunchOutcome>,
  listUninstallApps: (force?: boolean) =>
    ipcRenderer.invoke(IPC.uninstallList, force === true) as Promise<UninstallListResult>,
  previewUninstall: (appId: string, options?: UninstallPreviewOptions) =>
    ipcRenderer.invoke(IPC.uninstallPreview, appId, options ?? {}) as Promise<UninstallPreviewResult>,
  runUninstaller: (request: UninstallRunRequest) =>
    ipcRenderer.invoke(IPC.uninstallRun, request) as Promise<UninstallRunResult>,
  executeUninstall: (request: UninstallExecuteRequest) =>
    ipcRenderer.invoke(IPC.uninstallExecute, request) as Promise<UninstallExecuteResult>,
  skipUninstallWaiting: () => ipcRenderer.invoke(IPC.uninstallSkipWaiting) as Promise<void>,
  getUninstallLaunchHint: () => ipcRenderer.invoke(IPC.uninstallHint) as Promise<UninstallLaunchHint | null>,
  relaunchElevatedUninstall: (jobId: string) =>
    ipcRenderer.invoke(IPC.relaunchElevatedUninstall, jobId) as Promise<RelaunchOutcome>,
  getUpdateStatus: () => ipcRenderer.invoke(IPC.updatesGet) as Promise<UpdateStatus>,
  checkForUpdates: () => ipcRenderer.invoke(IPC.updatesCheck) as Promise<UpdateStatus>,
  installUpdate: () => ipcRenderer.invoke(IPC.updatesInstall) as Promise<void>,
  getHolding: () => ipcRenderer.invoke(IPC.holdingGet) as Promise<HoldingState>,
  undoHolding: (sessionId: string) => ipcRenderer.invoke(IPC.holdingUndo, sessionId) as Promise<HoldingUndoResult>,
  emptyHolding: (sessionId: string | null) =>
    ipcRenderer.invoke(IPC.holdingEmpty, sessionId) as Promise<HoldingEmptyResult>,
  setHoldingRetention: (days: number) => ipcRenderer.invoke(IPC.holdingRetentionSet, days) as Promise<HoldingState>,
  onUpdateEvent: (handler: (status: UpdateStatus) => void) => {
    const listener = (_event: unknown, payload: UpdateStatus) => handler(payload);
    ipcRenderer.on(IPC.updatesEvent, listener);
    return () => {
      ipcRenderer.removeListener(IPC.updatesEvent, listener);
    };
  },
  onUninstallEvent: (handler: (event: UninstallEvent) => void) => {
    const listener = (_event: unknown, payload: UninstallEvent) => handler(payload);
    ipcRenderer.on(IPC.uninstallEvent, listener);
    return () => {
      ipcRenderer.removeListener(IPC.uninstallEvent, listener);
    };
  },
  onStartupEvent: (handler: (event: StartupDetailsEvent) => void) => {
    const listener = (_event: unknown, payload: StartupDetailsEvent) => handler(payload);
    ipcRenderer.on(IPC.startupEvent, listener);
    return () => {
      ipcRenderer.removeListener(IPC.startupEvent, listener);
    };
  },
  onScanEvent: (handler: (event: ScanEvent) => void) => {
    const listener = (_event: unknown, payload: ScanEvent) => handler(payload);
    ipcRenderer.on(IPC.scanEvent, listener);
    return () => {
      ipcRenderer.removeListener(IPC.scanEvent, listener);
    };
  },
};

contextBridge.exposeInMainWorld('dust', api);
