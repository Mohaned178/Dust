// Scans drives of every kind, each with the same known tree on it, with every way Dust can scan.
//
//   npx tsx scripts/volume-matrix.ts --folder D:\some\empty\place   one tree on an existing drive; changes nothing else
//   npx tsx scripts/volume-matrix.ts --volumes                      makes virtual drives; only on GitHub's machines
//
// --volumes needs an administrator and gives drive letters away, so it refuses to run on anybody's own PC.
// Exits with code 1 when a scan says something else than what is on the drive.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ScanSession } from '../src/scanner/session';
import type { ScanMethod, ScanResult } from '../src/scanner/session';
import { checkAgainstKnown, createKnownTree, unlockKnownTree } from './known-tree';

interface Way {
  name: string;
  method: ScanMethod;
  /** Picks one of the TypeScript folder readers. */
  reader?: 'find' | 'node';
}

const WAYS: Way[] = [
  { name: 'rust', method: 'native' },
  { name: 'typescript', method: 'walk' },
  { name: 'typescript, FindFirstFile', method: 'walk', reader: 'find' },
];
/** The last resort. Node cannot tell links from other tagged files, and cannot open names that are not valid Unicode. */
const PLAIN_WAY: Way = { name: 'typescript, Node', method: 'walk', reader: 'node' };
const FILE_TABLE: Way = { name: 'file table', method: 'mft' };

interface Drive {
  name: string;
  format: string;
  rich: boolean;
  megabytes: number;
  /** Not every Windows can make it. */
  optional?: boolean;
}

const DRIVES: Drive[] = [
  { name: 'NTFS, 4 KB clusters', format: 'fs=ntfs unit=4096', rich: true, megabytes: 300 },
  { name: 'NTFS, 64 KB clusters', format: 'fs=ntfs unit=64K', rich: true, megabytes: 500 },
  { name: 'NTFS, compressed', format: 'fs=ntfs compress', rich: true, megabytes: 300 },
  { name: 'exFAT', format: 'fs=exfat', rich: false, megabytes: 500 },
  { name: 'FAT32', format: 'fs=fat32', rich: false, megabytes: 500 },
  { name: 'ReFS', format: 'fs=refs', rich: true, megabytes: 8000, optional: true },
];

async function scan(root: string, way: Way): Promise<ScanResult> {
  if (way.reader === undefined) delete process.env.DUST_ENUMERATOR;
  else process.env.DUST_ENUMERATOR = way.reader;
  const result = await new ScanSession({
    root,
    mft: way.method === 'mft',
    native: way.method === 'native' ? {} : false,
    pool: {
      workers: 3,
      workerPath: join(import.meta.dirname, '..', 'src', 'scan', 'worker-entry.ts'),
      execArgv: ['--import', 'tsx'],
    },
  }).start();
  if (result.method !== way.method) throw new Error(`${way.name} was not used, but ${result.method}`);
  return result;
}

/** Number of ways that gave a wrong answer. */
async function check(title: string, scanRoot: string, treeRoot: string, ways: Way[], rich: boolean, strict: boolean) {
  console.log(`\n${title}`);
  const tree = createKnownTree(treeRoot, { richFileSystem: rich, strict });
  for (const reason of tree.skipped) console.log(`  left out - ${reason}`);
  let wrong = 0;
  try {
    for (const way of ways) {
      const problems = await scan(scanRoot, way).then(
        (result) => checkAgainstKnown(tree, result, way.method),
        (error: unknown) => [error instanceof Error ? error.message : String(error)],
      );
      console.log(`  ${problems.length === 0 ? 'ok   ' : 'WRONG'} ${way.name}`);
      for (const problem of problems) console.log(`          ${problem}`);
      if (problems.length > 0) wrong += 1;
    }
    if (tree.locked !== null) {
      for (const way of WAYS) {
        const answer = await scan(tree.locked.path, way).then(
          (result) => `${result.status} with ${result.bytesSeen} bytes`,
          () => null,
        );
        console.log(`  ${answer === null ? 'ok   ' : 'WRONG'} ${way.name}, a place that cannot be read`);
        if (answer === null) continue;
        console.log(`          ${answer} instead of an error`);
        wrong += 1;
      }
    }
  } finally {
    unlockKnownTree(tree);
  }
  return wrong;
}

