import { HeldSection } from '../../app/HeldSection';
import type { CleanItemPreview, CleanItemResult, CleanReport, ItemOwner } from '../../../../src/shared/ipc';
import { useApi } from '../../lib/api';
import { resultStatusText } from '../../lib/clean';
import { itemTitle } from '../../lib/explain';
import { formatBytes, formatCount } from '../../lib/format';
import { groupByOwner } from '../../lib/groups';
import { leafOf } from '../../lib/paths';
import { CopyLine } from '../../ui/CopyLine';
import { InfoIcon, SuccessIcon } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { Skeleton } from '../../ui/Skeleton';
import { UsageBar } from '../../ui/UsageBar';
import type { DriveUse } from './CleanPlan';
import { refreshAfterClean } from './refresh';

/** The drive as the app read it before the clean and again afterwards. Both come from the backend. */
export interface DriveChange {
  before: DriveUse | null;
  /** Null until the drive has been read again. */
  after: DriveUse | null;
}

const removed = (item: CleanItemResult): number => item.deletedBytes + item.heldBytes;

function lockedText(item: CleanItemResult): string | null {
  if (item.locked === undefined || item.locked.length === 0) return null;
  const names = item.locked.slice(0, 3).map(leafOf);
  const rest = item.skippedLocked - names.length;
  return `In use: ${names.join(', ')}${rest > 0 ? ` and ${formatCount(rest)} more` : ''}`;
}

function DriveResult({ root, drive }: { root: string; drive: DriveChange }) {
  if (drive.before === null && drive.after === null) return null;
  return (
    <div className="flex flex-col gap-2">
      <dl className="flex gap-8">
        {drive.before === null ? null : (
          <div>
            <dt className="text-caption text-ink-2">Free on {root} before</dt>
            <dd className="text-body tabular-nums">{formatBytes(drive.before.freeBytes)}</dd>
          </div>
        )}
        <div>
          <dt className="text-caption text-ink-2">Free now</dt>
          <dd className="text-body font-semibold tabular-nums">
            {drive.after === null ? <Skeleton className="h-5 w-16" /> : formatBytes(drive.after.freeBytes)}
          </dd>
        </div>
      </dl>
      {drive.after === null ? null : (
        <UsageBar
          label={`Space used on ${root} now`}
          totalBytes={drive.after.totalBytes}
          legend={false}
          segments={[{ id: 'used', label: 'Used', bytes: drive.after.totalBytes - drive.after.freeBytes }]}
        />
      )}
    </div>
  );
}

export interface CleanSummaryProps {
  report: CleanReport;
  /** What was to be cleaned; the names come from here. */
  items: ReadonlyArray<CleanItemPreview>;
  drive: DriveChange;
  ownerOf: (path: string) => ItemOwner;
}

