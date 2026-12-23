//! Dumps, logs and unfinished temporary files, and every very large file,
//! reported by path for the rules that judge them. The same definition as
//! core/src/scanner/notable-files.ts.

use crate::names::lower_equals_ascii;

pub const MIN_BYTES: u64 = 1024 * 1024;
/// A file of this size counts whatever its name is.
pub const LARGE_BYTES: u64 = 100 * 1024 * 1024;
const LIMIT: usize = 5_000;
const EXTENSIONS: [&str; 7] = ["dmp", "mdmp", "hdmp", "log", "etl", "tmp", "temp"];

pub struct NotableFile {
    pub size: u64,
    /// Last write time in Windows ticks.
    pub modified: u64,
    /// The name inside one folder's listing, the full path in the scan's list.
    pub path: Vec<u16>,
}

pub fn is_notable(name: &[u16], size: u64) -> bool {
    if size >= LARGE_BYTES {
        return true;
    }
    if size < MIN_BYTES {
        return false;
    }
    let Some(dot) = name.iter().rposition(|&unit| unit == u16::from(b'.')) else {
        return false;
    };
    EXTENSIONS
        .iter()
        .any(|extension| lower_equals_ascii(&name[dot + 1..], extension))
}

/// Keeps the largest files, and never holds more than twice the limit. Equal
/// sizes go by path in UTF-16 order, which is how JavaScript compares text.
pub struct NotableList {
    files: Vec<NotableFile>,
    limit: usize,
}

impl Default for NotableList {
    fn default() -> Self {
        NotableList {
            files: Vec::new(),
            limit: LIMIT,
        }
    }
}

impl NotableList {
    pub fn is_empty(&self) -> bool {
        self.files.is_empty()
    }

    pub fn add(&mut self, file: NotableFile) {
        self.files.push(file);
        if self.files.len() >= self.limit * 2 {
            self.trim();
        }
    }

    /// Empties the list and returns the largest files in their final order.
    pub fn take(&mut self) -> Vec<NotableFile> {
        self.trim();
        std::mem::take(&mut self.files)
    }

    fn trim(&mut self) {
        self.files
            .sort_unstable_by(|a, b| b.size.cmp(&a.size).then_with(|| a.path.cmp(&b.path)));
        self.files.truncate(self.limit);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tree::tests::utf16;

    #[test]
    fn knows_the_file_kinds() {
        for name in ["a.dmp", "a.MDMP", "a.b.hdmp", "x.Log", "x.etl", ".tmp", "x.temp"] {
            assert!(is_notable(&utf16(name), MIN_BYTES), "{name}");
            assert!(!is_notable(&utf16(name), MIN_BYTES - 1), "{name}");
        }
        for name in ["dmp", "a.dmp2", "a.log.gz", "a.txt", "a.", "alog", ""] {
            assert!(!is_notable(&utf16(name), LARGE_BYTES - 1), "{name}");
            assert!(is_notable(&utf16(name), LARGE_BYTES), "{name}");
        }
    }

    #[test]
    fn keeps_the_largest_in_a_fixed_order() {
        let mut list = NotableList {
            files: Vec::new(),
            limit: 3,
        };
        for (path, size) in [
            ("d", 5),
            ("a", 1),
            ("c", 9),
            ("b", 5),
            ("e", 5),
            ("f", 2),
            ("g", 1),
            ("h", 2),
        ] {
            list.add(NotableFile {
                size,
                modified: 0,
                path: utf16(path),
            });
        }
        let kept: Vec<_> = list.take().into_iter().map(|file| file.path).collect();
        assert_eq!(kept, [utf16("c"), utf16("b"), utf16("d")]);
        assert!(list.is_empty());
    }
}
