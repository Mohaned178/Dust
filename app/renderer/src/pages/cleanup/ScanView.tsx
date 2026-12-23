import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { FoundPayload, ScanArea } from '../../../../src/shared/ipc';
import { useNavStore } from '../../app/nav';
import { useStartScan } from '../../app/useStartScan';
import { useApi } from '../../lib/api';
import { cn } from '../../lib/cn';
import { itemTitle } from '../../lib/explain';
import { formatBytes, formatClock, formatCount } from '../../lib/format';
import { middleTruncate } from '../../lib/paths';
import { useNow } from '../../lib/useNow';
import { useCleanupStore } from '../../stores/cleanup';
import { useScanStore } from '../../stores/scan';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { ErrorState } from '../../ui/EmptyState';
import { DriveIcon } from '../../ui/icons';
import { PageHeader } from '../../ui/PageHeader';
import { ProgressBar } from '../../ui/ProgressBar';
import { StepIcon } from '../../ui/StepIcon';
import type { StepState } from '../../ui/StepIcon';
import { refreshAfterClean } from './refresh';

/** The folders every Windows drive has. Each keeps its place and colour, so the bar grows without jumping around. */
const DRIVE_FOLDERS = [
  { name: 'Windows', color: 'bg-chart-1' },
  { name: 'Program Files', color: 'bg-chart-2' },
  { name: 'Program Files (x86)', color: 'bg-chart-3' },
  { name: 'ProgramData', color: 'bg-chart-4' },
  { name: 'Users', color: 'bg-chart-5' },
] as const;

