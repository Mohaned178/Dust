import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SnapshotCorruptError, parseSnapshot } from './schema';
import type { SnapshotData } from './schema';
import type { CategoryId } from '../rules/types';
import { TOOL_FILES_REASON, isToolFolderPath, regradeToolProjects } from '../projects/places';
import { DEFAULT_RETENTION_DAYS, RETENTION_DAY_CHOICES } from '../cleaner/holding';

export interface StorePaths {
  snapshotPath: string;
  userPath: string;
}

export interface UserPreferences {
  pins: string[];
  appsChangedAt?: number;
  /** Days a clean stays undoable in the holding area; one of RETENTION_DAY_CHOICES. */
  holdRetentionDays?: number;
}

export interface SaveResult {
  ok: boolean;
  error?: string;
}

export type SnapshotLoadResult =
  { kind: 'ok'; snapshot: SnapshotData } | { kind: 'missing' } | { kind: 'corrupt'; reason: string };

export class SnapshotStore {
  private cache: { key: string; result: SnapshotLoadResult } | null = null;

  constructor(private readonly paths: StorePaths) {}

  load(): SnapshotLoadResult {
    let key: string;
    try {
      const stat = statSync(this.paths.snapshotPath);
      key = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.cache = null;
      return { kind: 'missing' };
    }
    if (this.cache !== null && this.cache.key === key) return this.cache.result;

    let raw: string;
    try {
      raw = readFileSync(this.paths.snapshotPath, 'utf8');
    } catch {
      return { kind: 'corrupt', reason: 'read-error' };
    }
    let result: SnapshotLoadResult;
    try {
      result = { kind: 'ok', snapshot: regradeSaved(parseSnapshot(raw)) };
    } catch (error) {
      result =
        error instanceof SnapshotCorruptError
          ? { kind: 'corrupt', reason: error.reason }
          : { kind: 'corrupt', reason: 'unknown' };
    }
    this.cache = { key, result };
    return result;
  }

  save(snapshot: SnapshotData): SaveResult {
    try {
      mkdirSync(dirname(this.paths.snapshotPath), { recursive: true });
      const tmp = `${this.paths.snapshotPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(snapshot));
      renameSync(tmp, this.paths.snapshotPath);
      this.cache = null;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  async saveAsync(snapshot: SnapshotData): Promise<SaveResult> {
    try {
      await mkdir(dirname(this.paths.snapshotPath), { recursive: true });
      const tmp = `${this.paths.snapshotPath}.tmp`;
      await writeFile(tmp, JSON.stringify(snapshot));
      await rename(tmp, this.paths.snapshotPath);
      this.cache = null;
      return { ok: true };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }

  getPins(): string[] {
    return this.readPreferences().pins;
  }

  setPins(pins: string[]): SaveResult {
    return this.writePreferences({ ...this.readPreferences(), pins });
  }

  getAppsChangedAt(): number | null {
    const value = this.readPreferences().appsChangedAt;
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  markAppsChanged(at = Date.now()): SaveResult {
    return this.writePreferences({ ...this.readPreferences(), appsChangedAt: at });
  }

  getHoldRetentionDays(): number {
    const value = this.readPreferences().holdRetentionDays;
    return isRetentionChoice(value) ? value : DEFAULT_RETENTION_DAYS;
  }

  setHoldRetentionDays(days: number): SaveResult {
    if (!isRetentionChoice(days)) return { ok: false, error: `unsupported retention: ${days}` };
    return this.writePreferences({ ...this.readPreferences(), holdRetentionDays: days });
  }

  private readPreferences(): UserPreferences {
    try {
      if (!existsSync(this.paths.userPath)) return { pins: [] };
      const parsed: unknown = JSON.parse(readFileSync(this.paths.userPath, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null) return { pins: [] };
      const record = parsed as { pins?: unknown; appsChangedAt?: unknown; holdRetentionDays?: unknown };
      const pins = Array.isArray(record.pins)
        ? record.pins.filter((pin): pin is string => typeof pin === 'string')
        : [];
      const preferences: UserPreferences = { pins };
      if (typeof record.appsChangedAt === 'number' && Number.isFinite(record.appsChangedAt)) {
        preferences.appsChangedAt = record.appsChangedAt;
      }
      if (isRetentionChoice(record.holdRetentionDays)) preferences.holdRetentionDays = record.holdRetentionDays;
      return preferences;
    } catch {
      return { pins: [] };
    }
  }

  private writePreferences(preferences: UserPreferences): SaveResult {
    try {
      mkdirSync(dirname(this.paths.userPath), { recursive: true });
      const tmp = `${this.paths.userPath}.tmp`;
      writeFileSync(tmp, JSON.stringify(preferences));
      renameSync(tmp, this.paths.userPath);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: messageOf(error) };
    }
  }
}

/**
 * Rules that older versions had for one program or tool each. A folder they matched was never checked for what it is,
 * so it cannot be offered on their word. The next scan finds it again when it really is removable.
 */
const RETIRED_RULE = /^(cache-|dev-)|^(npm-cache|app-updaters)$/;

/** Rules that are still there but have moved to another category. */
const MOVED_RULES: Readonly<Record<string, CategoryId>> = {
  'crash-dumps': 'logs',
  'error-reports': 'logs',
  'system-crash-dumps': 'logs',
  'explorer-caches': 'app-caches',
};

function currentRules<T extends { ruleId: string; category: string }>(entries: readonly T[]): T[] {
  return entries
    .filter((entry) => !RETIRED_RULE.test(entry.ruleId))
    .map((entry) =>
      Object.hasOwn(MOVED_RULES, entry.ruleId) ? { ...entry, category: MOVED_RULES[entry.ruleId]! } : entry,
    );
}

/** Reads an older scan by the rules of today: nothing saved may be offered on weaker grounds than a new scan needs. */
function regradeSaved(snapshot: SnapshotData): SnapshotData {
  return {
    ...snapshot,
    projects: regradeToolProjects(snapshot.projects),
    categories: currentRules(snapshot.categories),
    // Tools' own packages need a look first, which older versions did not know.
    matches: currentRules(snapshot.matches).map((match) =>
      match.ruleId === 'npm-project-modules' && match.grade === 'safe' && isToolFolderPath(match.path)
        ? { ...match, grade: 'review', evidence: `${match.evidence} · ${TOOL_FILES_REASON}` }
        : match,
    ),
  };
}

function isRetentionChoice(value: unknown): value is number {
  return typeof value === 'number' && (RETENTION_DAY_CHOICES as readonly number[]).includes(value);
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return 'unknown error';
}
