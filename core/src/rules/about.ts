/**
 * What an item is, in a form that can be saved and translated. The words for each kind are in the app
 * (renderer/src/lib/explain.ts), which must have an entry for every kind here.
 */
export const ABOUT_KINDS = [
  'web-data',
  'web-scripts',
  'graphics',
  'tagged-cache',
  'downloads',
  'downloads-personal',
  'downloads-place',
  'named-cache',
  'thumbnails',
  'icons',
  'temp',
  'named-temp',
  'large-temp',
  'installer',
  'crash-files',
  'app-crashes',
  'system-crash',
  'error-reports',
  'logs',
  'large-log',
  'setup-logs',
  'large-file',
  'recycle-bin',
  'node-modules',
] as const;

export type AboutKind = (typeof ABOUT_KINDS)[number];

export interface MatchAbout {
  kind: AboutKind;
  /** Facts from the scan. Left out when they are not known. */
  files?: number;
  newestMs?: number;
  /** The most common file endings, without the dot. */
  types?: string[];
}

const RULE_KINDS: Record<string, AboutKind> = {
  'system-temp': 'temp',
  'recycle-bin': 'recycle-bin',
  'npm-project-modules': 'node-modules',
  'crash-dumps': 'app-crashes',
  'error-reports': 'error-reports',
  'system-crash-dumps': 'system-crash',
  'setup-logs': 'setup-logs',
  'large-files': 'large-file',
};

/**
 * What a match is, also when its rule finds only one kind of thing or it comes from an older saved scan. Undefined for
 * an old match that could be several things: then the app says that a new scan is needed, and does not guess.
 */
export function aboutMatch(ruleId: string, path: string, about?: MatchAbout): MatchAbout | undefined {
  if (about !== undefined) return about;
  if (ruleId === 'explorer-caches') return { kind: /[\\/]iconcache_[^\\/]*$/i.test(path) ? 'icons' : 'thumbnails' };
  return Object.hasOwn(RULE_KINDS, ruleId) ? { kind: RULE_KINDS[ruleId]! } : undefined;
}
