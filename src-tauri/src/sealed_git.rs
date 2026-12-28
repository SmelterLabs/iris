//! `git status` and `git diff` for a folder whose git settings Iris does not trust.
//!
//! A repository's own configuration comes with the repository, and it can name programs that git
//! starts while it only compares files: filters (`filter.<name>.clean`), hooks, a file-system
//! monitor, the command that fetches a missing object. Switching them off by name is not enough:
//! the configuration can change before git reads it again, and git forgets long `-c` options.
//!
//! So these commands never open it. They get a git directory of Iris's own (`GIT_DIR`), made for
//! one reading and deleted afterwards. It holds the id of the last commit, a copy of the index and
//! of the ignore and attribute rules, and a configuration with the settings listed in
//! `KEPT_SETTINGS`, none of which names a program. Objects and files are read where they are.
//!
//! - Filters from the user's own git configuration, such as Git LFS, keep working.
//! - Git would look into a submodule with the submodule's own configuration. It is told not to,
//!   and every submodule is looked at here in the same way as the repository around it.
//! - The working folder is the one that holds `.git`, whatever `core.worktree` says.
//! - One reading has one time limit and one limit for everything it copies, submodules included.
//! - On Windows git is not started for a repository whose own files lead to another computer: a
//!   link, the `.git` file of a worktree, an included configuration, a borrowed object store. It
//!   would open them, and that signs in there (`leads_away`).
//!
//! The bridge plugin does the same for other computers (`sealed_git.py`). Keep the two alike.

use crate::local_links;
use crate::secret_files::open_without_waiting;
use crate::workspace_files::{display_path, is_network_path, is_safe_repo_path};
use directories::BaseDirs;
use std::collections::{HashMap, HashSet};
use std::ffi::OsStr;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdout, Command, Stdio};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

/// Settings that shape what `status` and `diff` report and name no program. They are all that is
/// taken over from a repository's own configuration.
const KEPT_SETTINGS: &[&str] = &[
    "core.abbrev",
    "core.attributesfile",
    "core.autocrlf",
    "core.bigfilethreshold",
    "core.checkstat",
    "core.eol",
    "core.excludesfile",
    "core.filemode",
    "core.ignorecase",
    "core.ignorestat",
    "core.longpaths",
    "core.precomposeunicode",
    "core.protecthfs",
    "core.protectntfs",
    "core.sparsecheckout",
    "core.sparsecheckoutcone",
    "core.symlinks",
    "core.trustctime",
    "diff.algorithm",
    "diff.context",
    "diff.dstprefix",
    "diff.indentheuristic",
    "diff.interhunkcontext",
    "diff.mnemonicprefix",
    "diff.noprefix",
    "diff.renamelimit",
    "diff.renames",
    "diff.srcprefix",
    "diff.suppressblankempty",
    "index.sparse",
    "sparse.expectfilesoutsideofpatterns",
    "status.renamelimit",
    "status.renames",
    "status.showuntrackedfiles",
];
/// The same for a named diff driver: the last part of `diff.<driver>.<setting>`.
const KEPT_DRIVER_SETTINGS: &[&str] = &["algorithm", "binary", "funcname", "xfuncname"];

/// Variables that would tell git to use another repository than the one around the folder.
const REPOSITORY_VARIABLES: &[&str] = &[
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_COMMON_DIR",
    "GIT_DIR",
    "GIT_INDEX_FILE",
    "GIT_NAMESPACE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_WORK_TREE",
];

/// Most that is copied out of git directories for one reading. An index needs about 100 bytes
/// for each file of the repository.
const MAX_COPIED_BYTES: u64 = 512 * 1024 * 1024;
const MAX_SETTINGS_BYTES: usize = 4 * 1024 * 1024;
const MAX_SHORT_ANSWER_BYTES: usize = 256 * 1024;
/// Largest file of ignore or attribute rules that a repository's settings may name.
const MAX_RULES_BYTES: u64 = 16 * 1024 * 1024;
const MAX_SUBMODULE_LIST_BYTES: usize = 4 * 1024 * 1024;
const MAX_FOLDERS_BYTES: usize = 16 * 1024 * 1024;
/// Submodules of the asked repository that are read at the same time.
const SUBMODULES_AT_ONCE: usize = 8;
/// How deep submodules inside submodules are followed. Links can make them endless.
const MAX_SUBMODULE_DEPTH: usize = 10;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// What git opens in a git directory to answer the commands used here.
const GIT_DIR_NAMES: &[&str] = &[
    "HEAD", "commondir", "config", "config.worktree", "index", "info", "info/attributes",
    "info/exclude", "info/grafts", "info/sparse-checkout", "objects", "packed-refs", "refs",
    "reftable", "shallow",
];
/// Links from one reference to the next, object stores that borrow from another, and files that
/// include one another: git follows no more than this either.
const MAX_CHAIN: usize = 10;
/// How deep git keeps files in an object store, as in `objects/info/commit-graphs`.
const MAX_STORE_DEPTH: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum GitFailure {
    /// The `git` program is not installed, or not on the search path.
    NotInstalled,
    TimedOut,
    /// The folder is not in a working folder of a repository.
    NotRepo,
    /// Git refuses the repository because its folder belongs to another user.
    OtherOwner,
    /// The repository's settings name another folder as its working folder.
    OtherWorkTree,
    Failed,
}

#[derive(Clone)]
pub(crate) struct GitOutput {
    pub bytes: Vec<u8>,
    pub exit_code: Option<i32>,
    /// There was more than could be read, within the size limit or within the time.
    pub truncated: bool,
}

/// What one reading may use, shared by everything that belongs to it.
pub(crate) struct Limits {
    deadline: Instant,
    room: Mutex<u64>,
    #[cfg(test)]
    spawns: AtomicUsize,
}

impl Limits {
    pub fn new(time: Duration) -> Self {
        Self {
            deadline: Instant::now() + time,
            room: Mutex::new(MAX_COPIED_BYTES),
            #[cfg(test)]
            spawns: AtomicUsize::new(0),
        }
    }

    fn time_left(&self) -> Duration {
        self.deadline.saturating_duration_since(Instant::now())
    }

    /// Take `bytes` off what may still be copied. `false` when that is more than is left.
    fn take_room(&self, bytes: u64) -> bool {
        let mut room = self.room.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let left = room.checked_sub(bytes);
        *room = left.unwrap_or(0);
        left.is_some()
    }

    #[cfg(test)]
    pub fn spawns(&self) -> usize {
        self.spawns.load(Ordering::Relaxed)
    }
}

/// On Windows, Git for Windows puts a small launcher (`.../Git/cmd/git.exe`) on `PATH`, which
/// spawns the real binary (`.../Git/mingw64/bin/git.exe`) on every call. When the first `git` on
/// `PATH` is that launcher and its sibling real binary exists as a local regular file, resolve it
/// directly. Never trusts relative/repo-local `PATH` entries and preserves exact `PATH` order.
#[cfg(windows)]
fn resolve_real_git_in_path(path_env: &OsStr) -> Option<PathBuf> {
    for dir in std::env::split_paths(path_env) {
        if !dir.is_absolute() || is_network_path(&dir.to_string_lossy()) {
            continue;
        }
        let candidate = dir.join("git.exe");
        if fs::symlink_metadata(&candidate).is_ok() {
            if local_links::check(&candidate).is_err()
                || !fs::metadata(&candidate).is_ok_and(|meta| meta.is_file())
                || !dir.file_name().is_some_and(|name| name.eq_ignore_ascii_case("cmd"))
            {
                return None;
            }
            let root = dir.parent()?;
            for flavor in ["mingw64", "ucrt64", "mingw32"] {
                let real = root.join(flavor).join("bin").join("git.exe");
                if !is_network_path(&real.to_string_lossy())
                    && local_links::check(&real).is_ok()
                    && fs::metadata(&real).is_ok_and(|meta| meta.is_file())
                {
                    return Some(real);
                }
            }
            return None;
        }
        // Respect non-.exe wrappers earlier on PATH instead of jumping past them.
        if ["git.com", "git.cmd", "git.bat"].iter().any(|name| fs::symlink_metadata(dir.join(name)).is_ok()) {
            return None;
        }
    }
    None
}

#[cfg(windows)]
fn git_program() -> &'static OsStr {
    static PROGRAM: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    PROGRAM
        .get_or_init(|| std::env::var_os("PATH").and_then(|path| resolve_real_git_in_path(&path)))
        .as_deref()
        .map(Path::as_os_str)
        .unwrap_or_else(|| OsStr::new("git"))
}

#[cfg(not(windows))]
fn git_program() -> &'static OsStr {
    OsStr::new("git")
}

/// `git` in `dir`, set up to read only: no prompt, no index refresh written back, no missing
/// object fetched, no bare repository picked up inside another one, and paths taken literally.
///
/// On its own it still reads the configuration of the repository `dir` is in, so it is only good
/// for commands that run nothing: `rev-parse`, `symbolic-ref` and `config --list`.
fn git_command(dir: &Path) -> Command {
    let mut cmd = Command::new(git_program());
    cmd.current_dir(dir)
        .args(["-c", "core.quotepath=false", "-c", "core.fsmonitor=false", "-c", "color.ui=false"])
        .args(["-c", "safe.bareRepository=explicit"])
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_ALLOW_PROTOCOL", "")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    for name in REPOSITORY_VARIABLES {
        cmd.env_remove(name);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    cmd
}

