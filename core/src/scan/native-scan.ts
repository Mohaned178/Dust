import { spawn, type ChildProcess } from 'node:child_process';
import { normalize, parse } from 'node:path';
import type { FolderRecord, Marker, NotableFile, ProgressUpdate } from '../model/types';
import { DEFAULT_EXCLUDED_NAMES } from '../scanner/exclusions';
import type { ExclusionConfig } from '../scanner/exclusions';

// Runs dust-scan.exe (core/native/scanner), which lists folders with much less
// memory than the worker pool. The binary format is described in its wire.rs.
//
// The program sends the folder tree only after it has read everything, and
// nothing reaches the caller until the whole output has arrived and been
// checked. So a scanner that is missing, blocked or crashes leaves the caller
// free to use the TypeScript walker with an untouched tree.

const HEADER_BYTES = 12;
const VERSION = 6;
const FRAME_HEADER_BYTES = 5;
const MAX_FRAME_BYTES = 1024 * 1024;
const FRAME_PROGRESS = 1;
const FRAME_TREE = 2;
const FRAME_END = 3;
const FRAME_NOTABLE = 4;
const END_FRAME_BYTES = 33;
const NOTABLE_FIXED_BYTES = 18;
const PROGRESS_FIXED_BYTES = 28;
const AREA_FIXED_BYTES = 10;
const OP_ENTER = 1;
const OP_LEAVE = 2;
// The operations that name a marker file in the folder just entered.
const FILE_MARKER_OPS: ReadonlyMap<number, Marker['kind']> = new Map([
  [3, 'package-json'],
  [4, 'cachedir-tag'],
  [5, 'cargo-toml'],
  [6, 'csproj'],
  [7, 'pom-xml'],
  [8, 'gradle-build'],
  [9, 'pyproject'],
]);
const LEAVE_BYTES = 41;

// The scanner reports every 200 ms, even while a drive does not answer.
const SILENCE_TICK_MS = 1_000;
const DEFAULT_SILENT_TICKS = 15;
// The scanner itself exits within 5 seconds of a cancel.
const CANCEL_TICKS = 8;

// How long replaying may hold the event loop before giving it back.
const REPLAY_SLICE_MS = 8;
const REPLAY_CHECK_EVERY = 64;

export interface NativeScanSummary {
  aborted: boolean;
  folders: number;
  filesScanned: number;
  bytesSeen: number;
  errors: number;
  notableFiles: NotableFile[];
}

export interface NativeScanOutput extends NativeScanSummary {
  /** Checked tree operations, ready for replayNativeTree. */
  tree: Buffer[];
}

/** Turns the scanner's output into checked frames. Accepts chunks split at any byte. */
export class NativeScanDecoder {
  private pending: Buffer = Buffer.alloc(0);
  private headerSeen = false;
  private depth = 0;
  private folders = 0;
  private markers = 0;
  private readonly tree: Buffer[] = [];
  private readonly notableFiles: NotableFile[] = [];
  private summary: NativeScanSummary | null = null;

  constructor(private readonly onProgress?: (update: ProgressUpdate) => void) {}

  /** Throws when the output is not what this version of Dust expects. */
  push(chunk: Buffer): void {
    let data = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
    if (!this.headerSeen) {
      if (data.length < HEADER_BYTES) {
        this.pending = data;
        return;
      }
      if (data.toString('latin1', 0, 8) !== 'DUSTSCAN') throw new Error('not a dust-scan output');
      const version = data.readUInt32LE(8);
      if (version !== VERSION) throw new Error(`unsupported dust-scan version ${version}`);
      this.headerSeen = true;
      data = data.subarray(HEADER_BYTES);
    }
    while (data.length >= FRAME_HEADER_BYTES) {
      const length = data.readUInt32LE(1);
      if (length > MAX_FRAME_BYTES) throw new Error(`dust-scan frame of ${length} bytes`);
      const end = FRAME_HEADER_BYTES + length;
      if (data.length < end) break;
      this.frame(data[0]!, data.subarray(FRAME_HEADER_BYTES, end));
      data = data.subarray(end);
    }
    this.pending = data;
  }

  /** The complete result, or null when the output ended early. */
  finish(): NativeScanOutput | null {
    if (!this.summary || this.pending.length > 0) return null;
    return { ...this.summary, tree: this.tree };
  }

  private readProgress(payload: Buffer): void {
    if (payload.length < PROGRESS_FIXED_BYTES) throw new Error('short dust-scan progress');
    const areas: Array<{ name: string; bytes: number }> = [];
    let at = PROGRESS_FIXED_BYTES;
    for (let left = payload.readUInt32LE(24); left > 0; left -= 1) {
      const start = at + AREA_FIXED_BYTES;
      const end = start <= payload.length ? start + payload.readUInt16LE(at + 8) * 2 : Number.POSITIVE_INFINITY;
      if (end > payload.length) throw new Error('short dust-scan progress');
      areas.push({ name: payload.toString('utf16le', start, end), bytes: payload.readDoubleLE(at) });
      at = end;
    }
    this.onProgress?.({
      filesScanned: payload.readDoubleLE(0),
      bytesSeen: payload.readDoubleLE(8),
      dirsCompleted: payload.readUInt32LE(16),
      errors: payload.readUInt32LE(20),
      areas,
      currentPath: payload.toString('utf16le', at),
    });
  }

