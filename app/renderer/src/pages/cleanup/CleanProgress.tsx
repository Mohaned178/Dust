import { useEffect, useMemo, useRef } from 'react';
import type { CleanItemPreview, CleanItemResult, ItemOwner } from '../../../../src/shared/ipc';
import { cleanFraction, cleanedBytes } from '../../lib/clean';
import { cn } from '../../lib/cn';
import { itemTitle } from '../../lib/explain';
import { formatBytes, formatClock, formatCount } from '../../lib/format';
import { groupByOwner } from '../../lib/groups';
import type { OwnedItems } from '../../lib/groups';
import { middleTruncate } from '../../lib/paths';
import { useNow } from '../../lib/useNow';
import type { CleanRun } from '../../stores/clean';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { ProgressBar } from '../../ui/ProgressBar';
import { StepIcon } from '../../ui/StepIcon';
import type { StepState } from '../../ui/StepIcon';

function stateOf(
  group: OwnedItems<CleanItemPreview>,
  results: ReadonlyMap<string, CleanItemResult>,
  current: string | undefined,
): StepState {
  const done = group.items.flatMap((item) => results.get(item.path) ?? []);
  if (done.length === group.items.length) {
    return done.some((item) => item.status === 'partial' || item.status === 'failed') ? 'partial' : 'done';
  }
  // A program can have items in several places of the plan, so one that is begun can be waiting again.
  return group.items.some((item) => item.path === current) ? 'active' : 'waiting';
}

export interface CleanProgressProps {
  items: ReadonlyArray<CleanItemPreview>;
  run: CleanRun | undefined;
  startedAt: number;
  /** Everything else is done and Windows is asking for approval, or the administrator step is running. */
  waiting: boolean;
  adminCount: number;
  ownerOf: (path: string) => ItemOwner;
}

/** The clean while it runs: how far it is, which file it is at, and what is done for each program. */
export function CleanProgress({ items, run, startedAt, waiting, adminCount, ownerOf }: CleanProgressProps) {
  const now = useNow(true);
  // In the order of the plan, which is the order they are cleaned in.
  const groups = useMemo(() => groupByOwner(items, ownerOf), [items, ownerOf]);
  const results = useMemo(() => new Map((run?.items ?? []).map((item) => [item.path, item])), [run?.items]);
  const progress = run?.progress ?? null;
  const planned = items.reduce((sum, item) => sum + item.bytes, 0);
  const cleaned = Math.min(cleanedBytes(items, run?.items ?? [], progress), planned);
  const fraction = cleanFraction(items, run?.items ?? [], progress);
  const current = progress === null || waiting ? undefined : items.find((item) => item.path === progress.itemPath);

  const list = useRef<HTMLUListElement>(null);
  const currentKey = current === undefined ? undefined : ownerOf(current.path).key;
  useEffect(() => {
    if (currentKey === undefined) return;
    list.current?.querySelector('[data-state="active"]')?.scrollIntoView?.({ block: 'nearest' });
  }, [currentKey]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-2">
        <div className="flex items-end justify-between gap-4">
          <p className="text-body text-ink-2">
            <span className="text-title font-semibold text-ink tabular-nums">{formatBytes(cleaned)}</span> of{' '}
            {formatBytes(planned)}
          </p>
          <p className="text-subtitle tabular-nums">{waiting ? '' : `${Math.floor(fraction * 100)}%`}</p>
        </div>
        <ProgressBar value={waiting ? null : fraction} label="Deleting" className="h-1.5" />
        <p className="text-body" role="status">
          {waiting
            ? `Windows asks for your approval to clean the last ${adminCount === 1 ? 'item' : `${formatCount(adminCount)} items`}. This can take a few minutes after that.`
            : current === undefined
              ? 'Starting'
              : `${ownerOf(current.path).name}: ${itemTitle(current.path, current.about)}`}
        </p>
        <p className="truncate font-mono text-caption text-ink-2" title={progress?.currentPath} aria-hidden="true">
          {waiting || progress === null ? '\u00a0' : middleTruncate(progress.currentPath, 84)}
        </p>
      </div>
      <ul
        ref={list}
        tabIndex={0}
        aria-label="Progress by program"
        className="max-h-[264px] overflow-y-auto rounded-overlay border border-border"
      >
        {groups.map((group) => {
          const state = stateOf(group, results, current?.path);
          const done = state === 'done' || state === 'partial';
          return (
            <li
              key={group.owner.key}
              data-state={state}
              className="flex h-11 items-center gap-3 border-b border-border px-3 last:border-b-0"
            >
              <StepIcon state={state} />
              <OwnerIcon owner={group.owner} />
              <span className={cn('min-w-0 flex-1 truncate text-body', state === 'active' && 'font-semibold')}>
                {group.owner.name}
              </span>
              <span className={cn('shrink-0 text-body tabular-nums', !done && 'text-ink-2')}>
                {formatBytes(group.items.reduce((sum, item) => sum + item.bytes, 0))}
              </span>
            </li>
          );
        })}
      </ul>
      <p className="text-caption text-ink-2 tabular-nums">
        {formatCount(progress?.files ?? 0)} files deleted · {formatCount(results.size)} of {formatCount(items.length)}{' '}
        {items.length === 1 ? 'item' : 'items'} done · {formatClock(now - startedAt)}
      </p>
    </div>
  );
}
