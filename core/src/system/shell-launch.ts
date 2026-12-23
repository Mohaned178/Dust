import koffi from 'koffi';

// Starts a program through the Windows shell, the only way to ask for administrator rights ("runas"). The call blocks
// for as long as the Windows prompt is open, so it runs on a worker thread and the window stays responsive.

const SEE_MASK_NOCLOSEPROCESS = 0x0000_0040;
const SEE_MASK_NOASYNC = 0x0000_0100;
const SEE_MASK_FLAG_NO_UI = 0x0000_0400;
const SW_HIDE = 0;
const SW_SHOWNORMAL = 1;
const STILL_ACTIVE = 259;
const WAIT_TIMEOUT = 258;
const ERROR_FILENAME_EXCED_RANGE = 206;
const ERROR_CANCELLED = 1223;

/** Windows allows 32,767 characters for a whole command line. */
export const MAX_COMMAND_LINE_CHARS = 32_000;

/** ShellExecuteEx runs shell code that needs more than Koffi's 128 KiB default for worker-thread calls. */
const ASYNC_STACK_BYTES = 2 * 1024 * 1024;

/** Call once, before anything else uses Windows: the stack size cannot be changed after the first library is loaded. */
export function prepareNativeCalls(): void {
  try {
    koffi.config({ ...koffi.config(), async_stack_size: ASYNC_STACK_BYTES });
  } catch {
    /* launchProgram checks the size and falls back to a blocking call */
  }
}

/**
 * One argument, quoted the way Windows programs split their command line (CommandLineToArgvW): backslashes only count
 * as escapes in front of a quote, so those, and trailing ones before the closing quote, are doubled.
 */
export function quoteWindowsArgument(value: string): string {
  if (value.includes('\0')) throw new Error('An argument cannot contain a NUL character');
  if (value.length > 0 && !/[\s"]/.test(value)) return value;
  let out = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    out += '\\'.repeat(char === '"' ? backslashes * 2 + 1 : backslashes);
    out += char;
    backslashes = 0;
  }
  return `${out}${'\\'.repeat(backslashes * 2)}"`;
}

export function buildCommandLine(args: readonly string[]): string {
  return args.map(quoteWindowsArgument).join(' ');
}

export interface LaunchRequest {
  file: string;
  args: readonly string[];
  /** Working folder of the new program. */
  directory: string;
  /** True asks Windows for administrator rights; Windows shows its own prompt. */
  elevate: boolean;
  /** Start without showing a window. */
  hidden: boolean;
  /** The window the prompt belongs to (BrowserWindow.getNativeWindowHandle). */
  owner?: Buffer;
}

export interface LaunchedProcess {
  pid: number | null;
  /** Null while it runs, or when Windows does not say. */
  exitCode(): number | null;
  /** Lets go of the process; it keeps running. */
  close(): void;
}

export type LaunchResult =
  | { status: 'started'; process: LaunchedProcess }
  /** The user answered No, or closed the Windows prompt. */
  | { status: 'declined' }
  /** `code` is the Windows error number. */
  | { status: 'failed'; code: number };

export type ProgramLauncher = (request: LaunchRequest) => Promise<LaunchResult>;

interface ExecuteInfo {
  hProcess: number;
  [field: string]: unknown;
}

interface LaunchApi {
  infoSize: number;
  execute: ((info: ExecuteInfo) => boolean) & {
    async: (info: ExecuteInfo, done: (error: Error | null, ok: boolean) => void) => void;
  };
  lastError: () => number;
  exitCode: (handle: number, code: number[]) => boolean;
  wait: (handle: number, ms: number) => number;
  processId: (handle: number) => number;
  closeHandle: (handle: number) => boolean;
}

let cachedApi: LaunchApi | null = null;

function loadApi(): LaunchApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    const shell32 = koffi.load('shell32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const info = koffi.struct({
      cbSize: 'uint32',
      fMask: 'uint32',
      hwnd: 'uintptr_t',
      lpVerb: 'const char16_t *',
      lpFile: 'const char16_t *',
      lpParameters: 'const char16_t *',
      lpDirectory: 'const char16_t *',
      nShow: 'int',
      hInstApp: 'uintptr_t',
      lpIDList: 'uintptr_t',
      lpClass: 'uintptr_t',
      hkeyClass: 'uintptr_t',
      dwHotKey: 'uint32',
      hIcon: 'uintptr_t',
      hProcess: 'uintptr_t',
    });
    cachedApi = {
      infoSize: koffi.sizeof(info),
      execute: shell32.func('__stdcall', 'ShellExecuteExW', 'bool', [
        koffi.inout(koffi.pointer(info)),
      ]) as unknown as LaunchApi['execute'],
      lastError: kernel32.func('uint32 __stdcall GetLastError()') as LaunchApi['lastError'],
      exitCode: kernel32.func(
        'bool __stdcall GetExitCodeProcess(uintptr_t hProcess, _Out_ uint32 *lpExitCode)',
      ) as LaunchApi['exitCode'],
      wait: kernel32.func(
        'uint32 __stdcall WaitForSingleObject(uintptr_t hHandle, uint32 dwMilliseconds)',
      ) as LaunchApi['wait'],
      processId: kernel32.func('uint32 __stdcall GetProcessId(uintptr_t Process)') as LaunchApi['processId'],
      closeHandle: kernel32.func('bool __stdcall CloseHandle(uintptr_t hObject)') as LaunchApi['closeHandle'],
    };
  } catch {
    return null;
  }
  return cachedApi;
}

