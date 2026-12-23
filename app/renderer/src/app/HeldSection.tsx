import { useState } from 'react';
import { useApi } from '../lib/api';
import { formatBytes, formatCount, formatDay } from '../lib/format';
import { useDuplicatesStore } from '../stores/duplicates';
import { refreshHolding, useHoldingStore } from '../stores/holding';
import { Button } from '../ui/Button';

type HeldStep =
  | { kind: 'idle' }
  | { kind: 'working' }
  | { kind: 'undone'; restored: number; conflicts: number; failed: number }
  | { kind: 'emptied'; freedBytes: number; failed: number }
  | { kind: 'error'; message: string };

/**
 * What a clean or an uninstall moved to the holding area, with Undo and Empty now. Shared by the Clean dialog and
 * the uninstall summary.
 */
export function HeldSection({
  sessionId,
  heldBytes,
  what,
  onEmptied,
  restoredNote = 'Scan again to see them in Clean up.',
}: {
  sessionId: string;
  heldBytes: number;
  /** Names what Undo reverses, e.g. "this clean". */
  what: string;
  /** Runs after Empty now freed the space, for example to read the drive again. */
  onEmptied?: () => Promise<void> | void;
  /** Said after a successful Undo. */
  restoredNote?: string;
}) {
  const api = useApi();
  const holding = useHoldingStore((state) => state.state);
  const [step, setStep] = useState<HeldStep>({ kind: 'idle' });
  const expiresAt = holding?.sessions.find((session) => session.id === sessionId)?.expiresAt ?? null;

  const undo = async () => {
    setStep({ kind: 'working' });
    try {
      const result = await api.undoHolding(sessionId);
      setStep({ kind: 'undone', restored: result.restored, conflicts: result.conflicts.length, failed: result.failed });
      // Restored copies make a list of duplicates incomplete, so the backend drops it. Read what is left.
      const duplicates = useDuplicatesStore.getState();
      if (result.restored > 0 && duplicates.result !== null) void duplicates.load(api, duplicates.root!);
    } catch {
      setStep({
        kind: 'error',
        message: `Dust could not undo ${what}. The items are still kept, so you can try again.`,
      });
    }
    void refreshHolding(api);
  };

  const empty = async () => {
    setStep({ kind: 'working' });
    try {
      const result = await api.emptyHolding(sessionId);
      setStep({ kind: 'emptied', freedBytes: result.freedBytes, failed: result.failed });
      await onEmptied?.();
    } catch {
      setStep({ kind: 'error', message: 'Dust could not free that space. The items are still kept.' });
    }
    void refreshHolding(api);
  };

  let text: string;
  switch (step.kind) {
    case 'undone':
      text =
        step.restored === 0
          ? 'Nothing was restored.'
          : `Restored ${formatCount(step.restored)} ${step.restored === 1 ? 'item' : 'items'} to where ${step.restored === 1 ? 'it was' : 'they were'}. ${restoredNote}`;
      if (step.conflicts > 0)
        text += ` ${formatCount(step.conflicts)} stayed kept because something new is in their place.`;
      if (step.failed > 0) text += ` ${formatCount(step.failed)} could not be moved back and stay kept.`;
      break;
    case 'emptied':
      text = `${formatBytes(step.freedBytes)} freed.`;
      if (step.failed > 0) text += ` ${formatCount(step.failed)} items are in use and stay kept for now.`;
      break;
    case 'error':
      text = step.message;
      break;
    default:
      text = `${formatBytes(heldBytes)} is kept ${expiresAt === null ? 'for a few days' : `until ${formatDay(expiresAt)}`} so you can undo ${what}. That space is freed then, or now if you empty it.`;
  }

  const finished = step.kind === 'undone' || step.kind === 'emptied';
  return (
    <section aria-label="Kept for undo" className="flex flex-col gap-2 rounded-control bg-canvas p-3">
      <p className="text-body" role="status">
        {text}
      </p>
      {finished ? null : (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" loading={step.kind === 'working'} onClick={() => void undo()}>
            Undo
          </Button>
          <Button variant="secondary" disabled={step.kind === 'working'} onClick={() => void empty()}>
            Empty now
          </Button>
        </div>
      )}
    </section>
  );
}
