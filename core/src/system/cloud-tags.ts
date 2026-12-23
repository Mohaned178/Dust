import koffi from 'koffi';

// For some programs Windows shows the files of a cloud service as ordinary ones. Dust must see what they are, or it
// would offer to delete them. dust-scan does the same for itself in native/scanner/src/win.rs.

const EXPOSE_PLACEHOLDERS = 2;

let shown = false;

/** Asks Windows to show cloud files as such to all of this process. Windows 10 before 1803 always does. */
export function showCloudTags(): void {
  if (shown || process.platform !== 'win32') return;
  shown = true;
  try {
    const set = koffi.load('ntdll.dll').func('int8 __stdcall RtlSetProcessPlaceholderCompatibilityMode(int8 Mode)') as (
      mode: number,
    ) => number;
    set(EXPOSE_PLACEHOLDERS);
  } catch {
    /* a Windows without the setting */
  }
}
