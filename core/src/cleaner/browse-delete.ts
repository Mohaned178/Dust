import { checkDeletable } from './guard';
import type { GuardOptions } from './guard';
import { deletePathTree } from './executor';
import type { DeleteError } from './executor';
import { createManagedProbe } from './managed-live';
import type { ReparseReader } from './managed-live';

export type BrowseDeleteStatus = 'done' | 'partial' | 'failed' | 'already-gone' | 'refused';

export interface BrowseDeleteResult {
  path: string;
  status: BrowseDeleteStatus;
  deletedBytes: number;
  skippedLocked: number;
  errors: DeleteError[];
  refusal?: string;
}

export function deleteUnprotectedPath(
  target: string,
  options: { guard?: GuardOptions; reparse?: ReparseReader } = {},
): BrowseDeleteResult {
  const refused = (reason: string): BrowseDeleteResult => ({
    path: target,
    status: 'refused',
    deletedBytes: 0,
    skippedLocked: 0,
    errors: [],
    refusal: reason,
  });
  const guardResult = checkDeletable(target, options.guard ?? {});
  if (!guardResult.allowed) return refused(guardResult.reason ?? 'denied');
  // Explore has no scan markers, so this is where a cloud folder is found.
  if (createManagedProbe(options.reparse).within(target)) return refused('managed');

  return { path: target, ...deletePathTree(target, { reparse: options.reparse }) };
}
