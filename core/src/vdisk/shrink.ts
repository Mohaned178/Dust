import koffi from 'koffi';
import { closeSync, lstatSync, openSync } from 'node:fs';
import { extname } from 'node:path';
import { readVhdxMap } from './vhdx';
import type { VhdxMap } from './vhdx';

// Gives the free blocks of a virtual disk back to the drive, with the function Windows has for it. The files inside
// are neither read nor changed. Dust never closes the program that uses a disk: Windows refuses the disk instead.

const METAOPS = 0x0020_0000;
const VHDX_TYPE = 3;
const MICROSOFT_VENDOR = 'ec4a98ecf9a0e947901f71415a66345b';
const ERROR_ACCESS_DENIED = 5;
const ERROR_SHARING_VIOLATION = 32;
const ERROR_IO_PENDING = 997;
const ERROR_OPERATION_ABORTED = 995;
const FILE_ATTRIBUTE_SPARSE_FILE = 0x200;
const FILE_ATTRIBUTE_COMPRESSED = 0x800;
const FILE_ATTRIBUTE_ENCRYPTED = 0x4000;
const INVALID_ATTRIBUTES = 0xffff_ffff;
const OVERLAPPED_BYTES = 32;
const PROGRESS_BYTES = 24;
const POLL_MS = 200;

export type DiskRefusal =
  /** The program it belongs to has it open. */
  | 'in-use'
  /** Needs administrator rights. */
  | 'no-access'
  /** Another kind of disk, or one that Windows or its program shrinks in another way. */
  | 'unsupported'
  | 'gone';

export type DiskCheck = { ok: true; bytes: number; freeBytes: number } | { ok: false; reason: DiskRefusal };

export type ShrinkResult =
  | { ok: true; stopped: boolean; bytesBefore: number; bytesAfter: number }
  | { ok: false; reason: DiskRefusal | 'failed'; code: number | null };

interface DiskApi {
  open: (type: Buffer, path: string, access: number, flags: number, params: Buffer, handle: number[]) => number;
  compact: (handle: number, flags: number, params: Buffer, overlapped: unknown) => number;
  progress: (handle: number, overlapped: unknown, progress: Buffer) => number;
  cancel: (handle: number, overlapped: unknown) => boolean;
  close: (handle: number) => boolean;
  createEvent: (security: null, manual: boolean, initial: boolean, name: null) => number;
  attributes: (path: string) => number;
}

let cachedApi: DiskApi | null = null;

function loadApi(): DiskApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    const disk = koffi.load('virtdisk.dll');
    const kernel32 = koffi.load('kernel32.dll');
    cachedApi = {
      open: disk.func(
        'uint32 __stdcall OpenVirtualDisk(const void *type, const char16_t *path, uint32 access, uint32 flags, const void *params, _Out_ uintptr_t *handle)',
      ) as DiskApi['open'],
      compact: disk.func(
        'uint32 __stdcall CompactVirtualDisk(uintptr_t handle, uint32 flags, const void *params, void *overlapped)',
      ) as DiskApi['compact'],
      progress: disk.func(
        'uint32 __stdcall GetVirtualDiskOperationProgress(uintptr_t handle, void *overlapped, _Out_ void *progress)',
      ) as DiskApi['progress'],
      cancel: kernel32.func('bool __stdcall CancelIoEx(uintptr_t handle, void *overlapped)') as DiskApi['cancel'],
      close: kernel32.func('bool __stdcall CloseHandle(uintptr_t handle)') as DiskApi['close'],
      createEvent: kernel32.func(
        'uintptr_t __stdcall CreateEventW(void *security, bool manual, bool initial, void *name)',
      ) as DiskApi['createEvent'],
      attributes: kernel32.func('uint32 __stdcall GetFileAttributesW(const char16_t *path)') as DiskApi['attributes'],
    };
  } catch {
    return null;
  }
  return cachedApi;
}

