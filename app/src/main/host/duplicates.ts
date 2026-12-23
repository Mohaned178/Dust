import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  isSyncedName,
  isUnchangedCopy,
  personalFolders,
  searchDuplicates,
  syncedFolders,
  volumeRootOf,
} from '@dust/core';
import type { DuplicateFile, DuplicateGroup, DuplicateProgress, DuplicateSearchResult, Rule } from '@dust/core';
import type { DuplicatesState, FindDuplicatesResult } from '../../shared/ipc';
import { pathKey, sameRoot } from './results';

export const DUPLICATE_RULE_ID = 'duplicate-files';

const PERSONAL = ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos'];

export interface DuplicateTools {
  search: typeof searchDuplicates;
  unchanged: typeof isUnchangedCopy;
  personalFolders: typeof personalFolders;
  syncedFolders: typeof syncedFolders;
}

export interface DuplicateFinderDeps {
  userProfile: string;
  /** The listed large files of the last scan of a drive, so that copies of them elsewhere are found. */
  largeFiles: (root: string) => string[];
  /** Dust's own folders on a drive. */
  ownFolders: (root: string) => string[];
  workerPath?: string;
  tools?: DuplicateTools;
}

export interface SelectedCopy {
  group: DuplicateGroup;
  file: DuplicateFile;
  /** A copy that stays. */
  keeper: string;
}

export interface JudgedSelection {
  accepted: SelectedCopy[];
  /** Selected paths that must be left alone. */
  refused: string[];
}

export interface DuplicateFinder {
  find(root: string): Promise<FindDuplicatesResult>;
  state(root: string): DuplicatesState;
  stop(): void;
  /** The groups of the last search of a drive; null before the first one. */
  groups(root: string): { groups: DuplicateGroup[]; finishedAt: number } | null;
  /** Which of the selected paths may go now: only copies from `groups`, and never the last good copy. */
  judge(groups: readonly DuplicateGroup[], selected: readonly string[]): JudgedSelection;
  /** Drops what a clean removed. `sessionId` is the holding session, so that Undo can be followed. */
  cleaned(sessionId: string | null): void;
  /** Files came back from holding: the kept result of that drive is no longer complete. */
  undone(sessionId: string): void;
}

export function duplicateRules(copies: readonly SelectedCopy[]): Rule[] {
  const stays = (copy: SelectedCopy): string => `An identical copy stays at ${copy.keeper}`;
  return [
    {
      id: DUPLICATE_RULE_ID,
      category: 'large-files',
      title: 'Duplicate files',
      action: { kind: 'delete-path' },
      match: () =>
        copies.map((copy) => ({
          path: copy.file.path,
          bytes: copy.group.bytes,
          grade: 'review' as const,
          recovery: { kind: 'junk' as const, reason: stays(copy) },
          evidence: stays(copy),
          // The administrator helper deletes for good. A copy only ever goes to the holding area.
          adminRequired: false,
        })),
    },
  ];
}

function isUnder(path: string, folder: string): boolean {
  const key = pathKey(path);
  const base = pathKey(folder);
  return key === base || key.startsWith(`${base}\\`);
}

