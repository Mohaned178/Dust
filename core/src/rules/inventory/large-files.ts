import { basename, dirname, join } from 'node:path';
import { canonicalizePath } from '../../cleaner/guard';
import { personalFolders } from '../../system/known-folders';
import { LARGE_FILE_MIN_BYTES } from '../../scanner/notable-files';
import { createPlaces, placeOf } from '../detect/places';
import type { CacheFinding } from '../findings';
import { createManagedCheck, projectFolders } from '../managed';
import { isGameData, isSyncedName, syncedFolders } from '../never-offer';
import type { RuleEnv } from '../paths';
import { ruleRecovery } from '../recovery';
import type { FsProbe, Rule, RuleContext, RuleMatch } from '../types';

// The user's own large files. Dust cannot know whether someone still needs a video or a disk image, so these are only
// ever listed for review, in a list of their own, and never counted as something that can be cleaned.

export interface LargeFileOptions {
  minBytes?: number;
  personalFolders?: readonly string[];
  /** Folders kept the same on a server. Deleting there deletes on every device. */
  syncedFolders?: readonly string[];
}

const LIMIT = 200;
const PERSONAL = ['Documents', 'Desktop', 'Downloads', 'Pictures', 'Music', 'Videos'];

/** Outside personal folders only files that are complete in themselves count, never a part of some program. */
const ON_ITS_OWN = /\.(mp4|mkv|avi|mov|wmv|webm|m4v|mpe?g|m2ts|iso|img|zip|rar|7z|tar|t?gz|tgz|bz2|xz|zst)$/i;
const VIRTUAL_DISK = /\.(vhdx?|avhdx?|vmdk|vdi|qcow2)$/i;

const key = (path: string): string => canonicalizePath(path).toLowerCase();
const isInside = (path: string, folder: string): boolean => path.startsWith(`${folder}\\`);

/** What the file takes on the disk: 0 when it is only in the cloud. Null when it is gone or a link. */
function sizeOnDisk(probe: FsProbe, path: string): { bytes: number; modifiedMs: number } | null {
  const stat = probe.stat(path);
  if (stat === null || !stat.isFile()) return null;
  const allocated = typeof stat.blocks === 'number' ? stat.blocks * 512 : stat.size;
  return { bytes: Math.min(stat.size, allocated), modifiedMs: stat.mtimeMs };
}

/** A program lies in one of the folders the file is in, so the file is probably a part of it. */
function createProgramCheck(probe: FsProbe, root: string): (folder: string) => boolean {
  const known = new Map<string, boolean>();
  const holdsProgram = (folder: string): boolean => {
    const seen = known.get(folder.toLowerCase());
    if (seen !== undefined) return seen;
    let found: boolean;
    try {
      const entries = probe.listSome?.(folder, 2_000) ?? probe.listDirectory(folder);
      found = entries.some((entry) => /\.(exe|dll)$/i.test(entry.name));
    } catch {
      // What cannot be looked at is not offered.
      found = true;
    }
    known.set(folder.toLowerCase(), found);
    return found;
  };
  return (folder) => {
    // Not the drive itself: an installer that was saved there says nothing about its folders.
    for (let at = folder; key(at) !== key(root) && dirname(at) !== at; at = dirname(at)) {
      if (holdsProgram(at)) return true;
    }
    return false;
  };
}

export function largeFilesRule(env: RuleEnv, options: LargeFileOptions = {}): Rule {
  const minBytes = options.minBytes ?? LARGE_FILE_MIN_BYTES;
  return {
    id: 'large-files',
    category: 'large-files',
    title: 'Large files',
    action: { kind: 'delete-path' },
    match(ctx: RuleContext): RuleMatch[] {
      const files = (ctx.notableFiles ?? []).filter((file) => file.size >= minBytes);
      if (files.length === 0) return [];
      const known = options.personalFolders ?? personalFolders();
      const synced = (options.syncedFolders ?? syncedFolders()).map(key);
      const personal = [
        ...(env.userProfile ? PERSONAL.map((name) => join(env.userProfile, name)) : []),
        // A personal folder that is a whole drive says nothing about what lies on that drive.
        ...known.filter((path) => key(path).length > 3),
      ].map(key);
      const places = createPlaces(ctx, env, known);
      const isPartOfProgram = createProgramCheck(ctx.probe, ctx.root);
      const managed = createManagedCheck(ctx.markers);
      const inProject = projectFolders(ctx.markers)
        .filter((path) => !places.holdsData(path))
        .map(key);

      const matches: RuleMatch[] = [];
      for (const { path } of files) {
        if (matches.length >= LIMIT) break;
        const target = key(path);
        const folders = dirname(target).split('\\');
        if (VIRTUAL_DISK.test(target) || isGameData(path) || managed.isManaged(path)) continue;
        if (folders.some((name) => name.startsWith('.') || name === 'node_modules' || isSyncedName(name))) continue;
        if (synced.some((folder) => isInside(target, folder))) continue;
        if (!personal.some((folder) => isInside(target, folder))) {
          if (!ON_ITS_OWN.test(target) || placeOf(dirname(path), places) !== 'other') continue;
          if (inProject.some((folder) => isInside(target, folder)) || isPartOfProgram(dirname(path))) continue;
        }
        const seen = sizeOnDisk(ctx.probe, path);
        if (seen === null || seen.bytes < minBytes) continue;
        matches.push({
          path,
          bytes: seen.bytes,
          grade: 'review',
          recovery: ruleRecovery('large-files'),
          evidence: 'Listed for its size. Only you know if you still need it.',
          about: { kind: 'large-file', files: 1, newestMs: seen.modifiedMs },
        });
      }
      return matches;
    },
  };
}

const OLD_WINDOWS = /^(windows\.old(\.\d+)?|\$windows\.~(bt|ws))$/i;

/** Large things that a person should know about, but that Dust must not delete. Shown as information. */
export function findSpaceNotes(ctx: RuleContext, minBytes = LARGE_FILE_MIN_BYTES): CacheFinding[] {
  const notes: CacheFinding[] = [];
  const managed = createManagedCheck(ctx.markers);
  for (const { path, size } of ctx.notableFiles ?? []) {
    if (size < minBytes || !VIRTUAL_DISK.test(path) || managed.isManaged(path)) continue;
    const seen = sizeOnDisk(ctx.probe, path);
    if (seen === null || seen.bytes < minBytes) continue;
    notes.push({
      path,
      bytes: seen.bytes,
      kind: 'virtual-disk',
      grade: 'review',
      label: basename(path),
      reason:
        'A virtual disk with a whole system in it, such as Linux or a virtual machine. Deleting it deletes everything inside.',
    });
  }
  const root = ctx.tree.get(ctx.root);
  if (root !== undefined && dirname(root.path) === root.path) {
    for (const node of ctx.tree.children(root.path)) {
      if (node.bytes < minBytes || !OLD_WINDOWS.test(basename(node.path))) continue;
      if (managed.isManaged(node.path) || managed.holdsManaged(node.path)) continue;
      notes.push({
        path: node.path,
        bytes: node.bytes,
        kind: 'old-windows',
        grade: 'review',
        label: basename(node.path),
        reason:
          'Left by a Windows upgrade. Remove it in Settings, System, Storage, Temporary files. You cannot go back to the earlier version after that.',
      });
    }
  }
  return notes.sort((a, b) => b.bytes - a.bytes).slice(0, 20);
}
