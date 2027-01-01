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
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
#[cfg(test)]
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, SystemTime};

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

/// Whether a path directly names a network share, UNC target, or non-disk Windows extended /
/// device namespace (`\\server\share`, `//server/share`, `\/server/share`, `/\server\share`,
/// `\\?\UNC\...`, `\\.\UNC\...`, `\\?\GLOBALROOT\...`, `\??\UNC\...`). Local verbatim drive paths
/// (`\\?\C:\...`) are unwrapped by `display_path` and are not treated as network paths.
pub fn is_direct_network_path(path: &Path) -> bool {
    let raw = path.to_string_lossy();
    if matches!(raw.as_bytes(), [b'\\', b'?', b'?', b'\\' | b'/', ..]) {
        return true;
    }
    is_network_path(&display_path(path))
}

fn is_on_network(path: &Path) -> bool {
    is_direct_network_path(path)
}

/// Wider than NTFS (15.6 ms) and Linux coarse mtime ticks (4-10 ms), so two rapid changes
/// inside the same timestamp tick cannot collide in the cache.
const RACY_CLEAN_WINDOW: Duration = Duration::from_millis(100);
const MAX_LINK_WATCH_HOPS: usize = 16;

#[cfg(test)]
static PROFILES_READ_DIR_COUNT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static ROOT_CANONICALIZE_COUNT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static SNAPSHOT_REBUILD_COUNT: AtomicUsize = AtomicUsize::new(0);
#[cfg(test)]
static TARGET_CHECK_COUNT: AtomicUsize = AtomicUsize::new(0);

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct CacheCounters {
    pub profiles_read_dir: usize,
    pub root_canonicalize: usize,
    pub snapshot_rebuilds: usize,
    pub target_checks: usize,
}

#[cfg(test)]
pub(crate) fn reset_cache_counters() {
    PROFILES_READ_DIR_COUNT.store(0, Ordering::SeqCst);
    ROOT_CANONICALIZE_COUNT.store(0, Ordering::SeqCst);
    SNAPSHOT_REBUILD_COUNT.store(0, Ordering::SeqCst);
    TARGET_CHECK_COUNT.store(0, Ordering::SeqCst);
}

#[cfg(test)]
pub(crate) fn cache_counters() -> CacheCounters {
    CacheCounters {
        profiles_read_dir: PROFILES_READ_DIR_COUNT.load(Ordering::SeqCst),
        root_canonicalize: ROOT_CANONICALIZE_COUNT.load(Ordering::SeqCst),
        snapshot_rebuilds: SNAPSHOT_REBUILD_COUNT.load(Ordering::SeqCst),
        target_checks: TARGET_CHECK_COUNT.load(Ordering::SeqCst),
    }
}

fn canonicalize_root(path: &Path) -> std::io::Result<PathBuf> {
    #[cfg(test)]
    ROOT_CANONICALIZE_COUNT.fetch_add(1, Ordering::SeqCst);
    local_links::canonicalize(path)
}

fn same_watch_path(a: &Path, b: &Path) -> bool {
    #[cfg(windows)]
    {
        display_path(a).eq_ignore_ascii_case(&display_path(b))
    }
    #[cfg(not(windows))]
    {
        a == b
    }
}

fn push_unique(list: &mut Vec<PathBuf>, path: PathBuf) {
    if !list.iter().any(|existing| existing == &path) {
        list.push(path);
    }
}

fn dedup_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut out = Vec::with_capacity(paths.len());
    for path in paths {
        push_unique(&mut out, path);
    }
    out
}

/// The Hermes homes of this account, and in each the homes of its named profiles.
fn known_hermes_homes() -> Vec<PathBuf> {
    let mut named: Vec<PathBuf> = Vec::new();
    named.extend(std::env::var_os("HERMES_HOME").filter(|home| !home.is_empty()).map(PathBuf::from));
    named.extend(std::env::var_os("LOCALAPPDATA").map(|local| PathBuf::from(local).join("hermes")));
    named.extend(BaseDirs::new().map(|dirs| dirs.home_dir().join(".hermes")));
    named
}

