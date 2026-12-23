import { useEffect, useRef, useState } from 'react';
import type { DiskCheckResult, DiskShrinkResult } from '../../../../src/shared/ipc';
import { useApi } from '../../lib/api';
import { formatBytes } from '../../lib/format';
import { Button } from '../../ui/Button';
import { CopyLine } from '../../ui/CopyLine';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';
import { ProgressBar } from '../../ui/ProgressBar';
import { Skeleton } from '../../ui/Skeleton';
import { refreshAfterClean } from './refresh';

export interface ShrinkDialogProps {
  open: boolean;
  onClose: () => void;
  root: string;
  path: string;
}

type Refusal = Extract<DiskCheckResult, { ok: false }>['reason'] | Extract<DiskShrinkResult, { ok: false }>['reason'];

const REFUSAL: Record<Refusal, string> = {
  'in-use':
    'The disk is in use. Close the program it belongs to, then check again. For Linux on Windows, close its windows and run wsl --shutdown. For Docker, quit Docker Desktop.',
  'no-access': 'Windows did not let Dust open this disk. It may belong to another account.',
  unsupported:
    'Dust can only shrink complete disks with nothing but Linux on them. The program that made this one may have its own way.',
  gone: 'The disk is no longer there.',
  'not-listed': 'The disk is not part of the last scan. Scan again first.',
  busy: 'Dust is already shrinking a disk. Wait until that is done.',
  failed: 'Windows could not shrink the disk. The files in it were not changed.',
};

const POLL_MS = 300;

/** Asks Windows to give the empty part of a virtual disk back to the drive. */
export function ShrinkDialog({ open, onClose, root, path }: ShrinkDialogProps) {
  const api = useApi();
  const [check, setCheck] = useState<DiskCheckResult | null>(null);
  const [fraction, setFraction] = useState<number | null>(null);
  const [stopping, setStopping] = useState(false);
  const [result, setResult] = useState<DiskShrinkResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const closeRef = useRef<HTMLButtonElement>(null);
  const running = fraction !== null;

  useEffect(() => {
    let current = true;
    api.checkDisk(root, path).then(
      (answer) => current && setCheck(answer),
      () => current && setCheck({ ok: false, reason: 'unsupported' }),
    );
    return () => {
      current = false;
    };
  }, [api, root, path, attempt]);

  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => {
      api.getDiskShrink().then(
        (state) => state !== null && setFraction((before) => (before === null ? null : state.fraction)),
        () => {},
      );
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [api, running]);

  const start = async () => {
    setFraction(0);
    setStopping(false);
    const answer = await api.shrinkDisk(root, path).catch((): DiskShrinkResult => ({ ok: false, reason: 'failed' }));
    setResult(answer);
    setFraction(null);
    if (answer.ok) await refreshAfterClean(api, root);
  };

  const again = () => {
    setResult(null);
    setCheck(null);
    setAttempt((count) => count + 1);
  };

  const refused = result !== null && !result.ok ? result.reason : check !== null && !check.ok ? check.reason : null;
  const ready = !running && result === null && check?.ok === true && check.freeBytes > 0;
  const freed = result?.ok === true ? Math.max(result.bytesBefore - result.bytesAfter, 0) : 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && onClose()}
      title={result?.ok === true ? (result.stopped ? 'Stopped' : 'Disk shrunk') : 'Shrink virtual disk'}
      dismissible={!running}
      initialFocus={closeRef}
      footer={
        running ? (
          <Button
            variant="secondary"
            disabled={stopping}
            onClick={() => {
              setStopping(true);
              void api.stopDiskShrink().catch(() => {});
            }}
          >
            {stopping ? 'Stopping' : 'Stop'}
          </Button>
        ) : (
          <>
            {refused === null ? null : (
              <Button variant="secondary" onClick={again}>
                Check again
              </Button>
            )}
            <Button ref={closeRef} variant={ready ? 'secondary' : 'primary'} onClick={onClose}>
              {ready ? 'Cancel' : 'Close'}
            </Button>
            {ready ? (
              <Button variant="primary" onClick={() => void start()}>
                Free up {formatBytes(check.freeBytes)}
              </Button>
            ) : null}
          </>
        )
      }
    >
      <div className="flex flex-col gap-4 text-body">
        <CopyLine text={path} label="Copy path" />
        {running ? (
          <div className="flex flex-col gap-2" aria-live="polite">
            <p>Windows is moving the data together and cutting off the empty part.</p>
            <ProgressBar value={fraction} label="Shrinking" />
            <p className="text-caption text-ink-2">Do not start the program that uses this disk until it is done.</p>
          </div>
        ) : result?.ok === true ? (
          <dl className="flex flex-col gap-1">
            <Fact term="Before" value={formatBytes(result.bytesBefore)} />
            <Fact term="Now" value={formatBytes(result.bytesAfter)} />
            <Fact term="Space back on the drive" value={formatBytes(freed)} strong />
          </dl>
        ) : refused !== null ? (
          <Notice variant="warning">{REFUSAL[refused]}</Notice>
        ) : check?.ok === true ? (
          <>
            <dl className="flex flex-col gap-1">
              <Fact term="Size of the file now" value={formatBytes(check.bytes)} />
              <Fact term="Marked as empty inside" value={formatBytes(check.freeBytes)} strong />
            </dl>
            {check.freeBytes > 0 ? (
              <ul className="flex list-disc flex-col gap-1 pl-5 text-ink-2">
                <li>The files on the disk stay exactly as they are. Only blocks that are marked as empty go.</li>
                <li>The disk grows again when you put more on it.</li>
                <li>Keep Linux, Docker or the virtual machine closed while this runs.</li>
              </ul>
            ) : (
              <p className="text-ink-2">There is nothing to give back. The whole file is in use.</p>
            )}
          </>
        ) : (
          <Skeleton className="h-16" />
        )}
      </div>
    </Dialog>
  );
}

function Fact({ term, value, strong = false }: { term: string; value: string; strong?: boolean }) {
  return (
    <div className="flex justify-between gap-3">
      <dt className="text-ink-2">{term}</dt>
      <dd className={strong ? 'font-semibold tabular-nums' : 'tabular-nums'}>{value}</dd>
    </div>
  );
}
