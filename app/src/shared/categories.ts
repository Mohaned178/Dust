import type { CategoryId } from '@dust/core';

export const CATEGORY_ORDER: CategoryId[] = [
  'temp',
  'recycle-bin',
  'app-caches',
  'logs',
  'large-files',
  'npm-projects',
];

export const CATEGORY_LABELS: Record<CategoryId, string> = {
  temp: 'Temp',
  'recycle-bin': 'Recycle Bin',
  'app-caches': 'Caches',
  logs: 'Logs and crash files',
  'large-files': 'Large files',
  'npm-projects': 'Project folders',
};

/** One-line plain-language explanation shown when a category card is engaged. */
export const CATEGORY_DESCRIPTIONS: Record<CategoryId, string> = {
  temp: 'Temporary files and leftover installers',
  'recycle-bin': 'Deleted files still taking up space',
  'app-caches': 'Data programs download or build again',
  logs: 'Records of problems and crashes',
  'large-files': 'Your own files of 100 MB or more',
  'npm-projects': 'Packages and build folders of projects you no longer use',
};

/**
 * Canonical scope of the Dashboard "Reclaimable" figure: every byte Dust's rules
 * matched across all cleanup categories, including project folders. The Results and
 * Quick Clean figures are subsets of this total and label themselves as such.
 */
export const RECLAIMABLE_SCOPE_NOTE = 'All cleanup categories, including project folders.';

/** Results shows the safe contributor subset of the canonical total. */
export const RESULTS_SCOPE_NOTE = 'Safe items by default; project folders are included.';

/**
 * What the matches add up to as space that can be cleaned. Large files are the user's own: listed for their size, not
 * because they are unnecessary, so they are never part of such a total.
 */
export function cleanableBytes(categories: ReadonlyArray<{ category: string; bytes: number }>): number {
  return categories.reduce((sum, entry) => sum + (entry.category === 'large-files' ? 0 : entry.bytes), 0);
}

/** The categories Quick Clean covers — a subset that never includes project folders. */
export const QUICK_CLEAN_CATEGORY_IDS: CategoryId[] = ['temp', 'recycle-bin', 'app-caches', 'logs'];

function labelList(ids: CategoryId[]): string {
  const labels = ids.map((id) => CATEGORY_LABELS[id]);
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')}, and ${labels[labels.length - 1]}`;
}

/** Quick Clean's reconciliation line for its plan figure. */
export const QUICK_CLEAN_SCOPE_NOTE = `Quick Clean covers ${labelList(QUICK_CLEAN_CATEGORY_IDS)} — it never includes project folders.`;

export function isCategoryId(value: string): value is CategoryId {
  return (CATEGORY_ORDER as string[]).includes(value);
}
