import { join } from 'node:path';
import type { AggregateTree, TreeNode } from '../../model/tree';
import { aboutMatch } from '../about';
import type { MatchAbout } from '../about';
import { ruleRecovery } from '../recovery';
import type { RuleIdWithRecovery } from '../recovery';
import type { ActionGrade, FsProbe, RuleContext, RuleMatch } from '../types';

function trimmed(path: string): string {
  return path.replace(/[\\/]+$/, '');
}

export interface ProbeEntry {
  name: string;
  path: string;
  directory: boolean;
}

/** The entries of a folder, links left out. Null when it cannot be read, so callers can tell that from empty. */
export function readEntries(probe: FsProbe, dir: string): ProbeEntry[] | null {
  try {
    return probe
      .listDirectory(dir)
      .filter((entry) => !entry.isSymbolicLink())
      .map((entry) => ({ name: entry.name, path: join(dir, entry.name), directory: entry.isDirectory() }));
  } catch {
    return null;
  }
}

/** A real folder: not a file, and not a link or junction to somewhere else. */
export function isFolder(probe: FsProbe, path: string): boolean {
  const stat = probe.stat(path);
  return stat !== null && stat.isDirectory() && !stat.isSymbolicLink();
}

/** The scanned folder for a path. Windows ignores case but the tree does not ("pip\cache" against "pip\Cache"). */
export function findNode(tree: AggregateTree, path: string): TreeNode | undefined {
  const target = trimmed(path);
  const exact = tree.get(target);
  if (exact !== undefined) return exact;
  const segments = target.split(/[\\/]+/);
  const drive = segments.shift() ?? '';
  let node = tree.get(`${drive.toUpperCase()}\\`) ?? tree.get(`${drive.toLowerCase()}\\`);
  for (const segment of segments) {
    if (node === undefined) return undefined;
    const wanted = `\\${segment.toLowerCase()}`;
    node = tree.children(node.path).find((child) => child.path.toLowerCase().endsWith(wanted));
  }
  return node;
}

function nodeFacts(node: TreeNode | undefined): Pick<MatchAbout, 'files' | 'newestMs'> {
  if (node === undefined || !node.complete) return {};
  return { files: node.fileCount, ...(node.newestMtimeMs > 0 ? { newestMs: node.newestMtimeMs } : {}) };
}

export interface FolderMatchOptions {
  evidence: string;
  grade?: ActionGrade;
  adminRequired?: boolean;
}

/** The match for one folder, or none when the scan measured it and it is empty. */
export function folderMatches(
  ctx: RuleContext,
  ruleId: RuleIdWithRecovery,
  path: string,
  options: FolderMatchOptions,
): RuleMatch[] {
  if (!isFolder(ctx.probe, path)) return [];
  const node = findNode(ctx.tree, path);
  if (node !== undefined && node.complete && node.bytes === 0) return [];
  const about = aboutMatch(ruleId, path);
  return [
    {
      path,
      bytes: node?.bytes ?? 0,
      grade: options.grade ?? 'safe',
      recovery: ruleRecovery(ruleId),
      evidence: options.evidence,
      ...(about === undefined ? {} : { about: { ...about, ...nodeFacts(node) } }),
      ...(options.adminRequired === undefined ? {} : { adminRequired: options.adminRequired }),
    },
  ];
}
