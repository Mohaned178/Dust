import koffi from 'koffi';
import { createHash } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDisk, shrinkDisk } from '../src/vdisk/shrink';
import { readVhdxMap } from '../src/vdisk/vhdx';
import { Fixture } from './fixtures';

const MB = 2 ** 20;

/** A disk made by Windows itself, then filled block by block the way a used Linux disk looks. */
function makeDisk(path: string, blocks: ReadonlyArray<'data' | 'free'>, options: { linux?: boolean } = {}): void {
  const disk = koffi.load('virtdisk.dll');
  const create = disk.func(
    'uint32 __stdcall CreateVirtualDisk(const void *type, const char16_t *path, uint32 access, void *security, uint32 flags, uint32 provider, const void *params, void *overlapped, _Out_ uintptr_t *handle)',
  ) as (...args: unknown[]) => number;
  const close = koffi.load('kernel32.dll').func('bool __stdcall CloseHandle(uintptr_t handle)') as (
    h: number,
  ) => boolean;
  const type = Buffer.alloc(20);
  type.writeUInt32LE(3, 0);
  Buffer.from('ec4a98ecf9a0e947901f71415a66345b', 'hex').copy(type, 4);
  // CREATE_VIRTUAL_DISK_PARAMETERS, version 1: a 256 MB disk with blocks of 1 MB.
  const params = Buffer.alloc(56);
  params.writeUInt32LE(1, 0);
  params.writeBigUInt64LE(BigInt(256 * MB), 24);
  params.writeUInt32LE(MB, 32);
  params.writeUInt32LE(512, 36);
  const handle = [0];
  const code = create(type, path, 0x0010_0000, null, 0, 0, params, null, handle);
  if (code !== 0) throw new Error(`CreateVirtualDisk ${code}`);
  close(handle[0]!);

  const fd = openSync(path, 'r+');
  try {
    const table = Buffer.alloc(65_536);
    readSync(fd, table, 0, table.length, 196_608);
    let bat = 0;
    for (let i = 0; i < table.readUInt32LE(8); i++) {
      if (table.readUInt32LE(16 + i * 32) === 0x2dc27766) bat = Number(table.readBigUInt64LE(16 + i * 32 + 16));
    }
    let at = Math.ceil(statSync(path).size / MB) * MB;
    blocks.forEach((kind, index) => {
      const data = Buffer.alloc(MB, index + 1);
      if (index === 0 && options.linux !== false) data.writeUInt16LE(0xef53, 1024 + 0x38);
      writeSync(fd, data, 0, MB, at);
      const entry = Buffer.alloc(8);
      entry.writeBigUInt64LE((BigInt(at / MB) << 20n) | (kind === 'data' ? 6n : 3n));
      writeSync(fd, entry, 0, 8, bat + index * 8);
      at += MB;
    });
  } finally {
    closeSync(fd);
  }
}

/** What the disk holds, by block number, wherever the block is in the file. */
function contents(path: string): Record<number, string> {
  const file = readFileSync(path);
  let bat = 0;
  for (let i = 0; i < file.readUInt32LE(196_608 + 8); i++) {
    const at = 196_608 + 16 + i * 32;
    if (file.readUInt32LE(at) === 0x2dc27766) bat = Number(file.readBigUInt64LE(at + 16));
  }
  const out: Record<number, string> = {};
  for (let block = 0; block < 256; block++) {
    const entry = file.readBigUInt64LE(bat + block * 8);
    if ((entry & 7n) !== 6n) continue;
    const at = Number(entry >> 20n) * MB;
    out[block] = createHash('sha256')
      .update(file.subarray(at, at + MB))
      .digest('hex');
  }
  return out;
}

describe('shrinking a virtual disk', () => {
  let fixture: Fixture;
  let path: string;
  const blocks = Array.from({ length: 40 }, (_, i) => (i === 0 || i % 4 === 3 ? 'data' : 'free') as 'data' | 'free');
  const free = blocks.filter((kind) => kind === 'free').length;

  beforeEach(() => {
    fixture = new Fixture();
    path = join(fixture.root, 'ext4.vhdx');
  });
  afterEach(() => fixture.cleanup());

  it('gives back the free blocks and keeps every byte of the others', async () => {
    makeDisk(path, blocks);
    const before = contents(path);
    expect(Object.keys(before)).toHaveLength(blocks.length - free);
    const size = statSync(path).size;
    expect(checkDisk(path)).toEqual({ ok: true, bytes: size, freeBytes: free * MB });

    const seen: number[] = [];
    const result = await shrinkDisk(path, { onProgress: (fraction) => seen.push(fraction) });
    expect(result).toMatchObject({ ok: true, stopped: false, bytesBefore: size, bytesAfter: statSync(path).size });
    expect(size - statSync(path).size).toBeGreaterThanOrEqual(free * MB);
    expect(contents(path)).toEqual(before);
    expect(seen.every((fraction) => fraction >= 0 && fraction <= 1)).toBe(true);
    expect(checkDisk(path)).toMatchObject({ ok: true, freeBytes: 0 });
  });

  it('leaves a disk in use, or one that was asked to stop, readable', async () => {
    makeDisk(path, blocks);
    const before = contents(path);
    const open = koffi
      .load('kernel32.dll')
      .func(
        'uintptr_t __stdcall CreateFileW(const char16_t *path, uint32 access, uint32 share, void *security, uint32 mode, uint32 flags, uintptr_t template)',
      ) as (...args: unknown[]) => number;
    const close = koffi.load('kernel32.dll').func('bool __stdcall CloseHandle(uintptr_t handle)') as (
      h: number,
    ) => boolean;
    const holder = open(path, 0xc000_0000, 1, null, 3, 0, 0);
    try {
      expect(checkDisk(path)).toEqual({ ok: false, reason: 'in-use' });
      expect(await shrinkDisk(path)).toMatchObject({ ok: false, reason: 'in-use' });
    } finally {
      close(holder);
    }
    expect(await shrinkDisk(path, { signal: AbortSignal.abort() })).toMatchObject({ ok: true });
    expect(contents(path)).toEqual(before);
  });

  it('refuses every other kind of disk, and files that only look like one', async () => {
    const refused = { ok: false, reason: 'unsupported' };
    makeDisk(path, blocks, { linux: false });
    expect(checkDisk(path)).toEqual(refused);
    expect(await shrinkDisk(path)).toMatchObject(refused);

    const other = fixture.file('disk.vmdk', 'x');
    expect(checkDisk(other)).toEqual(refused);
    const fake = join(fixture.root, 'fake.vhdx');
    writeFileSync(fake, Buffer.concat([Buffer.from('vhdxfile'), Buffer.alloc(400_000, 0xff)]));
    expect(checkDisk(fake)).toEqual(refused);
    expect(readVhdxMap(fake)).toBeNull();
    expect(checkDisk(join(fixture.root, 'gone.vhdx'))).toEqual({ ok: false, reason: 'gone' });
    expect(checkDisk(fixture.root)).toEqual(refused);
  });

  it('does not trust a disk that was cut off or has changes to repair', () => {
    makeDisk(path, blocks);
    const fd = openSync(path, 'r+');
    for (const at of [65_536, 131_072]) writeSync(fd, Buffer.alloc(16, 7), 0, 16, at + 48);
    closeSync(fd);
    expect(readVhdxMap(path)).toMatchObject({ needsRepair: true });
    expect(checkDisk(path)).toEqual({ ok: false, reason: 'unsupported' });
    truncateSync(path, 2 * MB);
    expect(checkDisk(path)).toEqual({ ok: false, reason: 'unsupported' });
  });
});
