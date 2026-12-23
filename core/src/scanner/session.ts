import { normalize, sep } from 'node:path';
import { AggregateTree } from '../model/tree';
import type { FolderRecord, Marker, NotableFile, ProgressUpdate } from '../model/types';
import { NodeFsEnumerator } from './enumerator';
import type { Enumerator } from './enumerator';
import { createExclusionPredicate } from './exclusions';
import type { ExclusionConfig } from './exclusions';
import { scanTree } from './scanner';
import { DEFAULT_POOL_LIMITS, defaultWorkerCount } from '../scan/limits';
import { createNodeWorkerTransport, createScanWorker } from '../scan/node-worker';
import type { MftWorkerEvent, MftWorkerInit } from '../scan/mft-worker';
import { ScanCoordinator } from '../scan/coordinator';
import { sourceNativeScannerPath } from '../scan/native-path';
import { replayNativeTree, startNativeScan, type NativeScan } from '../scan/native-scan';
import { volumeClusterSize } from '../system/cluster';

export interface PoolOptions {
  workers?: number;
  splitAfterEntries?: number;
  batchIntervalMs?: number;
  batchMaxItems?: number;
  workerPath?: URL | string;
  execArgv?: string[];
}

export interface SessionOptions {
  root: string;
  tree?: AggregateTree;
  enumerator?: Enumerator;
  exclusions?: ExclusionConfig;
  pool?: false | PoolOptions;
  clusterSize?: number;
  progressEvery?: number;
  onFolder?: (record: FolderRecord) => void;
  onMarker?: (marker: Marker) => void;
  onProgress?: (update: ProgressUpdate) => void;
  /**
   * Read the NTFS Master File Table directly when the root is a volume root
   * and the process may open the raw volume (administrator). Defaults to on;
   * any failure falls back to the directory walk before a folder is emitted.
   */
  mft?: boolean;
  /**
   * Use the Rust scanner (dust-scan.exe) when the MFT is not used. `exePath`
   * says where it is; without it only a build in the source tree is found.
   * Any failure falls back to the TypeScript walker before a folder is emitted.
   */
  native?: false | { exePath?: string };
}

export type ScanMethod = 'mft' | 'native' | 'walk';

export interface ScanResult {
  root: string;
  status: 'complete' | 'cancelled';
  tree: AggregateTree;
  startedAt: number;
  finishedAt: number;
  filesScanned: number;
  bytesSeen: number;
  errors: number;
  markers: Marker[];
  /** Large dumps, logs and temporary files, largest first. At most 5,000. */
  notableFiles: NotableFile[];
  method?: ScanMethod;
}

/** The scan root itself could not be listed, so there is no result to show. */
export class ScanUnreadableError extends Error {
  constructor(readonly root: string) {
    super(`${root} could not be read`);
    this.name = 'ScanUnreadableError';
  }
}

export class ScanSession {
  private readonly controller = new AbortController();
  private readonly abortFlag = new Int32Array(new SharedArrayBuffer(4));
  private coordinator: ScanCoordinator | null = null;
  private nativeScan: NativeScan | null = null;

  constructor(private readonly options: SessionOptions) {}

  cancel(): void {
    this.controller.abort();
    Atomics.store(this.abortFlag, 0, 1);
    this.nativeScan?.cancel();
    this.coordinator?.cancel();
  }

