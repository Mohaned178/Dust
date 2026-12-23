import { join } from 'node:path';
import type { Entry, Marker, NotableFile } from '../model/types';
import type { Enumerator } from './enumerator';
import { isNotableFile, NotableFileList } from './notable-files';
import { projectFileKind } from './project-files';
import { DEFAULT_CLUSTER_SIZE, roundUpToCluster } from '../system/cluster';

export interface DirScanContext {
  enumerator: Enumerator;
  isExcluded: (absPath: string) => boolean;
  shouldAbort?: () => boolean;
  clusterSize?: number;
  /** The folder is the scan root, which may be a link. */
  isRoot?: boolean;
  onEntry?: (contribution: { entries: 1; files: 0 | 1; bytes: number; path: string }) => void;
}

export interface DirScanResult {
  path: string;
  directBytes: number;
  directAllocatedBytes: number;
  directFileCount: number;
  linkCount: number;
  linkPaths: string[];
  errorCount: number;
  newestMtimeMs: number;
  partial: boolean;
  /** The folder could not be listed at all. */
  unreadable: boolean;
  aborted: boolean;
  entryCount: number;
  childDirs: string[];
  markers: Marker[];
  notableFiles: NotableFile[];
}

export function scanDirectory(dir: string, trackMtime: boolean, ctx: DirScanContext): DirScanResult {
  const result: DirScanResult = {
    path: dir,
    directBytes: 0,
    directAllocatedBytes: 0,
    directFileCount: 0,
    linkCount: 0,
    linkPaths: [],
    errorCount: 0,
    newestMtimeMs: 0,
    partial: false,
    unreadable: false,
    aborted: false,
    entryCount: 0,
    childDirs: [],
    markers: [],
    notableFiles: [],
  };
  let notable: NotableFileList | null = null;

  const clusterSize = ctx.clusterSize ?? DEFAULT_CLUSTER_SIZE;
  let managedFileSeen = false;

  let entries: Entry[];
  try {
    const listing = ctx.enumerator.list(dir, ctx.isRoot);
    entries = listing.entries;
    result.errorCount = listing.entryErrors;
    result.partial = listing.partial === true;
  } catch {
    result.errorCount = 1;
    result.partial = true;
    result.unreadable = true;
    return result;
  }

  for (const entry of entries) {
    if (ctx.shouldAbort?.()) {
      result.aborted = true;
      result.partial = true;
      break;
    }
    result.entryCount += 1;
    const abs = join(dir, entry.name);

    if (ctx.isExcluded(abs)) {
      ctx.onEntry?.({ entries: 1, files: 0, bytes: 0, path: dir });
      continue;
    }

    if (entry.kind === 'link') {
      result.linkCount += 1;
      result.linkPaths.push(abs);
      ctx.onEntry?.({ entries: 1, files: 0, bytes: 0, path: dir });
      continue;
    }

    if (entry.kind === 'file') {
      if (entry.managed && !managedFileSeen) {
        managedFileSeen = true;
        result.markers.push({ kind: 'managed-folder', path: dir });
      }
      result.directBytes += entry.size;
      result.directAllocatedBytes += entry.allocated ?? roundUpToCluster(entry.size, clusterSize);
      result.directFileCount += 1;
      if (trackMtime && entry.mtimeMs > result.newestMtimeMs) result.newestMtimeMs = entry.mtimeMs;
      if (isPackageJsonMarker(dir, entry.name)) {
        result.markers.push({ kind: 'package-json', path: abs });
      } else if (isCacheDirTag(entry.name)) {
        result.markers.push({ kind: 'cachedir-tag', path: abs });
      }
      const project = projectFileKind(entry.name);
      if (project && !pathHasNodeModules(dir)) result.markers.push({ kind: project, path: abs });
      if (isNotableFile(entry.name, entry.size)) {
        notable ??= new NotableFileList();
        notable.add({ path: abs, size: entry.size, mtimeMs: entry.mtimeMs });
      }
      ctx.onEntry?.({ entries: 1, files: 1, bytes: entry.size, path: dir });
      continue;
    }

    if (isNodeModulesRootMarker(dir, entry.name)) {
      result.markers.push({ kind: 'node-modules', path: abs });
    }
    if (entry.name.toLowerCase() === '.git') {
      result.markers.push({ kind: 'git-dir', path: abs });
    }
    if (entry.managed) result.markers.push({ kind: 'managed-folder', path: abs });
    result.childDirs.push(abs);
    ctx.onEntry?.({ entries: 1, files: 0, bytes: 0, path: dir });
  }

  if (notable) result.notableFiles = notable.toArray();
  return result;
}

export function isCacheDirTag(name: string): boolean {
  return name.length === 12 && name.toLowerCase() === 'cachedir.tag';
}

export function isPackageJsonMarker(dir: string, name: string): boolean {
  return name.toLowerCase() === 'package.json' && !pathHasNodeModules(dir);
}

export function isNodeModulesRootMarker(dir: string, name: string): boolean {
  return name.toLowerCase() === 'node_modules' && !pathHasNodeModules(dir);
}

export function pathHasNodeModules(dir: string): boolean {
  return dir.toLowerCase().split(/[\\/]/).includes('node_modules');
}

export function isMtimeTrackedChild(name: string): boolean {
  const lower = name.toLowerCase();
  return lower !== 'node_modules' && lower !== '.git';
}
