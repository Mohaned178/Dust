//! The binary format read by core/src/scan/native-scan.ts. All numbers are
//! little-endian.
//!
//! Output: "DUSTSCAN", version u32, then frames of (type u8, length u32,
//! payload):
//!   1 progress  files f64, bytes f64, folders u32, errors u32, areas u32,
//!               then for each area bytes f64, name length u16, name UTF-16,
//!               and at the end the path that is being read, UTF-16
//!   2 tree      operations, never split between frames
//!   3 end       aborted u8, folders u32, markers u32, notable files u32,
//!               files f64, bytes f64, errors u32
//!   4 notable   files in their final order, never split between frames:
//!               size f64, modified f64, path length u16, path UTF-16
//!
//! Tree operations replay a walk of the tree. The first byte holds the
//! operation in its low 4 bits and flags in the high 4:
//!   1 enter     flags: 16 wide name, 32 node_modules marker, 64 .git marker,
//!               128 managed folder
//!               name length u16, name (Latin-1, or UTF-16 when wide)
//!   2 leave     flag: 16 partial
//!               bytes f64, allocated f64, newest f64, files u32, folders u32,
//!               links u32, errors u32
//!   3 package   a package.json; flag: 16 wide name; name as for enter
//!   4 cache tag a CACHEDIR.TAG; the same fields
//!   5 cargo     a Cargo.toml; the same fields
//!   6 csproj    a *.csproj; the same fields
//!   7 pom       a pom.xml; the same fields
//!   8 gradle    a build.gradle(.kts) or settings.gradle(.kts); the same fields
//!   9 pyproject a pyproject.toml or requirements.txt; the same fields
//!
//! Input: "DUSTREQ1", then the root, the excluded names and the excluded
//! paths. A text is a unit count u32 and UTF-16; a list is a count u32 and its
//! texts. The input then stays open: closing it cancels the scan.

use crate::names::Exclusions;
use crate::notable::NotableFile;
use crate::scan::{Area, Finished};
use crate::tree::{FileMarker, Node, Tree, GIT_MARKER, HAS_FILE_MARKERS, MANAGED, NODE_MODULES_MARKER, NONE, PARTIAL};
use std::io::{self, Read, Write};

pub const VERSION: u32 = 6;
const FRAME_PROGRESS: u8 = 1;
const FRAME_TREE: u8 = 2;
const FRAME_END: u8 = 3;
const FRAME_NOTABLE: u8 = 4;
const OP_ENTER: u8 = 1;
const OP_LEAVE: u8 = 2;
const OP_PACKAGE: u8 = 3;
const OP_CACHEDIR_TAG: u8 = 4;
const OP_CARGO: u8 = 5;
const OP_CSPROJ: u8 = 6;
const OP_POM: u8 = 7;
const OP_GRADLE: u8 = 8;
const OP_PYPROJECT: u8 = 9;
/// Frames end soon after this size. One path is at most 64 KB more.
const FRAME_BYTES: usize = 64 * 1024 - 1024;
const MAX_REQUEST_UNITS: u32 = 4 * 1024 * 1024;

const UNIX_EPOCH_TICKS: u64 = 116_444_736_000_000_000;

pub struct Request {
    pub root: Vec<u16>,
    pub exclusions: Exclusions,
}

