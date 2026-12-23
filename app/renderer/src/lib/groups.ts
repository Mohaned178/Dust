import type { ItemOwner } from '../../../src/shared/ipc';
import type { Sort } from '../stores/cleanup';
import { itemTitle } from './explain';
import { isLargeFile, isSafeByDefault } from './selection';
import type { OfferedRow } from './selection';

/** Items of one program in one part of the list. */
export interface ItemGroup {
  /** Unique in the whole list: the same program can have items in both parts. */
  id: string;
  owner: ItemOwner;
  rows: OfferedRow[];
  bytes: number;
  newestMs: number;
}

export type SectionId = 'ready' | 'look' | 'large';

export interface ItemSection {
  id: SectionId;
  groups: ItemGroup[];
  bytes: number;
  items: number;
}

/** When something in the item last changed, or 0 when the scan does not know. */
export function changedMs(row: OfferedRow): number {
  return row.action.about?.newestMs ?? row.newestMtimeMs;
}

/** Where the item is inside the folder of its program: what tells two caches of one program apart. */
export function itemPlace(row: OfferedRow, owner: ItemOwner): string {
  // A place that only repeats the name of the line above it says nothing.
  const repeats = owner.within === itemTitle(row.path, row.action.about) && owner.name !== owner.within;
  return owner.within.length > 0 && !repeats ? owner.within : row.path;
}

const byName = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function compare<T>(
  sort: Sort,
  name: (value: T) => string,
  bytes: (value: T) => number,
  changed: (value: T) => number,
) {
  const sign = sort.descending ? -1 : 1;
  return (a: T, b: T): number => {
    const own =
      sort.key === 'name'
        ? byName.compare(name(a), name(b))
        : sort.key === 'changed'
          ? changed(a) - changed(b)
          : bytes(a) - bytes(b);
    return own !== 0 ? own * sign : byName.compare(name(a), name(b));
  };
}

/** Items that start ticked come first, then those to look at. In both, items of one program stay together. */
export function buildSections(
  rows: ReadonlyArray<OfferedRow>,
  ownerOf: (path: string) => ItemOwner,
  sort: Sort,
): ItemSection[] {
  const sections: ItemSection[] = [];
  for (const id of ['ready', 'look', 'large'] as const) {
    const groups = new Map<string, ItemGroup>();
    for (const row of rows) {
      if ((isLargeFile(row) ? 'large' : isSafeByDefault(row) ? 'ready' : 'look') !== id) continue;
      const owner = ownerOf(row.path);
      let group = groups.get(owner.key);
      if (group === undefined) {
        group = { id: `${id}:${owner.key}`, owner, rows: [], bytes: 0, newestMs: 0 };
        groups.set(owner.key, group);
      }
      group.rows.push(row);
      group.bytes += row.bytes;
      group.newestMs = Math.max(group.newestMs, changedMs(row));
    }
    if (groups.size === 0) continue;
    const list = [...groups.values()].sort(
      compare(
        sort,
        (group) => group.owner.name,
        (group) => group.bytes,
        (group) => group.newestMs,
      ),
    );
    for (const group of list) {
      group.rows.sort(
        compare(
          sort,
          (row) => `${itemTitle(row.path, row.action.about)} ${row.path}`,
          (row) => row.bytes,
          changedMs,
        ),
      );
    }
    sections.push({
      id,
      groups: list,
      bytes: list.reduce((sum, group) => sum + group.bytes, 0),
      items: list.reduce((sum, group) => sum + group.rows.length, 0),
    });
  }
  return sections;
}

export interface OwnedItems<T> {
  owner: ItemOwner;
  items: T[];
}

/** Puts items of one program together. With `bytesOf` the largest come first; without it the order stays. */
export function groupByOwner<T extends { path: string }>(
  items: ReadonlyArray<T>,
  ownerOf: (path: string) => ItemOwner,
  bytesOf?: (item: T) => number,
): OwnedItems<T>[] {
  const groups = new Map<string, OwnedItems<T>>();
  for (const item of items) {
    const owner = ownerOf(item.path);
    const group = groups.get(owner.key);
    if (group === undefined) groups.set(owner.key, { owner, items: [item] });
    else group.items.push(item);
  }
  const list = [...groups.values()];
  if (bytesOf === undefined) return list;
  const size = (group: OwnedItems<T>): number => group.items.reduce((sum, item) => sum + bytesOf(item), 0);
  for (const group of list) group.items.sort((a, b) => bytesOf(b) - bytesOf(a));
  return list.sort((a, b) => size(b) - size(a));
}

/** Finds items by what is on the screen: the program, the name of the item, or its path. */
export function matchesSearch(row: OfferedRow, owner: ItemOwner, query: string): boolean {
  const wanted = query.trim().toLowerCase();
  if (wanted.length === 0) return true;
  return [owner.name, itemTitle(row.path, row.action.about), row.path].some((text) =>
    text.toLowerCase().includes(wanted),
  );
}
