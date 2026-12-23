import koffi from 'koffi';
import { RegistryUnavailableError } from './win-registry';
import type { RegistryHive } from './win-registry';

const HIVES: Record<RegistryHive, bigint> = {
  HKCU: 0xffff_ffff_8000_0001n,
  HKLM: 0xffff_ffff_8000_0002n,
};

const KEY_SET_VALUE = 0x0002;
const KEY_WOW64_64KEY = 0x0100;
const ERROR_SUCCESS = 0;
const ERROR_FILE_NOT_FOUND = 2;
const ERROR_PATH_NOT_FOUND = 3;
const ERROR_ACCESS_DENIED = 5;
const REG_SZ = 1;
const REG_BINARY = 3;
const REG_DWORD = 4;

interface WriteApi {
  create: (
    hive: bigint,
    path: string,
    reserved: number,
    cls: null,
    options: number,
    sam: number,
    security: null,
    result: number[],
    disposition: null,
  ) => number;
  open: (hive: bigint, path: string, options: number, sam: number, result: number[]) => number;
  close: (key: number) => number;
  set: (key: number, name: string, reserved: number, type: number, data: Buffer, length: number) => number;
  remove: (key: number, name: string) => number;
}

let cachedApi: WriteApi | null = null;

function loadApi(): WriteApi {
  if (process.platform !== 'win32') throw new RegistryUnavailableError('The registry is only available on Windows');
  if (cachedApi) return cachedApi;
  try {
    const advapi32 = koffi.load('advapi32.dll');
    cachedApi = {
      create: advapi32.func(
        'int32 __stdcall RegCreateKeyExW(uintptr_t hKey, const char16_t *lpSubKey, uint32 Reserved, void *lpClass, uint32 dwOptions, uint32 samDesired, void *lpSecurityAttributes, _Out_ uintptr_t *phkResult, void *lpdwDisposition)',
      ) as WriteApi['create'],
      open: advapi32.func(
        'int32 __stdcall RegOpenKeyExW(uintptr_t hKey, const char16_t *lpSubKey, uint32 ulOptions, uint32 samDesired, _Out_ uintptr_t *phkResult)',
      ) as WriteApi['open'],
      close: advapi32.func('int32 __stdcall RegCloseKey(uintptr_t hKey)') as WriteApi['close'],
      set: advapi32.func(
        'int32 __stdcall RegSetValueExW(uintptr_t hKey, const char16_t *lpValueName, uint32 Reserved, uint32 dwType, const void *lpData, uint32 cbData)',
      ) as WriteApi['set'],
      remove: advapi32.func(
        'int32 __stdcall RegDeleteValueW(uintptr_t hKey, const char16_t *lpValueName)',
      ) as WriteApi['remove'],
    };
  } catch (error) {
    throw new RegistryUnavailableError(error instanceof Error ? error.message : String(error));
  }
  return cachedApi;
}

function check(status: number, action: string): void {
  if (status === ERROR_SUCCESS) return;
  throw new Error(status === ERROR_ACCESS_DENIED ? 'Access is denied' : `${action} failed (${status})`);
}

function encode(value: string | Buffer | number): { type: number; data: Buffer } {
  if (typeof value === 'string') return { type: REG_SZ, data: Buffer.from(`${value}\0`, 'utf16le') };
  if (typeof value !== 'number') return { type: REG_BINARY, data: value };
  const data = Buffer.alloc(4);
  data.writeUInt32LE(value);
  return { type: REG_DWORD, data };
}

/** Writes text (REG_SZ), bytes (REG_BINARY) or a number (REG_DWORD), creating a missing key. Throws when refused. */
export function writeRegistryValue(
  hive: RegistryHive,
  path: string,
  name: string,
  value: string | Buffer | number,
): void {
  const api = loadApi();
  const key = [0];
  check(
    api.create(HIVES[hive], path, 0, null, 0, KEY_SET_VALUE | KEY_WOW64_64KEY, null, key, null),
    'Opening the registry key',
  );
  try {
    const { type, data } = encode(value);
    check(api.set(key[0]!, name, 0, type, data, data.length), 'Writing the registry value');
  } finally {
    api.close(key[0]!);
  }
}

/** Deletes one value. A value or key that is already gone is not an error. */
export function deleteRegistryValue(hive: RegistryHive, path: string, name: string): void {
  const api = loadApi();
  const key = [0];
  const opened = api.open(HIVES[hive], path, 0, KEY_SET_VALUE | KEY_WOW64_64KEY, key);
  if (opened === ERROR_FILE_NOT_FOUND || opened === ERROR_PATH_NOT_FOUND) return;
  check(opened, 'Opening the registry key');
  try {
    const status = api.remove(key[0]!, name);
    if (status !== ERROR_FILE_NOT_FOUND) check(status, 'Deleting the registry value');
  } finally {
    api.close(key[0]!);
  }
}
