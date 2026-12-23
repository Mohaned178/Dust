import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createInventoryRules } from '../src/rules/inventory';
import { detectRemovable } from '../src/rules/detect';
import { dropNeverOffered, isNeverOffered } from '../src/rules/never-offer';
import type { RuleEnv } from '../src/rules/paths';
import { defaultRuleRecovery } from '../src/rules/recovery';
import type { Rule, RuleMatch } from '../src/rules/types';
import { validateRules } from '../src/rules/validate';
import { Fixture } from './fixtures';
import { makeInstalledApp } from './installed-app-fixtures';
import { makeMatch, makeRule } from './rule-fixtures';
import { chromiumProfile, layouts, profileEnv, scannedContext } from './rule-coverage-fixtures';

const LOCAL = 'user/AppData/Local';
const ROAMING = 'user/AppData/Roaming';
const DAY = 24 * 60 * 60 * 1000;
const NO_BIN = { enumerate: () => ({ fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null }) };

/** Places that hold games, saves, sign-ins, personal files or parts of Windows. */
const NEVER = [
  'Windows/Installer/a.msi',
  'Windows/WinSxS/a/b.dll',
  'Windows/Prefetch/a.pf',
  'Windows/Logs/CBS/CBS.log',
  'Windows/System32/DriverStore/FileRepository/a/b.sys',
  'ProgramData/Package Cache/a/setup.exe',
  `${LOCAL}/Google/Chrome/User Data/Default/Network/Cookies`,
  `${LOCAL}/Google/Chrome/User Data/Default/History`,
  `${LOCAL}/Google/Chrome/User Data/Default/Login Data`,
  `${LOCAL}/Google/Chrome/User Data/Default/Local Storage/a`,
  `${LOCAL}/Google/Chrome/User Data/Default/IndexedDB/a`,
  'user/Downloads/installer.exe',
  'Steam/steamapps/common/Game/game.exe',
  'Steam/userdata/1/save.dat',
  `${LOCAL}/Docker/wsl/disk.vhdx`,
  'user/.ollama/models/blobs/a',
  `${LOCAL}/Packages/Some.App_1/settings.dat`,
  `${ROAMING}/Dust/GPUCache/index`,
];

describe('places that are never offered', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => fixture.cleanup());

  it.each(NEVER)('%s', async (rel) => {
    const file = fixture.file(rel, 'x');
    const folder = join(file, '..');
    // Even a rule that is wrong about the folder cannot offer it.
    const wrong = makeRule({ id: 'wrong', matches: [makeMatch({ path: rel.includes('User Data') ? file : folder })] });
    const ctx = await scannedContext(fixture);
    expect(await dropNeverOffered(wrong, env).match(ctx)).toEqual([]);

    const rules = createInventoryRules(env, { recycleBin: NO_BIN, projects: { now: () => Date.now() + 60 * DAY } });
    const matches = (await Promise.all(rules.map((rule) => rule.match(ctx)))).flat();
    const touching = matches.filter(({ path }) => file.toLowerCase().startsWith(`${path.toLowerCase()}\\`));
    expect(touching).toEqual([]);
  });

  it('covers the folders above them, and leaves real caches alone', () => {
    expect(isNeverOffered(env.windowsDir, env)).toBe(true);
    expect(isNeverOffered(join(env.localAppData, 'Packages'), env)).toBe(true);
    expect(isNeverOffered(join(env.windowsDir, 'Temp'), env)).toBe(false);
    expect(isNeverOffered(join(env.windowsDir, 'Minidump'), env)).toBe(false);
    expect(isNeverOffered(join(env.localAppData, 'Google/Chrome/User Data/Default/Code Cache'), env)).toBe(false);
    expect(isNeverOffered(join(env.localAppData, 'Packages/MSTeams_8wekyb3d8bbwe/LocalCache/x/Cache'), env)).toBe(
      false,
    );
  });
});

describe('the whole rule list', () => {
  let fixture: Fixture;
  let env: RuleEnv;
  let rules: Rule[];

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
    rules = createInventoryRules(env, { recycleBin: NO_BIN, projects: { now: () => Date.now() + 60 * DAY } });
  });
  afterEach(() => fixture.cleanup());

  it('has valid, unique rules that each say how their items come back', () => {
    expect(() => validateRules(rules)).not.toThrow();
    for (const rule of rules) {
      const recovery = defaultRuleRecovery(rule.id);
      const text = recovery.kind === 'junk' ? recovery.reason : recovery.command;
      expect(text, rule.id).not.toContain('Matched by rule');
    }
    // Ids that only a saved scan has.
    expect(defaultRuleRecovery('toString')).toEqual({ kind: 'junk', reason: 'Matched by rule toString' });
  });

  it('never matches the same data twice, detected caches included', async () => {
    for (const place of [
      `${LOCAL}/Acme/Default`,
      `${ROAMING}/Notely`,
      `${LOCAL}/Temp/Notely`,
      `${LOCAL}/Packages/Acme.App_1/LocalCache/x`,
    ]) {
      chromiumProfile(fixture, place);
    }
    layouts.dumps(fixture, `${LOCAL}/CrashDumps`);
    layouts.dumps(fixture, `${LOCAL}/Acme/CrashDumps`);
    layouts.hashedStore(fixture, `${LOCAL}/tool/cache`);
    layouts.tagged(fixture, 'user/.cache/other');
    layouts.dumps(fixture, 'user/project/crash dumps');
    for (const file of [
      `${LOCAL}/Microsoft/Windows/WER/a`,
      `${LOCAL}/Acme/logs/a.log`,
      'user/project/package.json',
      'user/project/node_modules/a/index.js',
      'user/project/node_modules/.cache/a/b',
    ]) {
      fixture.file(file, 'x'.repeat(100));
    }
    const ctx = await scannedContext(fixture, [makeInstalledApp({ displayName: 'Notely' })]);

    const startedAt = performance.now();
    const matches: RuleMatch[] = (await Promise.all(rules.map((rule) => rule.match(ctx)))).flat();
    const detected = await detectRemovable(ctx, env, { taken: matches.map((match) => match.path), minBytes: 1 });
    matches.push(...detected.matches);
    expect(performance.now() - startedAt).toBeLessThan(1000);

    expect(matches.length).toBeGreaterThanOrEqual(15);
    const keys = matches.map((match) => match.path.toLowerCase());
    for (const [index, key] of keys.entries()) {
      const overlapping = keys.filter((other, at) => at !== index && (other === key || other.startsWith(`${key}\\`)));
      expect(overlapping, key).toEqual([]);
    }
    for (const match of matches) {
      expect(match.evidence.trim().length, match.path).toBeGreaterThan(0);
      expect(isNeverOffered(match.path, env), match.path).toBe(false);
    }
  });
});
