import type { DuplicateGroup } from '@dust/core';

/** A ticked path is a copy to delete. Every function here leaves at least one copy of each file unticked. */
export type Ticks = ReadonlySet<string>;

export function isLastUnticked(group: DuplicateGroup, ticked: Ticks, path: string): boolean {
  return !ticked.has(path) && group.files.every((file) => file.path === path || ticked.has(file.path));
}

export function setCopy(groups: ReadonlyArray<DuplicateGroup>, ticked: Ticks, path: string, on: boolean): Ticks {
  const group = groups.find((candidate) => candidate.files.some((file) => file.path === path));
  if (group === undefined || ticked.has(path) === on) return ticked;
  if (on && isLastUnticked(group, ticked, path)) return ticked;
  const next = new Set(ticked);
  if (on) next.add(path);
  else next.delete(path);
  return next;
}

/** Replaces the ticks, so an earlier tick on a newest copy cannot leave a file with no copy. */
export function allButNewest(groups: ReadonlyArray<DuplicateGroup>): Ticks {
  return new Set(groups.flatMap((group) => group.files.slice(1).map((file) => file.path)));
}

/** Drops ticks of files that are no longer listed. If only ticked copies are left, the newest is unticked. */
export function pruneTicks(groups: ReadonlyArray<DuplicateGroup>, ticked: Ticks): Ticks {
  const next = new Set<string>();
  for (const group of groups) {
    const kept = group.files.filter((file) => ticked.has(file.path));
    for (const file of kept.length === group.files.length ? kept.slice(1) : kept) next.add(file.path);
  }
  return next;
}

/** The ticked copies in list order, which is what a clean is asked for. */
export function tickedCopies(groups: ReadonlyArray<DuplicateGroup>, ticked: Ticks): { paths: string[]; bytes: number } {
  const paths: string[] = [];
  let bytes = 0;
  for (const group of groups) {
    const chosen = group.files.filter((file) => ticked.has(file.path));
    // Never every copy, whatever the ticks say.
    if (chosen.length === group.files.length) chosen.shift();
    for (const file of chosen) paths.push(file.path);
    bytes += chosen.length * group.bytes;
  }
  return { paths, bytes };
}

/** What comes free when one copy of each file stays. */
export function spareBytes(group: DuplicateGroup): number {
  return group.bytes * (group.files.length - 1);
}

export function folderOf(path: string): string {
  const folder = path.slice(0, path.lastIndexOf('\\'));
  return folder.endsWith(':') ? `${folder}\\` : folder;
}
