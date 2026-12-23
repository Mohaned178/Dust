import koffi from 'koffi';
import { showCloudTags } from '../system/cloud-tags';

// File calls for the contained remover, straight from ntdll. They differ from the path functions of Node in one way
// that matters: a name is opened relative to a folder that is already open, and a link is never followed.
//
// Constants and layouts: OBJECT_ATTRIBUTES (ntdef.h), NtCreateFile and NtQueryDirectoryFile (ntifs.h),
// FILE_*_INFORMATION (wdm.h, ntddk.h), option values in [MS-SMB2] 2.2.13 and status values in [MS-ERREF] 2.3.1.

const DELETE = 0x0001_0000;
const SYNCHRONIZE = 0x0010_0000;
const FILE_READ_ATTRIBUTES = 0x80;
const FILE_LIST_DIRECTORY = 0x1;

const FILE_SHARE_ALL = 0x7;
const FILE_OPEN = 1;
const FILE_SYNCHRONOUS_IO_NONALERT = 0x20;
/** Answer at once when another program holds an oplock, instead of waiting for as long as that program likes. */
const FILE_COMPLETE_IF_OPLOCKED = 0x100;
/** Open a link itself instead of what it points to. */
const FILE_OPEN_REPARSE_POINT = 0x0020_0000;

const OBJ_CASE_INSENSITIVE = 0x40;
/** Fail when any part of the name is a link. */
const OBJ_DONT_REPARSE = 0x1000;

const FILE_DIRECTORY_INFORMATION = 1;
const FILE_BASIC_INFORMATION = 4;
const FILE_STANDARD_INFORMATION = 5;
const FILE_INTERNAL_INFORMATION = 6;
const FILE_DISPOSITION_INFORMATION = 13;
const FILE_DISPOSITION_INFORMATION_EX = 64;

/** Delete, take the name away at once, refuse a running program, and allow read-only files. */
const DISPOSITION_FLAGS = 0x1 | 0x2 | 0x4 | 0x10;

const FILE_ATTRIBUTE_DIRECTORY = 0x10;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;

const STATUS_SUCCESS = 0;
const STATUS_NO_MORE_FILES = 0x8000_0006;
const STATUS_NO_SUCH_FILE = 0xc000_000f;
const FIRST_FAILURE = 0x8000_0000;

/** File systems and older versions of Windows without the newer way to delete. */
const NO_NEW_DISPOSITION = new Set([
  0xc000_0002, // STATUS_NOT_IMPLEMENTED
  0xc000_0003, // STATUS_INVALID_INFO_CLASS
  0xc000_000d, // STATUS_INVALID_PARAMETER
  0xc000_0010, // STATUS_INVALID_DEVICE_REQUEST
  0xc000_00bb, // STATUS_NOT_SUPPORTED
]);

/** The names Node gives to the same problems, so results read the same whichever way an item was deleted. */
const STATUS_CODES = new Map([
  [0x0000_0108, 'EBUSY'], // STATUS_OPLOCK_BREAK_IN_PROGRESS
  [STATUS_NO_SUCH_FILE, 'ENOENT'],
  [0xc000_0034, 'ENOENT'], // STATUS_OBJECT_NAME_NOT_FOUND
  [0xc000_003a, 'ENOENT'], // STATUS_OBJECT_PATH_NOT_FOUND
  [0xc000_0043, 'EBUSY'], // STATUS_SHARING_VIOLATION
  [0xc000_0022, 'EPERM'], // STATUS_ACCESS_DENIED
  [0xc000_0056, 'EPERM'], // STATUS_DELETE_PENDING
  [0xc000_0121, 'EPERM'], // STATUS_CANNOT_DELETE
  [0xc000_0101, 'ENOTEMPTY'], // STATUS_DIRECTORY_NOT_EMPTY
  [0xc000_0103, 'ENOTDIR'], // STATUS_NOT_A_DIRECTORY
  [0xc000_050b, 'ELINK'], // STATUS_REPARSE_POINT_ENCOUNTERED
]);

const FILETIME_UNIX_EPOCH = 116_444_736_000_000_000n;
const LIST_BUFFER_BYTES = 64 * 1024;

export type NtHandle = number;

/** The system calls themselves. Every one returns an NTSTATUS. */
export interface NtCalls {
  create: (
    handle: number[],
    access: number,
    root: NtHandle,
    name: Buffer,
    attributes: number,
    options: number,
  ) => number;
  query: (handle: NtHandle, data: Buffer, infoClass: number) => number;
  /** `written` receives the number of bytes put in `data`. */
  list: (handle: NtHandle, data: Buffer, infoClass: number, restart: boolean, written: number[]) => number;
  set: (handle: NtHandle, data: Buffer, infoClass: number) => number;
  close: (handle: NtHandle) => number;
}

