import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { CleanPreview, CleanPreviewRequest, CleanReport, ItemOwner } from '../../../../src/shared/ipc';
import { useApi } from '../../lib/api';
import {
  acknowledgementLabel,
  acknowledgementPaths,
  cleanErrorMessage,
  needsAcknowledgement,
  newCleanId,
} from '../../lib/clean';
import { formatBytes, formatCount } from '../../lib/format';
import { useCleanStore } from '../../stores/clean';
import { useCleanupStore } from '../../stores/cleanup';
import { useDashboardStore } from '../../stores/dashboard';
import { useDevStore } from '../../stores/dev';
import { refreshHolding, useHoldingStore } from '../../stores/holding';
import { fallbackOwner, useOwnersStore } from '../../stores/owners';
import { useScanStore } from '../../stores/scan';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { Dialog } from '../../ui/Dialog';
import { Notice } from '../../ui/Notice';
import { ProgressBar } from '../../ui/ProgressBar';
import { CleanPlan } from './CleanPlan';
import type { DriveUse } from './CleanPlan';
import { CleanProgress } from './CleanProgress';
import { CleanSummary } from './CleanSummary';
import type { DriveChange } from './CleanSummary';
import { refreshAfterClean } from './refresh';

export interface CleanDialogProps {
  open: boolean;
  onClose: () => void;
  /** What to clean: `quick`, or the exact paths the user chose. */
  request: CleanPreviewRequest;
  title: string;
  /** A line under the total that says what the plan covers (Quick clean). */
  scopeNote?: string;
}

/** Copies are the user's own files, so no program is named for them. */
const DUPLICATES: ItemOwner = { key: 'duplicates', name: 'Duplicate files', kind: 'folder', within: '' };

type Step =
  | { kind: 'planning' }
  | { kind: 'plan'; preview: CleanPreview }
  | { kind: 'deleting'; preview: CleanPreview; cleanId: string; startedAt: number }
  | { kind: 'done'; preview: CleanPreview; report: CleanReport; drive: DriveChange }
  | { kind: 'failed'; message: string };

function driveUse(root: string): DriveUse | null {
  const volume = useDashboardStore
    .getState()
    .dashboard.data?.volumes.find((candidate) => candidate.root.toLowerCase() === root.toLowerCase());
  if (volume === undefined || volume.totalBytes === null || volume.freeBytes === null) return null;
  return { freeBytes: volume.freeBytes, totalBytes: volume.totalBytes };
}

/**
 * One dialog for the whole clean: build the plan, review it, delete, summarise. The confirm button always names
 * the amount, and nothing is deleted until it is pressed.
 */
