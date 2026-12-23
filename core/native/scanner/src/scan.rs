//! Lists folders with a small pool of threads that share one stack of work.
//! Each finished folder takes the lock once: to store its listing and to pick
//! the next folder.

use crate::dirinfo::{Entries, Kind};
use crate::names::{lower_equals_ascii, path_has_segment, project_file, Exclusions, FolderExclusions};
use crate::notable::{is_notable, NotableFile, NotableList};
use crate::tree::{
    ChildName, FileMarker, Listing, Tree, GIT_MARKER, IN_NODE_MODULES, MANAGED, NODE_MODULES_MARKER, TRACK_MTIME,
};
use crate::win::{DirBuffer, Directory, Page};
use crate::wire::{Request, Totals};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// How long a cancelled scan waits for folders that are being read right now.
const CANCEL_GRACE: Duration = Duration::from_secs(1);

/// Folders named in one progress report, the largest first.
const MAX_AREAS: usize = 12;

pub struct Scan {
    /// The root as the caller writes it, and as Windows needs it to accept
    /// paths over 260 characters.
    root: Vec<u16>,
    verbatim_root: Vec<u16>,
    exclusions: Exclusions,
    cluster_size: u64,
    cancelled: AtomicBool,
    state: Mutex<State>,
    work: Condvar,
    finished: Condvar,
}

struct State {
    tree: Tree,
    notable: NotableList,
    pending: Vec<u32>,
    /// Folders being read right now.
    active: usize,
    /// Threads with nothing to do.
    waiting: usize,
    totals: Totals,
    /// Bytes read so far in each folder directly in the root, by index in the tree. The first one is the root.
    areas: Vec<u64>,
    latest: u32,
    /// Out of memory or indexes: there is no usable result.
    failed: bool,
    /// The root could not be read, so another scan method has to try.
    refused: bool,
}

impl State {
    fn is_complete(&self) -> bool {
        self.pending.is_empty() && self.active == 0
    }
}

/// A folder directly in the root, and what has been read of it.
pub struct Area {
    pub name: Vec<u16>,
    pub bytes: u64,
}

pub enum Outcome {
    Progress(Totals, Vec<Area>, Vec<u16>),
    Finished(Finished),
    Failed,
}

pub struct Finished {
    /// The tree with its totals added up.
    pub tree: Tree,
    pub notable: Vec<NotableFile>,
    pub cancelled: bool,
}

/// How listing one folder ended.
#[derive(Clone, Copy)]
enum Listed {
    /// There is something to store, even if it is only an error.
    Done,
    /// The scan was cancelled halfway.
    Cancelled,
    /// The root could not be opened or its first page could not be read.
    Refused,
}

/// Buffers a thread reuses for every folder.
struct Scratch {
    buffer: Box<DirBuffer>,
    name: Vec<u16>,
    path: Vec<u16>,
    chain: Vec<u32>,
    listing: Listing,
}

