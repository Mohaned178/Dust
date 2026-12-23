import { useCallback, useMemo, useRef } from 'react';
import type { ItemOwner } from '../../../../src/shared/ipc';
import { itemTitle } from '../../lib/explain';
import { cn } from '../../lib/cn';
import { formatBytes, formatCount, formatDate } from '../../lib/format';
import { changedMs, itemPlace } from '../../lib/groups';
import type { ItemGroup, ItemSection } from '../../lib/groups';
import { leafOf } from '../../lib/paths';
import { categoryChecked, isLargeFile, isSelected } from '../../lib/selection';
import type { OfferedRow, Selection } from '../../lib/selection';
import type { Sort, SortKey } from '../../stores/cleanup';
import { Checkbox } from '../../ui/Checkbox';
import { ChevronRightIcon, SortDownIcon, SortUpIcon } from '../../ui/icons';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { VirtualList } from '../../ui/VirtualList';
import type { VirtualListHandle } from '../../ui/VirtualList';

const ROW_HEIGHT = 44;

export interface ItemListHandlers {
  onSelect: (rows: ReadonlyArray<OfferedRow>, checked: boolean) => void;
  onOpenGroup: (id: string) => void;
  onActivate: (row: OfferedRow) => void;
  onSort: (key: SortKey) => void;
}

type Line =
  | { kind: 'section'; section: ItemSection }
  | { kind: 'group'; group: ItemGroup; open: boolean }
  /** `alone`: the only item of its program, listed without a line for the program above it. */
  | { kind: 'item'; row: OfferedRow; alone: boolean };

const SECTION_TEXT = {
  ready: { title: 'Ready to clean', note: 'Selected. Every item passed its checks.' },
  large: { title: 'Your large files', note: 'Not selected. Only you know if you still need them.' },
  look: { title: 'Take a look first', note: 'Not selected. Dust cannot be certain about these.' },
} as const;

function linesOf(sections: ReadonlyArray<ItemSection>, expanded: ReadonlySet<string>): Line[] {
  const lines: Line[] = [];
  for (const section of sections) {
    lines.push({ kind: 'section', section });
    for (const group of section.groups) {
      const alone = group.rows.length === 1;
      const open = expanded.has(group.id);
      if (!alone) lines.push({ kind: 'group', group, open });
      if (!alone && !open) continue;
      for (const row of group.rows) lines.push({ kind: 'item', row, alone });
    }
  }
  return lines;
}

/** The size, with a bar for its share of the largest line in the list. */
function SizeCell({ bytes, largest, strong }: { bytes: number; largest: number; strong: boolean }) {
  return (
    <span className="flex w-20 shrink-0 flex-col items-end gap-1">
      <span className={cn('text-body leading-4 tabular-nums', strong && 'font-semibold')}>
        {bytes > 0 ? formatBytes(bytes) : 'Not known'}
      </span>
      <span
        className="flex h-[3px] w-16 justify-end overflow-hidden rounded-full bg-surface-pressed"
        aria-hidden="true"
      >
        <span className="h-full rounded-full bg-accent" style={{ width: `${(bytes / Math.max(largest, 1)) * 100}%` }} />
      </span>
    </span>
  );
}

function ChangedCell({ ms }: { ms: number }) {
  return (
    <span className="w-24 shrink-0 text-right text-caption text-ink-2 tabular-nums">
      {ms > 0 ? formatDate(ms) : ''}
    </span>
  );
}

function SectionLine({ section }: { section: ItemSection }) {
  const text = SECTION_TEXT[section.id];
  return (
    <div className="flex h-11 items-center justify-between gap-3 border-b border-border bg-canvas px-3">
      <h2 className="min-w-0 truncate text-body font-semibold">
        {text.title}
        <span className="ml-2 font-sans text-caption font-normal text-ink-2">{text.note}</span>
      </h2>
      <span className="shrink-0 text-body font-semibold tabular-nums">{formatBytes(section.bytes)}</span>
    </div>
  );
}

function SortHeader({
  label,
  name,
  sort,
  onSort,
  className,
}: {
  label: string;
  name: SortKey;
  sort: Sort;
  onSort: (key: SortKey) => void;
  className?: string;
}) {
  const active = sort.key === name;
  const Icon = sort.descending ? SortDownIcon : SortUpIcon;
  return (
    <button
      type="button"
      onClick={() => onSort(name)}
      aria-label={`Sort by ${label.toLowerCase()}`}
      aria-pressed={active}
      className={cn(
        'dur-faster flex h-full items-center gap-1 rounded-control text-caption transition-colors hover:text-ink',
        active ? 'font-semibold text-ink' : 'text-ink-2',
        className,
      )}
    >
      {label}
      {active ? <Icon className="size-4" aria-hidden="true" /> : null}
    </button>
  );
}

export interface ItemListProps {
  sections: ReadonlyArray<ItemSection>;
  expanded: ReadonlySet<string>;
  selection: Selection;
  active: string | null;
  sort: Sort;
  ownerOf: (path: string) => ItemOwner;
  handlers: ItemListHandlers;
}

