export interface DuplicateFile {
  path: string;
  modifiedMs: number;
}

/** Files with exactly the same content. Always at least two, and never two names of one file on the disk. */
export interface DuplicateGroup {
  /** The hash of the content. */
  id: string;
  /** The size of one copy. */
  bytes: number;
  /** The newest first: the copy that is kept unless the user picks another one. */
  files: DuplicateFile[];
}

export interface DuplicateProgress {
  phase: 'listing' | 'comparing';
  /** Files of the minimum size found so far. */
  files: number;
  /** Bytes read while comparing, and how many there are to read. 0 while listing. */
  doneBytes: number;
  totalBytes: number;
}

export interface DuplicateSearchResult {
  /** The most space first. */
  groups: DuplicateGroup[];
  /** Files that were looked at. */
  files: number;
  /** Files that could not be read or changed while they were read. */
  skipped: number;
  /** The user stopped it. The groups are complete, but there can be more. */
  stopped: boolean;
}

export interface DuplicateSearchRequest {
  /** Folders to look through. */
  folders: string[];
  /** Files elsewhere that count as well, such as the listed large files. */
  extraFiles: string[];
  /** Never entered: synced folders, where a delete reaches every device, and Dust's own. */
  excluded: string[];
  minBytes?: number;
}
