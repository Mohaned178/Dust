import type { RelaunchOutcome } from '../../../src/shared/ipc';

export const RELAUNCH_FAILED = 'Dust could not restart with administrator rights. Nothing was changed.';

/** What to tell the user when Dust did not restart as administrator, or null when it is about to. */
export function relaunchProblem(outcome: RelaunchOutcome): string | null {
  switch (outcome) {
    case 'started':
      return null;
    case 'declined':
      return 'Dust was not restarted, because the Windows prompt was not approved. Nothing was changed.';
    case 'other-account':
      return 'Administrator rights came from a different Windows account, where Dust would not see your apps and files. Nothing was changed. To do this, sign in to Windows with an administrator account.';
    case 'failed':
      return RELAUNCH_FAILED;
  }
}
