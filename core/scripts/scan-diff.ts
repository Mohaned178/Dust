import type { AggregateTree, TreeNode } from '../src/model/tree';
import type { ScanResult } from '../src/scanner/session';

const FIELDS = [
  'bytes',
  'allocatedBytes',
  'fileCount',
  'folderCount',
  'linkCount',
  'newestMtimeMs',
  'errorCount',
  'partial',
  'complete',
] as const;

export interface ScanDifference {
  path: string;
  /** What differs, with both values. */
  detail: string;
}

/**
 * Every difference between two scans of the same root. The order of children and markers does not count; the order of
 * notable files does.
 */
export function diffScans(a: ScanResult, b: ScanResult): ScanDifference[] {
  const out: ScanDifference[] = [];
  for (const field of ['status', 'filesScanned', 'bytesSeen', 'errors'] as const) {
    if (a[field] !== b[field]) out.push({ path: a.root, detail: `result.${field}: ${a[field]} / ${b[field]}` });
  }
  const left = allNodes(a.tree);
  const right = allNodes(b.tree);
  for (const [path, node] of left) {
    const other = right.get(path);
    if (!other) {
      out.push({ path, detail: 'only in the first scan' });
      continue;
    }
    const changed = FIELDS.filter((field) => node[field] !== other[field]);
    if (changed.length > 0) {
      out.push({ path, detail: changed.map((field) => `${field}: ${node[field]} / ${other[field]}`).join(', ') });
    }
  }
  for (const path of right.keys()) if (!left.has(path)) out.push({ path, detail: 'only in the second scan' });

  const keys = (result: ScanResult) =>
    new Map(result.markers.map((marker) => [`${marker.kind} ${marker.path}`, marker]));
  const leftMarkers = keys(a);
  const rightMarkers = keys(b);
  if (a.markers.length !== leftMarkers.size) out.push({ path: a.root, detail: 'duplicate markers in the first scan' });
  if (b.markers.length !== rightMarkers.size)
    out.push({ path: b.root, detail: 'duplicate markers in the second scan' });
  for (const [key, marker] of leftMarkers) {
    if (!rightMarkers.has(key)) out.push({ path: marker.path, detail: `${marker.kind} marker only in the first scan` });
  }
  for (const [key, marker] of rightMarkers) {
    if (!leftMarkers.has(key)) out.push({ path: marker.path, detail: `${marker.kind} marker only in the second scan` });
  }

  const files = (result: ScanResult) => new Map(result.notableFiles.map((file) => [file.path, file]));
  const leftFiles = files(a);
  const rightFiles = files(b);
  for (const [path, file] of leftFiles) {
    const other = rightFiles.get(path);
    if (!other) out.push({ path, detail: 'notable file only in the first scan' });
    else if (other.size !== file.size || other.mtimeMs !== file.mtimeMs) {
      out.push({ path, detail: `notable file: ${JSON.stringify(file)} / ${JSON.stringify(other)}` });
    }
  }
  for (const path of rightFiles.keys()) {
    if (!leftFiles.has(path)) out.push({ path, detail: 'notable file only in the second scan' });
  }
  const common = (list: ScanResult['notableFiles'], others: Map<string, unknown>) =>
    list.map((file) => file.path).filter((path) => others.has(path));
  if (common(a.notableFiles, rightFiles).join('\n') !== common(b.notableFiles, leftFiles).join('\n')) {
    out.push({ path: a.root, detail: 'notable files are in a different order' });
  }
  return out;
}

export function allNodes(tree: AggregateTree): Map<string, TreeNode> {
  const out = new Map<string, TreeNode>();
  const pending = tree.roots();
  for (let node = pending.pop(); node; node = pending.pop()) {
    out.set(node.path, node);
    for (const child of tree.children(node.path)) pending.push(child);
  }
  return out;
}
