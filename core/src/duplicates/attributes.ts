import koffi from 'koffi';

const INVALID_FILE_ATTRIBUTES = 0xffffffff;
/** OFFLINE, RECALL_ON_OPEN and RECALL_ON_DATA_ACCESS: reading such a file downloads it. */
const CLOUD_ONLY = 0x1000 | 0x40000 | 0x400000;

let read: ((path: string) => number) | null | undefined;

function load(): ((path: string) => number) | null {
  if (process.platform !== 'win32') return null;
  try {
    return koffi.load('kernel32.dll').func('uint32 __stdcall GetFileAttributesW(const char16_t *lpFileName)') as (
      path: string,
    ) => number;
  } catch {
    return null;
  }
}

/** The Windows attributes of a file, read without opening it. Null when they cannot be had. */
export function fileAttributes(path: string): number | null {
  if (read === undefined) read = load();
  if (read === null) return null;
  const native = path.startsWith('\\\\?\\')
    ? path
    : path.startsWith('\\\\')
      ? `\\\\?\\UNC\\${path.slice(2)}`
      : `\\\\?\\${path}`;
  const attributes = read(native);
  return attributes === INVALID_FILE_ATTRIBUTES ? null : attributes;
}

export function isCloudOnly(attributes: number | null): boolean {
  return attributes !== null && (attributes & CLOUD_ONLY) !== 0;
}
