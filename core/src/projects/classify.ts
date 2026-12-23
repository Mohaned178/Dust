import { basename, dirname, join, sep } from 'node:path';
import { canonicalizePath } from '../cleaner/guard';
import { PROJECT_TYPE_LABELS, findBuildFolders, gradeBuildUnit } from './build-folders';
import type { BuildUnit } from './build-folders';
import type { AggregateTree } from '../model/tree';
import { createManagedCheck, type ManagedCheck } from '../rules/managed';
import type { FsProbe } from '../rules/types';
import { ancestorKeys, discoverProjects } from './discover';
import { INSTALLED_SOFTWARE_REASON, isInstalledSoftwarePath } from './installed-software';
import type { DiscoveredOrphan, DiscoveredUnit } from './discover';
import { PUBLIC_REGISTRY_HOSTS, parsePackageManager, sampleRegistryHosts } from './manifest';
import type { LockfileName } from './manifest';
import { TEMP_FOLDER_REASON, TOOL_FILES_REASON, holdsToolFiles, isInsideAny } from './places';
import type {
  ActivitySource,
  ClassifyInput,
  PackageManager,
  ProjectActivity,
  ProjectAnalysis,
  ProjectRecord,
  RecencyGroup,
  RecencyThresholds,
  Restorability,
} from './types';

const DAY = 24 * 60 * 60 * 1000;

export const MANAGED_REASON =
  'kept the same on other devices by another program \u2014 deleting would delete it there too';

const GLOBAL_INSTALL_ROOT_REASON = 'global install root \u2014 not offered (Phase 2)';

export const DEFAULT_RECENCY_THRESHOLDS: RecencyThresholds = Object.freeze({ activeDays: 30, occasionalDays: 180 });

export function classifyProjects(input: ClassifyInput): ProjectAnalysis {
  const { units, orphans } = discoverProjects({ tree: input.tree, markers: input.markers, probe: input.probe });
  const now = (input.now ?? Date.now)();
  const thresholds: RecencyThresholds = { ...DEFAULT_RECENCY_THRESHOLDS, ...(input.thresholds ?? {}) };
  const pins = new Set((input.pins ?? []).map((pin) => canonicalizePath(pin).toLowerCase()));

  const builds = findBuildFolders({
    tree: input.tree,
    markers: input.markers,
    probe: input.probe,
    minBytes: input.minBuildBytes,
  });
  const buildFolders = new Set(
    builds.flatMap((unit) => unit.folders.map((folder) => canonicalizePath(folder.path).toLowerCase())),
  );
  // Packages inside a build folder go with it. Listed on their own as well, their size would count twice.
  const isBuilt = (path: string): boolean => {
    if (buildFolders.size === 0) return false;
    for (const key of ancestorKeys(path)) if (buildFolders.has(key)) return true;
    return false;
  };

  const projects = [
    ...units.filter((unit) => !isBuilt(unit.root)).map((unit) => classifyUnit(unit, input, now, thresholds, pins)),
    ...orphans.filter((orphan) => !isBuilt(orphan.path)).map((orphan) => classifyOrphan(orphan, input, pins)),
    ...builds.map((unit) => classifyBuildUnit(unit, input, now, thresholds, pins)),
  ];
  projects.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { projects };
}

