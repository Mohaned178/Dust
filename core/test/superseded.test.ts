import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectRemovable } from '../src/rules/detect';
import { compareVersions, similarContents, splitVersion } from '../src/rules/detect/superseded';
import type { RuleEnv } from '../src/rules/paths';
import { mentions, mentionsProgramIn, normalizeReference, readBeside, readShortcuts } from '../src/system/references';
import type { ReferenceSource } from '../src/system/references';
import { Fixture } from './fixtures';
import { profileEnv, put, scannedContext } from './rule-coverage-fixtures';

const APP = 'user/AppData/Local/Tool';
const LATER = () => Date.now() + 60 * 24 * 60 * 60 * 1000;

const said = (name: string, text: string, extra: Partial<ReferenceSource> = {}): ReferenceSource => ({
  name,
  text: normalizeReference(text),
  complete: true,
  starts: true,
  ...extra,
});

describe('version names', () => {
  it('needs a number of two parts or more, and keeps what stands around it', () => {
    expect(splitVersion('app-1.2.3')).toMatchObject({ prefix: 'app-', parts: [1, 2, 3], suffix: '' });
    expect(splitVersion('v1.2')).toMatchObject({ prefix: 'v', parts: [1, 2] });
    expect(splitVersion('2.0.1-x64')).toMatchObject({ prefix: '', suffix: '-x64' });
    for (const name of ['name 1', 'name 2', 'download (3)', 'update_42', 'x86']) expect(splitVersion(name)).toBeNull();
  });

  it('compares part by part as numbers', () => {
    expect(compareVersions([1, 10], [1, 9])).toBe(1);
    expect(compareVersions([1, 2], [1, 2, 0])).toBe(0);
    expect(compareVersions([1, 2, 3], [2])).toBe(-1);
  });

  it('compares what is directly inside without the numbers', () => {
    expect(similarContents(['tool-1.0.0.dll', 'res', 'run.exe'], ['tool-1.0.1.dll', 'res', 'run.exe'])).toBe(true);
    expect(similarContents(['run.exe', 'res'], ['readme.txt', 'data', 'logs'])).toBe(false);
    expect(similarContents([], [])).toBe(false);
  });
});

describe('references', () => {
  it('ends a name where it ends', () => {
    const text = normalizeReference('"C:/Data/Tool/app-1.0.10/run.exe"');
    expect(mentions(text, '\\tool\\app-1.0.1')).toBe(false);
    expect(mentions(text, '\\tool\\app-1.0.10')).toBe(true);
    expect(mentions('c:\\\\x'.replace(/\\\\/g, '\\'), '\\x')).toBe(true);
    expect(mentionsProgramIn(text, '\\data\\tool')).toBe(false);
    expect(mentionsProgramIn(normalizeReference('C:\\Data\\Tool\\start.exe --x'), '\\data\\tool')).toBe(true);
  });

  let fixture: Fixture;
  beforeEach(() => {
    fixture = new Fixture();
  });
  afterEach(() => fixture.cleanup());

  it('reads paths out of shortcuts in either encoding, at any position', async () => {
    fixture.dir('menu/sub');
    put(fixture, 'menu/a.lnk', Buffer.concat([Buffer.from([0]), Buffer.from('C:\\One\\a.exe', 'utf16le')]));
    put(fixture, 'menu/sub/b.lnk', 'xx\0C:\\Two\\b.exe\0');
    const found = await readShortcuts([{ path: join(fixture.root, 'menu'), depth: 2 }]);
    expect(found.complete).toBe(true);
    expect(mentions(found.text, '\\one\\a.exe')).toBe(true);
    expect(mentions(found.text, '\\two\\b.exe')).toBe(true);
    const missing = await readShortcuts([{ path: join(fixture.root, 'nothing'), depth: 1 }]);
    expect(missing).toMatchObject({ complete: true, text: '' });
  });

  it('reads the small settings files beside a folder and above it', async () => {
    put(fixture, 'top/settings.json', '{"runtime":"C:\\\\x\\\\tool\\\\1.0.0"}');
    put(fixture, 'top/tool/current', 'app-2.0.0');
    put(fixture, 'top/tool/big.json', 'x'.repeat(300 * 1024));
    const beside = await readBeside(join(fixture.root, 'top', 'tool'));
    expect(beside.complete).toBe(true);
    expect(mentions(beside.text, '\\tool\\1.0.0')).toBe(true);
    expect(mentions(beside.text, 'app-2.0.0', true)).toBe(true);
    expect(beside.text.length).toBeLessThan(10_000);
  });
});

