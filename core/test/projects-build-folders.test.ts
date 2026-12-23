import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CleanupReport } from '../src/cleaner/cleaner';
import type { Marker } from '../src/model/types';
import { classifyProjects } from '../src/projects/classify';
import { INSTALLED_SOFTWARE_REASON } from '../src/projects/installed-software';
import { TEMP_FOLDER_REASON, TOOL_FILES_REASON } from '../src/projects/places';
import type { ProjectOptions, ProjectRecord, ProjectType } from '../src/projects/types';
import { npmProjectModulesRule } from '../src/rules/inventory/npm-project-modules';
import { projectFileKind } from '../src/scanner/project-files';
import { pruneSnapshotAfterCleanup } from '../src/snapshot/prune';
import { parseSnapshot, SNAPSHOT_SCHEMA_VERSION } from '../src/snapshot/schema';
import type { SnapshotData } from '../src/snapshot/schema';
import { Fixture } from './fixtures';
import { scannedContext } from './rule-coverage-fixtures';

describe('build folders of Rust, .NET, Java and Python projects', () => {
  let fixture: Fixture;
  let projectFiles: Marker[];

  beforeEach(() => {
    fixture = new Fixture();
    projectFiles = [];
  });
  afterEach(() => {
    fixture.cleanup();
  });

  function put(rel: string, content = 'x'): string {
    const path = fixture.file(rel, content);
    const kind = projectFileKind(basename(path));
    if (kind !== null) projectFiles.push({ kind, path });
    return path;
  }

  const rust = (dir: string): void => {
    put(`${dir}/Cargo.toml`);
    put(`${dir}/target/.rustc_info.json`);
  };

  // The markers are made here, so that the test does not depend on which scanner emits them.
  async function context(options: ProjectOptions = {}) {
    const ctx = await scannedContext(fixture);
    const known = new Set(ctx.markers.map((marker) => `${marker.kind} ${marker.path}`));
    ctx.markers.push(...projectFiles.filter((marker) => !known.has(`${marker.kind} ${marker.path}`)));
    const all: ProjectOptions = { minBuildBytes: 0, userProfile: join(fixture.root, 'profile'), ...options };
    return { ctx, options: all };
  }

  async function classify(options: ProjectOptions = {}): Promise<ProjectRecord[]> {
    const { ctx, options: all } = await context(options);
    return classifyProjects({ ...ctx, ...all }).projects;
  }

  const at = (projects: ProjectRecord[], rel: string, type?: ProjectType): ProjectRecord => {
    const found = projects.find(
      (entry) => entry.path === join(fixture.root, rel) && (type === undefined || entry.type === type),
    );
    if (!found) throw new Error(`no project at ${rel}`);
    return found;
  };

  const folders = (project: ProjectRecord): string[] =>
    project.nodeModules.paths.map((location) => basename(location.path)).sort();

  it('finds the build folders of each type, with their commands', async () => {
    rust('r');
    put('r/Cargo.lock');
    put('d/App.csproj');
    put('d/obj/project.assets.json');
    put('d/obj/App.csproj.nuget.g.props');
    put('d2/Tool.csproj');
    put('d2/bin/Debug/net8.0/Tool.dll');
    put('d2/obj/Release/x');
    put('m/pom.xml');
    put('m/mvnw.cmd');
    put('m/target/classes/A.class');
    put('g/build.gradle.kts');
    put('g/settings.gradle.kts');
    put('g/gradlew.bat');
    put('g/build/classes/A.class');
    put('g/.gradle/8.5/x');
    put('p/pyproject.toml');
    put('p/uv.lock');
    put('p/.venv/pyvenv.cfg');

    const projects = await classify();
    expect(projects).toHaveLength(6);
    expect(at(projects, 'r')).toMatchObject({
      type: 'rust',
      name: 'r',
      kind: 'project',
      packageManager: 'unknown',
      offered: true,
      restorability: { grade: 'green', reasons: [], restoreCommand: 'cargo build' },
    });
    expect(at(projects, 'd')).toMatchObject({
      type: 'dotnet',
      name: 'App',
      restorability: { grade: 'green', restoreCommand: 'dotnet build' },
    });
    expect(folders(at(projects, 'd2'))).toEqual(['bin', 'obj']);
    expect(at(projects, 'd2').restorability.grade).toBe('yellow');
    expect(at(projects, 'm').restorability).toMatchObject({ grade: 'green', restoreCommand: '.\\mvnw package' });
    expect(folders(at(projects, 'g'))).toEqual(['.gradle', 'build']);
    expect(at(projects, 'g').restorability).toMatchObject({ grade: 'green', restoreCommand: '.\\gradlew build' });
    expect(at(projects, 'p').restorability).toMatchObject({ grade: 'green', restoreCommand: 'uv sync' });
  });

  it('ignores a folder whose content does not prove what it is', async () => {
    put('r/Cargo.toml');
    put('r/target/notes');
    put('d/App.csproj');
    put('d/obj/model.obj');
    // A committed bin folder with scripts, next to subfolders that look like build output.
    put('d/bin/run.cmd');
    put('d/bin/Debug/a');
    put('m/pom.xml');
    put('m/target/shot.png');
    put('g/build.gradle');
    put('g/build/classes/a');
    put('g/build/make.js');
    put('g2/build.gradle');
    put('g2/build/libs/vendor.jar');
    put('g2/.gradle/caches/8.5/x');
    put('p/requirements.txt');
    put('p/venv/lib/x');

    expect(await classify()).toEqual([]);
  });

  it('skips project files inside build folders and node_modules', async () => {
    rust('r');
    rust('r/target/package/inner');
    put('p/pyproject.toml');
    put('p/.venv/pyvenv.cfg');
    put('p/.venv/Lib/site-packages/x/pyproject.toml');
    put('p/.venv/Lib/site-packages/x/.venv/pyvenv.cfg');
    rust('web/node_modules/dep');
    put('p/.venv/share/lab/package.json', '{}');
    put('p/.venv/share/lab/node_modules/a/index.js');

    const projects = await classify();
    // web/node_modules itself is an orphan, as before.
    expect(projects.map((entry) => entry.type).sort()).toEqual(['node', 'python', 'rust']);
  });

  it('keeps one record per type in one folder, and one for Maven and Gradle together', async () => {
    put('both/package.json', '{}');
    put('both/node_modules/a/index.js');
    put('both/pyproject.toml');
    put('both/.venv/pyvenv.cfg');
    put('j/pom.xml');
    put('j/build.gradle');
    put('j/target/classes/a');
    put('j/build/libs/a.jar');
    put('j/build/tmp/a');
    // Both name target: it is offered once.
    rust('rm');
    put('rm/pom.xml');
    put('rm/target/classes/a');

    const projects = await classify();
    const both = projects.filter((entry) => entry.path === join(fixture.root, 'both'));
    expect(both.map((entry) => entry.type).sort()).toEqual(['node', 'python']);
    expect(folders(at(projects, 'j'))).toEqual(['build', 'target']);
    expect(at(projects, 'j').restorability.restoreCommand).toBe('mvn package');
    expect(projects.filter((entry) => entry.path === join(fixture.root, 'rm')).map((entry) => entry.type)).toEqual([
      'rust',
    ]);
  });

  it('grades by lock files and by what the folder holds', async () => {
    rust('nolock');
    put('g/build.gradle');
    put('g/build/intermediates/a');
    put('g/build/outputs/apk/a.apk');
    put('poetry/pyproject.toml');
    put('poetry/poetry.lock');
    put('poetry/.venv/pyvenv.cfg');
    put('req/requirements.txt');
    put('req/venv/pyvenv.cfg');
    put('plain/pyproject.toml');
    put('plain/.venv/pyvenv.cfg');
    put('plain/venv/pyvenv.cfg');
    rust('db');
    put('db/Cargo.lock');
    put('db/target/app.sqlite');

    const projects = await classify();
    expect(at(projects, 'nolock').restorability).toMatchObject({
      grade: 'yellow',
      reasons: ['no Cargo.lock: dependency versions may change'],
    });
    expect(at(projects, 'g').restorability).toMatchObject({ grade: 'yellow', restoreCommand: 'gradle build' });
    expect(at(projects, 'poetry').restorability).toMatchObject({ grade: 'green', restoreCommand: 'poetry install' });
    expect(at(projects, 'req').restorability).toMatchObject({
      grade: 'yellow',
      restoreCommand: 'cmd /c "python -m venv venv && venv\\Scripts\\pip install -r requirements.txt"',
    });
    expect(at(projects, 'plain').restorability).toMatchObject({
      grade: 'yellow',
      reasons: ['no lock file: package versions may change'],
      restoreCommand: 'cmd /c "python -m venv .venv && .venv\\Scripts\\pip install -e ."',
    });
    expect(at(projects, 'db').restorability).toMatchObject({
      grade: 'yellow',
      reasons: ['build folder also holds a database'],
    });
  });

  it('judges the place a project is in as it does for Node', async () => {
    for (const dir of ['profile/.tool/app', 'Program Files/x', 'u/AppData/Local/x', 'tmp/x', 'pinned']) rust(dir);
    put('profile/.tool/app/Cargo.lock');

    const projects = await classify({
      tempFolders: [join(fixture.root, 'tmp')],
      pins: [join(fixture.root, 'pinned')],
    });
    expect(at(projects, 'profile/.tool/app')).toMatchObject({
      offered: true,
      restorability: { grade: 'yellow', reasons: [TOOL_FILES_REASON] },
    });
    // The fixture is itself in Temp, so AppData\Local\x is what makes this one installed software.
    expect(at(projects, 'u/AppData/Local/x')).toMatchObject({
      offered: false,
      restorability: { grade: 'not-offered', reasons: [INSTALLED_SOFTWARE_REASON] },
    });
    expect(at(projects, 'tmp/x')).toMatchObject({
      offered: false,
      restorability: { grade: 'not-offered', reasons: [TEMP_FOLDER_REASON] },
    });
    expect(at(projects, 'pinned')).toMatchObject({ pinned: true, offered: false });

    const global = await classify({ globalInstallRoots: [join(fixture.root, 'Program Files')] });
    expect(at(global, 'Program Files/x').offered).toBe(false);
    const external = await classify({ isExternal: () => true });
    expect(external.every((entry) => !entry.offered)).toBe(true);
  });

  it('leaves out projects with less than the minimum size', async () => {
    rust('small');
    rust('big');
    put('big/target/debug/app.exe', 'x'.repeat(1024 * 1024));

    const projects = await classify({ minBuildBytes: undefined });
    expect(projects.map((entry) => entry.name)).toEqual(['big']);
  });

  it('offers the folders through the project rule, with the type in the evidence', async () => {
    rust('r');
    const { ctx, options } = await context();
    const matches = await npmProjectModulesRule(options).match(ctx);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      path: join(fixture.root, 'r', 'target'),
      grade: 'review',
      recovery: { kind: 'regenerate', command: 'cargo build' },
    });
    expect(matches[0]!.evidence).toMatch(/^Rust project · /);
  });

  describe('in a saved scan', () => {
    const snapshot = (projects: ProjectRecord[]): SnapshotData => ({
      schemaVersion: SNAPSHOT_SCHEMA_VERSION,
      rulesVersion: '5',
      root: 'C:\\',
      startedAt: 1,
      finishedAt: 2,
      cleanedAt: null,
      status: 'complete',
      disks: [],
      categories: [],
      matches: [],
      folders: [],
      projects,
    });

    const record = (type: ProjectType, names: string[]): ProjectRecord => ({
      path: 'C:\\p',
      name: 'p',
      kind: 'project',
      type,
      packageManager: 'unknown',
      pinned: false,
      workspaceCount: 0,
      nodeModules: { paths: names.map((name) => ({ path: `C:\\p\\${name}`, bytes: 100 })), bytes: names.length * 100 },
      activity: { ms: null, source: 'unknown' },
      recency: 'unknown',
      restorability: { grade: 'green', reasons: [], restoreCommand: 'x' },
      offered: true,
      evidence: [],
    });

    const cleaned = (...names: string[]): CleanupReport => ({
      planId: 'p',
      startedAt: 1,
      finishedAt: 2,
      items: names.map((name) => ({
        path: `C:\\p\\${name}`,
        ruleId: 'npm-project-modules',
        action: 'delete-path',
        status: 'done',
        plannedBytes: 100,
        deletedBytes: 100,
        skippedLocked: 0,
        errors: [],
      })),
      deletedBytes: names.length * 100,
      skippedLocked: 0,
      itemErrors: 0,
      heldBytes: 0,
      holdSessionId: null,
    });

    it('drops the folders that are gone, and the record with the last one', () => {
      const saved = snapshot([record('dotnet', ['bin', 'obj']), record('python', ['.venv'])]);
      const once = pruneSnapshotAfterCleanup(saved, cleaned('bin'), 3);
      expect(once.projects.map((entry) => entry.type)).toEqual(['dotnet', 'python']);
      expect(once.projects[0]!.nodeModules).toEqual({ paths: [{ path: 'C:\\p\\obj', bytes: 100 }], bytes: 100 });
      expect(once.projects[1]!.nodeModules.bytes).toBe(100);
      const twice = pruneSnapshotAfterCleanup(once, cleaned('obj', '.venv'), 4);
      expect(twice.projects).toEqual([]);
    });

    it('loads with and without a type, and refuses an unknown one', () => {
      const old = record('node', ['node_modules']);
      delete old.type;
      expect(parseSnapshot(JSON.stringify(snapshot([old, record('rust', ['target'])]))).projects).toHaveLength(2);
      expect(() => parseSnapshot(JSON.stringify(snapshot([{ ...old, type: 'go' as ProjectType }])))).toThrow(
        'projects',
      );
    });
  });
});
