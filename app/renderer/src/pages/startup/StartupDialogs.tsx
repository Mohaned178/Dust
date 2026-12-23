import { useRef, useState } from 'react';
import type { StartupEntry } from '../../../../src/shared/ipc';
import { Button } from '../../ui/Button';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';

export interface StartupEnableDialogProps {
  open: boolean;
  onClose: () => void;
  entry: StartupEntry;
  /** Turns the entry on. Resolves with a plain-words problem, or null when it worked. */
  onConfirm: () => Promise<string | null>;
}

/** Asked before turning on an entry that is switched off in Windows' own startup settings. */
export function StartupEnableDialog({ open, onClose, entry, onConfirm }: StartupEnableDialogProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const problem = await onConfirm().catch(() => 'Dust could not make this change.');
    if (problem === null) {
      onClose();
      return;
    }
    setBusy(false);
    setError(problem);
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && !busy && onClose()}
      title={`Turn on ${entry.name}?`}
      description="This is turned off in Windows' startup settings. Turning it on makes it run when you sign in."
      dismissible={!busy}
      initialFocus={cancelRef}
      footer={
        <>
          <Button ref={cancelRef} variant="secondary" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={busy} onClick={() => void confirm()}>
            Turn on
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        {entry.requiresAdmin ? (
          <p className="text-body text-ink-2">
            It is shared by everyone on this PC, so Windows asks for administrator approval.
          </p>
        ) : null}
        {error !== null ? <Notice variant="warning">{error}</Notice> : null}
      </div>
    </Dialog>
  );
}