export function CleanDialog({ open, onClose, request, title, scopeNote }: CleanDialogProps) {
  const api = useApi();
  const [step, setStep] = useState<Step>({ kind: 'planning' });
  const [attempt, setAttempt] = useState(0);
  const [acknowledged, setAcknowledged] = useState(false);
  const [adminChosen, setAdminChosen] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const owners = useOwnersStore((state) => state.owners);
  const copies = request.scope === 'duplicates';
  const ownerOf = useCallback(
    (path: string) => (copies ? DUPLICATES : (owners.get(path) ?? fallbackOwner(path))),
    [copies, owners],
  );
  // The first control of every step is the safe choice (Cancel, Done, Close); focus goes there as the step changes.
  const safeRef = useRef<HTMLButtonElement>(null);
  const mounted = useRef(true);
  const startedAttempt = useRef(-1);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Only the latest request counts, and a repeat effect run (StrictMode) must not start a second quick scan.
  useEffect(() => {
    if (startedAttempt.current === attempt) return;
    startedAttempt.current = attempt;
    setStep({ kind: 'planning' });
    setAcknowledged(false);
    setAdminChosen(new Set());
    setProblem(null);
    api.previewClean(request).then(
      async (result) => {
        // The plan is grouped by program, so it waits for the names and does not regroup in front of the user.
        if (result.ok) {
          const paths = result.preview.items.map((item) => item.path);
          await useOwnersStore.getState().load(api, paths);
        }
        if (!mounted.current || startedAttempt.current !== attempt) return;
        setStep(
          result.ok
            ? { kind: 'plan', preview: result.preview }
            : { kind: 'failed', message: cleanErrorMessage(result) },
        );
      },
      () => {
        if (!mounted.current || startedAttempt.current !== attempt) return;
        setStep({ kind: 'failed', message: 'Dust could not build the plan. Nothing was deleted.' });
      },
    );
  }, [api, request, attempt]);

  useEffect(() => {
    safeRef.current?.focus();
  }, [step.kind]);

  // The retention period, for the "kept until" lines.
  useEffect(() => {
    void refreshHolding(api);
  }, [api]);
  const retentionDays = useHoldingStore((state) => state.state?.retentionDays ?? null);

  const quickProgress = useScanStore((state) => state.quickProgress);
  const cleanRun = useCleanStore((state) => (step.kind === 'deleting' ? state.runs[step.cleanId] : undefined));

  const close = () => {
    // A quick clean is still scanning if it has no plan yet; leaving must stop that scan.
    if (step.kind === 'planning' && request.scope === 'quick') void api.cancelScan().catch(() => {});
    onClose();
  };

  /** Everything that will be cleaned: all ordinary items, and the ticked ones that need an administrator. */
  const preview = 'preview' in step ? step.preview : null;
  const selected = useMemo(
    () => (preview?.items ?? []).filter((item) => !item.adminRequired || adminChosen.has(item.path)),
    [preview, adminChosen],
  );

  const stop = (cleanId: string) => {
    setStopping(true);
    void api.stopClean(cleanId).catch(() => setStopping(false));
  };

  const confirm = async (preview: CleanPreview) => {
    const cleanId = newCleanId();
    const before = driveUse(preview.root);
    setProblem(null);
    setStopping(false);
    setStep({ kind: 'deleting', preview, cleanId, startedAt: Date.now() });
    try {
      const result = await api.executeClean({
        cleanId,
        planId: preview.planId,
        acknowledge: acknowledgementPaths(selected),
        adminPaths: [...adminChosen],
      });
      if (!mounted.current) return;
      if (!result.ok) {
        setProblem(cleanErrorMessage(result));
        setStep({ kind: 'plan', preview });
        return;
      }
      const { report } = result;
      useCleanupStore.getState().resetSelection();
      useDevStore.getState().resetSelection();
      setStep({ kind: 'done', preview, report, drive: { before, after: null } });
      // The "now" figure is read from the backend again, never worked out from the amount freed.
      await refreshAfterClean(api, report.root);
      if (!mounted.current) return;
      const after = driveUse(report.root);
      setStep((current) => (current.kind === 'done' ? { ...current, drive: { ...current.drive, after } } : current));
    } catch {
      if (!mounted.current) return;
      setProblem(
        'Dust could not finish the cleanup. Some items may already be gone, so scan again to see what is left.',
      );
      setStep({ kind: 'plan', preview });
    }
  };

  let body: ReactNode;
  let footer: ReactNode;
  let description: string | undefined;

  switch (step.kind) {
    case 'planning':
      description = 'Dust is working out exactly what would be deleted. Nothing is deleted yet.';
      body = (
        <div role="status" className="flex flex-col gap-3 pb-2">
          {scopeNote ? <p className="text-body text-ink-2">{scopeNote}</p> : null}
          <ProgressBar label="Preparing the plan" />
          {request.scope === 'quick' && quickProgress !== null ? (
            <p className="truncate font-mono text-caption text-ink-2" title={quickProgress.currentPath}>
              {formatCount(quickProgress.filesScanned)} files checked · {quickProgress.currentPath}
            </p>
          ) : null}
        </div>
      );
      footer = (
        <Button ref={safeRef} variant="secondary" onClick={close}>
          Cancel
        </Button>
      );
      break;
    case 'plan': {
      const bytes = selected.reduce((sum, item) => sum + item.bytes, 0);
      const needsAck = needsAcknowledgement(selected);
      description = scopeNote;
      body = (
        <div className="flex flex-col gap-5">
          <CleanPlan
            preview={step.preview}
            selected={selected}
            drive={driveUse(step.preview.root)}
            retentionDays={retentionDays}
            adminChosen={adminChosen}
            onAdminChosen={(next) => {
              setAdminChosen(next);
              // The confirmation was for what was ticked at that moment.
              setAcknowledged(false);
            }}
            ownerOf={ownerOf}
          />
          {problem !== null ? <Notice variant="warning">{problem}</Notice> : null}
        </div>
      );
      footer = (
        <>
          {/* Beside the button it unlocks, so it is in view however long the plan is. */}
          {needsAck ? (
            <Checkbox
              checked={acknowledged}
              onCheckedChange={setAcknowledged}
              label={acknowledgementLabel(selected)}
              className="mr-auto"
            />
          ) : null}
          <Button ref={safeRef} variant="secondary" onClick={close}>
            Cancel
          </Button>
          <Button
            variant="danger"
            disabled={selected.length === 0 || (needsAck && !acknowledged)}
            onClick={() => void confirm(step.preview)}
          >
            {/* The size of some shared items is only known to an administrator. */}
            Delete{' '}
            {bytes > 0 || selected.length === 0
              ? formatBytes(bytes)
              : `${formatCount(selected.length)} ${selected.length === 1 ? 'item' : 'items'}`}
          </Button>
        </>
      );
      break;
    }
    case 'deleting': {
      const done = cleanRun?.items.length ?? 0;
      // Items for the administrator step come last, so this is all that is left once the others are done.
      const waiting = adminChosen.size > 0 && done >= selected.length - adminChosen.size && done < selected.length;
      const { cleanId } = step;
      description = 'You can minimise Dust. The taskbar shows how far it is.';
      body = (
        <CleanProgress
          items={selected}
          run={cleanRun}
          startedAt={step.startedAt}
          waiting={waiting}
          adminCount={adminChosen.size}
          ownerOf={ownerOf}
        />
      );
      footer = (
        <Button ref={safeRef} variant="secondary" disabled={stopping || waiting} onClick={() => stop(cleanId)}>
          {stopping ? 'Stopping' : 'Stop'}
        </Button>
      );
      break;
    }
    case 'done':
      body = <CleanSummary report={step.report} items={selected} drive={step.drive} ownerOf={ownerOf} />;
      footer = (
        <Button ref={safeRef} variant="primary" onClick={onClose}>
          Done
        </Button>
      );
      break;
    case 'failed':
      body = <Notice variant="warning">{step.message}</Notice>;
      footer = (
        <>
          <Button ref={safeRef} variant="secondary" onClick={close}>
            Close
          </Button>
          <Button variant="primary" onClick={() => setAttempt((count) => count + 1)}>
            Try again
          </Button>
        </>
      );
      break;
  }

  const finished = step.kind === 'done' && step.report.stopped === true ? 'Cleanup stopped' : 'Cleanup finished';
  const heading = step.kind === 'done' ? finished : step.kind === 'deleting' ? 'Deleting' : title;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => !next && close()}
      title={heading}
      description={description}
      dismissible={step.kind !== 'deleting'}
      initialFocus={safeRef}
      footer={footer}
      className="max-w-2xl"
    >
      {body}
    </Dialog>
  );
}
