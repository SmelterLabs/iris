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
//!
//! The bridge plugin does the same for other computers (`sealed_git.py`). Keep the two alike.

use crate::workspace_files::{display_path, is_network_path, is_safe_repo_path};
use directories::BaseDirs;
use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{ChildStdout, Command, Stdio};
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
/// Submodules of the asked repository that are read at the same time.
const SUBMODULES_AT_ONCE: usize = 8;
/// How deep submodules inside submodules are followed. Links can make them endless.
const MAX_SUBMODULE_DEPTH: usize = 10;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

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
}

impl Limits {
    pub fn new(time: Duration) -> Self {
        Self { deadline: Instant::now() + time, room: Mutex::new(MAX_COPIED_BYTES) }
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
}

/// `git` in `dir`, set up to read only: no prompt, no index refresh written back, no missing
/// object fetched, no bare repository picked up inside another one, and paths taken literally.
///
/// On its own it still reads the configuration of the repository `dir` is in, so it is only good
/// for commands that run nothing: `rev-parse`, `symbolic-ref` and `config --list`.
fn git_command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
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

/// Run a prepared command and read its output with `read`, on a thread of its own so that the
/// time limit holds whatever git does. Returns what was read, the exit code (`None` when git was
/// stopped because `read` left something) and the error text, if the command keeps it.
fn run(
    mut cmd: Command,
    limits: &Limits,
    read: impl FnOnce(ChildStdout) -> (Vec<u8>, bool) + Send + 'static,
) -> Result<(GitOutput, String), GitFailure> {
    if limits.time_left().is_zero() {
        return Err(GitFailure::TimedOut);
    }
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
    let (bytes, truncated) = match answer {
        Ok(Some(answer)) => answer,
        _ => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(if answer.is_err() { GitFailure::TimedOut } else { GitFailure::Failed });
        }
    };
    if truncated {
        let _ = child.kill();
    }
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if !limits.time_left().is_zero() => std::thread::sleep(Duration::from_millis(2)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(GitFailure::TimedOut);
            }
        }
    };
    let mut errors = Vec::new();
    if let Some(stderr) = child.stderr.take() {
        let _ = stderr.take(MAX_SHORT_ANSWER_BYTES as u64).read_to_end(&mut errors);
    }
    let exit_code = if truncated { None } else { status.code() };
    Ok((GitOutput { bytes, exit_code, truncated }, String::from_utf8_lossy(&errors).into_owned()))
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

