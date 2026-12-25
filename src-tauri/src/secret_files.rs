//! Which files of this computer are never shown, and how a file is opened so that this holds.
//!
//! Every command that answers with what is in a file asks here: the file preview and download,
//! inline media and the diff of a changed file. The bridge plugin has the same rule for the
//! computer it runs on (`plugins/iris-gateway-bridge/secret_files.py`, which explains the lists).
//! Keep the two alike; a test compares the lists.
//!
//! - `names_secret` judges the text of a path and touches no disk.
//! - `SecretRule` judges a file on this computer. It adds what only the place of a file can tell:
//!   the system's own folders, git's storage, and the folders of Hermes and Iris, which keep keys
//!   and sign-ins beside documents that are shown.
//! - `open_checked` opens a file once and judges the file that was really opened, because a link
//!   can take the place of a file, or of a folder above it, after its path was checked.

use crate::local_links;
use crate::workspace_files::{display_path, is_network_path};
use directories::BaseDirs;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::RwLock;

const REFUSED_FOLDERS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube", ".docker"];
const SECRET_NAMES: &[&str] = &[
    "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", ".netrc", "_netrc", ".npmrc", ".pypirc",
    ".git-credentials", ".pgpass", ".my.cnf", ".vault-token", ".anthropic_oauth.json",
    ".copilot_jwt.json",
];
const IRIS_ACCESS_NAME_STARTS: &[&str] = &["web-devices.json", "web-pairing-code.json"];
const SECRET_NAME_STARTS: &[&str] = &[
    ".env", ".op.env", ".claude.json", "web-devices.json", "web-pairing-code.json", "hermes-backup-",
];
const SECRET_EXTS: &[&str] = &["pem", "key", "pfx", "p12", "kdbx", "keystore", "jks"];
const SIGN_IN_PLACES: &[&str] = &[
    ".azure/accesstokens.json", ".azure/msal_token_cache.bin", ".azure/msal_token_cache.json",
    ".azure/service_principal_entries.bin", ".azure/service_principal_entries.json",
    ".cargo/credentials", ".cargo/credentials.toml", ".claude/.credentials.json",
    ".codex/auth.json", ".config/containers/auth.json", ".config/gcloud", ".config/gh/hosts.yml",
    ".config/git/credentials", ".config/rclone/rclone.conf", ".gemini/oauth_creds.json",
    ".local/share/opencode/auth.json", ".local/state/hermes", ".qwen/oauth_creds.json",
    "appdata/roaming/gcloud", "appdata/roaming/github cli/hosts.yml",
    "appdata/roaming/rclone/rclone.conf",
];
const SYSTEM_FOLDERS: &[&str] = &[
    "/proc", "/sys", "/etc/hermes", "/run/secrets", "/run/credentials", "/run/s6",
    "/var/run/secrets", "/var/run/credentials", "/var/run/s6",
];
const HERMES_SECRET_FOLDERS: &[&str] = &[
    "auth", "backend_migration", "backups", "bot-desktop", "browser-profile", "browser-profiles",
    "browser_auth", "browser_profiles", "chrome-debug", "claude-auth", "credentials",
    "google_chat_user_oauth_pending", "google_chat_user_tokens", "matrix/store", "mcp-tokens",
    "npmrc", "pairing", "platforms/matrix/store", "platforms/pairing",
    "platforms/whatsapp/session", "proxy", "state-snapshots", "vault", "webapp",
    "weixin/accounts", "whatsapp/session",
];
const HERMES_SETTINGS_FOLDERS: &[&str] = &["", "cache", "runtime", "shared", "workspace/meetings"];
const HERMES_SETTINGS_TREES: &[&str] = &[
    "home/.cache", "home/.config", "home/.local", "matrix", "platforms", "runtimes", "weixin",
    "whatsapp",
];
const HERMES_EXTENSION_SETTINGS: &str = "config.json";
const HERMES_WORK_FOLDERS: &[&str] = &["home", "workspace"];
const HERMES_SHOWN_EXTS: &[&str] = &[
    "md", "markdown", "txt", "html", "htm", "pdf", "csv", "docx", "xlsx", "pptx",
    "py", "js", "ts", "css", "sh", "ps1", "bat", "log",
    "png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "ico", "svg", "mp3", "wav", "ogg", "oga",
    "opus", "m4a", "aac", "flac", "mp4", "mov", "webm", "mkv", "m4v", "ogv",
];
const HERMES_HOME_FILE: &str = "SOUL.md";
const HERMES_HOME_COMPANIONS: &[&str] = &["state.db", "auth.json", "gateway_state.json"];
const HERMES_LINKED_FILES: &[&str] = &[".env", "auth.json", "config.yaml"];
const IRIS_KEYS_NAME: &str = "secrets.json";
const IRIS_KEYS_MARK: &[u8] = b"\"iris:";
const IRIS_KEYS_READ_BYTES: u64 = 64 * 1024;

