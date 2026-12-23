import { useCallback, useEffect, useRef, useState } from 'react';
import type { WindowsCleanupResult, WindowsCleanupState, WindowsPart } from '../../../../src/shared/ipc';
import { useApi } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';
import { ProgressBar } from '../../ui/ProgressBar';
import { Skeleton } from '../../ui/Skeleton';
import { refreshAfterClean } from './refresh';

export interface WindowsDialogProps {
  open: boolean;
  onClose: () => void;
  /** Size of the earlier Windows folders in the scan. */
  oldWindowsBytes: number;
}

const PARTS: Record<WindowsPart, { title: string; what: string; cost: string }> = {
  updates: {
    title: 'Update files',
    what: 'Versions of system files that later updates replaced, and downloaded updates.',
    cost: 'Some installed updates can no longer be uninstalled.',
  },
  drivers: {
    title: 'Older drivers',
    what: 'Earlier versions of drivers. The ones in use stay.',
    cost: 'You cannot go back to an earlier version of a driver.',
  },
  'previous-windows': {
    title: 'Earlier version of Windows',
    what: 'Windows.old and what the upgrade left behind.',
    cost: 'You cannot go back to that version, and your files still in Windows.old are gone.',
  },
};

const PROBLEM: Record<Extract<WindowsCleanupResult, { ok: false }>['reason'], string> = {
  declined: 'You answered No to the Windows prompt. Nothing was removed.',
  'no-rights': 'This account did not get administrator rights. Nothing was removed.',
  'restart-needed': 'Windows has an update to finish. Restart your PC, then try again.',
  unavailable: 'Disk Cleanup is not available on this PC.',
  stopped: 'Disk Cleanup ended before it was done. What it had removed by then stays removed.',
  failed: 'Disk Cleanup could not be started. Nothing was removed.',
  busy: 'Disk Cleanup is already running.',
};

const POLL_MS = 2_000;

/** Lets the Disk Cleanup of Windows remove what only Windows can judge. */
export function WindowsDialog({ open, onClose, oldWindowsBytes }: WindowsDialogProps) {
  const api = useApi();
  const [state, setState] = useState<WindowsCleanupState | null>(null);
  const [missing, setMissing] = useState(false);
  const [picked, setPicked] = useState<ReadonlySet<WindowsPart>>(new Set());
  const [started, setStarted] = useState(false);
  const [result, setResult] = useState<WindowsCleanupResult | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const running = started || state?.running === true;

  const load = useCallback(
    () =>
      api.getWindowsCleanup().then(
        (next) => {
          setState(next);
          setMissing(next === null);
          return next;
        },
        () => {
          setMissing(true);
          return null;
        },
      ),
    [api],
  );

  useEffect(() => {
    void load();
  }, [load]);

  // Opened again while Windows is still busy: this window did not start it, so it asks how it is going.
  const watching = !started && state?.running === true;
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => {
      void load().then((next) => {
        if (next === null || next.running) return;
        setResult(next.last);
        void refreshAfterClean(api, next.root);
      });
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [api, load, watching]);

  const start = async () => {
    setStarted(true);
    const answer = await api
      .runWindowsCleanup([...picked])
      .catch((): WindowsCleanupResult => ({ ok: false, reason: 'failed', freedBytes: 0 }));
    setResult(answer);
    setStarted(false);
    const next = await load();
    if (next !== null && (answer.ok || answer.freedBytes > 0)) await refreshAfterClean(api, next.root);
  };

  const choosing = !running && result === null && state !== null && state.parts.length > 0 && !state.restartNeeded;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={result?.ok === true ? 'Windows is done' : 'Windows files'}
      description={
        result === null && !running
          ? 'Windows removes these itself, with its own Disk Cleanup. It decides what is no longer needed.'
          : undefined
      }
      initialFocus={closeRef}
      footer={
        <>
          <Button ref={closeRef} variant={choosing ? 'secondary' : 'primary'} onClick={onClose}>
            {choosing ? 'Cancel' : 'Close'}
          </Button>
          {choosing ? (
            <Button variant="primary" disabled={picked.size === 0} onClick={() => void start()}>
              Remove with Disk Cleanup
            </Button>
          ) : null}
        </>
      }
    >
      <div className="flex flex-col gap-4 text-body">
        {running ? (
          <div className="flex flex-col gap-2" aria-live="polite">
            <p>Disk Cleanup is working. This can take from a few minutes to an hour.</p>
            <ProgressBar label="Disk Cleanup is working" />
            <p className="text-ink-2">You can close this window and go on using your PC. Do not turn it off.</p>
          </div>
        ) : result !== null ? (
          <>
            {result.ok ? null : <Notice variant="warning">{PROBLEM[result.reason]}</Notice>}
            {result.ok || result.freedBytes > 0 ? (
              <p>
                {result.freedBytes > 0
                  ? `The drive has ${formatBytes(result.freedBytes)} more free space than before.`
                  : 'Windows found nothing more to remove. The free space did not change.'}
              </p>
            ) : null}
          </>
        ) : missing || state?.parts.length === 0 ? (
          <Notice variant="warning">{PROBLEM.unavailable}</Notice>
        ) : state === null ? (
          <Skeleton className="h-24" />
        ) : state.restartNeeded ? (
          <Notice variant="warning">{PROBLEM['restart-needed']}</Notice>
        ) : (
          <>
            <ul className="flex flex-col gap-3">
              {state.parts.map((part) => {
                const { title, what, cost } = PARTS[part];
                return (
                  <li key={part} className="rounded-control border border-border p-3">
                    <Checkbox
                      checked={picked.has(part)}
                      onCheckedChange={(on) =>
                        setPicked(
                          (before) => new Set(on ? [...before, part] : [...before].filter((one) => one !== part)),
                        )
                      }
                      label={
                        <span className="font-semibold">
                          {title}
                          {part === 'previous-windows' && oldWindowsBytes > 0
                            ? ` (${formatBytes(oldWindowsBytes)})`
                            : ''}
                        </span>
                      }
                    />
                    <p className="pt-1 pl-8">{what}</p>
                    <p className="pl-8 text-ink-2">{cost}</p>
                  </li>
                );
              })}
            </ul>
            <p className="text-ink-2">
              This cannot be undone. Windows asks for administrator rights first. It does not tell Dust the sizes, so
              Dust measures the free space before and after.
            </p>
          </>
        )}
      </div>
    </Dialog>
  );
}
