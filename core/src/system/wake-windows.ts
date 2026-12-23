import koffi from 'koffi';

const WM_NULL = 0;

interface WindowApi {
  /** The next top-level window after `after`, in any program. */
  next: (parent: null, after: number, cls: null, title: null) => number;
  owner: (window: number, processId: number[]) => number;
  post: (window: number, message: number, first: number, second: number) => boolean;
}

let cachedApi: WindowApi | null = null;

function loadApi(): WindowApi | null {
  if (process.platform !== 'win32') return null;
  if (cachedApi) return cachedApi;
  try {
    const user32 = koffi.load('user32.dll');
    cachedApi = {
      next: user32.func(
        'uintptr_t __stdcall FindWindowExW(void *parent, uintptr_t after, const char16_t *cls, const char16_t *title)',
      ) as WindowApi['next'],
      owner: user32.func(
        'uint32 __stdcall GetWindowThreadProcessId(uintptr_t window, _Out_ uint32 *processId)',
      ) as WindowApi['owner'],
      post: user32.func(
        'bool __stdcall PostMessageW(uintptr_t window, uint32 message, uintptr_t first, intptr_t second)',
      ) as WindowApi['post'],
    };
  } catch {
    return null;
  }
  return cachedApi;
}

/**
 * Sends the empty message to every window of a program. It asks for nothing, but a program that waits for any message
 * before it looks whether its work is done goes on. Gives the number of windows.
 */
export function wakeWindows(processId: number): number {
  const api = loadApi();
  if (api === null) return 0;
  let woken = 0;
  // Windows can come and go while this looks, so the number of steps has a limit.
  for (let window = api.next(null, 0, null, null), steps = 0; window !== 0 && steps < 20_000; steps += 1) {
    const owner = [0];
    api.owner(window, owner);
    if (owner[0] === processId && api.post(window, WM_NULL, 0, 0)) woken += 1;
    window = api.next(null, window, null, null);
  }
  return woken;
}