#[cfg(windows)]
fn wait_for_exit(child: &mut Child, limits: &Limits) -> Result<std::process::ExitStatus, GitFailure> {
    use std::os::windows::io::AsRawHandle;
    #[link(name = "kernel32")]
    extern "system" {
        fn WaitForSingleObject(handle: isize, milliseconds: u32) -> u32;
    }
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    if let Ok(Some(status)) = child.try_wait() {
        return Ok(status);
    }
    let left = limits.time_left();
    if left.is_zero() {
        stop(child);
        return Err(GitFailure::TimedOut);
    }
    let millis = u32::try_from(left.as_millis().max(1)).unwrap_or(u32::MAX - 1);
    if unsafe { WaitForSingleObject(child.as_raw_handle() as isize, millis) } == WAIT_OBJECT_0 {
        if let Ok(Some(status)) = child.try_wait() {
            return Ok(status);
        }
    }
    stop(child);
    Err(GitFailure::TimedOut)
}

#[cfg(not(windows))]
fn wait_for_exit(child: &mut Child, limits: &Limits) -> Result<std::process::ExitStatus, GitFailure> {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) if !limits.time_left().is_zero() => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                stop(child);
                return Err(GitFailure::TimedOut);
            }
        }
    }
}

/// Run a prepared command and parse its output with `read`, on a thread of its own so that the
/// time limit holds whatever git does. Returns the parsed value, the exit code (`None` when git
/// was stopped because `read` left something), whether output was cut, and stderr if kept.
fn run_with<T: Send + 'static>(
    mut cmd: Command,
    limits: &Limits,
    read: impl FnOnce(ChildStdout) -> (T, bool) + Send + 'static,
) -> Result<(T, Option<i32>, bool, String), GitFailure> {
    if limits.time_left().is_zero() {
        return Err(GitFailure::TimedOut);
    }
    #[cfg(test)]
    limits.spawns.fetch_add(1, Ordering::Relaxed);
    let mut child = cmd.spawn().map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => GitFailure::NotInstalled,
        _ => GitFailure::Failed,
    })?;
    let stdout = child.stdout.take();
    let (done, answer) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = done.send(stdout.map(read));
    });
    let answer = answer.recv_timeout(limits.time_left());
    let (value, truncated) = match answer {
        Ok(Some(answer)) => answer,
        _ => {
            stop(&mut child);
            return Err(if answer.is_err() { GitFailure::TimedOut } else { GitFailure::Failed });
        }
    };
    if truncated {
        stop(&mut child);
    }
    let status = wait_for_exit(&mut child, limits)?;
    let mut errors = Vec::new();
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr.take(MAX_SHORT_ANSWER_BYTES as u64).read_to_end(&mut errors);
    }
    let exit_code = if truncated { None } else { status.code() };
    Ok((value, exit_code, truncated, String::from_utf8_lossy(&errors).into_owned()))
}

/// Run a prepared command and read its output with `read`, on a thread of its own so that the
/// time limit holds whatever git does. Returns what was read, the exit code (`None` when git was
/// stopped because `read` left something) and the error text, if the command keeps it.
fn run(
    cmd: Command,
    limits: &Limits,
    read: impl FnOnce(ChildStdout) -> (Vec<u8>, bool) + Send + 'static,
) -> Result<(GitOutput, String), GitFailure> {
    let (bytes, exit_code, truncated, errors) = run_with(cmd, limits, read)?;
    Ok((GitOutput { bytes, exit_code, truncated }, errors))
}

/// End git. The `git` on the search path of Windows is usually a launcher, and ending only that
/// would leave the real one running.
fn stop(child: &mut Child) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let windows = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
        let _ = Command::new(Path::new(&windows).join("System32").join("taskkill.exe"))
            .args(["/PID", &child.id().to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW)
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

/// Read at most `limit` bytes; the second value tells whether there was more.
fn up_to(limit: usize) -> impl FnOnce(ChildStdout) -> (Vec<u8>, bool) + Send + 'static {
    move |stdout| {
        let mut bytes = Vec::new();
        let _ = stdout.take(limit as u64 + 1).read_to_end(&mut bytes);
        let truncated = bytes.len() > limit;
        bytes.truncate(limit);
        (bytes, truncated)
    }
}

/// The submodules in the output of `git ls-files -v --stage -z`: the mark of each, and its path.
fn submodule_paths(stdout: ChildStdout) -> (Vec<u8>, bool) {
    let mut stdout = BufReader::new(stdout);
    let (mut paths, mut record) = (Vec::new(), Vec::new());
    while matches!(
        stdout.by_ref().take(MAX_SHORT_ANSWER_BYTES as u64).read_until(0, &mut record),
        Ok(read) if read > 0
    ) {
        // No path is this long: the index was made to fill the memory.
        if record.len() == MAX_SHORT_ANSWER_BYTES {
            return (paths, true);
        }
        if record.get(1..).is_some_and(|rest| rest.starts_with(b" 160000 ")) {
            if let Some(tab) = record.iter().position(|b| *b == b'\t') {
                paths.push(record[0]);
                paths.extend_from_slice(&record[tab + 1..]);
            }
        }
        if paths.len() > MAX_SUBMODULE_LIST_BYTES {
            return (paths, true);
        }
        record.clear();
    }
    (paths, false)
}

/// A path in git's output. `None` for bytes that are no path on this platform.
fn path_from_git(bytes: &[u8]) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Some(PathBuf::from(std::ffi::OsStr::from_bytes(bytes)))
    }
    #[cfg(not(unix))]
    std::str::from_utf8(bytes).ok().map(PathBuf::from)
}

fn is_object_id(text: &[u8]) -> bool {
    matches!(text.len(), 40 | 64) && text.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Folders and submodules extracted in one pass from `git ls-files -v --stage --full-name -z`.
struct IndexListing {
    folders: Vec<u8>,
    submodules: Vec<u8>,
    submodules_truncated: bool,
}

fn parse_index_listing(stdout: ChildStdout) -> (IndexListing, bool) {
    // Tag + mode + 64-char SHA-256 object id + stage + tab is well under 128 bytes.
    const RECORD_LIMIT: usize = MAX_SHORT_ANSWER_BYTES + 128;
    let mut stdout = BufReader::new(stdout);
    let (mut folders, mut total) = (HashSet::new(), 0usize);
    let (mut submodules, mut submodules_truncated) = (Vec::new(), false);
    let (mut record, mut path) = (Vec::new(), Vec::new());
    while matches!(
        stdout.by_ref().take(RECORD_LIMIT as u64).read_until(0, &mut record),
        Ok(read) if read > 0
    ) {
        let Some(tab) = record.iter().position(|b| *b == b'\t') else {
            return (
                IndexListing { folders: Vec::new(), submodules: Vec::new(), submodules_truncated: true },
                true,
            );
        };
        let raw_path = &record[tab + 1..];
        if record.len() == RECORD_LIMIT || raw_path.len() >= MAX_SHORT_ANSWER_BYTES || total > MAX_FOLDERS_BYTES {
            return (
                IndexListing { folders: Vec::new(), submodules: Vec::new(), submodules_truncated: true },
                true,
            );
        }
        if !submodules_truncated && record.get(1..).is_some_and(|rest| rest.starts_with(b" 160000 ")) {
            submodules.push(record[0]);
            submodules.extend_from_slice(raw_path);
            if submodules.len() > MAX_SUBMODULE_LIST_BYTES {
                submodules_truncated = true;
            }
        }
        path.clear();
        path.extend_from_slice(raw_path);
        if path.last() == Some(&0) {
            path.pop();
        }
        path.iter_mut().filter(|b| **b == b'\\').for_each(|b| *b = b'/');
        if leaves_the_folder(&path) {
            path.insert(0, b'/');
        } else {
            path.truncate(path.iter().rposition(|b| *b == b'/').unwrap_or(0));
        }
        if !folders.contains(&path) {
            total += path.len();
            if total > MAX_FOLDERS_BYTES {
                return (
                    IndexListing { folders: Vec::new(), submodules: Vec::new(), submodules_truncated: true },
                    true,
                );
            }
            folders.insert(std::mem::take(&mut path));
        }
        record.clear();
    }
    (
        IndexListing {
            folders: folders.into_iter().collect::<Vec<_>>().join(&0),
            submodules,
            submodules_truncated,
        },
        false,
    )
}

/// The folders of the paths that git lists with `-z`. For a path that does not stay below the
/// working folder this gives one that starts with `/`.
fn folders_named(stdout: ChildStdout) -> (Vec<u8>, bool) {
    let mut stdout = BufReader::new(stdout);
    let (mut folders, mut total, mut path) = (HashSet::new(), 0, Vec::new());
    while matches!(
        stdout.by_ref().take(MAX_SHORT_ANSWER_BYTES as u64).read_until(0, &mut path),
        Ok(read) if read > 0
    ) {
        if path.len() == MAX_SHORT_ANSWER_BYTES || total > MAX_FOLDERS_BYTES {
            return (Vec::new(), true);
        }
        path.pop();
        path.iter_mut().filter(|b| **b == b'\\').for_each(|b| *b = b'/');
        if leaves_the_folder(&path) {
            path.insert(0, b'/');
        } else {
            path.truncate(path.iter().rposition(|b| *b == b'/').unwrap_or(0));
        }
        if !folders.contains(&path) {
            total += path.len();
            folders.insert(std::mem::take(&mut path));
        }
        path.clear();
    }
    (folders.into_iter().collect::<Vec<_>>().join(&0), false)
}

/// A prepared index or commit can hold any text as a path: one that starts at a drive or at the
/// top of one, or that goes up again.
fn leaves_the_folder(path: &[u8]) -> bool {
    path.split(|b| *b == b'/').any(|name| name.iter().all(|b| matches!(b, b'.' | b' ')))
        || String::from_utf8_lossy(path).chars().nth(1) == Some(':')
}

/// Whether Windows opens a folder of another name for this one.
fn is_changed_by_windows(folder: &str) -> bool {
    folder.contains(|c: char| c < ' ' || "\"*:<>?|".contains(c)) || folder.split('/').any(|name| name.ends_with(['.', ' ']))
}

// --- The files in which git keeps a path. Read here only, and the way git reads them: what is
// read in another way can be judged harmless and still lead git somewhere else.

/// A file of git that holds paths: `.git`, `commondir`, `alternates`, a reference. `None` when
/// there is none. Fails when it leads to another computer, or cannot be read to its end here, as
/// git would.
fn read_path_file(path: &Path) -> std::io::Result<Option<Vec<u8>>> {
    local_links::check(path)?;
    if !fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
        return Ok(None);
    }
    let mut text = Vec::new();
    open_without_waiting(path)?.take(MAX_SHORT_ANSWER_BYTES as u64 + 1).read_to_end(&mut text)?;
    if text.len() > MAX_SHORT_ANSWER_BYTES {
        return lead_away();
    }
    while text.last().is_some_and(|b| matches!(b, b'\n' | b'\r')) {
        text.pop();
    }
    // To git the text ends at the first zero byte.
    text.truncate(text.iter().position(|b| *b == 0).unwrap_or(text.len()));
    Ok(Some(text))
}

