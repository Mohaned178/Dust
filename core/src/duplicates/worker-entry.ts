import { parentPort, workerData } from 'node:worker_threads';
import { findDuplicates } from './find';
import type { DuplicateWorkerEvent, DuplicateWorkerInit } from './search';

const port = parentPort;
if (!port) throw new Error('worker-entry must run inside a worker thread');

const { request, stop } = workerData as DuplicateWorkerInit;
const flag = new Int32Array(stop);
const send = (event: DuplicateWorkerEvent): void => port.postMessage(event);

// The thread ends by itself after this. It is never terminated, which would be fatal while koffi loads.
void findDuplicates(request, {
  shouldStop: () => Atomics.load(flag, 0) === 1,
  onProgress: (progress) => send({ type: 'progress', progress }),
}).then((result) => send({ type: 'done', result }));