  private frame(type: number, payload: Buffer): void {
    if (this.summary) throw new Error('dust-scan output continues after its end');
    switch (type) {
      case FRAME_PROGRESS:
        this.readProgress(payload);
        return;
      case FRAME_TREE:
        this.checkTree(payload);
        this.tree.push(payload);
        return;
      case FRAME_NOTABLE:
        this.readNotable(payload);
        return;
      case FRAME_END: {
        if (payload.length !== END_FRAME_BYTES) throw new Error('bad dust-scan end');
        const complete =
          this.depth === 0 &&
          this.folders > 0 &&
          payload.readUInt32LE(1) === this.folders &&
          payload.readUInt32LE(5) === this.markers &&
          payload.readUInt32LE(9) === this.notableFiles.length;
        if (!complete) throw new Error('dust-scan tree does not add up');
        this.summary = {
          aborted: payload[0] !== 0,
          folders: this.folders,
          filesScanned: payload.readDoubleLE(13),
          bytesSeen: payload.readDoubleLE(21),
          errors: payload.readUInt32LE(29),
          notableFiles: this.notableFiles,
        };
        return;
      }
      default:
        throw new Error(`unknown dust-scan frame ${type}`);
    }
  }

  private readNotable(payload: Buffer): void {
    let at = 0;
    while (at < payload.length) {
      const pathStart = at + NOTABLE_FIXED_BYTES;
      if (pathStart > payload.length) throw new Error('dust-scan file list is cut off');
      const end = pathStart + payload.readUInt16LE(at + 16) * 2;
      if (end > payload.length) throw new Error('dust-scan file list is cut off');
      this.notableFiles.push({
        path: payload.toString('utf16le', pathStart, end),
        size: payload.readDoubleLE(at),
        mtimeMs: payload.readDoubleLE(at + 8),
      });
      at = end;
    }
  }

  // Replaying must not be able to fail halfway, so the structure is checked here.
  private checkTree(ops: Buffer): void {
    let at = 0;
    while (at < ops.length) {
      const head = ops[at]!;
      const op = head & 15;
      if (op === OP_LEAVE) {
        if (this.depth === 0) throw new Error('dust-scan tree is not balanced');
        this.depth -= 1;
        at += LEAVE_BYTES;
      } else if (op === OP_ENTER || FILE_MARKER_OPS.has(op)) {
        if (this.depth === 0 && (op !== OP_ENTER || this.folders > 0)) {
          throw new Error('dust-scan tree has more than one root');
        }
        if (at + 3 > ops.length) throw new Error('dust-scan tree operation is cut off');
        at += 3 + ops.readUInt16LE(at + 1) * (head & 16 ? 2 : 1);
        if (op === OP_ENTER) {
          this.depth += 1;
          this.folders += 1;
          if (head & 32) this.markers += 1;
          if (head & 64) this.markers += 1;
          if (head & 128) this.markers += 1;
        } else {
          this.markers += 1;
        }
      } else {
        throw new Error(`unknown dust-scan tree operation ${op}`);
      }
    }
    if (at !== ops.length) throw new Error('dust-scan tree operation is cut off');
  }
}

export interface ReplayHandlers {
  /** Every folder, children before their parent. The scan root comes last. */
  onFolder: (record: FolderRecord, isRoot: boolean) => void;
  onMarker: (marker: Marker) => void;
}

/** Hands the folders over in short slices, so a window using this thread keeps responding. */
export async function replayNativeTree(tree: Buffer[], root: string, handlers: ReplayHandlers): Promise<void> {
  const paths: string[] = [];
  let sliceStart = performance.now();
  let untilCheck = REPLAY_CHECK_EVERY;

  for (let index = 0; index < tree.length; index += 1) {
    const ops = tree[index]!;
    let at = 0;
    while (at < ops.length) {
      const head = ops[at]!;
      if ((head & 15) === OP_LEAVE) {
        handlers.onFolder(
          {
            path: paths.pop()!,
            bytes: ops.readDoubleLE(at + 1),
            allocatedBytes: ops.readDoubleLE(at + 9),
            fileCount: ops.readUInt32LE(at + 25),
            folderCount: ops.readUInt32LE(at + 29),
            linkCount: ops.readUInt32LE(at + 33),
            newestMtimeMs: ops.readDoubleLE(at + 17),
            errorCount: ops.readUInt32LE(at + 37),
            partial: (head & 16) !== 0,
          },
          paths.length === 0,
        );
        at += LEAVE_BYTES;
      } else {
        const start = at + 3;
        const wide = (head & 16) !== 0;
        at = start + ops.readUInt16LE(at + 1) * (wide ? 2 : 1);
        const name = ops.toString(wide ? 'utf16le' : 'latin1', start, at);
        const path = paths.length === 0 ? root : childPath(paths[paths.length - 1]!, name);
        const marker = FILE_MARKER_OPS.get(head & 15);
        if (marker) {
          handlers.onMarker({ kind: marker, path });
        } else {
          if (head & 32) handlers.onMarker({ kind: 'node-modules', path });
          if (head & 64) handlers.onMarker({ kind: 'git-dir', path });
          if (head & 128) handlers.onMarker({ kind: 'managed-folder', path });
          paths.push(path);
        }
      }

      untilCheck -= 1;
      if (untilCheck === 0) {
        untilCheck = REPLAY_CHECK_EVERY;
        if (performance.now() - sliceStart >= REPLAY_SLICE_MS) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          sliceStart = performance.now();
        }
      }
    }
  }
}