function diskpart(work: string, lines: string[]): void {
  const script = join(work, 'diskpart.txt');
  writeFileSync(script, `${lines.join('\r\n')}\r\n`);
  execFileSync('diskpart.exe', ['/s', script], { encoding: 'utf8', windowsHide: true, timeout: 180_000 });
}

async function onVolumes(): Promise<number> {
  if (process.env.GITHUB_ACTIONS !== 'true') {
    throw new Error('--volumes makes and attaches drives. It only runs on the throwaway machines of GitHub.');
  }
  const work = mkdtempSync(join(tmpdir(), 'dust-volumes-'));
  let wrong = 0;
  for (const [index, drive] of DRIVES.entries()) {
    const letter = [...'ZYXWVUTSRQ'].find((candidate) => !existsSync(`${candidate}:\\`));
    if (letter === undefined) throw new Error('no free drive letter');
    const file = join(work, `drive${index}.vhdx`);
    try {
      diskpart(work, [
        `create vdisk file="${file}" maximum=${drive.megabytes} type=expandable`,
        `select vdisk file="${file}"`,
        'attach vdisk',
        'create partition primary',
        `format ${drive.format} quick`,
        `assign letter=${letter}`,
      ]);
    } catch (error) {
      const output = String((error as { stdout?: unknown }).stdout ?? error).trim();
      const reason = output.split(/\r?\n/).filter(Boolean).at(-1);
      console.log(`\n${drive.name}\n  ${drive.optional ? 'left out' : 'WRONG'} - could not be made: ${reason}`);
      if (!drive.optional) wrong += 1;
      if (existsSync(file)) detach(work, file);
      continue;
    }
    try {
      const root = `${letter}:\\`;
      const ways = drive.format.includes('ntfs') ? [...WAYS, FILE_TABLE] : drive.rich ? WAYS : [...WAYS, PLAIN_WAY];
      // ReFS lacks some of what the tree wants, and that differs between versions.
      wrong += await check(drive.name, root, join(root, 'tree'), ways, drive.rich, !drive.optional);
    } finally {
      detach(work, file);
    }
  }
  try {
    rmSync(work, { recursive: true, force: true });
  } catch (error) {
    // The machine is thrown away; what counts is whether the scans were right.
    console.log(`\nleft behind: ${String(error)}`);
  }
  return wrong;
}

function detach(work: string, file: string): void {
  try {
    diskpart(work, [`select vdisk file="${file}"`, 'detach vdisk']);
  } catch (error) {
    const output = String((error as { stdout?: unknown }).stdout ?? error).trim();
    console.log(`  the drive could not be detached: ${output.split(/\r?\n/).filter(Boolean).slice(-2).join(' ')}`);
  }
}

async function inFolder(folder: string): Promise<number> {
  const root = resolve(folder, `dust-known-tree-${process.pid}`);
  try {
    return await check(root, root, root, WAYS, true, false);
  } finally {
    // Only what this run made. Links are removed, not followed.
    if (existsSync(root)) rmSync(verbatim(root), { recursive: true, force: true });
  }
}

const verbatim = (path: string): string => `\\\\?\\${path}`;

async function main(): Promise<void> {
  const [mode, folder] = process.argv.slice(2);
  let wrong: number;
  if (mode === '--volumes') wrong = await onVolumes();
  else if (mode === '--folder' && folder !== undefined) wrong = await inFolder(folder);
  else throw new Error('Use --folder <path> or --volumes');
  console.log(wrong === 0 ? '\nEvery scan was right.' : `\n${wrong} scan(s) were wrong.`);
  process.exitCode = wrong === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
