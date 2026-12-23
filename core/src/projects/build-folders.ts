import type { Dirent } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';
import { canonicalizePath } from '../cleaner/guard';
import type { AggregateTree } from '../model/tree';
import type { Marker, ProjectFileKind } from '../model/types';
import { signInName } from '../rules/detect/signs';
import type { Sign } from '../rules/detect/signs';
import type { FsProbe } from '../rules/types';
import { ancestorKeys } from './discover';
import type { NodeModulesLocation, ProjectType, Restorability } from './types';

export type BuildType = Exclude<ProjectType, 'node'>;

export const PROJECT_TYPE_LABELS: Readonly<Record<ProjectType, string>> = {
  node: 'Node',
  rust: 'Rust',
  dotnet: '.NET',
  java: 'Java',
  python: 'Python',
};

export const DEFAULT_MIN_BUILD_BYTES = 1024 * 1024;

export interface BuildUnit {
  root: string;
  type: BuildType;
  name: string;
  folders: NodeModulesLocation[];
  /** The project files that made this folder a project. */
  projectFiles: string[];
  /** Kinds of the user's own data directly in one of the folders. */
  data: Sign[];
  /** A Gradle build folder with finished apps or packages in it. */
  finishedOutput: boolean;
}

export interface BuildFoldersInput {
  tree: AggregateTree;
  markers: Marker[];
  probe: FsProbe;
  minBytes?: number;
}

const TYPE_OF: Readonly<Record<ProjectFileKind, BuildType>> = {
  'cargo-toml': 'rust',
  csproj: 'dotnet',
  'pom-xml': 'java',
  'gradle-build': 'java',
  pyproject: 'python',
};

/** The order in which types claim a folder two of them could name. */
const TYPES: readonly BuildType[] = ['rust', 'dotnet', 'java', 'python'];

// A folder with more entries than this cannot be judged from a part of them.
const LIST_LIMIT = 5000;

const DATA_SIGNS: ReadonlySet<Sign> = new Set<Sign>([
  'a database',
  'documents',
  'keys or passwords',
  'mail',
  'a disk image',
]);

/** Written by the build tools themselves; their names can hold the project's name, such as Auth.csproj.nuget.g.props. */
const TOOL_OWN = /^(\.rustc_info\.json|\.cargo-lock|cachedir\.tag|project\.assets\.json|pyvenv\.cfg)$|\.nuget\./i;

const SCRIPTS = new Set(['.js', '.mjs', '.cjs', '.kts', '.groovy', '.gradle', '.sh']);

interface Listing {
  files: string[];
  folders: string[];
}

/** Lower-cased names. Null when the folder cannot be read in full. */
function list(probe: FsProbe, path: string): Listing | null {
  let entries: Dirent[];
  try {
    entries = probe.listSome ? probe.listSome(path, LIST_LIMIT) : probe.listDirectory(path);
  } catch {
    return null;
  }
  if (entries.length >= LIST_LIMIT) return null;
  const listing: Listing = { files: [], folders: [] };
  for (const entry of entries) {
    (entry.isDirectory() ? listing.folders : listing.files).push(entry.name.toLowerCase());
  }
  return listing;
}

type Proof = (listing: Listing) => boolean;

const has = (names: string[], wanted: string[]): boolean => names.some((name) => wanted.includes(name));

const rustTarget: Proof = ({ files }) => has(files, ['.rustc_info.json', 'cachedir.tag']);

const dotnetObj: Proof = ({ files, folders }) =>
  files.some((name) => name === 'project.assets.json' || name.endsWith('.nuget.g.props')) ||
  has(folders, ['debug', 'release']);

// Scripts and programs that someone put in a folder called bin lie directly in it; build output does not.
const dotnetBin: Proof = ({ files, folders }) =>
  files.length === 0 && has(folders, ['debug', 'release', 'x64', 'x86', 'arm64', 'any cpu']);

const mavenTarget: Proof = ({ folders }) => has(folders, ['classes', 'test-classes', 'maven-status', 'maven-archiver']);

// "libs" alone can be someone's own collection of jars.
const gradleBuild: Proof = ({ files, folders }) =>
  (has(folders, ['classes', 'intermediates', 'kotlin']) || (folders.includes('tmp') && folders.includes('libs'))) &&
  !files.some((name) => signInName(name) === 'source code' || SCRIPTS.has(extname(name)));

// The Gradle folder of a user account has the same name; it holds downloads and settings, not one project's state.
const gradleState: Proof = ({ files, folders }) =>
  !has(folders, ['caches', 'wrapper', 'daemon']) &&
  (has([...files, ...folders], ['buildoutputcleanup', 'file-system.probe', 'vcs-1', 'checksums']) ||
    folders.some((name) => /^\d+(\.\d+)+(-[\w.-]+)?$/.test(name)));

const pythonEnv: Proof = ({ files }) => files.includes('pyvenv.cfg');

function candidates(type: BuildType, kinds: ReadonlySet<Marker['kind']>): Array<[string, Proof]> {
  switch (type) {
    case 'rust':
      return [['target', rustTarget]];
    case 'dotnet':
      return [
        ['bin', dotnetBin],
        ['obj', dotnetObj],
      ];
    case 'java': {
      const out: Array<[string, Proof]> = [];
      if (kinds.has('pom-xml')) out.push(['target', mavenTarget]);
      if (kinds.has('gradle-build')) out.push(['build', gradleBuild], ['.gradle', gradleState]);
      return out;
    }
    case 'python':
      return [
        ['.venv', pythonEnv],
        ['venv', pythonEnv],
      ];
  }
}

