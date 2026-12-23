import type { MachineFolders, Rule, RuleMatch, StartupStore } from '@dust/core';
import { entryId } from '@dust/core';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanMachineItems } from '../src/main/elevated/clean-task';
import type { MachineItemResult } from '../src/main/elevated/protocol';
import { toggleMachineStartup } from '../src/main/elevated/startup-task';

/** The options of every Cleaner that the helper makes. Everything else is the real thing. */
const cleaners = vi.hoisted((): Array<{ contained?: unknown }> => []);
vi.mock('@dust/core', async (importOriginal) => {
  const core = await importOriginal<typeof import('@dust/core')>();
  class RecordedCleaner extends core.Cleaner {
    constructor(options?: ConstructorParameters<typeof core.Cleaner>[0]) {
      super(options);
      cleaners.push(options ?? {});
    }
  }
  return { ...core, Cleaner: RecordedCleaner };
});

// The parts that run with administrator rights, tried on a made-up Windows folder inside a temporary folder.

const DAY = 24 * 60 * 60 * 1000;

describe.runIf(process.platform === 'win32')('cleaning machine-wide items', () => {
  let base = '';
  let folders: MachineFolders;

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(tmpdir(), 'dust-helper-')));
    folders = { windowsDir: join(base, 'Windows'), programData: join(base, 'ProgramData'), programFiles: [] };
    for (const dir of [folders.windowsDir, folders.programData, join(base, 'Users')]) mkdirSync(dir);
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  function put(path: string, ageMs = 0): string {
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, '12345');
    const at = new Date(Date.now() - ageMs);
    utimesSync(path, at, at);
    return path;
  }

  function rule(id: string, matches: Array<Partial<RuleMatch> & { path: string }>): Rule {
    const rest = { bytes: 5, grade: 'safe' as const, recovery: { kind: 'junk' as const, reason: 'x' }, evidence: 'x' };
    return {
      id,
      category: 'logs',
      title: id,
      action: { kind: 'delete-path' },
      match: () => matches.map((match) => ({ ...rest, ...match })),
    };
  }

  async function run(items: Array<{ ruleId: string; path: string }>, rules?: Rule[]): Promise<MachineItemResult[]> {
    const results: MachineItemResult[] = [];
    await cleanMachineItems(items, { folders, createRules: rules === undefined ? undefined : () => rules }, (result) =>
      results.push(result),
    );
    // Every item gets exactly one answer.
    expect(results.map((entry) => entry.index).sort()).toEqual(items.map((_item, index) => index));
    return results.sort((a, b) => a.index - b.index);
  }

  it('finds the items with the real rules and deletes only those asked for', async () => {
    const wer = join(folders.programData, 'Microsoft', 'Windows', 'WER');
    const archived = put(join(wer, 'ReportArchive', 'one', 'a.wer'));
    const queued = put(join(wer, 'ReportQueue', 'two', 'b.wer'));
    const [result] = await run([{ ruleId: 'error-reports', path: join(wer, 'ReportArchive').toUpperCase() }]);
    expect(result).toMatchObject({ status: 'done', deletedBytes: 5, code: null });
    expect(existsSync(archived)).toBe(false);
    expect(existsSync(queued)).toBe(true);
  });

  it('only ever deletes through open handles', async () => {
    cleaners.length = 0;
    const path = join(put(join(folders.programData, 'Junk', 'a.log')), '..');
    await run([{ ruleId: 'junk', path }], [rule('junk', [{ path }])]);
    expect(cleaners.length).toBeGreaterThan(0);
    // Without this a program could swap a folder for a link between the check and the delete.
    for (const options of cleaners) expect(options.contained).toBe(true);
    expect(existsSync(path)).toBe(false);
  });

  it('decides about crash files by their real age', async () => {
    const recent = put(join(folders.windowsDir, 'MEMORY.DMP'), DAY);
    const old = put(join(folders.windowsDir, 'Minidump', 'old.dmp'), 30 * DAY);
    const results = await run([
      { ruleId: 'system-crash-dumps', path: recent },
      { ruleId: 'system-crash-dumps', path: join(folders.windowsDir, 'Minidump') },
    ]);
    // Undo needs the holding area, which does not exist here, so a recent one stays.
    expect(results[0]).toMatchObject({ status: 'failed', code: 'KEPT-FOR-REVIEW' });
    expect(results[1]).toMatchObject({ status: 'done' });
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(old)).toBe(false);
  });

  it('refuses what its own rules do not offer, wherever it is', async () => {
    const inside = put(join(folders.windowsDir, 'System32', 'important.dll'));
    const outside = put(join(base, 'Users', 'photo.jpg'));
    const results = await run([
      { ruleId: 'error-reports', path: inside },
      { ruleId: 'no-such-rule', path: inside },
      { ruleId: 'error-reports', path: outside },
      { ruleId: 'error-reports', path: folders.windowsDir },
      { ruleId: 'recycle-bin', path: join(folders.windowsDir, 'x') },
    ]);
    expect(results.map((entry) => entry.code)).toEqual([
      'NOT-OFFERED',
      'UNKNOWN-RULE',
      'OUTSIDE-MACHINE-FOLDERS',
      'OUTSIDE-MACHINE-FOLDERS',
      'UNKNOWN-RULE',
    ]);
    expect(existsSync(inside) && existsSync(outside)).toBe(true);
  });

  it('refuses even when a rule offers something it should not', async () => {
    const outside = put(join(base, 'Users', 'photo.jpg'));
    const similar = put(join(base, 'Windows-old', 'x.log'));
    const results = await run(
      [
        { ruleId: 'bad', path: outside },
        { ruleId: 'bad', path: similar },
        { ruleId: 'bad', path: folders.programData },
      ],
      [rule('bad', [{ path: outside }, { path: similar }, { path: folders.programData }])],
    );
    expect(new Set(results.map((entry) => entry.code))).toEqual(new Set(['OUTSIDE-MACHINE-FOLDERS']));
    expect(existsSync(outside) && existsSync(similar)).toBe(true);
  });

  it('does not follow a junction on the way to an item', async () => {
    const target = put(join(base, 'Users', 'private', 'WER', 'keep.txt'));
    const link = join(folders.programData, 'Vendor');
    execFileSync('cmd.exe', ['/d', '/c', 'mklink', '/J', link, join(base, 'Users', 'private')], { stdio: 'ignore' });
    const path = join(link, 'WER');
    const [result] = await run([{ ruleId: 'linked', path }], [rule('linked', [{ path }])]);
    expect(result).toMatchObject({ status: 'failed', code: 'LINK' });
    expect(existsSync(target)).toBe(true);
    rmSync(link, { force: true, recursive: false });
  });

  it('reports something that is gone as gone', async () => {
    const path = join(folders.programData, 'Gone');
    const [result] = await run([{ ruleId: 'gone', path }], [rule('gone', [{ path }])]);
    expect(result!.status).toBe('already-gone');
  });
});

