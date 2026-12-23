import { execFile } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, normalize, parse } from 'node:path';
import { deletePathTreeAsync } from './executor';
import type { DeleteError } from './executor';
import { createManagedProbe } from './managed-live';
import type { ReparseReader } from './managed-live';

// The holding area keeps review-grade deletions for a few days so a clean can
// be undone. Items are moved, not copied: the holding folder is on the same
// volume as the item (%LOCALAPPDATA%\Dust\.dust-holding on the system drive,
// <X>:\.dust-holding elsewhere), so a hold is one rename and costs no space
// or time. The space is freed when the session is emptied or expires.
//
// Every session has a manifest written before each move (write-ahead): an
// entry is recorded as `pending`, the rename runs, then it becomes `held`.
// After a crash, recover() settles pending entries by looking at which side
// of the rename exists. Nothing is ever deleted without going through
// empty(), and a failed move never falls back to a permanent delete.

export const HOLDING_DIR_NAME = '.dust-holding';
export const HOLDING_MANIFEST_VERSION = 1;
export const DEFAULT_RETENTION_DAYS = 3;
export const RETENTION_DAY_CHOICES = [1, 3, 7, 30] as const;
export const DAY_MS = 24 * 60 * 60 * 1000;

export type HoldEntryState = 'pending' | 'held' | 'restored' | 'purged';

export interface HoldEntry {
  original: string;
  held: string;
  bytes: number;
  state: HoldEntryState;
}

export interface HoldManifest {
  v: number;
  id: string;
  createdAt: number;
  entries: HoldEntry[];
}

export interface HoldingSession {
  id: string;
  createdAt: number;
  bytes: number;
  items: number;
}

export type HoldStatus = 'held' | 'already-gone' | 'failed';

export interface HoldResult {
  status: HoldStatus;
  code?: string;
}

export interface UndoResult {
  restored: number;
  restoredBytes: number;
  /** Original paths that exist again, so the held copy was left in place. */
  conflicts: string[];
  errors: DeleteError[];
}

export interface EmptyResult {
  freedBytes: number;
  errors: DeleteError[];
}

export interface HoldingOptions {
  /** Folder for the session manifests, e.g. %APPDATA%\Dust\holding. */
  manifestDir: string;
  /** Holding folder on the system drive, e.g. %LOCALAPPDATA%\Dust\.dust-holding. */
  systemHoldingRoot: string;
  now?: () => number;
  /** Marks a newly created <X>:\.dust-holding folder hidden; best effort. */
  hide?: (path: string) => void;
  /** How Windows is asked whether another program looks after an entry. Replaced in tests. */
  reparse?: ReparseReader;
}

const DRIVE_ROOT = /^[a-z]:\\$/i;
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const LOCKED_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);

export class HoldingStore {
  private readonly manifestDir: string;
  private readonly systemHoldingRoot: string;
  private readonly now: () => number;
  private readonly hide: (path: string) => void;
  private readonly reparse: ReparseReader | undefined;
  /** Sessions being emptied; Undo and a second empty wait for the first to finish rather than race it. */
  private readonly emptying = new Set<string>();

  constructor(options: HoldingOptions) {
    this.manifestDir = normalize(options.manifestDir);
    this.systemHoldingRoot = normalize(options.systemHoldingRoot);
    this.now = options.now ?? Date.now;
    this.hide = options.hide ?? hideWithAttrib;
    this.reparse = options.reparse;
  }

  /** The holding folder on the same volume as `path`, or null for paths that cannot be held (UNC, relative). */
  holdingRootFor(path: string): string | null {
    const root = parse(normalize(path)).root;
    if (!DRIVE_ROOT.test(root)) return null;
    if (root.toLowerCase() === parse(this.systemHoldingRoot).root.toLowerCase()) return this.systemHoldingRoot;
    return join(root, HOLDING_DIR_NAME);
  }

  hold(sessionId: string, path: string, bytes: number): HoldResult {
    return this.holdMany(sessionId, [{ path, bytes }])[0]!;
  }

