import { describe, expect, it } from 'vitest';
import {
  allButNewest,
  folderOf,
  isLastUnticked,
  pruneTicks,
  setCopy,
  spareBytes,
  tickedCopies,
} from '../../../renderer/src/lib/duplicates';
import { makeDuplicateResult } from '../fakes';

const { groups } = makeDuplicateResult();
const [video, image] = [groups[0]!, groups[1]!];
const [newest, middle, oldest] = video.files.map((file) => file.path) as [string, string, string];
const MB = 1024 ** 2;

describe('duplicate ticks', () => {
  it('never lets the last copy of a file be ticked', () => {
    const two = setCopy(groups, setCopy(groups, new Set(), middle, true), oldest, true);
    expect(isLastUnticked(video, two, newest)).toBe(true);
    expect(setCopy(groups, two, newest, true)).toBe(two);
    expect([...setCopy(groups, two, oldest, false)]).toEqual([middle]);
    expect(setCopy(groups, two, 'C:\\other', true)).toBe(two);
  });

  it('selects all but the newest, replacing a tick on the newest', () => {
    const ticked = allButNewest(groups);
    expect([...ticked]).toEqual([middle, oldest, image.files[1]!.path]);
    expect(ticked.has(newest)).toBe(false);
  });

  it('drops ticks of files that are gone and keeps one copy of what is left', () => {
    const left = [{ ...video, files: video.files.slice(1) }];
    expect([...pruneTicks(left, new Set([middle, oldest, image.files[1]!.path]))]).toEqual([oldest]);
  });

  it('asks only for listed, ticked copies and never for every copy', () => {
    const all = new Set([...video.files.map((file) => file.path), 'C:\\gone']);
    expect(tickedCopies(groups, all)).toEqual({ paths: [middle, oldest], bytes: 400 * MB });
  });

  it('counts the space of all copies but one and names folders', () => {
    expect(spareBytes(video)).toBe(400 * MB);
    expect(folderOf('C:\\a.iso')).toBe('C:\\');
    expect(folderOf('C:\\x\\a.iso')).toBe('C:\\x');
  });
});
