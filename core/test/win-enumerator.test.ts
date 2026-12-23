import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { NodeFsEnumerator, type Enumerator, type ListResult } from '../src/scanner/enumerator';
import {
  FallbackEnumerator,
  FolderListError,
  WindowsDirInfoEnumerator,
  WindowsFindEnumerator,
  createPlatformEnumerator,
} from '../src/scanner/win-enumerator';
import { Fixture } from './fixtures';

const onWindows = process.platform === 'win32';

interface NormalizedEntry {
  name: string;
  kind: string;
  size: number;
  mtimeMs: number;
}

function normalize(entries: { name: string; kind: string; size: number; mtimeMs: number }[]): NormalizedEntry[] {
  return entries
    .map((entry) => ({
      name: entry.name,
      kind: entry.kind,
      size: entry.size,
      mtimeMs: entry.mtimeMs,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe.runIf(onWindows)('WindowsFindEnumerator', () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = new Fixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('matches NodeFsEnumerator for files, directories, and links', () => {
    fixture.file('a.txt', 'hello', 1_700_000_000_123.5);
    fixture.file('sub/b.bin', '0123456789', 1_700_000_100_000);
    fixture.dir('empty');
    fixture.link('linked', join(fixture.root, 'sub'));

    const expected = new NodeFsEnumerator().list(fixture.root);
    const actual = new WindowsFindEnumerator().list(fixture.root);

    expect(normalize(actual.entries)).toEqual(normalize(expected.entries));
    expect(actual.entryErrors).toBe(0);
  });

  it('does not follow links and reports them with zero size', () => {
    fixture.file('real/inner.txt', '12345');
    fixture.link('linked', join(fixture.root, 'real'));

    const result = new WindowsFindEnumerator().list(fixture.root);
    const link = result.entries.find((entry) => entry.name === 'linked');

    expect(link).toMatchObject({ kind: 'link', size: 0, mtimeMs: 0 });
    expect(result.entries.some((entry) => entry.name === 'inner.txt')).toBe(false);
  });

  it('lists long paths beyond the legacy MAX_PATH limit', () => {
    const deep = Array.from({ length: 30 }, (_, index) => `level-${index}-xxxxxxxxxxxxxxxxxxxx`).join('/');
    fixture.file(`${deep}/deep.txt`, 'deep');
    const dir = join(fixture.root, ...deep.split('/'));

    const result = new WindowsFindEnumerator().list(dir);
    expect(result.entries.find((entry) => entry.name === 'deep.txt')).toMatchObject({
      kind: 'file',
      size: 4,
    });
  });

  it('throws for a missing directory', () => {
    expect(() => new WindowsFindEnumerator().list(join(fixture.root, 'nope'))).toThrow();
  });
});

describe.runIf(onWindows)('WindowsDirInfoEnumerator', () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = new Fixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('matches NodeFsEnumerator for files, directories, and links', () => {
    fixture.file('a.txt', 'hello', 1_700_000_000_123.5);
    fixture.file('sub/b.bin', '0123456789', 1_700_000_100_000);
    fixture.dir('empty');
    fixture.link('linked', join(fixture.root, 'sub'));

    const expected = new NodeFsEnumerator().list(fixture.root);
    const actual = new WindowsDirInfoEnumerator().list(fixture.root);

    expect(normalize(actual.entries)).toEqual(normalize(expected.entries));
    expect(actual.entryErrors).toBe(0);
  });

  // Creating 1500 files is slow under parallel load.
  it('pages through directories larger than one buffer', () => {
    for (let index = 0; index < 1500; index += 1) {
      fixture.file(`many/file-with-a-fairly-long-name-${index}.txt`, 'x');
    }
    const dir = join(fixture.root, 'many');

    const expected = new NodeFsEnumerator().list(dir);
    const actual = new WindowsDirInfoEnumerator().list(dir);

    expect(actual.entries).toHaveLength(1500);
    expect(normalize(actual.entries)).toEqual(normalize(expected.entries));
  }, 20_000);

  it('reports MFT-resident files as occupying no clusters', () => {
    fixture.file('tiny.txt', 'abc');
    fixture.file('big.bin', 'x'.repeat(10_000));

    const entries = new WindowsDirInfoEnumerator(4096).list(fixture.root).entries;

    expect(entries.find((entry) => entry.name === 'tiny.txt')?.allocated).toBe(0);
    expect(entries.find((entry) => entry.name === 'big.bin')?.allocated).toBeGreaterThanOrEqual(10_000);
  });

  it('lists long paths beyond the legacy MAX_PATH limit', () => {
    const deep = Array.from({ length: 30 }, (_, index) => `level-${index}-xxxxxxxxxxxxxxxxxxxx`).join('/');
    fixture.file(`${deep}/deep.txt`, 'deep');
    const dir = join(fixture.root, ...deep.split('/'));

    expect(new WindowsDirInfoEnumerator().list(dir).entries.find((entry) => entry.name === 'deep.txt')).toMatchObject({
      kind: 'file',
      size: 4,
    });
  });

  it('throws for a missing directory', () => {
    expect(() => new WindowsDirInfoEnumerator().list(join(fixture.root, 'nope'))).toThrow();
  });
});

describe.runIf(onWindows)('createPlatformEnumerator', () => {
  it('prefers the Windows enumerator by default', () => {
    const previous = process.env.DUST_ENUMERATOR;
    delete process.env.DUST_ENUMERATOR;
    try {
      expect(createPlatformEnumerator()).toBeInstanceOf(FallbackEnumerator);
    } finally {
      if (previous === undefined) delete process.env.DUST_ENUMERATOR;
      else process.env.DUST_ENUMERATOR = previous;
    }
  });

  it('falls back to the Node enumerator when disabled', () => {
    const previous = process.env.DUST_ENUMERATOR;
    process.env.DUST_ENUMERATOR = 'node';
    try {
      expect(createPlatformEnumerator()).toBeInstanceOf(NodeFsEnumerator);
    } finally {
      if (previous === undefined) delete process.env.DUST_ENUMERATOR;
      else process.env.DUST_ENUMERATOR = previous;
    }
  });
});

// Stand-ins for kernel32, so that entries and errors no test disk can produce are still read.

interface Listed {
  name: string;
  attributes: number;
  tag?: number;
  size?: number;
  allocated?: number;
}

/** One FILE_FULL_DIR_INFO page. */
function page(listed: Listed[]): Buffer {
  const records = listed.map((entry, index) => {
    const name = Buffer.from(entry.name, 'utf16le');
    const out = Buffer.alloc(Math.ceil((68 + name.length) / 8) * 8);
    if (index < listed.length - 1) out.writeUInt32LE(out.length, 0);
    out.writeBigUInt64LE(BigInt(entry.size ?? 0), 40);
    out.writeBigUInt64LE(BigInt(entry.allocated ?? 0), 48);
    out.writeUInt32LE(entry.attributes, 56);
    out.writeUInt32LE(name.length, 60);
    out.writeUInt32LE(entry.tag ?? 0, 64);
    name.copy(out, 68);
    return out;
  });
  return Buffer.concat(records);
}

/** A reader that gets these pages and then this error. */
function dirInfo(pages: Buffer[], error = 18, flagsSeen: number[] = []): WindowsDirInfoEnumerator {
  const reader = new WindowsDirInfoEnumerator(4096);
  let next = 0;
  Object.assign(reader, {
    api: {
      createFile: (...args: unknown[]) => {
        flagsSeen.push(args[5] as number);
        next = 0;
        return 1n;
      },
      getInfo: (_handle: unknown, _class: number, buffer: Buffer) => {
        const data = pages[next];
        next += 1;
        data?.copy(buffer);
        return data !== undefined;
      },
      closeHandle: () => true,
      getLastError: () => error,
    },
  });
  return reader;
}

const FILE = 0x20;
const DIR = 0x10;
const REPARSE = 0x400;
const RECALL = 0x40_0000;
const CLOUD = 0x9000_001a;
const DEDUP = 0x8000_0013;
const JUNCTION = 0xa000_0003;

describe.runIf(onWindows)('reading reparse tags', () => {
  it('tells links from real and managed entries and gives absent content no size', () => {
    const listing = dirInfo([
      page([
        { name: 'junction', attributes: DIR | REPARSE, tag: JUNCTION },
        { name: 'cloud', attributes: DIR | REPARSE, tag: CLOUD },
        { name: 'here.docx', attributes: REPARSE, tag: CLOUD, size: 9000, allocated: 12_288 },
        { name: 'away.docx', attributes: REPARSE | RECALL, tag: CLOUD, size: 9000 },
        { name: 'dedup.bin', attributes: REPARSE, tag: DEDUP, size: 9000 },
        // Without the reparse attribute the field means something else.
        { name: 'plain.txt', attributes: FILE, tag: JUNCTION, size: 5 },
        // Kept in the MFT: a small allocation, so the content is here.
        { name: 'small.txt', attributes: 0x1000, size: 5, allocated: 8 },
      ]),
    ]).list('F:\\synthetic');

    expect(
      listing.entries.map(({ name, kind, size, allocated, managed }) => ({ name, kind, size, allocated, managed })),
    ).toEqual([
      { name: 'junction', kind: 'link', size: 0 },
      { name: 'cloud', kind: 'dir', size: 0, managed: true },
      { name: 'here.docx', kind: 'file', size: 9000, allocated: 12_288, managed: true },
      { name: 'away.docx', kind: 'file', size: 0, allocated: 0, managed: true },
      { name: 'dedup.bin', kind: 'file', size: 9000, allocated: 0 },
      { name: 'plain.txt', kind: 'file', size: 5, allocated: 0 },
      { name: 'small.txt', kind: 'file', size: 5, allocated: 0 },
    ]);
  });

  it('reads the tag and the recall attributes in the Find reader', () => {
    const found: Listed[] = [
      { name: 'junction', attributes: DIR | REPARSE, tag: JUNCTION },
      { name: 'cloud', attributes: DIR | REPARSE, tag: CLOUD },
      { name: 'away.docx', attributes: REPARSE | RECALL, tag: CLOUD, size: 9000 },
      { name: 'offline.txt', attributes: 0x1000, size: 7 },
    ];
    let next = 0;
    const fill = (data: Record<string, unknown>): boolean => {
      const entry = found[next];
      next += 1;
      if (!entry) return false;
      Object.assign(data, {
        cFileName: entry.name,
        dwFileAttributes: entry.attributes,
        dwReserved0: entry.tag ?? 0,
        nFileSizeLow: entry.size ?? 0,
      });
      return true;
    };
    const reader = new WindowsFindEnumerator();
    Object.assign(reader, {
      api: {
        findFirst: (_pattern: string, data: Record<string, unknown>) => (fill(data), 1n),
        findNext: (_handle: unknown, data: Record<string, unknown>) => fill(data),
        findClose: () => true,
        getLastError: () => 18,
      },
    });

    const entries = reader.list('F:\\synthetic').entries;

    expect(entries.map(({ kind, size, allocated, managed }) => ({ kind, size, allocated, managed }))).toEqual([
      { kind: 'link', size: 0 },
      { kind: 'dir', size: 0, managed: true },
      { kind: 'file', size: 0, allocated: 0, managed: true },
      { kind: 'file', size: 7 },
    ]);
  });

  it('follows a link only for the scan root', () => {
    const flags: number[] = [];
    const reader = dirInfo([], 18, flags);
    reader.list('F:\\synthetic', true);
    reader.list('F:\\synthetic');
    expect(flags).toEqual([0x0200_0000, 0x0220_0000]);
  });

  it('takes a first page of "file not found" or "no more files" as an empty folder', () => {
    for (const code of [2, 18]) {
      expect(dirInfo([], code).list('F:\\')).toEqual({ entries: [], entryErrors: 0 });
    }
    expect(() => dirInfo([], 5).list('F:\\')).toThrow(FolderListError);
  });

  it('marks a listing that breaks off as partial', () => {
    const result = dirInfo([page([{ name: 'a', attributes: FILE }])], 5).list('F:\\synthetic');
    expect(result).toMatchObject({ entryErrors: 1, partial: true });
    expect(result.entries).toHaveLength(1);
  });
});

describe.runIf(onWindows)('FallbackEnumerator', () => {
  const empty: ListResult = { entries: [], entryErrors: 0 };
  const failing = (code: number, stage: 'open' | 'read', calls: string[], label: string): Enumerator => ({
    list: (dir) => {
      calls.push(label);
      throw new FolderListError('list', dir, code, stage);
    },
  });
  const working = (calls: string[], label: string): Enumerator => ({
    list: () => {
      calls.push(label);
      return empty;
    },
  });

  it.each([1, 50, 87, 124])('moves on after error %i and keeps the reader that worked', (code) => {
    const calls: string[] = [];
    const reader = new FallbackEnumerator(
      failing(code, 'read', calls, 'first'),
      () => failing(code, 'read', calls, 'second'),
      () => working(calls, 'third'),
    );
    expect(reader.list('a')).toBe(empty);
    expect(reader.list('b')).toBe(empty);
    expect(calls).toEqual(['first', 'second', 'third', 'third']);
  });

  it.each([
    ['access is denied', 5, 'read' as const],
    ['the folder cannot be opened', 50, 'open' as const],
  ])('does not switch when %s', (_label, code, stage) => {
    const calls: string[] = [];
    const reader = new FallbackEnumerator(failing(code, stage, calls, 'first'), () => working(calls, 'second'));
    expect(() => reader.list('a')).toThrow(FolderListError);
    expect(calls).toEqual(['first']);
  });
});