  /** Holds several paths with one save of the manifest before the moves and one after. One result per item. */
  holdMany(sessionId: string, items: ReadonlyArray<{ path: string; bytes: number }>): HoldResult[] {
    assertSessionId(sessionId);
    const manifest = this.read(sessionId) ?? {
      v: HOLDING_MANIFEST_VERSION,
      id: sessionId,
      createdAt: this.now(),
      entries: [],
    };
    const moves: Array<{ index: number; entry: HoldEntry }> = [];
    const probe = createManagedProbe(this.reparse);
    const results = items.map(({ path, bytes }, index): HoldResult => {
      const original = normalize(path);
      const root = this.holdingRootFor(original);
      if (root === null) return { status: 'failed', code: 'HOLD-UNSUPPORTED-PATH' };
      // Moving out of a cloud folder deletes on the other devices just as deleting does.
      if (probe.within(original)) return { status: 'failed', code: 'MANAGED' };
      try {
        lstatSync(original);
      } catch (error) {
        return codeOf(error) === 'ENOENT' ? { status: 'already-gone' } : { status: 'failed', code: codeOf(error) };
      }
      const sessionDir = join(root, sessionId);
      try {
        this.ensureHoldingRoot(root);
        mkdirSync(sessionDir, { recursive: true });
      } catch (error) {
        return { status: 'failed', code: `HOLD-${codeOf(error)}` };
      }
      const held = join(sessionDir, `${manifest.entries.length}-${basename(original)}`);
      const entry: HoldEntry = { original, held, bytes, state: 'pending' };
      manifest.entries.push(entry);
      moves.push({ index, entry });
      return { status: 'held' };
    });
    if (moves.length === 0) return results;

    try {
      this.write(manifest);
    } catch (error) {
      for (const { index } of moves) results[index] = { status: 'failed', code: `HOLD-${codeOf(error)}` };
      return results;
    }

    for (const { index, entry } of moves) {
      try {
        renameSync(entry.original, entry.held);
        entry.state = 'held';
      } catch (error) {
        // Stays in the manifest as never moved, so a later item cannot get the same held name.
        entry.state = 'restored';
        const code = codeOf(error);
        results[index] = { status: 'failed', code: LOCKED_CODES.has(code) ? 'HOLD-IN-USE' : `HOLD-${code}` };
      }
    }
    try {
      this.settle(manifest);
    } catch {
      /* the entries stay pending on disk; recover() settles them from the file system */
    }
    return results;
  }

  list(): HoldingSession[] {
    const sessions: HoldingSession[] = [];
    for (const manifest of this.readAll()) {
      const held = manifest.entries.filter((entry) => entry.state === 'held');
      if (held.length === 0) continue;
      sessions.push({
        id: manifest.id,
        createdAt: manifest.createdAt,
        bytes: held.reduce((sum, entry) => sum + entry.bytes, 0),
        items: held.length,
      });
    }
    return sessions.sort((a, b) => b.createdAt - a.createdAt);
  }

  undo(sessionId: string): UndoResult {
    assertSessionId(sessionId);
    const result: UndoResult = { restored: 0, restoredBytes: 0, conflicts: [], errors: [] };
    if (this.emptying.has(sessionId)) {
      result.errors.push({ path: sessionId, code: 'HOLD-BUSY' });
      return result;
    }
    const manifest = this.read(sessionId);
    if (!manifest) return result;

    for (const entry of manifest.entries) {
      if (entry.state !== 'held') continue;
      if (existsSync(entry.original)) {
        result.conflicts.push(entry.original);
        continue;
      }
      try {
        mkdirSync(dirname(entry.original), { recursive: true });
        renameSync(entry.held, entry.original);
        entry.state = 'restored';
        result.restored += 1;
        result.restoredBytes += entry.bytes;
      } catch (error) {
        result.errors.push({ path: entry.original, code: codeOf(error) });
      }
    }
    this.settle(manifest);
    return result;
  }

  /** Frees a session's space. Asynchronous, so a multi-GB purge never blocks the process. */
  async empty(sessionId: string): Promise<EmptyResult> {
    assertSessionId(sessionId);
    const result: EmptyResult = { freedBytes: 0, errors: [] };
    if (this.emptying.has(sessionId)) return result;
    const manifest = this.read(sessionId);
    if (!manifest) return result;

    this.emptying.add(sessionId);
    try {
      for (const entry of manifest.entries) {
        if (entry.state !== 'held') continue;
        const outcome = await deletePathTreeAsync(entry.held, undefined, this.reparse);
        result.freedBytes += outcome.deletedBytes;
        if (outcome.status === 'done' || outcome.status === 'already-gone') {
          entry.state = 'purged';
        } else {
          result.errors.push(...outcome.errors);
          if (outcome.skippedLocked > 0) result.errors.push({ path: entry.held, code: 'LOCKED' });
        }
      }
      this.settle(manifest);
    } finally {
      this.emptying.delete(sessionId);
    }
    return result;
  }

  async emptyAll(): Promise<EmptyResult> {
    const total: EmptyResult = { freedBytes: 0, errors: [] };
    for (const session of this.list()) {
      const result = await this.empty(session.id);
      total.freedBytes += result.freedBytes;
      total.errors.push(...result.errors);
    }
    return total;
  }

