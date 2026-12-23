import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkDeletable } from '../src/cleaner/guard';
import { personalFolders, readPersonalFolders } from '../src/system/known-folders';
import { assertUninstallTarget } from '../src/uninstall/path-policy';
import { Fixture } from './fixtures';

const DOCUMENTS = 'FDD39AD0-238F-46AF-ADB4-6C85480369C7';

describe('readPersonalFolders', () => {
  const env = { USERPROFILE: 'C:\\Users\\x' };
  const resolveLinks = (): null => null;

  it('returns the places Windows reports and the OneDrive variables, without repeats', () => {
    const folders = readPersonalFolders({
      env: { ...env, OneDrive: 'E:\\OneDrive', OneDriveCommercial: 'E:\\Work', OneDriveConsumer: 'e:\\onedrive' },
      lookup: (id) => (id === DOCUMENTS ? 'D:\\Docs' : null),
      resolveLinks,
    });
    expect(folders.map((path) => path.toLowerCase()).sort()).toEqual(['d:\\docs', 'e:\\onedrive', 'e:\\work']);
  });

  it('never throws, and ignores empty and relative answers', () => {
    const lookup = vi.fn((id: string): string | null => {
      if (id === DOCUMENTS) throw new Error('no shell32');
      return lookup.mock.calls.length % 2 === 0 ? '' : 'Documents';
    });
    expect(readPersonalFolders({ env: { OneDrive: '  ' }, lookup, resolveLinks })).toEqual([]);
    expect(lookup).toHaveBeenCalledTimes(7);
  });

  it('adds the target of a folder that was moved with a junction', () => {
    const fixture = new Fixture();
    try {
      const real = fixture.dir('moved/Docs');
      const link = fixture.link('profile/Documents', real);
      const folders = readPersonalFolders({
        env: { USERPROFILE: join(fixture.root, 'profile') },
        lookup: (id) => (id === DOCUMENTS ? link : null),
      });
      expect(folders.sort()).toEqual([link, real].sort());
    } finally {
      fixture.cleanup();
    }
  });

  it('does not resolve folders on other drives, which may be slow network shares', () => {
    const resolve = vi.fn(() => null);
    readPersonalFolders({ env, lookup: () => 'Z:\\Docs', resolveLinks: resolve });
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('personalFolders', () => {
  it.runIf(process.platform === 'win32')('asks Windows and returns full paths', () => {
    const folders = personalFolders();
    expect(folders.length).toBeGreaterThan(0);
    expect(folders.every((path) => /^([a-z]:\\|\\\\)/i.test(path) && !path.includes('\0'))).toBe(true);
    expect(personalFolders()).toBe(folders);
  });
});

describe('the uninstall path policy', () => {
  let fixture: Fixture;
  const before = process.env.OneDrive;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 60 * 60_000 });
    fixture = new Fixture();
  });

  afterEach(() => {
    if (before === undefined) delete process.env.OneDrive;
    else process.env.OneDrive = before;
    vi.setSystemTime(Date.now() + 60 * 60_000);
    personalFolders();
    vi.useRealTimers();
    fixture.cleanup();
  });

  it('refuses a moved personal folder through the shared guard', () => {
    const moved = join(fixture.root, 'apps', 'Cloud');
    mkdirSync(moved, { recursive: true });
    const options = { roots: [join(fixture.root, 'apps')], userProfile: 'C:\\Users\\x' };
    process.env.OneDrive = moved;
    expect(assertUninstallTarget(moved, options)).toEqual({ ok: false, reason: 'protected' });
    expect(assertUninstallTarget(join(moved, 'App'), options)).toEqual({ ok: false, reason: 'protected' });
    expect(assertUninstallTarget(join(fixture.root, 'apps', 'Other'), options)).toMatchObject({ ok: true });
    expect(checkDeletable(moved)).toMatchObject({ allowed: false });
  });
});
