import { DAY_MS, RETENTION_DAY_CHOICES } from '@dust/core';
import type { HoldingStore } from '@dust/core';
import type { HoldingEmptyResult, HoldingState, HoldingUndoResult } from '../../shared/ipc';

export interface HoldingPreferences {
  getHoldRetentionDays(): number;
  setHoldRetentionDays(days: number): { ok: boolean };
}

export interface HoldingService {
  state(): HoldingState;
  undo(sessionId: string): HoldingUndoResult;
  /** Empties one session, or every session when `sessionId` is null. Runs without blocking the process. */
  empty(sessionId: string | null): Promise<HoldingEmptyResult>;
  setRetention(days: number): HoldingState;
  /** Settles a crashed move and frees expired sessions; run once at startup. */
  maintain(): Promise<void>;
}

export function createHoldingService(deps: {
  store: HoldingStore;
  preferences: HoldingPreferences;
  onError?: (scope: string, error: unknown) => void;
}): HoldingService {
  const { store, preferences } = deps;

  function state(): HoldingState {
    const retentionDays = preferences.getHoldRetentionDays();
    const sessions = store.list().map((session) => ({
      ...session,
      expiresAt: session.createdAt + retentionDays * DAY_MS,
    }));
    return {
      sessions,
      totalBytes: sessions.reduce((sum, session) => sum + session.bytes, 0),
      retentionDays,
      retentionChoices: [...RETENTION_DAY_CHOICES],
    };
  }

  function guarded<T>(scope: string, fallback: T, run: () => T): T {
    try {
      return run();
    } catch (error) {
      deps.onError?.(scope, error);
      return fallback;
    }
  }

  async function guardedAsync<T>(scope: string, fallback: T, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      deps.onError?.(scope, error);
      return fallback;
    }
  }

  return {
    state: () => guarded('holding.state', emptyState(preferences), state),
    undo: (sessionId) =>
      guarded<HoldingUndoResult>('holding.undo', { ok: false, restored: 0, conflicts: [], failed: 0 }, () => {
        const result = store.undo(sessionId);
        return {
          ok: result.errors.length === 0 && result.conflicts.length === 0,
          restored: result.restored,
          conflicts: result.conflicts,
          failed: result.errors.length,
        };
      }),
    empty: (sessionId) =>
      guardedAsync<HoldingEmptyResult>('holding.empty', { ok: false, freedBytes: 0, failed: 0 }, async () => {
        const result = sessionId === null ? await store.emptyAll() : await store.empty(sessionId);
        return { ok: result.errors.length === 0, freedBytes: result.freedBytes, failed: result.errors.length };
      }),
    setRetention: (days) => {
      guarded('holding.setRetention', null, () => preferences.setHoldRetentionDays(days));
      return guarded('holding.state', emptyState(preferences), state);
    },
    maintain: async () => {
      guarded('holding.recover', 0, () => store.recover());
      await guardedAsync('holding.purge', null, async () => {
        await store.purgeExpired(preferences.getHoldRetentionDays());
        return null;
      });
    },
  };
}

function emptyState(preferences: HoldingPreferences): HoldingState {
  return {
    sessions: [],
    totalBytes: 0,
    retentionDays: preferences.getHoldRetentionDays(),
    retentionChoices: [...RETENTION_DAY_CHOICES],
  };
}
