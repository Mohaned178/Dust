import koffi from 'koffi';

// The folders that belong to the whole PC, as Windows reports them. Environment variables are not used: any program
// running as the user can change those for the programs started after it.

export interface MachineFolders {
  windowsDir: string;
  programData: string;
  programFiles: string[];
}

const KF_FLAG_DONT_VERIFY = 0x4000;
const MAX_PATH_CHARS = 32_768;

const PROGRAM_DATA = '62AB5D82-FDC1-4DC3-A9DD-070D1D495D97';
const PROGRAM_FILES = '905E63B6-C1BF-494E-B29C-65B732D3D21A';
const PROGRAM_FILES_X86 = '7C5A40EF-A0FB-4BFC-874A-C0F2E0B9FA8E';

interface FoldersApi {
  windowsDirectory: (target: Buffer, size: number) => number;
  knownFolder: (id: Buffer, flags: number, token: null, out: unknown[]) => number;
  free: (pointer: unknown) => void;
}

let cachedApi: FoldersApi | null = null;

function loadApi(): FoldersApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    cachedApi = {
      windowsDirectory: koffi
        .load('kernel32.dll')
        .func(
          'uint32 __stdcall GetSystemWindowsDirectoryW(_Out_ void *lpBuffer, uint32 uSize)',
        ) as FoldersApi['windowsDirectory'],
      knownFolder: koffi
        .load('shell32.dll')
        .func(
          'int32 __stdcall SHGetKnownFolderPath(const void *rfid, uint32 dwFlags, void *hToken, _Out_ void **ppszPath)',
        ) as FoldersApi['knownFolder'],
      free: koffi.load('ole32.dll').func('void __stdcall CoTaskMemFree(void *pv)') as FoldersApi['free'],
    };
  } catch {
    return null;
  }
  return cachedApi;
}

/** The in-memory layout of a GUID: the first three groups are little-endian. */
function guidBytes(id: string): Buffer {
  const bytes = Buffer.from(id.replaceAll('-', ''), 'hex');
  bytes.subarray(0, 4).reverse();
  bytes.subarray(4, 6).reverse();
  bytes.subarray(6, 8).reverse();
  return bytes;
}

function knownFolder(api: FoldersApi, id: string): string | null {
  const out: unknown[] = [null];
  try {
    if (api.knownFolder(guidBytes(id), KF_FLAG_DONT_VERIFY, null, out) !== 0 || out[0] === null) return null;
    return koffi.decode(out[0], 'char16_t', -1) as string;
  } finally {
    if (out[0] !== null) api.free(out[0]);
  }
}

const LOCAL_FOLDER = /^[A-Za-z]:\\[^\\]/;

/** Null when Windows cannot be asked; the caller must then not touch machine-wide places. */
export function machineFolders(): MachineFolders | null {
  const api = loadApi();
  if (api === null) return null;
  try {
    const buffer = Buffer.alloc(MAX_PATH_CHARS * 2);
    const length = api.windowsDirectory(buffer, MAX_PATH_CHARS);
    if (length === 0 || length >= MAX_PATH_CHARS) return null;
    const windowsDir = buffer.toString('utf16le', 0, length * 2);
    const programData = knownFolder(api, PROGRAM_DATA);
    if (programData === null || !LOCAL_FOLDER.test(windowsDir) || !LOCAL_FOLDER.test(programData)) return null;
    const programFiles = [knownFolder(api, PROGRAM_FILES), knownFolder(api, PROGRAM_FILES_X86)].filter(
      (path): path is string => path !== null && LOCAL_FOLDER.test(path),
    );
    return { windowsDir, programData, programFiles: [...new Set(programFiles)] };
  } catch {
    return null;
  }
}