/// The paths of the submodules in the output of `git ls-files -v --stage -z`. The mark `H` leaves
/// out entries that `git status` does not look into (`skip-worktree`, `assume-unchanged`) and
/// unmerged ones, which it always reports.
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
        if record.starts_with(b"H 160000 ") {
            if let Some(tab) = record.iter().position(|b| *b == b'\t') {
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

/// Read a small file of a git directory that holds one path, such as `commondir`.
fn read_path_file(file: &Path) -> Option<Vec<u8>> {
    if !fs::metadata(file).ok()?.is_file() {
        return None;
    }
    let mut text = Vec::new();
    File::open(file).ok()?.take(MAX_SHORT_ANSWER_BYTES as u64).read_to_end(&mut text).ok()?;
    while text.last().is_some_and(|b| matches!(b, b'\n' | b'\r')) {
        text.pop();
    }
    Some(text)
}

/// The folder around `folder` whose `.git` (a folder, or a file that names one) is `git_dir`.
///
/// Git is not asked, because its answer follows `core.worktree`: a repository could name any
/// folder of this computer there and have its files listed and shown.
fn work_tree_of(folder: &Path, git_dir: &Path) -> Option<PathBuf> {
    let git_dir = fs::canonicalize(git_dir).ok()?;
    let leads_there = |top: &Path| {
        let entry = top.join(".git");
        let target = if entry.is_dir() {
            entry
        } else {
            let text = read_path_file(&entry)?;
            top.join(path_from_git(text.strip_prefix(b"gitdir: ")?)?)
        };
        (fs::canonicalize(target).ok()? == git_dir).then(|| top.to_path_buf())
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

/// A repository as seen through a git directory of Iris's own. See the head of this file.
pub(crate) struct SealedRepo<'a> {
    limits: &'a Limits,
    /// The working folder: the one that holds `.git`.
    pub top: PathBuf,
    /// The commit that is checked out; `None` before the first one.
    head: Option<String>,
    objects: PathBuf,
    settings: Vec<Setting>,
    dir: TemporaryDir,
}

impl<'a> SealedRepo<'a> {
    /// For the repository that `folder` is in. Nothing that this runs compares files.
    pub fn open(folder: &Path, limits: &'a Limits) -> Result<Self, GitFailure> {
        let folder = PathBuf::from(display_path(folder));
        // Prints the git directory and then the last commit, if there is one.
        let mut cmd = git_command(&folder);
        cmd.args(["rev-parse", "--absolute-git-dir", "--revs-only", "HEAD"]).stderr(Stdio::piped());
        let (answer, errors) = run(cmd, limits, up_to(MAX_SHORT_ANSWER_BYTES))?;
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
        let common_dir = match read_path_file(&git_dir.join("commondir")) {
            Some(path) => git_dir.join(path_from_git(&path).ok_or(GitFailure::Failed)?),
            None => git_dir.clone(),
        };

        let settings = read_settings(&folder, limits)?;
        if common_dir == git_dir && is_true(last_value(&settings, "core.bare")) {
            return Err(GitFailure::NotRepo);
        }
        if let Some(named) = last_value(&settings, "core.worktree") {
            let named = path_from_git(named).and_then(|named| fs::canonicalize(git_dir.join(named)).ok());
            if named.is_none() || named != fs::canonicalize(&top).ok() {
                return Err(GitFailure::OtherWorkTree);
            }
        }
        let shared_index = shared_index_name(&folder, &git_dir, limits)?;

        let dir = TemporaryDir::create().map_err(|_| GitFailure::Failed)?;
        let sealed = Self { limits, top, head, objects: common_dir.join("objects"), settings, dir };
        sealed.fill(&git_dir, &common_dir, shared_index.as_deref()).map_err(|_| GitFailure::Failed)?;
        Ok(sealed)
    }

    /// Every file gets a fixed name, or that of a shared index, and the configuration is written
    /// last, so that nothing copied from the repository can take its place.
    fn fill(&self, git_dir: &Path, common_dir: &Path, shared_index: Option<&str>) -> std::io::Result<()> {
        let dir = &self.dir.0;
        fs::create_dir(dir.join("refs"))?;
        fs::create_dir(dir.join("info"))?;
        fs::write(dir.join("HEAD"), format!("{}\n", self.head.as_deref().unwrap_or("ref: refs/heads/none")))?;
        for (from, name) in [(common_dir, "exclude"), (common_dir, "attributes"), (git_dir, "sparse-checkout")] {
            copy_git_file(&from.join("info").join(name), &dir.join("info").join(name), true, self.limits)?;
        }
        // The user's folder for temporary files can lie inside the repository.
        let own = format!("\niris-git-{}/\n", "[0-9a-f]".repeat(32));
        File::options().create(true).append(true).open(dir.join("info/exclude"))?.write_all(own.as_bytes())?;
        for name in std::iter::once("index").chain(shared_index) {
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
        let mut output = self.read(dir, &args, limit)?;
        if output.truncated {
            let end = output.bytes.iter().rposition(|b| *b == 0).map_or(0, |at| at + 1);
            output.bytes.truncate(end);
            return Ok((output, true));
        }
        if output.exit_code != Some(0) {
            return Err(GitFailure::Failed);
        }
        let in_time = self.add_submodules(dir, &mut output.bytes, depth)?;
        Ok((output, in_time))
    }

    /// Add what `git status` was told to leave out: the submodules in which files were changed.
    fn add_submodules(&self, dir: &Path, records: &mut Vec<u8>, depth: usize) -> Result<bool, GitFailure> {
        let mut cmd = self.command(dir);
        cmd.args(["ls-files", "-v", "--stage", "--full-name", "-z"]);
        let (listed, _) = run(cmd, self.limits, submodule_paths)?;
        let paths: Vec<&[u8]> = listed.bytes.split(|b| *b == 0).filter(|path| !path.is_empty()).collect();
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
            if open && ignore != b"dirty" && is_safe_repo_path(&text) && folder.join(".git").exists() {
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
        let own = ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=dirty", submodules];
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
