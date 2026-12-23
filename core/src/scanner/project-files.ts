import type { ProjectFileKind } from '../model/types';

const BY_NAME: ReadonlyMap<string, ProjectFileKind> = new Map([
  ['cargo.toml', 'cargo-toml'],
  ['pom.xml', 'pom-xml'],
  ['build.gradle', 'gradle-build'],
  ['build.gradle.kts', 'gradle-build'],
  ['settings.gradle', 'gradle-build'],
  ['settings.gradle.kts', 'gradle-build'],
  ['pyproject.toml', 'pyproject'],
  ['requirements.txt', 'pyproject'],
]);

// Runs for every file on a drive, so most names are turned down by their last letter and length,
// before they are lowercased. No name ends in a letter that a non-ASCII character lowercases to.
function mayMatch(name: string): boolean {
  const length = name.length;
  if (length < 7) return false;
  switch (name.charCodeAt(length - 1) | 32) {
    case 0x6a: // j
      return true;
    case 0x6c: // l
      return length === 7 || length === 10 || length === 14;
    case 0x65: // e
      return length === 12 || length === 15;
    case 0x73: // s
      return length === 16 || length === 19;
    case 0x74: // t
      return length === 16;
    default:
      return false;
  }
}

/** What kind of project a file with this name belongs to. The Rust scanner has the same list in names.rs. */
export function projectFileKind(name: string): ProjectFileKind | null {
  if (!mayMatch(name)) return null;
  const lower = name.toLowerCase();
  if (lower.endsWith('.csproj')) return 'csproj';
  return BY_NAME.get(lower) ?? null;
}
