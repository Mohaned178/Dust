import { execFileSync } from 'node:child_process';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { allNodes, diffScans } from '../scripts/scan-diff';
import type { FolderRecord, Marker, ProgressUpdate } from '../src/model/types';
import { sourceNativeScannerPath } from '../src/scan/native-path';
import { NativeScanDecoder, replayNativeTree, startNativeScan } from '../src/scan/native-scan';
import type { ExclusionConfig } from '../src/scanner/exclusions';
import { ScanSession, ScanUnreadableError } from '../src/scanner/session';
import type { ScanResult } from '../src/scanner/session';
import { Fixture } from './fixtures';

const onWindows = process.platform === 'win32';
const exePath = sourceNativeScannerPath();
const pool = {
  workers: 2,
  workerPath: join(import.meta.dirname, '..', 'src', 'scan', 'worker-entry.ts'),
  execArgv: ['--import', 'tsx'],
};

// --- a scanner output written by hand -------------------------------------

function frame(type: number, payload: Buffer): Buffer {
  const head = Buffer.alloc(5);
  head.writeUInt8(type);
  head.writeUInt32LE(payload.length, 1);
  return Buffer.concat([head, payload]);
}

function named(op: number, name: string): Buffer {
  const wide = [...name].some((char) => char.charCodeAt(0) > 0xff);
  const head = Buffer.alloc(3);
  head.writeUInt8(op | (wide ? 16 : 0));
  head.writeUInt16LE(name.length, 1);
  return Buffer.concat([head, Buffer.from(name, wide ? 'utf16le' : 'latin1')]);
}

function leave(bytes: number, partial = false): Buffer {
  const out = Buffer.alloc(41);
  out.writeUInt8(2 | (partial ? 16 : 0));
  [bytes, bytes * 2, 1_750_000_000_123.25].forEach((value, index) => out.writeDoubleLE(value, 1 + index * 8));
  [1, 2, 3, 4].forEach((value, index) => out.writeUInt32LE(value, 25 + index * 4));
  return out;
}

function endFrame(folders: number, markers: number, notable: number): Buffer {
  const out = Buffer.alloc(33);
  out.writeUInt32LE(folders, 1);
  out.writeUInt32LE(markers, 5);
  out.writeUInt32LE(notable, 9);
  out.writeDoubleLE(1, 13);
  out.writeDoubleLE(6_000_000_000, 21);
  out.writeUInt32LE(4, 29);
  return frame(3, out);
}

const HEADER = Buffer.concat([Buffer.from('DUSTSCAN'), Buffer.from([6, 0, 0, 0])]);
const PROGRESS = (() => {
  const fixed = Buffer.alloc(28);
  fixed.writeDoubleLE(7, 0);
  fixed.writeDoubleLE(5_000_000_000, 8);
  fixed.writeUInt32LE(3, 16);
  fixed.writeUInt32LE(1, 20);
  fixed.writeUInt32LE(1, 24);
  const area = Buffer.alloc(10);
  area.writeDoubleLE(4_000_000_000, 0);
  area.writeUInt16LE(2, 8);
  return frame(1, Buffer.concat([fixed, area, Buffer.from('é日', 'utf16le'), Buffer.from('C:\\é日', 'utf16le')]));
})();
const TREE = [
  frame(
    2,
    Buffer.concat([named(1, ''), named(3, 'package.json'), named(1 | 32, 'node_modules'), leave(1), named(1, '日本')]),
  ),
  frame(
    2,
    Buffer.concat([
      named(4, 'CACHEDIR.TAG'),
      named(1, 'empty'),
      leave(0),
      named(4, 'cachedir.tag'),
      leave(2, true),
      named(1 | 64, '.git'),
      leave(3),
      leave(6_000_000_000, true),
    ]),
  ),
];
const NOTABLE = frame(
  4,
  Buffer.concat(
    [
      { size: 6_000_000_000, mtimeMs: 1_750_000_000_123.25, path: 'C:\\日本\\a.dmp' },
      { size: 1_048_576, mtimeMs: -5, path: 'C:\\b.log' },
    ].map(({ size, mtimeMs, path }) => {
      const head = Buffer.alloc(18);
      head.writeDoubleLE(size, 0);
      head.writeDoubleLE(mtimeMs, 8);
      head.writeUInt16LE(path.length, 16);
      return Buffer.concat([head, Buffer.from(path, 'utf16le')]);
    }),
  ),
);
const OUTPUT = Buffer.concat([HEADER, PROGRESS, ...TREE, NOTABLE, endFrame(5, 5, 2)]);

