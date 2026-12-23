import type { DevProject } from '../../../../src/shared/ipc';
import { cn } from '../../lib/cn';
import {
  TYPE_LABELS,
  activitySourceText,
  isSelectable,
  plainReason,
  projectSubline,
  quietFor,
} from '../../lib/developer';
import { formatBytes } from '../../lib/format';
import { Badge } from '../../ui/Badge';
import { Button } from '../../ui/Button';
import { Checkbox } from '../../ui/Checkbox';
import { CodeIcon, LockIcon, PackageIcon } from '../../ui/icons';

export interface ProjectRowProps {
  project: DevProject;
  maxBytes: number;
  selected: boolean;
  onToggle: (id: string) => void;
  onPin: (project: DevProject, pinned: boolean) => void;
}

/** Says whether a project's folder can be brought back: a word and a dot, never colour alone. */
function RestorablePill({ grade, reason }: { grade: 'green' | 'yellow'; reason?: string }) {
  const green = grade === 'green';
  return (
    <span
      title={reason}
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-caption font-semibold',
        green ? 'bg-safe-soft text-safe' : 'bg-review-soft text-review',
      )}
    >
      <span className={cn('size-1.5 rounded-full', green ? 'bg-safe' : 'bg-review')} aria-hidden="true" />
      {green ? 'Can be rebuilt' : 'Check first'}
    </span>
  );
}

export function ProjectRow({ project, maxBytes, selected, onToggle, onPin }: ProjectRowProps) {
  const selectable = isSelectable(project);
  const subline = projectSubline(project);
  // The row has room for one line; the tooltip also names the folders that would be deleted.
  const sublineTitle = [subline, ...project.nodeModulesPaths].join('\n');
  const reason =
    project.grade === 'yellow' && project.reasons.length > 0
      ? [...new Set(project.reasons.map(plainReason))].join(' ')
      : undefined;
  const Icon = project.pinned ? LockIcon : project.kind === 'orphaned-node-modules' ? PackageIcon : CodeIcon;
  const share = maxBytes > 0 ? Math.max((project.nodeModulesBytes / maxBytes) * 100, 2) : 0;
  return (
    <div
      className={cn(
        'flex h-14 items-center gap-3 border-t border-border px-4 pl-9 hover:bg-surface-hover',
        selected && 'bg-accent-soft',
      )}
    >
      <span className="flex w-5 shrink-0 justify-center">
        {selectable ? (
          <Checkbox
            checked={selected}
            onCheckedChange={() => onToggle(project.id)}
            aria-label={`Select ${project.name}`}
          />
        ) : null}
      </span>
      <Icon className="size-5 shrink-0 text-ink-2" aria-hidden="true" />
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-2">
          <span className={cn('truncate text-body font-semibold', project.pinned && 'text-ink-2')} title={project.path}>
            {project.name}
          </span>
          <Badge className="shrink-0">{TYPE_LABELS[project.type]}</Badge>
          {project.kind === 'monorepo' ? (
            <Badge>{project.workspaceCount > 0 ? `${project.workspaceCount} workspaces` : 'Monorepo'}</Badge>
          ) : null}
          {project.packageManager.length > 0 && project.packageManager !== 'unknown' ? (
            <span className="hidden shrink-0 text-caption text-ink-2 md:inline">{project.packageManager}</span>
          ) : null}
        </p>
        <p className="truncate font-mono text-caption text-ink-2" title={sublineTitle}>
          {subline}
        </p>
      </div>
      <span
        className="hidden w-40 shrink-0 text-right text-caption text-ink-2 lg:block"
        title={activitySourceText(project)}
      >
        {quietFor(project.activityMs)}
      </span>
      <span
        className="hidden h-1 w-20 shrink-0 overflow-hidden rounded-control bg-surface-pressed sm:block"
        aria-hidden="true"
      >
        <span
          className={cn('block h-full', selectable ? 'bg-accent' : 'bg-border-strong')}
          style={{ width: `${share}%` }}
        />
      </span>
      <span className="w-20 shrink-0 text-right text-body font-semibold tabular-nums">
        {formatBytes(project.nodeModulesBytes)}
      </span>
      <span className="hidden w-32 shrink-0 justify-end md:flex">
        {project.pinned ? (
          <Badge>Kept</Badge>
        ) : project.offered ? (
          <RestorablePill grade={project.grade === 'yellow' ? 'yellow' : 'green'} reason={reason} />
        ) : (
          <Badge>Not offered</Badge>
        )}
      </span>
      <Button
        variant="subtle"
        aria-label={`${project.pinned ? 'Stop keeping' : 'Keep'} ${project.name}`}
        title={project.pinned ? 'Offer this project for cleanup again' : 'Never offer this project for cleanup'}
        onClick={() => onPin(project, !project.pinned)}
      >
        {project.pinned ? 'Stop keeping' : 'Keep'}
      </Button>
    </div>
  );
}