fn named_by(folder: &Path, text: &[u8]) -> std::io::Result<PathBuf> {
    match path_from_git(text) {
        Some(named) => local_links::named_by(folder, &named),
        None => lead_away(),
    }
}

/// The git directory that the `.git` in a folder is, or names. Fails when it leads to another
/// computer.
pub(crate) fn git_dir_at(top: &Path) -> std::io::Result<Option<PathBuf>> {
    let marker = top.join(".git");
    local_links::check(&marker)?;
    if marker.is_dir() {
        return Ok(Some(marker));
    }
    let text = read_path_file(&marker)?.unwrap_or_default();
    // Git takes exactly one space here, and anything after it as part of the path.
    match text.strip_prefix(b"gitdir: ") {
        Some(named) if !named.is_empty() => named_by(top, named).map(Some),
        _ => Ok(None),
    }
}

/// The directory that a linked worktree shares with its repository.
fn common_dir_of(git_dir: &Path) -> std::io::Result<Option<PathBuf>> {
    read_path_file(&git_dir.join("commondir"))?.map(|named| named_by(git_dir, &named)).transpose()
}

/// The folder around `folder` whose `.git` (a folder, or a file that names one) is `git_dir`.
///
/// Git is not asked, because its answer follows `core.worktree`: a repository could name any
/// folder of this computer there and have its files listed and shown.
fn work_tree_of(folder: &Path, git_dir: &Path) -> Option<PathBuf> {
    let git_dir = fs::canonicalize(git_dir).ok()?;
    let leads_there = |top: &Path| {
        let named = git_dir_at(top).ok()??;
        (fs::canonicalize(named).ok()? == git_dir).then(|| top.to_path_buf())
    };
    // As it was given first, so that the answer reads like the question; then without links.
    let real = PathBuf::from(display_path(&fs::canonicalize(folder).ok()?));
    if fs::canonicalize(folder).ok()?.starts_with(&git_dir) {
        return None;
    }
    let plain = !folder.components().any(|part| matches!(part, std::path::Component::ParentDir));
    plain
        .then(|| folder.ancestors().find_map(leads_there))
        .flatten()
        .or_else(|| real.ancestors().find_map(leads_there))
}

/// One line of `git config --list`: `key`, or `key`, a line break and the value.
struct Setting {
    /// It comes from the system's or the user's own configuration, not from the repository.
    users_own: bool,
    entry: Vec<u8>,
}

impl Setting {
    fn key(&self) -> &[u8] {
        self.entry.split(|b| *b == b'\n').next().unwrap_or_default()
    }

    /// `None` for a key without a value, which git reads as "true".
    fn value(&self) -> Option<&[u8]> {
        self.entry.iter().position(|b| *b == b'\n').map(|at| &self.entry[at + 1..])
    }

    /// Whether it is taken over. Only the user may name filter programs, such as Git LFS.
    fn is_kept(&self) -> bool {
        let Ok(key) = std::str::from_utf8(self.key()) else {
            return false;
        };
        KEPT_SETTINGS.contains(&key)
            || (self.users_own && key.starts_with("filter."))
            || key
                .strip_prefix("diff.")
                .and_then(|rest| rest.rsplit_once('.'))
                .is_some_and(|(_, setting)| KEPT_DRIVER_SETTINGS.contains(&setting))
    }
}

/// The value of the last setting with this key, which is the one that counts.
fn last_value<'a>(settings: &'a [Setting], key: &str) -> Option<&'a [u8]> {
    let found = settings.iter().rev().find(|setting| setting.key() == key.as_bytes())?;
    Some(found.value().unwrap_or(b"true"))
}

fn is_true(value: Option<&[u8]>) -> bool {
    value.is_some_and(|value| [&b"true"[..], b"yes", b"on", b"1"].iter().any(|yes| value.eq_ignore_ascii_case(yes)))
}

/// A setting as text of a configuration file, quoted so that it stays this one setting.
fn config_file_entry(key: &[u8], value: Option<&[u8]>) -> Vec<u8> {
    let quoted = |text: &[u8]| {
        let mut quoted = vec![b'"'];
        for byte in text {
            match byte {
                b'\\' | b'"' => quoted.extend([b'\\', *byte]),
                b'\n' => quoted.extend(b"\\n"),
                _ => quoted.push(*byte),
            }
        }
        quoted.push(b'"');
        quoted
    };
    let first = key.iter().position(|b| *b == b'.').unwrap_or(key.len());
    let last = key.iter().rposition(|b| *b == b'.').unwrap_or(key.len());
    let mut text = vec![b'['];
    text.extend(&key[..first]);
    if last > first {
        text.push(b' ');
        text.extend(quoted(&key[first + 1..last]));
    }
    text.extend(b"]\n\t");
    text.extend(key.get(last + 1..).unwrap_or_default());
    if let Some(value) = value {
        text.extend(b" = ");
        text.extend(quoted(value));
    }
    text.push(b'\n');
    text
}

/// A folder only the user can open, deleted with this value.
struct TemporaryDir(PathBuf);

impl TemporaryDir {
    fn create() -> std::io::Result<Self> {
        let path = std::env::temp_dir().join(format!("iris-git-{}", uuid::Uuid::new_v4().simple()));
        #[allow(unused_mut)]
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        builder.create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for TemporaryDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Copy a file of a git directory if it is there. The copy keeps the file's time, because git
/// compares the time of the index with those of the files it lists.
fn copy_git_file(from: &Path, to: &Path, may_be_link: bool, limits: &Limits) -> std::io::Result<()> {
    let refused = || std::io::Error::from(std::io::ErrorKind::InvalidData);
    let meta = match if may_be_link { fs::metadata(from) } else { fs::symlink_metadata(from) } {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e),
    };
    if !meta.is_file() || !limits.take_room(meta.len()) {
        return Err(refused());
    }
    let mut copy = File::create(to)?;
    std::io::copy(&mut File::open(from)?.take(meta.len()), &mut copy)?;
    copy.set_modified(meta.modified()?)
}

/// Pre-built minimal sealed `GIT_DIR` used on Windows to overlap the read-only index and HEAD
/// tree folder scans (`ls-files` and `diff-index --cached`) with `rev-parse` and `config --list`.
/// The minimal config contains zero repository settings, filters, hooks, or diff drivers, and its
/// results are accepted only when every discovered repository invariant matches `rev-parse` and
/// `config --list`.
#[cfg(windows)]
struct SpeculativeDir {
    top: PathBuf,
    top_canon: PathBuf,
    git_dir_canon: PathBuf,
    common_dir_canon: PathBuf,
    objects: PathBuf,
    head: Option<String>,
    dir: TemporaryDir,
}

type PrecomputedFolders = (
    Result<(IndexListing, Option<i32>, bool, String), GitFailure>,
    Option<Result<(GitOutput, String), GitFailure>>,
);

#[cfg(windows)]
fn read_packed_ref(common_dir: &Path, ref_name: &str) -> Result<Option<String>, ()> {
    let packed = common_dir.join("packed-refs");
    if local_links::check(&packed).is_err() {
        return Err(());
    }
    if !fs::metadata(&packed).is_ok_and(|meta| meta.is_file()) {
        return Ok(None);
    }
    let mut text = Vec::new();
    let Ok(file) = open_without_waiting(&packed) else { return Err(()) };
    if file.take(MAX_SETTINGS_BYTES as u64 + 1).read_to_end(&mut text).is_err() {
        return Err(());
    }
    if text.len() > MAX_SETTINGS_BYTES {
        return Err(());
    }
    for line in text.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() || matches!(line[0], b'#' | b'^') {
            continue;
        }
        if let Some(space) = line.iter().position(|b| *b == b' ') {
            let (oid, name) = (&line[..space], &line[space + 1..]);
            if name == ref_name.as_bytes() {
                return if oid.len() == 40 && is_object_id(oid) {
                    Ok(Some(String::from_utf8_lossy(oid).into_owned()))
                } else {
                    Err(())
                };
            }
        }
    }
    Ok(None)
}

