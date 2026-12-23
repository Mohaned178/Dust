import { spawn } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { join, toNamespacedPath } from 'node:path';
import koffi from 'koffi';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TEMP_KEEP_NEWER_THAN_MS } from '../src/cleaner/action';
import { Cleaner } from '../src/cleaner/cleaner';
import type { CleanerOptions } from '../src/cleaner/cleaner';
import { CONTAINED_UNAVAILABLE, deleteContained } from '../src/cleaner/contained';
import type { ContainedOptions } from '../src/cleaner/contained';
import type { DeleteOutcome } from '../src/cleaner/executor';
import { HoldingStore } from '../src/cleaner/holding';
import { loadNtCalls } from '../src/cleaner/nt-files';
import type { NtCalls } from '../src/cleaner/nt-files';
import { AggregateTree } from '../src/model/tree';
import { createNodeFsProbe } from '../src/rules/probe';
import { Fixture } from './fixtures';
import { makeMatch, makeRule } from './rule-fixtures';

const HOUR = 60 * 60 * 1000;
const LIMIT = TEMP_KEEP_NEWER_THAN_MS;

/** Opens a file so that nobody else can open or delete it; returns how to let go. */
function lockFile(path: string): () => void {
  const kernel32 = koffi.load('kernel32.dll');
  const createFile = kernel32.func('__stdcall', 'CreateFileW', 'intptr_t', [
    'str16',
    'uint32',
    'uint32',
    'void *',
    'uint32',
    'uint32',
    'void *',
  ]);
  const closeHandle = kernel32.func('__stdcall', 'CloseHandle', 'bool', ['intptr_t']);
  const handle = createFile(path, 0x8000_0000, 0, null, 3, 0, null) as number;
  if (handle === -1) throw new Error(`could not lock ${path}`);
  return () => void closeHandle(handle);
}

