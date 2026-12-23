import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  contentKind,
  entryBodyOffset,
  readBlockCacheHeader,
  readDeletedRecord,
  readErrorReport,
  readMinidump,
  readSystemDump,
} from '../src/inspect/formats';
import { inspectItem } from '../src/inspect/inspect';
import type { InspectCheck, ItemInspection } from '../src/inspect/inspect';
import { createOwners } from '../src/inspect/owner';
import { Fixture } from './fixtures';
import { makeInstalledApp } from './installed-app-fixtures';

const DAY = 24 * 60 * 60 * 1000;
const AT = Date.UTC(2026, 2, 14, 9, 30);
const ticks = (ms: number, perMs: bigint): bigint => (BigInt(ms) + 11_644_473_600_000n) * perMs;

function blockIndex(entries: number, createdMs: number): Buffer {
  const data = Buffer.alloc(64);
  data.writeUInt32LE(0xc103cac3, 0);
  data.writeUInt32LE(0x30000, 4);
  data.writeInt32LE(entries, 8);
  data.writeBigUInt64LE(ticks(createdMs, 1000n), 40);
  return data;
}

function minidump(program: string, code: number, atMs: number): Buffer {
  const name = Buffer.from(program, 'utf16le');
  const data = Buffer.alloc(400 + name.length);
  data.write('MDMP', 0, 'latin1');
  data.writeUInt32LE(2, 8);
  data.writeUInt32LE(32, 12);
  data.writeUInt32LE(atMs / 1000, 20);
  data.writeUInt32LE(4, 32);
  data.writeUInt32LE(100, 40);
  data.writeUInt32LE(6, 44);
  data.writeUInt32LE(300, 52);
  data.writeUInt32LE(1, 100);
  data.writeUInt32LE(350, 100 + 4 + 20);
  data.writeUInt32LE(code, 308);
  data.writeUInt32LE(name.length, 350);
  name.copy(data, 354);
  return data;
}

function deletedRecord(path: string, bytes: number, atMs: number): Buffer {
  const data = Buffer.alloc(28 + path.length * 2 + 2);
  data.writeBigUInt64LE(2n, 0);
  data.writeBigUInt64LE(BigInt(bytes), 8);
  data.writeBigUInt64LE(ticks(atMs, 10_000n), 16);
  data.writeUInt32LE(path.length + 1, 24);
  data.write(path, 28, 'utf16le');
  return data;
}

describe('what a file format says about itself', () => {
  it('reads the entries and the date from a block cache', () => {
    expect(readBlockCacheHeader(blockIndex(4812, AT))).toEqual({ version: '3.0', entries: 4812, createdMs: AT });
    expect(readBlockCacheHeader(Buffer.alloc(64))).toBeNull();
    expect(readBlockCacheHeader(blockIndex(1, AT).subarray(0, 20))).toBeNull();
  });

  it('finds the saved answer behind the address in an entry file', () => {
    const data = Buffer.alloc(24);
    data.write('305c72a71b6dfbfc', 0, 'hex');
    data.writeUInt32LE(40, 12);
    expect(entryBodyOffset(data)).toBe(64);
    expect(entryBodyOffset(Buffer.alloc(24))).toBeNull();
  });

  it('reads the program, the time and the code of a crash', () => {
    const data = minidump('C:\\Apps\\thing.exe', 0xc0000005, AT);
    const read = (offset: number, length: number): Buffer => data.subarray(offset, offset + length);
    expect(readMinidump(read)).toEqual({ program: 'thing.exe', atMs: AT, code: '0xC0000005' });
    expect(readMinidump(() => Buffer.alloc(32))).toBeNull();
    // Cut off after the header: what is known is still told.
    expect(readMinidump((offset, length) => (offset === 0 ? data.subarray(0, length) : null))).toEqual({
      program: null,
      atMs: AT,
      code: null,
    });
  });

  it('reads the stop code of a Windows crash', () => {
    const data = Buffer.alloc(0x1000);
    data.write('PAGEDU64', 0, 'latin1');
    data.writeUInt32LE(0x133, 0x38);
    data.writeBigUInt64LE(ticks(AT, 10_000n), 0xfa8);
    expect(readSystemDump(data)).toEqual({ program: null, atMs: AT, code: '0x00000133' });
    expect(readSystemDump(Buffer.alloc(0x1000))).toBeNull();
  });

  it('reads an error report', () => {
    const text = `Version=1\r\nEventType=APPCRASH\r\nEventTime=${ticks(AT, 10_000n)}\r\nFriendlyEventName=Stopped working\r\nAppPath=C:\\Apps\\thing.exe\r\n`;
    const data = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    expect(readErrorReport(data)).toEqual({ program: 'thing.exe', event: 'Stopped working', atMs: AT });
    expect(readErrorReport(Buffer.from('nothing'))).toBeNull();
  });

  it('reads what was deleted, from where and when', () => {
    expect(readDeletedRecord(deletedRecord('C:\\Users\\x\\Downloads\\film.mkv', 700, AT))).toEqual({
      name: 'film.mkv',
      from: 'C:\\Users\\x\\Downloads',
      bytes: 700,
      deletedMs: AT,
    });
    expect(readDeletedRecord(deletedRecord('C:\\film.mkv', 1, AT))?.from).toBe('C:\\');
    expect(readDeletedRecord(Buffer.alloc(40))).toBeNull();
  });

  it('knows content by its first bytes', () => {
    const kinds = [
      '\x89PNG\r\n',
      'RIFF\0\0\0\0WEBPVP8 ',
      '\0\0\0\x18ftypmp42',
      'wOF2\0',
      '\x1f\x8b\b',
      'MZ\x90',
      '{"a":1}',
    ];
    expect(kinds.map((start) => contentKind(Buffer.from(start, 'latin1')))).toEqual([
      'images',
      'images',
      'video',
      'fonts',
      'packed',
      'programs',
      'text',
    ]);
    expect(contentKind(Buffer.from([1, 2, 3]))).toBe('other');
    expect(contentKind(Buffer.alloc(0))).toBe('other');
  });
});

