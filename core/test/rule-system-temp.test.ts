import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TEMP_KEEP_NEWER_THAN_MS } from '../src/cleaner/action';
import { buildPlan } from '../src/cleaner/plan';
import type { FolderRecord } from '../src/model/types';
import { AggregateTree } from '../src/model/tree';
import { systemTempRule } from '../src/rules/inventory/system-temp';
import { createNodeFsProbe } from '../src/rules/probe';
import type { Rule, RuleContext, RuleMatch } from '../src/rules/types';
import { RuleValidationError, validateRules } from '../src/rules/validate';
import { scanTree } from '../src/scanner/scanner';
import { NodeFsEnumerator } from '../src/scanner/enumerator';
import { Fixture } from './fixtures';

const HOUR = 60 * 60 * 1000;

function record(path: string, overrides: Partial<FolderRecord> = {}): FolderRecord {
  return {
    path,
    bytes: 0,
    allocatedBytes: 0,
    fileCount: 0,
    folderCount: 0,
    linkCount: 0,
    newestMtimeMs: 0,
    errorCount: 0,
    partial: false,
    ...overrides,
  };
}

describe('systemTempRule', () => {
  let fixture: Fixture;
  let env: { temp: string; windowsDir: string; localAppData: string; userProfile: string; programData: string };
  // Files made now are two days old for the rule.
  const clock = Date.now() + 48 * HOUR;
  const guard = { knownFolders: [] as string[], userFolders: ['Documents'] };

  beforeEach(() => {
    fixture = new Fixture();
    env = {
      temp: join(fixture.root, 'Users', 'x', 'AppData', 'Local', 'Temp'),
      windowsDir: join(fixture.root, 'Windows'),
      localAppData: join(fixture.root, 'Users', 'x', 'AppData', 'Local'),
      userProfile: join(fixture.root, 'Users', 'x'),
      programData: join(fixture.root, 'ProgramData'),
    };
  });

  afterEach(() => {
    fixture.cleanup();
  });

  const rule = (overrides: Partial<typeof env> = {}, extra = {}): Rule =>
    systemTempRule({ ...env, ...overrides }, { now: () => clock, guard: { ...guard, ...extra } });
  const context = (tree = new AggregateTree(), probe = createNodeFsProbe()): RuleContext => ({
    root: fixture.root,
    tree,
    markers: [],
    probe,
  });
  const matchesOf = async (target: Rule, ctx = context()): Promise<RuleMatch[]> => target.match(ctx);
  const inTemp = (rel: string): string => `Users/x/AppData/Local/Temp/${rel}`;

  it('offers the user and the Windows Temp folder with the size of their old contents', async () => {
    fixture.file(inTemp('a.tmp'), 'aaaa');
    fixture.file(inTemp('pack/deep/b.tmp'), 'bbbbbb');
    fixture.file(inTemp('new.tmp'), 'new', clock - HOUR);
    fixture.file(inTemp('mixed/old.tmp'), 'old');
    fixture.file(inTemp('mixed/deep/new.tmp'), 'new', clock - HOUR);
    fixture.file('Windows/Temp/c.log', 'cc');

    const matches = await matchesOf(rule());

    expect(matches.map((match) => match.path)).toEqual([join(env.windowsDir, 'Temp'), env.temp]);
    expect(matches[0]).toMatchObject({ bytes: 2, grade: 'safe', adminRequired: true });
    expect(matches[1]).toMatchObject({ bytes: 10, grade: 'safe', recovery: { kind: 'junk' } });
    expect(matches[1]!.evidence).toContain('TEMP');
    expect(matches[1]!.adminRequired).toBeUndefined();
    expect(rule().action).toEqual({ kind: 'delete-path', keepNewerThanMs: TEMP_KEEP_NEWER_THAN_MS });
  });

  it('gives the same size from a finished scan as from the disk', async () => {
    fixture.file(inTemp('pack/deep/b.tmp'), 'bbbbbb');
    fixture.file(inTemp('mixed/new.tmp'), 'new', clock - HOUR);
    const tree = new AggregateTree();
    scanTree({
      root: fixture.root,
      enumerator: new NodeFsEnumerator(),
      isExcluded: () => false,
      onFolder: (folder) => tree.addFolder(folder),
    });
    const probe = createNodeFsProbe();
    const list = vi.spyOn(probe, 'listDirectory');
    expect((await matchesOf(rule(), context(tree, probe)))[0]).toMatchObject({ bytes: 6 });
    // Only the Temp folder itself was read again.
    expect(list.mock.calls.map(([path]) => path)).toEqual([env.temp]);
  });

  it('does not count folders the scan could not read or has not finished', async () => {
    fixture.file(inTemp('unread/a.tmp'), 'aaaa');
    fixture.file(inTemp('unfinished/b.tmp'), 'bbbb');
    fixture.file(inTemp('c.tmp'), 'cc');
    const tree = new AggregateTree();
    tree.addFolder(record(join(env.temp, 'unread'), { bytes: 4, errorCount: 1 }));
    expect((await matchesOf(rule(), context(tree)))[0]).toMatchObject({ bytes: 2 });
  });

  it('measures the folders itself when only the Temp total is known (Quick Clean)', async () => {
    fixture.file(inTemp('pack/a.tmp'), 'aaaa');
    fixture.file(inTemp('mixed/new.tmp'), 'new', clock - HOUR);
    const tree = new AggregateTree();
    tree.addFolder(record(env.temp, { bytes: 7 }));
    expect((await matchesOf(rule(), context(tree)))[0]).toMatchObject({ bytes: 4 });
  });

  it('offers nothing when the folder is missing, empty or only holds new files', async () => {
    expect(await matchesOf(rule())).toEqual([]);
    fixture.dir(inTemp(''));
    expect(await matchesOf(rule())).toEqual([]);
    fixture.file(inTemp('new.tmp'), 'new');
    const live = systemTempRule(env, { guard });
    expect(await matchesOf(live)).toEqual([]);
  });

  it('offers Windows Temp without a size when only an administrator may list it', async () => {
    fixture.file('Windows/Temp/c.log', 'cc');
    fixture.file(inTemp('a.tmp'), 'aaaa');
    const probe = createNodeFsProbe();
    probe.listDirectory = () => {
      throw Object.assign(new Error('denied'), { code: 'EPERM' });
    };
    const matches = await matchesOf(rule(), context(new AggregateTree(), probe));
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ path: join(env.windowsDir, 'Temp'), bytes: 0, adminRequired: true });
  });

  it('offers one match when TEMP is the Windows Temp folder', async () => {
    fixture.file('Windows/Temp/c.log', 'cc');
    expect(await matchesOf(rule({ temp: `${join(env.windowsDir, 'TEMP')}\\` }))).toHaveLength(1);
  });

  it('treats a numbered session folder as the standard place', async () => {
    fixture.file(inTemp('2/a.tmp'), 'aaaa');
    expect(await matchesOf(rule({ temp: join(env.temp, '2') }))).toMatchObject([
      { path: join(env.temp, '2'), grade: 'safe' },
    ]);
  });

  it('offers a custom Temp folder for review only', async () => {
    fixture.file('Work/tmp/a.tmp', 'aaaa');
    const path = join(fixture.root, 'Work', 'tmp');
    for (const temp of [path, `${path}\\`, `  ${path.replaceAll('\\', '/')}//`]) {
      expect(await matchesOf(rule({ temp })), temp).toMatchObject([{ path, bytes: 4, grade: 'review' }]);
    }
  });

  it('does not offer a custom place that may hold other files', async () => {
    fixture.file('Work/a.tmp', 'aaaa');
    fixture.file('Users/x/Documents/Temp/a.tmp', 'aaaa');
    fixture.file('Moved/Temp/a.tmp', 'aaaa');
    const places = ['', '   ', 'Temp', '.\\Temp', 'C:Temp', 'C:\\', join(fixture.root, 'Work'), env.userProfile];
    for (const temp of [...places, join(env.userProfile, 'Documents', 'Temp')]) {
      expect(await matchesOf(rule({ temp })), temp).toEqual([]);
    }
    const moved = { knownFolders: [join(fixture.root, 'Moved')] };
    expect(await matchesOf(rule({ temp: join(fixture.root, 'Moved', 'Temp') }, moved))).toEqual([]);
  });

  it('does not offer a Temp folder that is a junction or is reached through one', async () => {
    fixture.file('real/Temp/a.tmp', 'aaaa');
    const link = fixture.link('Custom/Temp', join(fixture.root, 'real', 'Temp'));
    const parent = fixture.link('Other', join(fixture.root, 'real'));
    expect(await matchesOf(rule({ temp: link }))).toEqual([]);
    expect(await matchesOf(rule({ temp: join(parent, 'Temp') }))).toEqual([]);
  });

  it('resolves an 8.3 short name to the real path', async (ctx) => {
    fixture.file(inTemp('a.tmp'), 'aaaa');
    const short = shortPath(env.temp);
    if (short === null || !short.includes('~')) return ctx.skip();
    expect(await matchesOf(rule({ temp: short }))).toMatchObject([{ path: env.temp, grade: 'safe' }]);
  });

  it('keeps the limit and the grade in the plan, also for an old saved match', async () => {
    fixture.file(inTemp('a.tmp'), 'aaaa');
    const guardOptions = { ...guard, systemRoot: env.windowsDir, userProfile: env.userProfile };
    const plan = await buildPlan([rule()], context(), { guard: guardOptions });
    expect(plan.items).toMatchObject([
      { path: env.temp, grade: 'safe', action: { kind: 'delete-path', keepNewerThanMs: TEMP_KEEP_NEWER_THAN_MS } },
    ]);

    const saved = (path: string): Rule => ({
      ...rule(),
      match: () => [{ path, bytes: 1, grade: 'safe', recovery: { kind: 'junk', reason: 'x' }, evidence: 'saved' }],
    });
    const custom = await buildPlan([saved('T:\\Temp')], context(), { guard: guardOptions });
    expect(custom.items).toMatchObject([{ grade: 'review' }]);
    const blind = await buildPlan([saved('T:\\Projects')], context(), { guard: guardOptions });
    expect(blind.items).toEqual([]);
    expect(blind.refused).toMatchObject([{ reason: 'unsafe-temp-location' }]);
  });

  it('is refused by validation without the limit', () => {
    for (const action of [
      { kind: 'delete-path' as const },
      { kind: 'delete-path' as const, keepNewerThanMs: HOUR },
      { kind: 'empty-recycle-bin' as const },
    ]) {
      expect(() => validateRules([{ ...rule(), action }])).toThrow(RuleValidationError);
    }
    expect(() => validateRules([rule()])).not.toThrow();
  });
});

function shortPath(path: string): string | null {
  const command = `for %I in ("${path}") do @echo %~sI`;
  const result = spawnSync('cmd.exe', ['/d', '/c', command], { encoding: 'utf8', windowsVerbatimArguments: true });
  return result.status === 0 ? result.stdout.trim() : null;
}