impl Scan {
    pub fn new(request: Request, cluster_size: u64) -> Self {
        let Request { root, exclusions } = request;
        let in_node_modules = path_has_segment(&root, "node_modules");
        let mut flags = 0;
        if in_node_modules {
            flags |= IN_NODE_MODULES;
        } else if !path_has_segment(&root, ".git") {
            flags |= TRACK_MTIME;
        }
        Scan {
            verbatim_root: verbatim(&root),
            root,
            exclusions,
            cluster_size,
            cancelled: AtomicBool::new(false),
            state: Mutex::new(State {
                tree: Tree::new(flags),
                notable: NotableList::default(),
                pending: vec![0],
                active: 0,
                waiting: 0,
                totals: Totals::default(),
                areas: Vec::new(),
                latest: 0,
                failed: false,
                refused: false,
            }),
            work: Condvar::new(),
            finished: Condvar::new(),
        }
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn is_cancelled(&self) -> bool {
        self.cancelled.load(Ordering::Relaxed)
    }

    pub fn cancel(&self) {
        // Holding the lock means no thread is between its check and its wait.
        let _state = self.lock();
        self.cancelled.store(true, Ordering::Relaxed);
        self.work.notify_all();
        self.finished.notify_all();
    }

    /// Runs on every pool thread until there is nothing left to list.
    pub fn work(&self) {
        let mut scratch = Scratch {
            buffer: DirBuffer::new(),
            name: Vec::with_capacity(256),
            path: Vec::with_capacity(512),
            chain: Vec::with_capacity(64),
            listing: Listing::default(),
        };
        let mut listed = None;
        while let Some((index, flags, exclusions)) = self.next(listed, &mut scratch) {
            let outcome = self.list(index, flags, &exclusions, &mut scratch);
            listed = Some((index, outcome));
        }
    }

    /// Stores the folder a thread just listed and picks its next one.
    fn next(&self, listed: Option<(u32, Listed)>, scratch: &mut Scratch) -> Option<(u32, u8, FolderExclusions)> {
        let mut state = self.lock();
        if let Some((index, outcome)) = listed {
            state.active -= 1;
            // Recorded under the same lock, so `wait` never sees a finished scan without it.
            match outcome {
                Listed::Done => self.store(&mut state, index, &mut scratch.listing),
                Listed::Cancelled => {}
                Listed::Refused => state.refused = true,
            }
        }
        let index = loop {
            if state.failed || state.refused || self.is_cancelled() || state.is_complete() {
                self.work.notify_all();
                self.finished.notify_all();
                return None;
            }
            if let Some(index) = state.pending.pop() {
                break index;
            }
            state.waiting += 1;
            state = self.work.wait(state).unwrap_or_else(PoisonError::into_inner);
            state.waiting -= 1;
        };
        state.active += 1;
        state.latest = index;

        let Scratch { path, chain, .. } = scratch;
        let mut folder = Vec::new();
        if !self.exclusions.paths.is_empty() {
            state.tree.path_into(index, &self.root, chain, &mut folder);
        }
        path.clear();
        state.tree.path_into(index, &self.verbatim_root, chain, path);
        path.push(0);
        let flags = state.tree.nodes[index as usize].flags;
        drop(state);
        Some((index, flags, self.exclusions.inside(&folder)))
    }

    fn store(&self, state: &mut State, index: u32, listing: &mut Listing) {
        state.totals.files += u64::from(listing.files);
        state.totals.bytes = state.totals.bytes.saturating_add(listing.bytes);
        state.totals.errors = state.totals.errors.saturating_add(listing.errors);
        state.totals.folders += 1;
        if !listing.notable.is_empty() {
            let mut folder = Vec::new();
            state.tree.path_into(index, &self.root, &mut Vec::new(), &mut folder);
            if folder.last() != Some(&u16::from(b'\\')) {
                folder.push(u16::from(b'\\'));
            }
            for file in listing.notable.take() {
                state.notable.add(NotableFile {
                    path: [folder.as_slice(), &file.path].concat(),
                    ..file
                });
            }
        }
        let Ok(children) = state.tree.commit(index, listing) else {
            state.failed = true;
            return;
        };
        if index == 0 {
            // The root is listed first, so its children are numbered right after it.
            state.areas = vec![0; children.end as usize];
        } else if let Some(area) = state.areas.get_mut(state.tree.nodes[index as usize].top as usize) {
            *area = area.saturating_add(listing.bytes);
        }
        if state.pending.try_reserve(children.len()).is_err() {
            state.failed = true;
            return;
        }
        // This thread takes one of the children itself.
        let wake = children.len().saturating_sub(1).min(state.waiting);
        // Reversed, so folders are read in the order Windows listed them.
        state.pending.extend(children.rev());
        for _ in 0..wake {
            self.work.notify_one();
        }
    }

    /// Lists one folder.
    fn list(&self, index: u32, flags: u8, exclusions: &FolderExclusions, scratch: &mut Scratch) -> Listed {
        let Scratch {
            buffer,
            name,
            path,
            listing,
            ..
        } = scratch;
        listing.clear();
        let is_root = index == 0;
        let Some(directory) = Directory::open(path, is_root) else {
            if is_root {
                return Listed::Refused;
            }
            listing.errors = 1;
            listing.partial = true;
            return Listed::Done;
        };
        let mut first_page = true;
        loop {
            if self.is_cancelled() {
                return Listed::Cancelled;
            }
            let page = directory.read(buffer);
            let first = std::mem::replace(&mut first_page, false);
            match page {
                Page::Entries => {
                    let mut entries = Entries::new(&buffer.0);
                    while let Some(entry) = entries.next_into(name) {
                        if self.exclusions.name(name) || exclusions.excludes(name) {
                            continue;
                        }
                        match entry.kind {
                            Kind::Link => listing.links += 1,
                            Kind::Dir => add_folder(listing, name, flags, entry.managed),
                            Kind::File => {
                                listing.managed |= entry.managed;
                                listing.files += 1;
                                listing.bytes = listing.bytes.saturating_add(entry.size);
                                listing.allocated = listing
                                    .allocated
                                    .saturating_add(cluster_allocation(entry.allocated, self.cluster_size));
                                listing.newest = listing.newest.max(entry.modified);
                                if flags & IN_NODE_MODULES == 0 && lower_equals_ascii(name, "package.json") {
                                    listing.markers.push((FileMarker::PackageJson, name.clone()));
                                } else if lower_equals_ascii(name, "cachedir.tag") {
                                    listing.markers.push((FileMarker::CacheDirTag, name.clone()));
                                } else if flags & IN_NODE_MODULES == 0 {
                                    if let Some(kind) = project_file(name) {
                                        listing.markers.push((kind, name.clone()));
                                    }
                                }
                                if is_notable(name, entry.size) {
                                    listing.notable.add(NotableFile {
                                        size: entry.size,
                                        modified: entry.modified,
                                        path: name.clone(),
                                    });
                                }
                            }
                        }
                    }
                    if entries.malformed {
                        listing.errors += 1;
                        listing.partial = true;
                        return Listed::Done;
                    }
                }
                Page::End => return Listed::Done,
                // An empty drive, not a refusal.
                Page::NotFound if is_root && first => return Listed::Done,
                Page::NotFound | Page::Failed => {
                    if is_root && first {
                        return Listed::Refused;
                    }
                    // The folder was not read to its end.
                    listing.errors += 1;
                    listing.partial = true;
                    return Listed::Done;
                }
            }
        }
    }

    /// Waits for the end of the scan, but no longer than `interval`.
    pub fn wait(&self, interval: Duration) -> Outcome {
        let started = Instant::now();
        let mut state = self.lock();
        loop {
            if state.failed {
                return Outcome::Failed;
            }
            if self.is_cancelled() {
                break;
            }
            // After the cancel check: a cancel wins over a refusal.
            if state.refused {
                return Outcome::Failed;
            }
            if state.is_complete() {
                break;
            }
            let left = interval.saturating_sub(started.elapsed());
            if left.is_zero() {
                let mut path = Vec::new();
                state
                    .tree
                    .path_into(state.latest, &self.root, &mut Vec::new(), &mut path);
                return Outcome::Progress(state.totals, largest_areas(&state), path);
            }
            state = self.wait_finished(state, left);
        }

        // A refused root is only reached here when the scan was also cancelled.
        let cancelled = !state.is_complete() || state.refused;
        let cancelled_at = Instant::now();
        while state.active > 0 && cancelled_at.elapsed() < CANCEL_GRACE {
            let left = CANCEL_GRACE.saturating_sub(cancelled_at.elapsed());
            state = self.wait_finished(state, left);
        }
        // A thread stuck on a dead network drive may still finish its folder
        // after this. `failed` makes it drop the listing and stop.
        state.failed = true;
        let mut tree = std::mem::replace(&mut state.tree, Tree::new(0));
        let notable = state.notable.take();
        drop(state);
        tree.roll_up();
        Outcome::Finished(Finished {
            tree,
            notable,
            cancelled,
        })
    }

    fn wait_finished<'a>(&self, state: MutexGuard<'a, State>, limit: Duration) -> MutexGuard<'a, State> {
        self.finished
            .wait_timeout(state, limit)
            .unwrap_or_else(PoisonError::into_inner)
            .0
    }
}