/// The folders in which the Iris that runs now keeps its files.
static OWN_FOLDERS: RwLock<Vec<PathBuf>> = RwLock::new(Vec::new());

/// Called at startup: the folder of the configuration file also holds the keys.
pub fn protect_config_folder(config_path: &Path) {
    let Some(folder) = config_path.parent() else {
        return;
    };
    let mut own = OWN_FOLDERS.write().unwrap_or_else(|poisoned| poisoned.into_inner());
    if !own.iter().any(|known| known == folder) {
        own.push(folder.to_path_buf());
    }
}

// --- The text of a path ------------------------------------------------------------------------

/// The parts of a path in the one form they are compared in: every spelling that the system takes
/// for the same name becomes that name.
fn path_parts(path: &Path) -> Vec<String> {
    let text = display_path(path).to_lowercase().replace('ſ', "s");
    text.split(['/', '\\']).filter(|part| !part.is_empty()).map(same_name).collect()
}

fn same_name(part: &str) -> String {
    let is_drive = part.len() == 2 && part.ends_with(':');
    if !cfg!(windows) || is_drive {
        return part.to_string();
    }
    // "name:stream" is another part of the same file, and a dot or space at the end is dropped.
    let name = part.split(':').next().unwrap_or_default().trim_end_matches(['.', ' ']);
    if name.is_empty() { part } else { name }.to_string()
}

fn extension(name: &str) -> &str {
    Path::new(name).extension().and_then(|ext| ext.to_str()).unwrap_or_default()
}

fn is_in(place: &str, folders: &[&str]) -> bool {
    folders
        .iter()
        .any(|folder| place.strip_prefix(folder).is_some_and(|rest| rest.is_empty() || rest.starts_with('/')))
}

/// Whether a path is, or lies in, a folder that usually holds keys.
pub fn in_refused_folder(path: &Path) -> bool {
    path_parts(path).iter().any(|part| REFUSED_FOLDERS.contains(&part.as_str()))
}

/// Whether a path, by its text alone, is one that usually holds passwords or keys.
pub fn names_secret(path: &Path) -> bool {
    let parts = path_parts(path);
    let Some(name) = parts.last() else {
        return false;
    };
    let whole = format!("/{}/", parts.join("/"));
    parts.iter().any(|part| REFUSED_FOLDERS.contains(&part.as_str()))
        || SECRET_NAMES.contains(&name.as_str())
        || SECRET_NAME_STARTS.iter().any(|start| name.starts_with(start))
        || SECRET_EXTS.contains(&extension(name))
        || SIGN_IN_PLACES.iter().any(|place| whole.contains(&format!("/{place}/")))
}

// --- Files on this computer --------------------------------------------------------------------

fn key(path: &Path) -> String {
    path_parts(path).join("/")
}

fn is_on_network(path: &Path) -> bool {
    is_network_path(&display_path(path))
}

