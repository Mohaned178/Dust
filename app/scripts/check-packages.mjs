// Run after a release build of both installers. electron-builder leaves out a file it cannot find without failing,
// so this looks inside what was packed: every program in a package is made for that package's processor, and
// latest.yml gives installed x64 copies the x64 installer.
//
//   node app/scripts/check-packages.mjs
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { load } from 'js-yaml';

const appRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const PACKAGES = {
  x64: { folder: 'win-unpacked', machine: 0x8664 },
  arm64: { folder: 'win-arm64-unpacked', machine: 0xaa64 },
};

export function machineOf(file) {
  const bytes = readFileSync(file);
  return bytes.readUInt16LE(bytes.readUInt32LE(0x3c) + 4);
}

export function checkPackages(release, version) {
  const problems = [];
  for (const [arch, { folder, machine }] of Object.entries(PACKAGES)) {
    const resources = join(release, folder, 'resources');
    const koromix = join(resources, 'app.asar.unpacked', 'node_modules', '@koromix');
    const found = existsSync(koromix) ? readdirSync(koromix).join(', ') : '';
    if (found !== `koffi-win32-${arch}`) problems.push(`${arch}: koffi packages are "${found}".`);

    for (const file of [
      join(release, folder, 'Dust.exe'),
      join(resources, 'native', 'dust-scan.exe'),
      join(koromix, `koffi-win32-${arch}`, `win32_${arch}`, 'koffi.node'),
    ]) {
      if (!existsSync(file)) problems.push(`${arch}: ${file} is missing.`);
      else if (machineOf(file) !== machine) problems.push(`${arch}: ${file} is made for another processor.`);
    }
  }

  const installers = ['x64', 'arm64'].map((arch) => `Dust-Setup-${version}-${arch}.exe`);
  const built = readdirSync(release)
    .filter((name) => name.endsWith('.exe'))
    .filter((name) => name.includes(version));
  if (built.sort().join() !== [...installers].sort().join()) problems.push(`Installers are "${built.join(', ')}".`);

  const latest = load(readFileSync(join(release, 'latest.yml'), 'utf8'));
  const listed = latest.files.map((file) => file.url);
  if (listed.join() !== installers.join()) problems.push(`latest.yml lists "${listed.join(', ')}", x64 must be first.`);
  if (latest.path !== installers[0] || latest.sha512 !== latest.files[0].sha512) {
    problems.push(`latest.yml points to "${latest.path}", expected the x64 installer.`);
  }
  return problems;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { version } = JSON.parse(readFileSync(join(appRoot, 'package.json'), 'utf8'));
  const problems = checkPackages(join(appRoot, 'release'), version);
  for (const problem of problems) console.error(`[check-packages] ${problem}`);
  if (problems.length > 0) process.exit(1);
  console.log('[check-packages] Both packages are right.');
}