fn seed_hermes_roots(named: &[PathBuf]) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut seeds = Vec::new();
    let mut profile_dirs = Vec::new();
    for home in named.iter().filter(|home| !is_on_network(home)) {
        // The gateway of a named profile runs in `<main home>/profiles/<name>`.
        let main = home
            .parent()
            .filter(|folder| folder.file_name().is_some_and(|name| name.eq_ignore_ascii_case("profiles")))
            .and_then(Path::parent)
            .unwrap_or(home);
        push_unique(&mut seeds, home.clone());
        push_unique(&mut seeds, main.to_path_buf());
        push_unique(&mut profile_dirs, main.join("profiles"));
    }
    (seeds, profile_dirs)
}

/// Where an Iris of this account keeps its files, unless it was started with another place.
fn iris_folders() -> Vec<PathBuf> {
    let mut folders = OWN_FOLDERS.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    if let Some(platform) = crate::config::platform_config_dir() {
        push_unique(&mut folders, platform);
    }
    if let Ok(override_path) = std::env::var(crate::config::CONFIG_PATH_ENV) {
        let trimmed = override_path.trim();
        if !trimmed.is_empty() {
            if let Some(parent) = Path::new(trimmed).parent().filter(|p| !p.as_os_str().is_empty()) {
                push_unique(&mut folders, parent.to_path_buf());
            }
        }
    }
    dedup_paths(folders)
}

#[derive(Clone, PartialEq, Eq)]
struct SeedKey {
    env: [Option<OsString>; 7],
    cwd: Option<PathBuf>,
    seed_homes: Vec<PathBuf>,
    profile_dirs: Vec<PathBuf>,
    iris_folders: Vec<PathBuf>,
}

impl SeedKey {
    fn current() -> Self {
        let env = [
            std::env::var_os("HERMES_HOME"),
            std::env::var_os("LOCALAPPDATA"),
            std::env::var_os("HOME"),
            std::env::var_os("USERPROFILE"),
            std::env::var_os("APPDATA"),
            std::env::var_os("XDG_CONFIG_HOME"),
            std::env::var_os(crate::config::CONFIG_PATH_ENV),
        ];
        let (seed_homes, profile_dirs) = seed_hermes_roots(&known_hermes_homes());
        let iris_folders = iris_folders();
        let has_relative = seed_homes.iter().chain(iris_folders.iter()).any(|p| !p.is_absolute());
        let cwd = if has_relative { std::env::current_dir().ok() } else { None };
        Self { env, cwd, seed_homes, profile_dirs, iris_folders }
    }

    #[cfg(test)]
    fn explicit(hermes: &[PathBuf], iris: &[PathBuf]) -> Self {
        let (seed_homes, profile_dirs) = seed_hermes_roots(hermes);
        Self {
            env: Default::default(),
            cwd: None,
            seed_homes,
            profile_dirs,
            iris_folders: dedup_paths(iris.to_vec()),
        }
    }
}

#[derive(Clone, PartialEq, Eq)]
struct StatSig {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    mode: u32,
    #[cfg(unix)]
    nlink: u64,
    #[cfg(unix)]
    size: u64,
    #[cfg(unix)]
    mtime: (i64, i64),
    #[cfg(unix)]
    ctime: (i64, i64),
    #[cfg(windows)]
    file_attributes: u32,
    #[cfg(windows)]
    creation_time: u64,
    #[cfg(windows)]
    last_write_time: u64,
    #[cfg(windows)]
    file_size: u64,
    #[cfg(windows)]
    is_symlink: bool,
    #[cfg(not(any(unix, windows)))]
    len: u64,
    #[cfg(not(any(unix, windows)))]
    modified: Option<SystemTime>,
    #[cfg(not(any(unix, windows)))]
    is_dir: bool,
    #[cfg(not(any(unix, windows)))]
    is_symlink: bool,
}

