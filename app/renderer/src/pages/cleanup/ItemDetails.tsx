import type { InspectCheck, InspectFormat } from '@dust/core';
import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import type { ItemInspection, ItemOwner } from '../../../../src/shared/ipc';
import { useApi } from '../../lib/api';
import { cn } from '../../lib/cn';
import { CONTENT_NAMES, canUndo, checkText, crashCause, explain, isBuildFolder, itemTitle } from '../../lib/explain';
import { formatBytes, formatCount, formatDate } from '../../lib/format';
import { changedMs } from '../../lib/groups';
import type { OfferedRow } from '../../lib/selection';
import { useHoldingStore } from '../../stores/holding';
import { GradePill } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { IconButton } from '../../ui/IconButton';
import { CheckIcon, CopyIcon, DismissIcon, InfoIcon } from '../../ui/icons';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { Skeleton } from '../../ui/Skeleton';

type Look = { path: string; state: 'done'; inspection: ItemInspection } | { path: string; state: 'failed' };

/** Reads the item from the disk when it is opened, so what is shown is what is there now. */
function useInspection(root: string, path: string): Look | null {
  const api = useApi();
  const [look, setLook] = useState<Look | null>(null);
  useEffect(() => {
    let active = true;
    api.inspectItem(root, path).then(
      (result) => {
        if (active)
          setLook(result.ok ? { path, state: 'done', inspection: result.inspection } : { path, state: 'failed' });
      },
      () => {
        if (active) setLook({ path, state: 'failed' });
      },
    );
    return () => {
      active = false;
    };
  }, [api, root, path]);
  return look?.path === path ? look : null;
}

function Part({ title, note, children }: { title: string; note?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2 border-t border-border px-4 py-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 className="text-body font-semibold">{title}</h3>
        {note ? <span className="text-caption text-ink-2">{note}</span> : null}
      </div>
      {children}
    </section>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="flex justify-between gap-4 text-caption">
      <dt className="shrink-0 text-ink-2">{name}</dt>
      <dd className="min-w-0 text-right break-words tabular-nums">{children}</dd>
    </div>
  );
}

/** Up to a few named things, each with a line of facts and a size or date at the end. */
function Lines({
  label,
  lines,
  rest,
}: {
  label: string;
  lines: Array<{ key: string; name: string; note?: string; end: string }>;
  rest?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-caption text-ink-2">{label}</h4>
      <ul className="flex flex-col gap-1.5">
        {lines.map((line) => (
          <li key={line.key} className="flex items-baseline justify-between gap-3 text-caption">
            <span className="min-w-0">
              <span className="block truncate" title={line.name}>
                {line.name}
              </span>
              {line.note ? (
                <span className="block truncate text-ink-2" title={line.note}>
                  {line.note}
                </span>
              ) : null}
            </span>
            <span className="shrink-0 tabular-nums">{line.end}</span>
          </li>
        ))}
      </ul>
      {rest ? <p className="text-caption text-ink-2">{rest}</p> : null}
    </div>
  );
}

const more = (total: number, shown: number): string | undefined =>
  total > shown ? `And ${formatCount(total - shown)} more` : undefined;

function FormatFacts({ format }: { format: InspectFormat }) {
  switch (format.kind) {
    case 'web-cache':
      return (
        <>
          <Fact name="Format">
            {format.engine === 'firefox' ? 'Firefox cache' : 'Chromium cache'}
            {format.version === undefined ? '' : `, version ${format.version}`}
          </Fact>
          <Fact name="Saved responses">{formatCount(format.entries)}</Fact>
          {format.createdMs === undefined ? null : <Fact name="Cache created">{formatDate(format.createdMs)}</Fact>}
        </>
      );
    case 'installer':
      return (
        <>
          <Fact name="File">{format.file}</Fact>
          {format.product === null ? null : <Fact name="Installs">{format.product}</Fact>}
          {format.version === null ? null : <Fact name="Version">{format.version}</Fact>}
          {format.company === null ? null : <Fact name="Publisher">{format.company}</Fact>}
        </>
      );
    case 'packages':
      return (
        <>
          <Fact name="Packages">{formatCount(format.count)}</Fact>
          <Fact name="Project">{format.project}</Fact>
          <Fact name="Package list">{format.lockfile ?? 'None found'}</Fact>
        </>
      );
    case 'deleted':
      return format.orphans === 0 ? null : (
        <Fact name="Records only">
          {formatCount(format.orphans)}, {format.orphans === 1 ? 'its file is' : 'their files are'} already gone
        </Fact>
      );
    default:
      return null;
  }
}

