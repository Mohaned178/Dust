import type { ReactNode } from 'react';
import type { CleanItemPreview, CleanPreview, ItemOwner } from '../../../../src/shared/ipc';
import { isHeld, refusedReasonText } from '../../lib/clean';
import { explain, itemTitle } from '../../lib/explain';
import { formatBytes, formatCount } from '../../lib/format';
import { groupByOwner } from '../../lib/groups';
import type { OwnedItems } from '../../lib/groups';
import { GradePill } from '../../ui/Badge';
import { Checkbox } from '../../ui/Checkbox';
import { CopyLine } from '../../ui/CopyLine';
import { RelativeTime } from '../../ui/Display';
import { ChevronRightIcon } from '../../ui/icons';
import { OwnerIcon } from '../../ui/OwnerIcon';
import { UsageBar } from '../../ui/UsageBar';

/** Items listed per program. The totals always cover every item. */
const ITEM_LIST_CAP = 200;

export const daysText = (days: number | null): string =>
  days === null ? 'a few days' : `${formatCount(days)} ${days === 1 ? 'day' : 'days'}`;

const total = (items: ReadonlyArray<CleanItemPreview>): number => items.reduce((sum, item) => sum + item.bytes, 0);

const sizeText = (item: CleanItemPreview): string => (item.bytes > 0 ? formatBytes(item.bytes) : 'Size not known yet');

function Figure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col items-end">
      <dt className="text-caption text-ink-2">{label}</dt>
      <dd className="text-body font-semibold tabular-nums">{children}</dd>
    </div>
  );
}

export interface DriveUse {
  freeBytes: number;
  totalBytes: number;
}

/** The amount, and what it does to the drive. */
function Forecast({
  root,
  drive,
  bytes,
  heldBytes,
  count,
  retentionDays,
}: {
  root: string;
  drive: DriveUse | null;
  bytes: number;
  heldBytes: number;
  count: string;
  retentionDays: number | null;
}) {
  const now = bytes - heldBytes;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-end justify-between gap-4">
        <div>
          <p className="text-hero font-semibold tabular-nums">{formatBytes(bytes)}</p>
          <p className="text-body text-ink-2">will be deleted · {count}</p>
        </div>
        {drive === null ? null : (
          <dl className="flex gap-6 pb-1">
            <Figure label={`Free on ${root} now`}>{formatBytes(drive.freeBytes)}</Figure>
            <Figure label="After cleaning">{formatBytes(drive.freeBytes + now)}</Figure>
            {heldBytes > 0 ? (
              <Figure label={`After ${daysText(retentionDays)}`}>{formatBytes(drive.freeBytes + bytes)}</Figure>
            ) : null}
          </dl>
        )}
      </div>
      {drive === null ? null : (
        <UsageBar
          label={`Space on ${root} after cleaning`}
          totalBytes={drive.totalBytes}
          legend={false}
          segments={[
            { id: 'stays', label: 'Stays in use', bytes: drive.totalBytes - drive.freeBytes - bytes, muted: true },
            { id: 'clean', label: 'Will be deleted', bytes },
          ]}
        />
      )}
    </div>
  );
}

/** One item with where it is and what follows from deleting it. */
function PlanItem({ item, owner }: { item: CleanItemPreview; owner: ItemOwner }) {
  return (
    <li className="flex flex-col gap-0.5 border-t border-border py-2 pr-3 pl-11">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 text-body">{itemTitle(item.path, item.about)}</span>
        <span className="shrink-0 text-caption tabular-nums">{sizeText(item)}</span>
      </div>
      <span className="font-mono text-caption break-all text-ink-2">{item.path}</span>
      <span className="text-caption text-ink-2">
        {item.ruleId === 'duplicate-files'
          ? item.recovery.text
          : item.about === undefined
            ? item.evidence
            : explain({ ...item, owner }).after}
      </span>
      {item.recovery.kind === 'regenerate' ? (
        <div className="flex items-center gap-2 text-caption text-ink-2">
          Bring it back with
          <div className="min-w-0 flex-1 text-ink">
            <CopyLine text={item.recovery.text} label={`Copy the rebuild command for ${item.path}`} />
          </div>
        </div>
      ) : null}
    </li>
  );
}

