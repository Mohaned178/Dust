import { describe, expect, it } from 'vitest';
import type { FolderRecord, Marker } from '../src/model/types';
import { createExclusionMatcher } from '../src/scanner/exclusions';
import { MftUnavailableError, decodeRunlist, parseBootSector, scanMft } from '../src/scanner/mft';
import { CLUSTER, buildImage, imageReader, type ImageOptions } from './mft-image';

const ROOT = 'X:\\';
const T1 = 1_700_000_000_000;
const T2 = 1_750_000_000_000;

function scan(options: ImageOptions, extra: { paths?: string[]; abort?: boolean } = {}) {
  const folders = new Map<string, FolderRecord>();
  const markers: Marker[] = [];
  const result = scanMft({
    root: ROOT,
    reader: imageReader(buildImage(options)),
    exclusions: createExclusionMatcher({ paths: extra.paths }),
    shouldAbort: () => extra.abort === true,
    onFolder: (record) => folders.set(record.path, record),
    onMarker: (marker) => markers.push(marker),
  });
  return { result, folders, markers };
}

describe('scanMft', () => {
  it('rebuilds folder totals from MFT records', () => {
    const { result, folders } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'data' }] },
        { index: 17, size: 10_000, mtimeMs: T1, names: [{ parent: 16, name: 'big.bin' }] },
        { index: 18, size: 3, resident: true, mtimeMs: T2, names: [{ parent: 16, name: 'tiny.txt' }] },
        { index: 19, dir: true, names: [{ parent: 16, name: 'sub' }] },
        { index: 20, size: 5000, mtimeMs: T1, names: [{ parent: 19, name: 'deep.bin' }] },
        { index: 21, size: 7, resident: true, names: [{ parent: 5, name: 'root.txt' }] },
      ],
    });

    expect(folders.get('X:\\data\\sub')).toEqual({
      path: 'X:\\data\\sub',
      bytes: 5000,
      allocatedBytes: 2 * CLUSTER,
      fileCount: 1,
      folderCount: 0,
      linkCount: 0,
      newestMtimeMs: T1,
      errorCount: 0,
      partial: false,
    });
    expect(folders.get('X:\\data')).toMatchObject({
      bytes: 15_003,
      allocatedBytes: 5 * CLUSTER,
      fileCount: 3,
      folderCount: 1,
      newestMtimeMs: T2,
    });
    expect(result.rootRecord).toMatchObject({ path: ROOT, bytes: 15_010, fileCount: 4, folderCount: 2 });
    expect(result.filesScanned).toBe(4);
    expect(result.bytesSeen).toBe(15_010);
    expect(result.aborted).toBe(false);
  });

  it('emits children before their parents', () => {
    const order: string[] = [];
    scanMft({
      root: ROOT,
      reader: imageReader(
        buildImage({
          records: [
            { index: 16, dir: true, names: [{ parent: 5, name: 'a' }] },
            { index: 17, dir: true, names: [{ parent: 16, name: 'b' }] },
            { index: 18, dir: true, names: [{ parent: 17, name: 'c' }] },
          ],
        }),
      ),
      exclusions: createExclusionMatcher(),
      onFolder: (record) => order.push(record.path),
    });
    expect(order).toEqual(['X:\\a\\b\\c', 'X:\\a\\b', 'X:\\a']);
  });

  it('never lists NTFS metafiles or $Extend contents', () => {
    const { result, folders } = scan({
      records: [{ index: 24, size: 4096, names: [{ parent: 11, name: '$UsnJrnl' }] }],
    });
    expect(result.rootRecord.fileCount).toBe(0);
    expect(result.rootRecord.folderCount).toBe(0);
    expect(folders.size).toBe(0);
  });

  it('counts reparse points as links and does not descend into them', () => {
    const { result, folders } = scan({
      records: [
        { index: 16, dir: true, reparse: true, names: [{ parent: 5, name: 'junction' }] },
        { index: 17, size: 9999, names: [{ parent: 16, name: 'behind.bin' }] },
        { index: 18, size: 100, reparse: true, names: [{ parent: 5, name: 'placeholder.docx' }] },
      ],
    });
    expect(folders.has('X:\\junction')).toBe(false);
    expect(result.rootRecord).toMatchObject({ linkCount: 2, fileCount: 0, bytes: 0, folderCount: 0 });
  });

  it('counts and descends tagged entries that are not links, and reports managed folders once', () => {
    const cloud = 0x9000_601a;
    const dedup = 0x8000_0013;
    const tagged = (index: number, parent: number, name: string, reparseTag: number) => ({
      index,
      size: 5000,
      reparse: true,
      reparseTag,
      names: [{ parent, name }],
    });
    const { result, folders, markers } = scan({
      records: [
        { index: 16, dir: true, reparse: true, reparseTag: cloud, names: [{ parent: 5, name: 'OneDrive' }] },
        tagged(17, 16, 'a.docx', cloud),
        tagged(18, 16, 'b.docx', cloud),
        { index: 19, dir: true, names: [{ parent: 5, name: 'plain' }] },
        tagged(20, 19, 'deduplicated.bin', dedup),
        { index: 21, dir: true, reparse: true, reparseTag: 0xa000_0003, names: [{ parent: 5, name: 'junction' }] },
        { index: 22, size: 9, names: [{ parent: 21, name: 'ghost.txt' }] },
        { ...tagged(23, 5, 'unknown', cloud), reparseNonResident: true },
        { index: 24, size: 9, reparse: false, attributes: 0x400, names: [{ parent: 5, name: 'no-tag' }] },
        tagged(25, 5, 'in-root.txt', cloud),
      ],
    });

    expect(folders.get('X:\\OneDrive')).toMatchObject({ bytes: 10_000, fileCount: 2, linkCount: 0 });
    expect(folders.get('X:\\plain')).toMatchObject({ bytes: 5000, fileCount: 1 });
    expect(folders.has('X:\\junction')).toBe(false);
    expect(result.rootRecord).toMatchObject({ bytes: 20_000, fileCount: 4, folderCount: 2, linkCount: 3 });
    expect(markers).toEqual([
      { kind: 'managed-folder', path: 'X:\\OneDrive' },
      { kind: 'managed-folder', path: ROOT },
    ]);
  });

  it('reads a tag that sits in an extension record', () => {
    const { result, markers } = scan({
      records: [
        { index: 16, size: 100, reparse: true, names: [{ parent: 5, name: 'a.docx' }] },
        { index: 17, baseRecord: 16, reparseTag: 0x9000_001a },
      ],
    });
    // The base record's own all-zero value is replaced by the later one.
    expect(result.rootRecord).toMatchObject({ fileCount: 1, linkCount: 0, bytes: 100 });
    expect(markers).toEqual([{ kind: 'managed-folder', path: ROOT }]);
  });

  it('counts no bytes for files whose content is elsewhere', () => {
    const recall = 0x40_0000;
    const { result } = scan({
      records: [
        {
          index: 16,
          size: 200 * 1024 * 1024,
          allocated: CLUSTER,
          sparseAllocated: 0,
          attributes: recall,
          reparseTag: 0x9000_001a,
          reparse: true,
          names: [{ parent: 5, name: 'online-only.iso' }],
        },
        { index: 17, size: 30, resident: true, attributes: 0x1000, names: [{ parent: 5, name: 'resident.txt' }] },
        { index: 18, size: 5000, attributes: recall, names: [{ parent: 5, name: 'local.bin' }] },
      ],
    });
    expect(result.rootRecord).toMatchObject({ fileCount: 3, bytes: 5030, allocatedBytes: 2 * CLUSTER });
    expect(result.notableFiles).toEqual([]);
  });

  it('takes the allocation of a compressed system file from its named stream', () => {
    const { result, markers } = scan({
      records: [
        {
          index: 16,
          size: 40_000,
          allocated: 10 * CLUSTER,
          sparseAllocated: 0,
          reparse: true,
          reparseTag: 0x8000_0017,
          wofAllocated: 3 * CLUSTER,
          names: [{ parent: 5, name: 'notepad.exe' }],
        },
      ],
    });
    expect(result.rootRecord).toMatchObject({ fileCount: 1, bytes: 40_000, allocatedBytes: 3 * CLUSTER });
    expect(markers).toEqual([]);
  });

  it('skips excluded names and paths with everything beneath them', () => {
    const { result, folders } = scan(
      {
        records: [
          { index: 16, size: 8 * CLUSTER, names: [{ parent: 5, name: 'pagefile.sys' }] },
          { index: 17, dir: true, names: [{ parent: 5, name: 'System Volume Information' }] },
          { index: 18, size: 50, names: [{ parent: 17, name: 'tracking.log' }] },
          { index: 19, dir: true, names: [{ parent: 5, name: 'skipme' }] },
          { index: 20, size: 70, names: [{ parent: 19, name: 'inner.txt' }] },
          { index: 21, size: 30, names: [{ parent: 5, name: 'kept.txt' }] },
        ],
      },
      { paths: ['X:\\skipme'] },
    );
    expect(folders.size).toBe(0);
    expect(result.rootRecord).toMatchObject({ fileCount: 1, bytes: 30, folderCount: 0 });
  });

  it('ignores deleted records and orphans whose parent record was reused', () => {
    const { result } = scan({
      records: [
        { index: 16, inUse: false, size: 500, names: [{ parent: 5, name: 'deleted.txt' }] },
        { index: 17, dir: true, seq: 4, names: [{ parent: 5, name: 'live' }] },
        { index: 18, size: 600, names: [{ parent: 17, name: 'orphan.txt', parentSeq: 3 }] },
        { index: 19, size: 700, names: [{ parent: 17, name: 'child.txt' }] },
      ],
    });
    expect(result.rootRecord).toMatchObject({ fileCount: 1, bytes: 700, folderCount: 1 });
  });

  it('counts a hard-linked file under every parent but skips DOS short names', () => {
    const { folders } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'a' }] },
        { index: 17, dir: true, names: [{ parent: 5, name: 'b' }] },
        {
          index: 18,
          size: 1000,
          names: [
            { parent: 16, name: 'LONGFI~1.TXT', namespace: 2 },
            { parent: 16, name: 'long file name.txt', namespace: 1 },
            { parent: 17, name: 'link.txt', namespace: 0 },
          ],
        },
      ],
    });
    expect(folders.get('X:\\a')).toMatchObject({ fileCount: 1, bytes: 1000 });
    expect(folders.get('X:\\b')).toMatchObject({ fileCount: 1, bytes: 1000 });
  });

  it('merges attributes from extension records into their base record', () => {
    const { folders } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'dir' }] },
        { index: 17, mtimeMs: T1, names: [{ parent: 16, name: 'frag.bin' }] },
        { index: 18, baseRecord: 17, size: 20_000 },
      ],
    });
    expect(folders.get('X:\\dir')).toMatchObject({ fileCount: 1, bytes: 20_000, newestMtimeMs: T1 });
  });

  it('uses the compressed or sparse allocation when present', () => {
    const { folders } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'd' }] },
        { index: 17, size: 100_000, sparseAllocated: CLUSTER, names: [{ parent: 16, name: 'sparse.vhd' }] },
      ],
    });
    expect(folders.get('X:\\d')).toMatchObject({ bytes: 100_000, allocatedBytes: CLUSTER });
  });

  it('emits project markers with the walker semantics', () => {
    const { markers } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'app' }] },
        { index: 17, size: 2, resident: true, names: [{ parent: 16, name: 'package.json' }] },
        { index: 18, dir: true, names: [{ parent: 16, name: 'node_modules' }] },
        { index: 19, dir: true, names: [{ parent: 18, name: 'dep' }] },
        { index: 20, size: 2, resident: true, names: [{ parent: 19, name: 'package.json' }] },
        { index: 21, dir: true, names: [{ parent: 19, name: 'node_modules' }] },
        { index: 22, dir: true, names: [{ parent: 16, name: '.git' }] },
      ],
    });
    expect(markers.map((marker) => `${marker.kind}:${marker.path}`).sort()).toEqual([
      'git-dir:X:\\app\\.git',
      'node-modules:X:\\app\\node_modules',
      'package-json:X:\\app\\package.json',
    ]);
  });

  it('marks project files under every name they have, but not inside node_modules', () => {
    const file = (index: number, ...names: Array<[number, string]>) => ({
      index,
      size: 2,
      resident: true,
      names: names.map(([parent, name]) => ({ parent, name })),
    });
    const { markers } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'app' }] },
        { index: 17, dir: true, names: [{ parent: 16, name: 'node_modules' }] },
        file(18, [16, 'CARGO.toml']),
        file(19, [16, 'App.CsProj']),
        file(20, [16, '.csproj']),
        file(21, [16, 'pom.xml']),
        file(22, [16, 'Build.Gradle.KTS']),
        file(23, [16, 'requirements.txt']),
        file(24, [16, 'cargo.toml.bak']),
        file(25, [16, 'xpom.xml']),
        file(26, [17, 'Cargo.toml']),
        // A hard link: the second name is a project file, and so is the one outside node_modules.
        file(27, [16, 'notes.md'], [16, 'pyproject.toml']),
        file(28, [17, 'pom.xml'], [16, 'settings.gradle']),
        { index: 29, dir: true, names: [{ parent: 16, name: 'x.csproj' }] },
        { ...file(30, [5, 'pom.xml']), reparse: true },
      ],
    });
    expect(markers.map((marker) => `${marker.kind}:${marker.path}`).sort()).toEqual([
      'cargo-toml:X:\\app\\CARGO.toml',
      'csproj:X:\\app\\.csproj',
      'csproj:X:\\app\\App.CsProj',
      'gradle-build:X:\\app\\Build.Gradle.KTS',
      'gradle-build:X:\\app\\settings.gradle',
      'node-modules:X:\\app\\node_modules',
      'pom-xml:X:\\app\\pom.xml',
      'pyproject:X:\\app\\pyproject.toml',
      'pyproject:X:\\app\\requirements.txt',
    ]);
  });

  it('reports notable files and cache tags with the walker semantics', () => {
    const mb = 1024 * 1024;
    const { result, markers } = scan(
      {
        records: [
          { index: 16, dir: true, names: [{ parent: 5, name: 'node_modules' }] },
          { index: 17, size: 2 * mb, mtimeMs: T1, names: [{ parent: 16, name: 'App.DMP' }] },
          {
            index: 18,
            size: 3 * mb,
            mtimeMs: T2,
            names: [
              { parent: 5, name: 'b.log' },
              { parent: 16, name: 'a.log' },
            ],
          },
          { index: 19, size: mb - 1, names: [{ parent: 5, name: 'small.log' }] },
          { index: 20, dir: true, names: [{ parent: 5, name: 'folder.tmp' }] },
          { index: 21, size: 43, resident: true, names: [{ parent: 16, name: 'CacheDir.TAG' }] },
          { index: 22, size: 9 * mb, names: [{ parent: 5, name: 'link.log' }], reparse: true },
          { index: 23, dir: true, names: [{ parent: 5, name: 'skip' }] },
          { index: 24, size: 9 * mb, names: [{ parent: 23, name: 'x.etl' }] },
          { index: 25, size: 100 * mb, mtimeMs: T1, names: [{ parent: 5, name: 'film.mkv' }] },
          { index: 26, size: 100 * mb - 1, names: [{ parent: 5, name: 'short.mkv' }] },
        ],
      },
      { paths: ['X:\\skip'] },
    );
    expect(result.notableFiles).toEqual([
      { path: 'X:\\film.mkv', size: 100 * mb, mtimeMs: T1 },
      { path: 'X:\\b.log', size: 3 * mb, mtimeMs: T2 },
      { path: 'X:\\node_modules\\a.log', size: 3 * mb, mtimeMs: T2 },
      { path: 'X:\\node_modules\\App.DMP', size: 2 * mb, mtimeMs: T1 },
    ]);
    expect(markers).toContainEqual({ kind: 'cachedir-tag', path: 'X:\\node_modules\\CacheDir.TAG' });
  });

  it('does not track modification times inside node_modules or .git', () => {
    const { folders } = scan({
      records: [
        { index: 16, dir: true, names: [{ parent: 5, name: 'app' }] },
        { index: 17, size: 10, mtimeMs: T1, names: [{ parent: 16, name: 'index.js' }] },
        { index: 18, dir: true, names: [{ parent: 16, name: 'node_modules' }] },
        { index: 19, size: 10, mtimeMs: T2, names: [{ parent: 18, name: 'fresh.js' }] },
      ],
    });
    expect(folders.get('X:\\app\\node_modules')?.newestMtimeMs).toBe(0);
    expect(folders.get('X:\\app')?.newestMtimeMs).toBe(T1);
  });

  it('skips torn records and reports them as errors', () => {
    const { result } = scan({
      records: [
        { index: 16, size: 100, torn: true, names: [{ parent: 5, name: 'torn.bin' }] },
        { index: 17, size: 200, names: [{ parent: 5, name: 'ok.bin' }] },
      ],
    });
    expect(result.errors).toBe(1);
    expect(result.rootRecord).toMatchObject({ fileCount: 1, bytes: 200 });
  });

  it('follows an MFT split across non-contiguous extents', () => {
    const records = Array.from({ length: 40 }, (_, offset) => ({
      index: 16 + offset,
      size: 1000 + offset,
      names: [{ parent: 5, name: `file-${offset}.bin` }],
    }));
    const { result } = scan({ records, fragmentAt: 32 });
    expect(result.rootRecord.fileCount).toBe(40);
    expect(result.rootRecord.bytes).toBe(40 * 1000 + (39 * 40) / 2);
  });

  it('reads in small chunks without losing records', () => {
    const records = Array.from({ length: 30 }, (_, offset) => ({
      index: 16 + offset,
      size: 10,
      names: [{ parent: 5, name: `f${offset}` }],
    }));
    const result = scanMft({
      root: ROOT,
      reader: imageReader(buildImage({ records })),
      exclusions: createExclusionMatcher(),
      chunkBytes: 1024,
    });
    expect(result.rootRecord.fileCount).toBe(30);
  });

  it('returns a partial, aborted result when cancelled', () => {
    const { result, folders } = scan(
      { records: [{ index: 16, size: 10, names: [{ parent: 5, name: 'a' }] }] },
      { abort: true },
    );
    expect(result.aborted).toBe(true);
    expect(result.rootRecord.partial).toBe(true);
    expect(folders.size).toBe(0);
  });

  it('refuses volumes that are not NTFS', () => {
    expect(() => scan({ records: [], bootSignature: 'EXFAT   ' })).toThrow(MftUnavailableError);
  });
});

describe('MFT primitives', () => {
  it('parses boot sector geometry', () => {
    const image = buildImage({ records: [] });
    expect(parseBootSector(image)).toEqual({
      bytesPerSector: 512,
      bytesPerCluster: 4096,
      mftOffset: 4 * 4096,
      recordSize: 1024,
    });
  });

  it('decodes runlists with relative, negative, and sparse runs', () => {
    // 0x21: 1-byte length, 2-byte offset. 0x01: sparse run.
    const runs = Buffer.from([0x21, 0x10, 0x00, 0x01, 0x11, 0x08, 0xf0, 0x01, 0x04, 0x00]);
    expect(decodeRunlist(runs, 0, runs.length)).toEqual([
      { lcn: 256, clusters: 16 },
      { lcn: 240, clusters: 8 },
      { lcn: -1, clusters: 4 },
    ]);
  });
});
