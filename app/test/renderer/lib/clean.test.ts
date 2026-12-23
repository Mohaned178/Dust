import { describe, expect, it } from 'vitest';
import {
  acknowledgementPaths,
  cleanErrorMessage,
  cleanFraction,
  isHeld,
  needsAcknowledgement,
  refusedReasonText,
  resultStatusText,
} from '../../../renderer/src/lib/clean';
import type { CleanItemPreview } from '../../../src/shared/ipc';
import { makeCleanPreview, makeCleanReport } from '../../renderer/fakes';

const safeItem = makeCleanPreview().items[0]!;
const reviewItem: CleanItemPreview = { ...safeItem, path: 'C:\\x', grade: 'review' };
const binItem: CleanItemPreview = {
  ...safeItem,
  path: 'C:\\bin',
  category: 'recycle-bin',
  action: 'empty-recycle-bin',
};

describe('acknowledgement', () => {
  it('is needed for review items and for emptying the Recycle Bin, not for safe junk', () => {
    expect(needsAcknowledgement([safeItem])).toBe(false);
    expect(needsAcknowledgement([safeItem, reviewItem])).toBe(true);
    expect(needsAcknowledgement([binItem])).toBe(true);
  });

  it('lists the review-grade paths', () => {
    expect(acknowledgementPaths([safeItem, reviewItem, binItem])).toEqual(['C:\\x']);
  });
});

describe('what a clean does', () => {
  it('keeps only review folders for undo, not the Recycle Bin and not what needs an administrator', () => {
    expect(isHeld(safeItem)).toBe(false);
    expect(isHeld(reviewItem)).toBe(true);
    expect(isHeld({ ...binItem, grade: 'review' })).toBe(false);
    expect(isHeld({ ...reviewItem, adminRequired: true })).toBe(false);
  });

  it('measures progress by size, with the running item by what is deleted of it', () => {
    const one = { ...safeItem, path: 'C:\\one', bytes: 100 };
    const two = { ...safeItem, path: 'C:\\two', bytes: 300 };
    const at = (itemPath: string, bytes: number) => ({
      itemPath,
      currentPath: itemPath,
      files: 1,
      bytes,
      plannedBytes: 400,
    });
    expect(cleanFraction([one, two], [], null)).toBe(0);
    expect(cleanFraction([one, two], [], at('C:\\one', 50))).toBe(0.125);
    // Only 80 of the first 100 could be deleted. The item is over all the same.
    const done = { ...makeCleanReport().items[0]!, path: 'C:\\one', plannedBytes: 100, deletedBytes: 80 };
    expect(cleanFraction([one, two], [done], at('C:\\one', 80))).toBe(0.25);
    expect(cleanFraction([one, two], [done], at('C:\\two', 230))).toBe(0.625);
    // More than planned: the folder grew. Never full before the end.
    expect(cleanFraction([one, two], [done], at('C:\\two', 9000))).toBe(0.99);
  });

  it('counts items when their sizes are not known', () => {
    const unknown = [1, 2].map((id) => ({ ...safeItem, path: `C:\\${id}`, bytes: 0 }));
    const done = { ...makeCleanReport().items[0]!, path: 'C:\\1' };
    expect(cleanFraction(unknown, [done], null)).toBe(0.5);
  });

  it('says why a duplicate was left alone', () => {
    const item = { ...makeCleanReport().items[0]!, status: 'failed' as const, reason: 'no-longer-offered' as const };
    expect(resultStatusText({ ...item, ruleId: 'duplicate-files' })).toMatch(/no unchanged copy would stay/);
    expect(resultStatusText(item)).toMatch(/nothing here to clean/);
  });

  it('says why something another program looks after was left', () => {
    const item = { ...makeCleanReport().items[0]!, reason: 'managed' as const };
    expect(resultStatusText({ ...item, status: 'failed', deletedBytes: 0, heldBytes: 0 })).toMatch(
      /^Left alone\..*your other devices/,
    );
    expect(resultStatusText({ ...item, status: 'partial' })).toMatch(/^Partly cleaned\..*your other devices/);
    expect(refusedReasonText('managed')).toMatch(/your other devices/);
  });

  it('explains refusals without jargon', () => {
    expect(cleanErrorMessage({ reason: 'busy' })).toMatch(/scan is running/);
    expect(cleanErrorMessage({ reason: 'failed', message: 'Disk is busy' })).toBe('Disk is busy');
    expect(cleanErrorMessage({ reason: 'unknown-plan' })).not.toMatch(/expired|Analyze/);
  });
});