function OwnerRow({ group }: { group: OwnedItems<CleanItemPreview> }) {
  const { owner, items } = group;
  const [first] = items;
  return (
    <li className="border-b border-border last:border-b-0">
      <details className="group">
        <summary className="flex h-11 cursor-pointer list-none items-center gap-3 px-3 -outline-offset-2 hover:bg-surface-hover">
          <OwnerIcon owner={owner} />
          <span className="min-w-0 flex-1 truncate text-body">
            {owner.name}
            <span className="ml-2 text-caption text-ink-2">
              {items.length === 1 && first !== undefined
                ? itemTitle(first.path, first.about)
                : `${formatCount(items.length)} items`}
            </span>
          </span>
          <span className="shrink-0 text-body tabular-nums">{formatBytes(total(items))}</span>
          <ChevronRightIcon
            className="dur-faster size-4 shrink-0 text-ink-2 transition-transform group-open:rotate-90"
            aria-hidden="true"
          />
        </summary>
        <ul>
          {items.slice(0, ITEM_LIST_CAP).map((item) => (
            <PlanItem key={`${item.ruleId}:${item.path}`} item={item} owner={owner} />
          ))}
          {items.length > ITEM_LIST_CAP ? (
            <li className="border-t border-border py-2 pl-11 text-caption text-ink-2">
              And {formatCount(items.length - ITEM_LIST_CAP)} smaller items
            </li>
          ) : null}
        </ul>
      </details>
    </li>
  );
}

function PlanSection({
  title,
  note,
  pill,
  items,
  ownerOf,
}: {
  title: string;
  note: string;
  pill?: ReactNode;
  items: ReadonlyArray<CleanItemPreview>;
  ownerOf: (path: string) => ItemOwner;
}) {
  if (items.length === 0) return null;
  return (
    <section aria-label={title} className="flex flex-col gap-2">
      <div className="flex items-end justify-between gap-3">
        <div className="min-w-0">
          <h3 className="flex items-center gap-2 text-body font-semibold">
            {title}
            {pill}
          </h3>
          <p className="text-caption text-ink-2">{note}</p>
        </div>
        <span className="shrink-0 text-body font-semibold tabular-nums">{formatBytes(total(items))}</span>
      </div>
      <ul aria-label={`${title}, by program`} className="overflow-hidden rounded-overlay border border-border">
        {groupByOwner(items, ownerOf, (item) => item.bytes).map((group) => (
          <OwnerRow key={group.owner.key} group={group} />
        ))}
      </ul>
    </section>
  );
}