export class NtFileError extends Error {
  readonly code: string;

  constructor(call: string, status: number) {
    const hex = status.toString(16).toUpperCase().padStart(8, '0');
    super(`${call} failed (0x${hex})`);
    this.name = 'NtFileError';
    this.code = STATUS_CODES.get(status) ?? `NT-${hex}`;
  }
}

/** What Windows says about an open file or folder. */
export interface NtFileInfo {
  directory: boolean;
  /** Any reparse point, also kinds that Node does not call a link. */
  link: boolean;
  size: number;
  links: number;
  /** Tells the hard links of one file apart from other files; null when the file has one name. */
  id: string | null;
  mtimeMs: number;
  birthtimeMs: number;
  ctimeMs: number;
}

export interface NtDirEntry {
  name: string;
  directory: boolean;
  /** Has the reparse attribute. */
  link: boolean;
}

export interface OpenRights {
  list?: boolean;
  remove?: boolean;
}

let cachedCalls: NtCalls | null = null;

/** Null when the system calls cannot be used. */
export function loadNtCalls(): NtCalls | null {
  if (process.platform !== 'win32') return null;
  if (cachedCalls) return cachedCalls;
  showCloudTags();
  try {
    const ntdll = koffi.load('ntdll.dll');
    const unicodeString = koffi.struct({ Length: 'uint16', MaximumLength: 'uint16', Buffer: 'void *' });
    const objectAttributes = koffi.struct({
      Length: 'uint32',
      RootDirectory: 'uintptr_t',
      ObjectName: koffi.pointer(unicodeString),
      Attributes: 'uint32',
      SecurityDescriptor: 'void *',
      SecurityQualityOfService: 'void *',
    });
    const statusBlock = koffi.struct({ Status: 'uintptr_t', Information: 'uintptr_t' });
    const statusOut = koffi.out(koffi.pointer(statusBlock));
    const create = ntdll.func('__stdcall', 'NtCreateFile', 'uint32', [
      koffi.out(koffi.pointer('uintptr_t')),
      'uint32',
      koffi.pointer(objectAttributes),
      statusOut,
      'void *',
      'uint32',
      'uint32',
      'uint32',
      'uint32',
      'void *',
      'uint32',
    ]);
    const query = ntdll.func('__stdcall', 'NtQueryInformationFile', 'uint32', [
      'uintptr_t',
      statusOut,
      'void *',
      'uint32',
      'int',
    ]);
    const list = ntdll.func('__stdcall', 'NtQueryDirectoryFile', 'uint32', [
      'uintptr_t',
      'uintptr_t',
      'void *',
      'void *',
      statusOut,
      'void *',
      'uint32',
      'int',
      'uint8',
      'void *',
      'uint8',
    ]);
    const set = ntdll.func('__stdcall', 'NtSetInformationFile', 'uint32', [
      'uintptr_t',
      statusOut,
      'void *',
      'uint32',
      'int',
    ]);
    const close = ntdll.func('__stdcall', 'NtClose', 'uint32', ['uintptr_t']);
    const attributesSize = koffi.sizeof(objectAttributes);
    cachedCalls = {
      create: (handle, access, root, name, attributes, options) =>
        create(
          handle,
          access,
          {
            Length: attributesSize,
            RootDirectory: root,
            ObjectName: { Length: name.length, MaximumLength: name.length, Buffer: name },
            Attributes: attributes,
            SecurityDescriptor: null,
            SecurityQualityOfService: null,
          },
          {},
          null,
          0,
          FILE_SHARE_ALL,
          FILE_OPEN,
          options,
          null,
          0,
        ) as number,
      query: (handle, data, infoClass) => query(handle, {}, data, data.length, infoClass) as number,
      list: (handle, data, infoClass, restart, written) => {
        const block: { Information?: number } = {};
        const status = list(handle, 0, null, null, block, data, data.length, infoClass, 0, null, restart ? 1 : 0);
        written[0] = Number(block.Information ?? 0);
        return status as number;
      },
      set: (handle, data, infoClass) => set(handle, {}, data, data.length, infoClass) as number,
      close: (handle) => close(handle) as number,
    };
  } catch {
    return null;
  }
  return cachedCalls;
}

function toMs(data: Buffer, offset: number): number {
  return Number(data.readBigInt64LE(offset) - FILETIME_UNIX_EPOCH) / 10_000;
}

/** A name that means exactly one entry of the open folder. */
export function isPlainName(name: string): boolean {
  return name !== '' && name !== '.' && name !== '..' && !/[\\/:\0]/.test(name);
}

export class NtFiles {
  private readonly buffer = Buffer.alloc(LIST_BUFFER_BYTES);

  constructor(private readonly calls: NtCalls) {}

