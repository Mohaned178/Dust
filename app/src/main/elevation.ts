import type { ProgramLauncher } from '@dust/core';
import { join } from 'node:path';
import type { RelaunchOutcome } from '../shared/ipc';

// Restarting all of Dust with administrator rights. This only happens when the user asks for it (Settings, or an
// uninstall that needs it). Everything else that needs an administrator uses the small helper in ./elevated.

export const ELEVATED_FLAG = '--dust-elevated';
export const USER_SID_PREFIX = '--dust-user-sid=';

/** Exit code of an elevated copy that found itself running as somebody else. */
export const EXIT_OTHER_ACCOUNT = 20;

export function hasElevatedFlag(argv: readonly string[]): boolean {
  return argv.includes(ELEVATED_FLAG);
}

/** Other arguments of this process are not passed on: with administrator rights, nothing is taken on trust. */
export function relaunchArgs(input: { packaged: boolean; appPath: string; sid: string; extra?: string[] }): string[] {
  return [
    ...(input.packaged ? [] : [input.appPath]),
    ELEVATED_FLAG,
    `${USER_SID_PREFIX}${input.sid}`,
    ...(input.extra ?? []),
  ];
}

/**
 * True when this is an elevated copy for the same Windows account that asked for it. A standard account gets its
 * rights from the password of another account, and Dust would then show that person's apps and files.
 */
export function isSameAccount(argv: readonly string[], currentSid: string | null): boolean {
  const claims = argv.filter((entry) => entry.startsWith(USER_SID_PREFIX));
  return claims.length === 1 && currentSid !== null && claims[0] === `${USER_SID_PREFIX}${currentSid}`;
}

export function elevationAckPath(userDataDir: string): string {
  return join(userDataDir, 'elevated.ready');
}

export interface RelaunchDeps {
  /** Null when Windows did not say which account this is; the elevated copy could then not check itself. */
  sid: string | null;
  packaged: boolean;
  execPath: string;
  appPath: string;
  directory: string;
  extra?: string[];
  owner?: Buffer;
  launch: ProgramLauncher;
  /** The elevated copy leaves a sign when its window is up. */
  clearAck: () => void;
  ackExists: () => boolean;
  /** Only one Dust runs at a time, so the lock is handed over, and taken back when the other copy does not make it. */
  releaseLock: () => void;
  takeLock: () => boolean;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  timeoutMs?: number;
}

export async function relaunchAsAdministrator(deps: RelaunchDeps): Promise<RelaunchOutcome> {
  if (deps.sid === null) return 'failed';
  const sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? Date.now;
  deps.clearAck();
  const result = await deps.launch({
    file: deps.execPath,
    args: relaunchArgs({ packaged: deps.packaged, appPath: deps.appPath, sid: deps.sid, extra: deps.extra }),
    directory: deps.directory,
    elevate: true,
    hidden: false,
    owner: deps.owner,
  });
  if (result.status !== 'started') return result.status;

  deps.releaseLock();
  try {
    const startedAt = now();
    while (now() - startedAt < (deps.timeoutMs ?? 60_000)) {
      if (deps.ackExists()) return 'started';
      const code = result.process.exitCode();
      if (code !== null) {
        deps.takeLock();
        return code === EXIT_OTHER_ACCOUNT ? 'other-account' : 'failed';
      }
      await sleep(deps.pollMs ?? 250);
    }
    // It is slow, not gone, when it holds the lock.
    return deps.takeLock() ? 'failed' : 'started';
  } finally {
    result.process.close();
  }
}

/** The copy that hands over needs a moment to let go of the lock. */
export async function takeLockWithin(
  takeLock: () => boolean,
  waitMs: number,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  for (let waited = 0; ; waited += 200) {
    if (takeLock()) return true;
    if (waited >= waitMs) return false;
    await sleep(200);
  }
}
