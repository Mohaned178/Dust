import type { Recovery } from './types';

const junk = (reason: string): Recovery => ({ kind: 'junk', reason });

/**
 * The one place that says what happens after a rule's items are deleted. The rules use it, and so do saved scans that
 * were written before matches carried their own recovery.
 */
const RULE_RECOVERY = {
  'system-temp': junk('Temporary files are recreated by the apps that need them'),
  'recycle-bin': junk('Emptied items are permanently gone'),
  'npm-project-modules': junk('No manifest found - node_modules cannot be recreated'),

  'crash-dumps': junk('Nothing needs these. Windows saves a new one if an app crashes again'),
  'error-reports': junk('Nothing needs these. Windows writes a new report if something fails again'),
  'system-crash-dumps': junk('Nothing needs these. Windows saves a new one if it crashes again'),
  'setup-logs': junk('Windows writes new logs at the next update. The old entries do not come back'),
  'large-files': junk('It does not come back unless you have a copy somewhere else'),
  'explorer-caches': junk('Windows rebuilds these as you browse folders'),

  // A saved match carries its own words. These are only for one without them.
  'detected-caches': junk('The program should download or build it again'),
  'detected-crashes': junk('Nothing needs these. The program saves a new one if it crashes again'),
  'detected-logs': junk('The program starts new log files. The old entries do not come back'),
  'detected-leftovers': junk('It does not come back. Programs make new ones when they need them'),
} satisfies Record<string, Recovery>;

export type RuleIdWithRecovery = keyof typeof RULE_RECOVERY;

export function ruleRecovery(ruleId: RuleIdWithRecovery): Recovery {
  return RULE_RECOVERY[ruleId];
}

/** The same table for ids read from a saved scan, which can be ids this version does not know. */
export function defaultRuleRecovery(ruleId: string): Recovery {
  if (Object.hasOwn(RULE_RECOVERY, ruleId)) return RULE_RECOVERY[ruleId as RuleIdWithRecovery];
  return junk(`Matched by rule ${ruleId}`);
}