  /**
   * Opens the root of a local drive. The machine-wide drive letters are used: a program can give its own session
   * another meaning for a letter, and that must not count here.
   */
  openVolume(letter: string): NtHandle {
    if (!/^[A-Za-z]$/.test(letter)) throw new NtFileError('NtCreateFile', 0xc000_000d);
    // The letter is itself a link, to the volume, so this is the one name that is opened without OBJ_DONT_REPARSE.
    return this.create(0, `\\GLOBAL??\\${letter}:\\`, {}, OBJ_CASE_INSENSITIVE);
  }

  /** Opens one entry of an open folder. A link is opened itself, never followed; see `NtFileInfo.link`. */
  openChild(folder: NtHandle, name: string, rights: OpenRights): NtHandle {
    if (folder === 0 || !isPlainName(name)) throw new NtFileError('NtCreateFile', 0xc000_000d);
    return this.create(folder, name, rights, OBJ_CASE_INSENSITIVE | OBJ_DONT_REPARSE);
  }

  private create(root: NtHandle, name: string, rights: OpenRights, attributes: number): NtHandle {
    const access =
      FILE_READ_ATTRIBUTES |
      SYNCHRONIZE |
      (rights.list === true ? FILE_LIST_DIRECTORY : 0) |
      (rights.remove === true ? DELETE : 0);
    const options = FILE_SYNCHRONOUS_IO_NONALERT | FILE_COMPLETE_IF_OPLOCKED | FILE_OPEN_REPARSE_POINT;
    const handle = [0];
    const status = this.calls.create(handle, access, root, Buffer.from(name, 'utf16le'), attributes, options);
    if (status === STATUS_SUCCESS) return handle[0]!;
    // Some answers that are not a plain success still come with an open handle.
    if (status < FIRST_FAILURE && handle[0]) this.calls.close(handle[0]);
    throw new NtFileError('NtCreateFile', status);
  }

  info(handle: NtHandle): NtFileInfo {
    const basic = this.query(handle, FILE_BASIC_INFORMATION, 40);
    const standard = this.query(handle, FILE_STANDARD_INFORMATION, 24);
    const attributes = basic.readUInt32LE(32);
    const links = standard.readUInt32LE(16);
    return {
      directory: (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0,
      link: (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0,
      size: Number(standard.readBigInt64LE(8)),
      links,
      id: links > 1 ? this.query(handle, FILE_INTERNAL_INFORMATION, 8).toString('hex') : null,
      birthtimeMs: toMs(basic, 0),
      mtimeMs: toMs(basic, 16),
      ctimeMs: toMs(basic, 24),
    };
  }

  private query(handle: NtHandle, infoClass: number, bytes: number): Buffer {
    const data = Buffer.alloc(bytes);
    const status = this.calls.query(handle, data, infoClass);
    if (status !== STATUS_SUCCESS) throw new NtFileError('NtQueryInformationFile', status);
    return data;
  }

  /** The entries of an open folder. The kinds are only a hint: what counts is the entry once it is open. */
  list(handle: NtHandle): NtDirEntry[] {
    const entries: NtDirEntry[] = [];
    for (let first = true; ; first = false) {
      const written = [0];
      const status = this.calls.list(handle, this.buffer, FILE_DIRECTORY_INFORMATION, first, written);
      if (status === STATUS_NO_MORE_FILES || (first && status === STATUS_NO_SUCH_FILE)) return entries;
      if (status !== STATUS_SUCCESS || written[0] === 0) throw new NtFileError('NtQueryDirectoryFile', status);
      for (let offset = 0; ;) {
        const next = this.buffer.readUInt32LE(offset);
        const attributes = this.buffer.readUInt32LE(offset + 56);
        const nameBytes = this.buffer.readUInt32LE(offset + 60);
        const name = this.buffer.toString('utf16le', offset + 64, offset + 64 + nameBytes);
        if (name !== '.' && name !== '..') {
          const link = (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0;
          entries.push({ name, directory: (attributes & FILE_ATTRIBUTE_DIRECTORY) !== 0 && !link, link });
        }
        if (next === 0) break;
        offset += next;
      }
    }
  }

  /** Deletes exactly what the handle has open. A folder is only deleted when it is empty. */
  remove(handle: NtHandle): void {
    const flags = Buffer.alloc(4);
    flags.writeUInt32LE(DISPOSITION_FLAGS);
    let status = this.calls.set(handle, flags, FILE_DISPOSITION_INFORMATION_EX);
    // The older way does not delete read-only files. Their attribute is not cleared for it, because that would also
    // change the other names of a hard-linked file.
    if (NO_NEW_DISPOSITION.has(status)) status = this.calls.set(handle, Buffer.from([1]), FILE_DISPOSITION_INFORMATION);
    if (status !== STATUS_SUCCESS) throw new NtFileError('NtSetInformationFile', status);
  }

  close(handle: NtHandle): void {
    this.calls.close(handle);
  }
}
