//! Whether a path stays on this computer, found out without opening anything elsewhere.
//!
//! On Windows, opening a path on another computer signs the account in to that computer. A project
//! that someone else prepared can hold links, and git files that name a path, so whatever looks
//! into folders asks here before Windows follows either of them:
//!
//! - `check` reads the links on a path one at a time, by their text, and fails with `LeadsAway`
//!   when one of them leaves this computer. When it succeeds, the path can be opened as usual:
//!   what a local link leads to is always answered by Windows itself.
//! - `look` is for the entries of a listed folder, `named_by` for a path written in a file.
//!
//! Only links are judged by `check`. Whether a path may itself name a share is for the caller to
//! decide. A folder the user keeps on a network drive stays usable, and so do the links inside it
//! that lead to the same share. On other systems following a link signs in nowhere, and every
//! function here answers as the system does.
//!
//! The bridge plugin has the same rule for other computers (`local_links.py`). Keep the two alike.

use std::fs::{self, DirEntry, Metadata};
use std::io;
use std::path::{Path, PathBuf};

/// Inside the error for a link that leads to another computer, or to a place that is not known to
/// be on this one.
#[derive(Debug)]
struct LeadsAway;

impl std::fmt::Display for LeadsAway {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("a link leads to another computer")
    }
}

impl std::error::Error for LeadsAway {}

/// Whether an error of this module stands for a link that leads to another computer.
pub fn leads_away(error: &io::Error) -> bool {
    error.get_ref().is_some_and(|inner| inner.is::<LeadsAway>())
}

/// `fs::canonicalize` for a path that passes `check`.
pub fn canonicalize(path: &Path) -> io::Result<PathBuf> {
    check(path)?;
    fs::canonicalize(path)
}

/// `Path::is_file`. A link that leads away counts as a file, because it is there.
pub fn is_file(path: &Path) -> bool {
    match check(path) {
        Ok(()) => path.is_file(),
        Err(e) => leads_away(&e),
    }
}

