import { describe, expect, it } from 'vitest';
import { isCloudTag, isContentElsewhere, isLinkTag, isManagedEntry } from '../src/scanner/reparse';

const SYMLINK = 0xa000_000c;
const JUNCTION = 0xa000_0003;
const CLOUD = 0x9000_001a;
const CLOUD_7 = 0x9000_701a;
const DEDUP = 0x8000_0013;
const WOF = 0x8000_0017;

describe('reparse tags', () => {
  it('counts only other names for something else, and unknown tags, as links', () => {
    expect([SYMLINK, JUNCTION, 0].map(isLinkTag)).toEqual([true, true, true]);
    expect([CLOUD, CLOUD_7, DEDUP, WOF].map(isLinkTag)).toEqual([false, false, false, false]);
  });

  it('knows every cloud tag', () => {
    expect([CLOUD, CLOUD_7, 0x9000_f01a].map(isCloudTag)).toEqual([true, true, true]);
    expect([DEDUP, WOF, SYMLINK].map(isCloudTag)).toEqual([false, false, false]);
  });

  it('calls real tagged folders and cloud files managed', () => {
    expect(isManagedEntry(CLOUD, true)).toBe(true);
    expect(isManagedEntry(DEDUP, true)).toBe(true);
    expect(isManagedEntry(JUNCTION, true)).toBe(false);
    expect(isManagedEntry(CLOUD_7, false)).toBe(true);
    expect(isManagedEntry(DEDUP, false)).toBe(false);
  });

  it('needs both a recall attribute and no allocation for content elsewhere', () => {
    for (const attribute of [0x1000, 0x4_0000, 0x40_0000]) {
      expect(isContentElsewhere(attribute, 0)).toBe(true);
      expect(isContentElsewhere(attribute, 4096)).toBe(false);
    }
    expect(isContentElsewhere(0x20, 0)).toBe(false);
  });
});
