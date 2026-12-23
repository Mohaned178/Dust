/** The last part of a path: the name of the file or folder itself. */
export function leafOf(path: string): string {
  return path.split('\\').filter(Boolean).pop() ?? path;
}

/** Shortens a long path in the middle, where the start and the end both say something. */
export function middleTruncate(path: string, max = 72): string {
  if (path.length <= max) return path;
  const keep = max - 1;
  const head = Math.ceil(keep * 0.4);
  return `${path.slice(0, head)}…${path.slice(path.length - (keep - head))}`;
}
