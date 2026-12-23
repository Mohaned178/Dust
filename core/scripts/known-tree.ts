// Creates a folder tree of which the right scan result is known, and compares a scan with it. Used by volume-matrix.ts.
import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import koffi from 'koffi';
import type { ScanMethod, ScanResult } from '../src/scanner/session';

interface Direct {
  bytes: number;
  files: number;
  links: number;
  errors: number;
}

export interface KnownTree {
  root: string;
  /** What is directly in each folder, by full path. Parents come before their children. */
  folders: Map<string, Direct>;
  /** A folder that only a scan of the file table can look into, and what is in it. */
  locked: { path: string; bytes: number; files: number } | null;
  /** Folders that another program looks after. A scan has to say so, once for each. */
  managed: string[];
  /** What this drive or this user cannot have, with the reason. */
  skipped: string[];
}

const GENERIC_WRITE = 0x4000_0000;
const CREATE_NEW = 1;
const OPEN_EXISTING = 3;
const BACKUP_SEMANTICS_AND_REPARSE_POINT = 0x0220_0000;
const INVALID_HANDLE = 0xffff_ffff_ffff_ffffn;
const FSCTL_SET_SPARSE = 0x900c4;
const FSCTL_SET_REPARSE_POINT = 0x900a4;

/**
 * Tags of nobody, so Windows gives them no meaning. Bit 29 (0x20000000) says that something is only a name for another
 * thing; without it, the entry is a real file or folder that some driver looks after, like files of a cloud service.
 * Bit 28 lets a folder with such a tag have contents.
 */
const REAL_FILE_TAG = 0x0000_4455;
const REAL_FOLDER_TAG = 0x1000_4455;
const LINK_TAG = 0x2000_4455;

function loadApi() {
  const kernel32 = koffi.load('kernel32.dll');
  return {
    create: kernel32.func(
      'void * __stdcall CreateFileW(const char16_t *name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, void *template)',
    ),
    createFolder: kernel32.func('bool __stdcall CreateDirectoryW(const char16_t *name, void *security)'),
    control: kernel32.func(
      'bool __stdcall DeviceIoControl(void *device, uint32 code, const void *input, uint32 inputSize, void *output, uint32 outputSize, _Out_ uint32 *returned, void *overlapped)',
    ),
    close: kernel32.func('bool __stdcall CloseHandle(void *handle)'),
    lastError: kernel32.func('uint32 __stdcall GetLastError()'),
  };
}

const api = loadApi();
const verbatim = (path: string): string => `\\\\?\\${path}`;

function withHandle(path: string, disposition: number, use: (handle: unknown) => void): void {
  const flags = BACKUP_SEMANTICS_AND_REPARSE_POINT;
  const handle = api.create(verbatim(path), GENERIC_WRITE, 7, null, disposition, flags, null) as unknown;
  if (koffi.address(handle) === INVALID_HANDLE) throw new Error(`cannot open ${path} (${api.lastError()})`);
  try {
    use(handle);
  } finally {
    api.close(handle);
  }
}

function control(path: string, code: number, input: Buffer | null): void {
  withHandle(path, OPEN_EXISTING, (handle) => {
    if (!api.control(handle, code, input, input?.length ?? 0, null, 0, [0], null)) {
      throw new Error(`Windows refused it (${api.lastError()})`);
    }
  });
}

function setTag(path: string, tag: number): void {
  // REPARSE_GUID_DATA_BUFFER: tag, length of the data, reserved, a GUID, the data.
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32LE(tag, 0);
  buffer.writeUInt16LE(8, 4);
  Buffer.from('d0570000d0570000d0570000d0570001', 'hex').copy(buffer, 8);
  control(path, FSCTL_SET_REPARSE_POINT, buffer);
}

export interface KnownTreeOptions {
  /** NTFS and ReFS. Without it only plain files and folders are made. */
  richFileSystem: boolean;
  /** Fail instead of skipping, so that a test cannot become smaller without anyone noticing. */
  strict: boolean;
}

