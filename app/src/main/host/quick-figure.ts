import { SYSTEM_TEMP_RULE_ID, gradeTempLocation } from '@dust/core';
import type { CategoryId } from '@dust/core';
import { QUICK_CLEAN_CATEGORY_IDS } from '../../shared/categories';
import type { CategorySummaryRow } from '../../shared/ipc';
import { needsElevation } from './cleanup';
import type { CleanupEnv } from './cleanup';

interface FoundItem {
  path: string;
  ruleId: string;
  category: string;
  grade: string;
  bytes: number;
  adminRequired?: boolean;
}

/** The same choice Quick clean makes (`scopeRules` in cleanup.ts); a test keeps the two equal. */
function isQuickItem(item: FoundItem, env: CleanupEnv): boolean {
  if (item.ruleId === 'recycle-bin') return true;
  if (item.grade !== 'safe' || (item.adminRequired ?? needsElevation(item.path, env))) return false;
  return item.ruleId !== SYSTEM_TEMP_RULE_ID || gradeTempLocation(item.path, env.guard) === 'safe';
}

/** Adds to each category how much of it Quick clean would take, for the figure on Home. */
export function withQuickBytes(
  rows: CategorySummaryRow[],
  items: readonly FoundItem[],
  env: CleanupEnv,
): CategorySummaryRow[] {
  const totals = new Map<string, number>();
  for (const item of items) {
    if (!QUICK_CLEAN_CATEGORY_IDS.includes(item.category as CategoryId) || !isQuickItem(item, env)) continue;
    totals.set(item.category, (totals.get(item.category) ?? 0) + item.bytes);
  }
  // A clean lowers the category at once; its items can lag behind, so the smaller figure wins.
  return rows.map((row) => ({ ...row, quickBytes: Math.min(totals.get(row.category) ?? 0, row.bytes) }));
}