describe('replaced program versions', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  const version = (rel: string, bytes = 100): void => {
    put(fixture, `${rel}/run.exe`, `MZ${'x'.repeat(bytes)}`);
    put(fixture, `${rel}/lib/core.dll`, 'MZ');
  };

  interface Options {
    machine?: ReferenceSource[];
    registered?: () => Promise<ReferenceSource[]>;
    beside?: ReferenceSource;
    now?: () => number;
  }

  /** The shortcut starts the launcher of every folder unless a test says otherwise. */
  async function run(options: Options = {}) {
    const ctx = await scannedContext(fixture, []);
    const skipped = new Map<string, string>();
    let asked = 0;
    const result = await detectRemovable(ctx, env, {
      now: options.now ?? LATER,
      minBytes: 1,
      personalFolders: [],
      onVersionSkipped: (path, reason) => skipped.set(path, reason),
      references: {
        machine: () => {
          asked += 1;
          return Promise.resolve(
            options.machine ?? [said('shortcut', `${join(fixture.root, APP, 'start.exe')} --run`)],
          );
        },
        registered: options.registered,
        beside: () => Promise.resolve(options.beside ?? said('settings file beside it', '', { starts: false })),
      },
    });
    const old = result.findings.filter((finding) => finding.kind === 'old-version');
    return { old, skipped, asked, matches: result.matches };
  }

  const twoVersions = (): string => {
    version(`${APP}/app-1.0.0`);
    version(`${APP}/app-1.0.1`);
    return join(fixture.root, APP, 'app-1.0.0');
  };

  it('lists the older one, and says what was checked', async () => {
    const path = twoVersions();
    const { old, matches } = await run();
    expect(old).toHaveLength(1);
    expect(old[0]).toMatchObject({ path, grade: 'review', label: 'Tool 1.0.0' });
    expect(old[0]!.bytes).toBeGreaterThan(100);
    expect(old[0]!.reason).toContain('Version 1.0.1 lies next to it');
    expect(old[0]!.reason).toContain('no shortcut or settings file beside it that Dust checked');
    expect(matches.filter((match) => match.path.startsWith(join(fixture.root, APP)))).toEqual([]);
  });

  it('takes a reference to the newer one as use of it', async () => {
    twoVersions();
    const { old } = await run({
      machine: [said('running program', `\\Device\\Volume1\\${APP}\\app-1.0.1\\run.exe`)],
    });
    expect(old).toHaveLength(1);
  });

  it('does not list one that something points to', async () => {
    const path = twoVersions();
    const { old, skipped } = await run({ machine: [said('service', `"${path}\\run.exe" -k`)] });
    expect(old).toEqual([]);
    expect(skipped.get(path)).toBe('a service points to it');
  });

  it('reads the slow places last, and only for one that nothing else points to', async () => {
    const path = twoVersions();
    let read = 0;
    const answer =
      (text: string, complete = true) =>
      () => {
        read += 1;
        return Promise.resolve([said('registered component', text, { complete })]);
      };
    expect((await run({ registered: answer('') })).old[0]!.reason).toContain('registered component');
    const used = await run({ registered: answer(`${path}\\lib\\core.dll`) });
    expect([used.old, used.skipped.get(path)]).toEqual([[], 'a registered component points to it']);
    expect((await run({ registered: answer('', false) })).skipped.get(path)).toMatch(/could not check/);
    expect(read).toBe(3);

    await run({ machine: [said('service', `"${path}\\run.exe" -k`)], registered: answer('') });
    // Being registered does not show that the newer one is used, so that is not looked up either.
    await run({ machine: [said('shortcut', 'C:\\Other\\run.exe')], registered: answer(`${APP}\\app-1.0.1`) });
    expect(read).toBe(3);
  });

  it('does not list one that a settings file beside it names', async () => {
    const path = twoVersions();
    const beside = said('settings file beside it', '{"version":"app-1.0.0","next":"app-1.0.1"}', { starts: false });
    const { old, skipped } = await run({ beside });
    expect(old).toEqual([]);
    expect(skipped.get(path)).toBe('a settings file beside it names it');
  });

  it('does not list anything when a place could not be checked', async () => {
    const path = twoVersions();
    const { old, skipped } = await run({
      machine: [said('shortcut', join(fixture.root, APP, 'start.exe')), said('service', '', { complete: false })],
    });
    expect(old).toEqual([]);
    expect(skipped.get(path)).toBe('could not check: service');
  });

  it('does not list anything when nothing refers to the newer one either', async () => {
    const path = twoVersions();
    const { old, skipped } = await run({ machine: [said('shortcut', 'C:\\Other\\run.exe')] });
    expect(old).toEqual([]);
    expect(skipped.get(path)).toMatch(/nothing refers to the newer version/);
  });

  it('does not list one that changed lately', async () => {
    const path = twoVersions();
    const { old, skipped, asked } = await run({ now: Date.now });
    expect(old).toEqual([]);
    expect(skipped.get(path)).toMatch(/last 30 days/);
    // Nothing was left to ask about, so nothing was looked up.
    expect(asked).toBe(0);
  });

  it('does not list one whose replacement is much smaller', async () => {
    version(`${APP}/app-1.0.0`, 5000);
    version(`${APP}/app-1.0.1`, 10);
    const { old, skipped } = await run();
    expect(old).toEqual([]);
    expect(skipped.get(join(fixture.root, APP, 'app-1.0.0'))).toMatch(/much smaller/);
  });
});