#[cfg(test)]
thread_local! {
    /// How many entries this thread opened to learn about them.
    pub(crate) static OPENED: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// What an entry of a folder is, once links are followed.
pub struct Look {
    pub is_dir: bool,
    /// Of a file. A link that leads away has none.
    pub size: Option<u64>,
}

/// What an entry is, from a folder that was listed by its `exact` path. `own` is the entry's own
/// metadata. A link that leads away is a folder or a file by what the link itself records. Fails
/// for a broken link.
///
/// Only a link is opened. Windows lists a folder with all that is asked about its other entries, and
/// opening each of them is most of the time a large folder takes. The size it lists can be old: ask
/// `size_now` for the files that are shown.
pub fn look(entry: &DirEntry, own: &Metadata) -> io::Result<Look> {
    if !own.is_symlink() {
        return Ok(Look { is_dir: own.is_dir(), size: own.is_file().then_some(own.len()) });
    }
    let path = entry.path();
    if let Err(e) = check(&path) {
        return if leads_away(&e) { Ok(Look { is_dir: is_folder_link(entry), size: None }) } else { Err(e) };
    }
    #[cfg(test)]
    OPENED.set(OPENED.get() + 1);
    let found = fs::metadata(&path)?;
    Ok(Look { is_dir: found.is_dir(), size: found.is_file().then_some(found.len()) })
}

/// The size of a file that `look` found at an `exact` path, from the file itself. A folder on
/// Windows learns a new size only when the file is closed, and not at all when the file was written
/// by another of its names. `listed` stays the answer for a link, which is not followed here, and
/// for what cannot be examined.
pub fn size_now(path: &Path, listed: Option<u64>) -> Option<u64> {
    #[cfg(test)]
    OPENED.set(OPENED.get() + 1);
    match fs::symlink_metadata(path) {
        Ok(own) if own.is_file() => Some(own.len()),
        _ => listed,
    }
}

#[cfg(not(windows))]
mod system {
    use super::*;

    pub fn check(_path: &Path) -> io::Result<()> {
        Ok(())
    }

    pub fn exact(path: &Path) -> PathBuf {
        path.to_path_buf()
    }

    pub fn places(path: &Path) -> Vec<PathBuf> {
        vec![path.to_path_buf()]
    }

    pub fn named_by(folder: &Path, text: &Path) -> io::Result<PathBuf> {
        Ok(folder.join(text))
    }

    pub fn is_symbolic_link(path: &Path) -> io::Result<bool> {
        Ok(fs::symlink_metadata(path)?.is_symlink())
    }

    pub(super) fn is_folder_link(_entry: &DirEntry) -> bool {
        false
    }
}

#[cfg(windows)]
mod system {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::{OsStr, OsString};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::FileTypeExt;

    const VERBATIM: &str = r"\\?\";
    const SEPARATOR: u16 = b'\\' as u16;
    /// Windows gives up on a path that leads through more than 63 links.
    const MAX_STEPS: usize = 300;
    /// Names at the top of the system's own name space. A link to one of them can mean a device.
    const SYSTEM_NAMES: &[&str] =
        &["??", "device", "dosdevices", "global??", "sessions", "silos", "arcname", "systemroot"];

    fn away<T>() -> io::Result<T> {
        Err(io::Error::other(LeadsAway))
    }

    /// Fail with `LeadsAway` when a link on an absolute path leaves this computer, and with another
    /// error when a link cannot be followed. A path that is not there passes: opening it fails as
    /// usual.
    pub fn check(path: &Path) -> io::Result<()> {
        follow(path).map(|_| ())
    }

    /// The form of an absolute path in which Windows takes every name as it is written. In the
    /// usual form it reads `x.` as `x`, which can be another entry of the same folder.
    pub fn exact(path: &Path) -> PathBuf {
        if starts_with(path.as_os_str(), VERBATIM) {
            return path.to_path_buf();
        }
        let Ok(path) = std::path::absolute(path) else {
            return path.to_path_buf();
        };
        let units: Vec<u16> = path.as_os_str().encode_wide().collect();
        if starts_with(path.as_os_str(), r"\\.\") {
            return path;
        }
        let mut text = OsString::from(VERBATIM);
        if starts_with(path.as_os_str(), r"\\") {
            text.push("UNC");
            text.push(OsString::from_wide(&units[1..]));
        } else {
            text.push(&path);
        }
        text.into()
    }

    /// Where a path leads, as far as its links tell: for a drive on which Windows itself has no
    /// answer. Empty when it leads nowhere or away.
    pub fn places(path: &Path) -> Vec<PathBuf> {
        follow(path).unwrap_or_default().iter().map(Place::path).collect()
    }

    /// The path that a file in `folder` names, such as the `.git` file of a linked worktree. Fails
    /// with `LeadsAway` before anything there is opened.
    pub fn named_by(folder: &Path, text: &Path) -> io::Result<PathBuf> {
        // The usual form of the folder, in which `..` and `/` mean what they do in such a file.
        let folder = PathBuf::from(crate::workspace_files::display_path(folder));
        let path = std::path::absolute(folder.join(text))?;
        // No name of a file can hold a `?`, but one way to write a network path does.
        let is_odd = |path: &Path| path.as_os_str().encode_wide().any(|unit| unit == u16::from(b'?'));
        if is_odd(text) || is_odd(&path) {
            return away();
        }
        if starts_with(path.as_os_str(), r"\\") {
            // A folder on a share may name a place on that same share.
            let share = |path: &Path| match path.components().next() {
                Some(std::path::Component::Prefix(prefix)) => match prefix.kind() {
                    std::path::Prefix::UNC(server, share) => {
                        Some((server.to_ascii_lowercase(), share.to_ascii_lowercase()))
                    }
                    _ => None,
                },
                _ => None,
            };
            let own = std::path::absolute(&folder).ok().and_then(|folder| share(&folder));
            if own.is_none() || own != share(&path) {
                return away();
            }
        }
        check(&path)?;
        Ok(path)
    }

    /// Whether this is a symbolic link and not a junction, which the standard library takes for one
    /// too. Git goes into a folder behind a junction as into any other.
    pub fn is_symbolic_link(path: &Path) -> io::Result<bool> {
        #[repr(C)]
        struct FindData {
            attributes: u32,
            times: [u32; 6],
            size: [u32; 2],
            tag: u32,
            reserved: u32,
            name: [u16; 260],
            short_name: [u16; 14],
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn FindFirstFileW(path: *const u16, found: *mut FindData) -> *mut std::ffi::c_void;
            fn FindClose(search: *mut std::ffi::c_void) -> i32;
        }
        const LINK_TAG: u32 = 0xA000_000C;
        if !fs::symlink_metadata(path)?.is_symlink() {
            return Ok(false);
        }
        let text: Vec<u16> = exact(path).as_os_str().encode_wide().chain([0]).collect();
        let mut found = std::mem::MaybeUninit::<FindData>::zeroed();
        // Reads the entry in the folder around it. The link is not followed.
        let search = unsafe { FindFirstFileW(text.as_ptr(), found.as_mut_ptr()) };
        if search as isize == -1 {
            return Err(io::Error::last_os_error());
        }
        unsafe { FindClose(search) };
        Ok(unsafe { found.assume_init() }.tag == LINK_TAG)
    }

    pub(super) fn is_folder_link(entry: &DirEntry) -> bool {
        entry.file_type().is_ok_and(|kind| kind.is_symlink_dir())
    }

    fn starts_with(text: &OsStr, start: &str) -> bool {
        let mut units = text.encode_wide();
        start.encode_utf16().all(|unit| units.next() == Some(unit))
    }

    /// The names between the separators of a path.
    fn split(text: &OsStr) -> Vec<OsString> {
        let units: Vec<u16> = text.encode_wide().collect();
        units.split(|unit| *unit == SEPARATOR).map(OsString::from_wide).collect()
    }

    fn names(text: &OsStr) -> Vec<OsString> {
        split(text).into_iter().filter(|name| !name.is_empty()).collect()
    }

    /// `name:stream` opens the link `name`, and only `name` shows that it is one.
    fn without_stream(name: &OsStr) -> OsString {
        let units: Vec<u16> = name.encode_wide().take_while(|unit| *unit != u16::from(b':')).collect();
        OsString::from_wide(&units)
    }

    fn join(drive: &OsStr, names: &[OsString]) -> PathBuf {
        let mut text = drive.to_owned();
        for name in names {
            text.push("\\");
            text.push(name);
        }
        if names.is_empty() {
            text.push("\\");
        }
        text.into()
    }

    /// A drive and names below it.
    type Way = (OsString, Vec<OsString>);

    /// How far a path has been followed.
    #[derive(Debug, Clone, PartialEq, Eq, Hash)]
    pub(crate) struct Place {
        /// In its `\\?\` form.
        drive: OsString,
        /// With no link left in them.
        names: Vec<OsString>,
        /// A relative link starts from the way that led here. Behind a junction that can be the
        /// name of the junction or the place it leads to, depending on what lies between. Windows
        /// does not say which, so every way is looked at.
        ways: Vec<Way>,
    }

    impl Place {
        pub(crate) fn at(drive: OsString, names: Vec<OsString>) -> Self {
            Self { ways: vec![(drive.clone(), names.clone())], drive, names }
        }

        pub(crate) fn path(&self) -> PathBuf {
            join(&self.drive, &self.names)
        }

        /// The top of a drive letter. The letter can stand for a folder of another drive, and that
        /// of a network drive stands for a share.
        fn on_drive(letter: char) -> Self {
            let drive = OsString::from(format!("{VERBATIM}{letter}:"));
            let real = fs::canonicalize(join(&drive, &[])).ok();
            match real.as_ref().and_then(|real| split_drive(real.as_os_str())) {
                Some((Top::Letter(letter), rest)) => {
                    Self::at(format!("{VERBATIM}{letter}:").into(), names(&rest))
                }
                Some((Top::Volume(top) | Top::Share(top), rest)) => Self::at(top, names(&rest)),
                None => Self::at(drive, Vec::new()),
            }
        }
    }

    enum Top {
        Letter(char),
        /// A local volume without a letter, as one that is mounted in a folder.
        Volume(OsString),
        Share(OsString),
    }

    /// What a path in its usual or its `\\?\` form starts from, and the text after that. A share
    /// only in the second form.
    fn split_drive(path: &OsStr) -> Option<(Top, OsString)> {
        let units: Vec<u16> = path.encode_wide().collect();
        let verbatim = starts_with(path, VERBATIM);
        let begin = if verbatim { VERBATIM.len() } else { 0 };
        let text = String::from_utf16_lossy(&units[begin..]);
        let parts: Vec<&str> = text.split('\\').collect();
        if let [letter, b':'] = parts[0].as_bytes() {
            if letter.is_ascii_alphabetic() {
                return Some((Top::Letter(char::from(*letter)), OsString::from_wide(&units[begin + 2..])));
            }
        }
        if !verbatim {
            return None;
        }
        let first = parts[0].to_ascii_lowercase();
        let is_volume = first.starts_with("volume{") && first.ends_with('}');
        let count = match &parts[..] {
            _ if is_volume => 1,
            [_, device, volume, ..]
                if first == "globalroot" && device.eq_ignore_ascii_case("device") && is_disk(volume) =>
            {
                3
            }
            [_, server, share, ..] if first == "unc" && !server.is_empty() && !share.is_empty() => 3,
            _ => return None,
        };
        // The text can be longer or shorter than its units, so the end is counted in separators.
        let end = units[begin..]
            .iter()
            .enumerate()
            .filter(|(_, unit)| **unit == SEPARATOR)
            .nth(count - 1)
            .map_or(units.len(), |(at, _)| begin + at);
        let top = OsString::from_wide(&units[..end]);
        let rest = OsString::from_wide(&units[end..]);
        Some((if first == "unc" { Top::Share(top) } else { Top::Volume(top) }, rest))
    }

    /// `HarddiskVolume3` or `HarddiskVolumeShadowCopy3`.
    fn is_disk(name: &str) -> bool {
        let name = name.to_ascii_lowercase();
        name.strip_prefix("harddiskvolume")
            .map(|rest| rest.strip_prefix("shadowcopy").unwrap_or(rest))
            .is_some_and(|number| !number.is_empty() && number.bytes().all(|b| b.is_ascii_digit()))
    }

    /// The places an absolute path can lead to. Empty when it leads nowhere.
    pub(super) fn follow(path: &Path) -> io::Result<Vec<Place>> {
        let path = exact(path);
        let (start, rest) = match split_drive(path.as_os_str()) {
            Some((Top::Letter(letter), rest)) => (Place::on_drive(letter), rest),
            // The caller's own path may name a share.
            Some((Top::Volume(top) | Top::Share(top), rest)) => (Place::at(top, Vec::new()), rest),
            None => return away(),
        };
        walk(start, names(&rest), &mut HashMap::new())
    }

    type Known = HashMap<(Place, Vec<OsString>), Vec<Place>>;

    fn add(found: &mut Vec<Place>, more: Vec<Place>) {
        for place in more {
            if !found.contains(&place) {
                found.push(place);
            }
        }
    }

    /// Go on from `at` by the names `ahead`, up to the first link and then along it.
    fn walk(mut at: Place, ahead: Vec<OsString>, known: &mut Known) -> io::Result<Vec<Place>> {
        let key = (at.clone(), ahead);
        if let Some(found) = known.get(&key) {
            return Ok(found.clone()); // also the answer for a link that leads back to itself
        }
        if known.len() >= MAX_STEPS {
            return Err(io::Error::other("too many links"));
        }
        known.insert(key.clone(), Vec::new());
        let ahead = &key.1;
        let mut found = Vec::new();
        for (index, name) in ahead.iter().enumerate() {
            let name = without_stream(name);
            let rest = &ahead[index + 1..];
            let mut by_name = at.ways.clone();
            by_name.iter_mut().for_each(|(_, names)| names.push(name.clone()));
            at.names.push(name);
            let here = join(&at.drive, &at.names);
            let is_link = match fs::symlink_metadata(&here) {
                Ok(meta) => meta.file_type().is_symlink(),
                // Windows lets an account pass through a folder that it may not examine.
                Err(e) if e.kind() == io::ErrorKind::PermissionDenied => false,
                // As it is for Windows, whatever the reason: nothing can be opened here.
                Err(e) if is_nowhere(&e) => return Ok(found),
                Err(e) => return Err(e),
            };
            if !is_link {
                at.ways = by_name;
                continue;
            }
            at.names.pop();
            // Something that stands for another path in a way this does not know.
            let Ok(target) = fs::read_link(&here) else { return away() };
            let target = target.into_os_string();
            for (start, by, junction) in targets(&at, &target)? {
                if junction {
                    for mut end in walk(start, by, known)? {
                        for way in by_name.iter().cloned().chain([(end.drive.clone(), end.names.clone())]) {
                            if !end.ways.contains(&way) {
                                end.ways.push(way);
                            }
                        }
                        add(&mut found, walk(end, rest.to_vec(), known)?);
                    }
                } else {
                    add(&mut found, walk(start, [&by[..], rest].concat(), known)?);
                }
            }
            known.insert(key, found.clone());
            return Ok(found);
        }
        found.push(at);
        known.insert(key, found.clone());
        Ok(found)
    }

    fn is_nowhere(error: &io::Error) -> bool {
        const ERROR_INVALID_NAME: i32 = 123;
        const ERROR_BAD_PATHNAME: i32 = 161;
        matches!(error.kind(), io::ErrorKind::NotFound | io::ErrorKind::NotADirectory)
            || matches!(error.raw_os_error(), Some(ERROR_INVALID_NAME | ERROR_BAD_PATHNAME))
    }

    /// Where to start again for the target of a link in `at`, by which names, and whether the link
    /// can be a junction, which keeps its own name in the way to what lies behind it.
    pub(super) fn targets(at: &Place, target: &OsStr) -> io::Result<Vec<(Place, Vec<OsString>, bool)>> {
        let mut found = Vec::new();
        let parts = split(target);
        if let Some((top, rest)) = split_drive(target) {
            // Windows does not look at `..` behind a drive, so it is not a place to guess.
            if split(&rest).iter().any(|name| name == "." || name == "..") {
                return away();
            }
            let start = match top {
                Top::Letter(letter) => Place::on_drive(letter),
                Top::Volume(top) => Place::at(top, Vec::new()),
                Top::Share(_) => return away(),
            };
            return Ok(vec![(start, names(&rest), true)]);
        }
        let units: Vec<u16> = target.encode_wide().collect();
        if units.len() > 1 && units[..2].iter().all(|unit| [SEPARATOR, u16::from(b'/')].contains(unit)) {
            return away();
        }
        // No name can hold a slash, and only `\` separates names here: such a link is broken.
        if units.contains(&u16::from(b'/')) {
            return Ok(found);
        }
        let from_the_top = units.first() == Some(&SEPARATOR);
        if from_the_top {
            let first = without_stream(&parts[1]).to_string_lossy().to_lowercase();
            // A local volume by the name of its device, which only a junction can mean. A link can
            // mean the drive it is on, so both are looked at.
            let is_volume = first == "device" && parts.get(2).is_some_and(|name| is_disk(&name.to_string_lossy()));
            if is_volume && !parts.iter().any(|name| name == "." || name == "..") {
                let mut drive = OsString::from(r"\\?\GLOBALROOT\Device\");
                drive.push(&parts[2]);
                let below = parts[3..].iter().filter(|name| !name.is_empty()).cloned().collect();
                found.push((Place::at(drive, Vec::new()), below, true));
            } else if SYSTEM_NAMES.contains(&first.as_str()) {
                return away();
            }
            if matches!(split_drive(&at.drive), Some((Top::Share(_), _))) {
                return away();
            }
        }
        for (drive, way) in &at.ways {
            // `..` drops the name before it, whatever that is.
            let mut steps = if from_the_top { Vec::new() } else { way.clone() };
            let mut before = OsStr::new("");
            let mut above = false;
            for step in &parts {
                if step == ".." {
                    above |= steps.pop().is_none();
                } else if (!step.is_empty() && step != ".") || (step.is_empty() && before == ".") {
                    // Windows ignores a repeated separator, but after `.` it leaves an empty name,
                    // which is what a `..` further on takes back.
                    steps.push(step.clone());
                }
                before = step;
            }
            if !above {
                steps.retain(|step| !step.is_empty());
                found.push((Place::at(drive.clone(), Vec::new()), steps, false));
            }
        }
        Ok(found)
    }
}

use system::is_folder_link;
pub use system::{check, exact, is_symbolic_link, named_by, places};

#[cfg(test)]
#[path = "local_links_tests.rs"]
pub(crate) mod tests;
