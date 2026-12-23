import type { CategoryId } from '@dust/core';
import { create } from 'zustand';
import { EMPTY_SELECTION } from '../lib/selection';
import type { Selection } from '../lib/selection';

export type SortKey = 'size' | 'name' | 'changed';

export interface Sort {
  key: SortKey;
  descending: boolean;
}

/** What the user has ticked, kept and opened on the Clean up page. It outlives the page being hidden. */
interface CleanupStore {
  selection: Selection;
  /** Programs whose items are listed under them, by section and owner. */
  expanded: ReadonlySet<string>;
  /** The kind of item shown. Home's category links set it. */
  filter: CategoryId | 'all';
  sort: Sort;
  /** The path of the item in the details pane. */
  active: string | null;
  setFilter: (filter: CategoryId | 'all') => void;
  /** Sorts by a column; a second time turns the order around. */
  sortBy: (key: SortKey) => void;
  setActive: (path: string | null) => void;
  setSelection: (update: (current: Selection) => Selection) => void;
  toggleExpanded: (group: string, open?: boolean) => void;
  /** After a clean or a new scan: the old choices no longer describe what is on disk. */
  resetSelection: () => void;
}

const initial = () => ({
  selection: EMPTY_SELECTION,
  expanded: new Set<string>(),
  filter: 'all' as const,
  sort: { key: 'size', descending: true } as Sort,
  active: null,
});

export const useCleanupStore = create<CleanupStore>()((set) => ({
  ...initial(),
  setSelection: (update) => set((state) => ({ selection: update(state.selection) })),
  setFilter: (filter) => set({ filter }),
  sortBy: (key) =>
    set(({ sort }) => ({
      sort: { key, descending: sort.key === key ? !sort.descending : key !== 'name' },
    })),
  setActive: (active) => set({ active }),
  toggleExpanded: (group, open) =>
    set((state) => {
      const next = new Set(state.expanded);
      const shouldOpen = open ?? !next.has(group);
      if (shouldOpen) next.add(group);
      else next.delete(group);
      return { expanded: next };
    }),
  resetSelection: () => set({ selection: EMPTY_SELECTION, active: null }),
}));

export function resetCleanupStore(): void {
  useCleanupStore.setState(initial());
}
