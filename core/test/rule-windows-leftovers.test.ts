import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { actionForRule } from '../src/cleaner/action';
import { Cleaner } from '../src/cleaner/cleaner';
import { createNodeFsProbe } from '../src/rules/probe';
import type { RuleEnv } from '../src/rules/paths';
import type { RuleMatch } from '../src/rules/types';
import { windowsLeftoverRules } from '../src/rules/inventory/windows-leftovers';
import { Fixture } from './fixtures';
import { profileEnv, scannedContext } from './rule-coverage-fixtures';

const DAY = 24 * 60 * 60 * 1000;

describe('Windows leftovers', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  async function matches(id: string, options?: { now?: () => number }): Promise<RuleMatch[]> {
    const rule = windowsLeftoverRules(env, options).find((entry) => entry.id === id)!;
    expect(rule.category).toBe(id === 'explorer-caches' ? 'app-caches' : 'logs');
    return rule.match(await scannedContext(fixture));
  }

  it('finds nothing when nothing is there, or when the folders are empty', async () => {
    fixture.dir('user/AppData/Local/CrashDumps');
    fixture.dir('Windows/Minidump');
    for (const rule of windowsLeftoverRules(env)) expect(await matches(rule.id), rule.id).toEqual([]);
  });

  it('offers app crash reports', async () => {
    fixture.file('user/AppData/Local/CrashDumps/app.exe.1.dmp', '12345');
    expect(await matches('crash-dumps')).toMatchObject([
      { path: join(env.localAppData, 'CrashDumps'), bytes: 5, grade: 'safe' },
    ]);
  });

  it('offers error reports, and marks the shared ones as needing an administrator', async () => {
    fixture.file('user/AppData/Local/Microsoft/Windows/WER/ReportQueue/a/Report.wer', '1');
    fixture.file('ProgramData/Microsoft/Windows/WER/ReportArchive/b/Report.wer', '22');
    fixture.file('ProgramData/Microsoft/Windows/WER/ReportQueue/c/Report.wer', '333');
    fixture.file('ProgramData/Microsoft/Windows/WER/Temp/d.tmp', 'x');
    const found = await matches('error-reports');
    expect(found.map((match) => [match.bytes, match.grade, match.adminRequired])).toEqual([
      [1, 'safe', undefined],
      [2, 'safe', true],
      [3, 'safe', true],
    ]);
  });

  it('offers old setup logs only from folders with nothing else, and keeps those of the last week', async () => {
    const log = 'x'.repeat(1024 * 1024);
    fixture.file('Windows/Panther/monitor/Setup_1.log', log);
    fixture.file('Windows/Panther/mixed/a.log', log);
    fixture.file('Windows/Panther/mixed/unattend.xml', 'x');
    fixture.file('Windows/Panther/setupinfo', 'x');
    fixture.file('Windows/Logs/WindowsUpdate/a.etl', log);
    fixture.file('Windows/Logs/CBS/CBS.log', log);
    expect(await matches('setup-logs')).toEqual([]);
    const later = { now: () => Date.now() + 8 * DAY };
    expect(await matches('setup-logs', later)).toMatchObject([
      { path: join(env.windowsDir, 'Panther', 'monitor'), bytes: log.length, grade: 'safe', adminRequired: true },
      { path: join(env.windowsDir, 'Logs', 'WindowsUpdate'), bytes: log.length, grade: 'safe', adminRequired: true },
    ]);
    // Cleaning keeps the folder and the newer logs, whether the rule is live or comes from a saved scan.
    const rule = windowsLeftoverRules(env).find((entry) => entry.id === 'setup-logs')!;
    expect(rule.action).toEqual({ kind: 'delete-path', keepNewerThanMs: 7 * DAY });
    expect(actionForRule('setup-logs')).toEqual(rule.action);
  });

  it('keeps system crash files of the last 7 days for review, and offers older ones as safe', async () => {
    fixture.file('Windows/Minidump/1.dmp', '1234', Date.now() - 8 * DAY);
    fixture.file('Windows/MEMORY.DMP', '123456', Date.now() - 6 * DAY);
    const found = await matches('system-crash-dumps');
    expect(found).toMatchObject([
      { path: join(env.windowsDir, 'Minidump'), bytes: 4, grade: 'safe', adminRequired: true },
      { path: join(env.windowsDir, 'MEMORY.DMP'), bytes: 6, grade: 'review', adminRequired: true },
    ]);
    expect(found[1]!.evidence).toContain('A recent crash may still be needed');

    // One new file is enough to keep the whole folder for review.
    fixture.file('Windows/Minidump/2.dmp', '1', Date.now());
    expect((await matches('system-crash-dumps'))[0]!.grade).toBe('review');
    const later = await matches('system-crash-dumps', { now: () => Date.now() + 30 * DAY });
    expect(later.map((match) => match.grade)).toEqual(['safe', 'safe']);
  });

  it('says the size is not known when a standard user cannot open the folder', async () => {
    fixture.dir('Windows/Minidump');
    const probe = createNodeFsProbe();
    const ctx = await scannedContext(fixture);
    const rule = windowsLeftoverRules(env).find((entry) => entry.id === 'system-crash-dumps')!;
    const found = await rule.match({
      ...ctx,
      probe: {
        ...probe,
        listDirectory: () => {
          throw Object.assign(new Error('denied'), { code: 'EPERM' });
        },
      },
    });
    expect(found).toMatchObject([{ bytes: 0, grade: 'review', adminRequired: true }]);
    expect(found[0]!.evidence).toContain('Size known after a scan as administrator');
  });

  it('offers thumbnail and icon cache files one by one, and a clean deletes exactly those files', async () => {
    const explorer = 'user/AppData/Local/Microsoft/Windows/Explorer';
    const thumbs = fixture.file(`${explorer}/thumbcache_256.db`, 'x'.repeat(5000));
    const icons = fixture.file(`${explorer}/iconcache_32.db`, 'x'.repeat(3000));
    const header = fixture.file(`${explorer}/thumbcache_1920.db`, 'x'.repeat(24));
    const log = fixture.file(`${explorer}/ExplorerStartupLog.etl`, 'x'.repeat(4000));

    const found = await matches('explorer-caches');
    expect(found.map((match) => [match.path, match.bytes, match.grade])).toEqual([
      [icons, 3000, 'safe'],
      [thumbs, 5000, 'safe'],
    ]);

    const cleaner = new Cleaner({ guard: { userProfile: env.userProfile, userFolders: [] } });
    const plan = await cleaner.preview(windowsLeftoverRules(env), await scannedContext(fixture));
    expect(plan.refused).toEqual([]);
    const report = await cleaner.execute(plan.id);
    expect(report.deletedBytes).toBe(8000);
    expect([thumbs, icons, header, log].map((path) => existsSync(path))).toEqual([false, false, true, true]);
  });
});