describe('changing a machine-wide startup entry', () => {
  function store(run: Partial<Record<'hkcu-run' | 'hklm-run', Array<{ name: string; command: string }>>>) {
    const values = { 'hkcu-run': [], 'hklm-run': [], 'hklm-run-wow64': [], ...run };
    const backups: Array<{ source: 'hklm-run'; raw: string }> = [];
    const writes = vi.fn();
    const none = {
      'hkcu-run': [],
      'hklm-run': [],
      'hklm-run-wow64': [],
      'startup-folder-user': [],
      'startup-folder-common': [],
    };
    const fake = {
      registry: {
        readSnapshot: async () => ({ run: structuredClone(values), backups: [...backups], windowsDisabled: none }),
        writeBackupValue: async (_source: string, _id: string, raw: string) => {
          writes();
          backups.push({ source: 'hklm-run', raw });
        },
        readBackupValue: async () => backups[0]?.raw ?? null,
        deleteRunValue: async () => {
          values['hklm-run'] = [];
        },
      },
      folders: {
        readSnapshot: async () => ({
          shortcuts: { 'startup-folder-user': [], 'startup-folder-common': [] },
          backups: [],
        }),
      },
      windowsDir: 'C:\\Windows',
    } as unknown as StartupStore;
    return { fake, writes, values };
  }

  it('turns off an entry it finds itself', async () => {
    const { fake, values } = store({ 'hklm-run': [{ name: 'Updater', command: 'C:\\Tools\\u.exe' }] });
    const task = { id: entryId('hklm-run', 'Updater'), action: 'disable' as const };
    expect(await toggleMachineStartup(task, fake)).toEqual({ type: 'startup', ok: true });
    expect(values['hklm-run']).toEqual([]);
  });

  it('refuses unknown entries, entries of one user and protected ones', async () => {
    const { fake, writes } = store({
      'hkcu-run': [{ name: 'Mine', command: 'C:\\mine.exe' }],
      'hklm-run': [{ name: 'SecurityHealth', command: 'C:\\Windows\\System32\\SecurityHealthSystray.exe' }],
    });
    const reasonFor = async (id: string) => toggleMachineStartup({ id, action: 'disable' }, fake);
    expect(await reasonFor('0123456789abcdef')).toMatchObject({ ok: false, reason: 'not-found' });
    expect(await reasonFor(entryId('hkcu-run', 'Mine'))).toMatchObject({ ok: false, reason: 'not-found' });
    expect(await reasonFor(entryId('hklm-run', 'SecurityHealth'))).toMatchObject({ ok: false, reason: 'protected' });
    expect(writes).not.toHaveBeenCalled();
  });
});
