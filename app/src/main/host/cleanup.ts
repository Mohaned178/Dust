import { basename } from 'node:path';
import {
  SYSTEM_TEMP_RULE_ID,
  actionForRule,
  defaultRuleRecovery,
  gradeTempLocation,
  isInstalledSoftwarePath,
} from '@dust/core';
import type {
  CategoryId,
  CleanupPlan,
  CleanupReport,
  GuardOptions,
  ItemResult,
  PlanItem,
  ProjectRecord,
  Recovery,
  Rule,
  RuleMatch,
  SnapshotCategory,
  SnapshotData,
  SnapshotMatch,
} from '@dust/core';
import { QUICK_CLEAN_CATEGORY_IDS, isCategoryId } from '../../shared/categories';
import { reasonForResult } from './admin-clean';
import { isItemGone } from './cleanup-rows';
import type {
  CleanItemPreview,
  CleanItemResult,
  CleanPlanTotals,
  CleanPreview,
  CleanReport,
  CleanScope,
} from '../../shared/ipc';

export interface CleanupEnv {
  windowsDir?: string;
  /** The guard the clean-up plan is checked with; decides which Temp folders are trusted. */
  guard?: GuardOptions;
  /** Dust itself runs as administrator, so no item needs the Windows prompt. */
  elevated?: boolean;
}

export function canonicalKey(path: string): string {
  return path.replace(/[\\/]+$/, '').toLowerCase();
}

export function samePath(a: string, b: string): boolean {
  return canonicalKey(a) === canonicalKey(b);
}

export function isUnderAny(path: string, roots: readonly string[]): boolean {
  const key = canonicalKey(path);
  return roots.some((root) => {
    const base = canonicalKey(root);
    if (key === base) return true;
    const prefix = base.endsWith('\\') ? base : `${base}\\`;
    return key.startsWith(prefix) || key.startsWith(`${base}/`);
  });
}

export function needsElevation(path: string, env: CleanupEnv): boolean {
  return env.windowsDir !== undefined && env.windowsDir.length > 0 && isUnderAny(path, [env.windowsDir]);
}

/** Only an administrator can delete it: the rule says so, or it is in the Windows folder. */
function matchNeedsAdmin(match: Pick<RuleMatch, 'path' | 'adminRequired'>, env: CleanupEnv): boolean {
  return match.adminRequired ?? needsElevation(match.path, env);
}

/**
 * Quick clean runs without choosing items one by one, so it is an allow-list: known categories, safe items, nothing
 * that needs an administrator. The Recycle Bin is the only item marked Review. Anything new is left out by default.
 */
function quickRules(rules: Rule[], env: CleanupEnv): Rule[] {
  return rules
    .filter((rule) => QUICK_CLEAN_CATEGORY_IDS.includes(rule.category))
    .map((rule) => {
      if (rule.action.kind === 'empty-recycle-bin') return rule;
      const isQuick = (match: RuleMatch): boolean =>
        match.grade === 'safe' &&
        !matchNeedsAdmin(match, env) &&
        // The plan marks a custom Temp folder Review; an old saved scan can still call it safe.
        (rule.id !== SYSTEM_TEMP_RULE_ID || gradeTempLocation(match.path, env.guard) === 'safe');
      return { ...rule, match: async (ctx) => (await rule.match(ctx)).filter(isQuick) };
    });
}

export function filterRuleMatches(rule: Rule, predicate: ((path: string) => boolean) | null): Rule {
  if (predicate === null) return rule;
  return {
    ...rule,
    match: async (ctx) => (await rule.match(ctx)).filter((entry) => predicate(entry.path)),
  };
}

export function scopeRules(rules: Rule[], scope: CleanScope, paths: readonly string[], env: CleanupEnv): Rule[] {
  if (scope === 'quick') return quickRules(rules, env);
  if (paths.length === 0) return [];
  // Exact folders only: a project can lie inside another, and ticking the outer one must not take the inner one.
  const targets = new Set(paths.map(canonicalKey));
  return rules.map((rule) => filterRuleMatches(rule, (path) => targets.has(canonicalKey(path))));
}

function recoveryForMatch(match: SnapshotMatch, folders: ReadonlyMap<string, ProjectRecord>): Recovery {
  if (match.ruleId === 'npm-project-modules') {
    const entry = folders.get(canonicalKey(match.path));
    if (entry?.restorability.restoreCommand) {
      return { kind: 'regenerate', command: entry.restorability.restoreCommand };
    }
  }
  return match.recovery ?? defaultRuleRecovery(match.ruleId);
}