function handleFromBuffer(owner: Buffer | undefined): bigint | number {
  if (owner === undefined) return 0;
  if (owner.length >= 8) return owner.readBigUInt64LE(0);
  return owner.length >= 4 ? owner.readUInt32LE(0) : 0;
}

function launchedProcess(api: LaunchApi, handle: number): LaunchedProcess {
  let open = handle !== 0;
  let finished: number | null = null;
  const pid = open ? api.processId(handle) : 0;
  return {
    pid: pid === 0 ? null : pid,
    exitCode: () => {
      if (!open || finished !== null) return finished;
      const code = [0];
      if (!api.exitCode(handle, code)) return null;
      // 259 also is a valid exit code; only a finished process has a signalled handle.
      if (code[0] === STILL_ACTIVE && api.wait(handle, 0) === WAIT_TIMEOUT) return null;
      finished = code[0]!;
      return finished;
    },
    close: () => {
      if (!open) return;
      open = false;
      api.closeHandle(handle);
    },
  };
}

/** Never throws. Do not call it with `elevate` from a test: Windows would show a real prompt. */
export async function launchProgram(request: LaunchRequest): Promise<LaunchResult> {
  const api = loadApi();
  if (api === null) return { status: 'failed', code: 0 };
  try {
    const parameters = buildCommandLine(request.args);
    if (request.file.length + parameters.length + 3 > MAX_COMMAND_LINE_CHARS) {
      return { status: 'failed', code: ERROR_FILENAME_EXCED_RANGE };
    }
    const info: ExecuteInfo = {
      cbSize: api.infoSize,
      fMask: SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC | SEE_MASK_FLAG_NO_UI,
      hwnd: handleFromBuffer(request.owner),
      lpVerb: request.elevate ? 'runas' : 'open',
      lpFile: request.file,
      lpParameters: parameters,
      lpDirectory: request.directory,
      nShow: request.hidden ? SW_HIDE : SW_SHOWNORMAL,
      hInstApp: 0,
      lpIDList: 0,
      lpClass: 0,
      hkeyClass: 0,
      dwHotKey: 0,
      hIcon: 0,
      hProcess: 0,
    };
    // Koffi keeps the error number of the call it just made, so it is still right inside the callback.
    const code =
      (koffi.config().async_stack_size ?? 0) >= ASYNC_STACK_BYTES
        ? await new Promise<number | null>((resolve, reject) => {
            api.execute.async(info, (error, ok) => {
              if (error !== null) reject(error);
              else resolve(ok ? null : api.lastError());
            });
          })
        : api.execute(info)
          ? null
          : api.lastError();
    if (code === null) return { status: 'started', process: launchedProcess(api, Number(info.hProcess)) };
    return code === ERROR_CANCELLED ? { status: 'declined' } : { status: 'failed', code };
  } catch {
    return { status: 'failed', code: 0 };
  }
}