/// Resolve `HEAD` for a standard SHA-1 loose/packed-ref repository without spawning git.
/// Returns `Err(())` for reftables, SHA-256, or anything unusual so the caller skips speculation.
#[cfg(windows)]
fn resolve_speculative_head(git_dir: &Path, common_dir: &Path) -> Result<Option<String>, ()> {
    if git_dir.join("reftable").exists() || common_dir.join("reftable").exists() {
        return Err(());
    }
    let mut name = String::from("HEAD");
    for _ in 0..MAX_CHAIN {
        let mut found = None;
        for home in [git_dir, common_dir] {
            let candidate = home.join(&name);
            let Ok(text) = read_path_file(&candidate) else { return Err(()) };
            if text.is_some() {
                found = text;
                break;
            }
        }
        let Some(text) = found else {
            return if name == "HEAD" { Err(()) } else { read_packed_ref(common_dir, &name) };
        };
        let trimmed = text.strip_suffix(b"\r").unwrap_or(&text);
        if let Some(rest) = trimmed.strip_prefix(b"ref:") {
            let next = std::str::from_utf8(rest).map_err(|_| ())?.trim();
            if next.is_empty() || is_network_path(next) || next.contains('?') || leaves_the_folder(next.as_bytes()) {
                return Err(());
            }
            name = next.to_string();
            continue;
        }
        if trimmed.len() == 40 && is_object_id(trimmed) {
            return Ok(Some(String::from_utf8_lossy(trimmed).into_owned()));
        }
        return Err(());
    }
    Err(())
}

#[cfg(windows)]
fn prepare_speculative(folder: &Path, limits: &Limits) -> Option<SpeculativeDir> {
    if limits.time_left().is_zero() {
        return None;
    }
    let folder_canon = fs::canonicalize(folder).ok()?;
    let real = PathBuf::from(display_path(&folder_canon));
    let plain = !folder.components().any(|part| matches!(part, std::path::Component::ParentDir));
    let find_repo = |top: &Path| -> Option<(PathBuf, PathBuf)> {
        let git_dir = git_dir_at(top).ok()??;
        Some((top.to_path_buf(), git_dir))
    };
    let (top, git_dir) = plain
        .then(|| folder.ancestors().find_map(find_repo))
        .flatten()
        .or_else(|| real.ancestors().find_map(find_repo))?;
    let git_dir_canon = fs::canonicalize(&git_dir).ok()?;
    if folder_canon.starts_with(&git_dir_canon) {
        return None;
    }
    let top_canon = fs::canonicalize(&top).ok()?;
    let shared = common_dir_of(&git_dir).ok()?;
    let common_dir = shared.as_deref().unwrap_or(&git_dir);
    let common_dir_canon = fs::canonicalize(common_dir).ok()?;
    // Skip speculation for sparse checkouts or split indexes (rare; let normal path handle them).
    if git_dir.join("info/sparse-checkout").exists() {
        return None;
    }
    if fs::read_dir(&git_dir).ok()?.flatten().any(|entry| {
        entry.file_name().to_string_lossy().starts_with("sharedindex.")
    }) {
        return None;
    }
    let head = resolve_speculative_head(&git_dir, common_dir).ok()?;
    let dir = TemporaryDir::create().ok()?;
    fs::create_dir(dir.0.join("refs")).ok()?;
    fs::create_dir(dir.0.join("info")).ok()?;
    fs::write(dir.0.join("HEAD"), format!("{}\n", head.as_deref().unwrap_or("ref: refs/heads/none"))).ok()?;
    copy_git_file(&git_dir.join("index"), &dir.0.join("index"), false, limits).ok()?;
    let mut config = b"[core]\n\trepositoryformatversion = 1\n\tbare = false\n".to_vec();
    let hooks = dir.0.join("hooks");
    config.extend(config_file_entry(b"core.hookspath", Some(hooks.to_string_lossy().as_bytes())));
    fs::write(dir.0.join("config"), config).ok()?;
    Some(SpeculativeDir {
        top,
        top_canon,
        git_dir_canon,
        common_dir_canon,
        objects: common_dir.join("objects"),
        head,
        dir,
    })
}

/// Fast-path branch name from a plain `HEAD` file (non-reftable repositories). Returns
/// `Some(Some(name))` for `ref: refs/heads/<name>`, `Some(None)` for a detached commit id, and
/// `None` when `git symbolic-ref` should answer instead.
fn read_head_branch(git_dir: &Path, common_dir: &Path, settings: &[Setting]) -> Option<Option<String>> {
    if git_dir.join("reftable").exists()
        || common_dir.join("reftable").exists()
        || last_value(settings, "extensions.refstorage").is_some_and(|kind| !kind.eq_ignore_ascii_case(b"files"))
    {
        return None;
    }
    let text = read_path_file(&git_dir.join("HEAD")).ok()??;
    if let Some(rest) = text.strip_prefix(b"ref:") {
        let target = std::str::from_utf8(rest).ok()?.trim();
        let branch = target.strip_prefix("refs/heads/")?;
        if branch.is_empty()
            || branch == ".invalid"
            || branch.starts_with('/')
            || branch.ends_with('/')
            || branch.contains("..")
            || branch.bytes().any(|b| b <= b' ' || b == 0x7f)
        {
            return None;
        }
        return Some(Some(branch.to_string()));
    }
    is_object_id(&text).then_some(None)
}

/// A repository as seen through a git directory of Iris's own. See the head of this file.
pub(crate) struct SealedRepo<'a> {
    limits: &'a Limits,
    /// The working folder: the one that holds `.git`.
    pub top: PathBuf,
    /// The commit that is checked out; `None` before the first one.
    head: Option<String>,
    /// Cached answer of `git symbolic-ref --short --quiet HEAD` when `HEAD` is a plain file.
    cached_branch: Option<Option<String>>,
    objects: PathBuf,
    settings: Vec<Setting>,
    dir: TemporaryDir,
    /// Submodules in `top`, collected alongside the index folder scan on Windows so `status` does
    /// not have to run `ls-files` a second time.
    top_submodules: Option<GitOutput>,
}