/// A path as it is written and with its links resolved.
fn both_keys(path: &Path) -> Vec<String> {
    let resolved = if is_on_network(path) { None } else { local_links::canonicalize(path).ok() };
    [Some(key(path)), resolved.map(|path| key(&path))].into_iter().flatten().collect()
}

/// The Hermes homes of this account, and in each the homes of its named profiles.
fn known_hermes_homes() -> Vec<PathBuf> {
    let mut named: Vec<PathBuf> = Vec::new();
    named.extend(std::env::var_os("HERMES_HOME").filter(|home| !home.is_empty()).map(PathBuf::from));
    named.extend(std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join("hermes")));
    named.extend(BaseDirs::new().map(|dirs| dirs.home_dir().join(".hermes")));
    named
}

fn with_profiles(named: &[PathBuf]) -> Vec<PathBuf> {
    let mut homes = Vec::new();
    for home in named.iter().filter(|home| !is_on_network(home)) {
        // The gateway of a named profile runs in `<main home>/profiles/<name>`.
        let main = home
            .parent()
            .filter(|folder| folder.file_name().is_some_and(|name| name.eq_ignore_ascii_case("profiles")))
            .and_then(Path::parent)
            .unwrap_or(home);
        homes.extend([home.clone(), main.to_path_buf()]);
        let profiles = fs::read_dir(main.join("profiles")).into_iter().flatten().flatten();
        homes.extend(profiles.map(|entry| entry.path()));
    }
    homes
}

/// Where an Iris of this account keeps its files, unless it was started with another place.
fn iris_folders() -> Vec<PathBuf> {
    let mut folders = OWN_FOLDERS.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    folders.extend(crate::config::platform_config_dir());
    let default = crate::config::default_config_path().ok();
    folders.extend(default.as_deref().and_then(Path::parent).map(Path::to_path_buf));
    folders
}

/// Whether a place below a Hermes home is one where Hermes keeps, or may keep, keys.
fn is_hermes_secret(below: &[String]) -> bool {
    let below = match below {
        // A profile that is being made or was removed.
        [profiles, name, _, ..] if profiles == "profiles" && name.starts_with('.') => return true,
        [profiles, _, rest @ ..] if profiles == "profiles" && !rest.is_empty() => rest,
        other => other,
    };
    let Some((name, folders)) = below.split_last() else {
        return false;
    };
    let folder = folders.join("/");
    let extension_settings = name == HERMES_EXTENSION_SETTINGS
        && folders.len() <= 1
        && !HERMES_WORK_FOLDERS.contains(&folder.as_str());
    extension_settings
        || is_in(&below.join("/"), HERMES_SECRET_FOLDERS)
        || ((HERMES_SETTINGS_FOLDERS.contains(&folder.as_str()) || is_in(&folder, HERMES_SETTINGS_TREES))
            && !HERMES_SHOWN_EXTS.contains(&extension(name)))
}

fn holds_iris_keys(bytes: &[u8]) -> bool {
    bytes.windows(IRIS_KEYS_MARK.len()).any(|part| part == IRIS_KEYS_MARK)
}

fn file_holds_iris_keys(path: &Path) -> bool {
    let mut bytes = Vec::new();
    local_links::check(path)
        .and_then(|()| open_without_waiting(path))
        .is_ok_and(|file| {
            file.metadata().is_ok_and(|meta| meta.is_file())
                && file.take(IRIS_KEYS_READ_BYTES).read_to_end(&mut bytes).is_ok()
        })
        && holds_iris_keys(&bytes)
}

fn may_be_iris_keys(name: &str) -> bool {
    name.starts_with(IRIS_KEYS_NAME)
}

/// Whether what is shown of a file is the keys of an Iris, wherever it keeps them.
pub fn shows_iris_keys(path: &str, content: &[u8]) -> bool {
    path_parts(Path::new(path)).last().is_some_and(|name| may_be_iris_keys(name)) && holds_iris_keys(content)
}