impl StatSig {
    fn from_meta(meta: &fs::Metadata) -> Self {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            Self {
                dev: meta.dev(),
                ino: meta.ino(),
                mode: meta.mode(),
                nlink: meta.nlink(),
                size: meta.size(),
                mtime: (meta.mtime(), meta.mtime_nsec()),
                ctime: (meta.ctime(), meta.ctime_nsec()),
            }
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            Self {
                file_attributes: meta.file_attributes(),
                creation_time: meta.creation_time(),
                last_write_time: meta.last_write_time(),
                file_size: meta.file_size(),
                is_symlink: meta.file_type().is_symlink(),
            }
        }
        #[cfg(not(any(unix, windows)))]
        {
            Self {
                len: meta.len(),
                modified: meta.modified().ok(),
                is_dir: meta.file_type().is_dir(),
                is_symlink: meta.file_type().is_symlink(),
            }
        }
    }
}

fn is_reparse_point(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }
    #[cfg(not(windows))]
    {
        let _ = meta;
        false
    }
}

fn is_recent(ts: SystemTime, now: SystemTime) -> bool {
    match now.duration_since(ts) {
        Ok(age) => age < RACY_CLEAN_WINDOW,
        Err(_) => true,
    }
}

fn metadata_is_racy(meta: &fs::Metadata, now: SystemTime) -> bool {
    if !meta.modified().is_ok_and(|modified| !is_recent(modified, now)) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let secs = meta.ctime();
        let nsecs = meta.ctime_nsec().max(0) as u32;
        if secs >= 0 {
            let ctime = SystemTime::UNIX_EPOCH + Duration::new(secs as u64, nsecs);
            if is_recent(ctime, now) {
                return true;
            }
        }
    }
    #[cfg(windows)]
    {
        if let Ok(created) = meta.created() {
            if is_recent(created, now) {
                return true;
            }
        }
    }
    false
}

struct WatchEntry {
    path: PathBuf,
    expected_sig: Option<StatSig>,
    expected_link: Option<PathBuf>,
}

struct RootsSnapshot {
    seed_key: SeedKey,
    watches: Vec<WatchEntry>,
    homes: HashSet<String>,
    linked: HashSet<String>,
    iris: HashSet<String>,
}

static ROOTS_CACHE: RwLock<Option<Arc<RootsSnapshot>>> = RwLock::new(None);
static REBUILD_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy)]
struct WatchOutcome {
    exists: bool,
    is_dir: bool,
    is_link: bool,
    is_reparse: bool,
}

struct WatchCollector {
    now: SystemTime,
    watches: Vec<WatchEntry>,
    seen: HashMap<PathBuf, WatchOutcome>,
    racy: bool,
}

impl WatchCollector {
    fn new() -> Self {
        Self {
            now: SystemTime::now(),
            watches: Vec::new(),
            seen: HashMap::new(),
            racy: false,
        }
    }

    fn watch(&mut self, path: &Path) -> WatchOutcome {
        if is_on_network(path) {
            return WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false };
        }
        if let Some(&outcome) = self.seen.get(path) {
            return outcome;
        }
        let (entry, outcome) = match fs::symlink_metadata(path) {
            Err(err) => {
                if err.kind() != std::io::ErrorKind::NotFound {
                    self.racy = true;
                }
                (
                    WatchEntry { path: path.to_path_buf(), expected_sig: None, expected_link: None },
                    WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false },
                )
            }
            Ok(meta) => {
                if metadata_is_racy(&meta, self.now) {
                    self.racy = true;
                }
                let ft = meta.file_type();
                let is_link = ft.is_symlink();
                let is_dir = ft.is_dir();
                let is_reparse = is_reparse_point(&meta);
                let expected_link = if is_link {
                    match fs::read_link(path) {
                        Ok(target) => Some(target),
                        Err(_) => {
                            self.racy = true;
                            None
                        }
                    }
                } else {
                    None
                };
                (
                    WatchEntry {
                        path: path.to_path_buf(),
                        expected_sig: Some(StatSig::from_meta(&meta)),
                        expected_link,
                    },
                    WatchOutcome { exists: true, is_dir, is_link, is_reparse },
                )
            }
        };
        self.watches.push(entry);
        self.seen.insert(path.to_path_buf(), outcome);
        outcome
    }

    /// Watch intermediate links when a watched entry is a symlink/junction, so repointing a
    /// chained link invalidates the cache immediately.
    fn watch_link_chain(&mut self, start: &Path) {
        let mut cur = start.to_path_buf();
        for _ in 0..MAX_LINK_WATCH_HOPS {
            let Ok(target) = fs::read_link(&cur) else {
                return;
            };
            let next = if target.is_absolute() {
                target
            } else if let Some(parent) = cur.parent() {
                parent.join(target)
            } else {
                return;
            };
            if is_on_network(&next) {
                return;
            }
            let outcome = self.watch(&next);
            if !outcome.is_link {
                return;
            }
            cur = next;
        }
    }

    /// Watch any symlink/junction ancestors above a seed path (zero watches in the common case).
    fn watch_link_ancestors(&mut self, path: &Path) {
        if is_on_network(path) {
            return;
        }
        for ancestor in path.ancestors().skip(1) {
            if ancestor.as_os_str().is_empty() {
                break;
            }
            if fs::symlink_metadata(ancestor).is_ok_and(|meta| meta.file_type().is_symlink()) {
                self.watch(ancestor);
                self.watch_link_chain(ancestor);
            }
        }
    }
}