describe.runIf(process.platform === 'win32')('deleting through open handles', () => {
  let fixture: Fixture;
  let temp: string;
  let outside: string;
  let open: number;
  let opened: number;
  // Created and changed times cannot be set from here, so the clock moves instead: files made now are two days old.
  const clock = Date.now() + 48 * HOUR;
  const now = (): number => clock;

  /** The real calls, with a count of what is open. */
  function countedCalls(overrides: Partial<NtCalls> = {}): NtCalls {
    const real = { ...loadNtCalls()!, ...overrides };
    return {
      ...real,
      create: (handle, ...rest) => {
        const status = real.create(handle, ...rest);
        if (status < 0x8000_0000) {
          open += 1;
          opened += 1;
        }
        return status;
      },
      close: (handle) => {
        open -= 1;
        return real.close(handle);
      },
    };
  }

  function remove(target: string, options: ContainedOptions = {}): Promise<DeleteOutcome> {
    return deleteContained(target, { now, loadCalls: () => countedCalls(), ...options });
  }

  /** What an attacker does: move the real folder away and put a link to somewhere else in its place. */
  function swap(path: string, target = outside): void {
    renameSync(path, `${path}-moved`);
    symlinkSync(target, path, 'junction');
  }

  interface Attack {
    hook: ContainedOptions['hook'];
    done: () => boolean;
    /** Windows did not allow it: older versions do not let anything in an open folder be renamed. */
    refused: () => boolean;
  }

  function attackWhen(moment: string, at: string, attack: () => void): Attack {
    let done = false;
    let refused = false;
    return {
      hook: (when, where) => {
        if (done || when !== moment || where !== at) return;
        done = true;
        try {
          attack();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EBUSY') throw error;
          refused = true;
        }
      },
      done: () => done,
      refused: () => refused,
    };
  }

  const swapWhen = (moment: string, at: string, path: string): Attack => attackWhen(moment, at, () => swap(path));

  beforeEach(() => {
    fixture = new Fixture();
    temp = fixture.dir('Temp');
    outside = fixture.dir('outside');
    fixture.file('outside/a.tmp', 'precious');
    fixture.file('outside/deep/b.tmp', 'precious');
    open = 0;
    opened = 0;
  });

  afterEach(() => {
    // In every test: what links point to is untouched, every handle is closed, and nothing keeps the folder in use.
    expect(readdirSync(outside).sort()).toEqual(['a.tmp', 'deep']);
    expect(readFileSync(join(outside, 'a.tmp'), 'utf8')).toBe('precious');
    expect(readFileSync(join(outside, 'deep', 'b.tmp'), 'utf8')).toBe('precious');
    expect(open).toBe(0);
    fixture.cleanup();
    expect(existsSync(fixture.root)).toBe(false);
  });

  it('deletes a folder with everything in it, and a single file', async () => {
    fixture.file('Temp/a.tmp', 'aaaa');
    fixture.file('Temp/deep/er/b.tmp', 'bbbbbb');
    fixture.dir('Temp/empty');
    const dump = fixture.file('MEMORY.DMP', '0123456789');

    expect(await remove(temp)).toEqual({ status: 'done', deletedBytes: 10, skippedLocked: 0, errors: [] });
    expect(existsSync(temp)).toBe(false);
    expect(await remove(dump)).toMatchObject({ status: 'done', deletedBytes: 10 });
    expect(existsSync(dump)).toBe(false);
    expect(opened).toBeGreaterThan(5);
  });

  it('reads long lists of names completely', async () => {
    // More than one 64 KB answer from Windows.
    for (let index = 0; index < 600; index += 1) fixture.file(`Temp/${'n'.repeat(100)}-${index}.tmp`, 'x');
    expect(await remove(temp)).toMatchObject({ status: 'done', deletedBytes: 600 });
    expect(existsSync(temp)).toBe(false);
  }, 30_000);

  it('reports a target that is gone', async () => {
    expect(await remove(join(temp, 'nope'))).toMatchObject({ status: 'already-gone', errors: [] });
    expect(await remove(join(temp, 'no', 'pe'))).toMatchObject({ status: 'already-gone', errors: [] });
  });

  it.each(['C:\\', 'relative\\path', '\\\\server\\share\\x', '\\\\?\\C:\\x', 'C:\\Temp\\file:stream'])(
    'refuses %s',
    async (path) => {
      expect(await remove(path)).toMatchObject({ status: 'failed', deletedBytes: 0 });
    },
  );

  describe('with an age limit', () => {
    const limited = { keepNewerThanMs: LIMIT };

    it('deletes old children, keeps new ones and never removes the folder itself', async () => {
      fixture.file('Temp/a.tmp', 'aaaa');
      fixture.file('Temp/pack/deep/b.tmp', 'bbbbbb');
      fixture.file('Temp/mixed/old.tmp', 'old');
      fixture.file('Temp/mixed/one/new.tmp', 'new', clock - HOUR);
      fixture.file('Temp/new.tmp', 'new', clock - HOUR);
      fixture.file('Temp/future.tmp', 'new', clock + HOUR);

      const outcome = await remove(temp, limited);

      expect(outcome).toEqual({ status: 'done', deletedBytes: 10, skippedLocked: 0, errors: [], keptRecent: 3 });
      expect(readdirSync(temp).sort()).toEqual(['future.tmp', 'mixed', 'new.tmp']);
      expect(existsSync(join(temp, 'mixed', 'old.tmp'))).toBe(true);
    });

    it('goes by the created and changed times as well', async () => {
      fixture.file('Temp/setup/extracted.dll', 'x', Date.now() - 100 * HOUR);
      expect(await remove(temp, { ...limited, now: Date.now })).toMatchObject({ deletedBytes: 0, keptRecent: 1 });
      expect(existsSync(join(temp, 'setup', 'extracted.dll'))).toBe(true);
    });

    it('stops when a file turns new between the check and the delete', async () => {
      const file = fixture.file('Temp/pack/a.tmp', 'a');
      const outcome = await remove(temp, {
        ...limited,
        hook: (moment, path) => {
          if (moment === 'open' && path === file) utimesSync(file, clock / 1000, clock / 1000);
        },
      });
      expect(outcome).toMatchObject({ status: 'done', deletedBytes: 0, keptRecent: 1 });
      expect(existsSync(file)).toBe(true);
    });

    it('deletes both names of an old hard-linked file', async () => {
      const first = fixture.file('Temp/a.tmp', 'abcd');
      linkSync(first, join(temp, 'b.tmp'));
      expect(await remove(temp, limited)).toMatchObject({ status: 'done', keptRecent: 0 });
      expect(readdirSync(temp)).toEqual([]);
    });

    it('keeps a session Temp folder that is inside the target', async () => {
      fixture.file('Temp/2/a.tmp', 'a');
      const outcome = await remove(temp, { ...limited, guard: { tempRoots: [join(temp, '2')] } });
      expect(outcome).toMatchObject({ deletedBytes: 0, keptRecent: 1 });
      expect(existsSync(join(temp, '2', 'a.tmp'))).toBe(true);
    });

    it('refuses a limit that means nothing, and a file', async () => {
      const file = fixture.file('Temp/a.tmp', 'a');
      for (const keepNewerThanMs of [0, -1, Number.NaN]) {
        expect(await remove(temp, { keepNewerThanMs })).toMatchObject({ status: 'failed', deletedBytes: 0 });
      }
      expect((await remove(file, limited)).errors[0]?.code).toBe('NOT-A-FOLDER');
      expect(existsSync(file)).toBe(true);
    });
  });

  describe.each([
    ['ordinary', {}],
    ['age-limited', { keepNewerThanMs: LIMIT }],
  ])('links, %s item', (_kind, options) => {
    it('leaves links in the folder alone and reports them', async () => {
      fixture.file('Temp/old.tmp', 'old');
      fixture.link('Temp/top', outside);
      fixture.link('Temp/pack/inner', outside);

      const outcome = await remove(temp, options);

      expect(outcome).toMatchObject({ status: 'partial', deletedBytes: 3 });
      expect(outcome.errors).toHaveLength(2);
      expect(outcome.errors).toEqual(
        expect.arrayContaining([
          { path: join(temp, 'top'), code: 'ELINK' },
          { path: join(temp, 'pack', 'inner'), code: 'ELINK' },
        ]),
      );
      expect(readdirSync(join(temp, 'top')).sort()).toEqual(['a.tmp', 'deep']);
    });

    it('refuses a target that is a link', async () => {
      const link = fixture.link('link', outside);
      expect(await remove(link, options)).toMatchObject({
        status: 'failed',
        errors: [{ path: link, code: 'ELINK' }],
      });
    });

    it('refuses a target below a link', async () => {
      const link = fixture.link('link', outside);
      expect(await remove(join(link, 'deep'), options)).toMatchObject({
        status: 'failed',
        errors: [{ path: join(link, 'deep'), code: 'ELINK' }],
      });
    });

    it.each([
      ['directly in the target', 'deep', ''],
      ['further down', 'one\\two\\deep', 'one\\two'],
    ])('does not follow a folder %s that is swapped after listing', async (_where, rel, parent) => {
      fixture.file(`Temp/${rel}/b.tmp`, 'mine');
      const attack = swapWhen('open', join(temp, rel), join(temp, rel));

      const outcome = await remove(temp, { ...options, hook: attack.hook });

      expect(attack.done()).toBe(true);
      if (attack.refused()) {
        // Nothing was swapped, so its own file is deleted. What lies outside is checked after every test.
        expect(outcome).toMatchObject({ deletedBytes: 4, errors: [] });
        return;
      }
      expect(outcome).toMatchObject({ deletedBytes: 0, errors: [{ path: join(temp, rel), code: 'ELINK' }] });
      expect(existsSync(join(temp, parent, 'deep-moved', 'b.tmp'))).toBe(true);
    });

    it.each(['listed', 'open', 'delete'])(
      'does not follow the folder of a file that is swapped at the moment "%s"',
      async (moment) => {
        const dir = join(temp, 'deep');
        const file = fixture.file('Temp/deep/b.tmp', 'mine');
        let tried = false;
        const outcome = await remove(temp, {
          ...options,
          hook: (when, where) => {
            if (tried || when !== moment || where !== (moment === 'listed' ? dir : file)) return;
            tried = true;
            try {
              swap(dir);
            } catch {
              // Windows does not let a folder be moved while something in it is open.
            }
          },
        });
        expect(tried).toBe(true);
        // The listed file is deleted where it is now, or nothing is.
        expect([0, 4]).toContain(outcome.deletedBytes);
      },
    );

    it('does not follow a parent folder of the target that is swapped while working', async () => {
      fixture.file('parent/target/deep/b.tmp', 'mine');
      fixture.dir('elsewhere/target/deep');
      const precious = fixture.file('elsewhere/target/deep/b.tmp', 'precious');
      const parent = join(fixture.root, 'parent');
      let swapped = false;
      await remove(join(parent, 'target'), {
        ...options,
        hook: () => {
          if (swapped) return;
          swapped = true;
          try {
            swap(parent, join(fixture.root, 'elsewhere'));
          } catch {
            // Not possible while a folder in it is open, which is just as good.
          }
        },
      });
      expect(swapped).toBe(true);
      expect(readFileSync(precious, 'utf8')).toBe('precious');
    });

    it('does not delete a folder that takes the place of a listed file', async () => {
      const file = fixture.file('Temp/x', 'mine');
      const attack = attackWhen('open', file, () => {
        renameSync(file, `${file}-moved`);
        fixture.file('Temp/x/new.tmp', 'new');
      });
      const outcome = await remove(temp, { ...options, hook: attack.hook });
      expect(attack.done()).toBe(true);
      if (attack.refused()) {
        expect(outcome).toMatchObject({ deletedBytes: 4, errors: [] });
        return;
      }
      expect(outcome).toMatchObject({ deletedBytes: 0, errors: [{ path: file, code: 'CHANGED' }] });
      expect(existsSync(join(temp, 'x', 'new.tmp'))).toBe(true);
    });
  });

  it('skips a locked file and deletes the rest', async () => {
    const locked = fixture.file('Temp/deep/locked.tmp', 'locked');
    fixture.file('Temp/deep/free.tmp', 'free');
    const release = lockFile(locked);
    try {
      expect(await remove(temp)).toEqual({
        locked: [locked],
        status: 'partial',
        deletedBytes: 4,
        skippedLocked: 1,
        errors: [],
      });
      expect(await remove(temp, { keepNewerThanMs: LIMIT })).toMatchObject({ status: 'partial', skippedLocked: 1 });
    } finally {
      release();
    }
    expect(readFileSync(locked, 'utf8')).toBe('locked');
  });

  it('leaves a running program and reports it as in use', async () => {
    fixture.dir('Temp/app');
    const exe = join(temp, 'app', 'sleeper.exe');
    copyFileSync(process.execPath, exe);
    fixture.file('Temp/app/free.txt', 'defg');
    const child = spawn(exe, ['-e', "console.log('ready'); setInterval(() => {}, 1000);"], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const exit = new Promise<void>((resolve) => child.on('exit', () => resolve()));
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('sleeper never became ready')), 15_000);
        child.on('error', reject);
        child.stdout?.on('data', () => {
          clearTimeout(timer);
          resolve();
        });
      });
      expect(await remove(temp)).toMatchObject({ status: 'partial', skippedLocked: 1, deletedBytes: 4 });
      expect(existsSync(exe)).toBe(true);
    } finally {
      child.kill();
      await exit;
    }
  }, 30_000);

  it('counts a file that another program holds back as in use, without waiting for it', async () => {
    const file = fixture.file('Temp/a.tmp', 'a');
    const real = loadNtCalls()!;
    const wanted = Buffer.from('a.tmp', 'utf16le');
    const loadCalls = (): NtCalls =>
      countedCalls({
        create: (handle, access, root, name, ...rest) => {
          const status = real.create(handle, access, root, name, ...rest);
          // STATUS_OPLOCK_BREAK_IN_PROGRESS comes with an open handle.
          return status === 0 && (access & 0x1_0000) !== 0 && name.equals(wanted) ? 0x108 : status;
        },
      });
    expect(await remove(temp, { loadCalls })).toMatchObject({ status: 'partial', skippedLocked: 1, deletedBytes: 0 });
    expect(existsSync(file)).toBe(true);
  });

  it('deletes read-only files and folders, without touching other names of the file', async () => {
    const file = fixture.file('Temp/deep/read-only.tmp', 'abcd');
    const other = join(fixture.root, 'other-name.tmp');
    linkSync(file, other);
    chmodSync(file, 0o444);
    expect(await remove(temp)).toMatchObject({ status: 'done', deletedBytes: 4, skippedLocked: 0 });
    expect(existsSync(temp)).toBe(false);
    expect(readFileSync(other, 'utf8')).toBe('abcd');
    expect(statSync(other).mode & 0o200).toBe(0);
    chmodSync(other, 0o666);
  });

  it('uses the older delete call where the newer one is missing, and then leaves read-only files', async () => {
    fixture.file('Temp/deep/a.tmp', 'abcd');
    const readOnly = fixture.file('Temp/read-only.tmp', 'x');
    chmodSync(readOnly, 0o444);
    const real = loadNtCalls()!;
    const loadCalls = (): NtCalls =>
      countedCalls({
        set: (handle, data, infoClass) => (infoClass === 64 ? 0xc000_0003 : real.set(handle, data, infoClass)),
      });
    expect(await remove(temp, { loadCalls })).toMatchObject({ status: 'partial', deletedBytes: 4, skippedLocked: 1 });
    expect(readdirSync(temp)).toEqual(['read-only.tmp']);
    chmodSync(readOnly, 0o666);
  });

  it('deletes paths of more than 260 characters', async () => {
    const parts = Array.from({ length: 5 }, (_, index) => `${index}${'d'.repeat(90)}`);
    const dir = join(temp, ...parts);
    mkdirSync(toNamespacedPath(dir), { recursive: true });
    const file = join(dir, `${'f'.repeat(200)}.tmp`);
    writeFileSync(toNamespacedPath(file), 'long');
    expect(file.length).toBeGreaterThan(600);

    expect(await remove(file)).toMatchObject({ status: 'done', deletedBytes: 4 });
    writeFileSync(toNamespacedPath(file), 'long');
    expect(await remove(temp, { keepNewerThanMs: LIMIT })).toMatchObject({ status: 'done', deletedBytes: 4 });
    expect(readdirSync(temp)).toEqual([]);
  });

  it('gives other work a turn while it deletes', async () => {
    for (let index = 0; index < 400; index += 1) fixture.file(`Temp/${index % 20}/${index}.tmp`, 'x');
    let turns = 0;
    const timer = setInterval(() => (turns += 1), 1);
    try {
      await remove(temp);
    } finally {
      clearInterval(timer);
    }
    expect(turns).toBeGreaterThan(0);
  }, 30_000);

  describe('chosen in the cleaner', () => {
    const guard = { userProfile: 'C:\\Users\\x', userFolders: [], knownFolders: [], localAppData: '', tempRoots: [] };

    async function clean(options: CleanerOptions, grade: 'safe' | 'review' = 'safe'): Promise<DeleteOutcome> {
      const cleaner = new Cleaner({ guard, now, ...options });
      const rule = makeRule({
        id: 'crash-dumps',
        matches: [makeMatch({ path: join(temp, 'dumps'), bytes: 4, grade })],
      });
      const plan = await cleaner.preview([rule], {
        tree: new AggregateTree(),
        markers: [],
        probe: createNodeFsProbe(),
        root: 'C:\\',
      });
      expect(plan.items).toHaveLength(1);
      const report = await cleaner.execute(plan.id, { acknowledge: plan.items.map((item) => item.path) });
      return report.items[0]!;
    }

    it('deletes through the calls', async () => {
      fixture.file('Temp/dumps/a.dmp', 'abcd');
      expect(await clean({ contained: { loadCalls: () => countedCalls() } })).toMatchObject({
        status: 'done',
        deletedBytes: 4,
      });
      expect(opened).toBeGreaterThan(0);
      expect(existsSync(join(temp, 'dumps'))).toBe(false);
    });

    it.each([
      ['missing', () => null],
      [
        'broken',
        () => {
          throw new Error('no ntdll');
        },
      ],
    ])('refuses the item when the calls are %s', async (_name, loadCalls) => {
      const file = fixture.file('Temp/dumps/a.dmp', 'abcd');
      expect(await clean({ contained: { loadCalls } })).toMatchObject({
        status: 'failed',
        deletedBytes: 0,
        errors: [{ path: join(temp, 'dumps'), code: CONTAINED_UNAVAILABLE }],
      });
      expect(existsSync(file)).toBe(true);
    });

    it('does not move an item to the holding area by path', async () => {
      const file = fixture.file('Temp/dumps/a.dmp', 'abcd');
      const holding = new HoldingStore({
        manifestDir: fixture.dir('manifests'),
        systemHoldingRoot: fixture.dir('holding'),
      });
      expect(await clean({ contained: true, holding }, 'review')).toMatchObject({
        status: 'failed',
        errors: [{ code: 'HOLD-NOT-CONTAINED' }],
      });
      expect(existsSync(file)).toBe(true);
    });
  });
});