function classifyUnit(
  unit: DiscoveredUnit,
  input: ClassifyInput,
  now: number,
  thresholds: RecencyThresholds,
  pins: Set<string>,
): ProjectRecord {
  const manager = resolveManager(unit);
  const restorability = gradeForPlace(unit.root, unit.nodeModules, input, () =>
    resolveRestorability(unit, input.probe, manager),
  );
  const activity = computeActivity(unit.root, [join(unit.root, 'package.json')], input.tree, input.probe);
  const recency = recencyOf(activity, now, thresholds);
  const place = placeOf(unit.root, input, pins);
  const bytes = unit.nodeModules.reduce((sum, entry) => sum + entry.bytes, 0);

  const evidence: string[] = [
    manager.label,
    unit.monorepo ? `Monorepo · ${unit.workspaceCount} packages` : 'Project',
    describeActivity(activity, now),
    ...restorability.reasons,
  ];
  if (unit.pnp) evidence.push('Yarn Plug\u2019n\u2019Play detected');
  evidence.push(...place.evidence);
  if (unit.nodeModules.length === 0) evidence.push('node_modules not present');

  return {
    path: unit.root,
    name: unit.name,
    kind: unit.monorepo ? 'monorepo' : 'project',
    type: 'node',
    packageManager: manager.manager,
    pinned: place.pinned,
    workspaceCount: unit.workspaceCount,
    nodeModules: { paths: unit.nodeModules, bytes },
    activity,
    recency,
    restorability,
    offered: place.open && restorability.grade !== 'not-offered' && unit.nodeModules.length > 0,
    evidence,
  };
}

function classifyBuildUnit(
  unit: BuildUnit,
  input: ClassifyInput,
  now: number,
  thresholds: RecencyThresholds,
  pins: Set<string>,
): ProjectRecord {
  const restorability = gradeForPlace(unit.root, unit.folders, input, () => gradeBuildUnit(unit, input.probe));
  const activity = computeActivity(unit.root, unit.projectFiles, input.tree, input.probe);
  const place = placeOf(unit.root, input, pins);
  return {
    path: unit.root,
    name: unit.name,
    kind: 'project',
    type: unit.type,
    packageManager: 'unknown',
    pinned: place.pinned,
    workspaceCount: 0,
    nodeModules: { paths: unit.folders, bytes: unit.folders.reduce((sum, entry) => sum + entry.bytes, 0) },
    activity,
    recency: recencyOf(activity, now, thresholds),
    restorability,
    offered: place.open && restorability.grade !== 'not-offered',
    evidence: [
      PROJECT_TYPE_LABELS[unit.type],
      'Project',
      describeActivity(activity, now),
      ...restorability.reasons,
      ...place.evidence,
    ],
  };
}

/** Where a project is decides whether it may be offered at all, whatever its type. */
function gradeForPlace(
  root: string,
  folders: ReadonlyArray<{ path: string }>,
  input: ClassifyInput,
  grade: () => Restorability,
): Restorability {
  if (isManagedProject(root, folders, createManagedCheck(input.markers))) {
    return { grade: 'not-offered', reasons: [MANAGED_REASON], restoreCommand: null };
  }
  if (isInstalledSoftwarePath(root)) {
    return { grade: 'not-offered', reasons: [INSTALLED_SOFTWARE_REASON], restoreCommand: null };
  }
  if (isInsideAny(root, input.tempFolders ?? [])) {
    return { grade: 'not-offered', reasons: [TEMP_FOLDER_REASON], restoreCommand: null };
  }
  const restorability = grade();
  if (restorability.grade !== 'not-offered' && holdsToolFiles(root, folders, input.userProfile)) {
    restorability.grade = 'yellow';
    restorability.reasons.unshift(TOOL_FILES_REASON);
  }
  return restorability;
}

function isManagedProject(root: string, folders: ReadonlyArray<{ path: string }>, check: ManagedCheck): boolean {
  return check.isManaged(root) || folders.some(({ path }) => check.isManaged(path) || check.holdsManaged(path));
}

function placeOf(root: string, input: ClassifyInput, pins: Set<string>) {
  const pinned = pins.has(canonicalizePath(root).toLowerCase());
  const external = input.isExternal?.(root) ?? false;
  const globalInstallRoot = isUnderAnyRoot(root, input.globalInstallRoots);
  const evidence: string[] = [];
  if (pinned) evidence.push('pinned by user — never suggested');
  if (external) evidence.push('external drive — not offered in MVP');
  if (globalInstallRoot) evidence.push(GLOBAL_INSTALL_ROOT_REASON);
  return { pinned, open: !pinned && !external && !globalInstallRoot, evidence };
}

