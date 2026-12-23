import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// The real functions of the installed electron-updater and electron-builder, not copies of their rules.
const require = createRequire(import.meta.url);
const { findFile, parseUpdateInfo, resolveFiles } = require('electron-updater/out/providers/Provider') as {
  findFile: (files: ResolvedFile[], extension: string) => ResolvedFile | undefined;
  parseUpdateInfo: (yml: string, name: string, url: URL) => unknown;
  resolveFiles: (info: unknown, base: URL) => ResolvedFile[];
};
const { FileMatcher } = require('app-builder-lib/out/fileMatcher') as {
  FileMatcher: new (
    from: string,
    to: string,
    expand: (text: string) => string,
    patterns: string[],
  ) => { from: string; createFilter(): (file: string, stat: unknown) => boolean };
};
const { load } = require('js-yaml') as { load: (text: string) => unknown };

interface ResolvedFile {
  url: URL;
  info: { url: string };
}

const script = (name: string) => pathToFileURL(fileURLToPath(new URL(`../scripts/${name}`, import.meta.url))).href;

const config = load(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')) as {
  files: string[];
  extraResources: Array<{ from: string }>;
  win: { target: Array<{ arch?: unknown }> };
  nsis: { artifactName: string; buildUniversalInstaller: boolean };
};

const temporary: string[] = [];
function temporaryFolder(): string {
  const folder = mkdtempSync(join(tmpdir(), 'dust-packaging-'));
  temporary.push(folder);
  return folder;
}
afterEach(() => {
  for (const folder of temporary.splice(0)) rmSync(folder, { recursive: true, force: true });
});

// The shape electron-builder writes for one run with --x64 --arm64.
const latest = `version: 2.2.0
files:
  - url: Dust-Setup-2.2.0-x64.exe
    sha512: eA==
    size: 1
  - url: Dust-Setup-2.2.0-arm64.exe
    sha512: YQ==
    size: 1
path: Dust-Setup-2.2.0-x64.exe
sha512: eA==
releaseDate: '2026-12-23T00:00:00.000Z'
`;

function pickedBy(arch: string, yml: string): string {
  const base = new URL('https://github.com/Mohaned178/Dust/releases/download/v2.2.0/');
  const original = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'arch', { ...original, value: arch });
  try {
    const files = resolveFiles(parseUpdateInfo(yml, 'latest.yml', base), base);
    return findFile(files, 'exe')!.info.url;
  } finally {
    Object.defineProperty(process, 'arch', original);
  }
}

describe('which installer an update takes', () => {
  it('gives each processor its own', () => {
    expect(pickedBy('x64', latest)).toBe('Dust-Setup-2.2.0-x64.exe');
    expect(pickedBy('arm64', latest)).toBe('Dust-Setup-2.2.0-arm64.exe');
  });

  it('falls back to the first, x64', () => {
    expect(pickedBy('ia32', latest)).toBe('Dust-Setup-2.2.0-x64.exe');
  });
});

describe('electron-builder.yml', () => {
  const expand = (arch: string) => (text: string) => text.replaceAll('${arch}', arch);

  it('makes one installer for each processor and none holding both', () => {
    expect(config.nsis.buildUniversalInstaller).toBe(false);
    expect(config.nsis.artifactName).toContain('${arch}');
    expect(config.win.target.every((target) => target.arch === undefined)).toBe(true);
    expect(config.extraResources[0]!.from).toBe('../core/native/bin/win32-${arch}/dust-scan.exe');
  });

  it.each(['x64', 'arm64'])('packs only the %s part of koffi', (arch) => {
    const excluded = config.files.filter((pattern) => pattern.startsWith('!'));
    const matcher = new FileMatcher(temporaryFolder(), 'out', expand(arch), ['**/*', ...excluded]);
    const filter = matcher.createFilter();
    // electron-builder matches a module's files by their path inside the package.
    const packed = (path: string) =>
      filter(join(matcher.from, 'file'), { moduleFullFilePath: path, isDirectory: () => false });

    for (const other of ['x64', 'arm64']) {
      expect(packed(`node_modules\\@koromix\\koffi-win32-${other}\\index.js`)).toBe(other === arch);
      expect(packed(`node_modules\\@koromix\\koffi-win32-${other}\\win32_${other}\\koffi.node`)).toBe(other === arch);
    }
    expect(packed('node_modules\\koffi\\index.cjs')).toBe(true);
  });
});

describe('fetch-koffi', () => {
  async function fixture() {
    const root = temporaryFolder();
    const source = join(temporaryFolder(), 'package');
    mkdirSync(source);
    writeFileSync(join(source, 'package.json'), '{}');
    const archive = join(root, 'package.tgz');
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot!, 'System32', 'tar.exe') : 'tar';
    execFileSync(tar, ['-czf', archive, '-C', join(source, '..'), 'package']);
    const bytes = readFileSync(archive);
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    const packages = { 'node_modules/@koromix/koffi-win32-arm64': { resolved: 'https://x.invalid/k.tgz', integrity } };
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages }));
    const { fetchKoffi } = (await import(script('fetch-koffi.mjs'))) as {
      fetchKoffi: (arch: string, options: unknown) => Promise<string>;
    };
    return { root, bytes, fetchKoffi };
  }

  it('unpacks the package the lock file names', async () => {
    const { root, bytes, fetchKoffi } = await fixture();
    const target = await fetchKoffi('arm64', { root, download: async () => bytes });
    expect(existsSync(join(target, 'package.json'))).toBe(true);
  });

  it('refuses a download that is not the one in the lock file', async () => {
    const { root, fetchKoffi } = await fixture();
    await expect(fetchKoffi('arm64', { root, download: async () => Buffer.from('other') })).rejects.toThrow(
      'does not match',
    );
  });
});

describe('check-packages', () => {
  function program(path: string, machine: number): void {
    const bytes = Buffer.alloc(0x80);
    bytes.writeUInt32LE(0x40, 0x3c);
    bytes.writeUInt16LE(machine, 0x44);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, bytes);
  }

  function release(): string {
    const root = temporaryFolder();
    for (const [arch, folder, machine] of [
      ['x64', 'win-unpacked', 0x8664],
      ['arm64', 'win-arm64-unpacked', 0xaa64],
    ] as const) {
      const resources = join(root, folder, 'resources');
      const koffi = join(resources, 'app.asar.unpacked', 'node_modules', '@koromix', `koffi-win32-${arch}`);
      program(join(root, folder, 'Dust.exe'), machine);
      program(join(resources, 'native', 'dust-scan.exe'), machine);
      program(join(koffi, `win32_${arch}`, 'koffi.node'), machine);
      writeFileSync(join(root, `Dust-Setup-2.2.0-${arch}.exe`), '');
    }
    writeFileSync(join(root, 'latest.yml'), latest);
    return root;
  }

  async function check(root: string): Promise<string[]> {
    const { checkPackages } = (await import(script('check-packages.mjs'))) as {
      checkPackages: (release: string, version: string) => string[];
    };
    return checkPackages(root, '2.2.0');
  }

  it('accepts two right packages', async () => {
    expect(await check(release())).toEqual([]);
  });

  it('reports a scanner of the wrong processor and a combined installer', async () => {
    const root = release();
    program(join(root, 'win-arm64-unpacked', 'resources', 'native', 'dust-scan.exe'), 0x8664);
    writeFileSync(join(root, 'Dust-Setup-2.2.0.exe'), '');
    const problems = await check(root);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain('another processor');
    expect(problems[1]).toContain('Installers are');
  });
});
