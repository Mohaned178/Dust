import type { DuplicateProgress, DuplicateSearchResult } from '@dust/core';
import { useCallback, useEffect, useMemo } from 'react';
import { useDialogs } from '../../app/dialogs';
import { useNavStore } from '../../app/nav';
import { useApi } from '../../lib/api';
import { spareBytes, tickedCopies } from '../../lib/duplicates';
import { formatBytes, formatCount } from '../../lib/format';
import { useDuplicatesStore } from '../../stores/duplicates';
import type { SearchProblem } from '../../stores/duplicates';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { EmptyState, ErrorState } from '../../ui/EmptyState';
import { BackIcon, RefreshIcon } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { PageHeader } from '../../ui/PageHeader';
import { ProgressBar } from '../../ui/ProgressBar';
import { Skeleton } from '../../ui/Skeleton';
import { openCleanDialog } from '../cleanup/openClean';
import { CopyList } from './CopyList';

const POLL_MS = 300;

const PROBLEMS: Record<SearchProblem, { title: string; description: string }> = {
  busy: {
    title: 'Dust is busy',
    description: 'A scan, a clean or another search is running. Wait for it to finish, then try again.',
  },
  'invalid-root': { title: 'Dust cannot search this drive', description: 'Check that the drive is still connected.' },
  failed: { title: 'Dust could not look for duplicates', description: 'Nothing was deleted.' },
};

function Searching({
  progress,
  stopping,
  onStop,
}: {
  progress: DuplicateProgress;
  stopping: boolean;
  onStop: () => void;
}) {
  const comparing = progress.phase === 'comparing' && progress.totalBytes > 0;
  return (
    <Card className="flex flex-col gap-3 p-6">
      <ProgressBar
        label={comparing ? 'Comparing files' : 'Looking through your folders'}
        value={comparing ? progress.doneBytes / progress.totalBytes : null}
      />
      <p className="text-body tabular-nums">
        {comparing
          ? `Comparing ${formatBytes(progress.doneBytes)} of ${formatBytes(progress.totalBytes)}`
          : `Looking through your folders, ${formatCount(progress.files)} files so far`}
      </p>
      <p className="text-caption text-ink-2">This can take a few minutes. You can use other pages while it runs.</p>
      <Button className="self-start" disabled={stopping} onClick={onStop}>
        {stopping ? 'Stopping' : 'Stop'}
      </Button>
    </Card>
  );
}

