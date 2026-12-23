import type { DuplicateFile, DuplicateGroup } from '@dust/core';
import { useCallback, useMemo, useRef } from 'react';
import type { KeyboardEvent } from 'react';
import { cn } from '../../lib/cn';
import { folderOf, isLastUnticked, spareBytes } from '../../lib/duplicates';
import type { Ticks } from '../../lib/duplicates';
import { formatBytes, formatCount, formatDate } from '../../lib/format';
import { leafOf, middleTruncate } from '../../lib/paths';
import { Badge } from '../../ui/Badge';
import { Checkbox } from '../../ui/Checkbox';
import { IconButton } from '../../ui/IconButton';
import { FolderOpenIcon } from '../../ui/icons';
import { VirtualList } from '../../ui/VirtualList';
import type { VirtualListHandle } from '../../ui/VirtualList';
import { useRoving } from '../explore/useRoving';

const ROW_HEIGHT = 48;

type Line =
  | { kind: 'group'; key: string; group: DuplicateGroup }
  | { kind: 'file'; key: string; group: DuplicateGroup; file: DuplicateFile };

const getKey = (line: Line) => line.key;

/** A group is known by the name of its newest copy. */
const groupName = (group: DuplicateGroup): string => leafOf(group.files[0]!.path);

export interface CopyListProps {
  groups: ReadonlyArray<DuplicateGroup>;
  selected: Ticks;
  onSet: (path: string, on: boolean) => void;
  onReveal: (path: string) => void;
}

/** One group per set of identical files, with every copy under it. A tick means: delete this copy. */
export function CopyList({ groups, selected, onSet, onReveal }: CopyListProps) {
  const list = useRef<VirtualListHandle>(null);
  const lines = useMemo(
    () =>
      groups.flatMap((group): Line[] => [
        { kind: 'group', key: `group:${group.id}`, group },
        ...group.files.map((file): Line => ({ kind: 'file', key: file.path, group, file })),
      ]),
    [groups],
  );
  const roving = useRoving(lines, getKey, list);
  const { tabStopKey, moveTo, setActiveKey } = roving;

  const renderRow = useCallback(
    (line: Line) => {
      const { group } = line;
      if (line.kind === 'group') {
        return (
          <div className="flex h-12 items-center gap-3 border-b border-border bg-canvas px-3">
            <div className="min-w-0 flex-1">
              <h2 className="truncate text-body leading-[18px] font-semibold">{groupName(group)}</h2>
              <p className="truncate text-caption leading-[14px] text-ink-2">
                {formatBytes(group.bytes)} each · {formatCount(group.files.length)} copies
              </p>
            </div>
            <span className="shrink-0 text-body font-semibold tabular-nums">
              {formatBytes(spareBytes(group))} can be freed
            </span>
          </div>
        );
      }
      const { path, modifiedMs } = line.file;
      const ticked = selected.has(path);
      const locked = isLastUnticked(group, selected, path);
      const folder = folderOf(path);
      const name = leafOf(path);
      return (
        <div
          className={cn(
            'flex h-12 items-center gap-3 border-b border-border pr-3 pl-6',
            ticked ? 'bg-accent-soft' : 'hover:bg-surface-hover',
          )}
        >
          <Checkbox
            checked={ticked}
            disabled={locked}
            onCheckedChange={(on) => onSet(path, on)}
            aria-label={`Delete ${path}${locked ? '. One copy always stays' : ''}`}
          />
          <div className="min-w-0 flex-1" title={path}>
            <p className="truncate text-body leading-[18px]">{middleTruncate(folder, 68)}</p>
            {name === groupName(group) ? null : (
              <p className="truncate text-caption leading-[14px] text-ink-2">{name}</p>
            )}
          </div>
          {ticked ? null : <Badge>{locked ? 'One copy always stays' : 'Stays'}</Badge>}
          <span className="w-24 shrink-0 text-right text-caption text-ink-2 tabular-nums">
            {modifiedMs > 0 ? formatDate(modifiedMs) : ''}
          </span>
          <IconButton label={`Show in folder: ${path}`} onClick={() => onReveal(path)}>
            <FolderOpenIcon className="size-4" aria-hidden="true" />
          </IconButton>
        </div>
      );
    },
    [selected, onSet, onReveal],
  );

  const itemProps = useCallback(
    (line: Line) => ({
      'aria-level': line.kind === 'group' ? 1 : 2,
      'aria-label':
        line.kind === 'group'
          ? `${groupName(line.group)}, ${formatCount(line.group.files.length)} copies of ${formatBytes(line.group.bytes)}`
          : `${line.file.path}, ${selected.has(line.file.path) ? 'will be deleted' : 'stays'}`,
      tabIndex: line.key === tabStopKey ? 0 : -1,
      'data-key': line.key,
      onClick: () => setActiveKey(line.key),
      // The keys act on the row that has focus, however it got there.
      onFocus: () => setActiveKey(line.key),
    }),
    [selected, tabStopKey, setActiveKey],
  );

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) =>
    roving.onKeyDown(event, (index) => {
      const line = lines[index];
      if (line?.kind !== 'file') return false;
      if (event.key === ' ' || event.key === 'Enter') {
        onSet(line.file.path, !selected.has(line.file.path));
        return true;
      }
      if (event.key === 'ArrowLeft') {
        moveTo(lines.findIndex((candidate) => candidate.kind === 'group' && candidate.group === line.group));
        return true;
      }
      return false;
    });

  return (
    <div ref={roving.containerRef} onKeyDown={onKeyDown} className="min-h-0 flex-1">
      <VirtualList
        ref={list}
        items={lines}
        rowHeight={ROW_HEIGHT}
        getKey={getKey}
        renderRow={renderRow}
        label="Identical files"
        semantics="tree"
        itemProps={itemProps}
        className="[scrollbar-gutter:stable]"
      />
    </div>
  );
}