/// The rule for files on this computer, as its folders are now. Make one for each request.
pub struct SecretRule {
    homes: HashMap<String, bool>,
    linked: HashSet<String>,
    iris: HashSet<String>,
}

impl SecretRule {
    pub fn new() -> Self {
        Self::with(&known_hermes_homes(), &iris_folders())
    }

    fn with(hermes: &[PathBuf], iris: &[PathBuf]) -> Self {
        let homes = with_profiles(hermes);
        let linked = homes
            .iter()
            .flat_map(|home| HERMES_LINKED_FILES.iter().map(|name| home.join(name)))
            .filter(|path| path.is_symlink())
            .flat_map(|path| both_keys(&path))
            .collect();
        Self {
            homes: homes.iter().flat_map(|home| both_keys(home)).map(|key| (key, true)).collect(),
            linked,
            iris: iris.iter().flat_map(|folder| both_keys(folder)).collect(),
        }
    }

    fn is_hermes_home(&mut self, folder: &Path, parts: &[String]) -> bool {
        *self.homes.entry(parts.join("/")).or_insert_with(|| {
            parts.last().is_some_and(|name| name == ".hermes")
                || (!is_on_network(folder)
                    && local_links::is_file(&folder.join(HERMES_HOME_FILE))
                    && HERMES_HOME_COMPANIONS.iter().any(|name| local_links::is_file(&folder.join(name))))
        })
    }

    /// Whether a file is one with which Iris itself lets someone in: its gateway keys, the paired
    /// devices or the pending pairing code. A project can have a `secrets.json` of its own, so
    /// that name is told by its folder, or by the way Iris names a key in it.
    pub fn is_iris_access(&self, path: &Path) -> bool {
        let parts = path_parts(path);
        let Some((name, folders)) = parts.split_last() else {
            return false;
        };
        IRIS_ACCESS_NAME_STARTS.iter().any(|start| name.starts_with(start))
            || (may_be_iris_keys(name)
                && (self.iris.contains(&folders.join("/")) || (!is_on_network(path) && file_holds_iris_keys(path))))
    }

    /// Whether an absolute path is one that is never shown. Ask for the path a request leads to,
    /// and for the one it names when a folder above it could tell more.
    pub fn refuses(&mut self, path: &Path) -> bool {
        let parts = path_parts(path);
        let Some((_, folders)) = parts.split_last() else {
            return false;
        };
        let whole = parts.join("/");
        if names_secret(path)
            // Git's own storage holds every file that was ever committed or staged.
            || folders.iter().any(|folder| folder == ".git")
            || is_in(&format!("/{whole}"), SYSTEM_FOLDERS)
            || self.linked.contains(&whole)
            || self.is_iris_access(path)
        {
            return true;
        }
        // Lossless: a folder is looked at on disk by the very path it has.
        path.ancestors().skip(1).any(|folder| {
            let above = path_parts(folder);
            !above.is_empty()
                && above.len() < parts.len()
                && self.is_hermes_home(folder, &above)
                && is_hermes_secret(&parts[above.len()..])
        })
    }
}

// --- Opening a file ----------------------------------------------------------------------------

/// Why a file was not opened.
#[derive(Debug)]
pub enum OpenError {
    /// It is one that is never shown.
    Secret,
    /// The path leads to something else than a regular file.
    NotAFile,
    Io(std::io::Error),
}

impl From<std::io::Error> for OpenError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

/// Open for reading. A pipe that was put in the place of a file would keep a plain `open` waiting
/// for someone to write to it.
pub(crate) fn open_without_waiting(path: &Path) -> std::io::Result<File> {
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        const O_NONBLOCK: i32 = if cfg!(any(target_os = "linux", target_os = "android")) { 0o4000 } else { 0x4 };
        options.custom_flags(O_NONBLOCK);
    }
    options.open(path)
}

