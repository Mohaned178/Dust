import type { AggregateTree } from '../model/tree';
import type { Marker } from '../model/types';
import type { FsProbe } from '../rules/types';

export type PackageManager = 'npm' | 'yarn' | 'pnpm' | 'bun' | 'unknown';

export type ProjectType = 'node' | 'rust' | 'dotnet' | 'java' | 'python';

export type ProjectKind = 'project' | 'monorepo' | 'orphaned-node-modules';

export type RecencyGroup = 'active' | 'occasional' | 'dead' | 'unknown';

export type RestorabilityGrade = 'green' | 'yellow' | 'not-offered';

export type ActivitySource = 'files' | 'git-reflog' | 'manifest' | 'unknown';

export interface NodeModulesLocation {
  path: string;
  bytes: number;
}

export interface Restorability {
  grade: RestorabilityGrade;
  reasons: string[];
  restoreCommand: string | null;
}

export interface ProjectActivity {
  ms: number | null;
  source: ActivitySource;
}

export interface ProjectRecord {
  path: string;
  name: string;
  kind: ProjectKind;
  /** Unset in scans saved before Dust knew other types: a Node project. */
  type?: ProjectType;
  packageManager: PackageManager;
  pinned: boolean;
  workspaceCount: number;
  /** The folders that can be rebuilt. Named after the first type Dust knew; saved scans use the name. */
  nodeModules: { paths: NodeModulesLocation[]; bytes: number };
  activity: ProjectActivity;
  recency: RecencyGroup;
  restorability: Restorability;
  offered: boolean;
  evidence: string[];
}

export interface ProjectAnalysis {
  projects: ProjectRecord[];
}

export interface RecencyThresholds {
  activeDays: number;
  occasionalDays: number;
}

export interface ProjectPlaces {
  /** Projects below a dot-folder directly in here belong to a tool. Unset: the current user's profile. */
  userProfile?: string;
  /** Temp folders the Temp rule cleans. What is in them is not offered a second time as a project. */
  tempFolders?: string[];
}

export interface ProjectOptions extends ProjectPlaces {
  now?: () => number;
  thresholds?: Partial<RecencyThresholds>;
  pins?: string[];
  isExternal?: (path: string) => boolean;
  globalInstallRoots?: string[];
  /** Build folders of Rust, .NET, Java and Python projects smaller than this together are left out. Unset: 1 MB. */
  minBuildBytes?: number;
}

export interface ClassifyInput extends ProjectOptions {
  root: string;
  tree: AggregateTree;
  markers: Marker[];
  probe: FsProbe;
}