export function snapshotRules(snapshot: SnapshotData, pins: readonly string[]): Rule[] {
  const pinned = new Set(pins.map(canonicalKey));
  const offered = snapshot.projects.filter(
    (entry) => entry.offered && !pinned.has(canonicalKey(entry.path)) && !isInstalledSoftwarePath(entry.path),
  );
  const folders = new Map(
    offered.flatMap((entry) =>
      entry.nodeModules.paths.map((location) => [canonicalKey(location.path), entry] as const),
    ),
  );

  const byRuleId = new Map<string, SnapshotMatch[]>();
  for (const match of snapshot.matches) {
    // From another version of Dust. What this version does not know, it does not clean.
    if (!isCategoryId(match.category)) continue;
    if (match.ruleId === 'npm-project-modules' && !folders.has(canonicalKey(match.path))) {
      continue;
    }
    const entries = byRuleId.get(match.ruleId) ?? [];
    entries.push(match);
    byRuleId.set(match.ruleId, entries);
  }

  const rules: Rule[] = [];
  for (const [ruleId, matches] of [...byRuleId.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const category = matches[0]!.category as CategoryId;
    rules.push({
      id: ruleId,
      category,
      title: ruleId,
      action: actionForRule(ruleId),
      match: () =>
        matches.map((entry) => ({
          path: entry.path,
          bytes: entry.bytes,
          grade: entry.grade,
          recovery: recoveryForMatch(entry, folders),
          evidence: entry.evidence,
          about: entry.about,
          adminRequired: entry.adminRequired,
        })),
    });
  }
  return rules;
}

/** True when only the administrator helper can clean this item. */
export function needsHelper(item: PlanItem, env: CleanupEnv): boolean {
  return env.elevated !== true && item.action.kind === 'delete-path' && matchNeedsAdmin(item, env);
}

export function toCleanItem(item: PlanItem, env: CleanupEnv): CleanItemPreview {
  return {
    ruleId: item.ruleId,
    category: item.category,
    path: item.path,
    name: basename(item.path),
    bytes: item.bytes,
    grade: item.grade,
    recovery:
      item.recovery.kind === 'regenerate'
        ? { kind: 'regenerate', text: item.recovery.command }
        : { kind: 'junk', text: item.recovery.reason },
    evidence: item.evidence,
    about: item.about,
    action: item.action.kind,
    adminRequired: needsHelper(item, env),
  };
}

export function toCleanPreview(
  plan: CleanupPlan,
  source: CleanPreview['source'],
  root: string,
  scanAgeMs: number | null,
  env: CleanupEnv,
): CleanPreview {
  const totals: CleanPlanTotals = {
    bytes: plan.totals.bytes,
    items: plan.totals.items,
    reviewBytes: plan.totals.bytesByGrade.review,
    reviewItems: plan.totals.itemsByGrade.review,
  };
  return {
    planId: plan.id,
    createdAt: plan.createdAt,
    root,
    source,
    scanAgeMs,
    items: plan.items.map((item) => toCleanItem(item, env)),
    totals,
    refused: plan.refused.map((entry) => ({ ruleId: entry.ruleId, path: entry.path, reason: entry.reason })),
  };
}

export function toCleanItemResult(plan: CleanupPlan, result: ItemResult): CleanItemResult {
  const reason = result.stopped === true ? 'stopped' : reasonForResult(result);
  const source = plan.items.find((item) => item.path === result.path && item.ruleId === result.ruleId);
  return {
    ruleId: result.ruleId,
    path: result.path,
    category: source?.category ?? 'temp',
    action: result.action,
    status: result.status,
    plannedBytes: result.plannedBytes,
    deletedBytes: result.deletedBytes,
    skippedLocked: result.skippedLocked,
    errorCount: result.errors.length,
    restoreCommand: source?.recovery.kind === 'regenerate' ? source.recovery.command : null,
    heldBytes: result.heldBytes ?? 0,
    ...(result.folderKept === true ? { folderKept: true } : {}),
    ...(result.keptRecent ? { keptRecent: result.keptRecent } : {}),
    ...(result.locked === undefined ? {} : { locked: result.locked }),
    ...(reason === undefined ? {} : { reason }),
  };
}

export function toCleanReport(
  plan: CleanupPlan,
  scope: CleanScope,
  root: string,
  report: CleanupReport,
  remainingReclaimableBytes: number,
): CleanReport {
  return {
    planId: report.planId,
    scope,
    root,
    startedAt: report.startedAt,
    finishedAt: report.finishedAt,
    items: report.items.map((item) => toCleanItemResult(plan, item)),
    deletedBytes: report.deletedBytes,
    skippedLocked: report.skippedLocked,
    itemErrors: report.itemErrors,
    remainingReclaimableBytes,
    cleanedAt: report.finishedAt,
    heldBytes: report.heldBytes,
    holdSessionId: report.holdSessionId,
    ...(report.stopped === true ? { stopped: true } : {}),
  };
}

export function subtractCategories(categories: SnapshotCategory[], report: CleanReport): SnapshotCategory[] {
  const bytesByRule = new Map<string, number>();
  const itemsByRule = new Map<string, number>();
  for (const item of report.items) {
    // Held items leave their category too; their space is freed later, from the holding area.
    const freedBytes = item.status === 'already-gone' ? item.plannedBytes : item.deletedBytes + item.heldBytes;
    bytesByRule.set(item.ruleId, (bytesByRule.get(item.ruleId) ?? 0) + freedBytes);
    if (isItemGone(item)) {
      itemsByRule.set(item.ruleId, (itemsByRule.get(item.ruleId) ?? 0) + 1);
    }
  }
  return categories.map((entry) => ({
    ...entry,
    bytes: Math.max(entry.bytes - (bytesByRule.get(entry.ruleId) ?? 0), 0),
    items: Math.max(entry.items - (itemsByRule.get(entry.ruleId) ?? 0), 0),
  }));
}
