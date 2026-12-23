import { isProcessElevated, machineFolders } from '@dust/core';
import { describe, expect, it } from 'vitest';
import { cleanWithWindows, windowsCleanupTools } from '../src/main/elevated/windows-cleanup';

// Runs the real Disk Cleanup. Only for a throwaway PC: the CI workflow sets this variable, nothing else should.
const wanted = process.env.DUST_REAL_DISK_CLEANUP === '1' && process.env.GITHUB_ACTIONS === 'true';

describe.runIf(wanted && process.platform === 'win32')('the real Disk Cleanup', () => {
  it(
    'removes updates and older drivers, closes by itself and leaves no settings behind',
    { timeout: 6 * 60_000 },
    async () => {
      expect(isProcessElevated()).toBe(true);
      const tools = windowsCleanupTools(machineFolders()!.windowsDir);
      const slots: number[] = [];
      const seen: Array<[string, number | null]> = [];
      const result = await cleanWithWindows(['updates', 'drivers'], {
        ...tools,
        restartNeeded: () => false,
        run: (slot) => {
          slots.push(slot);
          for (const handler of tools.handlers()) seen.push([handler, tools.read(handler, `StateFlags${slot}`)]);
          return tools.run(slot);
        },
      });
      expect(result).toEqual({ ok: true });
      expect(seen.filter(([, value]) => value === 2).map(([handler]) => handler)).toEqual([
        'Delivery Optimization Files',
        'Device Driver Packages',
      ]);
      expect(seen.every(([, value]) => value === 0 || value === 2)).toBe(true);
      expect(tools.handlers().every((handler) => tools.read(handler, `StateFlags${slots[0]!}`) === null)).toBe(true);
    },
  );
});