fn snapshot_valid(snap: &RootsSnapshot) -> bool {
    for watch in &snap.watches {
        match fs::symlink_metadata(&watch.path) {
            Err(_) => {
                if watch.expected_sig.is_some() {
                    return false;
                }
            }
            Ok(meta) => {
                let Some(expected_sig) = &watch.expected_sig else {
                    return false;
                };
                if StatSig::from_meta(&meta) != *expected_sig {
                    return false;
                }
                if let Some(expected_link) = &watch.expected_link {
                    match fs::read_link(&watch.path) {
                        Ok(actual) if actual == *expected_link => {}
                        _ => return false,
                    }
                }
            }
        }
    }
    true
}

fn build_roots_snapshot(seed_key: SeedKey, collect_watches: bool) -> (RootsSnapshot, bool) {
    #[cfg(test)]
    SNAPSHOT_REBUILD_COUNT.fetch_add(1, Ordering::SeqCst);

    let mut watcher = WatchCollector::new();
    let mut home_keys = HashSet::new();
    let mut linked_keys = HashSet::new();
    let mut iris_keys = HashSet::new();
    let mut all_homes = Vec::new();

    for home in &seed_key.seed_homes {
        home_keys.insert(key(home));
        let outcome = if collect_watches {
            watcher.watch_link_ancestors(home);
            watcher.watch(home)
        } else {
            match fs::symlink_metadata(home) {
                Ok(meta) => WatchOutcome {
                    exists: true,
                    is_dir: meta.file_type().is_dir(),
                    is_link: meta.file_type().is_symlink(),
                    is_reparse: is_reparse_point(&meta),
                },
                Err(_) => WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false },
            }
        };
        if outcome.exists {
            if outcome.is_dir || outcome.is_link {
                push_unique(&mut all_homes, home.clone());
            }
            if collect_watches && outcome.is_link {
                watcher.watch_link_chain(home);
            }
            if let Ok(real) = canonicalize_root(home) {
                home_keys.insert(key(&real));
                if collect_watches && !same_watch_path(&real, home) {
                    watcher.watch(&real);
                }
            }
        }
    }

    for pdir in &seed_key.profile_dirs {
        let outcome = if collect_watches {
            watcher.watch(pdir)
        } else {
            match fs::symlink_metadata(pdir) {
                Ok(meta) => WatchOutcome {
                    exists: true,
                    is_dir: meta.file_type().is_dir(),
                    is_link: meta.file_type().is_symlink(),
                    is_reparse: is_reparse_point(&meta),
                },
                Err(_) => WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false },
            }
        };
        if !outcome.exists {
            continue;
        }
        if collect_watches && outcome.is_link {
            watcher.watch_link_chain(pdir);
        }
        let real_pdir = canonicalize_root(pdir).ok();
        if collect_watches {
            if let Some(ref real) = real_pdir {
                if !same_watch_path(real, pdir) {
                    watcher.watch(real);
                }
            }
        }
        #[cfg(test)]
        PROFILES_READ_DIR_COUNT.fetch_add(1, Ordering::SeqCst);
        match fs::read_dir(pdir) {
            Ok(entries) => {
                for entry in entries.flatten() {
                    let epath = entry.path();
                    home_keys.insert(key(&epath));
                    let eo = if collect_watches {
                        watcher.watch(&epath)
                    } else {
                        match fs::symlink_metadata(&epath) {
                            Ok(meta) => WatchOutcome {
                                exists: true,
                                is_dir: meta.file_type().is_dir(),
                                is_link: meta.file_type().is_symlink(),
                                is_reparse: is_reparse_point(&meta),
                            },
                            Err(_) => WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false },
                        }
                    };
                    if eo.exists && (eo.is_dir || eo.is_link) {
                        push_unique(&mut all_homes, epath.clone());
                    }
                    if eo.is_link || eo.is_reparse || real_pdir.is_none() {
                        if collect_watches && eo.is_link {
                            watcher.watch_link_chain(&epath);
                        }
                        if let Ok(real) = canonicalize_root(&epath) {
                            home_keys.insert(key(&real));
                            if collect_watches && !same_watch_path(&real, &epath) {
                                watcher.watch(&real);
                            }
                        }
                    } else if let Some(ref rp) = real_pdir {
                        home_keys.insert(key(&rp.join(entry.file_name())));
                    }
                }
            }
            Err(err) => {
                if collect_watches && err.kind() != std::io::ErrorKind::NotFound {
                    watcher.racy = true;
                }
            }
        }
    }

    for home in &all_homes {
        for name in HERMES_LINKED_FILES {
            let path = home.join(name);
            let is_link = fs::symlink_metadata(&path).is_ok_and(|meta| meta.file_type().is_symlink());
            if !is_link {
                continue;
            }
            if collect_watches {
                watcher.watch(&path);
                watcher.watch_link_chain(&path);
            }
            linked_keys.insert(key(&path));
            if !is_on_network(&path) {
                if let Ok(real) = canonicalize_root(&path) {
                    linked_keys.insert(key(&real));
                    if collect_watches && !same_watch_path(&real, &path) {
                        watcher.watch(&real);
                    }
                }
            }
        }
    }

    for folder in &seed_key.iris_folders {
        iris_keys.insert(key(folder));
        if is_on_network(folder) {
            continue;
        }
        let outcome = if collect_watches {
            watcher.watch_link_ancestors(folder);
            watcher.watch(folder)
        } else {
            match fs::symlink_metadata(folder) {
                Ok(meta) => WatchOutcome {
                    exists: true,
                    is_dir: meta.file_type().is_dir(),
                    is_link: meta.file_type().is_symlink(),
                    is_reparse: is_reparse_point(&meta),
                },
                Err(_) => WatchOutcome { exists: false, is_dir: false, is_link: false, is_reparse: false },
            }
        };
        if outcome.exists {
            if collect_watches && outcome.is_link {
                watcher.watch_link_chain(folder);
            }
            if let Ok(real) = canonicalize_root(folder) {
                iris_keys.insert(key(&real));
                if collect_watches && !same_watch_path(&real, folder) {
                    watcher.watch(&real);
                }
            }
        }
    }

    let racy = watcher.racy;
    let snap = RootsSnapshot {
        seed_key,
        watches: watcher.watches,
        homes: home_keys,
        linked: linked_keys,
        iris: iris_keys,
    };
    (snap, racy)
}

