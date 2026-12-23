// What a very large drive costs after it was read: the folder tree, the projects, the rules and the saved scan.
//
//   npx tsx scripts/bench-large.ts [--root "C:\\"] [--folders 3000000]
//
// Scans a real drive once and repeats its folders in memory under other names until there are enough, so the shape is
// a real one. Nothing is written, and the disk is not asked about the made-up folders.
import { ScanSession } from '../src/scanner/session';
import { AggregateTree } from '../src/model/tree';
import type { FolderRecord, Marker } from '../src/model/types';
import { classifyProjects } from '../src/projects/classify';
import { createInventoryRules } from '../src/rules/inventory';
import { detectRemovable } from '../src/rules/detect';
import { defaultRuleEnv } from '../src/rules/paths';
import type { FsProbe, RuleContext } from '../src/rules/types';
import { buildSnapshot } from '../src/snapshot/build';

const option = (name: string, fallback: string): string => {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : (process.argv[at + 1] ?? fallback);
};
const root = option('--root', 'C:\\');
const wanted = Number(option('--folders', '3000000'));

const mb = (bytes: number): number => Math.round(bytes / 1024 / 1024);
const collect = (globalThis as { gc?: () => void }).gc;

async function step<T>(name: string, run: () => T | Promise<T>): Promise<T> {
  const startedAt = performance.now();
  const value = await run();
  const ms = Math.round(performance.now() - startedAt);
  collect?.();
  console.log(`${name.padEnd(22)} ${String(ms).padStart(7)} ms   heap ${mb(process.memoryUsage().heapUsed)} MB`);
  return value;
}

const real = await new ScanSession({ root, mft: false, native: {} }).start();
const records: FolderRecord[] = [];
const pending = [real.root];
for (let path = pending.pop(); path !== undefined; path = pending.pop()) {
  const node = real.tree.get(path);
  if (node === undefined) continue;
  records.push({
    path: node.path.slice(real.root.length),
    bytes: node.bytes,
    allocatedBytes: node.allocatedBytes,
    fileCount: node.fileCount,
    folderCount: node.folderCount,
    linkCount: node.linkCount,
    newestMtimeMs: node.newestMtimeMs,
    errorCount: node.errorCount,
    partial: node.partial,
  });
  for (const child of node.children) pending.push(child);
}
// A scan reports a folder after everything in it.
records.reverse();
const copies = Math.max(1, Math.round(wanted / records.length));
const heapLimit = mb((await import('node:v8')).getHeapStatistics().heap_size_limit);
console.log(`${records.length} real folders, ${copies} times. Heap limit ${heapLimit} MB.`);

const tree = new AggregateTree();
const markers: Marker[] = [];
const place = (copy: number, rest: string): string =>
  copy === 0 ? `${real.root}${rest}` : `${real.root}Copy ${copy}\\${rest}`;
await step('folder tree', () => {
  for (let copy = copies - 1; copy >= 0; copy -= 1) {
    for (const record of records)
      tree.addFolder({ ...record, path: place(copy, record.path).replace(/(?<=.{3})\\$/, '') });
    for (const marker of real.markers) {
      markers.push({ kind: marker.kind, path: place(copy, marker.path.slice(real.root.length)) });
    }
  }
});
console.log(`${tree.size()} folders, ${markers.length} markers`);

// Answers like a disk on which none of the made-up places exist.
const probe: FsProbe = {
  exists: () => false,
  stat: () => null,
  listDirectory: () => [],
  readFile: () => null,
  listSome: () => [],
  readHeader: () => null,
};
const env = defaultRuleEnv();
const { projects } = await step('projects', () => classifyProjects({ root: real.root, tree, markers, probe }));
const ctx: RuleContext = { root: real.root, tree, markers, notableFiles: real.notableFiles, probe, projects };
const bin = { fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null };
await step('fixed rules', async () => {
  for (const rule of createInventoryRules(env, { recycleBin: { enumerate: () => bin } })) await rule.match(ctx);
});
const { matches } = await step('detection', () => detectRemovable(ctx, env));
const saved = await step('saved scan', () =>
  JSON.stringify(
    buildSnapshot({
      root: real.root,
      startedAt: 0,
      finishedAt: 0,
      status: 'complete',
      tree,
      projects,
      categories: [],
      disks: [],
    }),
  ),
);
console.log(`${matches.length} matches, saved scan ${mb(saved.length)} MB`);
console.log(`peak memory of the process ${Math.round(process.resourceUsage().maxRSS / 1024)} MB`);
