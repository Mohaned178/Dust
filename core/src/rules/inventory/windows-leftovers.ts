import { join } from 'node:path';
import { actionForRule, SETUP_LOGS_KEEP_NEWER_THAN_MS, SETUP_LOGS_RULE_ID } from '../../cleaner/action';
import { isOldEntry } from '../../cleaner/old-children';
import type { RuleEnv } from '../paths';
import { ruleRecovery } from '../recovery';
import type { ActionGrade, Rule, RuleContext, RuleMatch } from '../types';
import { findNode, folderMatches, isFolder, readEntries } from './locate';

const DAY_MS = 24 * 60 * 60 * 1000;
export const RECENT_CRASH_MS = 7 * DAY_MS;

export interface WindowsLeftoverOptions {
  now?: () => number;
}

type LeftoverEnv = Pick<RuleEnv, 'localAppData' | 'windowsDir' | 'programData'>;

/** An empty thumbnail or icon cache file is a header of a few bytes. Listing those would only add noise. */
const EMPTY_CACHE_BYTES = 1024;

/** Smaller finds only make the list longer. */
const MIN_LOG_BYTES = 1024 * 1024;

const SYSTEM_CRASH = 'Saved by Windows when the whole PC crashed. Only needed to find the cause of that crash.';
const RECENT_CRASH = 'A recent crash may still be needed to find its cause.';

function crashDumpsRule(env: LeftoverEnv): Rule {
  return {
    id: 'crash-dumps',
    category: 'logs',
    title: 'App crash reports',
    action: { kind: 'delete-path' },
    match(ctx): RuleMatch[] {
      if (!env.localAppData) return [];
      return folderMatches(ctx, 'crash-dumps', join(env.localAppData, 'CrashDumps'), {
        evidence: 'Crash reports from apps. Only needed if you are reporting a crash.',
      });
    },
  };
}

function errorReportsRule(env: LeftoverEnv): Rule {
  const evidence = 'Windows error reports. Only needed if you are looking into a problem.';
  return {
    id: 'error-reports',
    category: 'logs',
    title: 'Windows error reports',
    action: { kind: 'delete-path' },
    match(ctx): RuleMatch[] {
      const matches: RuleMatch[] = [];
      if (env.localAppData) {
        const own = join(env.localAppData, 'Microsoft', 'Windows', 'WER');
        matches.push(...folderMatches(ctx, 'error-reports', own, { evidence }));
      }
      if (env.programData) {
        for (const name of ['ReportArchive', 'ReportQueue']) {
          const shared = join(env.programData, 'Microsoft', 'Windows', 'WER', name);
          matches.push(...folderMatches(ctx, 'error-reports', shared, { evidence, adminRequired: true }));
        }
      }
      return matches;
    },
  };
}

function systemCrashMatch(path: string, bytes: number, newestMs: number | null, now: number): RuleMatch {
  const recent = newestMs === null || now - newestMs < RECENT_CRASH_MS;
  const grade: ActionGrade = recent ? 'review' : 'safe';
  const unread = 'Size known after a scan as administrator.';
  return {
    path,
    bytes,
    grade,
    recovery: ruleRecovery('system-crash-dumps'),
    evidence: `${SYSTEM_CRASH}${newestMs === null ? ` ${unread}` : recent ? ` ${RECENT_CRASH}` : ''}`,
    adminRequired: true,
  };
}

function minidumpMatches(ctx: RuleContext, path: string, now: number): RuleMatch[] {
  if (!isFolder(ctx.probe, path)) return [];
  const entries = readEntries(ctx.probe, path);
  // A standard user cannot open this folder, so neither its size nor its age is known.
  if (entries === null) return [systemCrashMatch(path, 0, null, now)];
  let bytes = 0;
  let newestMs = 0;
  for (const entry of entries) {
    const stat = ctx.probe.stat(entry.path);
    if (stat === null) continue;
    bytes += stat.isDirectory() ? 0 : stat.size;
    newestMs = Math.max(newestMs, stat.mtimeMs);
  }
  if (newestMs === 0) return [];
  return [systemCrashMatch(path, findNode(ctx.tree, path)?.bytes || bytes, newestMs, now)];
}

