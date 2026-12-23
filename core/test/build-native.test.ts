import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const script = fileURLToPath(new URL('../scripts/build-native.mjs', import.meta.url));

describe.runIf(process.platform === 'win32')('build-native', () => {
  it('refuses a processor it cannot build for, before any building', () => {
    for (const args of [['--arch', 'ia32'], ['--arch=mips'], ['--arch']]) {
      const run = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true });
      expect(run.status).toBe(1);
      expect(run.stderr).toContain('--arch must be x64 or arm64');
    }
  });
});
