import { join } from 'node:path';
import type { DuplicateSearchRequest, DuplicateSearchResult } from '@dust/core';
import { describe, expect, it, vi } from 'vitest';
import { createDuplicateFinder } from '../src/main/host/duplicates';
import type { DuplicateTools } from '../src/main/host/duplicates';
import { parseCleanPreviewRequest } from '../src/main/ipc';

const EMPTY: DuplicateSearchResult = { groups: [], files: 0, skipped: 0, stopped: false };
const PROFILE = 'C:\\Users\\me';

function finder(tools: Partial<DuplicateTools>, userProfile = PROFILE) {
  return createDuplicateFinder({
    userProfile,
    largeFiles: (root) => [join(root, 'videos', 'film.mkv')],
    ownFolders: (root) => [join(root, '.dust-holding'), 'C:\\Users\\me\\AppData\\Local\\Dust'],
    workerPath: 'worker.cjs',
    tools: {
      search: async () => EMPTY,
      unchanged: () => true,
      personalFolders: () => [],
      syncedFolders: () => [],
      ...tools,
    },
  });
}

describe('duplicate finder', () => {
  it('searches the personal folders of the asked drive, without synced ones, the profile or nested ones', async () => {
    const search = vi.fn<DuplicateTools['search']>(async () => EMPTY);
    const duplicates = finder({
      search,
      syncedFolders: () => ['C:\\Users\\me\\Sync'],
      personalFolders: () => [
        'D:\\Photos',
        'D:\\Photos\\2020',
        'E:\\',
        'C:\\Users',
        PROFILE,
        'C:\\Users\\me\\Documents\\Scans',
        'C:\\Users\\me\\OneDrive',
        'C:\\Users\\me\\OneDrive\\Documents',
        'C:\\Users\\me\\Sync\\Pictures',
      ],
    });
    const asked = async (root: string): Promise<DuplicateSearchRequest> => {
      await duplicates.find(root);
      return search.mock.lastCall![0];
    };

    const system = await asked('c:\\');
    expect(system.folders.sort()).toEqual(
      ['Desktop', 'Documents', 'Downloads', 'Music', 'Pictures', 'Videos'].map((name) => join(PROFILE, name)),
    );
    expect(system.extraFiles).toEqual(['c:\\videos\\film.mkv']);
    expect(system.excluded).toEqual([
      'C:\\Users\\me\\Sync',
      'c:\\.dust-holding',
      'C:\\Users\\me\\AppData\\Local\\Dust',
    ]);
    expect((await asked('D:\\')).folders).toEqual(['D:\\Photos']);
    // A personal folder that is the whole drive is left out.
    expect((await asked('E:\\')).folders).toEqual([]);
  });

  it('refuses anything that is not a drive', async () => {
    const search = vi.fn<DuplicateTools['search']>(async () => EMPTY);
    const duplicates = finder({ search });
    for (const root of ['', 'C:\\Users', '\\\\server\\share', 'nonsense']) {
      expect(await duplicates.find(root)).toEqual({ ok: false, reason: 'invalid-root' });
    }
    expect(search).not.toHaveBeenCalled();
  });

  it('runs one search at a time, shows how far it is and stops it', async () => {
    const duplicates = finder({
      search: (_request, options) =>
        new Promise((resolve) => {
          options.onProgress?.({ phase: 'comparing', files: 4, doneBytes: 1, totalBytes: 8 });
          options.signal?.addEventListener('abort', () => resolve({ ...EMPTY, stopped: true }));
        }),
    });
    const first = duplicates.find('C:\\');
    expect(duplicates.state('C:\\')).toEqual({
      running: { root: 'C:\\', progress: { phase: 'comparing', files: 4, doneBytes: 1, totalBytes: 8 } },
      result: null,
    });
    expect(await duplicates.find('D:\\')).toEqual({ ok: false, reason: 'busy' });
    duplicates.stop();
    expect(await first).toMatchObject({ ok: true, result: { stopped: true } });
    expect(duplicates.state('c:')).toMatchObject({ running: null, result: { stopped: true } });
    expect(duplicates.state('D:\\').result).toBeNull();
  });

  it('turns a failed search into an answer and can search again', async () => {
    let fail = true;
    const duplicates = finder({
      search: async () => {
        if (fail) throw new Error('boom');
        return EMPTY;
      },
    });
    expect(await duplicates.find('C:\\')).toEqual({ ok: false, reason: 'failed' });
    fail = false;
    expect(await duplicates.find('C:\\')).toMatchObject({ ok: true });
  });

  it('accepts a selection for cleaning only with a drive and paths', () => {
    expect(parseCleanPreviewRequest({ scope: 'duplicates', root: 'C:\\', paths: ['C:\\a', 3] })).toEqual({
      scope: 'duplicates',
      root: 'C:\\',
      paths: ['C:\\a'],
    });
    expect(parseCleanPreviewRequest({ scope: 'duplicates', paths: ['C:\\a'] })).toBeNull();
  });
});