impl<'a> SealedRepo<'a> {
    /// For the repository that `folder` is in. Nothing that this runs compares files.
    pub fn open(folder: &Path, limits: &'a Limits) -> Result<Self, GitFailure> {
        let folder = PathBuf::from(display_path(folder));
        if cfg!(windows) && leads_away(&folder, limits)? {
            return Err(GitFailure::NotRepo);
        }
        #[cfg(windows)]
        let spec = prepare_speculative(&folder, limits);
        // Only overlap `config --list` when an ancestor looks like a repository, so non-repo
        // folders pay just one `rev-parse` call.
        let likely_repo = {
            #[cfg(windows)]
            {
                spec.is_some() || folder.ancestors().any(|top| top.join(".git").exists())
            }
            #[cfg(not(windows))]
            {
                folder.ancestors().any(|top| top.join(".git").exists())
            }
        };
        // Prints the git directory and then the last commit, if there is one.
        // Effective settings and (on Windows) the sealed index/HEAD folder scans are independent
        // and read-only, so they run side by side in one wave.
        let (rev_parse, settings, precomputed) = std::thread::scope(|scope| {
            let settings = likely_repo.then(|| scope.spawn(|| read_settings(&folder, limits)));
            #[cfg(windows)]
            let spec_handles = spec.as_ref().map(|spec| {
                let ls_handle = scope.spawn(|| {
                    let mut cmd = git_command(&spec.top);
                    cmd.env("GIT_DIR", &spec.dir.0)
                        .env("GIT_WORK_TREE", &spec.top)
                        .env("GIT_OBJECT_DIRECTORY", &spec.objects)
                        .args(["ls-files", "-v", "--stage", "--full-name", "-z"]);
                    run_with(cmd, limits, parse_index_listing)
                });
                let diff_handle = spec.head.as_ref().map(|_| {
                    scope.spawn(|| {
                        let mut cmd = git_command(&spec.top);
                        cmd.env("GIT_DIR", &spec.dir.0)
                            .env("GIT_WORK_TREE", &spec.top)
                            .env("GIT_OBJECT_DIRECTORY", &spec.objects)
                            .args([
                                "diff-index",
                                "--cached",
                                "--no-renames",
                                "--ignore-submodules=all",
                                "--name-only",
                                "-z",
                                "HEAD",
                            ]);
                        run(cmd, limits, folders_named)
                    })
                });
                (ls_handle, diff_handle)
            });
            let mut cmd = git_command(&folder);
            cmd.args(["rev-parse", "--absolute-git-dir", "--revs-only", "HEAD"]).stderr(Stdio::piped());
            let rev_parse = run(cmd, limits, up_to(MAX_SHORT_ANSWER_BYTES));
            let settings = settings.map(|handle| handle.join().unwrap_or(Err(GitFailure::Failed)));
            #[cfg(windows)]
            let precomputed: Option<PrecomputedFolders> = spec_handles.map(|(ls_h, diff_h)| {
                (
                    ls_h.join().unwrap_or(Err(GitFailure::Failed)),
                    diff_h.map(|h| h.join().unwrap_or(Err(GitFailure::Failed))),
                )
            });
            #[cfg(not(windows))]
            let precomputed: Option<()> = None;
            (rev_parse, settings, precomputed)
        });
        let (answer, errors) = rev_parse?;
        if answer.exit_code != Some(0) {
            let other_owner = errors.contains("dubious ownership");
            return Err(if other_owner { GitFailure::OtherOwner } else { GitFailure::NotRepo });
        }
        let answer = answer.bytes.strip_suffix(b"\n").unwrap_or(&answer.bytes);
        let last_line = answer.iter().rposition(|b| *b == b'\n').map(|at| (&answer[..at], &answer[at + 1..]));
        let (git_dir, head) = match last_line {
            Some((git_dir, id)) if is_object_id(id) => (git_dir, Some(String::from_utf8_lossy(id).into_owned())),
            _ => (answer, None),
        };
        let git_dir = path_from_git(git_dir).ok_or(GitFailure::Failed)?;
        let top = work_tree_of(&folder, &git_dir).ok_or(GitFailure::NotRepo)?;
        // A linked worktree keeps its index and commit beside, not in, the shared directory.
        let shared = common_dir_of(&git_dir).map_err(|_| GitFailure::NotRepo)?;
        let common_dir = shared.as_ref().unwrap_or(&git_dir);

        let settings = match settings {
            Some(settings) => settings?,
            None => read_settings(&folder, limits)?,
        };
        if shared.is_none() && is_true(last_value(&settings, "core.bare")) {
            return Err(GitFailure::NotRepo);
        }
        if let Some(named) = last_value(&settings, "core.worktree") {
            let named = path_from_git(named).and_then(|named| fs::canonicalize(git_dir.join(named)).ok());
            if named.is_none() || named != fs::canonicalize(&top).ok() {
                return Err(GitFailure::OtherWorkTree);
            }
        }
        let shared_index = shared_index_name(&folder, &git_dir, limits)?;

        #[cfg(windows)]
        let (dir, index_copied, matched_folders) = match (spec, precomputed) {
            (Some(spec), Some(pre)) => {
                let same_git_dir = fs::canonicalize(&git_dir).ok().as_ref() == Some(&spec.git_dir_canon);
                let same_common = fs::canonicalize(common_dir).ok().as_ref() == Some(&spec.common_dir_canon);
                let same_top = fs::canonicalize(&top).ok().as_ref() == Some(&spec.top_canon);
                let full_match = same_git_dir
                    && same_common
                    && same_top
                    && head == spec.head
                    && shared_index.is_none()
                    && last_value(&settings, "extensions.objectformat") != Some(b"sha256")
                    && !is_true(last_value(&settings, "index.sparse"));
                if full_match {
                    (spec.dir, true, Some(pre))
                } else if same_git_dir {
                    // Reuse the already-copied index to stay within the exact Limits copy budget.
                    (spec.dir, true, None)
                } else {
                    (TemporaryDir::create().map_err(|_| GitFailure::Failed)?, false, None)
                }
            }
            _ => (TemporaryDir::create().map_err(|_| GitFailure::Failed)?, false, None),
        };
        #[cfg(not(windows))]
        let (dir, index_copied, matched_folders) = {
            let _ = precomputed;
            (TemporaryDir::create().map_err(|_| GitFailure::Failed)?, false, None)
        };
        let cached_branch = read_head_branch(&git_dir, common_dir, &settings);
        let mut sealed = Self {
            limits,
            top,
            head,
            cached_branch,
            objects: common_dir.join("objects"),
            settings,
            dir,
            top_submodules: None,
        };
        sealed
            .fill(&git_dir, common_dir, shared_index.as_deref(), index_copied)
            .map_err(|_| GitFailure::Failed)?;
        if cfg!(windows) {
            sealed.check_work_tree(matched_folders)?;
        }
        Ok(sealed)
    }

    /// Every file gets a fixed name, or that of a shared index, and the configuration is written
    /// last, so that nothing copied from the repository can take its place.
    fn fill(
        &self,
        git_dir: &Path,
        common_dir: &Path,
        shared_index: Option<&str>,
        index_copied: bool,
    ) -> std::io::Result<()> {
        let dir = &self.dir.0;
        if !index_copied {
            fs::create_dir(dir.join("refs"))?;
            fs::create_dir(dir.join("info"))?;
        }
        fs::write(dir.join("HEAD"), format!("{}\n", self.head.as_deref().unwrap_or("ref: refs/heads/none")))?;
        for (from, name) in [(common_dir, "exclude"), (common_dir, "attributes"), (git_dir, "sparse-checkout")] {
            copy_git_file(&from.join("info").join(name), &dir.join("info").join(name), true, self.limits)?;
        }
        // The user's folder for temporary files can lie inside the repository.
        let own = format!("\niris-git-{}/\n", "[0-9a-f]".repeat(32));
        File::options().create(true).append(true).open(dir.join("info/exclude"))?.write_all(own.as_bytes())?;
        for name in (!index_copied).then_some("index").into_iter().chain(shared_index) {
            copy_git_file(&git_dir.join(name), &dir.join(name), false, self.limits)?;
        }

        // Version 1 is what lets this file say that objects are named with SHA-256.
        let mut config = b"[core]\n\trepositoryformatversion = 1\n\tbare = false\n".to_vec();
        if last_value(&self.settings, "extensions.objectformat") == Some(b"sha256") {
            config.extend(b"[extensions]\n\tobjectformat = sha256\n");
        }
        for setting in self.settings.iter().filter(|setting| setting.is_kept() && self.can_be_read(setting)) {
            config.extend(config_file_entry(setting.key(), setting.value()));
        }
        // The user's own settings may point at a folder of hooks inside the repository. An empty
        // place in here also keeps Git LFS from writing its hooks into the repository.
        let hooks = dir.join("hooks");
        config.extend(config_file_entry(b"core.hookspath", Some(hooks.to_string_lossy().as_bytes())));
        fs::write(dir.join("config"), config)
    }

    /// Whether git may be given a setting that names a file. Git reads such a file to its end, and
    /// a repository could name a device or a pipe, which has none, or a file on another computer.
    fn can_be_read(&self, setting: &Setting) -> bool {
        if setting.users_own || !matches!(setting.key(), b"core.attributesfile" | b"core.excludesfile") {
            return true;
        }
        let Some(named) = setting.value().and_then(path_from_git) else {
            return false;
        };
        let file = match (named.strip_prefix("~"), BaseDirs::new()) {
            (Ok(below), Some(home)) => home.home_dir().join(below),
            _ => self.top.join(&named),
        };
        !is_network_path(&named.to_string_lossy())
            && local_links::check(&file).is_ok()
            && fs::metadata(file).is_ok_and(|meta| meta.is_file() && meta.len() <= MAX_RULES_BYTES)
    }

    /// `git` in `dir`, a folder of the repository, with the sealed directory in place of its own.
    fn command(&self, dir: &Path) -> Command {
        let mut cmd = git_command(dir);
        cmd.env("GIT_DIR", &self.dir.0)
            .env("GIT_WORK_TREE", &self.top)
            .env("GIT_OBJECT_DIRECTORY", &self.objects);
        cmd
    }

    fn read(&self, dir: &Path, args: &[&str], limit: usize) -> Result<GitOutput, GitFailure> {
        let mut cmd = self.command(dir);
        cmd.args(args);
        run(cmd, self.limits, up_to(limit)).map(|(output, _)| output)
    }

    /// The name of the checked-out branch; `None` on a detached head.
    pub fn branch(&self) -> Option<String> {
        if let Some(cached) = &self.cached_branch {
            return cached.clone();
        }
        let mut cmd = git_command(&self.top);
        cmd.args(["symbolic-ref", "--short", "--quiet", "HEAD"]);
        let (answer, _) = run(cmd, self.limits, up_to(MAX_SHORT_ANSWER_BYTES)).ok()?;
        let name = String::from_utf8_lossy(&answer.bytes).trim().to_string();
        (answer.exit_code == Some(0) && !name.is_empty()).then_some(name)
    }

