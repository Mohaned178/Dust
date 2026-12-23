import type { CategoryId } from '@dust/core';
import { CacheIcon, CodeIcon, DeleteIcon, DocumentIcon, WarningIcon } from '../ui/icons';
import type { IconComponent } from '../ui/icons';

/** Plain-language names and one-line explanations for the cleanup categories. */
export const CATEGORY_COPY: Record<CategoryId, { name: string; description: string }> = {
  temp: { name: 'Temporary files', description: 'Files that Windows, apps and installers leave behind.' },
  'recycle-bin': { name: 'Recycle Bin', description: 'Deleted files that still take up space.' },
  'app-caches': { name: 'Caches', description: 'Data that programs download or build again when they need it.' },
  logs: { name: 'Logs and crash files', description: 'Records of problems. Only needed to look into one.' },
  'large-files': {
    name: 'Large files',
    description: 'Your own files of 100 MB or more. Only you know if you need them.',
  },
  'npm-projects': {
    name: 'Project dependencies',
    description: 'node_modules folders in projects you have not used for a while.',
  },
};

export function categoryName(id: CategoryId): string {
  return CATEGORY_COPY[id].name;
}

/** The 20px glyph for each category's row. */
export const CATEGORY_ICONS: Record<CategoryId, IconComponent> = {
  temp: DocumentIcon,
  'recycle-bin': DeleteIcon,
  'app-caches': CacheIcon,
  logs: WarningIcon,
  'large-files': DocumentIcon,
  'npm-projects': CodeIcon,
};

/** What Quick clean covers, in plain words. It never includes project dependencies. */
export const QUICK_CLEAN_NOTE =
  'Quick clean covers temporary files, the Recycle Bin, caches, logs and crash files. It only takes what is safe, and never touches project dependencies.';