/** What was freed, what stayed and why, and the way back. */
export function CleanSummary({ report, items, drive, ownerOf }: CleanSummaryProps) {
  const api = useApi();
  const about = new Map(items.map((item) => [item.path, item.about]));
  const titleOf = (path: string): string => `${ownerOf(path).name}: ${itemTitle(path, about.get(path))}`;
  // Saying No to Windows, or pressing Stop, is a choice and not a problem.
  const declined = report.items.filter((item) => item.reason === 'admin-declined').length;
  const problems = report.items.filter(
    (item) =>
      (item.status === 'failed' || item.status === 'partial' || item.reason === 'managed') &&
      item.reason !== 'admin-declined' &&
      item.reason !== 'stopped',
  );
  const keptRecent = report.items.reduce((sum, item) => sum + (item.keptRecent ?? 0), 0);
  const notStarted = Math.max(items.length - report.items.length, 0);
  const groups = groupByOwner(
    report.items.filter((item) => removed(item) > 0),
    ownerOf,
    removed,
  );
  const commands = report.items.filter((item) => item.restoreCommand !== null);
  const onlyHeld = report.deletedBytes === 0 && report.heldBytes > 0;
  const StatusIcon = report.stopped === true ? InfoIcon : SuccessIcon;
  return (
    <div className="flex flex-col gap-5">
      <div role="status" className="flex items-center gap-3">
        <StatusIcon
          className={report.stopped === true ? 'size-8 shrink-0 text-accent' : 'size-8 shrink-0 text-safe'}
          aria-hidden="true"
        />
        <div>
          <p className="text-hero font-semibold tabular-nums">
            {formatBytes(onlyHeld ? report.heldBytes : report.deletedBytes)}
          </p>
          <p className="text-body text-ink-2">{onlyHeld ? 'moved aside' : 'freed'}</p>
        </div>
      </div>
      {report.stopped === true ? (
        <p className="text-body">
          You stopped the clean. What was deleted until then stays deleted
          {notStarted === 0
            ? '.'
            : `, and ${notStarted === 1 ? '1 item was' : `${formatCount(notStarted)} items were`} not touched.`}
        </p>
      ) : null}
      <DriveResult root={report.root} drive={drive} />
      {report.heldBytes > 0 && report.holdSessionId !== null ? (
        <HeldSection
          sessionId={report.holdSessionId}
          heldBytes={report.heldBytes}
          what="this clean"
          restoredNote={report.scope === 'duplicates' ? 'Search again to see them in Duplicate files.' : undefined}
          onEmptied={() => refreshAfterClean(api, report.root)}
        />
      ) : null}
      {problems.length > 0 ? (
        <section aria-label="Not fully cleaned" className="flex flex-col gap-2">
          <h3 className="text-body font-semibold">
            {problems.length === 1
              ? '1 item could not be fully cleaned'
              : `${formatCount(problems.length)} items could not be fully cleaned`}
          </h3>
          <ul className="max-h-48 overflow-y-auto rounded-overlay border border-border">
            {problems.map((item) => (
              <li
                key={`${item.ruleId}:${item.path}`}
                className="flex flex-col gap-0.5 border-b border-border px-3 py-2 last:border-b-0"
              >
                <span className="text-body">{titleOf(item.path)}</span>
                <span className="text-caption">{resultStatusText(item)}</span>
                {lockedText(item) === null ? null : (
                  <span className="text-caption break-all text-ink-2" title={item.locked?.join('\n')}>
                    {lockedText(item)}
                  </span>
                )}
                <span className="font-mono text-caption break-all text-ink-2">{item.path}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {declined > 0 ? (
        <Notice>
          {declined === 1 ? '1 item was' : `${formatCount(declined)} items were`} left alone, because administrator
          approval was not given. Nothing else is affected.
        </Notice>
      ) : null}
      {keptRecent > 0 ? (
        <p className="text-body text-ink-2">
          {keptRecent === 1
            ? '1 recent item was kept because it may still be in use.'
            : `${formatCount(keptRecent)} recent items were kept because they may still be in use.`}
        </p>
      ) : null}
      {groups.length > 0 ? (
        <section aria-label="What was removed" className="flex flex-col gap-2">
          <h3 className="text-body font-semibold">What was removed</h3>
          <ul className="max-h-[220px] overflow-y-auto rounded-overlay border border-border">
            {groups.map((group) => (
              <li
                key={group.owner.key}
                className="flex h-10 items-center gap-3 border-b border-border px-3 last:border-b-0"
              >
                <OwnerIcon owner={group.owner} />
                <span className="min-w-0 flex-1 truncate text-body">{group.owner.name}</span>
                <span className="shrink-0 text-body tabular-nums">
                  {formatBytes(group.items.reduce((sum, item) => sum + removed(item), 0))}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {commands.length > 0 ? (
        <section aria-label="Rebuild commands" className="flex flex-col gap-2">
          <h3 className="text-body font-semibold">Bring them back</h3>
          <ul className="max-h-40 overflow-y-auto rounded-overlay border border-border">
            {commands.map((item) => (
              <li
                key={`${item.ruleId}:${item.path}`}
                className="flex flex-col border-b border-border px-3 py-2 last:border-b-0"
              >
                <span className="font-mono text-caption break-all text-ink-2">{item.path}</span>
                <CopyLine text={item.restoreCommand!} label={`Copy the rebuild command for ${item.path}`} />
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