function classifyOrphan(orphan: DiscoveredOrphan, input: ClassifyInput, pins: Set<string>): ProjectRecord {
  const parentDir = dirname(orphan.path);
  const pinned = pins.has(canonicalizePath(orphan.path).toLowerCase());
  const external = input.isExternal?.(parentDir) ?? false;
  const globalInstallRoot = isUnderAnyRoot(orphan.path, input.globalInstallRoots);
  const installedSoftware = isInstalledSoftwarePath(orphan.path);
  const inTemp = isInsideAny(orphan.path, input.tempFolders ?? []);
  const managed = isManagedProject(parentDir, [{ path: orphan.path }], createManagedCheck(input.markers));
  const reasons = ['no manifest or lockfile found — node_modules cannot be recreated'];
  const evidence = ['Orphaned node_modules — no package.json above', 'cannot be recreated'];
  if (globalInstallRoot) {
    reasons.push(GLOBAL_INSTALL_ROOT_REASON);
    evidence.push(GLOBAL_INSTALL_ROOT_REASON);
  }
  if (installedSoftware) {
    reasons.unshift(INSTALLED_SOFTWARE_REASON);
    evidence.push(INSTALLED_SOFTWARE_REASON);
  } else if (inTemp) {
    reasons.splice(0, reasons.length, TEMP_FOLDER_REASON);
    evidence.push(TEMP_FOLDER_REASON);
  } else if (holdsToolFiles(orphan.path, [], input.userProfile)) {
    reasons.unshift(TOOL_FILES_REASON);
    evidence.push(TOOL_FILES_REASON);
  }
  if (managed) {
    reasons.unshift(MANAGED_REASON);
    evidence.push(MANAGED_REASON);
  }
  return {
    path: orphan.path,
    name: basename(parentDir),
    kind: 'orphaned-node-modules',
    type: 'node',
    packageManager: 'unknown',
    pinned,
    workspaceCount: 0,
    nodeModules: { paths: [{ path: orphan.path, bytes: orphan.bytes }], bytes: orphan.bytes },
    activity: { ms: null, source: 'unknown' },
    recency: 'unknown',
    restorability: {
      grade: 'yellow',
      reasons,
      restoreCommand: null,
    },
    offered: !managed && !pinned && !external && !globalInstallRoot && !installedSoftware && !inTemp,
    evidence,
  };
}

function isUnderAnyRoot(path: string, roots: string[] | undefined): boolean {
  if (!roots || roots.length === 0) return false;
  const candidate = canonicalizePath(path).toLowerCase();
  const childSep = sep.toLowerCase();
  return roots.some((root) => {
    const canonicalRoot = canonicalizePath(root).toLowerCase();
    return candidate === canonicalRoot || candidate.startsWith(canonicalRoot + childSep);
  });
}

interface ManagerResolution {
  manager: PackageManager;
  label: string;
  unsupportedReason: string | null;
}

function resolveManager(unit: DiscoveredUnit): ManagerResolution {
  const field = unit.manifest.packageManagerField;
  if (field) {
    const parsed = parsePackageManager(field);
    if (parsed && ['npm', 'yarn', 'pnpm', 'bun'].includes(parsed.name)) {
      const manager = parsed.name as PackageManager;
      if (manager === 'yarn' && parsed.major !== null && parsed.major >= 2) {
        return {
          manager,
          label: `yarn ${parsed.major} (Berry)`,
          unsupportedReason: `yarn ${parsed.major} (Berry) is not supported — Phase 2`,
        };
      }
      if (manager === 'pnpm') {
        return { manager, label: 'pnpm', unsupportedReason: 'pnpm is not supported — Phase 2' };
      }
      if (manager === 'bun') {
        return { manager, label: 'bun', unsupportedReason: 'bun is not supported — Phase 2' };
      }
      return { manager, label: manager, unsupportedReason: null };
    }
  }

  if (unit.lockfiles.includes('pnpm-lock.yaml')) {
    return { manager: 'pnpm', label: 'pnpm', unsupportedReason: 'pnpm is not supported — Phase 2' };
  }
  if (unit.lockfiles.includes('bun.lockb')) {
    return { manager: 'bun', label: 'bun', unsupportedReason: 'bun is not supported — Phase 2' };
  }
  if (unit.lockfiles.includes('yarn.lock')) {
    return { manager: 'yarn', label: 'yarn (classic)', unsupportedReason: null };
  }
  if (unit.lockfiles.includes('package-lock.json')) {
    return { manager: 'npm', label: 'npm', unsupportedReason: null };
  }
  return { manager: 'unknown', label: 'unknown package manager', unsupportedReason: null };
}

