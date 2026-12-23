import type { DustApi } from '../../../src/shared/ipc';
import { useDashboardStore } from '../stores/dashboard';
import { useResultsStore } from '../stores/results';
import { useNavStore } from './nav';

/**
 * Dust can restart as administrator to finish an uninstall. The backend leaves a hint behind; this opens the page
 * once and parks the hint in its navigation parameters for that page to use.
 * Call it once at startup.
 */
export async function applyLaunchHints(api: DustApi): Promise<void> {
  const uninstall = await api.getUninstallLaunchHint().catch(() => null);
  if (uninstall !== null && uninstall.open) useNavStore.getState().navigate('apps', { hint: uninstall });
}

/**
 * Asks for what Home shows before Home has loaded, so the requests overlap with loading the page. The scan totals
 * are the slow one on a cold start, and asking first puts them ahead of the tiles' requests in the backend's queue.
 */
export async function prefetchHome(api: DustApi): Promise<void> {
  await useDashboardStore.getState().load(api);
  const system = useDashboardStore.getState().dashboard.data?.volumes.find((volume) => volume.role === 'system');
  if (system !== undefined && system.lastAnalyzedAt !== null) {
    await useResultsStore.getState().loadCategories(api, system.root);
  }
}
