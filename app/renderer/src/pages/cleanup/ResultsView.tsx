import type { CategoryId } from '@dust/core';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { CATEGORY_ORDER } from '../../../../src/shared/categories';
import type { ItemOwner, SpaceNote } from '../../../../src/shared/ipc';
import { useDialogs } from '../../app/dialogs';
import { useNavStore } from '../../app/nav';
import { useStartScan } from '../../app/useStartScan';
import { useApi } from '../../lib/api';
import { categoryName } from '../../lib/categories';
import { cn } from '../../lib/cn';
import { itemTitle } from '../../lib/explain';
import { formatBytes, formatCount } from '../../lib/format';
import { buildSections, matchesSearch } from '../../lib/groups';
import { leafOf } from '../../lib/paths';
import {
  DEVELOPER_CATEGORY,
  LARGE_CATEGORY,
  isLargeFile,
  isOffered,
  keepRow,
  listedRows,
  selectionTotals,
  setRows,
  unkeepRow,
} from '../../lib/selection';
import type { OfferedRow } from '../../lib/selection';
import { useCleanupStore } from '../../stores/cleanup';
import { useDashboardStore } from '../../stores/dashboard';
import { fallbackOwner, useOwners } from '../../stores/owners';
import { useResultsStore } from '../../stores/results';
import { Button } from '../../ui/Button';
import { Card } from '../../ui/Card';
import { RelativeTime } from '../../ui/Display';
import { EmptyState, ErrorState } from '../../ui/EmptyState';
import { ChevronRightIcon, RefreshIcon } from '../../ui/icons';
import { Notice } from '../../ui/Notice';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { PageHeader } from '../../ui/PageHeader';
import { SearchBox } from '../../ui/SearchBox';
import { Skeleton } from '../../ui/Skeleton';
import { useToast } from '../../ui/toast-store';
import { UsageBar } from '../../ui/UsageBar';
import { ItemDetails } from './ItemDetails';
import { ItemList } from './ItemList';
import type { ItemListHandlers } from './ItemList';
import { openCleanDialog, openShrinkDialog, openWindowsDialog } from './openClean';

/** The same wrapper in every state. Another one would recreate the page heading, and it would lose the focus. */
const PAGE = 'flex h-full flex-col';

export interface ResultsViewProps {
  root: string;
  /** Opened from a link on Home: the list starts with only this category. */
  category?: CategoryId;
}

function ListSkeleton() {
  return (
    <Card className="flex flex-col gap-4 p-4" aria-busy="true">
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
      <Skeleton className="h-12 w-full" />
    </Card>
  );
}

function FilterChip({
  label,
  bytes,
  active,
  onClick,
}: {
  label: string;
  bytes: number;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        'dur-faster flex h-8 shrink-0 items-center gap-2 rounded-control border px-3 text-body transition-colors',
        active ? 'border-accent bg-accent-soft font-semibold' : 'border-border bg-surface hover:bg-surface-hover',
      )}
    >
      {label}
      <span className="text-caption font-normal text-ink-2 tabular-nums">{formatBytes(bytes)}</span>
    </button>
  );
}

const NOTE_TEXT: Record<SpaceNote['kind'], string> = {
  'virtual-disk':
    'Virtual disks. Each holds a whole system, such as Linux or a virtual machine. They grow, but do not shrink by themselves when files in them are deleted.',
  'old-windows': 'Left by a Windows upgrade. Windows can remove them for you.',
  'old-version': 'Older program versions with a newer one next to them. For your information only.',
};