function FormatLines({ format }: { format: InspectFormat }) {
  switch (format.kind) {
    case 'crashes':
      return format.crashes.length === 0 ? null : (
        <Lines
          label="Crashes"
          lines={format.crashes.map((crash) => ({
            key: crash.file,
            name: crash.program ?? crash.file,
            note: crashCause(crash.code) ?? undefined,
            end: crash.atMs === null ? '' : formatDate(crash.atMs),
          }))}
          rest={more(format.total, format.crashes.length)}
        />
      );
    case 'reports':
      return format.reports.length === 0 ? null : (
        <Lines
          label="Reports"
          lines={format.reports.map((report, index) => ({
            key: String(index),
            name: report.program ?? report.event ?? 'Report',
            note: report.program === null ? undefined : (report.event ?? undefined),
            end: report.atMs === null ? '' : formatDate(report.atMs),
          }))}
          rest={more(format.total, format.reports.length)}
        />
      );
    case 'deleted':
      return format.items.length === 0 ? null : (
        <Lines
          label="Largest deleted items"
          lines={format.items.map((item, index) => ({
            key: String(index),
            name: item.name,
            note: `${item.deletedMs === null ? '' : `${formatDate(item.deletedMs)} · `}${item.from}`,
            end: formatBytes(item.bytes),
          }))}
          rest={more(format.total, format.items.length)}
        />
      );
    default:
      return null;
  }
}

const CONTENT_COLORS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5'];

