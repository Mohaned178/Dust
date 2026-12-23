import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkDeletable } from '../src/cleaner/guard';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import type { RuleEnv } from '../src/rules/paths';
import type { RuleContext } from '../src/rules/types';
import { findSpaceNotes, largeFilesRule } from '../src/rules/inventory/large-files';
import { Fixture } from './fixtures';
import { profileEnv, put, scannedContext } from './rule-coverage-fixtures';

const SIZE = 5_000;

describe('large files', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  const file = (rel: string): string => put(fixture, rel, Buffer.alloc(SIZE, 1), 30);

  async function context(paths: string[], probe = createNodeFsProbe()): Promise<RuleContext> {
    const ctx = await scannedContext(fixture, []);
    return { ...ctx, probe, notableFiles: paths.map((path) => ({ path, size: SIZE, mtimeMs: 1 })) };
  }

  async function offered(paths: string[], ctx?: RuleContext): Promise<string[]> {
    const rule = largeFilesRule(env, {
      minBytes: 1_000,
      personalFolders: [],
      syncedFolders: [join(fixture.root, 'Synced')],
    });
    const matches = await rule.match(ctx ?? (await context(paths)));
    expect(matches.every((match) => match.grade === 'review' && match.bytes === SIZE)).toBe(true);
    return matches.map((match) => match.path);
  }

  it('lists any kind of file in personal folders, and complete files elsewhere', async () => {
    const mine = [
      'user/Downloads/Setup.exe',
      'user/Videos/film.mkv',
      'user/Documents/a/data.bin',
      'Media/film.mp4',
    ].map(file);
    expect(await offered(mine)).toEqual(mine);
    // The plan can still delete exactly these, also inside a protected personal folder.
    const guard = { userProfile: env.userProfile, knownFolders: [], exemptExact: [mine[0]!] };
    expect(checkDeletable(mine[0]!, guard).allowed).toBe(true);
    expect(checkDeletable(mine[1]!, guard).allowed).toBe(false);
  });

  it('never lists parts of programs, Windows, projects, synced folders or program data', async () => {
    file('Games/Racer/racer.exe');
    file('work/app/package.json');
    const parts = [
      'Games/Racer/movies/intro.mp4',
      'Program Files/App/data.zip',
      'Windows/image.iso',
      'ProgramData/App/setup.zip',
      'user/AppData/Local/App/model.zip',
      'user/.tool/archive.tar',
      'work/app/assets/film.mp4',
      'user/Documents/site/node_modules/x/tool.exe',
      'user/OneDrive/film.mp4',
      'Synced/film.mp4',
      'Media/unknown.bin',
      'user/Documents/vm/disk.vhdx',
    ].map(file);
    expect(await offered(parts)).toEqual([]);
  });

  it('leaves out files that are only in the cloud or are gone', async () => {
    const cloud = file('user/Documents/cloud.mp4');
    const real = createNodeFsProbe();
    const probe = {
      ...real,
      stat: (path: string) => {
        const stat = real.stat(path);
        if (stat !== null && path === cloud) stat.blocks = 0;
        return stat;
      },
    };
    const paths = [cloud, join(env.userProfile, 'Documents', 'gone.mp4')];
    expect(await offered(paths, await context(paths, probe))).toEqual([]);
  });

  it('shows virtual disks and earlier Windows folders without offering them', async () => {
    const disk = file('user/AppData/Local/Linux/ext4.vhdx');
    const notes = findSpaceNotes(await context([disk]), 1_000);
    expect(notes).toMatchObject([{ path: disk, bytes: SIZE, kind: 'virtual-disk', grade: 'review' }]);

    const tree = new AggregateTree();
    const folder = (path: string, bytes: number) =>
      tree.addFolder({
        path,
        bytes,
        allocatedBytes: bytes,
        fileCount: 1,
        folderCount: 0,
        linkCount: 0,
        newestMtimeMs: 1,
        errorCount: 0,
        partial: false,
      });
    folder('X:\\Windows.old', 9_000);
    folder('X:\\$WINDOWS.~BT', 8_000);
    folder('X:\\Windows', 90_000);
    folder('X:\\', 107_000);
    const found = findSpaceNotes({ root: 'X:\\', tree, markers: [], probe: createNodeFsProbe() }, 1_000);
    expect(found.map((note) => [note.path, note.kind])).toEqual([
      ['X:\\Windows.old', 'old-windows'],
      ['X:\\$WINDOWS.~BT', 'old-windows'],
    ]);
  });
});
