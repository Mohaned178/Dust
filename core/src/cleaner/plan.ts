import { randomUUID } from 'node:crypto';
import { sep } from 'node:path';
import { aboutMatch } from '../rules/about';
import type { MatchAbout } from '../rules/about';
import type { Action, ActionGrade, CategoryId, Recovery, Rule, RuleContext } from '../rules/types';
import { validateRules } from '../rules/validate';
import { SYSTEM_TEMP_RULE_ID } from './action';
import { checkDeletable, canonicalizePath, gradeTempLocation } from './guard';
import type { GuardDenial, GuardOptions } from './guard';

export type RefusedReason = GuardDenial | 'duplicate' | 'nested' | 'invalid-recovery' | 'unsafe-temp-location';

export interface PlanItem {
  ruleId: string;
  category: CategoryId;
  path: string;
  bytes: number;
  grade: ActionGrade;
  recovery: Recovery;
  evidence: string;
  /** What it is. Unset only for an item of an older saved scan. */
  about?: MatchAbout;
  action: Action;
  /** Only an administrator can delete this; carried from the rule match. Unset: decided from the path. */
  adminRequired?: boolean;
}

export interface RefusedMatch {
  ruleId: string;
  path: string;
  reason: RefusedReason;
}

export interface PlanTotals {
  bytes: number;
  items: number;
  bytesByGrade: Record<ActionGrade, number>;
  itemsByGrade: Record<ActionGrade, number>;
}

export interface CleanupPlan {
  id: string;
  createdAt: number;
  items: PlanItem[];
  totals: PlanTotals;
  refused: RefusedMatch[];
}

export interface BuildPlanOptions {
  guard?: GuardOptions;
  now?: () => number;
  makeId?: () => string;
}

export async function buildPlan(rules: Rule[], ctx: RuleContext, options: BuildPlanOptions = {}): Promise<CleanupPlan> {
  validateRules(rules);

  const items: PlanItem[] = [];
  const refused: RefusedMatch[] = [];
  const acceptedPaths: string[] = [];
  const childSep = sep.toLowerCase();

  for (const rule of rules) {
    const matches = await rule.match(ctx);
    for (const match of matches) {
      if (!isValidRecovery(match.recovery)) {
        refused.push({ ruleId: rule.id, path: match.path, reason: 'invalid-recovery' });
        continue;
      }

      const normalized = canonicalizePath(match.path);
      const lower = normalized.toLowerCase();

      if (acceptedPaths.includes(lower)) {
        refused.push({ ruleId: rule.id, path: match.path, reason: 'duplicate' });
        continue;
      }
      const overlaps = acceptedPaths.some((accepted) => lower.startsWith(accepted + childSep));
      if (overlaps) {
        refused.push({ ruleId: rule.id, path: match.path, reason: 'nested' });
        continue;
      }

      const guardResult = checkDeletable(match.path, {
        ...(options.guard ?? {}),
        exemptExact: [match.path],
        keepNewerThanMs: rule.action.kind === 'delete-path' ? rule.action.keepNewerThanMs : undefined,
      });
      if (!guardResult.allowed) {
        refused.push({ ruleId: rule.id, path: match.path, reason: guardResult.reason ?? 'protected-root' });
        continue;
      }

      // Judged here as well as in the rule: a saved scan can hold a Temp folder an older version trusted blindly.
      let grade = match.grade;
      if (rule.id === SYSTEM_TEMP_RULE_ID) {
        const location = gradeTempLocation(match.path, options.guard);
        if (location === null) {
          refused.push({ ruleId: rule.id, path: match.path, reason: 'unsafe-temp-location' });
          continue;
        }
        if (location === 'review') grade = 'review';
      }

      acceptedPaths.push(lower);
      const about = aboutMatch(rule.id, normalized, match.about);
      items.push({
        ruleId: rule.id,
        category: rule.category,
        path: normalized,
        bytes: match.bytes,
        grade,
        recovery: match.recovery,
        evidence: match.evidence,
        action: rule.action,
        ...(about === undefined ? {} : { about }),
        ...(match.adminRequired === undefined ? {} : { adminRequired: match.adminRequired }),
      });
    }
  }

  items.sort((a, b) => a.path.length - b.path.length || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  return {
    id: (options.makeId ?? randomUUID)(),
    createdAt: (options.now ?? Date.now)(),
    items,
    totals: buildTotals(items),
    refused,
  };
}

function isValidRecovery(recovery: Recovery): boolean {
  return recovery.kind === 'regenerate' ? recovery.command.trim().length > 0 : recovery.reason.trim().length > 0;
}

function buildTotals(items: PlanItem[]): PlanTotals {
  const totals: PlanTotals = {
    bytes: 0,
    items: items.length,
    bytesByGrade: { safe: 0, review: 0 },
    itemsByGrade: { safe: 0, review: 0 },
  };
  for (const item of items) {
    totals.bytes += item.bytes;
    totals.bytesByGrade[item.grade] += item.bytes;
    totals.itemsByGrade[item.grade] += 1;
  }
  return totals;
}
