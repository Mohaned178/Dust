import koffi from 'koffi';

// Puts a reparse tag on a file or folder a test made, as core/scripts/known-tree.ts does. No administrator rights
// are needed. The tags are of nobody, so Windows gives the entries no meaning; bit 29 makes one a link.

export const REAL_FILE_TAG = 0x0000_4455;
export const REAL_FOLDER_TAG = 0x1000_4455;
export const CLOUD_TAG = 0x9000_001a;

const kernel32 = process.platform === 'win32' ? koffi.load('kernel32.dll') : null;
const create = kernel32?.func(
  'void * __stdcall CreateFileW(const char16_t *name, uint32 access, uint32 share, void *security, uint32 disposition, uint32 flags, void *template)',
);
const control = kernel32?.func(
  'bool __stdcall DeviceIoControl(void *device, uint32 code, const void *input, uint32 inputSize, void *output, uint32 outputSize, _Out_ uint32 *returned, void *overlapped)',
);
const close = kernel32?.func('bool __stdcall CloseHandle(void *handle)');

function fsctl(path: string, code: number, tag: number): boolean {
  // REPARSE_GUID_DATA_BUFFER: tag, length of the data, reserved, a GUID, the data.
  const removing = code === 0x900ac;
  const buffer = Buffer.alloc(removing ? 24 : 32);
  buffer.writeUInt32LE(tag, 0);
  buffer.writeUInt16LE(removing ? 0 : 8, 4);
  Buffer.from('d0570000d0570000d0570000d0570001', 'hex').copy(buffer, 8);
  const handle = create!(`\\\\?\\${path}`, 0x4000_0000, 7, null, 3, 0x0220_0000, null) as unknown;
  if (koffi.address(handle) === 0xffff_ffff_ffff_ffffn) return false;
  try {
    return control!(handle, code, buffer, buffer.length, null, 0, [0], null) as boolean;
  } finally {
    close!(handle);
  }
}

export function setTag(path: string, tag: number): void {
  if (!fsctl(path, 0x900a4, tag)) throw new Error(`cannot tag ${path}`);
}

/** Lets a tagged entry be deleted like any other again, so that a test can clean up. */
export function removeTag(path: string, tag: number): void {
  fsctl(path, 0x900ac, tag);
}