function isProjectFile(marker: Marker): marker is Marker & { kind: ProjectFileKind } {
  return Object.hasOwn(TYPE_OF, marker.kind);
}

interface ProjectDir {
  dir: string;
  types: Map<BuildType, Array<Marker & { kind: ProjectFileKind }>>;
}

/** Folders next to a project file that its build tool can make again. Their content has to prove it. */
export function findBuildFolders(input: BuildFoldersInput): BuildUnit[] {
  const { tree, probe } = input;
  const minBytes = input.minBytes ?? DEFAULT_MIN_BUILD_BYTES;

  const dirs = new Map<string, ProjectDir>();
  for (const marker of input.markers) {
    if (!isProjectFile(marker)) continue;
    const dir = dirname(marker.path);
    if (dir.toLowerCase().split(/[\\/]/).includes('node_modules')) continue;
    let entry = dirs.get(dir);
    if (!entry) dirs.set(dir, (entry = { dir, types: new Map() }));
    const type = TYPE_OF[marker.kind];
    const found = entry.types.get(type);
    if (found) found.push(marker);
    else entry.types.set(type, [marker]);
  }

  // Shortest first: what lies inside a build folder is only looked at after that folder is known.
  const ordered = [...dirs.values()].sort((a, b) => a.dir.length - b.dir.length || (a.dir < b.dir ? -1 : 1));
  const accepted = new Set<string>();
  const units: BuildUnit[] = [];

  for (const { dir, types } of ordered) {
    if (isAccepted(dir, accepted)) continue;
    const children = new Map(tree.children(dir).map((child) => [basename(child.path).toLowerCase(), child]));
    if (children.size === 0) continue;

    for (const type of TYPES) {
      const markers = types.get(type);
      if (!markers) continue;
      const unit: BuildUnit = {
        root: dir,
        type,
        name: nameOf(dir, type, markers),
        folders: [],
        projectFiles: markers.map((marker) => marker.path),
        data: [],
        finishedOutput: false,
      };
      for (const [name, proves] of candidates(type, new Set(markers.map((marker) => marker.kind)))) {
        const child = children.get(name);
        if (!child) continue;
        const key = canonicalizePath(child.path).toLowerCase();
        if (accepted.has(key)) continue;
        const listing = list(probe, child.path);
        if (listing === null || !proves(listing)) continue;
        accepted.add(key);
        unit.folders.push({ path: child.path, bytes: child.bytes });
        for (const file of listing.files) {
          const sign = TOOL_OWN.test(file) ? null : signInName(file);
          if (sign !== null && DATA_SIGNS.has(sign) && !unit.data.includes(sign)) unit.data.push(sign);
        }
        if (name === 'build' && has(listing.folders, ['outputs', 'distributions'])) unit.finishedOutput = true;
      }
      if (unit.folders.length === 0) continue;
      if (unit.folders.reduce((sum, folder) => sum + folder.bytes, 0) >= minBytes) units.push(unit);
    }
  }
  return units;
}

function isAccepted(dir: string, accepted: ReadonlySet<string>): boolean {
  for (const key of ancestorKeys(dir)) if (accepted.has(key)) return true;
  return false;
}

function nameOf(dir: string, type: BuildType, markers: Marker[]): string {
  if (type === 'dotnet' && markers.length === 1) {
    const file = basename(markers[0]!.path);
    return file.slice(0, file.length - extname(file).length);
  }
  return basename(dir) || dir;
}

/** How safe it is to remove the folders, and the command that makes them again. */
export function gradeBuildUnit(unit: BuildUnit, probe: FsProbe): Restorability {
  const beside = (name: string): boolean => probe.exists(join(unit.root, name));
  const names = unit.folders.map((folder) => basename(folder.path).toLowerCase());
  const reasons: string[] = [];
  let restoreCommand: string;

  switch (unit.type) {
    case 'rust':
      restoreCommand = 'cargo build';
      if (!beside('Cargo.lock')) reasons.push('no Cargo.lock: dependency versions may change');
      break;
    case 'dotnet':
      restoreCommand = 'dotnet build';
      if (names.includes('bin')) reasons.push('programs started from the bin folder may have saved files in it');
      break;
    case 'java':
      if (names.includes('target')) restoreCommand = beside('mvnw.cmd') ? '.\\mvnw package' : 'mvn package';
      else restoreCommand = beside('gradlew.bat') ? '.\\gradlew build' : 'gradle build';
      if (unit.finishedOutput) reasons.push('holds finished apps or packages: keep the ones you gave to others');
      break;
    case 'python': {
      const env = basename(unit.folders[0]!.path);
      const viaPip = (what: string): string => `cmd /c "python -m venv ${env} && ${env}\\Scripts\\pip install ${what}"`;
      if (beside('uv.lock')) restoreCommand = 'uv sync';
      else if (beside('poetry.lock')) restoreCommand = 'poetry install';
      else if (beside('requirements.txt')) {
        restoreCommand = viaPip('-r requirements.txt');
        reasons.push('packages installed by hand are not in requirements.txt');
      } else {
        restoreCommand = viaPip('-e .');
        reasons.push('no lock file: package versions may change');
      }
      break;
    }
  }

  for (const sign of unit.data) reasons.push(`build folder also holds ${sign}`);
  return { grade: reasons.length === 0 ? 'green' : 'yellow', reasons, restoreCommand };
}
