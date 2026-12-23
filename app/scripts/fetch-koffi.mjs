// npm only installs koffi's machine code for the processor it runs on. A release builds the ARM64 installer on an
// x64 machine, so this puts the ARM64 package next to the x64 one: the version and checksum of package-lock.json,
// without npm touching anything else that is installed.
//
//   node app/scripts/fetch-koffi.mjs arm64
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

// Windows' own tar. The one Git Bash puts first on PATH takes "C:" for the name of another computer.
const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

export async function fetchKoffi(arch, { root = repoRoot, download = downloadBytes } = {}) {
  const key = `node_modules/@koromix/koffi-win32-${arch}`;
  const entry = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).packages[key];
  if (!entry) throw new Error(`package-lock.json has no ${key}.`);

  const bytes = await download(entry.resolved);
  const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (integrity !== entry.integrity) throw new Error(`${entry.resolved} does not match package-lock.json.`);

  const work = mkdtempSync(join(tmpdir(), 'dust-koffi-'));
  try {
    const archive = join(work, 'koffi.tgz');
    writeFileSync(archive, bytes);
    const target = join(root, key);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    execFileSync(tar, ['-xzf', archive, '-C', target, '--strip-components=1']);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

async function downloadBytes(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return Buffer.from(await response.arrayBuffer());
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(`[fetch-koffi] ${await fetchKoffi(process.argv[2] ?? 'arm64')}`);
}
