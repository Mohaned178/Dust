import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultRecycleBinEnumeration } from '../src/rules/inventory/recycle-bin';

const SID = 'S-1-5-21-1-2-3-1001';

/** A "$I" record of version 2: version, size, deletion time, path length, path. */
function record(bytes: number, deletedMs: number): Buffer {
  const path = Buffer.from('C:\\Users\\x\\thing\0', 'utf16le');
  const data = Buffer.alloc(28 + path.length);
  data.writeBigUInt64LE(2n, 0);
  data.writeBigUInt64LE(BigInt(bytes), 8);
  data.writeBigUInt64LE(BigInt(deletedMs + 11_644_473_600_000) * 10_000n, 16);
  data.writeUInt32LE(path.length / 2, 24);
  path.copy(data, 28);
  return data;
}

describe.runIf(process.platform === 'win32')('defaultRecycleBinEnumeration', () => {
  // A temporary folder stands in for the system drive: the real Recycle Bin is never touched.
  let drive: string;
  let bin: string;
  const read = (sid: string | null = SID) =>
    defaultRecycleBinEnumeration({ systemDrive: () => `${drive}\\`, sid: () => sid });

  beforeEach(() => {
    drive = mkdtempSync(join(tmpdir(), 'dust-bin-'));
    bin = join(drive, '$Recycle.Bin', SID);
    mkdirSync(bin, { recursive: true });
  });

  afterEach(() => {
    rmSync(drive, { recursive: true, force: true });
  });

  it('counts each record with content once, with its size and deletion time', async () => {
    const first = Date.UTC(2024, 0, 2);
    const last = Date.UTC(2025, 4, 6);
    writeFileSync(join(bin, '$IAAA.txt'), record(100, last));
    writeFileSync(join(bin, '$RAAA.txt'), 'x');
    writeFileSync(join(bin, '$IBBB'), record(5000, first));
    mkdirSync(join(bin, '$RBBB'));
    writeFileSync(join(bin, '$RBBB', 'inside'), 'x');
    writeFileSync(join(bin, '$IGONE'), record(7777, first));
    writeFileSync(join(bin, 'desktop.ini'), 'x');

    expect(await read()).toEqual({ fileCount: 2, bytes: 5100, oldestMs: first, newestMs: last, volume: drive });
  });

  it('reads more items than it reads at once', async () => {
    for (let index = 0; index < 50; index += 1) {
      writeFileSync(join(bin, `$I${index}`), record(2, Date.UTC(2025, 0)));
      writeFileSync(join(bin, `$R${index}`), 'x');
    }
    expect(await read()).toMatchObject({ fileCount: 50, bytes: 100 });
  });

  it('is empty, not an error, when the user has no folder yet', async () => {
    rmSync(bin, { recursive: true });
    const info = await read();
    expect(info).toMatchObject({ fileCount: 0, volume: drive });
    expect(info.error).toBeUndefined();
  });

  it('reports an unreadable folder, unreadable records and an unknown user', async () => {
    writeFileSync(join(bin, '$IBAD'), 'junk');
    writeFileSync(join(bin, '$RBAD'), 'x');
    expect((await read()).error).toBe('UNREADABLE-RECORDS');
    rmSync(bin, { recursive: true });
    writeFileSync(bin, 'a file where the folder should be');
    expect((await read()).error).toBe('ENOTDIR');
    expect((await read(null)).error).toBe('NO-USER-SID');
    expect((await defaultRecycleBinEnumeration({ systemDrive: () => null })).error).toBe('NO-SYSTEM-DRIVE');
  });
});
