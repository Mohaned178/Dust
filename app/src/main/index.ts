import {
  HOLDING_DIR_NAME,
  HoldingStore,
  backupDirFor,
  defaultRuleEnv,
  createWindowsStartupStore,
  currentUserSid,
  isProcessElevated,
  journalPathFor,
  launchProgram,
  machineFolders,
  prepareNativeCalls,
  pruneRegistryBackups,
  systemDriveRoot,
} from '@dust/core';
import { BrowserWindow, app, ipcMain, nativeImage, session, shell } from 'electron';
import { autoUpdater } from 'electron-updater';
import { appendFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  EXIT_OTHER_ACCOUNT,
  elevationAckPath,
  hasElevatedFlag,
  isSameAccount,
  relaunchAsAdministrator,
  takeLockWithin,
} from './elevation';
import { runElevatedHelper } from './elevated/helper';
import { hasTaskArgument } from './elevated/protocol';
import { createElevatedTasks } from './elevated/tasks';
import type { IpcRegistrar } from './ipc';
import { registerIpcHandlers, setTimingLogPath } from './ipc';
import { readAppIconDataUrl } from './app-icon';
import type { EngineHost } from './host/engine-host';
import { createEngineHost } from './host/engine-host';
import { createHoldingService } from './host/holding-host';
import { createWindowsCleanup } from './host/windows-cleanup';
import { reportSamples } from './host/instrument';
import { createFilePublisherLoader, createStartupService } from './host/startup';
import { resolveDuplicatesWorkerPath, resolveWorkerPath } from './paths';
import { VolumeSnapshotStore } from './host/volume-store';
import { hardenWebContents, installSessionSecurity } from './security';
import {
  PENDING_UNINSTALL_PREFIX,
  clearPendingUninstall,
  parsePendingUninstallArg,
  pendingUninstallPath,
  readPendingUninstall,
  writePendingUninstall,
} from './uninstall-launch';
import type { PendingUninstallJob } from './uninstall-launch';
import type { RelaunchOutcome, UninstallLaunchHint } from '../shared/ipc';
import { IPC } from '../shared/ipc';
import { createUpdateService } from './updater';
import type { UpdaterAdapter } from './updater';

// Window chrome for the light Fluent look. Values mirror --canvas and --ink in renderer tokens.css.
const WINDOW = {
  width: 1200,
  height: 800,
  minWidth: 960,
  minHeight: 640,
  backgroundColor: '#F7F9FC',
  titleBarStyle: 'hidden',
  titleBarOverlay: { color: '#F7F9FC', symbolColor: '#1B1B1F', height: 40 },
} as const;

function createMainWindow(backgroundThrottling: boolean): BrowserWindow {
  return new BrowserWindow({
    ...WINDOW,
    title: 'Dust',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling,
    },
  });
}

async function loadRenderer(window: BrowserWindow): Promise<void> {
  const devServer = process.env.DUST_DEV_SERVER_URL;
  if (devServer) {
    await window.loadURL(devServer);
  } else {
    await window.loadFile(join(__dirname, '..', 'renderer', 'index.html'));
  }
}

async function runBench(host: EngineHost, rawRoot: string): Promise<void> {
  const root = rawRoot.replace(/\//g, '\\');
  const reportPath = process.env.DUST_BENCH_REPORT ?? join(app.getPath('userData'), 'bench-report.json');
  let startedAt = 0;
  let finalizingAt = 0;
  let finishedAt = 0;
  let failedMessage: string | null = null;
  let scanStats: { files: number; bytes: number; projects: number; reclaimableBytes: number } | null = null;
  const done = new Promise<void>((resolve) => {
    const off = host.onEvent((event) => {
      if (event.type === 'started') startedAt = Date.now();
      if (event.type === 'finalizing') finalizingAt = Date.now();
      if (event.type === 'failed') failedMessage = event.message;
      if (event.type === 'finished') {
        scanStats = {
          files: event.filesScanned,
          bytes: event.bytesSeen,
          projects: event.projects,
          reclaimableBytes: event.reclaimableBytes,
        };
      }
      if (event.type === 'finished' || event.type === 'failed') {
        finishedAt = Date.now();
        off();
        resolve();
      }
    });
  });

  const started = await host.startAnalyze(root);
  if (!started.ok) {
    const report = { root, ok: false, result: started, samples: reportSamples() };
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));
    app.quit();
    return;
  }

  const timeout = setTimeout(
    () => {
      const report = { root, ok: false, reason: 'bench-timeout', samples: reportSamples() };
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(JSON.stringify(report, null, 2));
      app.quit();
    },
    20 * 60 * 1000,
  );

  await done;
  clearTimeout(timeout);
  const report = {
    root,
    mode: 'analyze',
    ok: failedMessage === null,
    failedMessage,
    scanMs: finalizingAt - startedAt,
    finalizeMs: finishedAt - finalizingAt,
    totalMs: finishedAt - startedAt,
    scanStats,
    memory: {
      rssMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
      heapUsedMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
    },
    samples: reportSamples(),
  };
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  app.quit();
}