describe('whose files they are', () => {
  const home = 'C:\\Users\\x';
  const env = {
    temp: `${home}\\AppData\\Local\\Temp`,
    localAppData: `${home}\\AppData\\Local`,
    appData: `${home}\\AppData\\Roaming`,
    userProfile: home,
    windowsDir: 'C:\\Windows',
    programData: 'C:\\ProgramData',
  };
  const browser = makeInstalledApp({
    displayName: 'Vendor Browser (x64 en-US)',
    publisher: 'Vendor LLC',
    version: '9',
  });
  const drive = makeInstalledApp({ displayName: 'Vendor Drive', publisher: 'Vendor LLC' });
  const chat = makeInstalledApp({ displayName: 'Chatty 1.4.2', publisher: 'Chatty Inc.' });
  const game = makeInstalledApp({ displayName: 'Space Game', installLocation: '"D:\\Games\\Space Game"' });
  const owner = createOwners(env, [browser, drive, chat, game]);

  it('names the installed program, without version and language', () => {
    expect(owner(`${home}\\AppData\\Local\\Vendor\\Browser\\User Data\\Default\\Cache`)).toEqual({
      key: `app:${browser.id}`,
      name: 'Vendor Browser',
      kind: 'app',
      appId: browser.id,
      publisher: 'Vendor LLC',
      version: '9',
      within: 'Browser\\User Data\\Default\\Cache',
    });
    expect(owner(`${home}\\AppData\\Roaming\\Chatty\\Cache`).name).toBe('Chatty');
    expect(owner('D:\\Games\\Space Game\\Logs')).toMatchObject({ name: 'Space Game', within: 'Logs' });
  });

  it('does not credit one program with the folder of its maker', () => {
    expect(owner(`${home}\\AppData\\Local\\Vendor\\Cache`)).toMatchObject({ kind: 'folder', name: 'Vendor' });
    expect(owner(`${home}\\AppData\\Local\\Vendor\\Notes\\Logs`)).toMatchObject({
      kind: 'folder',
      name: 'Vendor Notes',
    });
    expect(owner(`${home}\\AppData\\Local\\Microsoft\\Thing\\Logs`).name).toBe('Microsoft Thing');
  });

  it('knows Windows, Store apps and folders nobody claims', () => {
    expect(owner('C:\\$Recycle.Bin')).toMatchObject({ kind: 'windows', name: 'Windows' });
    expect(owner(env.temp).kind).toBe('windows');
    expect(owner(`${env.localAppData}\\Packages\\Maker.PhotoViewer_8wekyb3d8bbwe\\LocalCache`)).toMatchObject({
      kind: 'package',
      name: 'Photo Viewer',
      within: 'LocalCache',
    });
    expect(owner(`${home}\\.tool\\cache`)).toMatchObject({ kind: 'folder', name: '.tool', within: 'cache' });
    expect(owner('C:\\big.tmp')).toMatchObject({ kind: 'folder', name: 'big.tmp', within: '' });
  });
});

