import { lstatSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import type { DuplicateFile, DuplicateProgress, DuplicateSearchRequest, DuplicateSearchResult } from './types';

export interface DuplicateWorkerInit {
  request: DuplicateSearchRequest;
  stop: SharedArrayBuffer;
}

export type DuplicateWorkerEvent =
  { type: 'progress'; progress: DuplicateProgress } | { type: 'done'; result: DuplicateSearchResult };

export interface DuplicateSearchOptions {
  workerPath: string | URL;
  execArgv?: string[];
  signal?: AbortSignal;
  onProgress?: (progress: DuplicateProgress) => void;
}

/** Looks for equal files in a worker thread. Reads only. Stopping resolves with what was finished by then. */
export function searchDuplicates(
  request: DuplicateSearchRequest,
  options: DuplicateSearchOptions,
): Promise<DuplicateSearchResult> {
  const { signal } = options;
  if (signal?.aborted) return Promise.resolve({ groups: [], files: 0, skipped: 0, stopped: true });
  return new Promise((resolve, reject) => {
    const init: DuplicateWorkerInit = { request, stop: new SharedArrayBuffer(4) };
    const worker = new Worker(options.workerPath, { workerData: init, execArgv: options.execArgv ?? [] });
    const stop = (): void => {
      Atomics.store(new Int32Array(init.stop), 0, 1);
    };
    const settle = (): void => signal?.removeEventListener('abort', stop);
    signal?.addEventListener('abort', stop, { once: true });
    worker.on('message', (event: DuplicateWorkerEvent) => {
      if (event.type === 'progress') {
        options.onProgress?.(event.progress);
        return;
      }
      settle();
      resolve(event.result);
    });
    worker.on('error', (error) => {
      settle();
      reject(error);
    });
    // Does nothing after a result.
    worker.on('exit', (code) => {
      settle();
      reject(new Error(`The search for duplicates ended without a result (exit code ${code})`));
    });
  });
}

/** Whether the file still is what was compared: a plain file with the same size and time. */
export function isUnchangedCopy(file: DuplicateFile, bytes: number): boolean {
  try {
    const stat = lstatSync(file.path);
    return stat.isFile() && stat.size === bytes && stat.mtimeMs === file.modifiedMs;
  } catch {
    return false;
  }
}