function describeError(error: unknown): string {
  if (error instanceof Error) return String(error);
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

function logMainError(userDataDir: string, scope: string, error: unknown): void {
  try {
    appendFileSync(
      join(userDataDir, 'error.log'),
      `${new Date().toISOString()} [${scope}] ${describeError(error)}\n${error instanceof Error ? (error.stack ?? '') : ''}\n`,
      'utf8',
    );
  } catch {
    /* logging must never break the app */
  }
}

function installCrashLogging(userDataDir: string): void {
  process.on('uncaughtException', (error) => {
    logMainError(userDataDir, 'uncaughtException', error);
    app.quit();
  });
  process.on('unhandledRejection', (reason) => {
    logMainError(userDataDir, 'unhandledRejection', reason);
  });
  app.on('render-process-gone', (_event, _contents, details) => {
    logMainError(userDataDir, 'render-process-gone', details);
  });
  app.on('child-process-gone', (_event, details) => {
    logMainError(userDataDir, 'child-process-gone', details);
  });
}

function startDust(): void {
  // For development only. In an installed Dust, a changed environment variable must not decide which page is shown.
  if (app.isPackaged) delete process.env.DUST_DEV_SERVER_URL;
  const elevated = isProcessElevated();
  // An elevated Dust shares the userData folder with the normal one, so cache folders created by one are unreadable to
  // the other ("Unable to move the cache: Access is denied"). Give it its own session data.
  if (elevated) app.setPath('sessionData', join(app.getPath('userData'), 'elevated-session'));

  void app
    .whenReady()
    .then(async () => {
      app.setAppUserModelId('com.mohaned178.dust');
      const benchRoot = app.isPackaged ? undefined : process.env.DUST_BENCH_ROOT;
      if (benchRoot) {
        app.setPath('userData', join(tmpdir(), 'dust-bench-userdata'));
      }
      const userDataDir = app.getPath('userData');
      installCrashLogging(userDataDir);
      installSessionSecurity(session.defaultSession, {
        dev: process.env.DUST_DEV_SERVER_URL !== undefined,
      });
      const singleInstance = benchRoot === undefined;
      const relaunched = hasElevatedFlag(process.argv);
      if (singleInstance && !(await takeLockWithin(() => app.requestSingleInstanceLock(), relaunched ? 10_000 : 0))) {
        app.quit();
        return;
      }
      const ackPath = elevationAckPath(userDataDir);
      // Only when the user asks for it. After anything but 'started' this window goes on as before.
      let relaunching = false;
      const relaunchElevated = async (extra: string[] = []): Promise<RelaunchOutcome> => {
        if (elevated || relaunching) return 'failed';
        relaunching = true;
        try {
          const outcome = await relaunchAsAdministrator({
            sid: currentUserSid(),
            packaged: app.isPackaged,
            execPath: process.execPath,
            appPath: app.getAppPath(),
            directory: windowsDir,
            extra,
            owner: window.isDestroyed() ? undefined : window.getNativeWindowHandle(),
            launch: launchProgram,
            clearAck: () => rmSync(ackPath, { force: true }),
            ackExists: () => existsSync(ackPath),
            releaseLock: () => app.releaseSingleInstanceLock(),
            takeLock: () => app.requestSingleInstanceLock(),
          });
          if (outcome === 'started') setImmediate(() => app.quit());
          return outcome;
        } catch (error) {
          logMainError(userDataDir, 'relaunch', error);
          app.requestSingleInstanceLock();
          return 'failed';
        } finally {
          relaunching = false;
        }
      };
      const windowsDir = machineFolders()?.windowsDir ?? dirname(process.execPath);
      const elevatedTasks = createElevatedTasks({
        execPath: process.execPath,
        baseArgs: app.isPackaged ? [] : [app.getAppPath()],
        directory: windowsDir,
        ownerWindow: () => (window.isDestroyed() ? undefined : window.getNativeWindowHandle()),
      });
      const store = new VolumeSnapshotStore(userDataDir, systemDriveRoot(defaultRuleEnv()) ?? 'C:\\');
      const backupDir = backupDirFor(userDataDir);
      pruneRegistryBackups(backupDir);
      const holdingStore = new HoldingStore({
        manifestDir: join(userDataDir, 'holding'),
        systemHoldingRoot: process.env.LOCALAPPDATA
          ? join(process.env.LOCALAPPDATA, 'Dust', HOLDING_DIR_NAME)
          : join(userDataDir, HOLDING_DIR_NAME),
      });
      const holding = createHoldingService({
        store: holdingStore,
        preferences: store,
        onError: (scope, error) => logMainError(userDataDir, scope, error),
      });
      if (process.env.DUST_TIMING === '1') {
        setTimingLogPath(join(userDataDir, 'perf.log'));
      }
      const startupStore = createWindowsStartupStore({
        env: process.env,
        windowsDir: process.env.SystemRoot,
        resolveShortcut: async (shortcutPath) => {
          try {
            const details = shell.readShortcutLink(shortcutPath);
            return { target: details.target, args: details.args ?? '' };
          } catch {
            return null;
          }
        },
      });
      const startup = createStartupService({
        store: startupStore,
        machineToggle: elevated ? undefined : elevatedTasks.toggleStartup,
        loadPublisher: createFilePublisherLoader(),
        loadIcon: async (executablePath) => {
          try {
            const icon = await app.getFileIcon(executablePath, { size: 'small' });
            return icon.isEmpty() ? null : icon.toDataURL();
          } catch {
            return null;
          }
        },
      });
      const dustInstallPath = app.isPackaged ? dirname(process.execPath) : dirname(app.getAppPath());
      const uninstallPendingPath = pendingUninstallPath(userDataDir);
      const uninstallArgId = parsePendingUninstallArg(process.argv);
      const pendingJob = uninstallArgId === null ? null : readPendingUninstall(uninstallPendingPath);
      const validPendingJob = pendingJob !== null && pendingJob.jobId === uninstallArgId ? pendingJob : null;
      let uninstallLaunchHint: UninstallLaunchHint | null = null;
      if (uninstallArgId !== null || existsSync(uninstallPendingPath)) {
        clearPendingUninstall(uninstallPendingPath);
        uninstallLaunchHint =
          validPendingJob !== null
            ? { open: true, appId: validPendingJob.appId, notice: null, stalePending: false, runningJobId: null }
            : { open: true, appId: null, notice: null, stalePending: true, runningJobId: null };
      }
      const host = createEngineHost({
        store,
        streamLiveRows: false,
        workerPath: resolveWorkerPath(__dirname),
        duplicatesWorkerPath: resolveDuplicatesWorkerPath(__dirname),
        dataDir: userDataDir,
        nativeScannerPath: app.isPackaged
          ? join(process.resourcesPath, 'native', 'dust-scan.exe')
          : join(app.getAppPath(), '..', 'core', 'native', 'bin', `win32-${process.arch}`, 'dust-scan.exe'),
        volumesCacheFile: join(userDataDir, 'volumes-cache.json'),
        installedAppsCacheFile: join(userDataDir, 'installed-apps-cache.json'),
        systemHardwareCacheFile: join(userDataDir, 'system-hardware-cache.json'),
        prewarmAfterFirstDashboard: benchRoot === undefined,
        holding: holdingStore,
        startup,
        elevated,
        cleanMachineItems: elevated ? undefined : elevatedTasks.cleanMachineItems,
        dustInstallPath,
        uninstallDeps: {
          store,
          holding: holdingStore,
          journalPath: journalPathFor(userDataDir),
          backupDir,
          elevated,
          systemRoot: process.env.SystemRoot,
          dustInstallPath,
          records: () => startup.records(),
          startupActions: {
            disable: async (id) => (await startup.disable(id)).ok,
            purgeEnvelope: async (id) => (await startup.removeBackup(id)).ok,
          },
          loadIcon: async (iconPath) =>
            readAppIconDataUrl(iconPath, {
              exists: existsSync,
              fileIcon: async (target) => app.getFileIcon(target, { size: 'normal' }),
              imageFromPath: (target) => nativeImage.createFromPath(target),
            }),
        },
      });
      const window = createMainWindow(benchRoot === undefined);
      // The taskbar button shows the same progress as the window, also while Dust is minimised.
      host.onEvent((event) => {
        if (window.isDestroyed()) return;
        if (event.type === 'started') window.setProgressBar(2);
        else if (event.type === 'clean-progress') {
          const { bytes, plannedBytes } = event.progress;
          window.setProgressBar(plannedBytes > 0 ? Math.min(bytes / plannedBytes, 0.99) : 2);
        } else if (event.type === 'finished' || event.type === 'failed' || event.type === 'clean-ended') {
          window.setProgressBar(-1);
        }
      });
      const updates = createUpdateService({
        updater: autoUpdater as unknown as UpdaterAdapter,
        isPackaged: app.isPackaged,
        onStatus: (status) => {
          if (!window.webContents.isDestroyed()) window.webContents.send(IPC.updatesEvent, status);
        },
      });

      const registrar: IpcRegistrar = {
        handle: (channel, listener) => {
          ipcMain.handle(channel, (event, ...args) => listener(event, ...args));
        },
      };
      registerIpcHandlers(
        registrar,
        host,
        {
          send: (channel, payload) => {
            if (!window.webContents.isDestroyed()) window.webContents.send(channel, payload);
          },
        },
        {
          revealPath: async (path) => {
            shell.showItemInFolder(path);
          },
          relaunchElevated: () => relaunchElevated(),
          relaunchElevatedUninstall: async (jobId: string) => {
            const handoff = host.elevatedUninstallHandoff(jobId);
            if (handoff === null) return 'failed';
            const pending: PendingUninstallJob = {
              v: 2,
              jobId: handoff.jobId,
              appId: handoff.appId,
              createdAt: Date.now(),
            };
            if (!writePendingUninstall(uninstallPendingPath, pending)) return 'failed';
            const outcome = await relaunchElevated([`${PENDING_UNINSTALL_PREFIX}${jobId}`]);
            if (outcome !== 'started') clearPendingUninstall(uninstallPendingPath);
            return outcome;
          },
        },
        () => uninstallLaunchHint,
        updates,
        holding,
        createWindowsCleanup({ windowsDir, clean: elevatedTasks.cleanWindows }),
      );
      // Settle a move interrupted by a crash and free expired holding sessions, after the window is up so a large
      // purge never delays the first paint.
      if (benchRoot === undefined) setTimeout(() => void holding.maintain(), 5_000);

      app.on('second-instance', () => {
        if (window.isDestroyed()) return;
        if (window.isMinimized()) window.restore();
        window.show();
        window.focus();
      });
      // 'ready-to-show' waits for a first paint and can be starved on some GPUs/sessions, which left the window
      // hidden forever. Never let the app sit invisible: show on load, or after a short timeout at the latest.
      const showWindow = (): void => {
        if (!window.isDestroyed() && !window.isVisible()) window.show();
      };
      window.once('ready-to-show', showWindow);
      window.webContents.once('did-finish-load', showWindow);
      const showTimer = setTimeout(showWindow, 5000);
      window.once('closed', () => clearTimeout(showTimer));
      app.on('before-quit', () => {
        updates.dispose();
        host.dispose();
      });
      await loadRenderer(window);
      updates.start();
      hardenWebContents(window.webContents, {
        appUrl: window.webContents.getURL(),
        devServerUrl: process.env.DUST_DEV_SERVER_URL,
      });
      if (relaunched) {
        try {
          writeFileSync(ackPath, `${Date.now()}`, 'utf8');
        } catch {
          /* the other copy notices that this one keeps running with the lock */
        }
      }
      if (benchRoot) await runBench(host, benchRoot);
    })
    .catch((error: unknown) => {
      console.error('Dust failed to start', error);
      logMainError(app.getPath('userData'), 'startup', error);
      app.quit();
    });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
}

// Must come before anything else uses Windows directly.
prepareNativeCalls();
if (hasTaskArgument(process.argv)) {
  // The administrator helper: one task, no window, no lock, nothing of the user's data folder.
  runElevatedHelper(process.argv);
} else if (hasElevatedFlag(process.argv) && !isSameAccount(process.argv, currentUserSid())) {
  // Rights from another Windows account. The window that asked is still open and tells the user.
  app.exit(EXIT_OTHER_ACCOUNT);
} else {
  startDust();
}