/** A large thing Dust does not offer. A disk says how much of it is empty, read from the disk itself. */
function NoteRow({ root, note, onOpen }: { root: string; note: SpaceNote; onOpen: () => void }) {
  const api = useApi();
  const [empty, setEmpty] = useState(0);
  const { path, bytes, kind } = note;
  useEffect(() => {
    if (kind !== 'virtual-disk') return;
    let current = true;
    api.checkDisk(root, path).then(
      (check) => current && setEmpty(check.ok ? check.freeBytes : 0),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [api, root, path, kind, bytes]);
  return (
    <button
      type="button"
      title={path}
      onClick={onOpen}
      className="dur-faster flex w-full items-center gap-3 px-4 py-1.5 text-left text-body -outline-offset-2 transition-colors hover:bg-surface-hover"
    >
      <span className="min-w-0 flex-1">
        <span className="block truncate">
          {kind === 'old-version' ? path.split('\\').slice(-2).join('\\') : leafOf(path)}
        </span>
        {note.reason ? <span className="block text-caption text-ink-2">{note.reason}</span> : null}
        {empty > 0 ? <span className="block text-caption text-ink-2">{formatBytes(empty)} of it is empty</span> : null}
      </span>
      <span className="shrink-0 tabular-nums">{formatBytes(bytes)}</span>
      <ChevronRightIcon className="size-4 shrink-0 text-ink-2" aria-hidden="true" />
    </button>
  );
}

/** The details pane while no item is open: what the selection does to the drive, and where the space is. */
function Overview({
  root,
  total,
  free,
  selected,
  largest,
  ownerOf,
  onOpen,
  notes,
  onWindowsFiles,
  onShrink,
}: {
  root: string;
  total: number | null;
  free: number | null;
  selected: number;
  largest: ReadonlyArray<OfferedRow>;
  ownerOf: (path: string) => ItemOwner;
  onOpen: (path: string) => void;
  notes: ReadonlyArray<SpaceNote>;
  onWindowsFiles: () => void;
  onShrink: (path: string) => void;
}) {
  const api = useApi();
  return (
    <div className="flex flex-col">
      {total === null || free === null ? null : (
        <section className="flex flex-col gap-3 border-b border-border p-4">
          <h2 className="text-body font-semibold">Space on {root}</h2>
          <UsageBar
            label={`Space on ${root}`}
            totalBytes={total}
            legend={false}
            segments={[
              { id: 'rest', label: 'Stays in use', bytes: Math.max(total - free - selected, 0), muted: true },
              { id: 'clean', label: 'Selected', bytes: selected },
            ]}
          />
          <dl className="flex flex-col gap-1 text-body">
            <div className="flex justify-between gap-3">
              <dt className="text-ink-2">Free now</dt>
              <dd className="tabular-nums">{formatBytes(free)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="flex items-center gap-2 text-ink-2">
                <span className="size-2 rounded-[2px] bg-chart-1" aria-hidden="true" />
                Selected
              </dt>
              <dd className="tabular-nums">{formatBytes(selected)}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-ink-2">Free after deleting it</dt>
              <dd className="font-semibold tabular-nums">{formatBytes(free + selected)}</dd>
            </div>
          </dl>
        </section>
      )}
      <section className="flex flex-col gap-1 py-4">
        <h2 className="px-4 text-body font-semibold">Largest items</h2>
        <ul>
          {largest.map((row) => {
            const owner = ownerOf(row.path);
            const title = itemTitle(row.path, row.action.about);
            return (
              <li key={row.path}>
                <button
                  type="button"
                  onClick={() => onOpen(row.path)}
                  className="dur-faster flex w-full items-center gap-3 px-4 py-1.5 text-left -outline-offset-2 transition-colors hover:bg-surface-hover"
                >
                  <OwnerIcon owner={owner} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-body leading-[18px]">{title}</span>
                    <span className="block truncate text-caption leading-[14px] text-ink-2">
                      {owner.name === title ? row.path : owner.name}
                    </span>
                  </span>
                  <span className="shrink-0 text-body tabular-nums">{formatBytes(row.bytes)}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <p className="px-4 pt-2 text-caption text-ink-2">
          Open an item to see what is in it, how Dust recognised it, and what happens after cleaning.
        </p>
      </section>
      {notes.length === 0 ? null : (
        <section className="flex flex-col gap-1 border-t border-border py-4">
          <h2 className="px-4 text-body font-semibold">Not for Dust to delete</h2>
          {(['virtual-disk', 'old-windows', 'old-version'] as const).map((kind) => {
            const same = notes.filter((note) => note.kind === kind);
            if (same.length === 0) return null;
            return (
              <div key={kind}>
                <p className="px-4 pb-1 text-caption text-ink-2">{NOTE_TEXT[kind]}</p>
                <ul>
                  {same.map((note) => (
                    <li key={note.path}>
                      <NoteRow
                        root={root}
                        note={note}
                        onOpen={() => {
                          if (kind === 'virtual-disk') onShrink(note.path);
                          else if (kind === 'old-windows') onWindowsFiles();
                          else void api.revealPath(note.path).catch(() => {});
                        }}
                      />
                    </li>
                  ))}
                </ul>
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}

export function ResultsView({ root, category }: ResultsViewProps) {
  const api = useApi();
  const dialogs = useDialogs();
  const toast = useToast();
  const navigate = useNavStore((state) => state.navigate);
  const scan = useStartScan();
  const loadSummary = useResultsStore((state) => state.load);
  const summary = useResultsStore((state) => state.summaries[root.toLowerCase()]);
  const dashboard = useDashboardStore((state) => state.dashboard.data);
  const selection = useCleanupStore((state) => state.selection);
  const expanded = useCleanupStore((state) => state.expanded);
  const filter = useCleanupStore((state) => state.filter);
  const sort = useCleanupStore((state) => state.sort);
  const active = useCleanupStore((state) => state.active);
  const [query, setQuery] = useState('');
  /** The drive with Windows on it, when Disk Cleanup can remove something there. */
  const [windowsRoot, setWindowsRoot] = useState<string | null>(null);
  useEffect(() => {
    let current = true;
    api.getWindowsCleanup().then(
      (state) => current && setWindowsRoot(state !== null && state.parts.length > 0 ? state.root : null),
      () => {},
    );
    return () => {
      current = false;
    };
  }, [api]);

  // Shows the last results at once and reads them again behind them; hidden pages stop doing this.
  useEffect(() => {
    void loadSummary(api, root);
  }, [api, loadSummary, root]);

  useEffect(() => {
    if (category !== undefined) useCleanupStore.getState().setFilter(category);
  }, [category]);

  const data = summary?.data ?? null;

  const byCategory = useMemo(
    () =>
      data === null
        ? []
        : CATEGORY_ORDER.filter((id) => id !== DEVELOPER_CATEGORY)
            .map((id) => ({ id, rows: listedRows((data.contributors[id] ?? []).filter(isOffered), selection) }))
            .filter((entry) => entry.rows.length > 0),
    [data, selection],
  );
  const rows = useMemo(() => byCategory.flatMap((entry) => entry.rows), [byCategory]);
  // Only the largest items of a kind are sent to the window, so the rest is named instead of left out silently.
  const unlisted = byCategory.reduce((sum, { id }) => {
    const matched = data?.categories.find((row) => row.category === id)?.items ?? 0;
    return sum + Math.max(matched - (data?.contributors[id] ?? []).length, 0);
  }, 0);
  const paths = useMemo(() => rows.map((row) => row.path), [rows]);
  const owners = useOwners(paths);
  const ownerOf = useCallback((path: string) => owners?.get(path) ?? fallbackOwner(path), [owners]);
  // A category that has nothing left would hide the whole list.
  const cleanable = useMemo(() => rows.filter((row) => !isLargeFile(row)), [rows]);
  const shown = byCategory.some((entry) => entry.id === filter)
    ? filter
    : cleanable.length === 0 && rows.length > 0
      ? LARGE_CATEGORY
      : 'all';
  // "All" is everything that can be cleaned. The user's own large files are only shown when asked for.
  const listed = useMemo(
    () =>
      shown === 'all' ? cleanable : byCategory.filter((entry) => entry.id === shown).flatMap((entry) => entry.rows),
    [byCategory, cleanable, shown],
  );
  const largest = useMemo(() => [...listed].sort((a, b) => b.bytes - a.bytes).slice(0, 5), [listed]);
  const sections = useMemo(() => {
    if (owners === null) return null;
    const found = listed.filter((row) => matchesSearch(row, ownerOf(row.path), query));
    return buildSections(found, ownerOf, sort);
  }, [listed, ownerOf, owners, query, sort]);

  const totals = useMemo(
    () =>
      selectionTotals(
        byCategory.map((entry) => entry.rows),
        selection,
      ),
    [byCategory, selection],
  );

  const keep = (row: OfferedRow) => {
    useCleanupStore.getState().setSelection((current) => keepRow(current, row));
    useCleanupStore.getState().setActive(null);
    toast({
      title: `${itemTitle(row.path, row.action.about)} is left out`,
      description: 'Dust will not clean it this time.',
      action: {
        label: 'Undo',
        onAction: () => useCleanupStore.getState().setSelection((current) => unkeepRow(current, row)),
      },
    });
  };

  const handlers = useMemo<ItemListHandlers>(
    () => ({
      onSelect: (chosen, checked) =>
        useCleanupStore.getState().setSelection((current) => setRows(current, chosen, checked)),
      onOpenGroup: (id) => useCleanupStore.getState().toggleExpanded(id),
      onActivate: (row) => useCleanupStore.getState().setActive(row.path),
      onSort: (key) => useCleanupStore.getState().sortBy(key),
    }),
    [],
  );

  const system = dashboard?.volumes.find((volume) => volume.root.toLowerCase() === root.toLowerCase());
  const usedBytes =
    system?.totalBytes != null && system.freeBytes != null ? Math.max(system.totalBytes - system.freeBytes, 0) : null;
  const rescan = () => void scan.start({ root, usedBytes });

  if (data === null) {
    if (summary?.error != null) {
      return (
        <div className={PAGE}>
          <PageHeader title="Clean up" />
          <Card>
            <ErrorState
              title="Dust could not read the results"
              description="The last scan could not be loaded."
              onRetry={() => void loadSummary(api, root, true)}
            />
          </Card>
        </div>
      );
    }
    return (
      <div className={PAGE}>
        <PageHeader title="Clean up" subtitle={root} />
        <ListSkeleton />
      </div>
    );
  }

  // A search for duplicates reads your folders itself, so it needs no scan.
  const duplicatesLink = (
    <Button variant="subtle" onClick={() => navigate('cleanup', { view: 'duplicates', root })}>
      Duplicate files
    </Button>
  );

  if (data.source === 'empty') {
    return (
      <div className={PAGE}>
        <PageHeader title="Clean up" subtitle={root} />
        {scan.error !== null ? <Notice variant="warning">Dust could not start the scan: {scan.error}</Notice> : null}
        <Card>
          <EmptyState
            title={`Find out what can be freed on ${root}`}
            description="Dust looks at temporary files, caches and the Recycle Bin. Nothing is deleted until you confirm it."
            action={
              <Button variant="primary" size="lg" onClick={rescan} loading={scan.starting}>
                Scan {root}
              </Button>
            }
          />
        </Card>
        <div className="mt-3 flex gap-2">{duplicatesLink}</div>
      </div>
    );
  }

  const notices: string[] = [];
  if (data.status === 'cancelled') notices.push('Scan cancelled. Showing what was found.');
  if (data.rulesStale) notices.push('Dust’s cleanup rules changed after this scan. Scan again for current figures.');

  const developer = data.categories.find((row) => row.category === DEVELOPER_CATEGORY);
  const empty = rows.length === 0;
  const activeRow = rows.find((row) => row.path === active);

  const openWindowsFiles = () =>
    openWindowsDialog(dialogs, {
      oldWindowsBytes: data.notes.reduce((sum, note) => sum + (note.kind === 'old-windows' ? note.bytes : 0), 0),
    });

  const links = (
    <>
      {windowsRoot === null || windowsRoot.toLowerCase() !== root.toLowerCase() ? null : (
        <Button variant="subtle" onClick={openWindowsFiles}>
          Windows files
        </Button>
      )}
      {developer !== undefined && developer.bytes > 0 ? (
        <Button variant="subtle" onClick={() => navigate('developer', { root })}>
          Developer projects {formatBytes(developer.bytes)}
        </Button>
      ) : null}
      {duplicatesLink}
      <Button variant="subtle" onClick={() => navigate('cleanup', { view: 'explore', root })}>
        Explore disk
      </Button>
    </>
  );

  return (
    <div data-fill={empty ? undefined : 'true'} className={PAGE}>
      <PageHeader
        title="Clean up"
        subtitle={
          <>
            {root} · checked <RelativeTime ms={data.finishedAt} />
          </>
        }
        actions={
          <>
            {empty ? null : <SearchBox label="Search items" onSearch={setQuery} delay={150} className="w-56" />}
            <Button
              variant="secondary"
              icon={<RefreshIcon className="size-4" aria-hidden="true" />}
              onClick={rescan}
              loading={scan.starting}
            >
              Scan again
            </Button>
          </>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-3">
        {scan.error !== null ? <Notice variant="warning">Dust could not start the scan: {scan.error}</Notice> : null}
        {notices.map((notice) => (
          <Notice key={notice}>{notice}</Notice>
        ))}
        {data.unreadable > 0 ? (
          <p className="text-caption text-ink-2">
            {data.unreadable === 1
              ? '1 place on this drive could not be read, so its size is not included.'
              : `${formatCount(data.unreadable)} places on this drive could not be read, so their sizes are not included.`}
          </p>
        ) : null}
        {data.unchecked.includes('recycle-bin') ? (
          <p className="text-caption text-ink-2">The Recycle Bin could not be checked, so it is not in this list.</p>
        ) : null}
        {empty ? (
          <Card>
            <EmptyState
              title={`${root} is in good shape`}
              description="Nothing to clean right now."
              action={
                <Button onClick={rescan} loading={scan.starting}>
                  Scan again
                </Button>
              }
            />
          </Card>
        ) : null}
        {empty ? null : (
          <>
            <div className="flex items-center gap-2">
              <div role="group" aria-label="Show" className="flex min-w-0 flex-1 gap-2 overflow-x-auto p-0.5">
                {cleanable.length === 0 ? null : (
                  <FilterChip
                    label="All"
                    bytes={cleanable.reduce((sum, row) => sum + row.bytes, 0)}
                    active={shown === 'all'}
                    onClick={() => useCleanupStore.getState().setFilter('all')}
                  />
                )}
                {byCategory.map((entry) => (
                  <FilterChip
                    key={entry.id}
                    label={categoryName(entry.id)}
                    bytes={entry.rows.reduce((sum, row) => sum + row.bytes, 0)}
                    active={shown === entry.id}
                    onClick={() => useCleanupStore.getState().setFilter(entry.id)}
                  />
                ))}
              </div>
            </div>
            <Card className="flex min-h-0 flex-1 overflow-hidden">
              <div className="flex min-w-0 flex-1 flex-col">
                {sections === null ? (
                  <div className="flex flex-col gap-4 p-4" aria-busy="true">
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                  </div>
                ) : sections.length === 0 ? (
                  <EmptyState title="No items match" description="Try another word or show all kinds." />
                ) : (
                  <ItemList
                    sections={sections}
                    expanded={expanded}
                    selection={selection}
                    active={active}
                    sort={sort}
                    ownerOf={ownerOf}
                    handlers={handlers}
                  />
                )}
              </div>
              <aside aria-label="Details" className="w-[340px] shrink-0 overflow-y-auto border-l border-border">
                {activeRow === undefined ? (
                  <Overview
                    root={root}
                    total={system?.totalBytes ?? null}
                    free={system?.freeBytes ?? null}
                    selected={totals.bytes}
                    largest={largest}
                    ownerOf={ownerOf}
                    onOpen={(path) => useCleanupStore.getState().setActive(path)}
                    notes={data.notes}
                    onShrink={(path) => openShrinkDialog(dialogs, { root, path })}
                    onWindowsFiles={openWindowsFiles}
                  />
                ) : (
                  <ItemDetails
                    key={activeRow.path}
                    root={root}
                    row={activeRow}
                    owner={ownerOf(activeRow.path)}
                    onReveal={(path) => void api.revealPath(path).catch(() => {})}
                    onKeep={keep}
                    onClose={() => useCleanupStore.getState().setActive(null)}
                  />
                )}
              </aside>
            </Card>
          </>
        )}
        {empty ? <div className="flex flex-wrap gap-2">{links}</div> : null}
      </div>
      {empty ? null : (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-2 py-3">
          <div className="mr-auto min-w-0">
            <p className="text-body" aria-live="polite">
              {totals.items === 0 ? (
                'Nothing selected'
              ) : (
                <>
                  {formatCount(totals.items)} {totals.items === 1 ? 'item' : 'items'} ·{' '}
                  <span className="font-semibold tabular-nums">{formatBytes(totals.bytes)}</span> selected
                </>
              )}
            </p>
            {unlisted > 0 ? (
              <p className="text-caption text-ink-2">
                {unlisted === 1 ? '1 smaller item is' : `${formatCount(unlisted)} smaller items are`} not listed
              </p>
            ) : null}
          </div>
          {links}
          <Button
            variant="primary"
            size="lg"
            disabled={totals.items === 0}
            onClick={() =>
              openCleanDialog(dialogs, {
                title: 'Review and clean',
                request: { scope: 'row', root, paths: totals.paths },
              })
            }
          >
            Review and clean
          </Button>
        </div>
      )}
    </div>
  );
}
