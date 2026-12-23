/**
 * 'virtual-disk' and 'old-windows' are only shown: large, but not for Dust to delete.
 * 'curated-leftover' and 'app-matched' only come from scans saved by older versions.
 */
export type CacheFindingKind =
  'curated-leftover' | 'app-matched' | 'app-leftover' | 'unrecognized' | 'virtual-disk' | 'old-windows';

export interface CacheFinding {
  path: string;
  bytes: number;
  kind: CacheFindingKind;
  grade: 'safe' | 'review';
  label: string;
  reason: string;
}