function systemCrashDumpsRule(env: LeftoverEnv, options: WindowsLeftoverOptions): Rule {
  return {
    id: 'system-crash-dumps',
    category: 'logs',
    title: 'Windows crash files',
    action: { kind: 'delete-path' },
    match(ctx): RuleMatch[] {
      if (!env.windowsDir) return [];
      const now = (options.now ?? Date.now)();
      const matches = minidumpMatches(ctx, join(env.windowsDir, 'Minidump'), now);
      const full = join(env.windowsDir, 'MEMORY.DMP');
      const stat = ctx.probe.stat(full);
      if (stat !== null && stat.isFile() && stat.size > 0) {
        matches.push(systemCrashMatch(full, stat.size, stat.mtimeMs, now));
      }
      return matches;
    },
  };
}

function explorerCachesRule(env: LeftoverEnv): Rule {
  return {
    id: 'explorer-caches',
    category: 'app-caches',
    title: 'Thumbnail and icon cache',
    action: { kind: 'delete-path' },
    match(ctx): RuleMatch[] {
      if (!env.localAppData) return [];
      const folder = join(env.localAppData, 'Microsoft', 'Windows', 'Explorer');
      const matches: RuleMatch[] = [];
      for (const entry of readEntries(ctx.probe, folder) ?? []) {
        const kind = /^(thumb|icon)cache_.*\.db$/i.exec(entry.name)?.[1]?.toLowerCase();
        if (kind === undefined || entry.directory) continue;
        // The scan tree holds folders only, so a file's size comes from the file.
        const bytes = ctx.probe.stat(entry.path)?.size ?? 0;
        if (bytes <= EMPTY_CACHE_BYTES) continue;
        matches.push({
          path: entry.path,
          bytes,
          grade: 'safe',
          recovery: ruleRecovery('explorer-caches'),
          evidence:
            kind === 'thumb'
              ? 'Small previews of your pictures and files. Windows rebuilds these as you browse folders.'
              : 'Saved copies of app and file icons. Windows rebuilds these as you browse folders.',
        });
      }
      return matches;
    },
  };
}

/**
 * The records Windows writes while it installs and updates itself. Windows starts new files and seldom removes the old
 * ones. Only a folder with nothing but logs in it counts, and the logs of the last week stay.
 */
function setupLogsRule(env: LeftoverEnv, options: WindowsLeftoverOptions): Rule {
  return {
    id: SETUP_LOGS_RULE_ID,
    category: 'logs',
    title: 'Windows setup logs',
    action: actionForRule(SETUP_LOGS_RULE_ID),
    match(ctx): RuleMatch[] {
      if (!env.windowsDir) return [];
      const now = (options.now ?? Date.now)();
      const panther = join(env.windowsDir, 'Panther');
      const folders = [
        ...(isFolder(ctx.probe, panther) ? (readEntries(ctx.probe, panther) ?? []) : [])
          .filter((entry) => entry.directory)
          .map((entry) => entry.path),
        ...['WindowsUpdate', 'MoSetup'].map((name) => join(env.windowsDir, 'Logs', name)),
      ];
      const matches: RuleMatch[] = [];
      for (const path of folders) {
        const entries = isFolder(ctx.probe, path) ? (readEntries(ctx.probe, path) ?? []) : [];
        if (!entries.every((entry) => !entry.directory && /\.(log|etl)$/i.test(entry.name))) continue;
        let bytes = 0;
        let files = 0;
        let newestMs = 0;
        for (const entry of entries) {
          const stat = ctx.probe.stat(entry.path);
          if (stat === null || !isOldEntry(stat, now, SETUP_LOGS_KEEP_NEWER_THAN_MS)) continue;
          bytes += stat.size;
          files += 1;
          newestMs = Math.max(newestMs, stat.mtimeMs);
        }
        if (bytes < MIN_LOG_BYTES) continue;
        matches.push({
          path,
          bytes,
          grade: 'safe',
          recovery: ruleRecovery(SETUP_LOGS_RULE_ID),
          evidence: 'Logs of Windows setup and updates, older than 7 days. Only needed to look into a failed update.',
          about: { kind: 'setup-logs', files, newestMs },
          adminRequired: true,
        });
      }
      return matches;
    },
  };
}

export function windowsLeftoverRules(env: LeftoverEnv, options: WindowsLeftoverOptions = {}): Rule[] {
  return [
    crashDumpsRule(env),
    errorReportsRule(env),
    systemCrashDumpsRule(env, options),
    setupLogsRule(env, options),
    explorerCachesRule(env),
  ];
}
