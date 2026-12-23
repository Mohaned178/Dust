//! Name comparison that gives the same answer as JavaScript's `toLowerCase`,
//! which the TypeScript scanner uses.

use crate::tree::FileMarker;

const SEPARATOR: u16 = b'\\' as u16;

/// Lowercases UTF-16 text and keeps unpaired surrogates as they are.
pub fn lower(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut run = String::new();
    for unit in char::decode_utf16(text.iter().copied()) {
        match unit {
            Ok(c) => run.push(c),
            Err(lone) => {
                out.extend(run.to_lowercase().encode_utf16());
                run.clear();
                out.push(lone.unpaired_surrogate());
            }
        }
    }
    out.extend(run.to_lowercase().encode_utf16());
    out
}

/// Whether `lower(name) == target`, without allocating for ASCII names.
pub fn lower_equals(name: &[u16], target: &[u16]) -> bool {
    for (index, &unit) in name.iter().enumerate() {
        if unit >= 0x80 {
            return lower(name) == target;
        }
        // ASCII lowercases one to one, so a different prefix settles it.
        if target.get(index) != Some(&u16::from((unit as u8).to_ascii_lowercase())) {
            return false;
        }
    }
    name.len() == target.len()
}

pub fn lower_equals_ascii(name: &[u16], target: &str) -> bool {
    // Every UTF-16 unit lowercases to at least one unit.
    if name.len() > target.len() {
        return false;
    }
    let mut buffer = [0u16; 32];
    let Some(units) = buffer.get_mut(..target.len()) else {
        return false;
    };
    for (unit, byte) in units.iter_mut().zip(target.bytes()) {
        *unit = u16::from(byte);
    }
    lower_equals(name, units)
}

const PROJECT_FILES: [(&str, FileMarker); 8] = [
    ("cargo.toml", FileMarker::CargoToml),
    ("pom.xml", FileMarker::PomXml),
    ("build.gradle", FileMarker::GradleBuild),
    ("build.gradle.kts", FileMarker::GradleBuild),
    ("settings.gradle", FileMarker::GradleBuild),
    ("settings.gradle.kts", FileMarker::GradleBuild),
    ("pyproject.toml", FileMarker::Pyproject),
    ("requirements.txt", FileMarker::Pyproject),
];

/// The same names as core/src/scanner/project-files.ts. Runs for every file, so it never allocates.
pub fn project_file(name: &[u16]) -> Option<FileMarker> {
    // Only the Kelvin sign and İ lowercase from outside ASCII into it, and İ becomes two units,
    // which no name here has.
    fn is(text: &[u16], target: &str) -> bool {
        text.len() == target.len()
            && text.iter().zip(target.bytes()).all(|(&unit, byte)| match unit {
                0x212a => byte == b'k',
                0x41..=0x5a => unit + 32 == u16::from(byte),
                _ => unit == u16::from(byte),
            })
    }
    let tail = name.len().checked_sub(".csproj".len())?;
    if is(&name[tail..], ".csproj") {
        return Some(FileMarker::Csproj);
    }
    PROJECT_FILES
        .iter()
        .find(|(target, _)| is(name, target))
        .map(|&(_, kind)| kind)
}

/// Whether any part of a path is a folder called `target`.
pub fn path_has_segment(path: &[u16], target: &str) -> bool {
    path.split(|&unit| unit == SEPARATOR || unit == u16::from(b'/'))
        .any(|segment| lower_equals_ascii(segment, target))
}

/// What the scan leaves out. Both lists arrive lowercased and normalized.
#[derive(Default)]
pub struct Exclusions {
    pub names: Vec<Vec<u16>>,
    pub paths: Vec<Vec<u16>>,
}

/// The path exclusions that matter inside one folder.
#[derive(Debug, Default, PartialEq, Eq)]
pub enum FolderExclusions {
    #[default]
    None,
    Everything,
    Children(Vec<Vec<u16>>),
}

impl Exclusions {
    pub fn name(&self, name: &[u16]) -> bool {
        self.names.iter().any(|excluded| lower_equals(name, excluded))
    }

    pub fn inside(&self, folder: &[u16]) -> FolderExclusions {
        if self.paths.is_empty() {
            return FolderExclusions::None;
        }
        let mut prefix = lower(folder);
        if prefix.last() != Some(&SEPARATOR) {
            prefix.push(SEPARATOR);
        }
        let mut children = Vec::new();
        for path in &self.paths {
            if prefix.starts_with(path) && prefix.get(path.len()) == Some(&SEPARATOR) {
                return FolderExclusions::Everything;
            }
            if let Some(rest) = path.strip_prefix(prefix.as_slice()) {
                if !rest.is_empty() && !rest.contains(&SEPARATOR) {
                    children.push(rest.to_vec());
                }
            }
        }
        if children.is_empty() {
            FolderExclusions::None
        } else {
            FolderExclusions::Children(children)
        }
    }
}

