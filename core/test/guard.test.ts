import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { TEMP_KEEP_NEWER_THAN_MS } from '../src/cleaner/action';
import { deleteUnprotectedPath } from '../src/cleaner/browse-delete';
import { checkDeletable, defaultProtectedPaths, gradeTempLocation } from '../src/cleaner/guard';

const env = {
  systemRoot: 'C:\\Windows',
  programFiles: ['C:\\Program Files', 'C:\\Program Files (x86)'],
  programData: 'C:\\ProgramData',
  userProfile: 'C:\\Users\\x',
  userFolders: ['Documents', 'Desktop', 'Downloads'],
  dustInstallPath: 'C:\\Apps\\Dust',
  knownFolders: [],
};
const keepNewerThanMs = TEMP_KEEP_NEWER_THAN_MS;

describe('checkDeletable', () => {
  it('refuses volume roots', () => {
    expect(checkDeletable('C:\\', env)).toMatchObject({ allowed: false, reason: 'volume-root' });
    expect(checkDeletable('D:\\', env)).toMatchObject({ allowed: false, reason: 'volume-root' });
  });

  it('refuses protected roots and their ancestors', () => {
    expect(checkDeletable('C:\\Windows', env)).toMatchObject({ allowed: false, reason: 'protected-root' });
    expect(checkDeletable('C:\\Program Files', env)).toMatchObject({ allowed: false, reason: 'protected-root' });
    expect(checkDeletable('C:\\Users\\x', env)).toMatchObject({ allowed: false, reason: 'protected-root' });
    expect(checkDeletable('C:\\Users\\x\\Documents', env)).toMatchObject({
      allowed: false,
      reason: 'protected-root',
    });
    expect(checkDeletable('C:\\Users', env)).toMatchObject({ allowed: false, reason: 'protected-ancestor' });
  });

  it('refuses paths inside a protected root unless exempted exactly', () => {
    expect(checkDeletable('C:\\Windows\\Temp', env)).toMatchObject({
      allowed: false,
      reason: 'inside-protected',
    });
    expect(
      checkDeletable('C:\\Windows\\Temp', { ...env, exemptExact: ['C:\\Windows\\Temp'], keepNewerThanMs }),
    ).toEqual({
      allowed: true,
    });
  });

  it('never allows an equal-to-protected path even with an exemption', () => {
    expect(checkDeletable('C:\\Windows', { ...env, exemptExact: ['C:\\Windows'] })).toMatchObject({
      allowed: false,
      reason: 'protected-root',
    });
    expect(checkDeletable('C:\\', { ...env, exemptExact: ['C:\\'] })).toMatchObject({
      allowed: false,
      reason: 'volume-root',
    });
  });

  it('allows ordinary paths outside protected areas, with or without exemption', () => {
    expect(checkDeletable('F:\\Tools\\junk', env)).toEqual({ allowed: true });
    expect(checkDeletable('F:\\Tools\\junk', { ...env, exemptExact: ['F:\\Tools\\junk'] })).toEqual({
      allowed: true,
    });
  });

  it('allows exempted paths inside the user profile (the temp/cache case)', () => {
    const temp = 'C:\\Users\\x\\AppData\\Local\\Temp';
    expect(checkDeletable(temp, env)).toMatchObject({ allowed: false, reason: 'inside-protected' });
    expect(checkDeletable(temp, { ...env, exemptExact: [temp], keepNewerThanMs })).toEqual({ allowed: true });
  });

  it('is case-insensitive', () => {
    expect(
      checkDeletable('c:\\WINDOWS\\TEMP', { ...env, exemptExact: ['C:\\windows\\temp'], keepNewerThanMs }),
    ).toEqual({
      allowed: true,
    });
    expect(checkDeletable('C:\\WINDOWS', env)).toMatchObject({ allowed: false, reason: 'protected-root' });
  });

  it('honors extraProtected and dustInstallPath', () => {
    expect(checkDeletable('F:\\Vault', { ...env, extraProtected: ['F:\\Vault'] })).toMatchObject({
      allowed: false,
      reason: 'protected-root',
    });
    expect(checkDeletable('C:\\Apps\\Dust', env)).toMatchObject({ allowed: false, reason: 'protected-root' });
  });

  it('denies a trailing-slash protected root even with a matching exemption', () => {
    expect(checkDeletable('C:\\Windows\\', { ...env, exemptExact: ['C:\\Windows\\'] })).toMatchObject({
      allowed: false,
      reason: 'protected-root',
    });
  });

  it('still allows exempting a trailing-slash path inside a protected root', () => {
    expect(checkDeletable('C:\\Windows\\Temp\\', env)).toMatchObject({
      allowed: false,
      reason: 'inside-protected',
    });
    expect(
      checkDeletable('C:\\Windows\\Temp\\', { ...env, exemptExact: ['C:\\Windows\\Temp\\'], keepNewerThanMs }),
    ).toEqual({
      allowed: true,
    });
  });

  it('refuses every trailing-separator/case/dot-dot variant of a protected root without an exemption', () => {
    const roots = ['C:\\Windows', 'C:\\Users\\x', 'F:\\Vault'];
    const opts = { ...env, extraProtected: ['F:\\Vault'] };
    for (const root of roots) {
      const drive = root.slice(0, 1).toLowerCase() + root.slice(1);
      const variants = [root, `${root}\\`, drive, `${root}\\sub\\..`];
      for (const variant of variants) {
        expect(checkDeletable(variant, opts), variant).toMatchObject({ allowed: false });
      }
    }
  });
});

describe('defaultProtectedPaths', () => {
  it('lists the configured environment paths', () => {
    const paths = defaultProtectedPaths(env);
    expect(paths).toContain('C:\\Windows');
    expect(paths).toContain('C:\\Users\\x');
    expect(paths).toContain('C:\\Users\\x\\Documents');
    expect(paths).toContain('C:\\Apps\\Dust');
  });
});