fn largest_areas(state: &State) -> Vec<Area> {
    let mut order: Vec<usize> = (1..state.areas.len()).filter(|&at| state.areas[at] > 0).collect();
    order.sort_by_key(|&at| std::cmp::Reverse(state.areas[at]));
    order.truncate(MAX_AREAS);
    order
        .into_iter()
        .map(|at| Area {
            name: state.tree.name(&state.tree.nodes[at]).to_vec(),
            bytes: state.areas[at],
        })
        .collect()
}

fn add_folder(listing: &mut Listing, name: &[u16], parent_flags: u8, managed: bool) {
    // Windows never returns such names. Used in a path they would point
    // somewhere else, so a damaged or hostile drive must not get them through.
    if name.is_empty() || name.iter().any(|&unit| matches!(unit, 0 | 0x2f | 0x5c)) {
        listing.errors += 1;
        return;
    }
    let Ok(len) = u16::try_from(name.len()) else {
        listing.errors += 1;
        return;
    };
    let mut flags = parent_flags & (IN_NODE_MODULES | TRACK_MTIME);
    if lower_equals_ascii(name, "node_modules") {
        if parent_flags & IN_NODE_MODULES == 0 {
            flags |= NODE_MODULES_MARKER;
        }
        flags = (flags | IN_NODE_MODULES) & !TRACK_MTIME;
    } else if lower_equals_ascii(name, ".git") {
        flags = (flags | GIT_MARKER) & !TRACK_MTIME;
    }
    // Not taken from the parent: each folder says it for itself.
    if managed {
        flags |= MANAGED;
    }
    listing.children.push(ChildName { len, flags });
    listing.child_names.extend_from_slice(name);
}