async function replayAll(tree: Buffer[], root: string) {
  const folders: Array<FolderRecord & { isRoot: boolean }> = [];
  const markers: Marker[] = [];
  await replayNativeTree(tree, root, {
    onFolder: (record, isRoot) => folders.push({ ...record, isRoot }),
    onMarker: (marker) => markers.push(marker),
  });
  return { folders, markers };
}

describe('native scan decoder', () => {
  it('reads the same result when the output is split at any byte', async () => {
    const whole = new NativeScanDecoder();
    whole.push(OUTPUT);
    const expected = await replayAll(whole.finish()!.tree, 'C:\\');

    for (let split = 0; split <= OUTPUT.length; split += 1) {
      const updates: ProgressUpdate[] = [];
      const decoder = new NativeScanDecoder((update) => updates.push(update));
      decoder.push(OUTPUT.subarray(0, split));
      decoder.push(OUTPUT.subarray(split));
      const output = decoder.finish();
      expect(output).toMatchObject({ aborted: false, filesScanned: 1, bytesSeen: 6_000_000_000, errors: 4 });
      expect(output!.notableFiles).toEqual([
        { path: 'C:\\日本\\a.dmp', size: 6_000_000_000, mtimeMs: 1_750_000_000_123.25 },
        { path: 'C:\\b.log', size: 1_048_576, mtimeMs: -5 },
      ]);
      expect(await replayAll(output!.tree, 'C:\\')).toEqual(expected);
      expect(updates).toEqual([
        {
          filesScanned: 7,
          bytesSeen: 5_000_000_000,
          dirsCompleted: 3,
          errors: 1,
          areas: [{ name: 'é日', bytes: 4_000_000_000 }],
          currentPath: 'C:\\é日',
        },
      ]);
    }

    const bytewise = new NativeScanDecoder();
    for (let at = 0; at < OUTPUT.length; at += 1) bytewise.push(OUTPUT.subarray(at, at + 1));
    expect(await replayAll(bytewise.finish()!.tree, 'C:\\')).toEqual(expected);
  });

  it('gives folders children first, the root last, and markers with full paths', async () => {
    const decoder = new NativeScanDecoder();
    decoder.push(OUTPUT);
    const { folders, markers } = await replayAll(decoder.finish()!.tree, 'C:\\x');

    expect(folders.map((folder) => folder.path)).toEqual([
      'C:\\x\\node_modules',
      'C:\\x\\日本\\empty',
      'C:\\x\\日本',
      'C:\\x\\.git',
      'C:\\x',
    ]);
    expect(folders.map((folder) => folder.isRoot)).toEqual([false, false, false, false, true]);
    expect(folders[2]).toEqual({
      path: 'C:\\x\\日本',
      bytes: 2,
      allocatedBytes: 4,
      newestMtimeMs: 1_750_000_000_123.25,
      fileCount: 1,
      folderCount: 2,
      linkCount: 3,
      errorCount: 4,
      partial: true,
      isRoot: false,
    });
    expect(markers).toEqual([
      { kind: 'package-json', path: 'C:\\x\\package.json' },
      { kind: 'node-modules', path: 'C:\\x\\node_modules' },
      { kind: 'cachedir-tag', path: 'C:\\x\\日本\\CACHEDIR.TAG' },
      { kind: 'cachedir-tag', path: 'C:\\x\\日本\\cachedir.tag' },
      { kind: 'git-dir', path: 'C:\\x\\.git' },
    ]);
  });

  it('reports managed folders, the root among them, and counts them as markers', async () => {
    const decoder = new NativeScanDecoder();
    const tree = Buffer.concat([named(1 | 128, ''), named(1 | 128 | 32, 'node_modules'), leave(1), leave(1)]);
    decoder.push(Buffer.concat([HEADER, frame(2, tree), endFrame(2, 3, 0)]));
    const { markers } = await replayAll(decoder.finish()!.tree, 'C:\\x');
    expect(markers).toEqual([
      { kind: 'managed-folder', path: 'C:\\x' },
      { kind: 'node-modules', path: 'C:\\x\\node_modules' },
      { kind: 'managed-folder', path: 'C:\\x\\node_modules' },
    ]);
  });

  it('reads every project file operation as a marker, not as a folder', async () => {
    const names = ['Cargo.toml', '日本.csproj', 'pom.xml', 'build.gradle', 'pyproject.toml'];
    const decoder = new NativeScanDecoder();
    decoder.push(
      Buffer.concat([
        HEADER,
        frame(2, Buffer.concat([named(1, ''), ...names.map((name, index) => named(5 + index, name)), leave(1)])),
        endFrame(1, 5, 0),
      ]),
    );
    const { folders, markers } = await replayAll(decoder.finish()!.tree, 'C:\\x');
    expect(folders.map((folder) => folder.path)).toEqual(['C:\\x']);
    expect(markers).toEqual(
      ['cargo-toml', 'csproj', 'pom-xml', 'gradle-build', 'pyproject'].map((kind, index) => ({
        kind,
        path: `C:\\x\\${names[index]}`,
      })),
    );
  });

  it('never accepts an output that stops early', () => {
    for (let length = 0; length < OUTPUT.length; length += 1) {
      const decoder = new NativeScanDecoder();
      decoder.push(OUTPUT.subarray(0, length));
      expect(decoder.finish()).toBeNull();
    }
  });

  it.each([
    ['another program', Buffer.from('Usage: something else entirely')],
    ['an unknown operation', Buffer.concat([HEADER, frame(2, Buffer.concat([named(1, ''), named(10, 'a')]))])],
    ['another version', Buffer.concat([Buffer.from('DUSTSCAN'), Buffer.from([9, 0, 0, 0])])],
    ['an unknown frame', Buffer.concat([HEADER, frame(9, Buffer.alloc(0))])],
    ['an oversized frame', Buffer.concat([HEADER, Buffer.from([2, 0xff, 0xff, 0xff, 0xff])])],
    ['a folder left twice', Buffer.concat([HEADER, frame(2, Buffer.concat([named(1, ''), leave(1), leave(1)]))])],
    ['two roots', Buffer.concat([HEADER, frame(2, Buffer.concat([named(1, ''), leave(1), named(1, 'b')]))])],
    ['an operation cut off', Buffer.concat([HEADER, frame(2, named(1, 'abc').subarray(0, 4))])],
    ['a missing folder', Buffer.concat([HEADER, ...TREE, NOTABLE, endFrame(6, 5, 2)])],
    ['a missing marker', Buffer.concat([HEADER, ...TREE, NOTABLE, endFrame(5, 6, 2)])],
    ['a missing notable file', Buffer.concat([HEADER, ...TREE, NOTABLE, endFrame(5, 5, 3)])],
    ['a notable file cut off', Buffer.concat([HEADER, frame(4, NOTABLE.subarray(5, NOTABLE.length - 2))])],
    ['a folder never left', Buffer.concat([HEADER, TREE[0]!, endFrame(3, 2, 0)])],
    ['data after the end', Buffer.concat([OUTPUT, PROGRESS])],
  ])('rejects %s', (_label, output) => {
    expect(() => new NativeScanDecoder().push(output)).toThrow();
  });

  it('gives the event loop back while replaying a large tree', async () => {
    const children = Array.from({ length: 1_000 }, (_, index) => Buffer.concat([named(1, `d${index}`), leave(1)]));
    const block = Buffer.concat(children);
    const tree = [named(1, ''), ...Array.from({ length: 60 }, () => block), leave(1)];
    let turns = 0;
    let running = true;
    const count = (): void => {
      turns += 1;
      if (running) setImmediate(count);
    };
    setImmediate(count);
    let folders = 0;
    await replayNativeTree(tree, 'C:\\', {
      onFolder: () => {
        folders += 1;
        const until = performance.now() + 0.001;
        while (performance.now() < until);
      },
      onMarker: () => {},
    });
    running = false;
    expect(folders).toBe(60_001);
    expect(turns).toBeGreaterThan(3);
  });
});