describe('looking at one item', () => {
  let fixture: Fixture;
  const now = Date.now();
  beforeEach(() => {
    fixture = new Fixture();
  });
  afterEach(() => {
    fixture.cleanup();
  });

  const put = (rel: string, data: Buffer): string => {
    const path = join(fixture.root, rel);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, data);
    return path;
  };
  const look = (path: string, kind?: Parameters<typeof inspectItem>[0]['kind']): Promise<ItemInspection> => {
    const root = fixture.root;
    const env = {
      temp: join(root, 'Temp'),
      localAppData: join(root, 'Local'),
      appData: join(root, 'Roaming'),
      userProfile: root,
      windowsDir: join(root, 'Windows'),
      programData: join(root, 'ProgramData'),
    };
    return inspectItem({ path, kind }, { env, now: () => now });
  };
  const ids = (checks: InspectCheck[]): string[] => checks.map((check) => `${check.id}:${check.ok}`);

  it('reports a web cache from its own header, its files, and what lies beside it', async () => {
    const block = Buffer.alloc(32);
    block.write('c3ca04c1', 0, 'hex');
    put('Local/App/Default/Cache/index', blockIndex(321, AT));
    put('Local/App/Default/Cache/data_0', block);
    for (const name of ['f_000001', 'f_000002', 'f_000003']) {
      put(`Local/App/Default/Cache/${name}`, Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'));
    }
    fixture.file('Local/App/Default/Bookmarks', '{}');
    fixture.file('Local/App/Default/History', 'x');
    const seen = await look(join(fixture.root, 'Local/App/Default/Cache'), 'web-data');
    expect(seen).toMatchObject({ readable: true, complete: true, files: 5, gone: false });
    expect(seen.format).toEqual({ kind: 'web-cache', engine: 'chromium', version: '3.0', entries: 321, createdMs: AT });
    expect(seen.content).toEqual({ looked: 3, kinds: [{ kind: 'images', files: 3 }] });
    expect(ids(seen.checks)).toEqual(['signature:true', 'names:true', 'no-links:true']);
    expect(seen.beside).toEqual({
      folder: join(fixture.root, 'Local', 'App', 'Default'),
      names: ['Bookmarks', 'History'],
    });
  });

  it('says so when the item is no longer what the scan found', async () => {
    fixture.file('Local/App/Cache/letter.docx', 'x');
    const seen = await look(join(fixture.root, 'Local/App/Cache'), 'web-data');
    expect(ids(seen.checks)).toEqual(['changed-since-scan:false', 'no-links:true']);
  });

  it('lists crashes, newest first', async () => {
    put('Crashes/a.dmp', minidump('C:\\one.exe', 0xc0000005, AT));
    const seen = await look(join(fixture.root, 'Crashes'), 'crash-files');
    expect(seen.format).toEqual({
      kind: 'crashes',
      total: 1,
      crashes: [{ file: 'a.dmp', program: 'one.exe', atMs: AT, code: '0xC0000005' }],
    });
    expect(ids(seen.checks)).toEqual(['dump-headers:true', 'idle:false', 'no-links:true']);
  });

  it('lists what is in the Recycle Bin by its old name and place', async () => {
    put('Bin/S-1/$IABC.mkv', deletedRecord('C:\\Users\\x\\Videos\\film.mkv', 900, AT));
    put('Bin/S-1/$RABC.mkv', Buffer.from('film'));
    // Something else removed the file and left the record.
    put('Bin/S-1/$IXYZ.iso', deletedRecord('C:\\Users\\x\\big.iso', 9_000_000, AT));
    const seen = await look(join(fixture.root, 'Bin'), 'recycle-bin');
    expect(seen).toMatchObject({ files: 1, newestMs: AT });
    expect(seen).toMatchObject({ bytes: 900 });
    expect(seen.format).toMatchObject({
      total: 1,
      orphans: 1,
      items: [{ name: 'film.mkv', from: 'C:\\Users\\x\\Videos' }],
    });
  });

  it('counts what in Temp is old enough, and shows its largest parts', async () => {
    fixture.file('Temp/setup/big.bin', 'x'.repeat(500), now - 3 * DAY);
    fixture.file('Temp/new.txt', 'x');
    const seen = await look(join(fixture.root, 'Temp'), 'temp');
    // The files were made just now, so none of them counts as old, whatever date they carry.
    expect(seen.checks).toContainEqual({ id: 'age-limit', ok: true, old: 0, recent: 2 });
    expect(seen.parts.map((part) => [part.name, part.folder, part.bytes])).toEqual([
      ['setup', true, 500],
      ['new.txt', false, 1],
    ]);
    expect(seen.largest[0]).toMatchObject({ name: 'setup\\big.bin', bytes: 500 });
  });

  it('counts links and never follows them, and marks a cut-off count as partial', async () => {
    fixture.file('Local/App/cache/one.dat', '1');
    fixture.file('Elsewhere/secret.txt', 'secret');
    fixture.link('Local/App/cache/link', join(fixture.root, 'Elsewhere'));
    const path = join(fixture.root, 'Local/App/cache');
    const seen = await look(path, 'node-modules');
    expect(seen).toMatchObject({ files: 1, bytes: 1 });
    expect((await look(path, 'tagged-cache')).checks).toContainEqual({ id: 'no-links', ok: false, links: 1 });
    const env = { temp: '', localAppData: '', appData: '', userProfile: '', windowsDir: '', programData: '' };
    expect((await inspectItem({ path: fixture.root }, { env, maxFiles: 1 })).complete).toBe(false);
  });

  it('tells a missing item from one that cannot be read', async () => {
    expect(await look(join(fixture.root, 'nothing'))).toMatchObject({ gone: true, readable: false });
  });
});
