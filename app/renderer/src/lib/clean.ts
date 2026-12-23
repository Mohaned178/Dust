import type { CleanItemPreview, CleanItemReason, CleanItemResult, CleanProgressPayload } from '../../../src/shared/ipc';

export function newCleanId(): string {
  return `clean-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Plain-words explanation for a refused preview or clean. */
export function cleanErrorMessage(result: { reason: string; message?: string }): string {
  switch (result.reason) {
    case 'busy':
      return 'A scan is running right now. Wait for it to finish, then try again.';
    case 'empty-selection':
      return result.message ?? 'There is nothing to clean here.';
    case 'invalid-root':
      return result.message ?? 'Dust has no scan of this drive yet. Scan it first.';
    case 'unknown-plan':
      return 'This plan is no longer available. Close this window and review it again.';
    case 'consumed-plan':
      return 'This plan was already used.';
    case 'unacknowledged-review':
      return 'Tick the box to confirm you understand before deleting.';
    case 'rule-not-in-plan':
      return 'Dust’s cleanup rules changed since this plan was made. Review it again.';
    default:
      return result.message ?? 'The cleanup could not be completed.';
  }
}

/**
 * The acknowledgement gate. Every irreversible item in the rule set is graded `review` (Recycle Bin, node_modules
 * with no manifest), so review-grade items and Recycle Bin emptying are what "cannot be recovered" means. Safe `junk`
 * items (temp files, shader caches) are rebuilt by the apps that own them and need no prompt.
 */
export function needsAcknowledgement(items: ReadonlyArray<CleanItemPreview>): boolean {
  return items.some((item) => item.grade === 'review' || item.action === 'empty-recycle-bin');
}

/** Review-grade folders are moved to the holding area (undoable) instead of deleted; an administrator's are not. */
export function isHeld(item: CleanItemPreview): boolean {
  return item.grade === 'review' && item.action === 'delete-path' && !item.adminRequired;
}

/**
 * How much of the plan is dealt with, in bytes. Finished items count in full, also when they were moved aside for undo
 * or some of their files stayed; the current one counts by what is deleted of it.
 */
export function cleanedBytes(
  items: ReadonlyArray<CleanItemPreview>,
  done: ReadonlyArray<CleanItemResult>,
  progress: CleanProgressPayload | null,
): number {
  const finished = done.reduce((sum, item) => sum + item.plannedBytes, 0);
  const current = items.find((item) => item.path === progress?.itemPath);
  const running = current !== undefined && !done.some((item) => item.path === current.path);
  const before = done.reduce((sum, item) => sum + item.deletedBytes, 0);
  const partial = running ? Math.min(Math.max((progress?.bytes ?? 0) - before, 0), current.bytes) : 0;
  return finished + partial;
}

/** How far a clean is, from 0 to just under 1. By size, so one huge folder does not read as one of many. */
export function cleanFraction(
  items: ReadonlyArray<CleanItemPreview>,
  done: ReadonlyArray<CleanItemResult>,
  progress: CleanProgressPayload | null,
): number {
  const planned = items.reduce((sum, item) => sum + item.bytes, 0);
  if (planned <= 0) return items.length === 0 ? 0 : Math.min(done.length / items.length, 0.99);
  return Math.min(cleanedBytes(items, done, progress) / planned, 0.99);
}

/** The acknowledgement names what is really at stake: only the Recycle Bin cannot be undone. */
export function acknowledgementLabel(items: ReadonlyArray<CleanItemPreview>): string {
  return items.some((item) => item.action === 'empty-recycle-bin')
    ? 'I understand that some of these items cannot be recovered.'
    : 'I have checked the items marked Review.';
}

/** The paths the backend wants acknowledged: every review-grade item in the plan. */
export function acknowledgementPaths(items: ReadonlyArray<CleanItemPreview>): string[] {
  return items.filter((item) => item.grade === 'review').map((item) => item.path);
}

export function refusedReasonText(reason: string): string {
  switch (reason) {
    case 'duplicate':
      return 'Already covered by another item.';
    case 'nested':
      return 'Inside another item that is being cleaned.';
    case 'invalid-recovery':
      return 'Dust could not tell how to bring it back.';
    case 'managed':
      return 'Another program, such as a cloud service, looks after this. Deleting it here could delete it on your other devices.';
    case 'volume-root':
      return 'Whole drives are never cleaned.';
    case 'protected-root':
    case 'protected-ancestor':
    case 'inside-protected':
      return 'In a protected location.';
    default:
      return 'Left alone.';
  }
}

/** Why an item was left alone, or not finished. */
function reasonText(reason: CleanItemReason): string {
  switch (reason) {
    case 'admin-declined':
      return 'Left alone, because administrator approval was not given.';
    case 'admin-unavailable':
      return 'Left alone, because Windows did not give administrator rights.';
    case 'admin-stopped':
      return 'The administrator step ended before this was finished.';
    case 'kept-for-review':
      return 'Kept, because it is recent and may still be needed. If you start Dust as administrator from Settings, you can clean it and still undo that.';
    case 'no-longer-offered':
      return 'Left alone. When Dust looked again, there was nothing here to clean.';
    case 'managed':
      return 'Left alone. Another program, such as a cloud service, looks after this, and deleting it here could delete it on your other devices.';
    case 'not-safe':
      return 'Left alone, because it could not be deleted safely.';
    case 'stopped':
      return 'You stopped the clean before this was finished.';
  }
}

export function resultStatusText(item: CleanItemResult): string {
  if (item.ruleId === 'duplicate-files' && item.reason === 'no-longer-offered') {
    return 'Left alone. It changed or is gone, or no unchanged copy would stay.';
  }
  if (item.reason === 'managed' && item.deletedBytes + item.heldBytes > 0) {
    return 'Partly cleaned. Another program, such as a cloud service, looks after the rest, and deleting it here could delete it on your other devices.';
  }
  if (item.reason !== undefined) return reasonText(item.reason);
  if (item.status === 'partial') {
    if (item.skippedLocked === 0) return 'Partly cleaned. Some of it could not be deleted, so it was left.';
    return item.skippedLocked === 1
      ? 'Partly cleaned. 1 file was in use, so it was left.'
      : `Partly cleaned. ${item.skippedLocked} files were in use, so they were left.`;
  }
  if (item.status === 'already-gone') return 'Already gone.';
  if (item.status === 'failed') return 'Could not be cleaned. It may be in use or need administrator rights.';
  return 'Cleaned.';
}
