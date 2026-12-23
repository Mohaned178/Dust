// Scans one folder with the Rust scanner and the TypeScript walker and lists
// every difference.
//
//   npm run build:native && npx tsx scripts/compare-native-scan.ts --root "C:\\" [--workers 8] [--top 40]
//
// A disk in use changes while it is scanned. So the Rust scanner runs before
// and after the walker: a folder both Rust scans agree on, but the walker does
// not, is a real mismatch. Everything else changed in the meantime.
// Exits with code 1 when there is a real mismatch.
import { join } from 'node:path';
import { ScanSession } from '../src/scanner/session';
import type { ScanMethod, ScanResult } from '../src/scanner/session';
import { diffScans } from './scan-diff';

function parseArgs(argv: string[]): { root: string; workers: number | undefined; top: number } {
  const args = { root: 'C:\\', workers: undefined as number | undefined, top: 40 };
  for (let i = 0; i < argv.length; i += 1) {
    const value = argv[i + 1];
    if (argv[i] === '--root' && value) args.root = value;
    if (argv[i] === '--workers' && value) args.workers = Number(value);
    if (argv[i] === '--top' && value) args.top = Number(value);
  }
  return args;
}

async function run(root: string, workers: number | undefined, method: ScanMethod): Promise<ScanResult> {
  const startedAt = performance.now();
  const result = await new ScanSession({
    root,
    mft: false,
    native: method === 'native' ? {} : false,
    pool: {
      workers,
      workerPath: join(import.meta.dirname, '..', 'src', 'scan', 'worker-entry.ts'),
      execArgv: ['--import', 'tsx'],
    },
  }).start();
  if (result.method !== method) {
    throw new Error(`The ${method} scan was not used (got ${result.method}). Run "npm run build:native" first.`);
  }
  console.log(
    `${method.padEnd(6)} ${String(Math.round(performance.now() - startedAt)).padStart(7)} ms  files=${result.filesScanned}` +
      `  folders=${result.tree.size()}  bytes=${result.bytesSeen}  errors=${result.errors}  markers=${result.markers.length}` +
      `  notable=${result.notableFiles.length}`,
  );
  return result;
}

async function main(): Promise<void> {
  const { root, workers, top } = parseArgs(process.argv.slice(2));
  const before = await run(root, workers, 'native');
  const walk = await run(root, workers, 'walk');
  const after = await run(root, workers, 'native');

  const changed = new Set(diffScans(before, after).map((difference) => difference.path));
  const differences = diffScans(before, walk);
  const real = differences.filter((difference) => !changed.has(difference.path));

  console.log(`\n${differences.length} difference(s), ${differences.length - real.length} in folders that changed.`);
  console.log(`${real.length} real mismatch(es) (native / walker):`);
  for (const { path, detail } of real.slice(0, top)) console.log(`  ${path}\n    ${detail}`);
  process.exitCode = real.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