    /// The path of `folder` below the working folder, as git names it: empty or ending in `/`.
    pub fn prefix(&self, folder: &Path) -> String {
        let (Ok(folder), Ok(top)) = (fs::canonicalize(folder), fs::canonicalize(&self.top)) else {
            return String::new();
        };
        let below = folder.strip_prefix(&top).unwrap_or(Path::new(""));
        below.components().map(|part| format!("{}/", part.as_os_str().to_string_lossy())).collect()
    }

    /// What a diff is taken against: the last commit, or the empty tree in a repository that has
    /// no commit yet.
    fn base(&self) -> Result<String, GitFailure> {
        if self.head.is_some() {
            return Ok("HEAD".to_string());
        }
        // With nothing on its input, this prints the id of the empty tree.
        let answer = self.read(&self.top, &["hash-object", "-t", "tree", "--stdin"], MAX_SHORT_ANSWER_BYTES)?;
        let id = String::from_utf8_lossy(&answer.bytes).trim().to_string();
        if answer.exit_code == Some(0) && is_object_id(id.as_bytes()) {
            Ok(id)
        } else {
            Err(GitFailure::Failed)
        }
    }

    /// `git status --porcelain=v1 -z` in `dir`, a folder of the repository. Of an answer that was
    /// cut, the last entry is left out.
    pub fn status(&self, dir: &Path, options: &[&str], limit: usize) -> Result<GitOutput, GitFailure> {
        self.status_at(&PathBuf::from(display_path(dir)), options, limit, 0).map(|(mut output, in_time)| {
            output.truncated |= !in_time;
            output
        })
    }

    /// The second value is `false` when the time ran out while submodules were looked at.
    fn status_at(
        &self,
        dir: &Path,
        options: &[&str],
        limit: usize,
        depth: usize,
    ) -> Result<(GitOutput, bool), GitFailure> {
        let args = [&["status", "--porcelain=v1", "-z", "--ignore-submodules=dirty"], options].concat();
        let cached_submodules = self.top_submodules.as_ref().filter(|listed| {
            (listed.bytes.is_empty() && !listed.truncated) || self.prefix(dir).is_empty()
        });
        let (listed, mut output) = if let Some(cached) = cached_submodules {
            (cached.clone(), self.read(dir, &args, limit)?)
        } else {
            let (listed, output) = std::thread::scope(|scope| {
                let listed = scope.spawn(|| self.submodules(dir));
                let output = self.read(dir, &args, limit);
                let listed = listed.join().unwrap_or(Err(GitFailure::Failed));
                (listed, output)
            });
            (listed?, output?)
        };
        if output.truncated {
            let end = output.bytes.iter().rposition(|b| *b == 0).map_or(0, |at| at + 1);
            output.bytes.truncate(end);
            return Ok((output, true));
        }
        if output.exit_code != Some(0) {
            return Err(GitFailure::Failed);
        }
        let in_time = self.add_submodules(&listed, &mut output.bytes, depth)?;
        Ok((output, in_time))
    }

    /// The submodules in `dir`. See `submodule_paths`.
    fn submodules(&self, dir: &Path) -> Result<GitOutput, GitFailure> {
        let mut cmd = self.command(dir);
        cmd.args(["ls-files", "-v", "--stage", "--full-name", "-z"]);
        run(cmd, self.limits, submodule_paths).map(|(output, _)| output)
    }

    /// Fails when git would be led to another computer in the working folder.
    ///
    /// Git goes through every folder that the index or the last commit names, looks for a
    /// repository in every other one, and reads the settings of each submodule. It does so for
    /// folders behind a junction too. Symbolic links it only follows on the way to a named file.
    fn check_work_tree(&mut self, precomputed: Option<PrecomputedFolders>) -> Result<(), GitFailure> {
        let away = |_| if self.limits.time_left().is_zero() { GitFailure::TimedOut } else { GitFailure::NotRepo };
        let folders = self.folders_and_submodules(precomputed)?;
        // Folders to look into, and how many junctions lead there.
        let mut ahead = vec![(String::new(), 0)];
        let mut not_entered = HashSet::new();
        let mut in_order: Vec<&String> = folders.iter().filter(|folder| !folder.is_empty()).collect();
        in_order.sort(); // each after the one it is in
        for folder in in_order {
            self.keep_time()?;
            let path = self.top.join(folder);
            if is_changed_by_windows(folder) {
                local_links::check(&path.join("x")).map_err(away)?;
            }
            let Ok(kind) = fs::symlink_metadata(&path).map(|meta| meta.file_type()) else { continue };
            if kind.is_symlink() {
                local_links::check(&path).map_err(away)?;
            }
            let around = folder.rsplit_once('/').map_or("", |(around, _)| around);
            if not_entered.contains(around)
                || (kind.is_symlink() && local_links::is_symbolic_link(&path).map_err(away)?)
            {
                not_entered.insert(folder.as_str());
            } else if kind.is_dir() || kind.is_symlink() {
                ahead.push((folder.clone(), 0));
            }
        }

        while !ahead.is_empty() {
            let mut found = Vec::new();
            for (folder, junctions) in &ahead {
                self.keep_time()?;
                // What cannot be listed here, git cannot list either.
                for entry in fs::read_dir(self.top.join(folder)).into_iter().flatten().flatten() {
                    let (path, name) = (entry.path(), entry.file_name());
                    let kind = entry.file_type().map_err(away)?;
                    if name.eq_ignore_ascii_case(".git") || !(kind.is_dir() || kind.is_symlink()) {
                        continue;
                    }
                    let mut behind = *junctions;
                    if kind.is_symlink() {
                        if local_links::is_symbolic_link(&path).map_err(away)? {
                            continue;
                        }
                        behind += 1;
                        local_links::check(&path).map_err(away)?;
                        if behind > MAX_CHAIN {
                            return Err(GitFailure::NotRepo);
                        }
                    }
                    let name = name.to_string_lossy();
                    let name = if folder.is_empty() { name.into_owned() } else { format!("{folder}/{name}") };
                    if folders.contains(&name) {
                        continue;
                    }
                    if fs::symlink_metadata(path.join(".git")).is_ok() {
                        check_repository(&path, self.limits, false).map_err(away)?;
                        let listed = self.top_submodules.as_ref().map_or(&[][..], |sub| sub.bytes.as_slice());
                        if listed.split(|b| *b == 0).any(|entry| entry.get(1..) == Some(name.as_bytes())) {
                            continue;
                        }
                    }
                    found.push((name, behind));
                }
            }
            let ignored = self.ignored(&found)?;
            found.retain(|(folder, _)| !ignored.contains(folder.as_bytes()));
            ahead = found;
        }
        Ok(())
    }

    fn keep_time(&self) -> Result<(), GitFailure> {
        if self.limits.time_left().is_zero() { Err(GitFailure::TimedOut) } else { Ok(()) }
    }

    /// Every folder on the way to a file that the index or the last commit names, and the working
    /// folder itself as an empty text. Also records top-level submodules from the same `ls-files`
    /// pass so later `status` calls reuse it.
    fn folders_and_submodules(&mut self, precomputed: Option<PrecomputedFolders>) -> Result<HashSet<String>, GitFailure> {
        let (index_res, diff_res) = match precomputed {
            Some(pre) => pre,
            None => std::thread::scope(|scope| {
                let diff_handle = self.head.as_ref().map(|_| {
                    scope.spawn(|| {
                        let mut cmd = self.command(&self.top);
                        cmd.args([
                            "diff-index",
                            "--cached",
                            "--no-renames",
                            "--ignore-submodules=all",
                            "--name-only",
                            "-z",
                            "HEAD",
                        ]);
                        run(cmd, self.limits, folders_named)
                    })
                });
                let mut cmd = self.command(&self.top);
                cmd.args(["ls-files", "-v", "--stage", "--full-name", "-z"]);
                let index_res = run_with(cmd, self.limits, parse_index_listing);
                let diff_res = diff_handle.map(|handle| handle.join().unwrap_or(Err(GitFailure::Failed)));
                (index_res, diff_res)
            }),
        };
        let (index_listing, index_exit, _, _) = index_res?;
        if index_exit != Some(0) {
            return Err(GitFailure::Failed);
        }
        let mut folders = HashSet::from([String::new()]);
        let mut add_folders = |bytes: &[u8]| -> Result<(), GitFailure> {
            for path in bytes.split(|b| *b == 0).filter(|path| !path.is_empty()) {
                // To bytes that are no text git gives a name of its own making.
                let Some(mut folder) = std::str::from_utf8(path).ok().filter(|path| !path.starts_with('/')) else {
                    return Err(GitFailure::NotRepo);
                };
                while folders.insert(folder.to_string()) {
                    folder = folder.rsplit_once('/').map_or("", |(around, _)| around);
                }
            }
            Ok(())
        };
        add_folders(&index_listing.folders)?;
        if let Some(diff_res) = diff_res {
            let (listed, _) = diff_res?;
            if listed.exit_code != Some(0) {
                return Err(GitFailure::Failed);
            }
            add_folders(&listed.bytes)?;
        }
        self.top_submodules = Some(GitOutput {
            bytes: index_listing.submodules,
            exit_code: if index_listing.submodules_truncated { None } else { Some(0) },
            truncated: index_listing.submodules_truncated,
        });
        Ok(folders)
    }