describe('a native scanner that does not work', () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = new Fixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  /** Runs a small Node script in place of the scanner. */
  function standIn(script: string, silentSeconds?: number) {
    const path = fixture.file('stand-in.cjs', script);
    return startNativeScan({
      exePath: process.execPath,
      leadingArgs: [path],
      root: fixture.root,
      clusterSize: 4096,
      threads: 2,
      silentSeconds,
    });
  }

  const write = (data: Buffer, then: string) =>
    `process.stdout.write(Buffer.from('${data.toString('base64')}', 'base64'), () => { ${then} });`;

  it('accepts a complete output', async () => {
    const output = await standIn(write(OUTPUT, 'process.exit(0)')).result;
    expect(output).toMatchObject({ aborted: false, filesScanned: 1 });
  }, 30_000);

  it.each([
    ['stops in the middle of the tree', write(OUTPUT.subarray(0, OUTPUT.length - 20), 'process.exit(0)')],
    ['reports failure after a complete output', write(OUTPUT, 'process.exit(3)')],
    ['prints something else', write(Buffer.from('Access is denied. Contact your administrator.'), '')],
    ['prints nothing', ''],
  ])(
    'gives no result when it %s',
    async (_label, script) => {
      expect(await standIn(script).result).toBeNull();
    },
    30_000,
  );

  it('gives up on a scanner that goes silent', async () => {
    const startedAt = performance.now();
    expect(await standIn(write(HEADER, 'setInterval(() => {}, 1000)'), 2).result).toBeNull();
    expect(performance.now() - startedAt).toBeLessThan(10_000);
  }, 30_000);

  it.runIf(onWindows)(
    'falls back to the TypeScript walker with nothing emitted twice',
    async () => {
      fixture.file('scan/a.txt', 'aaaaa');
      fixture.file('scan/sub/package.json', '{}');
      const root = join(fixture.root, 'scan');
      const notAProgram = fixture.file('not-a-program.exe', 'hello');
      const otherProgram = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'where.exe');

      for (const broken of [join(fixture.root, 'missing.exe'), notAProgram, otherProgram]) {
        const folders: string[] = [];
        const markers: string[] = [];
        const result = await new ScanSession({
          root,
          pool,
          native: { exePath: broken },
          onFolder: (record) => folders.push(record.path),
          onMarker: (marker) => markers.push(marker.path),
        }).start();
        expect(result.method).toBe('walk');
        expect(result.status).toBe('complete');
        expect(result.filesScanned).toBe(2);
        expect(folders).toEqual([join(root, 'sub')]);
        expect(markers).toEqual([join(root, 'sub', 'package.json')]);
      }
    },
    60_000,
  );
});