fn roots_snapshot() -> Arc<RootsSnapshot> {
    roots_snapshot_for(SeedKey::current())
}

fn roots_snapshot_for(seed_key: SeedKey) -> Arc<RootsSnapshot> {
    let cached = ROOTS_CACHE.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    if let Some(snap) = cached {
        if snap.seed_key == seed_key && snapshot_valid(&snap) {
            return snap;
        }
    }
    let _rebuild = REBUILD_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let cached = ROOTS_CACHE.read().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    if let Some(snap) = cached {
        if snap.seed_key == seed_key && snapshot_valid(&snap) {
            return snap;
        }
    }
    let (snap, racy) = build_roots_snapshot(seed_key, true);
    let snap = Arc::new(snap);
    let mut guard = ROOTS_CACHE.write().unwrap_or_else(|poisoned| poisoned.into_inner());
    *guard = if racy { None } else { Some(Arc::clone(&snap)) };
    snap
}

#[cfg(test)]
pub(crate) fn clear_roots_cache() {
    let _rebuild = REBUILD_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    *ROOTS_CACHE.write().unwrap_or_else(|poisoned| poisoned.into_inner()) = None;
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
    base: Arc<RootsSnapshot>,
    /// Per-request dynamic home checks (`SOUL.md` + companion, `.hermes`). Never shared across calls.
    homes: HashMap<String, bool>,
}