/** Items only an administrator can delete. Unticked at first; ticking any of them leads to one Windows prompt. */
function AdminSection({
  items,
  chosen,
  onChosen,
  ownerOf,
}: {
  items: ReadonlyArray<CleanItemPreview>;
  chosen: ReadonlySet<string>;
  onChosen: (next: ReadonlySet<string>) => void;
  ownerOf: (path: string) => ItemOwner;
}) {
  const toggle = (item: CleanItemPreview, on: boolean) => {
    const next = new Set(chosen);
    if (on) next.add(item.path);
    else next.delete(item.path);
    onChosen(next);
  };
  if (items.length === 0) return null;
  return (
    <section aria-label="Needs administrator" className="flex flex-col gap-2">
      <div>
        <h3 className="text-body font-semibold">Needs administrator</h3>
        <p className="text-caption text-ink-2">
          Shared by everyone on this PC. If you tick any of these, Windows asks for your approval once, after everything
          else is done.
        </p>
      </div>
      <ul className="overflow-hidden rounded-overlay border border-border">
        {items.map((item) => (
          <li
            key={`${item.ruleId}:${item.path}`}
            className="flex items-start gap-3 border-b border-border px-3 py-2 last:border-b-0"
          >
            <Checkbox
              checked={chosen.has(item.path)}
              onCheckedChange={(on) => toggle(item, on)}
              aria-label={item.path}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex items-center gap-2 text-body">
                {itemTitle(item.path, item.about)}
                {item.grade === 'review' ? <GradePill grade="review" /> : null}
              </span>
              <span className="font-mono text-caption break-all text-ink-2">{item.path}</span>
              <span className="text-caption text-ink-2">
                {item.about === undefined ? item.evidence : explain({ ...item, owner: ownerOf(item.path) }).after}
                {item.grade === 'review' ? ' Dust checks its age first, and keeps it if it is recent.' : ''}
              </span>
            </div>
            <span className="shrink-0 text-caption tabular-nums">{sizeText(item)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function RefusedItems({ refused }: { refused: CleanPreview['refused'] }) {
  if (refused.length === 0) return null;
  return (
    <details className="group">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-control text-caption text-ink-2 hover:text-ink">
        <ChevronRightIcon
          className="dur-faster size-4 shrink-0 transition-transform group-open:rotate-90"
          aria-hidden="true"
        />
        {refused.length === 1
          ? '1 matching item is not included'
          : `${formatCount(refused.length)} matching items are not included`}
      </summary>
      <ul className="flex flex-col gap-2 pt-2 pl-5">
        {refused.map((entry) => (
          <li key={`${entry.ruleId}:${entry.path}`} className="flex flex-col text-caption text-ink-2">
            <span className="font-mono break-all">{entry.path}</span>
            <span>
              {entry.ruleId === 'duplicate-files' && entry.reason === 'no-longer-offered'
                ? 'Left alone. It changed or is gone, or no unchanged copy would stay.'
                : refusedReasonText(entry.reason)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}

export interface CleanPlanProps {
  preview: CleanPreview;
  /** What will really be cleaned: ordinary items, and the ticked ones that need an administrator. */
  selected: ReadonlyArray<CleanItemPreview>;
  drive: DriveUse | null;
  retentionDays: number | null;
  adminChosen: ReadonlySet<string>;
  onAdminChosen: (next: ReadonlySet<string>) => void;
  ownerOf: (path: string) => ItemOwner;
}

/** What will be deleted, what is kept for undo, and what it does to the drive, before anything happens. */
export function CleanPlan({
  preview,
  selected,
  drive,
  retentionDays,
  adminChosen,
  onAdminChosen,
  ownerOf,
}: CleanPlanProps) {
  if (preview.items.length === 0) return <p className="text-body text-ink-2">There is nothing to clean here.</p>;
  const ordinary = preview.items.filter((item) => !item.adminRequired);
  const held = ordinary.filter(isHeld);
  return (
    <>
      <Forecast
        root={preview.root}
        drive={drive}
        bytes={total(selected)}
        heldBytes={total(held)}
        count={`${formatCount(selected.length)} ${selected.length === 1 ? 'item' : 'items'}`}
        retentionDays={retentionDays}
      />
      <PlanSection
        title="Deleted right away"
        note="The space is free as soon as the clean is done. This cannot be undone."
        items={ordinary.filter((item) => !isHeld(item))}
        ownerOf={ownerOf}
      />
      <PlanSection
        title={`Kept for ${daysText(retentionDays)}`}
        note="Moved aside so you can undo. Deleted after that, or sooner if you empty it."
        pill={<GradePill grade="review" />}
        items={held}
        ownerOf={ownerOf}
      />
      <AdminSection
        items={preview.items.filter((item) => item.adminRequired)}
        chosen={adminChosen}
        onChosen={onAdminChosen}
        ownerOf={ownerOf}
      />
      <RefusedItems refused={preview.refused} />
      <p className="text-caption text-ink-2">
        {preview.items.every((item) => item.ruleId === 'duplicate-files') ? (
          'Each copy is checked again right before it is deleted.'
        ) : preview.source === 'targeted' ? (
          'Sizes were measured just now.'
        ) : (
          <>
            Sizes are from the scan <RelativeTime ms={preview.createdAt - (preview.scanAgeMs ?? 0)} />.
          </>
        )}
      </p>
    </>
  );
}
