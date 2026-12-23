import type { DustApi } from '../../../../src/shared/ipc';
import { useDashboardStore } from '../../stores/dashboard';
import { useDevStore } from '../../stores/dev';
import { useDuplicatesStore } from '../../stores/duplicates';
import { useExploreStore } from '../../stores/explore';
import { useResultsStore } from '../../stores/results';

/**
 * Reads everything a clean or a scan changes again: the drive figures, this page's list and Home's totals.
 * The stores are stale-while-revalidate, so without this a screen would keep showing the old numbers.
 */
export async function refreshAfterClean(api: DustApi, root: string): Promise<void> {
  // Folders cached for the explorer describe the disk as it was.
  useExploreStore.getState().reset();
  const results = useResultsStore.getState();
  // Deleted copies leave the list of duplicates, if one was made for this drive.
  const duplicates = useDuplicatesStore.getState();
  const searched = duplicates.root?.toLowerCase() === root.toLowerCase() && duplicates.result !== null;
  await Promise.all([
    useDashboardStore.getState().load(api, true),
    results.load(api, root, true),
    results.loadCategories(api, root, true),
    useDevStore.getState().load(api, root, true),
    searched ? duplicates.load(api, duplicates.root!) : undefined,
  ]);
}
