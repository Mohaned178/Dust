import { describe, expect, it } from 'vitest';
import { AreaTally } from '../src/main/host/areas';

describe('AreaTally', () => {
  it('counts each byte once, though every folder reports the size of all that is in it', () => {
    const tally = new AreaTally('C:\\');
    // Reported children first, the way the scanners do it.
    tally.add({ path: 'C:\\Users\\x\\Docs', bytes: 30 });
    tally.add({ path: 'C:\\Windows\\Temp', bytes: 5 });
    expect(tally.largest(5)).toEqual([
      { name: 'Users', bytes: 30 },
      { name: 'Windows', bytes: 5 },
    ]);
    tally.add({ path: 'C:\\Users\\x', bytes: 40 });
    tally.add({ path: 'C:\\Users', bytes: 45 });
    tally.add({ path: 'C:\\Windows', bytes: 100 });
    expect(tally.largest(5)).toEqual([
      { name: 'Windows', bytes: 100 },
      { name: 'Users', bytes: 45 },
    ]);
    // The drive itself is not a folder on the drive.
    tally.add({ path: 'C:\\', bytes: 150 });
    expect(tally.largest(1)).toEqual([{ name: 'Windows', bytes: 100 }]);
  });
});
