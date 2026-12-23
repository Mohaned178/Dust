export type NodeKind = 'file' | 'dir' | 'link';

export interface Entry {
  name: string;
  kind: NodeKind;
  size: number;
  mtimeMs: number;
  /** On-disk allocation when the enumerator reports it; otherwise derived from the cluster size. */
  allocated?: number;
  /** Another program, like a cloud service, looks after it. See isManagedEntry in src/scanner/reparse.ts. */
  managed?: boolean;
}

export interface FolderRecord {
  path: string;
  bytes: number;
  allocatedBytes: number;
  fileCount: number;
  folderCount: number;
  linkCount: number;
  newestMtimeMs: number;
  errorCount: number;
  partial: boolean;
}

/** Cargo.toml, *.csproj, pom.xml, build.gradle and the like, pyproject.toml or requirements.txt. */
export type ProjectFileKind = 'cargo-toml' | 'csproj' | 'pom-xml' | 'gradle-build' | 'pyproject';

export interface Marker {
  /**
   * cachedir-tag: a file named CACHEDIR.TAG, which marks its folder as a cache. Its content is not checked.
   * managed-folder: another program looks after the folder, or after a file directly in it, so nothing in it may be
   * offered for deleting. The path is the folder itself.
   * The ProjectFileKind ones are files that make their folder a project; see src/scanner/project-files.ts.
   */
  kind: 'package-json' | 'node-modules' | 'git-dir' | 'cachedir-tag' | 'managed-folder' | ProjectFileKind;
  path: string;
}

/** A dump, log or temporary file of at least 1 MB, or any file of at least 100 MB. See src/scanner/notable-files.ts. */
export interface NotableFile {
  path: string;
  size: number;
  mtimeMs: number;
}

export interface ProgressUpdate {
  filesScanned: number;
  bytesSeen: number;
  currentPath: string;
  dirsCompleted: number;
  errors: number;
  /** The largest folders directly in the root by what has been read of them. Only the native scanner knows. */
  areas?: Array<{ name: string; bytes: number }>;
}
