import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import {
  currentUserSid,
  deleteRegistryValue,
  isProcessElevated,
  machineFolders,
  readRegistryValues,
  registryValueToString,
  SID_PATTERN,
  writeRegistryValue,
} from '../src/index';

// Git's tools bring another whoami, so the one from Windows is named in full.
const WHOAMI = `${process.env.SystemRoot}\\System32\\whoami.exe`;

describe.runIf(process.platform === 'win32')('native Windows calls', () => {
  it('knows the account and whether it has administrator rights', () => {
    const sid = currentUserSid();
    expect(sid).toMatch(SID_PATTERN);
    const whoami = execFileSync(WHOAMI, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
    expect(whoami).toContain(sid);
    // The high integrity label is only in the token of an elevated process.
    const groups = execFileSync(WHOAMI, ['/groups', '/fo', 'csv', '/nh'], { encoding: 'utf8' });
    expect(isProcessElevated()).toBe(/S-1-16-(12288|16384)/.test(groups));
  });

  it('asks Windows for the machine folders instead of the environment', () => {
    const saved = {
      windir: process.env.windir,
      SystemRoot: process.env.SystemRoot,
      ProgramData: process.env.ProgramData,
    };
    process.env.windir = 'C:\\evil';
    process.env.ProgramData = 'C:\\evil';
    try {
      const folders = machineFolders();
      expect(folders).not.toBeNull();
      expect(folders!.windowsDir.toLowerCase()).toBe(saved.SystemRoot!.toLowerCase());
      expect(folders!.programData).not.toContain('evil');
      expect(existsSync(folders!.programData)).toBe(true);
      expect(folders!.programFiles.length).toBeGreaterThan(0);
    } finally {
      process.env.windir = saved.windir;
      process.env.ProgramData = saved.ProgramData;
    }
  });

  describe('registry writes', () => {
    const key = `Software\\Dust-Test-${randomBytes(8).toString('hex')}`;

    afterEach(() => {
      try {
        execFileSync('reg.exe', ['delete', `HKCU\\${key}`, '/f'], { stdio: 'ignore' });
      } catch {
        /* never created */
      }
    });

    it('writes and deletes text and bytes', () => {
      writeRegistryValue('HKCU', key, 'text', 'C:\\Program Files\\żółć.exe "x"');
      writeRegistryValue('HKCU', key, 'bytes', Buffer.from([3, 0, 1]));
      writeRegistryValue('HKCU', key, 'number', 2);
      expect(readRegistryValues('HKCU', key)?.get('number')).toMatchObject({ type: 'dword' });
      expect(Number(readRegistryValues('HKCU', key)?.get('number')?.value)).toBe(2);
      const values = readRegistryValues('HKCU', key)!;
      expect(registryValueToString(values.get('text'))).toBe('C:\\Program Files\\żółć.exe "x"');
      expect(values.get('bytes')).toMatchObject({ type: 'binary', value: Buffer.from([3, 0, 1]) });

      deleteRegistryValue('HKCU', key, 'text');
      deleteRegistryValue('HKCU', key, 'text');
      expect(readRegistryValues('HKCU', key)!.has('text')).toBe(false);
    });

    it('treats a missing key as already deleted', () => {
      expect(() => deleteRegistryValue('HKCU', `${key}\\missing`, 'x')).not.toThrow();
    });
  });
});
