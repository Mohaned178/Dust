import type { NotableFile } from '../model/types';

// Dumps, logs and unfinished temporary files, and every very large file,
// collected during the scan for the rules that judge them. The Rust scanner has the same definition in
// core/native/scanner/src/notable.rs.

export const NOTABLE_MIN_BYTES = 1024 * 1024;
/** A file of this size counts whatever its name is. */
export const LARGE_FILE_MIN_BYTES = 100 * 1024 * 1024;
export const NOTABLE_LIMIT = 5_000;

const NOTABLE_NAME = /\.(?:dmp|mdmp|hdmp|log|etl|tmp|temp)$/i;

export function isNotableName(name: string): boolean {
  return NOTABLE_NAME.test(name);
}

export function isNotableFile(name: string, size: number): boolean {
  return size >= LARGE_FILE_MIN_BYTES || (size >= NOTABLE_MIN_BYTES && isNotableName(name));
}

/** Largest first, then by path, so every scanner gives the same list. */
function byRank(a: NotableFile, b: NotableFile): number {
  if (a.size !== b.size) return b.size - a.size;
  if (a.path === b.path) return 0;
  return a.path < b.path ? -1 : 1;
}

/** Keeps the largest files. Never holds more than twice the limit. */
export class NotableFileList {
  private files: NotableFile[] = [];

  constructor(private readonly limit = NOTABLE_LIMIT) {}

  add(file: NotableFile): void {
    this.files.push(file);
    if (this.files.length >= this.limit * 2) this.trim();
  }

  toArray(): NotableFile[] {
    this.trim();
    return [...this.files];
  }

  private trim(): void {
    this.files.sort(byRank);
    if (this.files.length > this.limit) this.files.length = this.limit;
  }
}
