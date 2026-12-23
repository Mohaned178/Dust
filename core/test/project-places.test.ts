import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyProjects } from '../src/projects/classify';
import { TOOL_FILES_REASON, isToolFolderPath, projectPlaces } from '../src/projects/places';
import { createInventoryRules } from '../src/rules/inventory';
import { systemTempRule } from '../src/rules/inventory/system-temp';
import type { RuleEnv } from '../src/rules/paths';
import type { RuleMatch } from '../src/rules/types';
import { SnapshotStore } from '../src/snapshot/store';
import { Fixture } from './fixtures';
import { profileEnv, scannedContext } from './rule-coverage-fixtures';

const DAY = 24 * 60 * 60 * 1000;

describe('projects that are not the user’s own', () => {
  let fixture: Fixture;
  let env: RuleEnv;

  beforeEach(() => {
    fixture = new Fixture();
    env = profileEnv(fixture);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fixture.cleanup();
  });

  function project(rel: string): string {
    fixture.file(`${rel}/package.json`, '{"name":"x"}');
    fixture.file(`${rel}/package-lock.json`, '{}');
    fixture.file(`${rel}/node_modules/a/index.js`, '12345');
    return join(fixture.root, rel, 'node_modules');
  }

  async function found(): Promise<RuleMatch[]> {
    const NO_BIN = { enumerate: () => ({ fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null }) };
    const rules = createInventoryRules(env, { recycleBin: NO_BIN });
    const ctx = await scannedContext(fixture);
    const wanted = rules.filter((rule) => rule.id === 'npm-project-modules' || rule.id === 'system-temp');
    return (await Promise.all(wanted.map((rule) => rule.match(ctx)))).flat();
  }

  it('grades packages below a dot-folder of the profile review, and only those', async () => {
    const tool = project('user/.config/opencode');
    const deeper = project('user/.claude/plugins/cache/a/1.0.0');
    const orphan = join(fixture.file('user/.cache/tool/node_modules/a/index.js', 'x'), '../..');
    const own = [project('user/code/app'), project('user/code/.hidden/app'), project('work/.sandbox/app')];

    const matches = await found();
    const byPath = new Map(matches.map((match) => [match.path, match]));
    for (const path of [tool, deeper, orphan]) {
      expect(byPath.get(path)?.grade, path).toBe('review');
      expect(byPath.get(path)?.evidence, path).toContain(TOOL_FILES_REASON);
    }
    for (const path of own) expect(byPath.get(path)?.grade, path).toBe('safe');
  });

  it('knows the dot-folders of other accounts, and ignores the rest', () => {
    const profile = 'C:\\Users\\me';
    const tool = ['C:\\Users\\me\\.config\\a', 'c:\\users\\ME\\.vscode', 'C:\\Users\\other\\.claude\\a'];
    const own = [
      'C:\\Users\\me\\a\\.b',
      'C:\\Users\\me',
      'D:\\work\\.sandbox\\a',
      'C:\\Users\\mel\\a',
      'C:\\Users\\.x',
    ];
    for (const path of tool) expect(isToolFolderPath(path, profile), path).toBe(true);
    for (const path of own) expect(isToolFolderPath(path, profile), path).toBe(false);
    expect(isToolFolderPath('D:\\work\\.sandbox\\a', 'D:\\me')).toBe(false);
  });

  it('leaves packages in a Temp folder to the Temp rule, also when that has nothing to offer yet', async () => {
    project('user/AppData/Local/Temp/scratch');
    fixture.file('user/AppData/Local/Temp/loose/node_modules/a/index.js', 'x');
    expect(await found()).toEqual([]);

    // Two days later the Temp rule counts the packages, and they are still not offered a second time.
    const ctx = await scannedContext(fixture);
    const later = await systemTempRule(env, { now: () => Date.now() + 2 * DAY }).match(ctx);
    expect(later.map((match) => match.path)).toEqual([env.temp]);
    expect(later[0]!.bytes).toBeGreaterThan(5);
    const { projects } = classifyProjects({ ...ctx, ...projectPlaces(env) });
    expect(projects.map((entry) => entry.offered)).toEqual([false, false]);
  });

  it('does not count a Temp folder that the Temp rule would refuse', () => {
    const refused = { ...env, temp: fixture.dir('user/Documents') };
    expect(projectPlaces(refused).tempFolders).not.toContain(refused.temp);
    expect(projectPlaces({ ...env, temp: join(fixture.root, 'missing', 'Temp') }).tempFolders).toEqual([]);
  });

  it('regrades a saved scan that still calls a tool’s packages safe', async () => {
    const tool = project('user/.config/opencode');
    const own = project('user/code/app');
    const ctx = await scannedContext(fixture);
    // As an older version saved it: it did not know about tool folders.
    const { projects } = classifyProjects({ ...ctx, userProfile: 'C:\\nobody' });
    expect(projects.map((entry) => entry.restorability.grade)).toEqual(['green', 'green']);
    const store = new SnapshotStore({
      snapshotPath: join(fixture.root, 'saved', 'snapshot.json'),
      userPath: join(fixture.root, 'saved', 'user.json'),
    });
    const match = { ruleId: 'npm-project-modules', category: 'npm-projects', bytes: 5, grade: 'safe' as const };
    store.save({
      schemaVersion: 2,
      rulesVersion: '2',
      root: fixture.root,
      startedAt: 1,
      finishedAt: 2,
      cleanedAt: null,
      status: 'complete',
      folders: [],
      projects,
      categories: [],
      matches: [
        { ...match, path: tool, evidence: 'Project' },
        { ...match, path: own, evidence: 'Project' },
      ],
      findings: [],
      disks: [],
    });

    vi.stubEnv('USERPROFILE', env.userProfile);
    const loaded = store.load();
    if (loaded.kind !== 'ok') throw new Error(JSON.stringify(loaded));
    expect(loaded.snapshot.matches.map((entry) => entry.grade)).toEqual(['review', 'safe']);
    expect(loaded.snapshot.matches[0]!.evidence).toContain(TOOL_FILES_REASON);
    const grades = Object.fromEntries(
      loaded.snapshot.projects.map((entry) => [entry.path.includes('.config') ? 'tool' : 'own', entry.restorability]),
    );
    expect(grades.tool).toMatchObject({ grade: 'yellow', reasons: [TOOL_FILES_REASON], restoreCommand: 'npm ci' });
    expect(grades.own).toMatchObject({ grade: 'green' });
  });
});