impl FolderExclusions {
    pub fn excludes(&self, name: &[u16]) -> bool {
        match self {
            FolderExclusions::None => false,
            FolderExclusions::Everything => true,
            FolderExclusions::Children(names) => names.iter().any(|excluded| lower_equals(name, excluded)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utf16(text: &str) -> Vec<u16> {
        text.encode_utf16().collect()
    }

    #[test]
    fn lowercases_like_javascript() {
        assert_eq!(lower(&utf16("ÄÖ Ünï.TXT")), utf16("äö ünï.txt"));
        assert_eq!(lower(&utf16("İ")), utf16("i\u{307}"));
        assert_eq!(lower(&utf16("ΟΔΟΣ")), utf16("οδος"));
        assert_eq!(lower(&[0xd800, 0x41, 0xdc00]), vec![0xd800, 0x61, 0xdc00]);
    }

    #[test]
    fn compares_names() {
        assert!(lower_equals_ascii(&utf16("PageFile.SYS"), "pagefile.sys"));
        assert!(!lower_equals_ascii(&utf16("pagefile.sy"), "pagefile.sys"));
        assert!(!lower_equals_ascii(&utf16("pagefile.sys2"), "pagefile.sys"));
        assert!(!lower_equals_ascii(&[], "a"));
        // The Kelvin sign lowercases to a plain k in JavaScript too.
        assert!(lower_equals_ascii(&utf16("pac\u{212a}age.json"), "package.json"));
        assert!(lower_equals(&utf16("STRASSE Ä"), &utf16("strasse ä")));
        assert!(!lower_equals(&utf16("é"), &utf16("e")));
    }

    #[test]
    fn knows_project_files() {
        use FileMarker::*;
        for (name, kind) in [
            ("Cargo.toml", CargoToml),
            ("App.CSPROJ", Csproj),
            (".csproj", Csproj),
            ("日本.csproj", Csproj),
            ("POM.xml", PomXml),
            ("build.gradle", GradleBuild),
            ("Build.Gradle.kts", GradleBuild),
            // The Kelvin sign lowercases to a plain k in JavaScript.
            ("build.gradle.\u{212a}ts", GradleBuild),
            ("settings.gradle", GradleBuild),
            ("settings.gradle.kts", GradleBuild),
            ("pyproject.toml", Pyproject),
            ("REQUIREMENTS.TXT", Pyproject),
        ] {
            assert_eq!(project_file(&utf16(name)), Some(kind), "{name}");
        }
        for name in [
            "",
            "csproj",
            "a.csproj.user",
            "a.cspro",
            "cargo.toml.bak",
            "cargo.tom",
            "xpom.xml",
            "xbuild.gradle",
            "build.gradle.kt",
            "requirements-dev.txt",
            "package.json",
            "pyproject.tom\u{141}",
            "pyproject.toml ",
        ] {
            assert_eq!(project_file(&utf16(name)), None, "{name}");
        }
    }

    #[test]
    fn finds_path_segments() {
        assert!(path_has_segment(&utf16("C:\\a\\Node_Modules\\b"), "node_modules"));
        assert!(!path_has_segment(&utf16("C:\\a\\node_modules2"), "node_modules"));
    }

    #[test]
    fn applies_path_exclusions() {
        let exclusions = Exclusions {
            names: vec![],
            paths: vec![utf16("c:\\data\\skip"), utf16("d:\\")],
        };
        assert_eq!(exclusions.inside(&utf16("C:\\")), FolderExclusions::None);
        let data = exclusions.inside(&utf16("C:\\Data"));
        assert!(data.excludes(&utf16("SKIP")));
        assert!(!data.excludes(&utf16("skip2")));
        assert_eq!(
            exclusions.inside(&utf16("C:\\Data\\Skip")),
            FolderExclusions::Everything
        );
        assert_eq!(
            exclusions.inside(&utf16("C:\\Data\\Skip\\deep")),
            FolderExclusions::Everything
        );
        assert_eq!(exclusions.inside(&utf16("C:\\Data\\Skip2")), FolderExclusions::None);
        // A whole drive never matches its own children, as in TypeScript.
        assert_eq!(exclusions.inside(&utf16("D:\\")), FolderExclusions::None);
    }
}