fn open_regular(path: &Path) -> Result<File, OpenError> {
    // Before opening: a device can act on being opened.
    if !fs::metadata(path)?.is_file() {
        return Err(OpenError::NotAFile);
    }
    let file = open_without_waiting(path)?;
    if !file.metadata()?.is_file() {
        return Err(OpenError::NotAFile);
    }
    Ok(file)
}

/// Open a resolved path for reading. Answers with the open file and where it really is. Read or
/// send the file from this handle only: its path can lead elsewhere a moment later.
pub fn open_checked(path: &Path, rule: &mut SecretRule) -> Result<(File, PathBuf), OpenError> {
    let file = open_regular(path)?;
    let opened = opened_path(&file)?;
    if rule.refuses(&opened) {
        return Err(OpenError::Secret);
    }
    Ok((file, opened))
}

/// Open a file the person chose to attach. That can be any file, except those with which Iris
/// itself lets someone in: a paired browser can choose files too.
pub fn open_attached(path: &Path) -> std::io::Result<File> {
    let file = match open_regular(path) {
        Ok(file) => file,
        Err(OpenError::Io(error)) => return Err(error),
        Err(_) => return Err(std::io::Error::other("it is not a file")),
    };
    let opened = opened_path(&file).unwrap_or_else(|_| path.to_path_buf());
    let rule = SecretRule::with(&[], &iris_folders());
    if rule.is_iris_access(path) || rule.is_iris_access(&opened) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Iris keeps its own keys in this file",
        ));
    }
    Ok(file)
}

pub fn read_attached(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    open_attached(path)?.read_to_end(&mut bytes)?;
    Ok(bytes)
}

/// Where an open file really is, as the system knows it.
#[cfg(windows)]
pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::os::windows::{ffi::OsStringExt, io::AsRawHandle};
    #[link(name = "kernel32")]
    extern "system" {
        fn GetFinalPathNameByHandleW(
            file: *mut std::ffi::c_void,
            path: *mut u16,
            length: u32,
            flags: u32,
        ) -> u32;
    }
    let mut path = vec![0u16; 32768];
    // With the drive letter, or without it for a volume that has none.
    for form in [0x0, 0x4] {
        let length = unsafe {
            GetFinalPathNameByHandleW(file.as_raw_handle(), path.as_mut_ptr(), path.len() as u32, form)
        } as usize;
        if (1..path.len()).contains(&length) {
            return Ok(std::ffi::OsString::from_wide(&path[..length]).into());
        }
    }
    Err(std::io::Error::other("the system does not name this file"))
}

#[cfg(target_os = "macos")]
pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt};
    extern "C" {
        fn fcntl(descriptor: i32, command: i32, ...) -> i32;
    }
    const F_GETPATH: i32 = 50;
    let mut path = [0u8; 1024];
    if unsafe { fcntl(file.as_raw_fd(), F_GETPATH, path.as_mut_ptr()) } == -1 {
        return Err(std::io::Error::other("the system does not name this file"));
    }
    let length = path.iter().position(|b| *b == 0).unwrap_or(path.len());
    Ok(std::ffi::OsStr::from_bytes(&path[..length]).into())
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn opened_path(file: &File) -> std::io::Result<PathBuf> {
    use std::os::{fd::AsRawFd, unix::ffi::OsStrExt, unix::fs::MetadataExt};
    let path = fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))
        .map_err(|_| std::io::Error::other("the system does not name this file"))?;
    // Linux adds a suffix when the file was replaced or removed after it was opened. The name of a
    // file that is still there can end the same way.
    match path.as_os_str().as_bytes().strip_suffix(b" (deleted)") {
        Some(name) if file.metadata()?.nlink() == 0 => Ok(std::ffi::OsStr::from_bytes(name).into()),
        _ => Ok(path),
    }
}

#[cfg(test)]
#[path = "secret_files_tests.rs"]
pub(crate) mod tests;
