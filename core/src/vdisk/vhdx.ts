import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

// Reads the map of a VHDX file ([MS-VHDX]) to find out how much of the file holds nothing. Only reads, and never starts
// or attaches the disk. Everything in the file is untrusted: a value that does not fit gives null.

const MB = 2 ** 20;
const REGION_TABLES = [192 * 1024, 256 * 1024];
const HEADERS = [64 * 1024, 128 * 1024];
const BAT_REGION = '2dc27766f62342009d64115e9bfd4a08';
const METADATA_REGION = '8b7ca20647904b9ab8fe575f050f886e';
const FILE_PARAMETERS = 'caa16737fa364d43b3b633f0aa44e76b';
const VIRTUAL_SIZE = '2fa54224cd1b4876b2115dbed83bf4b8';
const SECTOR_SIZE = '8141bf1da96f4709ba47f233a8faab5f';
const FIXED = 1;
const HAS_PARENT = 2;
const FULLY_PRESENT = 6;
const PARTIALLY_PRESENT = 7;
/** The magic number of ext2, ext3 and ext4, 56 bytes into the superblock at 1024. */
const EXT_MAGIC_AT = 1024 + 0x38;
const EXT_MAGIC = 0xef53;
/** The largest map a 64 TB disk needs, the most Windows allows. */
const MAX_BAT_BYTES = 600 * MB;

export interface VhdxMap {
  fileBytes: number;
  blockBytes: number;
  /** Blocks with data in them. */
  dataBlocks: number;
  /** Space in the file that belongs to blocks marked as free. Shrinking gives this back. */
  freeBytes: number;
  /** Grows as needed. A fixed disk always keeps its full size. */
  dynamic: boolean;
  /** Only holds the changes to another disk. */
  hasParent: boolean;
  /** The last write was not finished properly. */
  needsRepair: boolean;
  /** A Linux file system fills the whole disk, without partitions: how WSL and similar tools lay out their disks. */
  linux: boolean;
}

function guid(data: Buffer, at: number): string {
  const part = (start: number, length: number) =>
    Buffer.from(data.subarray(at + start, at + start + length))
      .reverse()
      .toString('hex');
  return part(0, 4) + part(4, 2) + part(6, 2) + data.toString('hex', at + 8, at + 16);
}

/** Null when it cannot be read, or is not a VHDX file that this understands. */
export function readVhdxMap(path: string): VhdxMap | null {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return null;
  }
  try {
    return readMap(fd);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

function readMap(fd: number): VhdxMap | null {
  const fileBytes = fstatSync(fd).size;
  const read = (offset: number, length: number): Buffer => {
    if (offset < 0 || offset + length > fileBytes) throw new Error('outside the file');
    const data = Buffer.alloc(length);
    for (let done = 0; done < length;) {
      const count = readSync(fd, data, done, length - done, offset + done);
      if (count === 0) throw new Error('the file ended early');
      done += count;
    }
    return data;
  };
  if (read(0, 8).toString('latin1') !== 'vhdxfile') return null;

  const header = HEADERS.map((at) => read(at, 80))
    .filter((data) => data.toString('latin1', 0, 4) === 'head')
    .sort((a, b) => (a.readBigUInt64LE(8) < b.readBigUInt64LE(8) ? 1 : -1))[0];
  if (header === undefined) return null;
  const needsRepair = header.subarray(48, 64).some((byte) => byte !== 0);

  const table = REGION_TABLES.map((at) => read(at, 64 * 1024)).find((data) => data.toString('latin1', 0, 4) === 'regi');
  if (table === undefined) return null;
  const regions = new Map<string, { offset: number; length: number }>();
  for (let i = 0; i < Math.min(table.readUInt32LE(8), 2047); i++) {
    const at = 16 + i * 32;
    regions.set(guid(table, at), {
      offset: Number(table.readBigUInt64LE(at + 16)),
      length: table.readUInt32LE(at + 24),
    });
  }
  const bat = regions.get(BAT_REGION);
  const metadata = regions.get(METADATA_REGION);
  if (bat === undefined || metadata === undefined || bat.length > MAX_BAT_BYTES) return null;

  const items = read(metadata.offset, 64 * 1024);
  if (items.toString('latin1', 0, 8) !== 'metadata') return null;
  const values = new Map<string, Buffer>();
  for (let i = 0; i < Math.min(items.readUInt16LE(10), 2047); i++) {
    const at = 32 + i * 32;
    const id = guid(items, at);
    const length = items.readUInt32LE(at + 20);
    if (length > 0 && length <= 8) values.set(id, read(metadata.offset + items.readUInt32LE(at + 16), length));
  }
  const parameters = values.get(FILE_PARAMETERS);
  const virtualBytes = Number(values.get(VIRTUAL_SIZE)?.readBigUInt64LE(0) ?? 0n);
  const sectorBytes = values.get(SECTOR_SIZE)?.readUInt32LE(0);
  if (parameters === undefined || virtualBytes <= 0 || (sectorBytes !== 512 && sectorBytes !== 4096)) return null;
  const blockBytes = parameters.readUInt32LE(0);
  const flags = parameters.readUInt32LE(4);
  if (blockBytes < MB || blockBytes > 256 * MB || !Number.isInteger(Math.log2(blockBytes))) return null;

  // After every `chunk` entries for data comes one for a sector bitmap.
  const chunk = (2 ** 23 * sectorBytes) / blockBytes;
  const count = Math.ceil(virtualBytes / blockBytes);
  const entries = read(bat.offset, bat.length);
  const entry = (block: number) => entries.readBigUInt64LE((block + Math.floor(block / chunk)) * 8);
  let dataBlocks = 0;
  let freeBlocks = 0;
  for (let block = 0; block < count; block++) {
    const value = entry(block);
    const state = Number(value & 7n);
    if (state === FULLY_PRESENT || state === PARTIALLY_PRESENT) dataBlocks++;
    else if (value >> 20n !== 0n) freeBlocks++;
  }
  const first = entry(0);
  const linux =
    Number(first & 7n) === FULLY_PRESENT &&
    read(Number(first >> 20n) * MB + EXT_MAGIC_AT, 2).readUInt16LE(0) === EXT_MAGIC;
  return {
    fileBytes,
    blockBytes,
    dataBlocks,
    freeBytes: Math.min(freeBlocks * blockBytes, fileBytes),
    dynamic: (flags & FIXED) === 0,
    hasParent: (flags & HAS_PARENT) !== 0,
    needsRepair,
    linux,
  };
}
