// Benchmark harness for the Dust scan engine.
//
// Synthetic mode (default):
//   npx tsx scripts/bench-scan.ts --files 200000 [--workers 8] [--split 20000] [--legacy]
// Real-disk mode (the spec section 8 validation spike):
//   npx tsx scripts/bench-scan.ts --root "C:\\" [--workers 8] [--split 20000] [--method auto|native|walk]
// Speed guard (docs/CLEANUP-AND-STORE-PLAN.md workstream 0):
//   npx tsx scripts/bench-scan.ts --root "C:\\" --runs 3 --rules --out baseline.json
//   npx tsx scripts/bench-scan.ts --root "C:\\" --runs 3 --rules --check baseline.json [--tolerance 0.05]
//
// On a volume root, an elevated (administrator) shell reads the NTFS MFT
// directly. Otherwise the Rust scanner runs when it is built (npm run
// build:native), and the TypeScript walker when it is not. --method native and
// --method walk pick one of those two.
//
// --rules also times the work that runs after the scan: project
// classification, every inventory rule and detection. Installed apps are
// read once before the runs and the Recycle Bin query is stubbed, because both
// are fixed costs that do not grow with the tree. --check exits with code 1
// when the median scan + rules time exceeds the baseline's by more than the
// tolerance (default 5 %).
//
// The real-disk run must be executed on the developer machine (2-4M entries)
// with Windows Defender enabled, before any UI investment. If the budget
// (1M files < 45 s target, 60 s acceptable) is missed, the levers in order
// are: worker-count tuning, split-size tuning, native enumerator.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  classifyProjects,
  createInventoryRules,
  createNodeFsProbe,
  defaultRuleEnv,
  detectRemovable,
  listInstalledApps,
  ScanSession,
} from '../src/index';
import type { InstalledAppsSnapshot, RuleContext, ScanResult } from '../src/index';

interface Args {
  files: number;
  root: string | null;
  workers: number | undefined;
  split: number | undefined;
  legacy: boolean;
  method: 'auto' | 'native' | 'walk';
  runs: number;
  rules: boolean;
  out: string | null;
  check: string | null;
  tolerance: number;
}

interface BenchReport {
  root: string;
  mode: string;
  method: string;
  workers: number | string;
  splitAfterEntries: number | string;
  status: string;
  files: number;
  bytes: number;
  folders: number;
  errors: number;
  runs: number;
  scanMs: number[];
  rulesMs: number[] | null;
  ruleMatches: number | null;
  scanMedianMs: number;
  rulesMedianMs: number | null;
  totalMedianMs: number;
  filesPerSecond: number;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    files: 200_000,
    root: null,
    workers: undefined,
    split: undefined,
    legacy: false,
    method: 'auto',
    runs: 1,
    rules: false,
    out: null,
    check: null,
    tolerance: 0.05,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === '--files' && value) args.files = Number(value);
    else if (flag === '--root' && value) args.root = value;
    else if (flag === '--workers' && value) args.workers = Number(value);
    else if (flag === '--split' && value) args.split = Number(value);
    else if (flag === '--legacy') args.legacy = true;
    else if (flag === '--method' && value) args.method = value === 'walk' || value === 'native' ? value : 'auto';
    else if (flag === '--runs' && value) args.runs = Math.max(1, Number(value));
    else if (flag === '--rules') args.rules = true;
    else if (flag === '--out' && value) args.out = value;
    else if (flag === '--check' && value) args.check = value;
    else if (flag === '--tolerance' && value) args.tolerance = Number(value);
  }
  return args;
}

