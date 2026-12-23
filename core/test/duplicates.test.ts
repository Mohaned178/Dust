import {
  appendFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';

import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fileAttributes } from '../src/duplicates/attributes';
import { findDuplicates, type FindHooks } from '../src/duplicates/find';
import { isUnchangedCopy, searchDuplicates } from '../src/duplicates/search';
import type { DuplicateSearchRequest, DuplicateSearchResult } from '../src/duplicates/types';

const MIN = 8 * 1024;
const workerPath = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'duplicates', 'worker-entry.ts');
const worker = { workerPath, execArgv: ['--import', 'tsx'] };

describe('search for duplicates', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'dust-duplicates-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const content = (fill: string, size = 16 * 1024): Buffer => Buffer.alloc(size, fill);

  function file(path: string, data: Buffer = content('a'), time = 1_700_000_000): string {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, data);
    utimesSync(full, time, time);
    return full;
  }

  const search = (request: Partial<DuplicateSearchRequest> = {}, hooks: FindHooks = {}) =>
    findDuplicates({ folders: [root], extraFiles: [], excluded: [], minBytes: MIN, ...request }, hooks);

  const found = (result: DuplicateSearchResult): string[][] =>
    result.groups.map((group) => group.files.map((entry) => relative(root, entry.path).replaceAll('\\', '/')));

  it('finds equal files and leaves small and empty ones', async () => {
    file('one/a.bin');
    file('two/b.bin');
    file('small1', content('s', 4096));
    file('small2', content('s', 4096));
    file('empty1', Buffer.alloc(0));
    file('empty2', Buffer.alloc(0));
    const result = await search();
    expect(found(result)).toEqual([['one/a.bin', 'two/b.bin']]);
    expect(result).toMatchObject({ files: 2, skipped: 0, stopped: false });
    expect(result.groups[0]!.bytes).toBe(16 * 1024);
    expect(result.groups[0]!.id).toHaveLength(64);
    expect(found(await search({ minBytes: 0 }))).toHaveLength(2);
  });

  it('tells files apart that differ only in the middle', async () => {
    const size = 3 * 1024 * 1024;
    const other = content('a', size);
    other[size / 2] = 1;
    file('a.bin', content('a', size));
    file('b.bin', other);
    file('c.bin', content('a', size));
    const progress: number[][] = [];
    const result = await search(
      {},
      { progressIntervalMs: 0, onProgress: (p) => progress.push([p.doneBytes, p.totalBytes]) },
    );
    expect(found(result)).toEqual([['a.bin', 'c.bin']]);
    expect(progress.at(-1)).toEqual([3 * size, 3 * size]);
  });

  it('counts two names of one file and overlapping folders once', async () => {
    const first = file('sub/a.bin');
    linkSync(first, join(root, 'sub', 'link.bin'));
    expect((await search()).groups).toEqual([]);
    file('sub/b.bin');
    const result = await search({
      folders: [root, join(root, 'sub'), join(root, 'SUB')],
      extraFiles: [first.toUpperCase()],
    });
    expect(result.files).toBe(2);
    expect(found(result)[0]).toHaveLength(2);
  });

  it('does not follow junctions or symbolic links', async () => {
    file('real/a.bin');
    const outside = mkdtempSync(join(tmpdir(), 'dust-outside-'));
    try {
      writeFileSync(join(outside, 'b.bin'), content('a'));
      symlinkSync(outside, join(root, 'junction'), 'junction');
      try {
        symlinkSync(join(outside, 'b.bin'), join(root, 'symlink.bin'), 'file');
      } catch {
        // Not permitted without developer mode; the junction is still tested.
      }
      expect((await search()).files).toBe(1);
      const through = await search({
        folders: [root, join(root, 'junction')],
        extraFiles: [join(root, 'junction', 'b.bin')],
      });
      expect(through.files).toBe(1);
    } finally {
      rmSync(join(root, 'junction'), { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('leaves projects and programs alone below a requested folder', async () => {
    file('keep/setup.exe');
    const inside = [
      file('node/src/x.bin'),
      file('git/x.bin'),
      file('rust/x.bin'),
      file('dotnet/x.bin'),
      file('program/data/x.bin'),
    ];
    file('node/package.json', content('p', 10));
    file('git/.git', content('g', 10));
    file('rust/Cargo.toml', content('c', 10));
    file('dotnet/app.sln', content('s', 10));
    file('program/engine.dll', content('d', 10));
    file('keep/x.bin');
    expect(found(await search({ extraFiles: inside }))).toEqual([['keep/x.bin', 'keep/setup.exe']]);
    // Asked for by name, the folder is looked at, also when another folder above skipped it.
    const asked = await search({ folders: [root, join(root, 'program')] });
    expect(found(asked)[0]).toContain('program/data/x.bin');
  });

  it('skips excluded, dot, synced and system folders and private kinds of files', async () => {
    file('ok/a.bin');
    file('ok/b.bin');
    const no = [
      file('Excluded/a.bin'),
      file('.cache/a.bin'),
      file('node_modules/a.bin'),
      file('OneDrive - Work/a.bin'),
      file('steamapps/common/a.bin'),
      file('ok/data.sqlite'),
      file('ok/mail.pst'),
      file('ok/key.pfx'),
      file('ok/disk.vhdx'),
      file('ok/lib.sys'),
    ];
    const result = await search({ excluded: [join(root, 'EXCLUDED').toUpperCase()], extraFiles: no });
    expect(found(result)).toEqual([['ok/a.bin', 'ok/b.bin']]);
    expect(result.files).toBe(2);
  });

  it('never opens a file that is only in the cloud', async () => {
    file('a.bin');
    file('b.bin');
    file('empty-on-disk.bin');
    file('recall.bin');
    const opened: string[] = [];
    const result = await search(
      {},
      {
        lstat: (path) => {
          const stat = lstatSync(path);
          if (path.endsWith('empty-on-disk.bin')) stat.blocks = 0;
          return stat;
        },
        attributes: (path) => (path.endsWith('recall.bin') ? 0x400000 : null),
        open: (path) => {
          opened.push(path);
          return open(path, 'r');
        },
      },
    );
    expect(found(result)).toEqual([['a.bin', 'b.bin']]);
    expect(result).toMatchObject({ files: 2, skipped: 0 });
    expect(opened.filter((path) => /empty-on-disk|recall/.test(path))).toEqual([]);
  });

  it.runIf(process.platform === 'win32')('reads the attributes of Windows', () => {
    const attributes = fileAttributes(file('a.bin'));
    expect(attributes).toEqual(expect.any(Number));
    expect(fileAttributes(join(root, 'missing'))).toBeNull();
  });

  it('keeps a group whose last file was just read when it is stopped', async () => {
    file('a.bin');
    file('b.bin');
    let chunks = 0;
    const result = await search({}, { shouldStop: () => chunks === 2, onChunk: () => (chunks += 1) });
    expect(result.stopped).toBe(true);
    expect(found(result)).toEqual([['a.bin', 'b.bin']]);
  });

  it('skips a file that changes while it is read and one that cannot be read', async () => {
    file('a.bin');
    file('b.bin');
    file('changes.bin');
    file('locked.bin');
    let changed = false;
    const result = await search(
      {},
      {
        onChunk: (path) => {
          if (changed || !path.endsWith('changes.bin')) return;
          changed = true;
          appendFileSync(path, 'more');
        },
        open: (path) => (path.endsWith('locked.bin') ? Promise.reject(new Error('EBUSY')) : open(path, 'r')),
      },
    );
    expect(found(result)).toEqual([['a.bin', 'b.bin']]);
    expect(result.skipped).toBe(2);
  });

  it('puts the copy to keep first and the biggest saving on top', async () => {
    file('old.bin', content('a'), 1_600_000_000);
    file('new.bin', content('a'), 1_700_000_000);
    file('Downloads/a.bin', content('b'));
    file('zz/long-name.bin', content('b'));
    file('c.bin', content('b'));
    file('d.bin', content('b'));
    const result = await search();
    expect(found(result)).toEqual([
      ['c.bin', 'd.bin', 'zz/long-name.bin', 'Downloads/a.bin'],
      ['new.bin', 'old.bin'],
    ]);
  });

  it('keeps the finished groups when it is stopped in the middle of a file', async () => {
    const big = 4 * 1024 * 1024;
    file('big1.bin', content('b', big));
    file('big2.bin', content('b', big));
    file('small1.bin');
    file('small2.bin');
    let stop = false;
    const result = await search(
      {},
      {
        shouldStop: () => stop,
        onChunk: (path) => {
          if (path.endsWith('small1.bin')) stop = true;
        },
      },
    );
    expect(result.stopped).toBe(true);
    expect(found(result)).toEqual([['big1.bin', 'big2.bin']]);
  });

  it('knows whether a copy is still the one that was compared', async () => {
    file('a.bin');
    file('b.bin');
    const group = (await search()).groups[0]!;
    const [first, second] = group.files;
    expect(isUnchangedCopy(first!, group.bytes)).toBe(true);
    expect(isUnchangedCopy(first!, group.bytes + 1)).toBe(false);
    utimesSync(first!.path, 1_800_000_000, 1_800_000_000);
    expect(isUnchangedCopy(first!, group.bytes)).toBe(false);
    rmSync(second!.path);
    expect(isUnchangedCopy(second!, group.bytes)).toBe(false);
  });

  it('works in a worker thread, stops and reports a crash', async () => {
    file('a.bin');
    file('b.bin');
    const request = { folders: [root], extraFiles: [], excluded: [], minBytes: MIN };
    const progress: string[] = [];
    const result = await searchDuplicates(request, { ...worker, onProgress: (p) => progress.push(p.phase) });
    expect(found(result)).toEqual([['a.bin', 'b.bin']]);
    expect(progress.length).toBeGreaterThan(0);

    const controller = new AbortController();
    controller.abort();
    expect((await searchDuplicates(request, { ...worker, signal: controller.signal })).stopped).toBe(true);

    const later = new AbortController();
    const running = searchDuplicates(request, { ...worker, signal: later.signal });
    later.abort();
    expect((await running).stopped).toBe(true);

    await expect(searchDuplicates(request, { workerPath: join(root, 'missing.cjs') })).rejects.toThrow();
  }, 30_000);
});
