import { disableStartupEntry, enableStartupEntry, listStartupEntries } from '@dust/core';
import type { StartupStore } from '@dust/core';
import type { HelperMessage, StartupTaskReason, StartupToggleAction } from './protocol';

/**
 * Runs with administrator rights. `store` must be the machine-wide store: the helper finds the entry itself, and
 * entries or backups of the signed-in user do not exist for it.
 */
export async function toggleMachineStartup(
  task: { id: string; action: StartupToggleAction },
  store: StartupStore,
): Promise<HelperMessage> {
  const refuse = (reason: StartupTaskReason): HelperMessage => ({ type: 'startup', ok: false, reason });
  try {
    const entry = (await listStartupEntries(store)).find((candidate) => candidate.id === task.id);
    if (entry === undefined || !entry.requiresAdmin) return refuse('not-found');
    const result = await (task.action === 'disable' ? disableStartupEntry : enableStartupEntry)(task.id, store);
    return result.ok ? { type: 'startup', ok: true } : refuse(result.reason);
  } catch {
    return refuse('failed');
  }
}