// These need `npm run build:native`.
const suite = exePath === null ? 'native scanner (skipped: dust-scan.exe is not built)' : 'native scanner';

describe.runIf(exePath !== null)(suite, () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = new Fixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  let lastProgress: ProgressUpdate | undefined;
  const native = (root: string, exclusions?: ExclusionConfig, workers = 4) =>
    new ScanSession({
      root,
      exclusions,
      pool: { ...pool, workers },
      native: { exePath: exePath! },
      onProgress: (update) => {
        lastProgress = update;
      },
    }).start();
  const walk = (root: string, exclusions?: ExclusionConfig) =>
    new ScanSession({ root, exclusions, pool, native: false }).start();

  async function expectSame(root: string, exclusions?: ExclusionConfig): Promise<ScanResult> {
    const actual = await native(root, exclusions);
    const expected = await walk(root, exclusions);
    expect(actual.method).toBe('native');
    expect(expected.method).toBe('walk');
    expect(diffScans(actual, expected)).toEqual([]);
    return actual;
  }

  it('gives the same tree, totals and markers as the TypeScript walker', async () => {
    const old = 1_600_000_000_000;
    fixture.file('a.txt', 'aaaaa', old);
    fixture.file('big.bin', 'x'.repeat(100_000), old + 1.5);
    fixture.file('Exactly.4096', 'x'.repeat(4096), old);
    fixture.dir('empty/inner');
    fixture.file('app/package.json', '{}', old);
    fixture.file('app/Src/index.ts', 'xxxx', old);
    fixture.file('app/node_modules/dep/a.js', 'yyyyyy');
    fixture.file('app/node_modules/dep/package.json', '{}');
    fixture.file('app/node_modules/dep/.git/HEAD', 'ref');
    fixture.file('app/node_modules/dep/node_modules/inner/b.js', 'zz');
    fixture.file('app/.git/objects/00/x', 'object');
    fixture.file('upper/NODE_MODULES/x.js', 'q');
    fixture.file('upper/.GIT/y', 'q');
    fixture.file('upper/PACKAGE.JSON', '{}', old);
    fixture.file('pagefile.sys', 'not counted');
    fixture.file('deep/$RECYCLE.BIN/x', 'not counted');
    fixture.file('deep/.dust-holding/x', 'not counted');
    fixture.file('names/päth ünï/日本語/Ωmega.txt', 'q', old);
    fixture.file('names/emoji 🧹/x.txt', 'q', old);
    fixture.link('junction', fixture.dir('target'));
    fixture.file('target/inside.txt', 'counted once', old);
    const projects = [
      'rust/Cargo.TOML',
      'net/App.CSPROJ',
      'net/.csproj',
      'java/pom.xml',
      'java/build.gradle',
      'java/Build.Gradle.kts',
      'java/sub/settings.gradle',
      'java/sub/settings.gradle.kts',
      'py/PyProject.toml',
      'py/requirements.txt',
      'py/日本.csproj',
    ];
    for (const path of projects) fixture.file(path, 'x', old);
    for (const path of ['near/cargo.toml.bak', 'near/xpom.xml', 'near/a.csproj.user', 'near/xbuild.gradle']) {
      fixture.file(path, 'x', old);
    }
    fixture.dir('near/pom.xml');
    fixture.file('app/node_modules/dep/Cargo.toml', 'x');
    fixture.file('upper/NODE_MODULES/pom.xml', 'x');

    const result = await expectSame(fixture.root);
    expect(lastProgress).toMatchObject({ filesScanned: result.filesScanned, bytesSeen: result.bytesSeen });
    expect(result.tree.get(join(fixture.root, 'app'))!.newestMtimeMs).toBe(old);
    expect(result.tree.get(join(fixture.root, 'junction'))).toBeUndefined();
    expect(result.tree.get(fixture.root)!.linkCount).toBe(1);
    expect(result.markers.length).toBe(7 + projects.length);
  }, 60_000);

  it('reports the same notable files and cache tags', async () => {
    const sized = (rel: string, size: number, mtimeMs = 1_600_000_000_000) =>
      truncateSync(fixture.file(rel, '', mtimeMs), size);
    const mb = 1024 * 1024;
    sized('dumps/App.DMP', 3 * mb);
    sized('dumps/größe.mdmp', 2 * mb);
    sized('logs/b.log', mb);
    sized('logs/a.log', mb);
    sized('logs/Z.log', mb);
    sized('logs/small.log', mb - 1);
    sized('logs/app.log.gz', 5 * mb);
    sized('node_modules/x/build.tmp', 4 * mb);
    sized('film.mkv', 100 * mb);
    sized('pagefile.sys', 4 * mb);
    sized('skipped/x.temp', 4 * mb);
    fixture.dir('folder.log');
    fixture.file('cache/CACHEDIR.TAG', 'Signature: 8a477f597d28d172789f06886806bc55');
    fixture.file('node_modules/x/.cache/cachedir.tag', '');
    fixture.dir('odd/CACHEDIR.TAG');
    fixture.link('link', join(fixture.root, 'dumps'));

    const result = await expectSame(fixture.root, { names: ['skipped'] });
    expect(result.notableFiles.map((file) => file.path.slice(fixture.root.length + 1))).toEqual([
      'film.mkv',
      'node_modules\\x\\build.tmp',
      'dumps\\App.DMP',
      'dumps\\größe.mdmp',
      'logs\\Z.log',
      'logs\\a.log',
      'logs\\b.log',
    ]);
    expect(
      result.markers
        .filter((marker) => marker.kind === 'cachedir-tag')
        .map((marker) => marker.path)
        .sort(),
    ).toEqual([
      join(fixture.root, 'cache', 'CACHEDIR.TAG'),
      join(fixture.root, 'node_modules', 'x', '.cache', 'cachedir.tag'),
    ]);
  }, 60_000);

  it('agrees on roots inside node_modules and .git, a trailing slash and a missing root', async () => {
    fixture.file('node_modules/dep/node_modules/x/package.json', '{}');
    fixture.file('node_modules/dep/Cargo.toml', 'x');
    fixture.file('.git/hooks/pom.xml', 'x');
    fixture.file('.git/hooks/package.json', '{}');
    await expectSame(join(fixture.root, 'node_modules'));
    await expectSame(join(fixture.root, 'node_modules', 'dep'));
    await expectSame(join(fixture.root, '.git', 'hooks'));
    await expectSame(`${fixture.root}\\`);
    const missing = join(fixture.root, 'missing');
    await expect(native(missing)).rejects.toBeInstanceOf(ScanUnreadableError);
    await expect(walk(missing)).rejects.toBeInstanceOf(ScanUnreadableError);
  }, 60_000);

  it('applies configured name and path exclusions the same way', async () => {
    fixture.file('keep/a.txt', 'a');
    fixture.file('Größe/ÄRGER/b.txt', 'b');
    fixture.file('Größe/other/c.txt', 'c');
    fixture.file('skip/d.txt', 'd');
    fixture.file('skip2/e.txt', 'e');
    const exclusions = {
      names: ['ärger', 'E.TXT'],
      paths: [`${fixture.root.toUpperCase()}/SKIP/`, join(fixture.root, 'keep', 'a.txt')],
    };
    const result = await expectSame(fixture.root, exclusions);
    expect(result.filesScanned).toBe(1);
    // A root inside an excluded folder has everything excluded.
    await expectSame(join(fixture.root, 'skip'), { paths: [fixture.root] });
  }, 60_000);

  it('reads paths over 260 characters and names with half a surrogate pair', async () => {
    const long = join(fixture.root, ...Array.from({ length: 8 }, (_, i) => `${i}`.padEnd(60, 'n')));
    mkdirSync(`\\\\?\\${long}`, { recursive: true });
    writeFileSync(`\\\\?\\${join(long, 'file.txt')}`, 'long');
    const result = await expectSame(fixture.root);
    expect(result.tree.get(long)?.fileCount).toBe(1);

    // Node cannot create such a name itself, so PowerShell renames a folder to it.
    const plain = fixture.dir('odd/plain');
    fixture.file('odd/plain/x.txt', 'x');
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `[IO.Directory]::Move($env:FROM, $env:FROM + [char]0xD800 + 'x')`],
      { env: { ...process.env, FROM: plain }, windowsHide: true },
    );
    const odd = await expectSame(join(fixture.root, 'odd'));
    expect(odd.tree.get(`${plain}\ud800x`)?.fileCount).toBe(1);
    expect(odd.errors).toBe(0);
    execFileSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `[IO.Directory]::Move($env:FROM + [char]0xD800 + 'x', $env:FROM)`],
      { env: { ...process.env, FROM: plain }, windowsHide: true },
    );
  }, 90_000);

  it('counts the disk space of a compressed file', async () => {
    const path = fixture.file('packed/zeros.txt', 'a'.repeat(1_000_000));
    execFileSync('compact.exe', ['/c', path], { windowsHide: true, stdio: 'ignore' });
    const result = await expectSame(fixture.root);
    const root = result.tree.get(fixture.root)!;
    expect(root.bytes).toBe(1_000_000);
    expect(root.allocatedBytes).toBeLessThan(1_000_000);
  }, 60_000);

  it('gives the same result with one thread and with many', async () => {
    for (let d = 0; d < 30; d += 1) {
      for (let f = 0; f < 10; f += 1) fixture.file(`dir-${d}/sub-${f % 3}/file-${f}.txt`, 'abc');
    }
    const many = await native(fixture.root, undefined, 16);
    expect(diffScans(await native(fixture.root, undefined, 1), many)).toEqual([]);
    expect(many.filesScanned).toBe(300);
    expect(allNodes(many.tree).get(fixture.root)!.children.length).toBe(30);
  }, 60_000);

  it('leaves the scan to the TypeScript walker when asked to', async () => {
    fixture.file('a.txt', 'a');
    const previous = process.env.DUST_SCAN_METHOD;
    process.env.DUST_SCAN_METHOD = 'walk';
    try {
      expect((await native(fixture.root)).method).toBe('walk');
    } finally {
      if (previous === undefined) delete process.env.DUST_SCAN_METHOD;
      else process.env.DUST_SCAN_METHOD = previous;
    }
  }, 60_000);

  it('stops soon after a cancel and keeps what it read', async () => {
    const root = process.env.SystemRoot ?? 'C:\\Windows';
    let cancelledAt = 0;
    const session = new ScanSession({
      root,
      pool,
      native: { exePath: exePath! },
      onProgress: () => {
        if (cancelledAt > 0) return;
        cancelledAt = performance.now();
        session.cancel();
      },
    });
    const result = await session.start();
    expect(result.method).toBe('native');
    expect(result.status).toBe('cancelled');
    expect(result.tree.get(result.root)?.partial).toBe(true);
    expect(result.tree.size()).toBeGreaterThan(1);
    expect(performance.now() - cancelledAt).toBeLessThan(5_000);
  }, 60_000);

  it('reports a cancel that arrives while folders are being handed over', async () => {
    fixture.file('one/a.txt', 'a');
    fixture.file('two/b.txt', 'b');
    const session = new ScanSession({
      root: fixture.root,
      pool,
      native: { exePath: exePath! },
      onFolder: () => session.cancel(),
    });
    const result = await session.start();
    expect(result.status).toBe('cancelled');
    expect(result.tree.get(fixture.root)).toMatchObject({ partial: true, fileCount: 2 });
  }, 60_000);
});