/** What the first bytes of the files say they are, as shares of the files that were read. */
function Content({ content }: { content: NonNullable<ItemInspection['content']> }) {
  const color = (kind: string, index: number): string =>
    kind === 'other' ? 'bg-border-strong' : CONTENT_COLORS[index % CONTENT_COLORS.length]!;
  return (
    <div className="flex flex-col gap-1.5">
      <h4 className="text-caption text-ink-2">
        What the files are, from the first bytes of {formatCount(content.looked)} of them
      </h4>
      <div className="flex h-2 gap-px overflow-hidden rounded-control" aria-hidden="true">
        {content.kinds.map(({ kind, files }, index) => (
          <span key={kind} className={cn('h-full', color(kind, index))} style={{ flexGrow: files, flexBasis: 0 }} />
        ))}
      </div>
      <ul className="flex flex-wrap gap-x-3 gap-y-0.5 text-caption">
        {content.kinds.map(({ kind, files }, index) => (
          <li key={kind} className="flex items-center gap-1.5">
            <span className={cn('size-2 rounded-[2px]', color(kind, index))} aria-hidden="true" />
            {CONTENT_NAMES[kind]} <span className="text-ink-2 tabular-nums">{formatCount(files)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** In these, a file has a code for a name, so a list of names would say nothing. */
const CODED = new Set(['web-data', 'web-scripts', 'graphics', 'downloads', 'downloads-personal', 'downloads-place']);

function Contents({ row, seen }: { row: OfferedRow; seen: ItemInspection }) {
  const kind = row.action.about?.kind;
  const { format } = seen;
  const coded = kind !== undefined && CODED.has(kind);
  const listed = format?.kind === 'crashes' || format?.kind === 'reports' || format?.kind === 'deleted';
  const parts = seen.parts.some((part) => part.folder) ? seen.parts : [];
  const lines = parts.length > 1 ? parts : seen.largest;
  const isFile = seen.files === 1 && seen.folders === 0 && seen.parts.length === 0;
  return (
    <Part title="Contents" note={seen.complete ? undefined : 'Counted in part'}>
      <dl className="flex flex-col gap-1">
        {isFile ? null : (
          <Fact name={format?.kind === 'deleted' ? 'Deleted items' : 'Files'}>
            {seen.complete ? '' : 'More than '}
            {formatCount(seen.files)}
            {seen.folders > 0 ? ` in ${formatCount(seen.folders)} ${seen.folders === 1 ? 'folder' : 'folders'}` : ''}
          </Fact>
        )}
        {/* Package counts and lock files say nothing about a build folder. */}
        {format === undefined || (format.kind === 'packages' && isBuildFolder(row.path)) ? null : (
          <FormatFacts format={format} />
        )}
        {seen.newestMs === null ? null : (
          <Fact name={format?.kind === 'deleted' ? 'Last deleted' : 'Last changed'}>{formatDate(seen.newestMs)}</Fact>
        )}
        {seen.oldestMs === null || isFile || seen.oldestMs === seen.newestMs ? null : (
          <Fact name="Oldest file">{formatDate(seen.oldestMs)}</Fact>
        )}
        {coded || isFile || seen.types.length === 0 ? null : (
          <Fact name="File types">
            {seen.types
              .slice(0, 4)
              .map(({ type, files }) => `${type === '' ? 'no ending' : `.${type}`} (${formatCount(files)})`)
              .join(', ')}
          </Fact>
        )}
      </dl>
      {seen.content === undefined ? null : <Content content={seen.content} />}
      {format === undefined ? null : <FormatLines format={format} />}
      {coded || listed || isFile || lines.length === 0 ? null : (
        <Lines
          label={parts.length > 1 ? 'Largest in this folder' : 'Largest files'}
          lines={lines.map((line) => ({
            key: line.name,
            name: line.name,
            note: formatDate(line.modifiedMs),
            end: formatBytes(line.bytes),
          }))}
          rest={parts.length > 1 ? more(seen.partsTotal, parts.length) : undefined}
        />
      )}
    </Part>
  );
}

function CheckLine({ ok, children }: { ok: boolean; children: ReactNode }) {
  const Icon = ok ? CheckIcon : InfoIcon;
  return (
    <li className="flex gap-2 text-caption">
      <Icon className={cn('size-4 shrink-0', ok ? 'text-safe' : 'text-review')} aria-hidden="true" />
      <span className="min-w-0 break-words">
        {ok ? null : <span className="sr-only">Note: </span>}
        {children}
      </span>
    </li>
  );
}

const NAMES_OF: Record<string, string> = {
  'places.sqlite': 'bookmarks and history',
  'logins.json': 'saved passwords',
  'cookies.sqlite': 'cookies',
  'Login Data': 'saved passwords',
  Bookmarks: 'bookmarks',
  History: 'history',
  Cookies: 'cookies',
  'Web Data': 'form data',
  Preferences: 'settings',
  'settings.json': 'settings',
  'Local Storage': 'site data',
  IndexedDB: 'site data',
  Extensions: 'extensions',
};

function besideText(beside: NonNullable<ItemInspection['beside']>): string {
  const things = [...new Set(beside.names.map((name) => NAMES_OF[name] ?? name))].slice(0, 5);
  const last = things.pop()!;
  const list = things.length === 0 ? last : `${things.join(', ')} and ${last}`;
  const folder = beside.folder.split('\\').pop();
  return `${list.charAt(0).toUpperCase()}${list.slice(1)} are in “${folder}”, outside this item`;
}

function Checks({ checks, beside }: { checks: InspectCheck[]; beside: ItemInspection['beside'] }) {
  return (
    <ul className="flex flex-col gap-1.5">
      {checks.map((check) => (
        <CheckLine key={check.id} ok={check.ok}>
          {checkText(check)}
        </CheckLine>
      ))}
      {beside === undefined ? null : <CheckLine ok>{besideText(beside)}</CheckLine>}
    </ul>
  );
}

const COMES_BACK = { Yes: 'Built again', Probably: 'Probably built again', No: 'Does not come back' } as const;

export interface ItemDetailsProps {
  root: string;
  row: OfferedRow;
  owner: ItemOwner;
  onReveal: (path: string) => void;
  onKeep: (row: OfferedRow) => void;
  onClose: () => void;
}

/** One item: what it is, what is really in it, how Dust can tell, and what follows from cleaning it. */
export function ItemDetails({ root, row, owner, onReveal, onKeep, onClose }: ItemDetailsProps) {
  const look = useInspection(root, row.path);
  const retentionDays = useHoldingStore((state) => state.state?.retentionDays ?? null);
  const { about, grade, evidence } = row.action;
  const text = explain({ path: row.path, about, grade, owner });
  const title = itemTitle(row.path, about);
  const seen = look?.state === 'done' ? look.inspection : null;
  const undo = canUndo({ about, grade });
  return (
    <article aria-label={`Details of ${title}`} className="flex flex-col">
      <header className="flex flex-col gap-3 p-4">
        <div className="flex items-start gap-3">
          <OwnerIcon owner={owner} size="lg" />
          <div className="min-w-0 flex-1">
            <h2 className="text-body font-semibold break-words">{title}</h2>
            <p className="text-caption text-ink-2">
              {/* Something directly on the drive is its own owner. */}
              {owner.name === title ? '' : owner.name}
              {owner.version ? ` ${owner.version}` : ''}
              {owner.publisher && owner.publisher !== owner.name ? ` · ${owner.publisher}` : ''}
            </p>
          </div>
          <IconButton label="Close details" onClick={onClose} className="-mt-1 -mr-1">
            <DismissIcon className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        <p className="flex items-center justify-between gap-3 text-title font-semibold tabular-nums">
          {row.bytes > 0 ? formatBytes(row.bytes) : 'Size not known'}
          <GradePill grade={grade} />
        </p>
        <p className="text-body">{text.what}</p>
        <div className="flex items-start gap-1 rounded-control bg-canvas py-1 pr-1 pl-3">
          <p className="min-w-0 flex-1 py-1 font-mono text-caption break-all text-ink-2">{row.path}</p>
          <IconButton
            label="Copy path"
            onClick={() => void navigator.clipboard?.writeText(row.path).catch(() => {})}
            className="size-6"
          >
            <CopyIcon className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
        <div className="flex gap-2">
          <Button onClick={() => onReveal(row.path)}>Show in Explorer</Button>
          <Button onClick={() => onKeep(row)}>Leave out</Button>
        </div>
      </header>

      {look === null ? (
        <Part title="Contents">
          <div role="status" aria-label="Looking at the files" className="flex flex-col gap-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-4/5" />
            <Skeleton className="h-4 w-3/5" />
          </div>
        </Part>
      ) : seen?.readable === true ? (
        <Contents row={row} seen={seen} />
      ) : (
        <Part title="Contents">
          <p className="text-caption text-ink-2">
            {seen?.gone === true
              ? 'It is no longer there. Something removed it after the scan.'
              : 'Dust cannot open it now. It may need administrator rights.'}
            {changedMs(row) > 0 ? ` The scan last saw a change on ${formatDate(changedMs(row))}.` : ''}
          </p>
        </Part>
      )}

      <Part title="How Dust can tell" note={seen?.readable === true ? 'Checked just now' : undefined}>
        {seen?.readable === true && seen.checks.length > 0 ? (
          <Checks checks={seen.checks} beside={seen.beside} />
        ) : (
          <p className="text-caption text-ink-2">{evidence}</p>
        )}
      </Part>

      <Part title="After cleaning" note={COMES_BACK[text.comesBack]}>
        <p className="text-caption">{text.after}</p>
        <p className="text-caption text-ink-2">
          {undo
            ? `Dust keeps it ${retentionDays === null ? 'for a few days' : `for ${formatCount(retentionDays)} ${retentionDays === 1 ? 'day' : 'days'}`} so that you can undo. The space is free after that.`
            : 'It is deleted right away and cannot be undone.'}
        </p>
      </Part>
    </article>
  );
}
