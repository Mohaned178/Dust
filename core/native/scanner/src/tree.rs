//! The folder tree, kept as flat arrays: a folder is a 64-byte record plus its
//! own name. Children of one folder sit next to each other and always come
//! after it, so totals add up in one backwards pass.

use crate::notable::NotableList;

pub const NONE: u32 = u32::MAX;

pub const TRACK_MTIME: u8 = 1;
pub const IN_NODE_MODULES: u8 = 2;
pub const NODE_MODULES_MARKER: u8 = 4;
pub const GIT_MARKER: u8 = 8;
pub const PARTIAL: u8 = 16;
pub const LISTED: u8 = 32;
pub const HAS_FILE_MARKERS: u8 = 64;
/// Another program looks after the folder, or after a file directly in it.
pub const MANAGED: u8 = 128;

/// The tree no longer fits in memory or in 32-bit indexes.
#[derive(Debug)]
pub struct TooLarge;

impl From<std::collections::TryReserveError> for TooLarge {
    fn from(_: std::collections::TryReserveError) -> Self {
        TooLarge
    }
}

#[derive(Clone, Default)]
pub struct Node {
    pub bytes: u64,
    pub allocated: u64,
    /// Newest file change in Windows ticks, 0 when none counts.
    pub newest: u64,
    pub parent: u32,
    pub first_child: u32,
    pub child_count: u32,
    pub name_start: u32,
    pub files: u32,
    pub links: u32,
    pub folders: u32,
    pub errors: u32,
    /// The folder directly in the root that this one is in, or is. 0 for the root.
    pub top: u32,
    pub name_len: u16,
    pub flags: u8,
}

/// A file the rules look for, reported by name.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileMarker {
    PackageJson,
    CacheDirTag,
    CargoToml,
    Csproj,
    PomXml,
    GradleBuild,
    Pyproject,
}

pub struct ChildName {
    pub len: u16,
    pub flags: u8,
}

/// What one folder contains directly. Reused between folders.
#[derive(Default)]
pub struct Listing {
    pub bytes: u64,
    pub allocated: u64,
    pub newest: u64,
    pub files: u32,
    pub links: u32,
    pub errors: u32,
    pub partial: bool,
    /// A file directly in the folder is looked after by another program.
    pub managed: bool,
    pub children: Vec<ChildName>,
    pub child_names: Vec<u16>,
    pub markers: Vec<(FileMarker, Vec<u16>)>,
    pub notable: NotableList,
}

impl Listing {
    pub fn clear(&mut self) {
        let mut children = std::mem::take(&mut self.children);
        let mut child_names = std::mem::take(&mut self.child_names);
        children.clear();
        child_names.clear();
        *self = Listing {
            children,
            child_names,
            ..Listing::default()
        };
    }
}

pub struct Tree {
    pub nodes: Vec<Node>,
    names: Vec<u16>,
    /// Marker files: their folder, kind, and name as written.
    pub markers: Vec<(u32, FileMarker, Vec<u16>)>,
}

impl Tree {
    pub fn new(root_flags: u8) -> Self {
        Tree {
            nodes: vec![Node {
                parent: NONE,
                flags: root_flags,
                ..Node::default()
            }],
            names: Vec::new(),
            markers: Vec::new(),
        }
    }

    pub fn name(&self, node: &Node) -> &[u16] {
        let start = node.name_start as usize;
        &self.names[start..start + usize::from(node.name_len)]
    }

    /// Appends the full path of a folder, given how the root is written.
    pub fn path_into(&self, index: u32, root: &[u16], chain: &mut Vec<u32>, out: &mut Vec<u16>) {
        chain.clear();
        let mut current = index;
        while current != 0 {
            chain.push(current);
            current = self.nodes[current as usize].parent;
        }
        out.extend_from_slice(root);
        for &step in chain.iter().rev() {
            if out.last() != Some(&u16::from(b'\\')) {
                out.push(u16::from(b'\\'));
            }
            out.extend_from_slice(self.name(&self.nodes[step as usize]));
        }
    }

    /// Records a folder's listing and returns the index range of its children.
    pub fn commit(&mut self, index: u32, listing: &mut Listing) -> Result<std::ops::Range<u32>, TooLarge> {
        self.nodes.try_reserve(listing.children.len())?;
        self.names.try_reserve(listing.child_names.len())?;
        self.markers.try_reserve(listing.markers.len())?;
        let first = u32::try_from(self.nodes.len()).map_err(|_| TooLarge)?;
        let end = u32::try_from(self.nodes.len() + listing.children.len()).map_err(|_| TooLarge)?;
        let mut name_start = u32::try_from(self.names.len()).map_err(|_| TooLarge)?;
        u32::try_from(self.names.len() + listing.child_names.len()).map_err(|_| TooLarge)?;

        let node = &mut self.nodes[index as usize];
        let top = node.top;
        node.bytes = listing.bytes;
        node.allocated = listing.allocated;
        node.newest = if node.flags & TRACK_MTIME != 0 {
            listing.newest
        } else {
            0
        };
        node.files = listing.files;
        node.links = listing.links;
        node.errors = listing.errors;
        node.first_child = first;
        node.child_count = end - first;
        node.folders = end - first;
        node.flags |= LISTED;
        if listing.partial {
            node.flags |= PARTIAL;
        }
        // One flag, so a folder that is managed itself still gets one marker.
        if listing.managed {
            node.flags |= MANAGED;
        }
        if !listing.markers.is_empty() {
            node.flags |= HAS_FILE_MARKERS;
        }

        for (child, own) in listing.children.iter().zip(first..) {
            self.nodes.push(Node {
                parent: index,
                top: if index == 0 { own } else { top },
                name_start,
                name_len: child.len,
                flags: child.flags,
                ..Node::default()
            });
            name_start += u32::from(child.len);
        }
        self.names.extend_from_slice(&listing.child_names);
        self.markers
            .extend(listing.markers.drain(..).map(|(kind, name)| (index, kind, name)));
        Ok(first..end)
    }