function childPath(parent: string, name: string): string {
  return parent.endsWith('\\') ? parent + name : `${parent}\\${name}`;
}

export interface NativeScanOptions {
  exePath: string;
  root: string;
  exclusions?: ExclusionConfig;
  clusterSize: number;
  threads: number;
  onProgress?: (update: ProgressUpdate) => void;
  /** Seconds without any output before the scanner counts as stuck. */
  silentSeconds?: number;
  /** Extra arguments before the scanner's own, for tests that stand in a script for it. */
  leadingArgs?: string[];
}

export interface NativeScan {
  /** The checked output, or null when the scanner cannot be used or did not finish properly. */
  result: Promise<NativeScanOutput | null>;
  /** Stops early; the result then holds what was read so far. */
  cancel(): void;
}

export function startNativeScan(options: NativeScanOptions): NativeScan {
  let child: ChildProcess;
  try {
    child = spawn(
      options.exePath,
      [
        ...(options.leadingArgs ?? []),
        '--threads',
        String(options.threads),
        '--cluster-size',
        String(options.clusterSize),
      ],
      { windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'] },
    );
  } catch {
    return { result: Promise.resolve(null), cancel: () => {} };
  }

  let cancelled = false;
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const decoder = new NativeScanDecoder((update) => {
    if (!cancelled) options.onProgress?.(update);
  });

  const result = new Promise<NativeScanOutput | null>((resolve) => {
    let failed = false;
    let quietTicks = 0;
    let cancelTicks = 0;
    const settle = (output: NativeScanOutput | null): void => {
      clearInterval(watchdog);
      resolve(output);
    };
    const fail = (): void => {
      failed = true;
      child.kill();
      settle(null);
    };
    // Counts ticks instead of comparing clock times, so waking the PC from
    // sleep does not look like a scanner that stopped responding.
    watchdog = setInterval(() => {
      quietTicks += 1;
      if (cancelled) cancelTicks += 1;
      if (quietTicks >= (options.silentSeconds ?? DEFAULT_SILENT_TICKS) || cancelTicks >= CANCEL_TICKS) fail();
    }, SILENCE_TICK_MS);

    child.on('error', fail);
    child.stdin?.on('error', () => {});
    child.stdout?.on('error', () => {});
    child.stdout?.on('data', (chunk: Buffer) => {
      quietTicks = 0;
      if (failed) return;
      try {
        decoder.push(chunk);
      } catch {
        fail();
      }
    });
    child.on('close', (code) => {
      if (!failed) settle(code === 0 ? decoder.finish() : null);
    });
    child.stdin?.write(encodeRequest(options.root, options.exclusions));
  });

  return {
    result,
    cancel: () => {
      if (cancelled) return;
      cancelled = true;
      child.stdin?.end();
    },
  };
}

function encodeRequest(root: string, exclusions: ExclusionConfig = {}): Buffer {
  const names = [...DEFAULT_EXCLUDED_NAMES, ...(exclusions.names ?? []).map((name) => name.toLowerCase())];
  const paths = (exclusions.paths ?? []).map(normalizeExcludedPath);
  return Buffer.concat([
    Buffer.from('DUSTREQ1', 'latin1'),
    encodeText(root),
    encodeUInt32(names.length),
    ...names.map(encodeText),
    encodeUInt32(paths.length),
    ...paths.map(encodeText),
  ]);
}

// Same result as normalizeConfiguredPath in src/scanner/exclusions.ts.
function normalizeExcludedPath(path: string): string {
  const normalized = normalize(path).toLowerCase();
  return normalized === parse(normalized).root ? normalized : normalized.replace(/\\+$/, '');
}

function encodeText(text: string): Buffer {
  return Buffer.concat([encodeUInt32(text.length), Buffer.from(text, 'utf16le')]);
}

function encodeUInt32(value: number): Buffer {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(value);
  return out;
}
