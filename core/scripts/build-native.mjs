// Builds the Rust folder scanner (core/native/scanner) and puts it where the
// app and the tests look for it: core/native/bin/win32-x64/dust-scan.exe.
//
//   npm run build:native -w core [-- --required]
//
// Dust works without it, using the TypeScript scanner. So when Rust is not
// installed this only says so, unless --required is given (CI and releases).
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const nativeDir = join(import.meta.dirname, '..', 'native');
const crateDir = join(nativeDir, 'scanner');
const buildDir = join(nativeDir, 'build');
const builtExe = join(buildDir, 'release', 'dust-scan.exe');
const targetExe = join(nativeDir, 'bin', 'win32-x64', 'dust-scan.exe');
const required = process.argv.includes('--required');

function skip(reason) {
  console.log(`[build-native] ${reason}`);
  if (required) {
    console.error('[build-native] The native scanner is required here.');
    process.exit(1);
  }
  console.log('[build-native] Skipped. Dust will use its TypeScript scanner.');
  process.exit(0);
}

function fail(reason) {
  console.error(`[build-native] ${reason}`);
  process.exit(1);
}

function findCargo() {
  const candidates = [process.env.CARGO, 'cargo', join(homedir(), '.cargo', 'bin', 'cargo.exe')];
  return candidates.find(
    (candidate) => candidate && spawnSync(candidate, ['--version'], { windowsHide: true }).status === 0,
  );
}

// A program that needs a separately installed runtime, or another processor
// type, would start here but not on every PC.
function checkPortable(exe) {
  const bytes = readFileSync(exe);
  const machine = bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4);
  if (machine !== 0x8664) fail(`Built for another processor type (0x${machine.toString(16)}), expected x64.`);
  const runtime = /(vcruntime\d+|msvcp\d+|libgcc_s\w*(?:-\w+)*|libwinpthread-\d+)\.dll/i.exec(bytes.toString('latin1'));
  if (runtime) fail(`The program needs ${runtime[0]}, which not every Windows has.`);
}

if (process.platform !== 'win32') skip('The native scanner is for Windows only.');
const cargo = findCargo();
if (!cargo) skip('Rust (cargo) was not found. Install it from https://rustup.rs to build the native scanner.');

// Run inside the crate, so its .cargo/config.toml applies.
const build = spawnSync(cargo, ['build', '--release', '--locked', '--target-dir', buildDir], {
  cwd: crateDir,
  stdio: 'inherit',
  windowsHide: true,
});
if (build.status !== 0 || !existsSync(builtExe)) fail('cargo build failed.');
checkPortable(builtExe);
mkdirSync(dirname(targetExe), { recursive: true });
copyFileSync(builtExe, targetExe);
console.log(`[build-native] ${targetExe} (${Math.round(statSync(targetExe).size / 1024)} KB)`);
