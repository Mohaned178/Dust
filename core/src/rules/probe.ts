import { closeSync, lstatSync, opendirSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import type { Dirent } from 'node:fs';
import type { FsProbe } from './types';

export function createNodeFsProbe(): FsProbe {
  return {
    exists(path: string): boolean {
      try {
        lstatSync(path);
        return true;
      } catch {
        return false;
      }
    },
    stat(path: string) {
      try {
        return lstatSync(path);
      } catch {
        return null;
      }
    },
    listDirectory(path: string) {
      return readdirSync(path, { withFileTypes: true });
    },
    readFile(path: string) {
      try {
        return readFileSync(path, 'utf8');
      } catch {
        return null;
      }
    },
    listSome(path: string, limit: number) {
      const folder = opendirSync(path, { bufferSize: 512 });
      try {
        const entries: Dirent[] = [];
        while (entries.length < limit) {
          const entry = folder.readSync();
          if (entry === null) break;
          entries.push(entry);
        }
        return entries;
      } finally {
        folder.closeSync();
      }
    },
    readHeader(path: string, bytes: number) {
      let file: number | null = null;
      try {
        file = openSync(path, 'r');
        const buffer = Buffer.alloc(bytes);
        return buffer.subarray(0, readSync(file, buffer, 0, bytes, 0));
      } catch {
        return null;
      } finally {
        if (file !== null) closeSync(file);
      }
    },
  };
}