/// Files stored inside their MFT record take no clusters of their own; see
/// `clusterAllocation` in core/src/scanner/filetime.ts.
fn cluster_allocation(allocated: u64, cluster_size: u64) -> u64 {
    if allocated < cluster_size {
        0
    } else {
        allocated
    }
}

fn verbatim(root: &[u16]) -> Vec<u16> {
    let text = |value: &str| value.encode_utf16().collect::<Vec<u16>>();
    if root.starts_with(&text("\\\\?\\")) {
        return root.to_vec();
    }
    match root.strip_prefix(text("\\\\").as_slice()) {
        Some(share) => [text("\\\\?\\UNC\\"), share.to_vec()].concat(),
        None => [text("\\\\?\\"), root.to_vec()].concat(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::tests::utf16;
    use std::sync::Arc;

    fn scan(root: &str) -> Scan {
        Scan::new(
            Request {
                root: utf16(root),
                exclusions: Exclusions::default(),
            },
            4096,
        )
    }

    #[test]
    fn writes_verbatim_paths() {
        assert_eq!(verbatim(&utf16("C:\\")), utf16("\\\\?\\C:\\"));
        assert_eq!(verbatim(&utf16("\\\\?\\C:\\a")), utf16("\\\\?\\C:\\a"));
        assert_eq!(
            verbatim(&utf16("\\\\server\\share\\a")),
            utf16("\\\\?\\UNC\\server\\share\\a")
        );
    }

    #[test]
    fn counts_no_clusters_for_files_inside_the_mft() {
        assert_eq!(cluster_allocation(616, 4096), 0);
        assert_eq!(cluster_allocation(4096, 4096), 4096);
    }

    #[test]
    fn marks_the_outer_node_modules_only() {
        let mut outer = Listing::default();
        add_folder(&mut outer, &utf16("Node_Modules"), TRACK_MTIME, false);
        add_folder(&mut outer, &utf16(".git"), TRACK_MTIME, false);
        add_folder(&mut outer, &utf16("src"), TRACK_MTIME, false);
        assert_eq!(outer.children[0].flags, IN_NODE_MODULES | NODE_MODULES_MARKER);
        assert_eq!(outer.children[1].flags, GIT_MARKER);
        assert_eq!(outer.children[2].flags, TRACK_MTIME);
        let mut inner = Listing::default();
        add_folder(&mut inner, &utf16("node_modules"), IN_NODE_MODULES, false);
        add_folder(&mut inner, &utf16(".git"), IN_NODE_MODULES, false);
        assert_eq!(inner.children[0].flags, IN_NODE_MODULES);
        assert_eq!(inner.children[1].flags, IN_NODE_MODULES | GIT_MARKER);
    }

    #[test]
    fn refuses_names_that_would_leave_the_folder() {
        let mut listing = Listing::default();
        for name in ["", "a\\..\\..\\b", "a/b", "a\0b"] {
            add_folder(&mut listing, &utf16(name), 0, false);
        }
        assert!(listing.children.is_empty());
        assert_eq!(listing.errors, 4);
    }

    #[test]
    fn starts_from_the_flags_of_the_whole_root_path() {
        let flags = |root: &str| scan(root).lock().tree.nodes[0].flags;
        assert_eq!(flags("C:\\a"), TRACK_MTIME);
        assert_eq!(flags("C:\\node_modules\\a"), IN_NODE_MODULES);
        assert_eq!(flags("C:\\.git\\a"), 0);
    }

    #[test]
    fn fails_when_the_root_cannot_be_read() {
        // A missing folder cannot be opened. A file can, but its first page cannot be read.
        let file = concat!(env!("CARGO_MANIFEST_DIR"), "\\Cargo.toml");
        for root in ["Z:\\dust-scan\\no such folder", file] {
            let scan = scan(root);
            scan.work();
            assert!(matches!(scan.wait(Duration::ZERO), Outcome::Failed), "{root}");
        }
    }

    #[test]
    fn a_refused_root_wakes_the_waiting_threads() {
        let scan = Arc::new(scan("Z:\\dust-scan\\no such folder"));
        let workers: Vec<_> = (0..4)
            .map(|_| {
                let scan = Arc::clone(&scan);
                std::thread::spawn(move || scan.work())
            })
            .collect();
        assert!(matches!(scan.wait(Duration::from_secs(60)), Outcome::Failed));
        for worker in workers {
            worker.join().unwrap();
        }
    }

    #[test]
    fn a_cancel_wins_over_a_refused_root() {
        let scan = scan("Z:\\dust-scan\\no such folder");
        scan.work();
        scan.cancel();
        let Outcome::Finished(Finished { tree, cancelled, .. }) = scan.wait(Duration::ZERO) else {
            panic!("the scan did not finish");
        };
        assert!(cancelled);
        assert_ne!(tree.nodes[0].flags & crate::tree::PARTIAL, 0);
    }

    #[test]
    fn counts_an_unreadable_folder_below_the_root_as_one_error() {
        let scan = scan("Z:\\dust-scan");
        let mut root = Listing::default();
        add_folder(&mut root, &utf16("no such folder"), 0, false);
        scan.lock().pending.clear();
        scan.store(&mut scan.lock(), 0, &mut root);
        // The root is stored, so its child is all that is left.
        scan.work();
        let Outcome::Finished(Finished { tree, cancelled, .. }) = scan.wait(Duration::ZERO) else {
            panic!("the scan did not finish");
        };
        assert!(!cancelled);
        assert_eq!(tree.nodes[0].errors, 1);
        assert_ne!(tree.nodes[1].flags & crate::tree::PARTIAL, 0);
    }

    #[test]
    fn marks_a_managed_folder_once() {
        let mut tree = Tree::new(0);
        let mut root = Listing::default();
        add_folder(&mut root, &utf16("both"), 0, true);
        add_folder(&mut root, &utf16("by file"), 0, false);
        add_folder(&mut root, &utf16("plain"), 0, false);
        tree.commit(0, &mut root).unwrap();
        for index in [1, 2] {
            let mut listing = Listing {
                managed: true,
                ..Listing::default()
            };
            add_folder(&mut listing, &utf16("sub"), tree.nodes[index].flags, false);
            tree.commit(index as u32, &mut listing).unwrap();
        }
        let managed: Vec<_> = tree.nodes.iter().map(|node| node.flags & MANAGED != 0).collect();
        // The root, its three folders, then the two subfolders, which inherit nothing.
        assert_eq!(managed, [false, true, true, false, false, false]);
    }

    #[test]
    fn counts_what_is_read_in_each_folder_of_the_root() {
        let mut tree = Tree::new(0);
        let list = |names: &[&str], bytes: u64| {
            let mut listing = Listing {
                bytes,
                ..Listing::default()
            };
            for name in names {
                add_folder(&mut listing, &utf16(name), 0, false);
            }
            listing
        };
        let scan = scan("C:\\");
        std::mem::swap(&mut scan.lock().tree, &mut tree);
        // 1 Users, 2 Windows, 3 Empty; 4 Users\x; 5 Users\x\Docs
        for (index, names, bytes) in [
            (0, &["Users", "Windows", "Empty"][..], 900),
            (1, &["x"][..], 1),
            (4, &["Docs"][..], 20),
            (2, &[][..], 50),
            (5, &[][..], 300),
        ] {
            scan.store(&mut scan.lock(), index, &mut list(names, bytes));
        }
        let areas: Vec<_> = largest_areas(&scan.lock())
            .into_iter()
            .map(|area| (area.name, area.bytes))
            .collect();
        // Files directly in the root belong to no folder, and a folder with nothing in it is not named.
        assert_eq!(areas, [(utf16("Users"), 321), (utf16("Windows"), 50)]);
    }

    #[test]
    fn a_cancelled_scan_returns_what_it_has() {
        let scan = scan("C:\\");
        scan.cancel();
        scan.work();
        let Outcome::Finished(Finished { tree, cancelled, .. }) = scan.wait(Duration::from_secs(5)) else {
            panic!("the scan did not finish");
        };
        assert!(cancelled);
        assert_eq!(tree.nodes.len(), 1);
    }
}