    /// Those that git leaves out. It does not look into them.
    fn ignored(&self, folders: &[(String, usize)]) -> Result<HashSet<Vec<u8>>, GitFailure> {
        if folders.is_empty() {
            return Ok(HashSet::new());
        }
        let list = self.dir.0.join("asked");
        let names: Vec<&str> = folders.iter().map(|(folder, _)| folder.as_str()).collect();
        let asked = fs::write(&list, names.join("\0")).and_then(|()| File::open(&list));
        let mut cmd = self.command(&self.top);
        // This command takes no other paths than literal ones, and fails when told to.
        cmd.env("GIT_LITERAL_PATHSPECS", "0")
            .args(["check-ignore", "-z", "--stdin"])
            .stdin(asked.map_err(|_| GitFailure::Failed)?);
        let (answer, _) = run(cmd, self.limits, up_to(MAX_FOLDERS_BYTES))?;
        let ignored = if answer.exit_code == Some(0) { answer.bytes } else { Vec::new() };
        Ok(ignored.split(|b| *b == 0).map(<[u8]>::to_vec).collect())
    }

    /// Add what `git status` was told to leave out: the submodules in which files were changed.
    fn add_submodules(&self, listed: &GitOutput, records: &mut Vec<u8>, depth: usize) -> Result<bool, GitFailure> {
        // Without the mark `H`, git does not look into it (`skip-worktree`, `assume-unchanged`) or
        // always reports it (unmerged).
        let paths: Vec<&[u8]> = listed.bytes.split(|b| *b == 0).filter_map(|entry| entry.strip_prefix(b"H")).collect();
        if paths.is_empty() || depth >= MAX_SUBMODULE_DEPTH {
            return Ok(true);
        }
        let choices = self.submodule_choices()?;
        let default = last_value(&self.settings, "diff.ignoresubmodules").unwrap_or(b"none").to_vec();
        let mut unsaid = Vec::new();
        for path in paths {
            let ignore = choices.get(path).unwrap_or(&default);
            let said = find_record(records, path);
            if ignore == b"all" {
                // Only what is staged is still shown.
                match said {
                    Some(at) if records[at.start] == b' ' => drop(records.drain(at)),
                    Some(at) => records[at.start + 1] = b' ',
                    None => {}
                }
                continue;
            }
            let text = String::from_utf8_lossy(path);
            let folder = self.top.join(&*text);
            // Listed already with another commit checked out: there is nothing to add.
            let open = said.is_none_or(|at| records[at.start + 1] == b' ');
            if open && ignore != b"dirty" && is_safe_repo_path(&text) && fs::symlink_metadata(folder.join(".git")).is_ok() {
                unsaid.push((path, folder, ignore != b"untracked"));
            }
        }

        // The first level is read side by side. Deeper ones go one at a time, so that nested
        // submodules cannot multiply the number of git processes.
        let mut in_time = !listed.truncated;
        for batch in unsaid.chunks(if depth == 0 { SUBMODULES_AT_ONCE } else { 1 }) {
            let answers: Vec<_> = std::thread::scope(|scope| {
                let looks: Vec<_> = batch
                    .iter()
                    .map(|(_, folder, untracked)| scope.spawn(|| self.is_changed(folder, *untracked, depth)))
                    .collect();
                looks.into_iter().map(|look| look.join().unwrap_or(Err(GitFailure::Failed))).collect()
            });
            for ((path, ..), changed) in batch.iter().zip(answers) {
                match changed {
                    Ok(true) => match find_record(records, path) {
                        Some(at) => records[at.start + 1] = b'M',
                        None => records.extend([b" M ", *path, b"\0"].concat()),
                    },
                    Err(GitFailure::TimedOut) => in_time = false,
                    // One that git cannot read is left without a mark.
                    Ok(false) | Err(_) => {}
                }
            }
            if !in_time {
                break;
            }
        }
        Ok(in_time)
    }

    /// Whether `git status` has anything to report inside a submodule.
    fn is_changed(&self, folder: &Path, untracked: bool, depth: usize) -> Result<bool, GitFailure> {
        let inner = SealedRepo::open(folder, self.limits)?;
        // A damaged submodule must not answer for the repository around it.
        if fs::canonicalize(&inner.top).ok() != fs::canonicalize(folder).ok() {
            return Err(GitFailure::NotRepo);
        }
        let options: &[&str] = if untracked { &[] } else { &["--untracked-files=no"] };
        let (output, in_time) = inner.status_at(&inner.top, options, MAX_SHORT_ANSWER_BYTES, depth + 1)?;
        match (output.bytes.is_empty() && !output.truncated, in_time) {
            (false, _) => Ok(true),
            (true, true) => Ok(false),
            (true, false) => Err(GitFailure::TimedOut),
        }
    }

    /// The `ignore` setting of each submodule that has one, by path. What the configuration says
    /// goes before what `.gitmodules` says.
    fn submodule_choices(&self) -> Result<HashMap<Vec<u8>, Vec<u8>>, GitFailure> {
        // As git does it: the file, or else the staged copy, or else the committed one.
        let places: &[[&str; 2]] = if self.top.join(".gitmodules").is_file() {
            &[["--file", ".gitmodules"]]
        } else {
            &[["--blob", ":.gitmodules"], ["--blob", "HEAD:.gitmodules"]]
        };
        let mut listed = Vec::new();
        for [from, place] in places {
            let answer = self.read(&self.top, &["config", from, place, "--list", "-z"], MAX_SETTINGS_BYTES)?;
            if answer.exit_code == Some(0) {
                listed = answer.bytes;
                break;
            }
        }
        let declared: Vec<Setting> = listed
            .split(|b| *b == 0)
            .map(|entry| Setting { users_own: false, entry: entry.to_vec() })
            .collect();
        let mut paths = HashMap::new();
        let mut ignore = HashMap::new();
        for setting in declared.iter().chain(&self.settings) {
            let name = |field: &str| setting.key().strip_prefix(b"submodule.")?.strip_suffix(field.as_bytes());
            let value = setting.value().unwrap_or_default().to_vec();
            if let Some(name) = name(".path") {
                paths.insert(value, name.to_vec());
            } else if let Some(name) = name(".ignore") {
                ignore.insert(name.to_vec(), value);
            }
        }
        Ok(paths.into_iter().filter_map(|(path, name)| Some((path, ignore.get(&name)?.clone()))).collect())
    }

    /// `git diff` in the working folder, against the last commit. `options` go before it, `paths`
    /// after it.
    pub fn diff(&self, options: &[&str], paths: &[&str], limit: usize) -> Result<GitOutput, GitFailure> {
        // Of the ways to show a submodule, `diff` starts git inside it, with its own settings.
        let log = last_value(&self.settings, "diff.submodule") == Some(b"log");
        let submodules = if log { "--submodule=log" } else { "--submodule=short" };
        let base = self.base()?;
        let own =
            ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty", submodules];
        self.read(&self.top, &[&own, options, &[base.as_str(), "--"], paths].concat(), limit)
    }

    /// Whether git lists this very file as new: not in the index, not ignored, and not behind a
    /// symbolic link.
    pub fn is_untracked(&self, path: &str) -> Result<bool, GitFailure> {
        let args = ["ls-files", "--others", "--exclude-standard", "--full-name", "-z", "--", path];
        let answer = self.read(&self.top, &args, MAX_SHORT_ANSWER_BYTES)?;
        if !answer.truncated && answer.exit_code != Some(0) {
            return Err(GitFailure::Failed);
        }
        let named = if cfg!(windows) { path.replace('\\', "/") } else { path.to_string() };
        Ok(answer.bytes.split(|b| *b == 0).any(|listed| listed == named.as_bytes()))
    }

    /// The diff of a file that git does not know yet: everything in it is new. Ask `is_untracked`
    /// first, because this shows any file.
    pub fn diff_untracked(&self, path: &str, limit: usize) -> Result<GitOutput, GitFailure> {
        // Git reads `/dev/null` as "no file" on every platform.
        let args = ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-color", "--", "/dev/null", path];
        self.read(&self.top, &args, limit)
    }
}

// --- Git files that lead away -------------------------------------------------------------------

/// Whether git, started in `folder`, would open something on another computer because of what the
/// repository around it says.
fn leads_away(folder: &Path, limits: &Limits) -> Result<bool, GitFailure> {
    let Ok(real) = local_links::canonicalize(folder) else {
        return Ok(true);
    };
    let real = PathBuf::from(display_path(&real));
    // Git looks for `.git` in the folder and in each one above it, by its real path.
    for top in folder.ancestors().chain(real.ancestors().filter(|top| !folder.starts_with(top))) {
        match check_repository(top, limits, true) {
            Ok(()) => {}
            Err(_) if limits.time_left().is_zero() => return Err(GitFailure::TimedOut),
            Err(_) => return Ok(true),
        }
    }
    Ok(false)
}

fn lead_away<T>() -> std::io::Result<T> {
    Err(std::io::Error::other("a file of the repository leads to another computer"))
}

