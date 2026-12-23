// Windows marks more than links with a "reparse tag": files of a cloud service and deduplicated files have one too, and
// those are real. The tag itself says which it is, so no list of programs is needed. The Rust scanner has the same rules
// in native/scanner/src/dirinfo.rs.

/** Set by Microsoft's definition when the entry is only another name for something else: links, junctions, mounts. */
const NAME_SURROGATE = 0x2000_0000;

/** IO_REPARSE_TAG_CLOUD and its fifteen variants, which differ in one digit. */
const CLOUD_TAG = 0x9000_001a;
const CLOUD_TAG_MASK = 0xffff_0fff;

/** OFFLINE, RECALL_ON_OPEN and RECALL_ON_DATA_ACCESS: the content may be somewhere else. */
const RECALL_ATTRIBUTES = 0x1000 | 0x4_0000 | 0x40_0000;

/** For an entry with the reparse attribute. A tag that could not be read (0) counts as a link: nothing is followed. */
export function isLinkTag(tag: number): boolean {
  return tag === 0 || (tag & NAME_SURROGATE) !== 0;
}

/** A file that a cloud service keeps the same on every device. */
export function isCloudTag(tag: number): boolean {
  return (tag & CLOUD_TAG_MASK) >>> 0 === CLOUD_TAG;
}

/**
 * Whether another program looks after this entry, so that deleting it can delete it on other devices as well. For a
 * folder any tag of a real folder counts; for a file only a cloud tag, since deduplicated files are ordinary files.
 */
export function isManagedEntry(tag: number, isFolder: boolean): boolean {
  return isFolder ? !isLinkTag(tag) : isCloudTag(tag);
}

/** The file has a size, but its content is not on this disk. */
export function isContentElsewhere(attributes: number, allocated: number): boolean {
  return allocated === 0 && (attributes & RECALL_ATTRIBUTES) !== 0;
}