function createSyntheticTree(files: number): string {
  const root = mkdtempSync(join(tmpdir(), 'dust-bench-'));
  const dirCount = 200;
  const perDir = Math.ceil(files / dirCount);
  for (let d = 0; d < dirCount; d += 1) {
    const dir = join(root, `dir-${d}`);
    mkdirSync(dir, { recursive: true });
    for (let f = 0; f < perDir; f += 1) {
      writeFileSync(join(dir, `file-${f}.txt`), '');
    }
  }
  return root;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

function runScan(root: string, args: Args): Promise<ScanResult> {
  const session = new ScanSession({
    root,
    mft: args.method === 'auto',
    native: args.method === 'walk' ? false : undefined,
    pool: args.legacy
      ? false
      : {
          workers: args.workers,
          splitAfterEntries: args.split,
          workerPath: join(import.meta.dirname, '..', 'src', 'scan', 'worker-entry.ts'),
          execArgv: ['--import', 'tsx'],
        },
  });
  return session.start();
}

// Mirrors the rule part of the app's finalize step (app/src/main/host/engine-host.ts).
async function runRules(result: ScanResult, installs: InstalledAppsSnapshot): Promise<number> {
  const env = defaultRuleEnv();
  const probe = createNodeFsProbe();
  const { projects } = classifyProjects({ root: result.root, tree: result.tree, markers: result.markers, probe });
  const ctx: RuleContext = {
    root: result.root,
    tree: result.tree,
    markers: result.markers,
    notableFiles: result.notableFiles,
    probe,
    projects,
    installs,
  };
  const rules = createInventoryRules(env, {
    recycleBin: { enumerate: () => ({ fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null }) },
  });
  let matches = 0;
  for (const rule of rules) matches += (await rule.match(ctx)).length;
  matches += (await detectRemovable(ctx, env)).matches.length;
  return matches;
}

function checkAgainst(baselinePath: string, report: BenchReport, tolerance: number): number {
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8')) as BenchReport;
  const baselineRules = baseline.rulesMedianMs !== null;
  const reportRules = report.rulesMedianMs !== null;
  if (baseline.method !== report.method || baselineRules !== reportRules) {
    console.error(
      `Not comparable: baseline is method=${baseline.method} rules=${baselineRules}, ` +
        `this run is method=${report.method} rules=${reportRules}.`,
    );
    return 1;
  }
  const limit = Math.round(baseline.totalMedianMs * (1 + tolerance));
  const change = ((report.totalMedianMs / baseline.totalMedianMs - 1) * 100).toFixed(1);
  const verdict = report.totalMedianMs <= limit ? 'PASS' : 'FAIL';
  console.error(
    `${verdict}: ${report.totalMedianMs} ms vs baseline ${baseline.totalMedianMs} ms (${change} %, limit ${limit} ms). ` +
      `Files ${report.files} vs ${baseline.files}.`,
  );
  return verdict === 'PASS' ? 0 : 1;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  let root = args.root;
  let synthetic: string | null = null;
  if (!root) {
    synthetic = createSyntheticTree(args.files);
    root = synthetic;
  }

  try {
    const installs: InstalledAppsSnapshot = args.rules ? await listInstalledApps() : { apps: [], trusted: false };
    const scanMs: number[] = [];
    const rulesMs: number[] = [];
    let result: ScanResult | null = null;
    let ruleMatches: number | null = null;

    for (let run = 0; run < args.runs; run += 1) {
      const startedAt = performance.now();
      result = await runScan(root, args);
      scanMs.push(Math.round(performance.now() - startedAt));
      if (args.rules) {
        const rulesStartedAt = performance.now();
        ruleMatches = await runRules(result, installs);
        rulesMs.push(Math.round(performance.now() - rulesStartedAt));
      }
    }
    if (!result) throw new Error('No scan ran.');
    if (args.method === 'native' && result.method !== 'native') {
      throw new Error('The Rust scanner did not run. Build it with "npm run build:native".');
    }

    const scanMedianMs = median(scanMs);
    const rulesMedianMs = args.rules ? median(rulesMs) : null;
    const report: BenchReport = {
      root,
      mode: args.legacy ? 'legacy' : 'pool',
      method: result.method ?? 'walk',
      workers: args.legacy ? 1 : (args.workers ?? 'default'),
      splitAfterEntries: args.split ?? 'default',
      status: result.status,
      files: result.filesScanned,
      bytes: result.bytesSeen,
      folders: result.tree.size(),
      errors: result.errors,
      runs: args.runs,
      scanMs,
      rulesMs: args.rules ? rulesMs : null,
      ruleMatches,
      scanMedianMs,
      rulesMedianMs,
      totalMedianMs: scanMedianMs + (rulesMedianMs ?? 0),
      filesPerSecond: scanMedianMs > 0 ? Math.round((result.filesScanned / scanMedianMs) * 1000) : 0,
    };
    const json = JSON.stringify(report, null, 2);
    console.log(json);
    if (args.out) writeFileSync(args.out, `${json}\n`);
    if (args.check) process.exitCode = checkAgainst(args.check, report, args.tolerance);
  } finally {
    // Only the generated temp tree is deleted here; a user-provided --root is
    // never removed.
    if (synthetic) rmSync(synthetic, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
