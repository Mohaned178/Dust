import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * The scanner built by `npm run build:native`, found only when this file runs
 * from the source tree (tests and scripts). A bundled app has no such folder
 * next to it and passes the path itself.
 */
export function sourceNativeScannerPath(): string | null {
  const here: unknown = import.meta.url;
  if (typeof here !== 'string' || !here.endsWith('/core/src/scan/native-path.ts')) return null;
  const path = fileURLToPath(new URL(`../../native/bin/win32-${process.arch}/dust-scan.exe`, here));
  return existsSync(path) ? path : null;
}
