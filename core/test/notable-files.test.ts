import { describe, expect, it } from 'vitest';
import {
  isNotableFile,
  LARGE_FILE_MIN_BYTES,
  NOTABLE_LIMIT,
  NOTABLE_MIN_BYTES,
  NotableFileList,
} from '../src/scanner/notable-files';

describe('notable files', () => {
  it.each(['a.dmp', 'a.MDMP', 'a.b.hdmp', 'x.Log', 'x.etl', '.tmp', 'x.temp'])('counts %s from 1 MB', (name) => {
    expect(isNotableFile(name, NOTABLE_MIN_BYTES)).toBe(true);
    expect(isNotableFile(name, NOTABLE_MIN_BYTES - 1)).toBe(false);
  });

  it.each(['dmp', 'a.dmp2', 'a.log.gz', 'a.txt', 'a.', 'alog', ''])('counts %j only when it is very large', (name) => {
    expect(isNotableFile(name, LARGE_FILE_MIN_BYTES - 1)).toBe(false);
    // From 100 MB the name does not matter.
    expect(isNotableFile(name, LARGE_FILE_MIN_BYTES)).toBe(true);
  });

  it('keeps the largest files, equal sizes by path, whatever order they arrive in', () => {
    const files = Array.from({ length: 13_000 }, (_, index) => ({
      path: `C:\\${String(index).padStart(5, '0')}.log`,
      size: NOTABLE_MIN_BYTES + (index % 1_000),
      mtimeMs: index,
    }));
    const expected = [...files].sort((a, b) => b.size - a.size || (a.path < b.path ? -1 : 1)).slice(0, NOTABLE_LIMIT);
    for (const input of [files, [...files].reverse()]) {
      const list = new NotableFileList();
      for (const file of input) list.add(file);
      expect(list.toArray()).toEqual(expected);
    }
  });
});
