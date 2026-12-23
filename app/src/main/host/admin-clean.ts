import type { CleanupReport, ItemResult, PlanItem } from '@dust/core';
import type { CleanItemReason } from '../../shared/ipc';
import type { MachineCleanOutcome } from '../elevated/tasks';

// Turns what the administrator helper answered into the same results a normal clean gives, so the report, the saved
// scan and the page treat all items alike.

const END_CODES: Record<MachineCleanOutcome['end'], string> = {
  declined: 'ADMIN-DECLINED',
  'not-started': 'ADMIN-NOT-STARTED',
  'not-elevated': 'ADMIN-NO-RIGHTS',
  crashed: 'ADMIN-STOPPED',
  'timed-out': 'ADMIN-STOPPED',
  // It finished, but this item did not fit in the request.
  finished: 'ADMIN-STOPPED',
};

const REASONS: Record<string, CleanItemReason> = {
  'ADMIN-DECLINED': 'admin-declined',
  'ADMIN-NOT-STARTED': 'admin-unavailable',
  'ADMIN-NO-RIGHTS': 'admin-unavailable',
  'ADMIN-STOPPED': 'admin-stopped',
  'KEPT-FOR-REVIEW': 'kept-for-review',
  'NOT-OFFERED': 'no-longer-offered',
  MANAGED: 'managed',
};

/** Codes only the helper gives, for something it would not touch. */
const NOT_SAFE = new Set([
  'GUARD',
  'LINK',
  'UNKNOWN-RULE',
  'OUTSIDE-MACHINE-FOLDERS',
  'CONTAINED-DELETE-UNAVAILABLE',
  'VOLUME-UNAVAILABLE',
  'NOT-A-LOCAL-PATH',
  'HOLD-NOT-CONTAINED',
  'CHANGED',
]);

export function reasonForResult(result: ItemResult): CleanItemReason | undefined {
  // Said even when other errors came first: the user has to know why it stays.
  if (result.errors.some((error) => error.code === 'MANAGED')) return 'managed';
  const code = result.errors[0]?.code ?? '';
  // Something that was partly cleaned is reported as that.
  return REASONS[code] ?? (result.status === 'failed' && NOT_SAFE.has(code) ? 'not-safe' : undefined);
}

export function adminItemResults(items: readonly PlanItem[], outcome: MachineCleanOutcome): ItemResult[] {
  return items.map((item, index): ItemResult => {
    const base = { ruleId: item.ruleId, path: item.path, action: item.action.kind, plannedBytes: item.bytes };
    const answer = outcome.results[index] ?? null;
    if (answer === null) {
      const errors = [{ path: item.path, code: END_CODES[outcome.end] }];
      return { ...base, status: 'failed', deletedBytes: 0, skippedLocked: 0, errors };
    }
    // The helper sends how many errors there were, and the first code.
    const code = answer.code ?? 'UNKNOWN';
    return {
      ...base,
      status: answer.status,
      deletedBytes: answer.deletedBytes,
      skippedLocked: answer.skippedLocked,
      errors: Array.from({ length: Math.min(answer.errorCount, 1_000) }, () => ({ path: item.path, code })),
      ...(answer.keptRecent > 0 ? { keptRecent: answer.keptRecent } : {}),
      ...(answer.folderKept ? { folderKept: true } : {}),
    };
  });
}

export function withAdminResults(report: CleanupReport, results: readonly ItemResult[], now: number): CleanupReport {
  const sum = (value: (item: ItemResult) => number): number => results.reduce((total, item) => total + value(item), 0);
  const keptRecent = (report.keptRecent ?? 0) + sum((item) => item.keptRecent ?? 0);
  return {
    ...report,
    finishedAt: now,
    items: [...report.items, ...results],
    deletedBytes: report.deletedBytes + sum((item) => item.deletedBytes),
    skippedLocked: report.skippedLocked + sum((item) => item.skippedLocked),
    itemErrors: report.itemErrors + sum((item) => item.errors.length),
    ...(keptRecent > 0 ? { keptRecent } : {}),
  };
}