export function createDuplicateFinder(deps: DuplicateFinderDeps): DuplicateFinder {
  const tools: DuplicateTools = deps.tools ?? {
    search: searchDuplicates,
    unchanged: isUnchangedCopy,
    personalFolders,
    syncedFolders,
  };
  const results = new Map<string, { result: DuplicateSearchResult; finishedAt: number }>();
  const heldFrom = new Map<string, string[]>();
  let running: { root: string; progress: DuplicateProgress; stop: AbortController } | null = null;

  function searchFolders(root: string, excluded: readonly string[]): string[] {
    const profile = deps.userProfile;
    const found = [...(profile ? PERSONAL.map((name) => join(profile, name)) : []), ...tools.personalFolders()];
    const wanted = found.filter((folder) => {
      const volume = volumeRootOf(folder);
      if (volume === null || !sameRoot(volume, root) || sameRoot(folder, root)) return false;
      // The profile, or a folder that holds it, would take in every program's files.
      if (profile && isUnder(profile, folder)) return false;
      if (folder.split(/[\\/]/).some(isSyncedName)) return false;
      return !excluded.some((entry) => isUnder(folder, entry));
    });
    const folders: string[] = [];
    for (const folder of wanted.sort((a, b) => pathKey(a).length - pathKey(b).length)) {
      if (!folders.some((outer) => isUnder(folder, outer))) folders.push(folder);
    }
    return folders;
  }

  /** Without the files that are gone, and without groups that no longer have two. */
  function present(groups: readonly DuplicateGroup[], mayBeGone: (path: string) => boolean): DuplicateGroup[] {
    return groups.flatMap((group) => {
      const files = group.files.filter((file) => !mayBeGone(file.path) || existsSync(file.path));
      if (files.length === group.files.length) return [group];
      return files.length < 2 ? [] : [{ ...group, files }];
    });
  }

  function unchanged(file: DuplicateFile, bytes: number): boolean {
    try {
      return tools.unchanged(file, bytes);
    } catch {
      return false;
    }
  }

  return {
    async find(root) {
      const volume = volumeRootOf(root);
      if (volume === null || !sameRoot(volume, root)) return { ok: false, reason: 'invalid-root' };
      if (running !== null) return { ok: false, reason: 'busy' };
      const work = {
        root: volume,
        progress: { phase: 'listing', files: 0, doneBytes: 0, totalBytes: 0 } as DuplicateProgress,
        stop: new AbortController(),
      };
      running = work;
      try {
        const excluded = [...tools.syncedFolders(), ...deps.ownFolders(volume)];
        const result = await tools.search(
          { folders: searchFolders(volume, excluded), extraFiles: deps.largeFiles(volume), excluded },
          {
            workerPath: deps.workerPath ?? '',
            signal: work.stop.signal,
            onProgress: (progress) => (work.progress = progress),
          },
        );
        // A clean may have run while the files were read.
        const kept = { ...result, groups: present(result.groups, () => true) };
        results.set(pathKey(volume), { result: kept, finishedAt: Date.now() });
        return { ok: true, result: kept };
      } catch {
        return { ok: false, reason: 'failed' };
      } finally {
        running = null;
      }
    },

    state(root) {
      return {
        running: running === null ? null : { root: running.root, progress: running.progress },
        result: results.get(pathKey(root))?.result ?? null,
      };
    },

    stop() {
      running?.stop.abort();
    },

    groups(root) {
      const kept = results.get(pathKey(root));
      return kept === undefined ? null : { groups: kept.result.groups, finishedAt: kept.finishedAt };
    },

    judge(groups, selected) {
      const members = new Map(
        groups.flatMap((group) => group.files.map((file) => [pathKey(file.path), { group, file }] as const)),
      );
      const chosen = new Map(selected.map((path) => [pathKey(path), path]));
      const keepers = new Map<DuplicateGroup, string | null>();
      const keeperOf = (group: DuplicateGroup): string | null => {
        let keeper = keepers.get(group);
        if (keeper === undefined) {
          const staying = group.files.find((file) => !chosen.has(pathKey(file.path)) && unchanged(file, group.bytes));
          keeper = staying?.path ?? null;
          keepers.set(group, keeper);
        }
        return keeper;
      };
      const judged: JudgedSelection = { accepted: [], refused: [] };
      for (const [key, path] of chosen) {
        const member = members.get(key);
        const keeper = member === undefined ? null : keeperOf(member.group);
        if (member === undefined || keeper === null || !unchanged(member.file, member.group.bytes)) {
          judged.refused.push(member?.file.path ?? path);
        } else {
          judged.accepted.push({ ...member, keeper });
        }
      }
      return judged;
    },

    cleaned(sessionId) {
      for (const [root, kept] of results) {
        const groups = present(kept.result.groups, () => true);
        if (
          groups.every((group, index) => group === kept.result.groups[index]) &&
          groups.length === kept.result.groups.length
        )
          continue;
        results.set(root, { ...kept, result: { ...kept.result, groups } });
        if (sessionId !== null) heldFrom.set(sessionId, [...(heldFrom.get(sessionId) ?? []), root]);
      }
    },

    undone(sessionId) {
      for (const root of heldFrom.get(sessionId) ?? []) results.delete(root);
      heldFrom.delete(sessionId);
    },
  };
}
