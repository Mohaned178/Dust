import { useEffect } from 'react';
import { create } from 'zustand';
import type { DustApi, ItemOwner } from '../../../src/shared/ipc';
import { useApi } from '../lib/api';
import { leafOf } from '../lib/paths';

/** Whose files each item is, and the icons of those programs. Asked for once per path. */
interface OwnersStore {
  owners: ReadonlyMap<string, ItemOwner>;
  icons: ReadonlyMap<string, string>;
  load: (api: DustApi, paths: readonly string[]) => Promise<void>;
}

/** Used until the answer arrives, and when there is none: the name of the folder itself. */
export function fallbackOwner(path: string): ItemOwner {
  return { key: `folder:${path.toLowerCase()}`, name: leafOf(path), kind: 'folder', within: '' };
}

const initial = () => ({ owners: new Map<string, ItemOwner>(), icons: new Map<string, string>() });
const asked = new Set<string>();

export const useOwnersStore = create<OwnersStore>()((set, get) => ({
  ...initial(),
  load: async (api, paths) => {
    const missing = [...new Set(paths)].filter((path) => !get().owners.has(path));
    if (missing.length === 0) return;
    const found = await api.getItemOwners(missing).catch(() => missing.map(fallbackOwner));
    set((state) => {
      const owners = new Map(state.owners);
      missing.forEach((path, index) => owners.set(path, found[index] ?? fallbackOwner(path)));
      return { owners };
    });
    const apps = [...new Set(found.flatMap((owner) => (owner.appId === undefined ? [] : [owner.appId])))];
    const fresh = apps.filter((id) => !asked.has(id));
    if (fresh.length === 0) return;
    fresh.forEach((id) => asked.add(id));
    // Names are enough to show the list; the icons follow when Windows has given them.
    void api.getAppIcons(fresh).then(
      (icons) => set((state) => ({ icons: new Map([...state.icons, ...Object.entries(icons)]) })),
      () => fresh.forEach((id) => asked.delete(id)),
    );
  },
}));

/** The owners of these items, or null until all of them are known. */
export function useOwners(paths: readonly string[] | null): ReadonlyMap<string, ItemOwner> | null {
  const api = useApi();
  const owners = useOwnersStore((state) => state.owners);
  const load = useOwnersStore((state) => state.load);
  useEffect(() => {
    if (paths !== null) void load(api, paths);
  }, [api, load, paths]);
  return paths !== null && paths.every((path) => owners.has(path)) ? owners : null;
}

export function resetOwnersStore(): void {
  asked.clear();
  useOwnersStore.setState(initial());
}