/** The used space of the drive, filling up folder by folder as it is read. */
function DriveBar({
  bytes,
  usedBytes,
  areas,
  checking,
  label,
}: {
  bytes: number;
  usedBytes: number | null;
  areas: ReadonlyArray<ScanArea>;
  checking: boolean;
  label: string;
}) {
  const known = DRIVE_FOLDERS.map(({ name, color }) => ({
    name: name as string,
    color: color as string,
    bytes: areas.find((area) => area.name.toLowerCase() === name.toLowerCase())?.bytes ?? 0,
  }));
  const rest = Math.max(bytes - known.reduce((sum, part) => sum + part.bytes, 0), 0);
  // Some ways of reading a drive only know its folders at the end. Until then there is one plain bar.
  const byFolder = known.some((part) => part.bytes > 0);
  const parts = byFolder
    ? [...known, { name: 'Everything else', color: 'bg-border-strong', bytes: rest }]
    : [{ name: 'Read', color: 'bg-accent', bytes: rest }];
  const read = parts.reduce((sum, part) => sum + part.bytes, 0);
  if (usedBytes === null || usedBytes <= 0) return <ProgressBar label={label} />;
  // What was read follows the used space closely; hold below the end until reading is really over.
  const full = checking ? Math.max(read, 1) : Math.max(usedBytes, read / 0.99);
  return (
    <div className="flex flex-col gap-3">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round((read / full) * 100)}
        className="flex h-4 overflow-hidden rounded-control bg-surface-pressed"
      >
        {parts.map((part) => (
          <span
            key={part.name}
            className={cn('h-full', part.color)}
            style={{ width: `${(part.bytes / full) * 100}%` }}
          />
        ))}
      </div>
      <ul aria-label="Read so far, by folder" className="grid min-h-9 grid-cols-3 gap-x-6 gap-y-1">
        {(byFolder ? parts : []).map((part) => (
          <li key={part.name} className="flex items-center gap-2 text-caption">
            <span className={cn('size-2 shrink-0 rounded-[2px]', part.color)} aria-hidden="true" />
            <span className="min-w-0 flex-1 truncate">{part.name}</span>
            <span className="text-ink-2 tabular-nums">{formatBytes(part.bytes)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function Stage({ state, title, children }: { state: StepState; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3">
      <StepIcon state={state} />
      <div className="min-w-0">
        <p className={cn('text-body', state === 'active' && 'font-semibold', state === 'waiting' && 'text-ink-2')}>
          {title}
        </p>
        <p className="text-caption text-ink-2 tabular-nums">{children}</p>
      </div>
    </li>
  );
}

/** What has been recognised, newest first, in the words the results use. */
function Found({ found }: { found: FoundPayload | null }) {
  return (
    <Card className="flex min-h-[300px] flex-col overflow-hidden">
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-border px-4">
        <h2 className="text-body font-semibold">Found so far</h2>
        <span className="text-body font-semibold tabular-nums">{formatBytes(found?.bytes ?? 0)}</span>
      </div>
      {found === null ? (
        <p className="m-auto max-w-xs p-6 text-center text-caption text-ink-2">
          Items are listed here once the drive has been read. Dust only looks; nothing is deleted.
        </p>
      ) : (
        <ul aria-label="Latest items found">
          {found.latest.map((item) => {
            const title = itemTitle(item.path, item.kind === null ? undefined : { kind: item.kind });
            return (
              <li key={item.path} className="flex h-11 items-center gap-3 border-b border-border px-4 last:border-b-0">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body leading-[18px]">{item.owner}</span>
                  <span className="block truncate text-caption leading-[14px] text-ink-2" title={item.path}>
                    {title === item.owner ? item.path : title}
                  </span>
                </span>
                {item.grade === 'review' ? <span className="text-caption text-review">Take a look first</span> : null}
                <span className="w-16 shrink-0 text-right text-body tabular-nums">{formatBytes(item.bytes)}</span>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}

export interface ScanViewProps {
  root: string;
  runId: string;
  /** Used space on the drive: how much there is to read. */
  usedBytes: number | null;
}

export function ScanView({ root, runId, usedBytes }: ScanViewProps) {
  const api = useApi();
  const navigate = useNavStore((state) => state.navigate);
  const run = useScanStore((state) => state.runs[runId]);
  const scan = useStartScan();
  const [cancelling, setCancelling] = useState(false);
  const [cancelFailed, setCancelFailed] = useState(false);
  const outcome = run?.outcome ?? null;
  const now = useNow(outcome === null);

  // The run's first event can trail the navigation by a moment. If it never arrives (an old link, a run dropped
  // from the store), show the results instead of waiting forever.
  const missing = run === undefined;
  useEffect(() => {
    if (!missing) return;
    const timer = setTimeout(() => navigate('cleanup', { view: 'results', root }), 3000);
    return () => clearTimeout(timer);
  }, [missing, navigate, root]);

  // A finished scan goes straight to its results. The lists are read again first, so the page never shows the
  // previous scan as if it were this one.
  const finished = outcome?.type === 'finished';
  useEffect(() => {
    if (!finished) return;
    let active = true;
    useCleanupStore.getState().resetSelection();
    void refreshAfterClean(api, root).finally(() => {
      if (active) navigate('cleanup', { view: 'results', root });
    });
    return () => {
      active = false;
    };
  }, [api, finished, navigate, root]);

  if (outcome?.type === 'failed') {
    return (
      <>
        <PageHeader title="Clean up" />
        <Card>
          <ErrorState
            title="The scan did not finish"
            description={
              outcome.reason === 'unreadable'
                ? `Dust could not read ${root.replace(/\\$/, '')}. Nothing was changed.`
                : outcome.message
            }
            onRetry={() => void scan.start({ root, usedBytes })}
          />
        </Card>
      </>
    );
  }

  const progress = run?.progress ?? null;
  const found = run?.found ?? null;
  const saving = finished || run?.finalizeStep === 'rows' || run?.finalizeStep === 'snapshot';
  const checking = saving || run?.finalizing === true;
  const stage = saving ? 'Preparing the results' : checking ? 'Identifying what can go' : `Reading ${root}`;
  const path = progress?.currentPath ?? '';

  const cancel = () => {
    setCancelling(true);
    setCancelFailed(false);
    void api.cancelScan().catch(() => {
      setCancelling(false);
      setCancelFailed(true);
    });
  };

  return (
    <div data-fill="true" className="flex h-full flex-col overflow-y-auto pb-6">
      <PageHeader
        title="Clean up"
        subtitle={`Scanning ${root}`}
        actions={
          <Button variant="secondary" onClick={cancel} disabled={cancelling || checking}>
            {cancelling ? 'Stopping' : 'Cancel'}
          </Button>
        }
      />
      <div className="flex flex-col gap-4">
        {cancelFailed ? <p className="text-body text-danger">Dust could not stop the scan. Try again.</p> : null}
        <Card className="flex flex-col gap-4 p-5">
          <div className="flex items-center gap-3">
            <DriveIcon className="size-8 shrink-0 text-accent" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="text-subtitle" role="status">
                {stage}
              </p>
              <p className="text-caption text-ink-2 tabular-nums">
                {formatBytes(progress?.bytesSeen ?? 0)}
                {usedBytes === null || checking ? ' read' : ` of ${formatBytes(usedBytes)} read`}
              </p>
            </div>
            <p className="shrink-0 text-subtitle tabular-nums">
              <span className="sr-only">Time so far </span>
              {formatClock(run?.startedAt != null ? now - run.startedAt : 0)}
            </p>
          </div>
          <DriveBar
            bytes={progress?.bytesSeen ?? 0}
            usedBytes={usedBytes}
            areas={progress?.areas ?? []}
            checking={checking}
            label={`Reading ${root}`}
          />
          <p className="truncate font-mono text-caption text-ink-2" title={path} aria-hidden="true">
            {checking ? 'Reading is finished' : path === '' ? 'Starting' : middleTruncate(path)}
          </p>
        </Card>
        <div className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)] items-start gap-4">
          <Card className="p-5">
            <ol aria-label="Steps of the scan" className="flex flex-col gap-5">
              <Stage state={checking ? 'done' : 'active'} title="Read the drive">
                {formatCount(progress?.filesScanned ?? 0)} files in {formatCount(progress?.dirsCompleted ?? 0)} folders
              </Stage>
              <Stage state={saving ? 'done' : checking ? 'active' : 'waiting'} title="Identify what can go">
                {found === null
                  ? 'Caches, temporary files, logs and crash dumps, by their format and place'
                  : `${formatCount(found.items)} ${found.items === 1 ? 'item' : 'items'}, ${formatBytes(found.bytes)}`}
              </Stage>
              <Stage state={saving ? 'active' : 'waiting'} title="Prepare the results">
                Sorts the items and saves them for next time
              </Stage>
            </ol>
          </Card>
          <Found found={found} />
        </div>
      </div>
    </div>
  );
}
