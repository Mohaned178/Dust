import type { DuplicateSearchResult } from '@dust/core';
import { create } from 'zustand';
import type { DuplicatesState, DustApi, FindDuplicatesResult } from '../../../src/shared/ipc';
import { allButNewest, pruneTicks, setCopy } from '../lib/duplicates';

export type SearchProblem = Extract<FindDuplicatesResult, { ok: false }>['reason'];

interface DuplicatesStore {
  /** The drive everything below belongs to. */
  root: string | null;
  result: DuplicateSearchResult | null;
  running: DuplicatesState['running'];
  problem: SearchProblem | null;
  /** The backend has answered at least once for this drive. */
  loaded: boolean;
  stopping: boolean;
  /** Paths of the copies to delete; it outlives the page being hidden. */
  selected: ReadonlySet<string>;
  load: (api: DustApi, root: string) => Promise<void>;
  search: (api: DustApi, root: string) => Promise<void>;
  stop: (api: DustApi) => void;
  setCopy: (path: string, on: boolean) => void;
  selectAllButNewest: () => void;
  clearSelection: () => void;
}

const initial = () => ({
  root: null,
  result: null,
  running: null,
  problem: null,
  loaded: false,
  stopping: false,
  selected: new Set<string>(),
});

/** The drive of the search this window started and has no answer for yet. */
let pending: string | null = null;
/** Only the answer to the latest question counts. */
let latest = 0;

export const useDuplicatesStore = create<DuplicatesStore>()((set, get) => ({
  ...initial(),

  load: async (api, root) => {
    if (get().root !== root) set({ ...initial(), root, running: get().running });
    const ticket = ++latest;
    let state: DuplicatesState;
    try {
      state = await api.getDuplicates(root);
    } catch {
      if (ticket === latest && !get().loaded && get().running === null) set({ loaded: true, problem: 'failed' });
      return;
    }
    if (ticket !== latest) return;
    if (state.running !== null) {
      set({ running: state.running, problem: null, loaded: true });
      return;
    }
    // Our own search says when it is over; the backend may not have taken it up yet.
    if (pending !== null) return;
    // A search that was followed and is over now is a new result, so the old ticks no longer apply.
    const finished = get().running !== null;
    set({
      result: state.result,
      running: null,
      loaded: true,
      stopping: false,
      selected: finished ? new Set() : pruneTicks(state.result?.groups ?? [], get().selected),
    });
  },

  search: async (api, root) => {
    if (pending !== null) return;
    pending = root;
    latest += 1;
    set({
      root,
      problem: null,
      stopping: false,
      running: { root, progress: { phase: 'listing', files: 0, doneBytes: 0, totalBytes: 0 } },
    });
    const answer = await api.findDuplicates(root).catch((): FindDuplicatesResult => ({ ok: false, reason: 'failed' }));
    pending = null;
    latest += 1;
    if (get().root !== root) return;
    if (answer.ok) {
      set({ result: answer.result, running: null, loaded: true, stopping: false, selected: new Set() });
      return;
    }
    set({ running: null, loaded: true, stopping: false, problem: answer.reason });
    // 'busy' can mean that a search is already running; then it is followed.
    if (answer.reason === 'busy') await get().load(api, root);
  },

  stop: (api) => {
    set({ stopping: true });
    api.stopDuplicates().catch(() => set({ stopping: false }));
  },

  setCopy: (path, on) => set((state) => ({ selected: setCopy(state.result?.groups ?? [], state.selected, path, on) })),
  selectAllButNewest: () => set((state) => ({ selected: allButNewest(state.result?.groups ?? []) })),
  clearSelection: () => set({ selected: new Set() }),
}));

export function resetDuplicatesStore(): void {
  pending = null;
  latest += 1;
  useDuplicatesStore.setState(initial());
}
