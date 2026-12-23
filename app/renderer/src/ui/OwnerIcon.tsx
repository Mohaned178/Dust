import { useState } from 'react';
import type { ItemOwner } from '../../../src/shared/ipc';
import { cn } from '../lib/cn';
import { useOwnersStore } from '../stores/owners';
import { FolderIcon, WindowIcon } from './icons';

const SIZES = { sm: 'size-5', lg: 'size-8' } as const;

/** The program's own icon. Without one: a window for Windows, a folder for a folder, a letter for an app. */
export function OwnerIcon({ owner, size = 'sm' }: { owner: ItemOwner; size?: keyof typeof SIZES }) {
  const src = useOwnersStore((state) => (owner.appId === undefined ? undefined : state.icons.get(owner.appId)));
  const [failed, setFailed] = useState<string | null>(null);
  if (src !== undefined && src !== failed) {
    return (
      <img
        src={src}
        alt=""
        draggable={false}
        onError={() => setFailed(src)}
        className={cn('shrink-0 object-contain', SIZES[size])}
      />
    );
  }
  if (owner.kind === 'windows' || owner.kind === 'folder') {
    const Icon = owner.kind === 'windows' ? WindowIcon : FolderIcon;
    return (
      <Icon
        className={cn('shrink-0', SIZES[size], owner.kind === 'windows' ? 'text-accent' : 'text-ink-3')}
        aria-hidden="true"
      />
    );
  }
  return (
    <span
      aria-hidden="true"
      className={cn(
        'flex shrink-0 items-center justify-center rounded-control bg-surface-pressed font-semibold text-ink-2',
        SIZES[size],
        size === 'sm' ? 'text-caption' : 'text-body',
      )}
    >
      {owner.name.trim().charAt(0).toUpperCase() || '?'}
    </span>
  );
}
