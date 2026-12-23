import { open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { readDeletedRecord } from '../../inspect/formats';
import type { DeletedFacts } from '../../inspect/formats';
import { systemDriveRoot } from '../../system/drive-type';
import { currentUserSid } from '../../system/process-rights';
import type { Rule, RuleContext, RuleMatch } from '../types';

export interface RecycleBinInfo {
  /** Deleted items, as the Recycle Bin itself shows them: a deleted folder is one. */
  fileCount: number;
  /** The sizes the records give for those items: file sizes, not the space they take on the disk. */
  bytes: number;
  oldestMs: number | null;
  newestMs: number | null;
  volume: string | null;
  /** The bin could not be checked; it is not known to be empty. */
  error?: string;
}

export interface RecycleBinDeps {
  systemDrive?: () => string | null;
  sid?: () => string | null;
}

/** Records read at the same time. */
const PARALLEL_READS = 16;
/** A record is its header and the old path; the part used here is in the first bytes. */
const RECORD_BYTES = 1200;

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}

async function readRecord(path: string): Promise<DeletedFacts | null> {
  try {
    const file = await open(path, 'r');
    try {
      const data = Buffer.alloc(RECORD_BYTES);
      const { bytesRead } = await file.read(data, 0, data.length, 0);
      return readDeletedRecord(data.subarray(0, bytesRead));
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}

/** What emptying the current user's Recycle Bin on the system drive would remove. Reads only; never throws. */
export async function defaultRecycleBinEnumeration(deps: RecycleBinDeps = {}): Promise<RecycleBinInfo> {
  const empty: RecycleBinInfo = { fileCount: 0, bytes: 0, oldestMs: null, newestMs: null, volume: null };
  if (process.platform !== 'win32') return empty;
  const root = (deps.systemDrive ?? systemDriveRoot)();
  if (root === null) return { ...empty, error: 'NO-SYSTEM-DRIVE' };
  const volume = root.replace(/\\$/, '');
  const sid = (deps.sid ?? currentUserSid)();
  if (sid === null) return { ...empty, volume, error: 'NO-USER-SID' };

  const folder = join(`${volume}\\`, '$Recycle.Bin', sid);
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    // Windows makes the folder when the user first deletes something.
    if (codeOf(error) === 'ENOENT') return { ...empty, volume };
    return { ...empty, volume, error: codeOf(error) };
  }

  // "$Iabc" is the record of a deleted item and "$Rabc" its content. A record left without content is not an item.
  const present = new Set(names.map((name) => name.toLowerCase()));
  const records = names.filter((name) => /^\$I/i.test(name) && present.has(`$r${name.slice(2).toLowerCase()}`));

  const info: RecycleBinInfo = { ...empty, volume };
  let next = 0;
  const readNext = async (): Promise<void> => {
    while (next < records.length) {
      const record = await readRecord(join(folder, records[next++]!));
      if (record === null) continue;
      info.fileCount += 1;
      info.bytes += record.bytes;
      const at = record.deletedMs;
      if (at === null) continue;
      info.oldestMs = info.oldestMs === null ? at : Math.min(info.oldestMs, at);
      info.newestMs = info.newestMs === null ? at : Math.max(info.newestMs, at);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_READS }, readNext));

  if (records.length > 0 && info.fileCount === 0) info.error = 'UNREADABLE-RECORDS';
  return info;
}

export function recycleBinRule(options: { enumerate?: () => RecycleBinInfo | Promise<RecycleBinInfo> } = {}): Rule {
  const enumerate = options.enumerate ?? (() => defaultRecycleBinEnumeration());
  return {
    id: 'recycle-bin',
    category: 'recycle-bin',
    title: 'Recycle Bin',
    action: { kind: 'empty-recycle-bin' },
    async match(ctx: RuleContext): Promise<RuleMatch[]> {
      const info = await enumerate();
      if (info.fileCount === 0 || !info.volume) {
        if (info.error !== undefined) ctx.unchecked?.('recycle-bin');
        return [];
      }
      const oldest = info.oldestMs ? new Date(info.oldestMs).toISOString().slice(0, 10) : 'unknown';
      const newest = info.newestMs ? new Date(info.newestMs).toISOString().slice(0, 10) : 'unknown';
      return [
        {
          path: join(`${info.volume}\\`, '$Recycle.Bin'),
          bytes: info.bytes,
          grade: 'review',
          recovery: { kind: 'junk', reason: 'Emptied items are permanently gone' },
          evidence: `${info.fileCount} items, ${info.bytes} bytes on ${info.volume} for the current user, dated ${oldest} to ${newest}`,
        },
      ];
    },
  };
}
