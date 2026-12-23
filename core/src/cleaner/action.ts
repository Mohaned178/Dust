import type { Action } from '../rules/types';

export const SYSTEM_TEMP_RULE_ID = 'system-temp';

/** Temp files changed in the last 24 hours may belong to a program or installer that is still working. */
export const TEMP_KEEP_NEWER_THAN_MS = 24 * 60 * 60 * 1000;

/** Setup logs of the last week may belong to an update that is still going on, or that just failed. */
export const SETUP_LOGS_RULE_ID = 'setup-logs';
export const SETUP_LOGS_KEEP_NEWER_THAN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * What cleaning a rule's matches does. The one source of truth for live rules and for rules rebuilt from a saved scan,
 * so a saved scan can never lose the Temp age limit.
 */
export function actionForRule(ruleId: string): Action {
  switch (ruleId) {
    case SYSTEM_TEMP_RULE_ID:
      return { kind: 'delete-path', keepNewerThanMs: TEMP_KEEP_NEWER_THAN_MS };
    case SETUP_LOGS_RULE_ID:
      return { kind: 'delete-path', keepNewerThanMs: SETUP_LOGS_KEEP_NEWER_THAN_MS };
    case 'recycle-bin':
      return { kind: 'empty-recycle-bin' };
    default:
      return { kind: 'delete-path' };
  }
}

/** An age limit that really keeps new files; anything else is refused instead of being read as "no limit". */
export function isUsableAgeLimit(limit: number | undefined): limit is number {
  return limit !== undefined && Number.isFinite(limit) && limit > 0;
}
