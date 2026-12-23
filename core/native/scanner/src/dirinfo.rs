//! Reads FILE_FULL_DIR_INFO records out of a page returned by Windows. Safe
//! code only: every offset and length is checked against the page.

const NEXT_ENTRY_OFFSET: usize = 0;
const LAST_WRITE_TIME: usize = 24;
const END_OF_FILE: usize = 40;
const ALLOCATION_SIZE: usize = 48;
const FILE_ATTRIBUTES: usize = 56;
const FILE_NAME_LENGTH: usize = 60;
/// The size of the extended attributes. For a reparse point it holds the tag instead.
const EA_SIZE: usize = 64;
const FILE_NAME: usize = 68;

const ATTRIBUTE_DIRECTORY: u32 = 0x10;
const ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
/// OFFLINE, RECALL_ON_OPEN and RECALL_ON_DATA_ACCESS: the content may be somewhere else.
const ATTRIBUTES_RECALL: u32 = 0x1000 | 0x4_0000 | 0x40_0000;

// Windows marks more than links with a "reparse tag": files of a cloud service
// and deduplicated files have one too, and those are real. The same rules as
// core/src/scanner/reparse.ts.

/// Set when the entry is only another name for something else: links, junctions, mounts.
const NAME_SURROGATE: u32 = 0x2000_0000;
/// IO_REPARSE_TAG_CLOUD and its fifteen variants, which differ in one digit.
const CLOUD_TAG: u32 = 0x9000_001a;
const CLOUD_TAG_MASK: u32 = 0xffff_0fff;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    File,
    Dir,
    Link,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Entry {
    pub kind: Kind,
    pub size: u64,
    pub allocated: u64,
    /// Last write time in Windows ticks (100 ns since 1601).
    pub modified: u64,
    /// Another program looks after it, so deleting it can delete it on other devices as well.
    pub managed: bool,
}

/// A tag that could not be read (0) counts as a link: nothing is followed.
fn is_link_tag(tag: u32) -> bool {
    tag == 0 || tag & NAME_SURROGATE != 0
}

fn is_cloud_tag(tag: u32) -> bool {
    tag & CLOUD_TAG_MASK == CLOUD_TAG
}

/// For an entry with the reparse attribute. For a folder any tag of a real
/// folder counts; for a file only a cloud tag, since deduplicated files are
/// ordinary files.
fn is_managed_entry(tag: u32, is_folder: bool) -> bool {
    if is_folder {
        !is_link_tag(tag)
    } else {
        is_cloud_tag(tag)
    }
}

/// The file has a size, but its content is not on this disk.
fn is_content_elsewhere(attributes: u32, allocated: u64) -> bool {
    allocated == 0 && attributes & ATTRIBUTES_RECALL != 0
}

/// Walks the records of one page.
pub struct Entries<'a> {
    page: &'a [u8],
    offset: Option<usize>,
    /// Set when a record points outside the page; the rest is not read.
    pub malformed: bool,
}

fn u32_at(page: &[u8], at: usize) -> Option<u32> {
    let bytes = page.get(at..at.checked_add(4)?)?;
    Some(u32::from_le_bytes(bytes.try_into().ok()?))
}

fn u64_at(page: &[u8], at: usize) -> Option<u64> {
    let bytes = page.get(at..at.checked_add(8)?)?;
    Some(u64::from_le_bytes(bytes.try_into().ok()?))
}

impl<'a> Entries<'a> {
    pub fn new(page: &'a [u8]) -> Self {
        Entries {
            page,
            offset: Some(0),
            malformed: false,
        }
    }

    /// Reads the next record except "." and "..", putting its name in `name`.
    /// Names are kept as raw UTF-16, so unpaired surrogates survive.
    pub fn next_into(&mut self, name: &mut Vec<u16>) -> Option<Entry> {
        loop {
            let offset = self.offset?;
            let Some(entry) = self.read_at(offset, name) else {
                self.malformed = true;
                self.offset = None;
                return None;
            };
            if !is_dot(name) {
                return Some(entry);
            }
        }
    }