fn is_there(path: &Path) -> std::io::Result<bool> {
    local_links::check(path)?;
    Ok(path.exists())
}

/// Fails when the repository whose working folder is `top` leads away. Git opens no objects of a
/// submodule to tell which commit is checked out there.
fn check_repository(top: &Path, limits: &Limits, with_objects: bool) -> std::io::Result<()> {
    if let Some(store) = git_dir_at(top)? {
        local_links::check(&top.join(".gitmodules"))?;
        check_git_dir(&store, limits, with_objects)
    } else if is_there(&top.join("HEAD"))? {
        // Git tries the folder itself as a git directory.
        check_git_dir(top, limits, false)
    } else {
        Ok(())
    }
}

fn check_git_dir(store: &Path, limits: &Limits, with_objects: bool) -> std::io::Result<()> {
    let mut homes = vec![store.to_path_buf()];
    homes.extend(common_dir_of(store)?);
    for home in &homes {
        for name in GIT_DIR_NAMES {
            local_links::check(&home.join(name))?;
        }
        // The newer form of references: a list of files.
        let tables = home.join("reftable");
        for table in read_path_file(&tables.join("tables.list"))?.unwrap_or_default().split(|b| *b == b'\n') {
            named_by(&tables, table)?;
        }
    }

    // The reference that HEAD names, and the one that names in turn.
    let mut name = PathBuf::from("HEAD");
    for _ in 0..MAX_CHAIN {
        let mut found = None;
        for home in &homes {
            let text = read_path_file(&home.join(&name))?;
            found = found.or(text);
        }
        let Some(next) = found.as_deref().and_then(|text| text.strip_prefix(b"ref:")) else { break };
        let next = String::from_utf8_lossy(next).trim().to_string();
        if is_network_path(&next) || next.contains('?') {
            return lead_away();
        }
        name = next.into();
    }

    for entry in fs::read_dir(store).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().starts_with("sharedindex.") {
            local_links::check(&entry.path())?;
        }
    }
    for home in &homes {
        for name in ["config", "config.worktree"] {
            check_settings(&home.join(name), store, limits, MAX_CHAIN)?;
        }
    }
    if with_objects {
        check_objects(&homes[homes.len() - 1].join("objects"), MAX_CHAIN)?;
    }
    Ok(())
}

/// A configuration file, and those it includes. Git opens the ones it includes, and the working
/// folder it names.
fn check_settings(file: &Path, store: &Path, limits: &Limits, depth: usize) -> std::io::Result<()> {
    if !is_there(file)? {
        return Ok(());
    }
    let mut text = Vec::new();
    File::open(file)?.take(MAX_SETTINGS_BYTES as u64 + 1).read_to_end(&mut text)?;
    if text.len() > MAX_SETTINGS_BYTES || depth == 0 {
        return lead_away();
    }
    // None of these words can be written in another way, and most files have none of them.
    let text = String::from_utf8_lossy(&text).to_ascii_lowercase();
    if !["include", "worktree", "refstorage"].iter().any(|word| text.contains(word)) {
        return Ok(());
    }
    // Read by git, away from the repository, so that it opens this one file only.
    let mut cmd = git_command(&std::env::temp_dir());
    cmd.env("GIT_DIR", if cfg!(windows) { "nul" } else { "/dev/null" })
        .args(["config", "--file"])
        .arg(std::path::absolute(file)?)
        .args(["--no-includes", "--list", "-z"]);
    let listed = match run(cmd, limits, up_to(MAX_SETTINGS_BYTES)) {
        // Git opens what comes before a mistake.
        Ok((listed, _)) if listed.exit_code == Some(0) => listed.bytes,
        _ => return lead_away(),
    };
    for entry in listed.split(|b| *b == 0) {
        let setting = Setting { users_own: false, entry: entry.to_vec() };
        let (key, value) = (setting.key(), setting.value().unwrap_or_default());
        if key == b"core.worktree" {
            named_by(store, value)?;
        } else if key == b"extensions.refstorage" && value.windows(3).any(|part| part == b"://") {
            return lead_away(); // references kept in a folder of their own, which is not looked into
        } else if key == b"include.path" || (key.starts_with(b"includeif.") && key.ends_with(b".path")) {
            // Below the folder git is installed in, or below the home folder.
            if value.starts_with(b"%(prefix)") {
                continue;
            }
            // Git asks `HOME` first.
            let home = std::env::var_os("HOME").filter(|home| !home.is_empty()).map(PathBuf::from);
            let home = home.or_else(|| BaseDirs::new().map(|dirs| dirs.home_dir().to_path_buf()));
            let (folder, value) = match (value.strip_prefix(b"~/"), home) {
                (Some(below), Some(home)) => (home, below),
                _ => (file.parent().unwrap_or(store).to_path_buf(), value),
            };
            check_settings(&named_by(&folder, value)?, store, limits, depth - 1)?;
        }
    }
    Ok(())
}

/// An object store, and those it borrows from.
fn check_objects(folder: &Path, depth: usize) -> std::io::Result<()> {
    if !is_there(folder)? {
        return Ok(());
    }
    check_links_in(folder, MAX_STORE_DEPTH)?;
    let borrowed = read_path_file(&folder.join("info").join("alternates"))?.unwrap_or_default();
    for line in borrowed.split(|b| *b == b'\n') {
        let line = line.strip_suffix(b"\r").unwrap_or(line);
        if line.is_empty() || line.starts_with(b"#") {
            continue;
        }
        // A quoted line is one that no path on Windows needs.
        if line.starts_with(b"\"") || depth == 0 {
            return lead_away();
        }
        check_objects(&named_by(folder, line)?, depth - 1)?;
    }
    Ok(())
}

fn check_links_in(folder: &Path, depth: usize) -> std::io::Result<()> {
    for entry in fs::read_dir(folder)?.flatten() {
        let (path, kind) = (entry.path(), entry.file_type()?);
        if kind.is_symlink() {
            local_links::check(&path)?;
        }
        if depth > 1 && (kind.is_dir() || (kind.is_symlink() && path.is_dir())) {
            check_links_in(&path, depth - 1)?;
        }
    }
    Ok(())
}

/// Every setting git applies in `folder`, in the order in which later ones win.
fn read_settings(folder: &Path, limits: &Limits) -> Result<Vec<Setting>, GitFailure> {
    let list = |args: &[&str]| {
        let mut cmd = git_command(folder);
        cmd.args(["config", "--list", "-z"]).args(args);
        run(cmd, limits, up_to(MAX_SETTINGS_BYTES)).map(|(output, _)| output)
    };
    let scoped = list(&["--show-scope"])?;
    if scoped.exit_code == Some(0) {
        let fields: Vec<&[u8]> = scoped.bytes.split(|b| *b == 0).collect();
        return Ok(fields
            .chunks_exact(2)
            .map(|pair| Setting { users_own: matches!(pair[0], b"system" | b"global"), entry: pair[1].to_vec() })
            .collect());
    }
    // Git before 2.26 cannot tell whose setting it is. It still reads the user's by itself.
    let listed = list(&[])?;
    if listed.exit_code != Some(0) {
        return Err(GitFailure::Failed);
    }
    let entries = listed.bytes.split(|b| *b == 0).filter(|entry| !entry.is_empty());
    Ok(entries.map(|entry| Setting { users_own: false, entry: entry.to_vec() }).collect())
}

/// The name of the file with the other half of a split index, if the index is split. A git
/// directory can hold any number of files that are called like one; only this one is copied.
fn shared_index_name(folder: &Path, git_dir: &Path, limits: &Limits) -> Result<Option<String>, GitFailure> {
    let is_shared_index =
        |name: &str| name.strip_prefix("sharedindex.").is_some_and(|id| is_object_id(id.as_bytes()));
    let mut entries = fs::read_dir(git_dir).map_err(|_| GitFailure::Failed)?.flatten();
    if !entries.any(|entry| is_shared_index(&entry.file_name().to_string_lossy())) {
        return Ok(None);
    }
    let mut cmd = git_command(folder);
    cmd.args(["rev-parse", "--shared-index-path"]);
    let (answer, _) = run(cmd, limits, up_to(MAX_SHORT_ANSWER_BYTES))?;
    let answer = String::from_utf8_lossy(&answer.bytes).trim_end().to_string();
    let name = answer.rsplit('/').next().unwrap_or_default();
    Ok(is_shared_index(name).then(|| name.to_string()))
}

/// Where the record of `path` is in the output of `git status --porcelain=v1 -z`. The path a
/// renamed file came from is a record of its own, without a state in front.
fn find_record(records: &[u8], path: &[u8]) -> Option<std::ops::Range<usize>> {
    let mut start = 0;
    let mut is_origin = false;
    for record in records.split_inclusive(|b| *b == 0) {
        let end = start + record.len();
        if is_origin {
            is_origin = false;
        } else {
            if record.get(3..).and_then(|rest| rest.strip_suffix(b"\0")) == Some(path) {
                return Some(start..end);
            }
            is_origin = record.iter().take(2).any(|state| matches!(state, b'R' | b'C'));
        }
        start = end;
    }
    None
}

#[cfg(test)]
#[path = "sealed_git_tests.rs"]
mod tests;
