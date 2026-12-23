import type { Dirent, Stats } from 'node:fs';
import type { AggregateTree } from '../model/tree';
import type { Marker, NotableFile } from '../model/types';
import type { ProjectRecord } from '../projects/types';
import type { InstalledAppsSnapshot } from '../system/installed-apps';
import type { MatchAbout } from './about';

export type CategoryId = 'temp' | 'recycle-bin' | 'app-caches' | 'logs' | 'large-files' | 'npm-projects';

export type ActionGrade = 'safe' | 'review';

export type Recovery = { kind: 'regenerate'; command: string } | { kind: 'junk'; reason: string };

/**
 * keepNewerThanMs: the target folder itself stays, and only its direct children whose newest change at any depth is
 * older than this are deleted.
 */
export type Action = { kind: 'delete-path'; keepNewerThanMs?: number } | { kind: 'empty-recycle-bin' };

export interface RuleMatch {
  path: string;
  bytes: number;
  grade: ActionGrade;
  recovery: Recovery;
  evidence: string;
  /** What it is, for the explanation in the app. Unset: looked up from the rule. */
  about?: MatchAbout;
  origin?: 'detected';
  /** Only an administrator can delete this. Unset: decided from the path. */
  adminRequired?: boolean;
}

export interface FsProbe {
  exists(path: string): boolean;
  stat(path: string): Stats | null;
  listDirectory(path: string): Dirent[];
  readFile(path: string): string | null;
  /** Up to `limit` entries of a folder, for folders that can be huge. Throws when it cannot be read. */
  listSome?(path: string, limit: number): Dirent[];
  /** The first bytes of a file, or null. */
  readHeader?(path: string, bytes: number): Buffer | null;
}

export interface RuleContext {
  root: string;
  tree: AggregateTree;
  markers: Marker[];
  /** Dumps, logs, temporary files and all very large files. Only set right after a scan. */
  notableFiles?: NotableFile[];
  probe: FsProbe;
  projects?: ProjectRecord[];
  installs?: InstalledAppsSnapshot;
  /** A rule calls this when it could not look, so that "nothing found" is not read as "nothing there". */
  unchecked?: (ruleId: string) => void;
}

export interface Rule {
  id: string;
  category: CategoryId;
  title: string;
  action: Action;
  match(ctx: RuleContext): RuleMatch[] | Promise<RuleMatch[]>;
}
