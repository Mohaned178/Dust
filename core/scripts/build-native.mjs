// Builds the Rust folder scanner (core/native/scanner) and puts it where the
// app and the tests look for it: core/native/bin/win32-<arch>/dust-scan.exe.
//
//   npm run build:native -w core [-- --required] [--arch x64|arm64]
//
// Without --arch it builds for the processor Node runs on, which is where the app looks. (On Windows on ARM
// that is x64 when Node is the x64 one.) Another processor needs its Rust target: rustup target add <target>.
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
const PROCESSORS = {
  x64: { rust: 'x86_64', machine: 0x8664 },
  arm64: { rust: 'aarch64', machine: 0xaa64 },
};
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

function requestedArch() {
  const at = process.argv.findIndex((arg) => arg === '--arch' || arg.startsWith('--arch='));
  if (at === -1) return null;
  const arg = process.argv[at];
  const value = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : (process.argv[at + 1] ?? '');
  if (!Object.hasOwn(PROCESSORS, value)) fail(`--arch must be x64 or arm64, not "${value}".`);
  return value;
}

function findTool(name, override) {
  const candidates = [override, name, join(homedir(), '.cargo', 'bin', `${name}.exe`)];
  return candidates.find(
    (candidate) => candidate && spawnSync(candidate, ['--version'], { windowsHide: true }).status === 0,
  );
}

function ask(tool, args) {
  return spawnSync(tool, args, { cwd: crateDir, encoding: 'utf8', windowsHide: true }).stdout?.trim() ?? '';
}

// null when Rust already builds for that processor by itself. Otherwise the target to ask it for.
function crossTarget(rustc, arch) {
  const { rust } = PROCESSORS[arch];
  const host = rustc ? /^host: (\S+)$/m.exec(ask(rustc, ['-vV']))?.[1] : undefined;
  if (host ? host.startsWith(`${rust}-`) : arch === process.arch) return null;
  const target = `${rust}-pc-windows-msvc`;
  const libraries = rustc ? ask(rustc, ['--print', 'target-libdir', '--target', target]) : '';
  if (libraries && !existsSync(libraries)) {
    fail(`The Rust target ${target} is not installed. Run: rustup target add ${target}`);
  }
  return target;
}

// A program that needs a separately installed runtime, or another processor
// type, would start here but not on every PC.
function checkPortable(exe, arch) {
  const bytes = readFileSync(exe);
  const machine = bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4);
  if (machine !== PROCESSORS[arch].machine) {
    fail(`Built for another processor type (0x${machine.toString(16)}), expected ${arch}.`);
  }
  const runtime = /(vcruntime\d+|msvcp\d+|libgcc_s\w*(?:-\w+)*|libwinpthread-\d+)\.dll/i.exec(bytes.toString('latin1'));
  if (runtime) fail(`The program needs ${runtime[0]}, which not every Windows has.`);
}

if (process.platform !== 'win32') skip('The native scanner is for Windows only.');
const arch = requestedArch() ?? process.arch;
if (!Object.hasOwn(PROCESSORS, arch)) skip(`The native scanner is built for x64 and arm64 only, not ${arch}.`);
const cargo = findTool('cargo', process.env.CARGO);
if (!cargo) skip('Rust (cargo) was not found. Install it from https://rustup.rs to build the native scanner.');

const target = crossTarget(findTool('rustc', process.env.RUSTC), arch);
const builtExe = join(buildDir, target ?? '', 'release', 'dust-scan.exe');
const targetExe = join(nativeDir, 'bin', `win32-${arch}`, 'dust-scan.exe');
const cargoArgs = ['build', '--release', '--locked', '--target-dir', buildDir];
if (target) cargoArgs.push('--target', target);

// Run inside the crate, so its .cargo/config.toml applies.
const build = spawnSync(cargo, cargoArgs, {
  cwd: crateDir,
  stdio: 'inherit',
  windowsHide: true,
});
if (build.status !== 0 || !existsSync(builtExe)) fail('cargo build failed.');
checkPortable(builtExe, arch);
mkdirSync(dirname(targetExe), { recursive: true });
copyFileSync(builtExe, targetExe);
console.log(`[build-native] ${targetExe} (${Math.round(statSync(targetExe).size / 1024)} KB)`);