pub fn read_request(input: &mut impl Read) -> io::Result<Request> {
    let mut magic = [0u8; 8];
    input.read_exact(&mut magic)?;
    if &magic != b"DUSTREQ1" {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut budget = MAX_REQUEST_UNITS;
    let root = read_text(input, &mut budget)?;
    if root.is_empty() {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let names = read_list(input, &mut budget)?;
    let paths = read_list(input, &mut budget)?;
    Ok(Request {
        root,
        exclusions: Exclusions { names, paths },
    })
}

fn read_u32(input: &mut impl Read) -> io::Result<u32> {
    let mut bytes = [0u8; 4];
    input.read_exact(&mut bytes)?;
    Ok(u32::from_le_bytes(bytes))
}

/// Takes `units` from what the whole request may still use.
fn spend(budget: &mut u32, units: u32) -> io::Result<()> {
    *budget = budget.checked_sub(units).ok_or(io::ErrorKind::InvalidData)?;
    Ok(())
}

fn read_text(input: &mut impl Read, budget: &mut u32) -> io::Result<Vec<u16>> {
    let units = read_u32(input)?;
    spend(budget, units)?;
    let mut bytes = vec![0u8; units as usize * 2];
    input.read_exact(&mut bytes)?;
    Ok(bytes
        .as_chunks::<2>()
        .0
        .iter()
        .map(|unit| u16::from_le_bytes(*unit))
        .collect())
}

fn read_list(input: &mut impl Read, budget: &mut u32) -> io::Result<Vec<Vec<u16>>> {
    let count = read_u32(input)?;
    spend(budget, count)?;
    (0..count).map(|_| read_text(input, budget)).collect()
}

/// The newest change below a folder, where 0 means none after 1970.
fn newest_to_unix_ms(ticks: u64) -> f64 {
    if ticks <= UNIX_EPOCH_TICKS {
        0.0
    } else {
        ticks_to_unix_ms(ticks)
    }
}

/// Windows ticks as JavaScript's `mtimeMs`, with the same floating-point steps
/// as core/src/scanner/filetime.ts so both scanners give identical numbers.
pub fn ticks_to_unix_ms(ticks: u64) -> f64 {
    let low = (ticks & 0xffff_ffff) as f64;
    let high = (ticks >> 32) as f64;
    let rest = high * 4_967_296.0 + low;
    let remainder = rest % 10_000_000.0;
    let seconds = high * 429.0 - 11_644_473_600.0 + (rest - remainder) / 10_000_000.0;
    seconds * 1000.0 + remainder / 10_000.0
}

#[derive(Clone, Copy, Default)]
pub struct Totals {
    pub files: u64,
    pub bytes: u64,
    pub folders: u32,
    pub errors: u32,
}

pub struct Output<W: Write> {
    out: W,
    frame: Vec<u8>,
}

impl<W: Write> Output<W> {
    pub fn start(mut out: W) -> io::Result<Self> {
        let mut header = b"DUSTSCAN".to_vec();
        header.extend(VERSION.to_le_bytes());
        out.write_all(&header)?;
        Ok(Output {
            out,
            frame: Vec::with_capacity(FRAME_BYTES + 1024),
        })
    }

    fn begin(&mut self, kind: u8) {
        self.frame.clear();
        self.frame.push(kind);
        self.frame.extend([0; 4]);
    }

    fn send(&mut self) -> io::Result<()> {
        let length = (self.frame.len() - 5) as u32;
        self.frame[1..5].copy_from_slice(&length.to_le_bytes());
        self.out.write_all(&self.frame)
    }

    pub fn progress(&mut self, totals: Totals, areas: &[Area], path: &[u16]) -> io::Result<()> {
        self.begin(FRAME_PROGRESS);
        self.frame.extend((totals.files as f64).to_le_bytes());
        self.frame.extend((totals.bytes as f64).to_le_bytes());
        self.frame.extend(totals.folders.to_le_bytes());
        self.frame.extend(totals.errors.to_le_bytes());
        self.frame.extend((areas.len() as u32).to_le_bytes());
        for area in areas {
            self.frame.extend((area.bytes as f64).to_le_bytes());
            self.frame.extend((area.name.len() as u16).to_le_bytes());
            self.frame.extend(area.name.iter().flat_map(|unit| unit.to_le_bytes()));
        }
        self.frame.extend(path.iter().flat_map(|unit| unit.to_le_bytes()));
        self.send()
    }

    fn name(&mut self, op: u8, name: &[u16]) {
        let wide = name.iter().any(|&unit| unit > 0xff);
        self.frame.push(op | if wide { 16 } else { 0 });
        // Windows limits a name to 255 units, far below u16.
        self.frame.extend((name.len() as u16).to_le_bytes());
        if wide {
            self.frame.extend(name.iter().flat_map(|unit| unit.to_le_bytes()));
        } else {
            self.frame.extend(name.iter().map(|&unit| unit as u8));
        }
    }

    fn enter(&mut self, tree: &Tree, index: u32) {
        let node = &tree.nodes[index as usize];
        let mut op = OP_ENTER;
        if node.flags & NODE_MODULES_MARKER != 0 {
            op |= 32;
        }
        if node.flags & GIT_MARKER != 0 {
            op |= 64;
        }
        if node.flags & MANAGED != 0 {
            op |= 128;
        }
        self.name(op, tree.name(node));
        if node.flags & HAS_FILE_MARKERS != 0 {
            for (_, kind, name) in tree.markers_of(index) {
                let op = match kind {
                    FileMarker::PackageJson => OP_PACKAGE,
                    FileMarker::CacheDirTag => OP_CACHEDIR_TAG,
                    FileMarker::CargoToml => OP_CARGO,
                    FileMarker::Csproj => OP_CSPROJ,
                    FileMarker::PomXml => OP_POM,
                    FileMarker::GradleBuild => OP_GRADLE,
                    FileMarker::Pyproject => OP_PYPROJECT,
                };
                self.name(op, name);
            }
        }
    }

    fn leave(&mut self, node: &Node) {
        self.frame
            .push(OP_LEAVE | if node.flags & PARTIAL != 0 { 16 } else { 0 });
        self.frame.extend((node.bytes as f64).to_le_bytes());
        self.frame.extend((node.allocated as f64).to_le_bytes());
        self.frame.extend(newest_to_unix_ms(node.newest).to_le_bytes());
        self.frame.extend(node.files.to_le_bytes());
        self.frame.extend(node.folders.to_le_bytes());
        self.frame.extend(node.links.to_le_bytes());
        self.frame.extend(node.errors.to_le_bytes());
    }

    fn flush_if_full(&mut self, kind: u8) -> io::Result<()> {
        if self.frame.len() >= FRAME_BYTES {
            self.send()?;
            self.begin(kind);
        }
        Ok(())
    }

    fn notable(&mut self, files: &[NotableFile]) -> io::Result<()> {
        self.begin(FRAME_NOTABLE);
        for file in files {
            self.frame.extend((file.size as f64).to_le_bytes());
            self.frame.extend(ticks_to_unix_ms(file.modified).to_le_bytes());
            // Windows limits a path to 32,767 units.
            self.frame.extend((file.path.len() as u16).to_le_bytes());
            self.frame.extend(file.path.iter().flat_map(|unit| unit.to_le_bytes()));
            self.flush_if_full(FRAME_NOTABLE)?;
        }
        self.send()
    }

    /// Writes the result and the closing frame.
    pub fn finish(&mut self, result: &Finished) -> io::Result<()> {
        let tree = &result.tree;
        self.begin(FRAME_TREE);
        let mut index = 0u32;
        self.enter(tree, index);
        loop {
            self.flush_if_full(FRAME_TREE)?;
            let node = &tree.nodes[index as usize];
            if node.child_count > 0 {
                index = node.first_child;
                self.enter(tree, index);
                continue;
            }
            // Leave this folder, and every parent whose last child it was.
            let next = loop {
                let node = &tree.nodes[index as usize];
                self.leave(node);
                self.flush_if_full(FRAME_TREE)?;
                if node.parent == NONE {
                    break None;
                }
                let parent = &tree.nodes[node.parent as usize];
                if index + 1 < parent.first_child + parent.child_count {
                    break Some(index + 1);
                }
                index = node.parent;
            };
            match next {
                Some(sibling) => {
                    index = sibling;
                    self.enter(tree, index);
                }
                None => break,
            }
        }
        self.send()?;
        self.notable(&result.notable)?;

        let root = &tree.nodes[0];
        let folder_markers = tree
            .nodes
            .iter()
            .map(|node| (node.flags & (NODE_MODULES_MARKER | GIT_MARKER | MANAGED)).count_ones())
            .sum::<u32>();
        self.begin(FRAME_END);
        self.frame.push(u8::from(result.cancelled));
        self.frame.extend((tree.nodes.len() as u32).to_le_bytes());
        self.frame
            .extend((folder_markers + tree.markers.len() as u32).to_le_bytes());
        self.frame.extend((result.notable.len() as u32).to_le_bytes());
        self.frame.extend(f64::from(root.files).to_le_bytes());
        self.frame.extend((root.bytes as f64).to_le_bytes());
        self.frame.extend(root.errors.to_le_bytes());
        self.send()?;
        self.out.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::tests::{sample, utf16};
    use crate::tree::Listing;

    #[test]
    fn converts_times_like_the_typescript_scanner() {
        assert_eq!(newest_to_unix_ms(0), 0.0);
        assert_eq!(ticks_to_unix_ms(0), -11_644_473_600_000.0);
        assert_eq!(ticks_to_unix_ms(UNIX_EPOCH_TICKS), 0.0);
        assert_eq!(ticks_to_unix_ms(UNIX_EPOCH_TICKS + 10_000), 1.0);
        assert_eq!(
            ticks_to_unix_ms(UNIX_EPOCH_TICKS + 17_500_000_000_000_000 + 1_234_567),
            1_750_000_000_123.456_7
        );
    }

    fn text(value: &str) -> Vec<u8> {
        let units = utf16(value);
        let mut out = (units.len() as u32).to_le_bytes().to_vec();
        out.extend(units.iter().flat_map(|unit| unit.to_le_bytes()));
        out
    }

    #[test]
    fn reads_a_request_and_rejects_broken_ones() {
        let mut bytes = b"DUSTREQ1".to_vec();
        bytes.extend(text("C:\\"));
        bytes.extend(1u32.to_le_bytes());
        bytes.extend(text("pagefile.sys"));
        bytes.extend(0u32.to_le_bytes());
        let request = read_request(&mut bytes.as_slice()).unwrap();
        assert_eq!(request.root, utf16("C:\\"));
        assert_eq!(request.exclusions.names, vec![utf16("pagefile.sys")]);
        for length in 0..bytes.len() {
            assert!(read_request(&mut &bytes[..length]).is_err());
        }
        let mut huge = b"DUSTREQ1".to_vec();
        huge.extend(u32::MAX.to_le_bytes());
        assert!(read_request(&mut huge.as_slice()).is_err());
    }

    #[test]
    fn writes_each_project_file_as_its_own_operation() {
        let mut tree = Tree::new(0);
        let mut root = Listing::default();
        let kinds = [
            FileMarker::CargoToml,
            FileMarker::Csproj,
            FileMarker::PomXml,
            FileMarker::GradleBuild,
            FileMarker::Pyproject,
        ];
        root.markers.extend(kinds.map(|kind| (kind, utf16("a"))));
        tree.commit(0, &mut root).unwrap();
        tree.roll_up();
        let mut bytes = Vec::new();
        let result = Finished {
            tree,
            notable: vec![],
            cancelled: false,
        };
        Output::start(&mut bytes).unwrap().finish(&result).unwrap();
        assert_eq!(bytes[8..12], 6u32.to_le_bytes());
        // The unnamed root, then one operation of four bytes for each file.
        let ops = &bytes[17 + 3..17 + 3 + 5 * 4];
        assert_eq!(
            ops.chunks(4).map(|op| op[0]).collect::<Vec<_>>(),
            [OP_CARGO, OP_CSPROJ, OP_POM, OP_GRADLE, OP_PYPROJECT]
        );
        // The end frame counts them.
        assert_eq!(bytes[bytes.len() - 33 + 5..][..4], 5u32.to_le_bytes());
    }

    #[test]
    fn flags_and_counts_managed_folders() {
        let mut tree = Tree::new(0);
        let mut root = Listing {
            managed: true,
            ..Listing::default()
        };
        tree.commit(0, &mut root).unwrap();
        tree.roll_up();
        let mut bytes = Vec::new();
        let result = Finished {
            tree,
            notable: vec![],
            cancelled: false,
        };
        Output::start(&mut bytes).unwrap().finish(&result).unwrap();
        assert_eq!(bytes[17], OP_ENTER | 128);
        // The end frame counts it.
        assert_eq!(bytes[bytes.len() - 33 + 5..][..4], 1u32.to_le_bytes());
    }

    #[test]
    fn writes_balanced_tree_operations() {
        let mut tree = sample();
        tree.roll_up();
        let mut bytes = Vec::new();
        let result = Finished {
            tree,
            notable: vec![NotableFile {
                size: 5_000_000_000,
                modified: UNIX_EPOCH_TICKS + 10_000,
                path: utf16("C:\\日.dmp"),
            }],
            cancelled: true,
        };
        Output::start(&mut bytes).unwrap().finish(&result).unwrap();
        assert_eq!(&bytes[..8], b"DUSTSCAN");
        assert_eq!(bytes[12], FRAME_TREE);
        let length = u32::from_le_bytes(bytes[13..17].try_into().unwrap()) as usize;
        let ops = &bytes[17..17 + length];
        let mut at = 0;
        let mut seen = Vec::new();
        while at < ops.len() {
            match ops[at] & 15 {
                OP_LEAVE => {
                    seen.push("leave".to_string());
                    at += 41;
                }
                _ => {
                    let units = usize::from(u16::from_le_bytes([ops[at + 1], ops[at + 2]]));
                    seen.push(String::from_utf8(ops[at + 3..at + 3 + units].to_vec()).unwrap());
                    at += 3 + units;
                }
            }
        }
        let expected = [
            "",
            "Package.json",
            "a",
            "CACHEDIR.TAG",
            "deep",
            "leave",
            "leave",
            "node_modules",
            "leave",
            "leave",
        ];
        assert_eq!(seen, expected);
        let notable = &bytes[17 + length..];
        assert_eq!(notable[0], FRAME_NOTABLE);
        assert_eq!(notable[5..13], 5_000_000_000f64.to_le_bytes());
        assert_eq!(notable[13..21], 1f64.to_le_bytes());
        assert_eq!(notable[21..23], 8u16.to_le_bytes());
        let end = &notable[23 + 16..];
        assert_eq!(end[0], FRAME_END);
        assert_eq!(end[5], 1);
        assert_eq!(u32::from_le_bytes(end[6..10].try_into().unwrap()), 4);
        assert_eq!(u32::from_le_bytes(end[10..14].try_into().unwrap()), 3);
        assert_eq!(u32::from_le_bytes(end[14..18].try_into().unwrap()), 1);
        assert_eq!(end.len(), 5 + 33);
    }
}
