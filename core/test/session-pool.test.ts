import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ScanSession, ScanUnreadableError } from '../src/scanner/session';
import { NodeFsEnumerator } from '../src/scanner/enumerator';
import { createPlatformEnumerator } from '../src/scanner/win-enumerator';
import { Fixture } from './fixtures';

const workerPath = resolve(fileURLToPath(new URL('.', import.meta.url)), '..', 'src', 'scan', 'worker-entry.ts');
const poolOptions = { workers: 2, workerPath, execArgv: ['--import', 'tsx'] };

describe('ScanSession with the worker pool', () => {
  let fixture: Fixture;

  beforeEach(() => {
    fixture = new Fixture();
  });

  afterEach(() => {
    fixture.cleanup();
  });

  it('returns the same tree as the legacy path', async () => {
    fixture.file('a.txt', 'aaaaa');
    fixture.file('node_modules/dep/index.js', 'bb');
    fixture.file('package.json', '{}');

    const pooled = await new ScanSession({ root: fixture.root, pool: poolOptions }).start();
    const legacy = await new ScanSession({ root: fixture.root, enumerator: createPlatformEnumerator() }).start();

    expect(pooled.status).toBe('complete');
    expect(pooled.tree.get(fixture.root)).toEqual(legacy.tree.get(fixture.root));
    expect(pooled.filesScanned).toBe(legacy.filesScanned);
    expect(pooled.bytesSeen).toBe(legacy.bytesSeen);
  }, 30_000);

  it('survives many small scans that finish while workers are still starting', async () => {
    fixture.file('a.txt', 'aaaaa');
    for (let run = 0; run < 12; run += 1) {
      const session = new ScanSession({ root: fixture.root, native: false, pool: { ...poolOptions, workers: 4 } });
      expect((await session.start()).filesScanned).toBe(1);
    }
  }, 60_000);

  it('rejects when the pool cannot list the root', async () => {
    const root = resolve(fixture.root, 'missing');
    const session = new ScanSession({ root, native: false, pool: poolOptions });
    await expect(session.start()).rejects.toBeInstanceOf(ScanUnreadableError);
  }, 30_000);

  it('rejects when every worker dies before reading the root', async () => {
    const pool = { ...poolOptions, workerPath: fixture.file('broken-worker.mjs', 'process.exit(1);'), execArgv: [] };
    const session = new ScanSession({ root: fixture.root, native: false, pool });
    await expect(session.start()).rejects.toBeInstanceOf(ScanUnreadableError);
  }, 30_000);

  it.runIf(process.platform === 'win32')(
    'follows a root that is a link',
    async () => {
      fixture.file('real/a.txt', 'aaaaa');
      fixture.link('linked', resolve(fixture.root, 'real'));
      const root = resolve(fixture.root, 'linked');

      const result = await new ScanSession({ root, native: false, pool: poolOptions }).start();

      expect(result).toMatchObject({ status: 'complete', filesScanned: 1, bytesSeen: 5 });
    },
    30_000,
  );

  it('uses the legacy path when an enumerator is injected', async () => {
    fixture.file('a.txt', 'aaaaa');
    const enumerator = new NodeFsEnumerator();
    const result = await new ScanSession({ root: fixture.root, enumerator }).start();
    expect(result.status).toBe('complete');
  });

  it('honors cancel() before start() on the pooled path', async () => {
    fixture.file('a.txt', 'aaaaa');
    const session = new ScanSession({ root: fixture.root, pool: poolOptions });
    session.cancel();
    const result = await session.start();
    expect(result.status).toBe('cancelled');
    expect(result.tree.get(fixture.root)?.partial).toBe(true);
  }, 30_000);

  it('cancels a pooled scan and keeps partial results', async () => {
    for (let d = 0; d < 40; d += 1) {
      for (let f = 0; f < 40; f += 1) {
        fixture.file(`dir-${d}/file-${f}.txt`, 'x');
      }
    }
    const session = new ScanSession({ root: fixture.root, pool: poolOptions });
    let cancelled = false;
    const result = await session.start();
    expect(result.status).toBe('complete');

    const second = new ScanSession({
      root: fixture.root,
      pool: poolOptions,
      onFolder: () => {
        if (!cancelled) {
          cancelled = true;
          second.cancel();
        }
      },
    });
    const cancelledResult = await second.start();
    expect(cancelledResult.status).toBe('cancelled');
    expect(cancelledResult.tree.get(fixture.root)).toBeDefined();
  }, 30_000);
});
