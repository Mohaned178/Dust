import koffi from 'koffi';

// Who this process runs as. Asked from Windows directly, so nothing has to be started to find out and the answer
// cannot be changed through environment variables.

const TOKEN_QUERY = 0x0008;
const TOKEN_USER_CLASS = 1;
const TOKEN_ELEVATION_CLASS = 20;
/** A TOKEN_USER structure is a small header followed by a SID of at most 68 bytes. */
const TOKEN_USER_BYTES = 256;
const PROCESS_REDIRECTION_TRUST_POLICY = 16;

interface RightsApi {
  currentProcess: () => number;
  closeHandle: (handle: number) => boolean;
  openToken: (process: number, access: number, token: number[]) => boolean;
  tokenInfo: (token: number, cls: number, data: Buffer, length: number, needed: number[]) => boolean;
  sidToString: (sid: unknown, text: unknown[]) => boolean;
  localFree: (pointer: unknown) => unknown;
  setMitigation: ((policy: number, data: Buffer, length: number) => boolean) | null;
}

let cachedApi: RightsApi | null = null;

function loadApi(): RightsApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    const kernel32 = koffi.load('kernel32.dll');
    const advapi32 = koffi.load('advapi32.dll');
    let setMitigation: RightsApi['setMitigation'];
    try {
      setMitigation = kernel32.func(
        'bool __stdcall SetProcessMitigationPolicy(int MitigationPolicy, const void *lpBuffer, uintptr_t dwLength)',
      ) as RightsApi['setMitigation'];
    } catch {
      setMitigation = null;
    }
    cachedApi = {
      currentProcess: kernel32.func('uintptr_t __stdcall GetCurrentProcess()') as RightsApi['currentProcess'],
      closeHandle: kernel32.func('bool __stdcall CloseHandle(uintptr_t hObject)') as RightsApi['closeHandle'],
      openToken: advapi32.func(
        'bool __stdcall OpenProcessToken(uintptr_t ProcessHandle, uint32 DesiredAccess, _Out_ uintptr_t *TokenHandle)',
      ) as RightsApi['openToken'],
      tokenInfo: advapi32.func(
        'bool __stdcall GetTokenInformation(uintptr_t TokenHandle, int TokenInformationClass, _Out_ void *TokenInformation, uint32 TokenInformationLength, _Out_ uint32 *ReturnLength)',
      ) as RightsApi['tokenInfo'],
      sidToString: advapi32.func(
        'bool __stdcall ConvertSidToStringSidW(void *Sid, _Out_ void **StringSid)',
      ) as RightsApi['sidToString'],
      localFree: kernel32.func('void * __stdcall LocalFree(void *hMem)') as RightsApi['localFree'],
      setMitigation,
    };
  } catch {
    return null;
  }
  return cachedApi;
}

function withToken<T>(fallback: T, read: (api: RightsApi, token: number) => T): T {
  const api = loadApi();
  if (api === null) return fallback;
  try {
    const token = [0];
    if (!api.openToken(api.currentProcess(), TOKEN_QUERY, token)) return fallback;
    try {
      return read(api, token[0]!);
    } finally {
      api.closeHandle(token[0]!);
    }
  } catch {
    return fallback;
  }
}

/** True when this process has administrator rights right now; false when Windows cannot be asked. */
export function isProcessElevated(): boolean {
  return withToken(false, (api, token) => {
    const data = Buffer.alloc(4);
    return api.tokenInfo(token, TOKEN_ELEVATION_CLASS, data, data.length, [0]) && data.readUInt32LE(0) !== 0;
  });
}

export const SID_PATTERN = /^S-1-\d{1,14}(-\d{1,10}){1,15}$/;

/** The security identifier of the account this process runs as, or null when Windows cannot be asked. */
export function currentUserSid(): string | null {
  return withToken<string | null>(null, (api, token) => {
    const data = Buffer.alloc(TOKEN_USER_BYTES);
    if (!api.tokenInfo(token, TOKEN_USER_CLASS, data, data.length, [0])) return null;
    const text: unknown[] = [null];
    if (!api.sidToString(koffi.decode(data, 'void *'), text) || text[0] === null) return null;
    try {
      const sid = koffi.decode(text[0], 'char16_t', -1) as string;
      return SID_PATTERN.test(sid) ? sid : null;
    } finally {
      api.localFree(text[0]);
    }
  });
}

/**
 * From now on this process does not follow folder links (junctions) made by an account without administrator rights.
 * An elevated clean works in folders that ordinary programs can write to; without this, such a program could swap a
 * folder for a link between the check and the delete. Lasts until the process ends. False where Windows is too old.
 */
export function refuseUntrustedLinks(): boolean {
  const api = loadApi();
  if (api === null || api.setMitigation === null) return false;
  try {
    const enforce = Buffer.alloc(4);
    enforce.writeUInt32LE(1);
    return api.setMitigation(PROCESS_REDIRECTION_TRUST_POLICY, enforce, enforce.length);
  } catch {
    return false;
  }
}