  /** Empties every session older than `retentionDays`. */
  async purgeExpired(retentionDays: number): Promise<EmptyResult> {
    const cutoff = this.now() - retentionDays * DAY_MS;
    const total: EmptyResult = { freedBytes: 0, errors: [] };
    for (const session of this.list()) {
      if (session.createdAt > cutoff) continue;
      const result = await this.empty(session.id);
      total.freedBytes += result.freedBytes;
      total.errors.push(...result.errors);
    }
    return total;
  }

  /** Settles entries left `pending` by a crash between the manifest write and the rename. */
  recover(): number {
    let settled = 0;
    for (const manifest of this.readAll()) {
      let changed = false;
      for (const entry of manifest.entries) {
        if (entry.state !== 'pending') continue;
        const heldExists = existsSync(entry.held);
        const originalExists = existsSync(entry.original);
        entry.state = heldExists && !originalExists ? 'held' : 'restored';
        changed = true;
        settled += 1;
      }
      if (changed) this.settle(manifest);
    }
    return settled;
  }

  private ensureHoldingRoot(root: string): void {
    if (existsSync(root)) return;
    mkdirSync(root, { recursive: true });
    if (root !== this.systemHoldingRoot) this.hide(root);
  }

  /** Saves the manifest, or removes the session once nothing is held any more. */
  private settle(manifest: HoldManifest): void {
    if (manifest.entries.some((entry) => entry.state === 'held' || entry.state === 'pending')) {
      this.write(manifest);
      return;
    }
    this.remove(manifest);
  }

  private remove(manifest: HoldManifest): void {
    const roots = new Set(manifest.entries.map((entry) => dirname(entry.held)));
    for (const sessionDir of roots) {
      try {
        // Only removes the folder when it is empty, so nothing still held is lost.
        if (readdirSync(sessionDir).length === 0) rmdirSync(sessionDir);
      } catch {
        /* already gone */
      }
    }
    rmSync(this.manifestPath(manifest.id), { force: true });
  }

  private manifestPath(sessionId: string): string {
    return join(this.manifestDir, `${sessionId}.json`);
  }

  private read(sessionId: string): HoldManifest | null {
    let raw: string;
    try {
      raw = readFileSync(this.manifestPath(sessionId), 'utf8');
    } catch {
      return null;
    }
    return parseManifest(raw);
  }

  private readAll(): HoldManifest[] {
    let names: string[];
    try {
      names = readdirSync(this.manifestDir);
    } catch {
      return [];
    }
    const manifests: HoldManifest[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      if (!SESSION_ID.test(id)) continue;
      const manifest = this.read(id);
      if (manifest && manifest.id === id) manifests.push(manifest);
    }
    return manifests;
  }

  private write(manifest: HoldManifest): void {
    mkdirSync(this.manifestDir, { recursive: true });
    const target = this.manifestPath(manifest.id);
    const temp = `${target}.tmp`;
    writeFileSync(temp, `${JSON.stringify(manifest)}\n`, 'utf8');
    renameSync(temp, target);
  }
}

export function parseManifest(raw: string): HoldManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  if (
    record.v !== HOLDING_MANIFEST_VERSION ||
    typeof record.id !== 'string' ||
    typeof record.createdAt !== 'number' ||
    !Array.isArray(record.entries)
  ) {
    return null;
  }
  const states: readonly string[] = ['pending', 'held', 'restored', 'purged'];
  const entries: HoldEntry[] = [];
  for (const item of record.entries as unknown[]) {
    if (typeof item !== 'object' || item === null) return null;
    const entry = item as Record<string, unknown>;
    if (
      typeof entry.original !== 'string' ||
      typeof entry.held !== 'string' ||
      typeof entry.bytes !== 'number' ||
      typeof entry.state !== 'string' ||
      !states.includes(entry.state)
    ) {
      return null;
    }
    entries.push({
      original: entry.original,
      held: entry.held,
      bytes: entry.bytes,
      state: entry.state as HoldEntryState,
    });
  }
  return { v: HOLDING_MANIFEST_VERSION, id: record.id, createdAt: record.createdAt, entries };
}

function assertSessionId(sessionId: string): void {
  if (!SESSION_ID.test(sessionId)) throw new Error(`invalid holding session id: ${sessionId}`);
}

function hideWithAttrib(path: string): void {
  if (process.platform !== 'win32') return;
  const attrib = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'attrib.exe');
  execFile(attrib, ['+h', path], { windowsHide: true, timeout: 10_000 }, () => {
    /* best effort: a visible folder is harmless */
  });
}

function codeOf(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return 'UNKNOWN';
}