function resolveRestorability(unit: DiscoveredUnit, probe: FsProbe, manager: ManagerResolution): Restorability {
  const notOfferedReasons: string[] = [];
  if (manager.unsupportedReason) notOfferedReasons.push(manager.unsupportedReason);
  if (unit.pnp) notOfferedReasons.push("Yarn Plug'n'Play project — no node_modules to clean");
  if (notOfferedReasons.length > 0) {
    return { grade: 'not-offered', reasons: notOfferedReasons, restoreCommand: null };
  }

  const hasLockfile = unit.lockfiles.includes('package-lock.json') || unit.lockfiles.includes('yarn.lock');
  const reasons: string[] = [];
  if (!hasLockfile) {
    reasons.push('no lockfile — dependency versions may drift on reinstall');
  }
  if (unit.patches) {
    reasons.push('patches/ directory present — verify patch-package runs after install');
  }

  const privateHosts = detectPrivateRegistryHosts(unit, probe);
  if (privateHosts.length > 0) {
    reasons.push(`lockfile references a private registry (${privateHosts[0]}) — ensure access before removing`);
  }

  const grade = reasons.length === 0 ? 'green' : 'yellow';
  const restoreCommand =
    grade === 'green'
      ? manager.manager === 'yarn'
        ? 'yarn install --frozen-lockfile'
        : 'npm ci'
      : manager.manager === 'yarn'
        ? 'yarn install'
        : 'npm install';

  return { grade, reasons, restoreCommand };
}

function detectPrivateRegistryHosts(unit: DiscoveredUnit, probe: FsProbe): string[] {
  const lockfile: LockfileName | undefined = unit.lockfiles.find(
    (name) => name === 'package-lock.json' || name === 'yarn.lock',
  );
  if (!lockfile) return [];
  const content = probe.readFile(join(unit.root, lockfile));
  if (content === null) return [];
  return sampleRegistryHosts(content).filter((host) => !PUBLIC_REGISTRY_HOSTS.has(host));
}

function computeActivity(root: string, projectFiles: string[], tree: AggregateTree, probe: FsProbe): ProjectActivity {
  const files = tree.get(root)?.newestMtimeMs ?? 0;
  const reflog = probe.stat(join(root, '.git', 'logs', 'HEAD'))?.mtimeMs ?? 0;
  const manifest = Math.max(0, ...projectFiles.map((path) => probe.stat(path)?.mtimeMs ?? 0));

  let ms = 0;
  let source: ActivitySource = 'unknown';
  if (files > 0) {
    ms = files;
    source = 'files';
  }
  if (reflog > ms) {
    ms = reflog;
    source = 'git-reflog';
  }
  if (manifest > ms) {
    ms = manifest;
    source = 'manifest';
  }
  return ms > 0 ? { ms, source } : { ms: null, source: 'unknown' };
}

function recencyOf(activity: ProjectActivity, now: number, thresholds: RecencyThresholds): RecencyGroup {
  if (activity.ms === null) return 'unknown';
  const age = now - activity.ms;
  if (age <= thresholds.activeDays * DAY) return 'active';
  if (age <= thresholds.occasionalDays * DAY) return 'occasional';
  return 'dead';
}

function describeActivity(activity: ProjectActivity, now: number): string {
  if (activity.ms === null) return 'Last activity: unknown';
  const days = Math.max(Math.floor((now - activity.ms) / DAY), 0);
  return `Last activity: ${days}d ago (${activity.source})`;
}