impl SecretRule {
    pub fn new() -> Self {
        Self {
            base: roots_snapshot(),
            homes: HashMap::new(),
        }
    }

    #[cfg(test)]
    fn with(hermes: &[PathBuf], iris: &[PathBuf]) -> Self {
        let (snap, _) = build_roots_snapshot(SeedKey::explicit(hermes, iris), false);
        Self {
            base: Arc::new(snap),
            homes: HashMap::new(),
        }
    }

    #[cfg(test)]
    fn new_cached_with(hermes: &[PathBuf], iris: &[PathBuf]) -> Self {
        Self {
            base: roots_snapshot_for(SeedKey::explicit(hermes, iris)),
            homes: HashMap::new(),
        }
    }

    fn is_hermes_home(&mut self, folder: &Path, parts: &[String]) -> bool {
        let folder_key = parts.join("/");
        if self.base.homes.contains(&folder_key) {
            return true;
        }
        *self.homes.entry(folder_key).or_insert_with(|| {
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
                && (self.base.iris.contains(&folders.join("/")) || (!is_on_network(path) && file_holds_iris_keys(path))))
    }

    /// Whether an absolute path is one that is never shown. Ask for the path a request leads to,
    /// and for the one it names when a folder above it could tell more.
    pub fn refuses(&mut self, path: &Path) -> bool {
        #[cfg(test)]
        TARGET_CHECK_COUNT.fetch_add(1, Ordering::SeqCst);
        let parts = path_parts(path);
        let Some((_, folders)) = parts.split_last() else {
            return false;
        };
        let whole = parts.join("/");
        if names_secret(path)
            // Git's own storage holds every file that was ever committed or staged.
            || folders.iter().any(|folder| folder == ".git")
            || is_in(&format!("/{whole}"), SYSTEM_FOLDERS)
            || self.base.linked.contains(&whole)
            || self.is_iris_access(path)
        {
            return true;
        }
        // Lossless: a folder is looked at on disk by the very path it has.
        path.ancestors().skip(1).any(|folder| {
            let above = path_parts(folder);
            !above.is_empty()
                && above.len() < parts.len()
                && is_hermes_secret(&parts[above.len()..])
                && self.is_hermes_home(folder, &above)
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

/// Open a file chosen to attach. Refuses direct network / UNC paths, links that lead to another
/// computer, non-regular files, and any file `SecretRule` refuses (checked on both the requested
/// path and where the opened handle really points).
pub fn open_attached(path: &Path) -> std::io::Result<File> {
    if is_direct_network_path(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Files on a network share cannot be attached.",
        ));
    }
    local_links::check(path)?;
    let mut rule = SecretRule::new();
    if rule.refuses(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Iris does not attach files that usually hold passwords or keys.",
        ));
    }
    let (file, _opened) = match open_checked(path, &mut rule) {
        Ok(opened) => opened,
        Err(OpenError::Secret) => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::PermissionDenied,
                "Iris does not attach files that usually hold passwords or keys.",
            ));
        }
        Err(OpenError::NotAFile) => return Err(std::io::Error::other("it is not a file")),
        Err(OpenError::Io(error)) => return Err(error),
    };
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