/** Everything that can be cleaned in one list: programs with their items, columns that sort, and one line per thing. */
export function ItemList({ sections, expanded, selection, active, sort, ownerOf, handlers }: ItemListProps) {
  const list = useRef<VirtualListHandle>(null);
  const box = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => linesOf(sections, expanded), [sections, expanded]);
  const largest = useMemo(
    () => Math.max(...sections.flatMap((section) => section.groups.map((group) => group.bytes)), 1),
    [sections],
  );

  const renderRow = useCallback(
    (line: Line) => {
      if (line.kind === 'section') return <SectionLine section={line.section} />;
      if (line.kind === 'group') {
        const { group, open } = line;
        return (
          <div className="relative flex h-11 items-center gap-3 border-b border-border px-3 hover:bg-surface-hover">
            <span className="relative z-10 flex">
              <Checkbox
                checked={categoryChecked(group.rows, selection)}
                onCheckedChange={(checked) => handlers.onSelect(group.rows, checked)}
                aria-label={`Select everything of ${group.owner.name}, ${formatBytes(group.bytes)}`}
              />
            </span>
            <OwnerIcon owner={group.owner} />
            <button
              type="button"
              data-line="true"
              aria-expanded={open}
              onClick={() => handlers.onOpenGroup(group.id)}
              className="flex min-w-0 flex-1 items-center gap-1 text-left outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
            >
              <span className="truncate text-body font-semibold">{group.owner.name}</span>
              <ChevronRightIcon
                className={cn('dur-faster size-4 shrink-0 text-ink-2 transition-transform', open && 'rotate-90')}
                aria-hidden="true"
              />
              <span className="shrink-0 text-caption text-ink-2">{formatCount(group.rows.length)} items</span>
            </button>
            <ChangedCell ms={group.newestMs} />
            <SizeCell bytes={group.bytes} largest={largest} strong />
          </div>
        );
      }
      const { row, alone } = line;
      // Not the owner of the group: the place inside its folder is different for every item.
      const owner = ownerOf(row.path);
      const title = itemTitle(row.path, row.action.about);
      // A file of the user is known by its own name, not by the folder it is in.
      const heading = alone && !isLargeFile(row) ? owner.name : title;
      const place = itemPlace(row, owner);
      const current = row.path === active;
      return (
        <div
          className={cn(
            'relative flex h-11 items-center gap-3 border-b border-border px-3',
            current ? 'bg-accent-soft' : 'hover:bg-surface-hover',
          )}
        >
          {current ? (
            <span className="absolute inset-y-3 left-0 w-[3px] rounded-full bg-accent" aria-hidden="true" />
          ) : null}
          <span className="relative z-10 flex">
            <Checkbox
              checked={isSelected(selection, row)}
              onCheckedChange={(checked) => handlers.onSelect([row], checked)}
              aria-label={`Select ${title} of ${owner.name}, ${formatBytes(row.bytes)}`}
            />
          </span>
          {alone ? <OwnerIcon owner={owner} /> : <span className="w-5 shrink-0" />}
          <button
            type="button"
            data-line="true"
            aria-current={current ? 'true' : undefined}
            onClick={() => handlers.onActivate(row)}
            title={row.path}
            className="flex min-w-0 flex-1 flex-col text-left outline-none after:absolute after:inset-0 focus-visible:after:outline-2 focus-visible:after:-outline-offset-2 focus-visible:after:outline-accent"
          >
            <span className={cn('w-full truncate text-body leading-[18px]', alone && 'font-semibold')}>{heading}</span>
            <span className="w-full truncate text-caption leading-[14px] text-ink-2">
              {alone && title !== heading && leafOf(place) !== title ? `${title} · ` : ''}
              {place}
            </span>
          </button>
          <ChangedCell ms={changedMs(row)} />
          <SizeCell bytes={row.bytes} largest={largest} strong={alone} />
        </div>
      );
    },
    [active, handlers, largest, ownerOf, selection],
  );

  // Up and Down move through the lines, like in File Explorer. Moving onto an item shows it in the details pane.
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const holder = (event.target as HTMLElement).closest('[data-index]');
    if (holder === null) return;
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    let next = Number(holder.getAttribute('data-index')) + step;
    while (lines[next]?.kind === 'section') next += step;
    const line = lines[next];
    if (line === undefined) return;
    list.current?.scrollToIndex(next);
    if (line.kind === 'item') handlers.onActivate(line.row);
    // The line can be outside the drawn part of the list until it has scrolled there.
    requestAnimationFrame(() =>
      box.current
        ?.querySelector<HTMLButtonElement>(`[data-index="${next}"] [data-line]`)
        ?.focus({ preventScroll: true }),
    );
  };

  return (
    <div ref={box} className="flex min-h-0 flex-1 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-3 overflow-hidden border-b border-border pr-3 pl-[76px] [scrollbar-gutter:stable]">
        <SortHeader label="Name" name="name" sort={sort} onSort={handlers.onSort} className="min-w-0 flex-1" />
        <SortHeader label="Changed" name="changed" sort={sort} onSort={handlers.onSort} className="w-24 justify-end" />
        <SortHeader label="Size" name="size" sort={sort} onSort={handlers.onSort} className="w-20 justify-end" />
      </div>
      <div className="min-h-0 flex-1">
        <VirtualList
          ref={list}
          items={lines}
          rowHeight={ROW_HEIGHT}
          getKey={(line) =>
            line.kind === 'section' ? line.section.id : line.kind === 'group' ? line.group.id : `item:${line.row.path}`
          }
          renderRow={renderRow}
          itemProps={(_line, index) => ({ 'data-index': String(index) })}
          onKeyDown={onKeyDown}
          label="Items that can be cleaned"
          className="[scrollbar-gutter:stable]"
        />
      </div>
    </div>
  );
}