    fn read_at(&mut self, offset: usize, name: &mut Vec<u16>) -> Option<Entry> {
        let page = self.page;
        let name_bytes = u32_at(page, offset.checked_add(FILE_NAME_LENGTH)?)? as usize;
        let name_start = offset + FILE_NAME;
        let raw = page.get(name_start..name_start.checked_add(name_bytes)?)?;
        name.clear();
        name.extend(raw.as_chunks::<2>().0.iter().map(|unit| u16::from_le_bytes(*unit)));

        let attributes = u32_at(page, offset + FILE_ATTRIBUTES)?;
        let tag = if attributes & ATTRIBUTE_REPARSE_POINT != 0 {
            Some(u32_at(page, offset + EA_SIZE)?)
        } else {
            None
        };
        let is_folder = attributes & ATTRIBUTE_DIRECTORY != 0;
        let kind = if tag.is_some_and(is_link_tag) {
            Kind::Link
        } else if is_folder {
            Kind::Dir
        } else {
            Kind::File
        };
        let mut size = u64_at(page, offset + END_OF_FILE)?;
        let allocated = u64_at(page, offset + ALLOCATION_SIZE)?;
        if kind == Kind::File && is_content_elsewhere(attributes, allocated) {
            size = 0;
        }
        let entry = Entry {
            kind,
            size,
            allocated,
            modified: u64_at(page, offset + LAST_WRITE_TIME)?,
            managed: tag.is_some_and(|tag| is_managed_entry(tag, is_folder)),
        };

        // The step is unsigned and never zero here, so the walk always moves
        // forward and ends at the page boundary at the latest.
        self.offset = match u32_at(page, offset + NEXT_ENTRY_OFFSET)? {
            0 => None,
            step => Some(offset.checked_add(step as usize)?),
        };
        Some(entry)
    }
}