/** Why Dust leaves this disk alone, or its map when Dust may shrink it. Changes nothing. */
function refusal(path: string, api: DiskApi): { reason: DiskRefusal } | { map: VhdxMap } {
  try {
    if (!lstatSync(path).isFile()) return { reason: 'unsupported' };
  } catch {
    return { reason: 'gone' };
  }
  if (extname(path).toLowerCase() !== '.vhdx') return { reason: 'unsupported' };
  const attributes = api.attributes(path);
  const special = FILE_ATTRIBUTE_SPARSE_FILE | FILE_ATTRIBUTE_COMPRESSED | FILE_ATTRIBUTE_ENCRYPTED;
  if (attributes === INVALID_ATTRIBUTES || (attributes & special) !== 0) return { reason: 'unsupported' };
  try {
    closeSync(openSync(path, 'r+'));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    return { reason: code === 'EBUSY' ? 'in-use' : code === 'ENOENT' ? 'gone' : 'no-access' };
  }
  const map = readVhdxMap(path);
  // Only a complete disk with nothing but Linux on it. The disk of a virtual machine can be one of a chain, and
  // changing one link there can make the others unreadable.
  if (map === null || !map.linux || !map.dynamic || map.hasParent || map.needsRepair) return { reason: 'unsupported' };
  return { map };
}

export function checkDisk(path: string): DiskCheck {
  const api = loadApi();
  if (api === null) return { ok: false, reason: 'unsupported' };
  const found = refusal(path, api);
  if ('reason' in found) return { ok: false, reason: found.reason };
  return { ok: true, bytes: found.map.fileBytes, freeBytes: found.map.freeBytes };
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function shrinkDisk(
  path: string,
  options: { signal?: AbortSignal; onProgress?: (fraction: number) => void } = {},
): Promise<ShrinkResult> {
  const api = loadApi();
  if (api === null) return { ok: false, reason: 'unsupported', code: null };
  const found = refusal(path, api);
  if ('reason' in found) return { ok: false, reason: found.reason, code: null };
  const before = found.map;

  const type = Buffer.alloc(20);
  type.writeUInt32LE(VHDX_TYPE, 0);
  Buffer.from(MICROSOFT_VENDOR, 'hex').copy(type, 4);
  const openParams = Buffer.alloc(8);
  openParams.writeUInt32LE(1, 0);
  openParams.writeUInt32LE(1, 4);
  const handles = [0];
  const opened = api.open(type, path, METAOPS, 0, openParams, handles);
  if (opened !== 0) {
    const reason =
      opened === ERROR_SHARING_VIOLATION ? 'in-use' : opened === ERROR_ACCESS_DENIED ? 'no-access' : 'failed';
    return { ok: false, reason, code: opened };
  }
  const handle = handles[0]!;
  const event = api.createEvent(null, true, false, null);
  // Windows writes to this until the work has ended, so it is not memory that JavaScript could move or free.
  const overlapped = koffi.alloc('uint8', OVERLAPPED_BYTES) as unknown;
  let code: number;
  try {
    koffi.encode(overlapped, 0, koffi.array('uint8', OVERLAPPED_BYTES), new Uint8Array(OVERLAPPED_BYTES));
    koffi.encode(overlapped, 24, 'uintptr_t', event);
    const params = Buffer.alloc(8);
    params.writeUInt32LE(1, 0);
    code = api.compact(handle, 0, params, overlapped);
    let asked = false;
    while (code === ERROR_IO_PENDING) {
      if (options.signal?.aborted === true && !asked) {
        asked = true;
        api.cancel(handle, overlapped);
      }
      await wait(POLL_MS);
      const progress = Buffer.alloc(PROGRESS_BYTES);
      const answer = api.progress(handle, overlapped, progress);
      code = answer === 0 ? progress.readUInt32LE(0) : answer;
      const total = Number(progress.readBigUInt64LE(16));
      if (answer === 0 && total > 0) options.onProgress?.(Math.min(Number(progress.readBigUInt64LE(8)) / total, 1));
    }
  } finally {
    api.close(handle);
    if (event !== 0) api.close(event);
    koffi.free(overlapped);
  }
  const stopped = code === ERROR_OPERATION_ABORTED;
  const after = readVhdxMap(path);
  if ((code !== 0 && !stopped) || after === null) return { ok: false, reason: 'failed', code };
  return { ok: true, stopped, bytesBefore: before.fileBytes, bytesAfter: after.fileBytes };
}