  async start(): Promise<ScanResult> {
    const startedAt = Date.now();
    const tree = this.options.tree ?? new AggregateTree();
    const isExcluded = createExclusionPredicate(this.options.exclusions);
    const root = normalizeRoot(this.options.root);
    const clusterSize = this.options.clusterSize ?? volumeClusterSize(root);

    if (this.options.pool === false || this.options.enumerator) {
      return this.startLegacy(startedAt, tree, isExcluded, root, clusterSize);
    }

    if (this.controller.signal.aborted) return cancelledResult(root, tree, startedAt);

    const pool = this.options.pool ?? {};
    if (this.mftEligible(root)) {
      const viaMft = await this.startMft(root, tree, pool, startedAt);
      if (viaMft) return viaMft;
      if (this.controller.signal.aborted) return { ...cancelledResult(root, tree, startedAt), method: 'walk' };
    }
    const nativePath = this.nativeScannerPath();
    if (nativePath !== null) {
      const viaNative = await this.startNative(nativePath, root, tree, pool, clusterSize, startedAt);
      if (viaNative) return viaNative;
      if (this.controller.signal.aborted) return { ...cancelledResult(root, tree, startedAt), method: 'walk' };
    }
    const limits = {
      splitAfterEntries: pool.splitAfterEntries ?? DEFAULT_POOL_LIMITS.splitAfterEntries,
      batchIntervalMs: pool.batchIntervalMs ?? DEFAULT_POOL_LIMITS.batchIntervalMs,
      batchMaxItems: pool.batchMaxItems ?? DEFAULT_POOL_LIMITS.batchMaxItems,
    };
    const abortFlag = this.abortFlag;

    const coordinator = new ScanCoordinator({
      root,
      workerCount: pool.workers ?? defaultWorkerCount(),
      limits,
      abortFlag,
      createTransport: (workerId) =>
        createNodeWorkerTransport(
          {
            workerId,
            root,
            exclusions: this.options.exclusions ?? {},
            limits,
            clusterSize,
            abortFlag: abortFlag.buffer,
          },
          { workerPath: pool.workerPath, execArgv: pool.execArgv },
        ),
      onFolder: (record) => {
        tree.addFolder(record);
        this.options.onFolder?.(record);
      },
      onMarker: this.options.onMarker,
      onProgress: this.options.onProgress,
    });
    this.coordinator = coordinator;

    const pooled = await coordinator.run();
    if (pooled.rootUnreadable && !this.controller.signal.aborted) throw new ScanUnreadableError(root);
    tree.addFolder(pooled.rootRecord);

    return {
      root,
      status: pooled.aborted ? 'cancelled' : 'complete',
      tree,
      startedAt,
      finishedAt: Date.now(),
      filesScanned: pooled.filesScanned,
      bytesSeen: pooled.bytesSeen,
      errors: pooled.errors,
      markers: pooled.markers,
      notableFiles: pooled.notableFiles,
      method: 'walk',
    };
  }

  private mftEligible(root: string): boolean {
    if (this.options.mft === false || process.platform !== 'win32') return false;
    if (process.env.DUST_SCAN_METHOD === 'walk') return false;
    return /^[a-zA-Z]:\\$/.test(root);
  }

  // Resolves null when the MFT is unavailable (not NTFS, not elevated, or an
  // unexpected layout). The worker posts nothing until it has fully
  // succeeded, so the caller can fall back to the walker with an untouched tree.
  private startMft(
    root: string,
    tree: AggregateTree,
    pool: PoolOptions,
    startedAt: number,
  ): Promise<ScanResult | null> {
    return new Promise<ScanResult | null>((resolve) => {
      const init: MftWorkerInit = {
        mode: 'mft',
        root,
        exclusions: this.options.exclusions ?? {},
        abortFlag: this.abortFlag.buffer as SharedArrayBuffer,
      };
      let worker: ReturnType<typeof createScanWorker>;
      try {
        worker = createScanWorker(init, { workerPath: pool.workerPath, execArgv: pool.execArgv });
      } catch {
        resolve(null);
        return;
      }
      const markers: Marker[] = [];
      let settled = false;
      const settle = (result: ScanResult | null): void => {
        if (settled) return;
        settled = true;
        void worker.terminate().catch(() => {});
        resolve(result);
      };
      worker.on('message', (event: MftWorkerEvent) => {
        if (settled) return;
        switch (event.type) {
          case 'mft-unavailable':
            settle(null);
            return;
          case 'mft-progress':
            this.options.onProgress?.({
              filesScanned: event.filesScanned,
              bytesSeen: event.bytesSeen,
              currentPath: root,
              dirsCompleted: 0,
              errors: event.errors,
            });
            return;
          case 'mft-batch':
            for (const record of event.folders) {
              tree.addFolder(record);
              this.options.onFolder?.(record);
            }
            for (const marker of event.markers) {
              markers.push(marker);
              this.options.onMarker?.(marker);
            }
            return;
          case 'mft-done':
            tree.addFolder(event.rootRecord);
            settle({
              root,
              status: event.aborted ? 'cancelled' : 'complete',
              tree,
              startedAt,
              finishedAt: Date.now(),
              filesScanned: event.filesScanned,
              bytesSeen: event.bytesSeen,
              errors: event.errors,
              markers,
              notableFiles: event.notableFiles,
              method: 'mft',
            });
            return;
        }
      });
      worker.on('error', () => settle(null));
      worker.on('exit', () => settle(null));
    });
  }