/** Makes the tree in `root`, which must not exist yet. */
export function createKnownTree(root: string, options: KnownTreeOptions): KnownTree {
  const tree: KnownTree = { root, folders: new Map(), locked: null, managed: [], skipped: [] };
  const folder = (path: string): Direct => {
    mkdirSync(path);
    const direct = { bytes: 0, files: 0, links: 0, errors: 0 };
    tree.folders.set(path, direct);
    return direct;
  };
  const file = (at: string, name: string, bytes: number): string => {
    const path = join(at, name);
    writeFileSync(path, Buffer.alloc(bytes, 1));
    count(at, bytes);
    return path;
  };
  const count = (at: string, bytes: number): void => {
    const direct = tree.folders.get(at)!;
    direct.files += 1;
    direct.bytes += bytes;
  };
  const attempt = (what: string, make: () => void): void => {
    try {
      make();
    } catch (error) {
      const reason = `${what}: ${error instanceof Error ? error.message : String(error)}`;
      if (options.strict) throw new Error(reason, { cause: error });
      tree.skipped.push(reason);
    }
  };

  folder(root);
  file(root, 'empty.txt', 0);
  file(root, 'small.txt', 100);
  file(root, 'large.bin', 3 * 1024 * 1024 + 1);
  folder(join(root, 'empty folder'));

  const names = join(root, 'имена 名前 أسماء 🙂');
  folder(names);
  file(names, 'ملف 文件 🙂.txt', 1000);

  // One folder in another until the path is far over the 260 characters of old programs.
  let deep = join(root, 'deep');
  folder(deep);
  for (let level = 0; level < 8; level += 1) {
    deep = join(deep, `${level}`.repeat(60));
    folder(deep);
  }
  file(deep, 'bottom.txt', 5000);

  // More than one page of names, so that reading goes on after the first.
  const many = join(root, 'many');
  folder(many);
  for (let index = 0; index < 1500; index += 1) file(many, `file with a rather long name ${index}.txt`, 10);

  if (!options.richFileSystem) return tree;

  const special = join(root, 'special');
  folder(special);
  attempt('a name that is not valid Unicode', () => {
    const path = join(special, 'broken \ud800 name');
    if (!api.createFolder(verbatim(path), null)) throw new Error(`Windows refused it (${api.lastError()})`);
    tree.folders.set(path, { bytes: 0, files: 0, links: 0, errors: 0 });
    withHandle(join(path, 'inside \udc00.txt'), CREATE_NEW, () => {});
    count(path, 0);
  });
  attempt('sparse file', () => {
    const path = file(special, 'sparse.bin', 200_000);
    control(path, FSCTL_SET_SPARSE, null);
  });

  const links = join(root, 'links');
  folder(links);
  attempt('junction', () => {
    symlinkSync(names, join(links, 'junction'), 'junction');
    tree.folders.get(links)!.links += 1;
  });
  attempt('symbolic links', () => {
    symlinkSync(join(root, 'large.bin'), join(links, 'file link'), 'file');
    symlinkSync(names, join(links, 'folder link'), 'dir');
    tree.folders.get(links)!.links += 2;
  });
  attempt('hard link', () => {
    // Counted under each of its names, as Explorer does.
    linkSync(join(root, 'small.txt'), join(links, 'hard link.txt'));
    count(links, 100);
  });

  const tagged = join(root, 'tagged');
  folder(tagged);
  attempt('real file with a reparse tag', () => {
    setTag(file(tagged, 'real.bin', 70_000), REAL_FILE_TAG);
  });
  attempt('real folder with a reparse tag', () => {
    const real = join(tagged, 'real folder');
    folder(real);
    file(real, 'inside.bin', 80_000);
    setTag(real, REAL_FOLDER_TAG);
    tree.managed.push(real);
  });
  attempt('link with an unknown tag', () => {
    const path = join(tagged, 'link.bin');
    writeFileSync(path, '');
    setTag(path, LINK_TAG);
    tree.folders.get(tagged)!.links += 1;
  });

  attempt('folder without read rights', () => {
    const path = join(root, 'locked');
    mkdirSync(path);
    writeFileSync(join(path, 'secret.bin'), Buffer.alloc(60_000, 1));
    execFileSync('icacls.exe', [path, '/deny', '*S-1-1-0:(RD)'], { stdio: 'ignore', windowsHide: true });
    tree.folders.set(path, { bytes: 0, files: 0, links: 0, errors: 1 });
    tree.locked = { path, bytes: 60_000, files: 1 };
  });
  return tree;
}

/** Lets the tree be deleted again. */
export function unlockKnownTree(tree: KnownTree): void {
  if (tree.locked === null) return;
  execFileSync('icacls.exe', [tree.locked.path, '/remove:d', '*S-1-1-0'], { stdio: 'ignore', windowsHide: true });
}

/** Every folder of which the scan says something else than what is there. */
export function checkAgainstKnown(tree: KnownTree, result: ScanResult, method: ScanMethod): string[] {
  const expected = new Map([...tree.folders].map(([path, direct]) => [path, { ...direct, folders: 0 }]));
  if (method === 'mft' && tree.locked !== null) {
    // The file table has no rights, so everything is seen.
    Object.assign(expected.get(tree.locked.path)!, { bytes: tree.locked.bytes, files: tree.locked.files, errors: 0 });
  }
  // Children come after their parents, so going backwards adds up from the bottom.
  for (const path of [...expected.keys()].reverse()) {
    const parent = expected.get(path.slice(0, path.lastIndexOf('\\')));
    if (path === tree.root || parent === undefined) continue;
    const own = expected.get(path)!;
    parent.bytes += own.bytes;
    parent.files += own.files;
    parent.links += own.links;
    parent.errors += own.errors;
    parent.folders += own.folders + 1;
  }

  const problems: string[] = [];
  for (const [path, want] of expected) {
    const name = path === tree.root ? '(top)' : JSON.stringify(path.slice(tree.root.length + 1)).slice(0, 80);
    const node = result.tree.get(path);
    if (node === undefined) {
      problems.push(`${name}: missing`);
      continue;
    }
    const got = {
      bytes: node.bytes,
      files: node.fileCount,
      links: node.linkCount,
      errors: node.errorCount,
      folders: node.folderCount,
    };
    const wrong = (Object.keys(got) as Array<keyof typeof got>).filter((key) => got[key] !== want[key]);
    if (wrong.length > 0) {
      problems.push(`${name}: ${wrong.map((key) => `${key} ${got[key]} instead of ${want[key]}`).join(', ')}`);
    }
  }
  const reported = result.markers.filter((marker) => marker.kind === 'managed-folder').map((marker) => marker.path);
  if (reported.sort().join('\n') !== [...tree.managed].sort().join('\n')) {
    problems.push(`folders another program looks after: ${JSON.stringify(reported)}`);
  }
  return problems;
}
