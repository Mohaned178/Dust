import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { defaultRuleEnv } from '../src/rules/paths';
import { createPlaceLookup } from '../src/system/known-folders';

describe('defaultRuleEnv', () => {
  it('reads Windows environment variables with sensible fallbacks', () => {
    const env = defaultRuleEnv();
    expect(env.temp).toBe(process.env.TEMP ?? process.env.TMP ?? '');
    expect(typeof env.localAppData).toBe('string');
    expect(typeof env.appData).toBe('string');
    expect(typeof env.userProfile).toBe('string');
    expect(typeof env.windowsDir).toBe('string');
    expect(typeof env.programData).toBe('string');
  });
});

describe('defaultRuleEnv without environment variables', () => {
  const VARIABLES = ['TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE', 'SystemRoot', 'windir', 'ProgramData'];
  const dirs: string[] = [];
  const clear = (): void => {
    for (const name of VARIABLES) vi.stubEnv(name, '');
  };

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('asks Windows for nothing while the variables are there', () => {
    for (const name of VARIABLES) vi.stubEnv(name, `X:\\${name}`);
    const ask = vi.fn(() => 'Y:\\asked');
    expect(defaultRuleEnv(ask)).toMatchObject({ temp: 'X:\\TEMP', windowsDir: 'X:\\SystemRoot' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('takes the missing places from Windows, and the temporary folder only if it is there', () => {
    const local = mkdtempSync(join(tmpdir(), 'dust-paths-'));
    dirs.push(local);
    clear();
    const ask = (place: string): string => (place === 'localAppData' ? local : `Y:\\${place}`);
    expect(defaultRuleEnv(ask)).toEqual({
      temp: '',
      localAppData: local,
      appData: 'Y:\\appData',
      userProfile: 'Y:\\userProfile',
      windowsDir: 'Y:\\windowsDir',
      programData: 'Y:\\programData',
    });
    mkdirSync(join(local, 'Temp'));
    expect(defaultRuleEnv(ask).temp).toBe(join(local, 'Temp'));
  });

  it('leaves places empty when Windows cannot be asked', () => {
    clear();
    expect(Object.values(defaultRuleEnv(() => null))).toEqual(['', '', '', '', '', '']);
  });

  // Empty is the harder case: Windows then builds the user's folders from nothing unless asked for the usual place.
  it.runIf(process.platform === 'win32')('gets the same places from Windows as the variables name', () => {
    const before = defaultRuleEnv();
    for (const name of [
      'TEMP',
      'TMP',
      'LOCALAPPDATA',
      'APPDATA',
      'USERPROFILE',
      'SystemRoot',
      'windir',
      'ProgramData',
    ]) {
      vi.stubEnv(name, '');
    }
    const asked = defaultRuleEnv(createPlaceLookup());
    for (const key of ['localAppData', 'appData', 'userProfile', 'windowsDir', 'programData'] as const) {
      expect(asked[key].toLowerCase()).toBe(before[key].toLowerCase());
    }
  });
});

describe('createPlaceLookup', () => {
  it('asks once for each place, also after a refusal', () => {
    const lookup = vi.fn(() => null);
    const machine = vi.fn(() => ({ windowsDir: 'C:\\Windows', programData: 'C:\\ProgramData', programFiles: [] }));
    const place = createPlaceLookup({ lookup, machine });
    expect([place('appData'), place('appData')]).toEqual([null, null]);
    expect([place('windowsDir'), place('windowsDir')]).toEqual(['C:\\Windows', 'C:\\Windows']);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(machine).toHaveBeenCalledTimes(1);
  });
});

describe('createPlaceLookup without machine folders', () => {
  it('still asks Windows for its own folder', () => {
    const place = createPlaceLookup({ lookup: () => 'D:\\Windows', machine: () => null });
    expect(place('windowsDir')).toBe('D:\\Windows');
    expect(place('programData')).toBeNull();
  });
});