fn is_dot(name: &[u16]) -> bool {
    const DOT: u16 = b'.' as u16;
    name == [DOT] || name == [DOT, DOT]
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn record(name: &[u16], attributes: u32, size: u64, allocated: u64, modified: u64) -> Vec<u8> {
        let mut out = vec![0u8; FILE_NAME];
        out[LAST_WRITE_TIME..LAST_WRITE_TIME + 8].copy_from_slice(&modified.to_le_bytes());
        out[END_OF_FILE..END_OF_FILE + 8].copy_from_slice(&size.to_le_bytes());
        out[ALLOCATION_SIZE..ALLOCATION_SIZE + 8].copy_from_slice(&allocated.to_le_bytes());
        out[FILE_ATTRIBUTES..FILE_ATTRIBUTES + 4].copy_from_slice(&attributes.to_le_bytes());
        out[FILE_NAME_LENGTH..FILE_NAME_LENGTH + 4].copy_from_slice(&(name.len() as u32 * 2).to_le_bytes());
        out.extend(name.iter().flat_map(|unit| unit.to_le_bytes()));
        while !out.len().is_multiple_of(8) {
            out.push(0);
        }
        out
    }

    /// A record of a reparse point, which carries its tag.
    pub fn tagged(name: &str, attributes: u32, tag: u32, size: u64, allocated: u64) -> Vec<u8> {
        let mut out = record(&utf16(name), attributes | ATTRIBUTE_REPARSE_POINT, size, allocated, 1);
        out[EA_SIZE..EA_SIZE + 4].copy_from_slice(&tag.to_le_bytes());
        out
    }

    pub fn page(records: &[Vec<u8>]) -> Vec<u8> {
        let mut out = Vec::new();
        for (index, record) in records.iter().enumerate() {
            let start = out.len();
            out.extend_from_slice(record);
            if index + 1 < records.len() {
                out[start..start + 4].copy_from_slice(&(record.len() as u32).to_le_bytes());
            }
        }
        out
    }

    fn utf16(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    fn collect(page: &[u8]) -> (Vec<(Vec<u16>, Entry)>, bool) {
        let mut entries = Entries::new(page);
        let mut name = Vec::new();
        let mut out = Vec::new();
        while let Some(entry) = entries.next_into(&mut name) {
            out.push((name.clone(), entry));
        }
        (out, entries.malformed)
    }

    #[test]
    fn reads_kinds_sizes_and_skips_dot_entries() {
        let lone_surrogate = vec![0xd800, b'x' as u16];
        let page = page(&[
            record(&utf16("."), 0x10, 0, 0, 0),
            record(&utf16(".."), 0x10, 0, 0, 0),
            record(&utf16("a.txt"), 0x20, 5_000_000_000, 5_000_003_584, 42),
            record(&utf16("sub"), 0x10, 0, 0, 7),
            record(&utf16("junction"), 0x410, 0, 0, 7),
            record(&lone_surrogate, 0x20, 1, 0, 1),
        ]);
        let (entries, malformed) = collect(&page);
        assert!(!malformed);
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0].0, utf16("a.txt"));
        assert_eq!(
            entries[0].1,
            Entry {
                kind: Kind::File,
                size: 5_000_000_000,
                allocated: 5_000_003_584,
                modified: 42,
                managed: false
            }
        );
        assert_eq!(entries[1].1.kind, Kind::Dir);
        assert_eq!(entries[2].1.kind, Kind::Link);
        assert_eq!(entries[3].0, lone_surrogate);
    }

    #[test]
    fn tells_links_from_real_entries_by_their_tag() {
        let page = page(&[
            tagged("junction", 0x10, 0xa000_0003, 0, 0),
            tagged("symlink", 0x20, 0xa000_000c, 0, 0),
            tagged("cloud folder", 0x10, 0x9000_701a, 0, 0),
            tagged("cloud file", 0x20, 0x9000_701a, 9, 4096),
            tagged("dedup", 0x20, 0x8000_0013, 9, 4096),
            tagged("unknown", 0x10, 0, 0, 0),
            record(&utf16("plain"), 0x10, 0, 0, 1),
        ]);
        let (entries, malformed) = collect(&page);
        assert!(!malformed);
        assert_eq!(
            entries
                .iter()
                .map(|(_, entry)| (entry.kind, entry.managed))
                .collect::<Vec<_>>(),
            [
                (Kind::Link, false),
                (Kind::Link, false),
                (Kind::Dir, true),
                (Kind::File, true),
                (Kind::File, false),
                (Kind::Link, false),
                (Kind::Dir, false),
            ]
        );
    }

    #[test]
    fn gives_no_size_to_content_that_is_elsewhere() {
        let page = page(&[
            tagged("offline", 0x1000, 0x9000_001a, 9, 0),
            record(&utf16("recall on open"), 0x4_0000, 9, 0, 1),
            record(&utf16("recall on access"), 0x40_0000, 9, 0, 1),
            record(&utf16("here"), 0x40_0000, 9, 4096, 1),
            record(&utf16("small"), 0x20, 9, 0, 1),
        ]);
        let sizes: Vec<_> = collect(&page).0.iter().map(|(_, entry)| entry.size).collect();
        assert_eq!(sizes, [0, 0, 0, 9, 9]);
    }

    #[test]
    fn stops_at_a_name_longer_than_the_page() {
        let mut bytes = page(&[
            record(&utf16("ok"), 0x20, 1, 0, 1),
            record(&utf16("bad"), 0x20, 1, 0, 1),
        ]);
        let second = record(&utf16("ok"), 0x20, 1, 0, 1).len();
        for length in [u32::MAX, 5_000] {
            bytes[second + FILE_NAME_LENGTH..second + FILE_NAME_LENGTH + 4].copy_from_slice(&length.to_le_bytes());
            let (entries, malformed) = collect(&bytes);
            assert_eq!(entries.len(), 1);
            assert!(malformed);
        }
    }

    #[test]
    fn stops_at_a_next_offset_outside_the_page() {
        for step in [u32::MAX, 100_000] {
            let mut bytes = page(&[record(&utf16("ok"), 0x20, 1, 0, 1)]);
            bytes[..4].copy_from_slice(&step.to_le_bytes());
            let (entries, malformed) = collect(&bytes);
            assert_eq!(entries.len(), 1);
            assert!(malformed);
        }
    }

    #[test]
    fn survives_every_truncation_and_an_empty_page() {
        let bytes = page(&[
            record(&utf16("one"), 0x20, 1, 0, 1),
            record(&utf16("two"), 0x10, 1, 0, 1),
        ]);
        for length in 0..bytes.len() {
            collect(&bytes[..length]);
        }
        assert!(collect(&[]).1);
    }
}