    /// Adds every folder's totals to its parent. Folders that were never
    /// listed (the scan was cancelled) make their parents partial.
    pub fn roll_up(&mut self) {
        self.markers.sort_by_key(|marker| marker.0);
        for index in (0..self.nodes.len()).rev() {
            if self.nodes[index].flags & LISTED == 0 {
                self.nodes[index].flags |= PARTIAL;
            }
            if index == 0 {
                break;
            }
            let node = self.nodes[index].clone();
            let parent = &mut self.nodes[node.parent as usize];
            parent.bytes = parent.bytes.saturating_add(node.bytes);
            parent.allocated = parent.allocated.saturating_add(node.allocated);
            parent.newest = parent.newest.max(node.newest);
            parent.files = parent.files.saturating_add(node.files);
            parent.links = parent.links.saturating_add(node.links);
            parent.folders = parent.folders.saturating_add(node.folders);
            parent.errors = parent.errors.saturating_add(node.errors);
            parent.flags |= node.flags & PARTIAL;
        }
    }

    pub fn markers_of(&self, index: u32) -> &[(u32, FileMarker, Vec<u16>)] {
        let start = self.markers.partition_point(|marker| marker.0 < index);
        let end = self.markers.partition_point(|marker| marker.0 <= index);
        &self.markers[start..end]
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    pub fn utf16(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    pub fn listing(files: u32, bytes: u64, newest: u64, children: &[(&str, u8)]) -> Listing {
        let mut out = Listing {
            files,
            bytes,
            allocated: bytes * 2,
            newest,
            ..Listing::default()
        };
        for (name, flags) in children {
            let name = utf16(name);
            out.children.push(ChildName {
                len: name.len() as u16,
                flags: *flags,
            });
            out.child_names.extend(name);
        }
        out
    }

    /// root { a { deep }, node_modules }, with `deep` never listed.
    pub fn sample() -> Tree {
        let mut tree = Tree::new(TRACK_MTIME);
        let mut root = listing(1, 10, 100, &[("a", TRACK_MTIME), ("node_modules", NODE_MODULES_MARKER)]);
        root.markers.push((FileMarker::PackageJson, utf16("Package.json")));
        assert_eq!(tree.commit(0, &mut root).unwrap(), 1..3);
        let mut a = listing(2, 20, 300, &[("deep", TRACK_MTIME)]);
        a.errors = 1;
        a.links = 1;
        a.markers.push((FileMarker::CacheDirTag, utf16("CACHEDIR.TAG")));
        assert_eq!(tree.commit(1, &mut a).unwrap(), 3..4);
        tree.commit(2, &mut listing(3, 30, 900, &[])).unwrap();
        tree
    }

    #[test]
    fn stays_compact() {
        assert!(std::mem::size_of::<Node>() <= 64);
    }

    #[test]
    fn builds_paths() {
        let tree = sample();
        let mut chain = Vec::new();
        for (root, expected) in [("C:\\", "C:\\a\\deep"), ("C:\\x", "C:\\x\\a\\deep")] {
            let mut path = Vec::new();
            tree.path_into(3, &utf16(root), &mut chain, &mut path);
            assert_eq!(path, utf16(expected));
        }
    }

    #[test]
    fn rolls_totals_up_and_marks_unlisted_folders_partial() {
        let mut tree = sample();
        tree.roll_up();
        let root = &tree.nodes[0];
        assert_eq!((root.files, root.bytes, root.allocated), (6, 60, 120));
        assert_eq!((root.folders, root.links, root.errors), (3, 1, 1));
        // The newest file sits in node_modules, which does not count.
        assert_eq!(root.newest, 300);
        assert_ne!(root.flags & PARTIAL, 0);
        assert_ne!(tree.nodes[1].flags & PARTIAL, 0);
        assert_ne!(tree.nodes[3].flags & PARTIAL, 0);
        assert_eq!(tree.nodes[2].flags & PARTIAL, 0);
        assert_eq!(tree.nodes[2].newest, 0);
        assert_eq!(tree.markers_of(0).len(), 1);
        assert_eq!(tree.markers_of(1)[0].1, FileMarker::CacheDirTag);
        assert!(tree.markers_of(2).is_empty());
    }
}