function Results({ root, result }: { root: string; result: DuplicateSearchResult }) {
  const api = useApi();
  const dialogs = useDialogs();
  const selected = useDuplicatesStore((state) => state.selected);
  const { groups, files, skipped, stopped } = result;
  const free = useMemo(() => groups.reduce((sum, group) => sum + spareBytes(group), 0), [groups]);
  const chosen = useMemo(() => tickedCopies(groups, selected), [groups, selected]);
  const onSet = useCallback((path: string, on: boolean) => useDuplicatesStore.getState().setCopy(path, on), []);
  const onReveal = useCallback((path: string) => void api.revealPath(path).catch(() => {}), [api]);
  const count = chosen.paths.length;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {stopped ? <Notice>You stopped the search, so there can be more copies.</Notice> : null}
      {skipped > 0 ? (
        <p className="text-caption text-ink-2">
          {skipped === 1 ? '1 file' : `${formatCount(skipped)} files`} could not be read, so{' '}
          {skipped === 1 ? 'it was' : 'they were'} not compared.
        </p>
      ) : null}
      {groups.length === 0 ? (
        <Card>
          <EmptyState
            title={files === 0 && !stopped ? 'Nothing to compare' : 'No duplicates found'}
            description={
              files === 0 && !stopped
                ? `Dust found no personal files of 10 MB or more on ${root}. Games, programs and projects are left out, because they need their own copies.`
                : `Dust compared your files of 10 MB or more on ${root} (${formatCount(files)}). Games, programs and projects are left out.`
            }
          />
        </Card>
      ) : (
        <>
          <div className="flex flex-wrap items-end gap-3">
            <div className="mr-auto min-w-0">
              <h2 className="text-subtitle">
                {formatBytes(free)} would come free if only one copy of each file stayed
              </h2>
              <p className="text-caption text-ink-2">
                {formatCount(groups.length)} {groups.length === 1 ? 'group' : 'groups'} of identical files. Tick the
                copies to delete.
              </p>
            </div>
            <Button onClick={() => useDuplicatesStore.getState().selectAllButNewest()}>
              Select all but the newest
            </Button>
            <Button
              variant="subtle"
              disabled={count === 0}
              onClick={() => useDuplicatesStore.getState().clearSelection()}
            >
              Clear
            </Button>
          </div>
          <Card className="flex min-h-64 flex-1 flex-col overflow-hidden">
            <CopyList groups={groups} selected={selected} onSet={onSet} onReveal={onReveal} />
          </Card>
          <div className="flex shrink-0 items-center justify-between gap-4 pb-3">
            <p className="text-body" aria-live="polite">
              {count === 0 ? (
                'Nothing selected'
              ) : (
                <>
                  {formatCount(count)} {count === 1 ? 'copy' : 'copies'},{' '}
                  <span className="font-semibold tabular-nums">{formatBytes(chosen.bytes)}</span> selected
                </>
              )}
            </p>
            <Button
              variant="primary"
              size="lg"
              disabled={count === 0}
              onClick={() =>
                openCleanDialog(dialogs, {
                  title: 'Delete duplicate files',
                  request: { scope: 'duplicates', root, paths: chosen.paths },
                })
              }
            >
              Review and clean
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

export function DuplicatesView({ root }: { root: string }) {
  const api = useApi();
  const storeRoot = useDuplicatesStore((state) => state.root);
  const result = useDuplicatesStore((state) => state.result);
  const running = useDuplicatesStore((state) => state.running);
  const problem = useDuplicatesStore((state) => state.problem);
  const loaded = useDuplicatesStore((state) => state.loaded);
  const stopping = useDuplicatesStore((state) => state.stopping);
  const current = storeRoot === root;
  const isRunning = running !== null;

  useEffect(() => {
    void useDuplicatesStore.getState().load(api, root);
  }, [api, root]);

  // Effects stop while the page is hidden, so nothing is polled out of sight.
  useEffect(() => {
    if (!isRunning) return;
    let timer: ReturnType<typeof setTimeout>;
    let active = true;
    const tick = () => {
      timer = setTimeout(() => {
        void useDuplicatesStore
          .getState()
          .load(api, root)
          .then(() => active && tick());
      }, POLL_MS);
    };
    tick();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [api, root, isRunning]);

  const search = () => void useDuplicatesStore.getState().search(api, root);
  const found = current && running === null && problem === null ? result : null;

  let body;
  if (current && running !== null) {
    body = (
      <Searching
        progress={running.progress}
        stopping={stopping}
        onStop={() => useDuplicatesStore.getState().stop(api)}
      />
    );
  } else if (current && problem !== null) {
    body = (
      <Card>
        <ErrorState {...PROBLEMS[problem]} onRetry={search} />
      </Card>
    );
  } else if (found !== null) {
    body = <Results root={root} result={found} />;
  } else if (current && loaded) {
    body = (
      <Card>
        <EmptyState
          title="Find files you have twice"
          description={`Dust reads your personal folders and the large files on ${root}, and compares files of 10 MB or more. Nothing is deleted until you confirm, and synced folders such as OneDrive are left out.`}
          action={
            <Button variant="primary" size="lg" onClick={search}>
              Find duplicates
            </Button>
          }
        />
      </Card>
    );
  } else {
    body = (
      <Card className="flex flex-col gap-4 p-4" aria-busy="true">
        <Skeleton className="h-12 w-full" />
        <Skeleton className="h-12 w-full" />
      </Card>
    );
  }

  return (
    <div data-fill={found !== null && found.groups.length > 0 ? 'true' : undefined} className="flex h-full flex-col">
      <PageHeader
        title="Duplicate files"
        subtitle={current && running !== null ? running.root : root}
        actions={
          <>
            <Button
              icon={<BackIcon className="size-4" aria-hidden="true" />}
              onClick={() => useNavStore.getState().navigate('cleanup', { view: 'results', root })}
            >
              Clean up
            </Button>
            {found !== null ? (
              <Button icon={<RefreshIcon className="size-4" aria-hidden="true" />} onClick={search}>
                Search again
              </Button>
            ) : null}
          </>
        }
      />
      {body}
    </div>
  );
}