describe('Temp folders', () => {
  const temp = 'C:\\Users\\x\\AppData\\Local\\Temp';

  it('refuses a Temp folder without the age limit, or with a shorter one', () => {
    for (const path of ['C:\\Windows\\Temp', temp, `${temp}\\`]) {
      const denied = { allowed: false, reason: 'temp-without-limit' };
      expect(checkDeletable(path, { ...env, exemptExact: [path] })).toEqual(denied);
      expect(checkDeletable(path, { ...env, exemptExact: [path], keepNewerThanMs: 1000 })).toEqual(denied);
      expect(checkDeletable(path, { ...env, exemptExact: [path], keepNewerThanMs: Number.NaN })).toEqual(denied);
    }
    expect(checkDeletable('D:\\Temp', { ...env, tempRoots: ['D:\\Temp\\'] })).toMatchObject({
      reason: 'temp-without-limit',
    });
  });

  it('refuses a folder that contains a Temp folder, even with the limit', () => {
    const parent = 'C:\\Users\\x\\AppData\\Local';
    expect(checkDeletable(parent, { ...env, exemptExact: [parent], keepNewerThanMs })).toMatchObject({
      reason: 'protected-ancestor',
    });
    expect(checkDeletable('D:\\Work', { ...env, tempRoots: ['D:\\Work\\Temp'] })).toMatchObject({
      reason: 'protected-ancestor',
    });
  });

  it('refuses the Temp folder of this very process', () => {
    expect(checkDeletable(tmpdir(), { exemptExact: [tmpdir()] })).toMatchObject({ allowed: false });
  });

  it('grades the standard places safe and custom ones review', () => {
    const grade = (path: string, extra = {}) => gradeTempLocation(path, { ...env, ...extra });
    expect(grade('C:\\Windows\\Temp')).toBe('safe');
    expect(grade(temp)).toBe('safe');
    expect(grade(`${temp}\\2`)).toBe('safe');
    expect(grade('c:/users/X/appdata/local/TEMP/')).toBe('safe');
    expect(grade('E:\\Local\\Temp', { localAppData: 'E:\\Local' })).toBe('safe');
    expect(grade('D:\\Temp')).toBe('review');
    expect(grade('D:\\stuff\\tmp')).toBe('review');
    expect(grade('C:\\Users\\x\\tmp')).toBe('review');
    // LOCALAPPDATA set to a whole drive does not make D:\Temp a standard place.
    expect(grade('D:\\Temp', { localAppData: 'D:\\' })).toBe('review');
  });

  it('gives no grade to anything that may hold other files', () => {
    const grade = (path: string, extra = {}) => gradeTempLocation(path, { ...env, ...extra });
    for (const path of [
      '',
      'Temp',
      'D:Temp',
      '\\Temp',
      '\\\\server\\share\\Temp',
      'D:\\',
      'D:\\Work',
      'D:\\Temporary',
      `${temp}\\build`,
      'C:\\Users',
      'C:\\Users\\x',
      'C:\\Users\\x\\Documents',
      'C:\\Users\\x\\Documents\\Temp',
      'C:\\Windows\\System32\\Temp',
      'C:\\Program Files\\Temp',
      'C:\\ProgramData\\Temp',
    ]) {
      expect(grade(path), path).toBeNull();
    }
    expect(grade('D:\\Temp', { knownFolders: ['D:\\Temp'] })).toBeNull();
    expect(grade('D:\\Temp', { knownFolders: ['D:\\Temp\\Documents'] })).toBeNull();
    expect(grade('D:\\Docs\\Temp', { knownFolders: ['D:\\Docs'] })).toBeNull();
    expect(grade('D:\\Temp', { knownFolders: ['D:\\'] })).toBeNull();
  });
});

describe('moved personal folders', () => {
  const moved = { ...env, knownFolders: ['D:\\Data\\My Documents', 'E:\\'] };

  it('protects the real and the default place, also on another drive', () => {
    expect(checkDeletable('D:\\Data\\My Documents', moved)).toMatchObject({ reason: 'protected-root' });
    expect(checkDeletable('d:\\data\\my documents\\', moved)).toMatchObject({ reason: 'protected-root' });
    expect(checkDeletable('D:\\Data', moved)).toMatchObject({ reason: 'protected-ancestor' });
    expect(checkDeletable('D:\\Data\\My Documents\\taxes', moved)).toMatchObject({ reason: 'inside-protected' });
    expect(checkDeletable('C:\\Users\\x\\Documents', moved)).toMatchObject({ reason: 'protected-root' });
    expect(checkDeletable('D:\\Data\\cache', moved)).toEqual({ allowed: true });
    expect(defaultProtectedPaths(moved)).toContain('D:\\Data\\My Documents');
  });

  it('keeps a drive usable when it is a personal folder, but only for exact clean-up items', () => {
    const cache = 'E:\\dev\\app\\node_modules';
    expect(checkDeletable('E:\\', { ...moved, exemptExact: ['E:\\'] })).toMatchObject({ reason: 'volume-root' });
    expect(checkDeletable(cache, moved)).toMatchObject({ reason: 'inside-protected' });
    expect(checkDeletable(cache, { ...moved, exemptExact: [cache] })).toEqual({ allowed: true });
    expect(defaultProtectedPaths(moved)).not.toContain('E:\\');
  });

  it('refuses a moved folder in a plain delete', () => {
    const guard = { ...env, knownFolders: ['T:\\Moved'] };
    expect(deleteUnprotectedPath('T:\\Moved\\letter.txt', { guard })).toMatchObject({
      status: 'refused',
      refusal: 'inside-protected',
    });
  });
});
