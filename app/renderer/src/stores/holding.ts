import { create } from 'zustand';
import type { DustApi, HoldingState } from '../../../src/shared/ipc';

/** What the holding area keeps for Undo, as last read from the backend. */
interface HoldingStore {
  state: HoldingState | null;
  setState: (state: HoldingState) => void;
}

const initial = (): { state: HoldingState | null } => ({ state: null });

export const useHoldingStore = create<HoldingStore>()((set) => ({
  ...initial(),
  setState: (state) => set({ state }),
}));

export async function refreshHolding(api: DustApi): Promise<void> {
  try {
    useHoldingStore.getState().setState(await api.getHolding());
  } catch {
    /* the holding line simply stays as it was */
  }
}

export function resetHoldingStore(): void {
  useHoldingStore.setState(initial());
}