  private nativeScannerPath(): string | null {
    if (this.options.native === false || process.platform !== 'win32') return null;
    // Both variables ask for one particular TypeScript implementation.
    if (process.env.DUST_SCAN_METHOD === 'walk' || process.env.DUST_ENUMERATOR) return null;
    return this.options.native?.exePath ?? sourceNativeScannerPath();
  }

  // Resolves null when the native scanner is missing or fails. Nothing is
  // emitted until its whole output has been checked, so the caller can fall
  // back to the walker with an untouched tree.
  private async startNative(
    exePath: string,
    root: string,
    tree: AggregateTree,
    pool: PoolOptions,
    clusterSize: number,
    startedAt: number,
  ): Promise<ScanResult | null> {
    this.nativeScan = startNativeScan({
      exePath,
      root,
      exclusions: this.options.exclusions,
      clusterSize,
      threads: pool.workers ?? defaultWorkerCount(),
      onProgress: this.options.onProgress,
    });
    const output = await this.nativeScan.result;
    this.nativeScan = null;
    if (!output) return null;

    const markers: Marker[] = [];
    const cancelled = (): boolean => output.aborted || this.controller.signal.aborted;
    // The last regular update may be 200 ms old, and a short scan has none.
    if (!cancelled()) {
      this.options.onProgress?.({
        filesScanned: output.filesScanned,
        bytesSeen: output.bytesSeen,
        currentPath: root,
        dirsCompleted: output.folders,
        errors: output.errors,
      });
    }
    await replayNativeTree(output.tree, root, {
      onFolder: (record, isRoot) => {
        if (isRoot) {
          // A cancel while the folders were being handed over still counts.
          tree.addFolder(cancelled() ? { ...record, partial: true } : record);
          return;
        }
        tree.addFolder(record);
        this.options.onFolder?.(record);
      },
      onMarker: (marker) => {
        markers.push(marker);
        this.options.onMarker?.(marker);
      },
    });
    return {
      root,
      status: cancelled() ? 'cancelled' : 'complete',
      tree,
      startedAt,
      finishedAt: Date.now(),
      filesScanned: output.filesScanned,
      bytesSeen: output.bytesSeen,
      errors: output.errors,
      markers,
      notableFiles: output.notableFiles,
      method: 'native',
    };
  }

  private startLegacy(
    startedAt: number,
    tree: AggregateTree,
    isExcluded: (absPath: string) => boolean,
    root: string,
    clusterSize: number,
  ): ScanResult {
    const stats = scanTree({
      root,
      enumerator: this.options.enumerator ?? new NodeFsEnumerator(),
      isExcluded,
      clusterSize,
      progressEvery: this.options.progressEvery,
      signal: this.controller.signal,
      onFolder: (record) => {
        tree.addFolder(record);
        this.options.onFolder?.(record);
      },
      onMarker: (marker) => {
        this.options.onMarker?.(marker);
      },
      onProgress: (update) => {
        this.options.onProgress?.(update);
      },
    });

    if (stats.rootUnreadable && !stats.aborted && !this.controller.signal.aborted) {
      throw new ScanUnreadableError(root);
    }
    tree.addFolder(stats.rootRecord);

    return {
      root,
      status: stats.aborted ? 'cancelled' : 'complete',
      tree,
      startedAt,
      finishedAt: Date.now(),
      filesScanned: stats.filesScanned,
      bytesSeen: stats.bytesSeen,
      errors: stats.errors,
      markers: stats.markers,
      notableFiles: stats.notableFiles,
    };
  }
}

/** A scan that was cancelled before it read anything. */
function cancelledResult(root: string, tree: AggregateTree, startedAt: number): ScanResult {
  tree.addFolder({
    path: root,
    bytes: 0,
    allocatedBytes: 0,
    fileCount: 0,
    folderCount: 0,
    linkCount: 0,
    newestMtimeMs: 0,
    errorCount: 0,
    partial: true,
  });
  return {
    root,
    status: 'cancelled',
    tree,
    startedAt,
    finishedAt: Date.now(),
    filesScanned: 0,
    bytesSeen: 0,
    errors: 0,
    markers: [],
    notableFiles: [],
  };
}

export function normalizeRoot(input: string): string {
  const normalized = normalize(input);
  const trimmed = normalized.replace(/[\\/]+$/, '');
  if (trimmed.length === 0 || trimmed === normalized) return normalized;
  return trimmed.endsWith(':') ? trimmed + sep : trimmed;
}
