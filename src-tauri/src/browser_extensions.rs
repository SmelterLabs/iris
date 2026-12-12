//! Extensions the user added to the Browser tab.
//!
//! The Browser tab ships without extensions and never fetches one. A user adds their own from
//! an unpacked folder or a `.zip` of one; it is copied into a folder of its own below the
//! browser root, beside the engine's profile:
//!
//! ```text
//! <browser root>/
//!   profile/                 the engine's data (cookies, storage, cache); see `browser.rs`
//!   extensions/
//!     index.json             which extensions were added, in order, and which are switched on
//!     <id>/                  one unpacked extension, `manifest.json` at its top
//! ```
//!
//! Rules a change must keep:
//!
//! - **Nothing outside the extension's own folder is ever written.** An archive entry whose
//!   path is absolute, names a drive, or climbs out with `..` refuses the whole archive, and so
//!   does a link. Links in a source folder are not followed.
//! - **The engine only ever loads the copy**, never the folder the user picked.
//! - **Extension support follows the list.** The engine starts with extension support only
//!   while at least one added extension is switched on ([`engine_options_for`]). Support is
//!   fixed when the engine starts, so a change of what is loaded closes the pane's webview and
//!   creates it again ([`pane_effect`]).
//! - **Removing deletes the folder**, after the engine that had it open has exited.
//!
//! The pane itself is only reached through the API of `browser.rs`.

use crate::browser::{self, EngineOptions};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Read};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager, Url};

/// Folder below the browser root that holds the added extensions.
const EXTENSIONS_DIR: &str = "extensions";
const INDEX_FILE: &str = "index.json";
const MANIFEST_FILE: &str = "manifest.json";
/// Prefix of the folder an extension is copied into before it is checked and kept.
const STAGING_PREFIX: &str = ".incoming-";
const INDEX_VERSION: u32 = 1;
/// Length of the folder name of an added extension.
const ID_LEN: usize = 16;

/// Largest extension that is copied: guards against a wrong folder and a crafted archive.
const MAX_TOTAL_BYTES: u64 = 512 * 1024 * 1024;
const MAX_FILES: usize = 20_000;
const MAX_MANIFEST_BYTES: u64 = 1024 * 1024;
const MAX_MESSAGES_BYTES: u64 = 8 * 1024 * 1024;

// --- Manifest -------------------------------------------------------------------------------

/// What Iris reads from an extension's `manifest.json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ManifestInfo {
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    /// The page its toolbar button would open, relative to the extension's folder.
    pub popup: Option<String>,
    /// Its options page, relative to the extension's folder.
    pub options: Option<String>,
    /// The id the engine gives it wherever it is loaded from, for a manifest that carries a
    /// public key. `None` without one: the engine then makes the id from the folder's path.
    pub identity: Option<String>,
}

/// The id the engine derives from a manifest's `key` (a base64 public key): the first half of
/// its SHA-256 hash, written with the letters `a` to `p`. Two folders with the same key are
/// the same extension to the engine, which keeps only one of them.
pub fn identity_from_key(key: &str) -> Option<String> {
    use base64::Engine;
    let compact: String = key.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD.decode(compact).ok()?;
    if bytes.is_empty() {
        return None;
    }
    Some(
        Sha256::digest(&bytes)
            .iter()
            .take(16)
            .flat_map(|byte| [byte >> 4, byte & 0x0f])
            .map(|nibble| char::from(b'a' + nibble))
            .collect(),
    )
}

/// A version as extensions write it: one to four whole numbers separated by dots.
fn is_extension_version(text: &str) -> bool {
    let parts: Vec<&str> = text.split('.').collect();
    (1..=4).contains(&parts.len())
        && parts.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 9
                && part.bytes().all(|b| b.is_ascii_digit())
                && part.parse::<u32>().is_ok_and(|n| n <= 65_535)
        })
}

/// A page inside the extension, as the manifest names it, or `None` when it is not one: an
/// address with a scheme, a path that climbs out of the folder, or nothing at all.
///
/// A relative path is written out the way the engine resolves it: `./popup.html` and
/// `pages/../popup.html` are both `popup.html`.
pub fn extension_page_path(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let trimmed = trimmed.strip_prefix('/').unwrap_or(trimmed);
    if trimmed.is_empty() || trimmed.len() > 1024 || trimmed.contains('\\') {
        return None;
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let cut = trimmed.find(['?', '#']).unwrap_or(trimmed.len());
    let (file_part, rest) = trimmed.split_at(cut);
    if file_part.is_empty() || file_part.contains(':') {
        return None;
    }
    let mut segments: Vec<&str> = Vec::new();
    for segment in file_part.split('/') {
        match segment {
            "" => return None,
            "." => {}
            // A step up is fine inside the folder and refused at its top.
            ".." => {
                segments.pop()?;
            }
            segment => segments.push(segment),
        }
    }
    if segments.is_empty() {
        return None;
    }
    Some(format!("{}{rest}", segments.join("/")))
}

/// A page a manifest declares, at `section.key` or at `key` itself. A field that is there
/// but is not text makes the manifest invalid, as it does for the engine; a field that is
/// text but names no page inside the extension is treated as no page.
fn declared_page(
    manifest: &serde_json::Map<String, serde_json::Value>,
    section: Option<&str>,
    key: &str,
) -> Result<Option<String>, String> {
    let holder = match section {
        None => manifest,
        Some(section) => match manifest.get(section) {
            None => return Ok(None),
            Some(serde_json::Value::Object(holder)) => holder,
            Some(_) => {
                return Err(format!(
                    "This is not a valid extension: \"{section}\" in its manifest.json is not an object."
                ))
            }
        },
    };
    match holder.get(key) {
        None => Ok(None),
        Some(serde_json::Value::String(text)) => Ok(extension_page_path(text)),
        Some(_) => {
            let field = section.map_or_else(|| key.to_string(), |section| format!("{section}.{key}"));
            Err(format!(
                "This is not a valid extension: \"{field}\" in its manifest.json is not text."
            ))
        }
    }
}

/// The file a page path points at, without its query and fragment.
fn page_file(page: &str) -> &str {
    page.split(['?', '#']).next().unwrap_or_default()
}

/// The key of a `__MSG_key__` placeholder, the way extensions name a translated string.
fn message_key(text: &str) -> Option<&str> {
    let key = text.trim().strip_prefix("__MSG_")?.strip_suffix("__")?;
    (!key.is_empty()).then_some(key)
}

/// Read the manifest text and what it says. `message` looks up a translated string.
pub fn parse_manifest(
    text: &str,
    message: impl Fn(&str) -> Option<String>,
) -> Result<ManifestInfo, String> {
    let text = text.trim_start_matches('\u{feff}');
    let value: serde_json::Value = serde_json::from_str(text)
        .map_err(|_| "This is not a valid extension: its manifest.json is not valid JSON.".to_string())?;
    let manifest = value
        .as_object()
        .ok_or_else(|| "This is not a valid extension: its manifest.json is not a JSON object.".to_string())?;

    match manifest.get("manifest_version").and_then(serde_json::Value::as_u64) {
        Some(2 | 3) => {}
        Some(other) => {
            return Err(format!(
                "This is not a valid extension: manifest version {other} is not supported (2 or 3 is)."
            ))
        }
        None => {
            return Err(
                "This is not a valid extension: its manifest.json has no manifest_version.".to_string(),
            )
        }
    }

    let text_of = |key: &str| {
        manifest
            .get(key)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
    };
    // A translated string that cannot be found is shown as nothing, not as its placeholder.
    let shown = |raw: &str| match message_key(raw) {
        Some(key) => message(key).map(|text| text.trim().to_string()).filter(|text| !text.is_empty()),
        None => Some(raw.to_string()),
    };

    let raw_name = text_of("name")
        .ok_or_else(|| "This is not a valid extension: its manifest.json has no name.".to_string())?;
    let name: String = shown(raw_name)
        .unwrap_or_else(|| "Unnamed extension".to_string())
        .chars()
        .take(120)
        .collect();

    let version = text_of("version")
        .ok_or_else(|| "This is not a valid extension: its manifest.json has no version.".to_string())?;
    if !is_extension_version(version) {
        return Err(
            "This is not a valid extension: the version in its manifest.json is not one to four \
             numbers separated by dots."
                .to_string(),
        );
    }

    let description = text_of("description")
        .and_then(shown)
        .map(|text| text.chars().take(300).collect());

    // Every declared page is checked, also one that another one takes precedence over.
    let action = declared_page(manifest, Some("action"), "default_popup")?;
    let browser_action = declared_page(manifest, Some("browser_action"), "default_popup")?;
    let page_action = declared_page(manifest, Some("page_action"), "default_popup")?;
    let popup = action.or(browser_action).or(page_action);
    let options_ui = declared_page(manifest, Some("options_ui"), "page")?;
    let options_page = declared_page(manifest, None, "options_page")?;
    let options = options_ui.or(options_page);

    let identity = match manifest.get("key") {
        None => None,
        Some(key) => Some(key.as_str().and_then(identity_from_key).ok_or_else(|| {
            "This is not a valid extension: the key in its manifest.json is not a valid public key."
                .to_string()
        })?),
    };

    Ok(ManifestInfo {
        name,
        version: version.to_string(),
        description,
        popup,
        options,
        identity,
    })
}

fn read_limited(path: &Path, limit: u64) -> io::Result<String> {
    let mut text = String::new();
    fs::File::open(path)?.take(limit + 1).read_to_string(&mut text)?;
    if text.len() as u64 > limit {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "file too large"));
    }
    Ok(text)
}

/// Look a translated string up in the extension's default language.
fn locale_message(dir: &Path, manifest_text: &str, key: &str) -> Option<String> {
    let manifest: serde_json::Value =
        serde_json::from_str(manifest_text.trim_start_matches('\u{feff}')).ok()?;
    let locale = manifest.get("default_locale")?.as_str()?.trim();
    if locale.is_empty() || !locale.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return None;
    }
    let path = dir.join("_locales").join(locale).join("messages.json");
    let text = read_limited(&path, MAX_MESSAGES_BYTES).ok()?;
    let messages: serde_json::Value = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
    messages
        .as_object()?
        .iter()
        .find(|(name, _)| name.eq_ignore_ascii_case(key))
        .and_then(|(_, entry)| entry.get("message"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// Read and check the manifest of the unpacked extension in `dir`. A pop-up or options page
/// the manifest names but the folder does not hold is left out.
pub fn read_manifest(dir: &Path) -> Result<ManifestInfo, String> {
    let path = dir.join(MANIFEST_FILE);
    if !path.is_file() {
        return Err(
            "This is not an extension: there is no manifest.json at its top level.".to_string(),
        );
    }
    let text = read_limited(&path, MAX_MANIFEST_BYTES)
        .map_err(|_| "This is not a valid extension: its manifest.json could not be read.".to_string())?;
    let mut info = parse_manifest(&text, |key| locale_message(dir, &text, key))?;
    let exists = |page: &Option<String>| {
        page.as_deref().is_some_and(|page| dir.join(page_file(page)).is_file())
    };
    if !exists(&info.popup) {
        info.popup = None;
    }
    if !exists(&info.options) {
        info.options = None;
    }
    Ok(info)
}

// --- Copying in -----------------------------------------------------------------------------

/// How much one added extension may still hold.
struct Budget {
    files: usize,
    bytes: u64,
}

impl Budget {
    fn new() -> Self {
        Self { files: MAX_FILES, bytes: MAX_TOTAL_BYTES }
    }

    fn too_large() -> String {
        format!(
            "This is too large to be an extension (more than {MAX_FILES} files or {} MB). Nothing \
             was added.",
            MAX_TOTAL_BYTES / (1024 * 1024)
        )
    }

    fn take_file(&mut self) -> Result<(), String> {
        self.files = self.files.checked_sub(1).ok_or_else(Self::too_large)?;
        Ok(())
    }

    /// Copy `source` into a new file at `target`, never past what is left of the budget.
    fn copy(&mut self, source: &mut dyn Read, target: &Path) -> Result<(), String> {
        let mut file = fs::File::create(target).map_err(|err| copy_error(&err))?;
        let written = io::copy(&mut source.take(self.bytes.saturating_add(1)), &mut file)
            .map_err(|err| copy_error(&err))?;
        if written > self.bytes {
            return Err(Self::too_large());
        }
        self.bytes -= written;
        Ok(())
    }
}

fn copy_error(err: &io::Error) -> String {
    format!("The extension could not be copied: {err}")
}

/// Copy the folder `source` into the new folder `target`. Links are not followed: a link
/// could lead anywhere on the disk.
fn copy_tree(source: &Path, target: &Path, budget: &mut Budget) -> Result<(), String> {
    fs::create_dir_all(target).map_err(|err| copy_error(&err))?;
    for entry in fs::read_dir(source).map_err(|err| copy_error(&err))? {
        let entry = entry.map_err(|err| copy_error(&err))?;
        let kind = entry.file_type().map_err(|err| copy_error(&err))?;
        let to = target.join(entry.file_name());
        if kind.is_symlink() {
            continue;
        }
        if kind.is_dir() {
            copy_tree(&entry.path(), &to, budget)?;
        } else if kind.is_file() {
            budget.take_file()?;
            let mut file = fs::File::open(entry.path()).map_err(|err| copy_error(&err))?;
            budget.copy(&mut file, &to)?;
        }
    }
    Ok(())
}

/// Where an archive entry goes inside the folder it is unpacked into, or `None` when its
/// name would lead anywhere else: an absolute path, a drive, a `..` step, an empty name.
pub fn archive_entry_path(name: &str) -> Option<PathBuf> {
    if name.is_empty() || name.contains('\0') || name.starts_with(['/', '\\']) {
        return None;
    }
    let mut path = PathBuf::new();
    for part in name.split(['/', '\\']) {
        match part {
            "" | "." => continue,
            ".." => return None,
            // A colon names a drive or an alternate data stream.
            part if part.contains(':') => return None,
            part => path.push(part),
        }
    }
    let plain = path.components().all(|component| matches!(component, Component::Normal(_)));
    (plain && !path.as_os_str().is_empty()).then_some(path)
}

const UNSAFE_ARCHIVE: &str = "This archive holds a file that would be written outside the \
    extension's folder. Nothing was added.";

/// Unpack every entry of `archive` below `target`, which must be a new, empty folder.
fn extract_archive<R: Read + io::Seek>(
    archive: &mut zip::ZipArchive<R>,
    target: &Path,
    budget: &mut Budget,
) -> Result<(), String> {
    let unreadable = |_| "The archive is damaged and could not be read. Nothing was added.".to_string();
    // Check every name before the first byte is written.
    let mut planned = Vec::with_capacity(archive.len());
    for index in 0..archive.len() {
        let entry = archive.by_index(index).map_err(unreadable)?;
        if entry.is_symlink() {
            return Err("This archive holds a link, which an extension cannot contain. Nothing was added.".to_string());
        }
        let name = match entry.name() {
            Ok(name) => name.to_string(),
            Err(_) => return Err(UNSAFE_ARCHIVE.to_string()),
        };
        let own_check = archive_entry_path(&name);
        let library_check = entry.enclosed_name();
        let relative = match (own_check, library_check) {
            (Some(path), Some(_)) => path,
            // A bare folder entry such as `./` names the target itself.
            (None, _) if entry.is_dir() && name.split(['/', '\\']).all(|part| part.is_empty() || part == ".") => {
                continue;
            }
            _ => return Err(UNSAFE_ARCHIVE.to_string()),
        };
        planned.push((index, relative, entry.is_dir()));
    }
    for (index, relative, is_dir) in planned {
        let to = target.join(&relative);
        if !to.starts_with(target) {
            return Err(UNSAFE_ARCHIVE.to_string());
        }
        if is_dir {
            fs::create_dir_all(&to).map_err(|err| copy_error(&err))?;
            continue;
        }
        if let Some(parent) = to.parent() {
            fs::create_dir_all(parent).map_err(|err| copy_error(&err))?;
        }
        budget.take_file()?;
        let mut entry = archive.by_index(index).map_err(unreadable)?;
        budget.copy(&mut entry, &to)?;
    }
    Ok(())
}

/// The folder inside an unpacked archive that is the extension: the top level, or the one
/// folder at the top level when the archive wraps the extension in a folder.
fn extension_root_in(unpacked: &Path) -> Result<PathBuf, String> {
    if unpacked.join(MANIFEST_FILE).is_file() {
        return Ok(unpacked.to_path_buf());
    }
    let mut folders = Vec::new();
    for entry in fs::read_dir(unpacked).map_err(|err| copy_error(&err))?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        // Folders an archive tool adds on its own.
        if name.starts_with('.') || name == "__MACOSX" {
            continue;
        }
        if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            folders.push(entry.path());
        }
    }
    match folders.as_slice() {
        [only] if only.join(MANIFEST_FILE).is_file() => Ok(only.clone()),
        _ => Err(
            "This archive is not an extension: there is no manifest.json at its top level.".to_string(),
        ),
    }
}

// --- The list -------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct IndexEntry {
    id: String,
    /// Required: an entry that lost it does not switch its extension on.
    enabled: bool,
    /// The id the engine gave it the last time it loaded it. Kept so that the engine can be
    /// held to not running it once it is switched off.
    #[serde(default, rename = "engineId", skip_serializing_if = "Option::is_none")]
    engine_id: Option<String>,
}

#[derive(Debug, Serialize)]
struct IndexFile {
    version: u32,
    extensions: Vec<IndexEntry>,
    /// Engine ids of extensions that were removed: they must not run any more.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    retired: Vec<String>,
}

/// The index as it is found on disk. Both fields must be there: a file without its list is
/// not an empty list, it is a file that lost something.
#[derive(Debug, Deserialize)]
struct StoredIndex {
    version: Option<u32>,
    extensions: Option<Vec<IndexEntry>>,
    #[serde(default)]
    retired: Vec<String>,
}

/// What the store's index says.
#[derive(Debug, Clone, PartialEq, Eq)]
enum IndexState {
    /// A complete index of a version this build understands: the entries, and the engine ids
    /// of extensions that were removed.
    Listed(Vec<IndexEntry>, Vec<String>),
    /// There is no index file: a new store, or one whose index was lost.
    Missing,
}

/// One added extension, as Settings lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionInfo {
    /// Name of its folder; not the id the engine gives it.
    pub id: String,
    pub name: String,
    pub version: String,
    pub description: Option<String>,
    pub enabled: bool,
    pub has_popup: bool,
    pub has_options: bool,
    /// Why it cannot be loaded, when its folder is no longer a valid extension.
    pub problem: Option<String>,
}

fn is_extension_id(id: &str) -> bool {
    id.len() == ID_LEN && id.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn new_id(seed: &str) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let mut hasher = Sha256::new();
    hasher.update(seed.as_bytes());
    hasher.update(nanos.to_le_bytes());
    hasher.update(std::process::id().to_le_bytes());
    hasher.update(COUNTER.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    hasher
        .finalize()
        .iter()
        .take(ID_LEN / 2)
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The added extensions on disk. Every method is plain file work; nothing here touches the
/// engine.
#[derive(Debug, Clone)]
pub struct ExtensionStore {
    dir: PathBuf,
    /// Held while the index is read, changed and written back, so that two of those cannot
    /// undo each other. Shared by every copy of the store.
    writing: std::sync::Arc<std::sync::Mutex<()>>,
}

impl ExtensionStore {
    /// The store of a Browser tab whose root folder is `browser_root`.
    pub fn new(browser_root: &Path) -> Self {
        Self {
            dir: browser_root.join(EXTENSIONS_DIR),
            writing: std::sync::Arc::new(std::sync::Mutex::new(())),
        }
    }

    fn writer(&self) -> std::sync::MutexGuard<'_, ()> {
        self.writing.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Folder that holds the added extensions.
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// Folder of the added extension `id`.
    pub fn folder(&self, id: &str) -> PathBuf {
        self.dir.join(id)
    }

    fn index_path(&self) -> PathBuf {
        self.dir.join(INDEX_FILE)
    }

    /// Read the index. An index that is incomplete or of another version is an error, never
    /// an empty list: everything that deletes folders relies on that.
    fn read_index(&self) -> Result<IndexState, String> {
        let text = match fs::read_to_string(self.index_path()) {
            Ok(text) => text,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(IndexState::Missing),
            Err(err) => return Err(format!("The list of extensions could not be read: {err}")),
        };
        let damaged = || "The list of extensions is damaged and could not be read.".to_string();
        let file: StoredIndex =
            serde_json::from_str(text.trim_start_matches('\u{feff}')).map_err(|_| damaged())?;
        let (Some(version), Some(extensions)) = (file.version, file.extensions) else {
            return Err(damaged());
        };
        if version != INDEX_VERSION {
            return Err(format!(
                "The list of extensions is in a format this version of Iris does not know \
                 (format {version}). The extensions were left as they are."
            ));
        }
        // One entry that is not what Iris writes makes the whole index untrustworthy: left
        // out, it would turn its extension's folder into a leftover to delete.
        let mut seen = HashSet::new();
        if extensions.iter().any(|entry| !is_extension_id(&entry.id) || !seen.insert(entry.id.as_str())) {
            return Err(damaged());
        }
        Ok(IndexState::Listed(extensions, file.retired))
    }

    /// The extension folders found in the store, as entries that are switched off. Used when
    /// there is no index: an index that was lost must not take the extensions with it, and
    /// nothing found this way is loaded before the user switches it on.
    fn found_folders(&self) -> Vec<IndexEntry> {
        let Ok(found) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let mut ids: Vec<String> = found
            .flatten()
            .filter(|entry| entry.file_type().is_ok_and(|kind| kind.is_dir()))
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| is_extension_id(name) && self.folder(name).join(MANIFEST_FILE).is_file())
            .collect();
        ids.sort();
        ids.into_iter().map(|id| IndexEntry { id, enabled: false, engine_id: None }).collect()
    }

    fn load_index(&self) -> Result<Vec<IndexEntry>, String> {
        Ok(match self.read_index()? {
            IndexState::Listed(entries, _) => entries,
            IndexState::Missing => self.found_folders(),
        })
    }

    fn retired(&self) -> Vec<String> {
        match self.read_index() {
            Ok(IndexState::Listed(_, retired)) => retired,
            _ => Vec::new(),
        }
    }

    fn save_index(&self, entries: &[IndexEntry]) -> Result<(), String> {
        self.save_index_with(entries, self.retired())
    }

    /// Remember the ids the engine gave the extensions it loaded. Nothing is written when
    /// nothing changed, and a list that cannot be read is left alone.
    ///
    /// Returns whether every id is on record now. `false` means the caller must go on
    /// remembering them itself.
    pub fn record_engine_ids(&self, loaded: &[browser::LoadedExtension]) -> bool {
        let _writing = self.writer();
        let Ok(IndexState::Listed(mut entries, retired)) = self.read_index() else {
            return false;
        };
        let mut changed = false;
        for entry in &mut entries {
            let folder = self.folder(&entry.id);
            let Some(found) = loaded.iter().find(|extension| extension.dir == folder) else {
                continue;
            };
            if entry.engine_id.as_deref() != Some(found.id.as_str()) {
                entry.engine_id = Some(found.id.clone());
                changed = true;
            }
        }
        !changed || self.save_index_with(&entries, retired).is_ok()
    }

    /// Engine ids that must not run: of extensions that are switched off, and of ones that
    /// were removed. An id that an extension which is switched on also has is not among
    /// them (a copy with the same manifest key that was added after the other was removed).
    #[cfg(test)]
    fn forbidden_engine_ids(&self) -> Result<Vec<String>, String> {
        self.forbidden_engine_ids_with(&[])
    }

    /// The same, also counting engine ids that are known but could not be written into the
    /// index (`known`: what engines loaded in this run of the app). An id of a folder that
    /// is not on the list any more belongs to a removed extension.
    fn forbidden_engine_ids_with(&self, known: &[browser::LoadedExtension]) -> Result<Vec<String>, String> {
        // The pane may still have enabled folders cached from startup. A missing or
        // unreadable list cannot prove which other ids have since been switched off.
        let IndexState::Listed(entries, retired) = self.read_index()? else {
            return Err("The list of extensions is missing. Check Extensions in Settings before retrying.".to_string());
        };
        let known_for = |folder: &Path| {
            known.iter().find(|extension| extension.dir == folder).map(|extension| extension.id.clone())
        };
        let engine_id = |entry: &IndexEntry| {
            entry.engine_id.clone().or_else(|| known_for(&self.folder(&entry.id)))
        };
        let wanted: HashSet<String> =
            entries.iter().filter(|entry| entry.enabled).filter_map(engine_id).collect();
        let listed: HashSet<PathBuf> = entries.iter().map(|entry| self.folder(&entry.id)).collect();
        let mut ids: Vec<String> = entries
            .iter()
            .filter(|entry| !entry.enabled)
            .filter_map(engine_id)
            .chain(retired)
            .chain(
                known
                    .iter()
                    .filter(|extension| !listed.contains(&extension.dir))
                    .map(|extension| extension.id.clone()),
            )
            .filter(|id| !wanted.contains(id))
            .collect();
        ids.sort();
        ids.dedup();
        Ok(ids)
    }

    fn save_index_with(&self, entries: &[IndexEntry], retired: Vec<String>) -> Result<(), String> {
        let failed = |err: io::Error| format!("The list of extensions could not be saved: {err}");
        fs::create_dir_all(&self.dir).map_err(failed)?;
        let file = IndexFile { version: INDEX_VERSION, extensions: entries.to_vec(), retired };
        let text = serde_json::to_string_pretty(&file).map_err(|err| failed(err.into()))?;
        let scratch = self.dir.join(format!("{INDEX_FILE}.tmp"));
        fs::write(&scratch, text).map_err(failed)?;
        fs::rename(&scratch, self.index_path()).map_err(failed)
    }

    fn describe(&self, entry: &IndexEntry) -> ExtensionInfo {
        match read_manifest(&self.folder(&entry.id)) {
            Ok(manifest) => ExtensionInfo {
                id: entry.id.clone(),
                name: manifest.name,
                version: manifest.version,
                description: manifest.description,
                enabled: entry.enabled,
                has_popup: manifest.popup.is_some(),
                has_options: manifest.options.is_some(),
                problem: None,
            },
            Err(_) => ExtensionInfo {
                id: entry.id.clone(),
                name: "Damaged extension".to_string(),
                version: String::new(),
                description: None,
                enabled: entry.enabled,
                has_popup: false,
                has_options: false,
                problem: Some(
                    "Its folder is no longer a valid extension. Remove it and add it again.".to_string(),
                ),
            },
        }
    }

    /// The added extensions, in the order they were added.
    pub fn list(&self) -> Result<Vec<ExtensionInfo>, String> {
        Ok(self.load_index()?.iter().map(|entry| self.describe(entry)).collect())
    }

    /// The manifest of the added extension `id`, when it is switched on.
    fn enabled_manifest(&self, id: &str) -> Result<ManifestInfo, String> {
        let entries = self.load_index()?;
        let entry = entries
            .iter()
            .find(|entry| entry.id == id)
            .ok_or_else(|| "That extension is not added any more.".to_string())?;
        if !entry.enabled {
            return Err("That extension is switched off.".to_string());
        }
        read_manifest(&self.folder(id))
    }

    /// The folders the engine loads: every extension that is switched on and still valid.
    pub fn enabled_dirs(&self) -> Vec<PathBuf> {
        self.load_index()
            .unwrap_or_default()
            .iter()
            .filter(|entry| entry.enabled)
            .map(|entry| self.folder(&entry.id))
            .filter(|folder| read_manifest(folder).is_ok())
            .collect()
    }

    fn staging(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{STAGING_PREFIX}{id}"))
    }

    /// Keep the checked extension in `root` (inside the staging folder of `id`) as `id`.
    fn keep(&self, id: &str, root: &Path) -> Result<ExtensionInfo, String> {
        let _writing = self.writer();
        let manifest = read_manifest(root)?;
        let mut entries = self.load_index()?;
        // The engine knows an extension with a key by that key, wherever it is loaded from:
        // of two folders with the same key it keeps one, and both would open its pages.
        if let Some(identity) = &manifest.identity {
            let twin = entries.iter().find_map(|entry| {
                read_manifest(&self.folder(&entry.id))
                    .ok()
                    .filter(|other| other.identity.as_ref() == Some(identity))
            });
            if let Some(twin) = twin {
                return Err(format!(
                    "This extension is already added as \u{201c}{}\u{201d} (version {}). Remove that one \
                     first to add this copy.",
                    twin.name, twin.version
                ));
            }
        }
        let folder = self.folder(id);
        fs::rename(root, &folder).map_err(|err| copy_error(&err))?;
        let entry = IndexEntry { id: id.to_string(), enabled: true, engine_id: None };
        entries.push(entry.clone());
        if let Err(err) = self.save_index(&entries) {
            let _ = fs::remove_dir_all(&folder);
            return Err(err);
        }
        Ok(self.describe(&entry))
    }

    /// Run `fill` on a new staging folder and keep what it leaves there as a new extension.
    /// The staging folder is gone afterwards, whatever happened.
    fn add_with(
        &self,
        seed: &str,
        fill: impl FnOnce(&Path) -> Result<PathBuf, String>,
    ) -> Result<ExtensionInfo, String> {
        // A damaged list is reported before anything is copied.
        self.load_index()?;
        let id = new_id(seed);
        let staging = self.staging(&id);
        fs::create_dir_all(&staging).map_err(|err| copy_error(&err))?;
        let added = fill(&staging).and_then(|root| self.keep(&id, &root));
        let _ = fs::remove_dir_all(&staging);
        added
    }

    /// Add the unpacked extension in the folder `source`. The folder is copied; the original
    /// is not used again.
    pub fn add_folder(&self, source: &Path) -> Result<ExtensionInfo, String> {
        if !source.is_dir() {
            return Err("That folder does not exist.".to_string());
        }
        // Checked before copying: a wrong folder is refused without copying it.
        read_manifest(source)?;
        if let (Ok(inside), Ok(own)) = (fs::canonicalize(source), fs::canonicalize(&self.dir)) {
            if inside.starts_with(&own) {
                return Err("That folder already belongs to the Browser tab. Choose the extension's own folder.".to_string());
            }
        }
        self.add_with(&source.to_string_lossy(), |staging| {
            copy_tree(source, staging, &mut Budget::new())?;
            Ok(staging.to_path_buf())
        })
    }

    /// Add the extension packed in the `.zip` file `source`.
    pub fn add_zip(&self, source: &Path) -> Result<ExtensionInfo, String> {
        let file = fs::File::open(source)
            .map_err(|err| format!("The archive could not be opened: {err}"))?;
        let mut archive = zip::ZipArchive::new(io::BufReader::new(file))
            .map_err(|_| "This file is not a .zip archive.".to_string())?;
        self.add_with(&source.to_string_lossy(), |staging| {
            extract_archive(&mut archive, staging, &mut Budget::new())?;
            extension_root_in(staging)
        })
    }

    /// Switch an extension on or off. Returns whether anything changed.
    pub fn set_enabled(&self, id: &str, enabled: bool) -> Result<bool, String> {
        let _writing = self.writer();
        let mut entries = self.load_index()?;
        let entry = entries
            .iter_mut()
            .find(|entry| entry.id == id)
            .ok_or_else(|| "That extension is not added any more.".to_string())?;
        if entry.enabled == enabled {
            return Ok(false);
        }
        entry.enabled = enabled;
        self.save_index(&entries)?;
        Ok(true)
    }

    /// Take an extension off the list. Its folder stays until [`Self::delete_folder`]: an
    /// engine that is still running has its files open.
    pub fn forget(&self, id: &str) -> Result<ExtensionInfo, String> {
        let _writing = self.writer();
        let mut entries = self.load_index()?;
        let position = entries
            .iter()
            .position(|entry| entry.id == id)
            .ok_or_else(|| "That extension is not added any more.".to_string())?;
        let info = self.describe(&entries[position]);
        let removed = entries.remove(position);
        // The engine may still have it in its profile: its id stays known as one that must
        // not run.
        let mut retired = self.retired();
        if let Some(engine_id) = removed.engine_id {
            if !retired.contains(&engine_id) {
                retired.push(engine_id);
            }
        }
        self.save_index_with(&entries, retired)?;
        Ok(info)
    }

    /// Delete the folder of an extension that is off the list. Returns whether it is gone.
    pub fn delete_folder(&self, id: &str) -> bool {
        if !is_extension_id(id) {
            return false;
        }
        let folder = self.folder(id);
        match fs::remove_dir_all(&folder) {
            Ok(()) => true,
            Err(err) => err.kind() == io::ErrorKind::NotFound || !folder.exists(),
        }
    }

    /// Delete what an interrupted add or a removal that could not finish left behind: staging
    /// folders, and extension folders that are not on the list. Only run while no engine is
    /// running, and never when the list itself cannot be read.
    ///
    /// An extension folder is deleted only against a complete index of a known version that
    /// does not name it. Without an index file nothing says which folders are wanted, so
    /// they all stay (and are listed, switched off): the copy here may be the only one.
    pub fn sweep(&self) {
        let Ok(state) = self.read_index() else {
            return;
        };
        let Ok(found) = fs::read_dir(&self.dir) else {
            return;
        };
        let known: Option<HashSet<String>> = match state {
            IndexState::Listed(entries, _) => Some(entries.into_iter().map(|entry| entry.id).collect()),
            IndexState::Missing => None,
        };
        for entry in found.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
            let unlisted = known
                .as_ref()
                .is_some_and(|known| is_extension_id(&name) && !known.contains(&name));
            let leftover = name.starts_with(STAGING_PREFIX) || unlisted;
            if is_dir && leftover {
                let _ = fs::remove_dir_all(entry.path());
            }
        }
    }
}

// --- The restart rule -----------------------------------------------------------------------

/// What the engine is started with for a set of extension folders. With none, extension
/// support stays off: no extension process, no service worker.
pub fn engine_options_for(enabled_dirs: Vec<PathBuf>) -> EngineOptions {
    EngineOptions {
        extensions_enabled: !enabled_dirs.is_empty(),
        extension_dirs: enabled_dirs,
    }
}

/// What a change of the list means for the pane.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PaneEffect {
    /// The engine already runs with exactly these extensions.
    Unchanged,
    /// The webview is closed and created again. `support_changes` says that extension
    /// support itself goes on or off (the first extension, or the last one), which no running
    /// engine can do.
    Restart { support_changes: bool },
}

/// Compare what the engine was started with to what the list now asks for.
pub fn pane_effect(before: &EngineOptions, after: &EngineOptions) -> PaneEffect {
    let folders = |options: &EngineOptions| -> HashSet<PathBuf> {
        if options.extensions_enabled {
            options.extension_dirs.iter().cloned().collect()
        } else {
            HashSet::new()
        }
    };
    let support_changes = before.extensions_enabled != after.extensions_enabled;
    if !support_changes && folders(before) == folders(after) {
        PaneEffect::Unchanged
    } else {
        PaneEffect::Restart { support_changes }
    }
}

/// Whether the page at `url` can still be shown once the engine runs with `after`. A page of
/// an extension that will not be loaded any more cannot: its address leads nowhere.
pub fn page_survives(url: &Url, loaded: &[browser::LoadedExtension], after: &EngineOptions) -> bool {
    if !matches!(url.scheme(), "chrome-extension" | "extension") {
        return true;
    }
    let host = url.host_str().unwrap_or_default();
    after.extensions_enabled
        && loaded
            .iter()
            .any(|extension| extension.id == host && after.extension_dirs.contains(&extension.dir))
}

// --- Commands (main window only) ------------------------------------------------------------

/// Managed state: the store, and a lock so two changes never interleave.
pub struct BrowserExtensions {
    store: ExtensionStore,
    changes: tokio::sync::Mutex<()>,
    /// Extensions the engine refused the last time it was seen starting, by folder name.
    /// Kept for this run of the app only.
    refused: std::sync::Mutex<HashSet<String>>,
    /// Every extension an engine loaded in this run, with the id it was given. Filled when
    /// a load finishes, whoever reads it or not, and kept here as well as in the index: an
    /// id that could not be written there must still count once its extension is switched
    /// off or removed.
    known: std::sync::Arc<std::sync::Mutex<Vec<browser::LoadedExtension>>>,
}

impl BrowserExtensions {
    fn known(&self) -> Vec<browser::LoadedExtension> {
        self.known.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone()
    }

    /// Write the engine ids known from this run into the index, before a change needs them.
    fn persist_known(&self) {
        self.store.record_engine_ids(&self.known());
    }
}

/// Keep what an engine loaded: in `known` first, which cannot fail, then in the index.
pub fn remember_loaded(
    store: &ExtensionStore,
    known: &std::sync::Mutex<Vec<browser::LoadedExtension>>,
    loaded: &[browser::LoadedExtension],
) {
    {
        let mut known = known.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        for extension in loaded {
            known.retain(|kept| kept.dir != extension.dir);
            known.push(extension.clone());
        }
    }
    store.record_engine_ids(loaded);
}

/// The engine ids that must not run in an engine that starts now: from the index as it is
/// now and from what engines loaded in this run.
pub fn forbidden_at_start(
    store: &ExtensionStore,
    known: &std::sync::Mutex<Vec<browser::LoadedExtension>>,
) -> Result<Vec<String>, String> {
    let known = known.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).clone();
    store.forbidden_engine_ids_with(&known)
}

/// Read the list at startup: clear leftovers and tell the pane what to load the first time
/// it is shown. Called once, before any engine exists.
pub fn init(app: &AppHandle) {
    let Ok(root) = browser::browser_root(app) else {
        return;
    };
    let store = ExtensionStore::new(&root);
    store.sweep();
    let _ = browser::set_engine_options(app, engine_options_for(store.enabled_dirs()));
    // The id the engine gives an extension is kept the moment the engine says so: before
    // it has answered for the others, and with Settings never asking for it.
    let known = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let (listening_store, listening_known) = (store.clone(), std::sync::Arc::clone(&known));
    let _ = browser::set_extension_loaded_listener(app, move |loaded| {
        remember_loaded(&listening_store, &listening_known, std::slice::from_ref(loaded));
    });
    // Which ids must not run is asked by every engine as it starts, not handed over when a
    // change is made: the engine before it may be given an id after the change was saved.
    let (asked_store, asked_known) = (store.clone(), std::sync::Arc::clone(&known));
    let _ = browser::set_forbidden_extension_source(app, move || forbidden_at_start(&asked_store, &asked_known));
    app.manage(BrowserExtensions {
        store,
        changes: tokio::sync::Mutex::new(()),
        refused: std::sync::Mutex::new(HashSet::new()),
        known,
    });
}

fn extensions(app: &AppHandle) -> Result<tauri::State<'_, BrowserExtensions>, String> {
    app.try_state::<BrowserExtensions>()
        .ok_or_else(|| "Extensions are not available in this build.".to_string())
}

/// What happened to the pane after a change of the list.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum PaneOutcome {
    /// Nothing the engine loads changed.
    Unchanged,
    /// The page was closed and opened again with the new set of extensions.
    Reloaded,
    /// No page is open; the change applies the next time the Browser tab is shown.
    NextOpen,
    /// The change is saved, but the page could not be started again.
    Failed,
}

/// The list after a change, and what the change did.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionChange {
    pub extensions: Vec<ExtensionInfo>,
    pub pane: PaneOutcome,
    /// The extension the change was about.
    pub subject: Option<ExtensionInfo>,
    /// Names of extensions that are switched on but that the engine refused to load.
    pub not_loaded: Vec<String>,
    /// Set after a removal whose folder could not be deleted yet.
    pub folder_left: bool,
    /// Why the page could not be started again, when `pane` is `failed`.
    pub pane_error: Option<String>,
    /// An engine is running and has not answered for every extension: `not_loaded` and the
    /// list say nothing yet about what it refused. This is the engine's state when the
    /// change answers, whatever the change did to the pane: a change that leaves the engine
    /// alone (removing an extension that is switched off) does not end a load that is out.
    pub load_unconfirmed: bool,
}

/// What [`apply`] did to the pane.
struct Applied {
    pane: PaneOutcome,
    error: Option<String>,
    /// The finished load result of the engine the change started, when it had one as the
    /// restart returned. Kept because the engine can be closed before the change answers,
    /// and closing it takes its result away.
    seen: Option<browser::ExtensionLoad>,
}

impl Applied {
    fn quiet(pane: PaneOutcome) -> Self {
        Self { pane, error: None, seen: None }
    }
}

/// The load result an answer is built from. The result of the engine that runs as the
/// answer is made is the current one and is used when it is there. Without an engine (it
/// was closed in the meantime, which takes its result away) it is the result the change saw
/// when its restart returned. An engine that runs and has not answered yet has no result at
/// all: what an earlier engine did says nothing about it, so the earlier result is not put
/// in its place and the load counts as pending.
pub fn latest_load(
    engine_running: bool,
    now: Option<browser::ExtensionLoad>,
    seen_after_restart: Option<browser::ExtensionLoad>,
) -> Option<browser::ExtensionLoad> {
    match (now, engine_running) {
        (Some(now), _) => Some(now),
        (None, true) => None,
        (None, false) => seen_after_restart,
    }
}

/// The list for Settings, with whether the engine's word on it is still out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionList {
    pub extensions: Vec<ExtensionInfo>,
    /// An engine is running and has not answered for every extension yet: an extension
    /// without a problem is not known to have loaded. Over once that engine has answered
    /// or is closed.
    pub load_pending: bool,
}

/// Whether the engine's answer about the extensions is still out: one is running and has
/// no finished load result. Asked on every read of the list, so the warning is neither lost
/// when Settings is closed nor kept after the engine answered or was closed.
pub fn load_is_pending(engine_running: bool, load_finished: bool) -> bool {
    engine_running && !load_finished
}

/// Everything an answer says about the engine, taken from one look at it: the rows, the
/// extensions it refused, and whether its answer is still out. Taken apart at different
/// moments these can contradict each other (a row marked as refused under a message that
/// names no refusal), because the engine may answer in between.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineView {
    pub extensions: Vec<ExtensionInfo>,
    /// Names of the extensions that are switched on and that this engine refused.
    pub refused_now: Vec<String>,
    pub load_pending: bool,
}

/// Build the [`EngineView`] from one reading of the engine: whether one runs, and its
/// finished load result if it has one (`now`). A change adds the result it saw when its
/// restart returned; see [`latest_load`] for when that one is used. Whether the load is
/// pending is decided by the running engine's own result alone.
pub fn engine_view(
    store: &ExtensionStore,
    refused: &mut HashSet<String>,
    engine_running: bool,
    now: Option<browser::ExtensionLoad>,
    seen_after_restart: Option<browser::ExtensionLoad>,
) -> Result<EngineView, String> {
    let load_pending = load_is_pending(engine_running, now.is_some());
    let load = latest_load(engine_running, now, seen_after_restart);
    let missing: HashSet<String> = record_load(refused, load)
        .iter()
        .filter_map(|dir| dir.file_name().map(|name| name.to_string_lossy().to_string()))
        .collect();
    let extensions = mark_refused(store.list()?, refused);
    let refused_now = extensions
        .iter()
        .filter(|extension| extension.enabled && missing.contains(&extension.id))
        .map(|extension| extension.name.clone())
        .collect();
    Ok(EngineView { extensions, refused_now, load_pending })
}

/// The [`EngineView`] of this moment. A command takes it once, as the last thing it does;
/// a change passes the result it saw when its restart returned (see [`latest_load`]).
fn view_now(
    app: &AppHandle,
    state: &BrowserExtensions,
    seen_after_restart: Option<browser::ExtensionLoad>,
) -> Result<EngineView, String> {
    let engine_running = app.get_webview(browser::PANE_LABEL).is_some();
    let now = browser::extension_load(app).ok().flatten();
    if let Some(load) = &now {
        state.store.record_engine_ids(&load.loaded);
    }
    // With no engine running, what the last one that answered made of the extensions still
    // holds, also when nothing read it before that engine was closed.
    let earlier =
        seen_after_restart.or_else(|| browser::last_extension_load(app).ok().flatten());
    let mut refused = state.refused.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    engine_view(&state.store, &mut refused, engine_running, now, earlier)
}

/// The refusals a change names in its message: those of the engine it started. A change
/// that left the engine alone says nothing new about it; the rows still show them.
fn named_refusals(pane: &PaneOutcome, view: &EngineView) -> Vec<String> {
    if matches!(pane, PaneOutcome::Reloaded) { view.refused_now.clone() } else { Vec::new() }
}


/// The folders the engine loaded, each with the id the engine gave it. An id that more than
/// one folder was given names one installation only, and nothing says which folder it is, so
/// none of those folders counts as loaded.
pub fn usable_engine_ids(loaded: Vec<browser::LoadedExtension>) -> HashMap<PathBuf, String> {
    let mut claims: HashMap<String, usize> = HashMap::new();
    for extension in &loaded {
        *claims.entry(extension.id.clone()).or_default() += 1;
    }
    loaded
        .into_iter()
        .filter(|extension| claims.get(&extension.id) == Some(&1))
        .map(|extension| (extension.dir, extension.id))
        .collect()
}

/// Said in Settings for an extension the engine refused the last time it was asked.
const REFUSED_BY_ENGINE: &str = "The browser engine did not load this extension the last time \
    the Browser tab started. It may not be supported.";

/// Mark the extensions the engine is known to have refused.
pub fn mark_refused(mut extensions: Vec<ExtensionInfo>, refused: &HashSet<String>) -> Vec<ExtensionInfo> {
    for extension in &mut extensions {
        if extension.enabled && extension.problem.is_none() && refused.contains(&extension.id) {
            extension.problem = Some(REFUSED_BY_ENGINE.to_string());
        }
    }
    extensions
}

/// Bring the pane in line with the list, restarting it when what it loads changed. The list
/// is already saved when this runs, so it never fails: what went wrong is part of the answer.
async fn apply(app: &AppHandle, state: &BrowserExtensions) -> Applied {
    let after = engine_options_for(state.store.enabled_dirs());
    let before = match browser::engine_options(app) {
        Ok(before) => before,
        Err(err) => return Applied { error: Some(err), ..Applied::quiet(PaneOutcome::Failed) },
    };
    if pane_effect(&before, &after) == PaneEffect::Unchanged {
        return Applied::quiet(PaneOutcome::Unchanged);
    }
    leave_page_of_unloaded_extension(app, &after).await;
    // The engine about to start must not run what was just switched off or removed.
    let restarted = browser::restart(app, after.clone()).await;
    // Whatever the pane was doing (open, closed, or briefly running hidden for another task
    // that has ended by now), it must not remember a page of an extension that is gone.
    forget_page_of_unloaded_extension(app, &after);
    let (pane, error) =
        outcome_of_restart(app.get_webview(browser::PANE_LABEL).is_some(), restarted);
    // What this engine refused is remembered at once, and its result is carried along: the
    // engine may be closed before the change answers.
    let seen = browser::extension_load(app).ok().flatten();
    if let Some(load) = &seen {
        state.store.record_engine_ids(&load.loaded);
    }
    {
        let mut refused = state.refused.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        record_load(&mut refused, seen.clone());
    }
    Applied { pane, error, seen }
}

/// What a restart did, from what is there once it has returned. Whether a page existed
/// before it says nothing: the Browser tab may have opened its page while the restart was
/// waiting its turn, and the restart then closed that page.
///
/// A restart of a closed pane only stores the options and succeeds, so an error with no page
/// left always means a page was lost. An error with a page there is about extensions the
/// engine refused, which is reported separately.
pub fn outcome_of_restart(
    page_exists: bool,
    restarted: Result<(), String>,
) -> (PaneOutcome, Option<String>) {
    match (page_exists, restarted) {
        (true, _) => (PaneOutcome::Reloaded, None),
        (false, Ok(())) => (PaneOutcome::NextOpen, None),
        (false, Err(err)) => (PaneOutcome::Failed, Some(err)),
    }
}

/// The pane comes back from a restart on the page it was showing. When that is a page of an
/// extension the engine will not load any more, send it to the blank page first, so the tab
/// shows its start screen and not a dead address.
async fn leave_page_of_unloaded_extension(app: &AppHandle, after: &EngineOptions) {
    let Some(webview) = app.get_webview(browser::PANE_LABEL) else {
        return;
    };
    let Ok(current) = webview.url() else {
        return;
    };
    let loaded = browser::loaded_extensions(app).unwrap_or_default();
    if page_survives(&current, &loaded, after) {
        return;
    }
    let Ok(blank) = Url::parse(browser::BLANK_URL) else {
        return;
    };
    // Twice: the engine still reports the old address while the first navigation starts,
    // and the pane remembers what the engine reports. The second one starts from the blank
    // page, so the blank page is what is remembered.
    for _ in 0..2 {
        if !matches!(browser::navigate(app, blank.clone()), Ok(true)) {
            return;
        }
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(50)).await;
            if webview.url().is_ok_and(|url| url == blank) {
                break;
            }
        }
    }
}

/// The same for a pane that is closed: it remembers the address it was on and opens there
/// the next time the Browser tab is shown. No engine runs, so nothing says which extension
/// an extension page belongs to; any remembered extension page is dropped when what is
/// loaded changes, and the tab opens on its start screen.
fn forget_page_of_unloaded_extension(app: &AppHandle, after: &EngineOptions) {
    let Ok(Some(remembered)) = browser::remembered_address(app) else {
        return;
    };
    let loaded = browser::loaded_extensions(app).unwrap_or_default();
    if remembered.as_str() == browser::BLANK_URL || page_survives(&remembered, &loaded, after) {
        return;
    }
    if let Ok(blank) = Url::parse(browser::BLANK_URL) {
        // With no pane open this only replaces the remembered address.
        let _ = browser::navigate(app, blank);
    }
}

/// Bring what is remembered about refused extensions up to date with a finished load of the
/// engine, and return the folders it refused. `load` is `None` while no engine runs or one
/// is still loading; what is remembered then stays as it is.
pub fn record_load(
    refused: &mut HashSet<String>,
    load: Option<browser::ExtensionLoad>,
) -> Vec<PathBuf> {
    let Some(load) = load else {
        return Vec::new();
    };
    let loaded = usable_engine_ids(load.loaded);
    let mut missing = Vec::new();
    for dir in load.asked {
        let Some(id) = dir.file_name().map(|name| name.to_string_lossy().to_string()) else {
            continue;
        };
        if loaded.contains_key(&dir) {
            refused.remove(&id);
        } else {
            refused.insert(id);
            missing.push(dir);
        }
    }
    missing
}

/// Look at what the running engine loaded and remember which extensions it refused. Does
/// nothing until the engine has answered for every extension.
fn observe_engine(app: &AppHandle, state: &BrowserExtensions) {
    let load = browser::extension_load(app).ok().flatten();
    let mut refused = state.refused.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    record_load(&mut refused, load);
}

fn forget_refusal(state: &BrowserExtensions, id: &str) {
    state.refused.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(id);
}

/// Run file work off the async runtime's threads.
async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tokio::task::spawn_blocking(work)
        .await
        .map_err(|_| "The extension could not be processed.".to_string())?
}

#[tauri::command]
pub async fn browser_extensions_list(app: AppHandle) -> Result<ExtensionList, String> {
    let state = extensions(&app)?;
    let _guard = state.changes.lock().await;
    // The engine is asked each time, so a refusal that happened when the Browser tab was
    // opened is on the list the next time Settings reads it, whatever was opened since.
    let view = view_now(&app, &state, None)?;
    Ok(ExtensionList { extensions: view.extensions, load_pending: view.load_pending })
}

/// Where an extension is added from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AddSource {
    /// An unpacked extension: a folder with `manifest.json` at its top.
    Folder,
    /// A `.zip` archive of such a folder.
    Zip,
}

/// Ask for the folder or archive with the system's own dialog. The path never passes through
/// the interface.
async fn pick_source(app: &AppHandle, source: AddSource) -> Option<PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let mut dialog = app.dialog().file();
    if let Some(window) = app.get_window(browser::MAIN_LABEL) {
        dialog = dialog.set_parent(&window);
    }
    let answer = move |picked: Option<tauri_plugin_dialog::FilePath>| {
        let _ = tx.send(picked);
    };
    match source {
        AddSource::Folder => dialog
            .set_title("Choose the folder of an unpacked extension")
            .pick_folder(answer),
        AddSource::Zip => dialog
            .set_title("Choose the .zip file of an extension")
            .add_filter("Zip archive", &["zip"])
            .pick_file(answer),
    }
    rx.await.ok().flatten().and_then(|picked| picked.into_path().ok())
}

/// **Add extension**: ask for a folder or a `.zip`, copy the extension in, and restart the
/// pane so the engine loads it. `None` when the dialog was cancelled.
#[tauri::command]
pub async fn browser_extensions_add(
    app: AppHandle,
    source: AddSource,
) -> Result<Option<ExtensionChange>, String> {
    if let Some(reason) = browser::unavailable_reason() {
        return Err(reason);
    }
    let state = extensions(&app)?;
    let Some(path) = pick_source(&app, source).await else {
        return Ok(None);
    };
    let _guard = state.changes.lock().await;
    state.persist_known();
    let store = state.store.clone();
    let added = blocking(move || match source {
        AddSource::Folder => store.add_folder(&path),
        AddSource::Zip => store.add_zip(&path),
    })
    .await?;
    // The extension is on the list from here on, so the answer is the list, whatever
    // happens to the pane.
    let applied = apply(&app, &state).await;
    let view = view_now(&app, &state, applied.seen)?;
    Ok(Some(ExtensionChange {
        not_loaded: named_refusals(&applied.pane, &view),
        extensions: view.extensions,
        pane: applied.pane,
        subject: Some(added),
        folder_left: false,
        pane_error: applied.error,
        load_unconfirmed: view.load_pending,
    }))
}

#[tauri::command]
pub async fn browser_extensions_set_enabled(
    app: AppHandle,
    id: String,
    enabled: bool,
) -> Result<ExtensionChange, String> {
    let state = extensions(&app)?;
    let _guard = state.changes.lock().await;
    // The id the engine gave it must be on record before it is switched off.
    state.persist_known();
    state.store.set_enabled(&id, enabled)?;
    if !enabled {
        forget_refusal(&state, &id);
    }
    let applied = apply(&app, &state).await;
    let view = view_now(&app, &state, applied.seen)?;
    Ok(ExtensionChange {
        subject: view.extensions.iter().find(|extension| extension.id == id).cloned(),
        not_loaded: named_refusals(&applied.pane, &view),
        extensions: view.extensions,
        pane: applied.pane,
        folder_left: false,
        pane_error: applied.error,
        load_unconfirmed: view.load_pending,
    })
}

/// Remove an extension: off the list, out of the engine, and its folder deleted.
#[tauri::command]
pub async fn browser_extensions_remove(app: AppHandle, id: String) -> Result<ExtensionChange, String> {
    let state = extensions(&app)?;
    let _guard = state.changes.lock().await;
    state.persist_known();
    let removed = state.store.forget(&id)?;
    // The engine that has the folder open exits during the restart; only then can the
    // folder be deleted.
    forget_refusal(&state, &id);
    let applied = apply(&app, &state).await;
    let mut deleted = state.store.delete_folder(&id);
    for _ in 0..10 {
        if deleted {
            break;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
        deleted = state.store.delete_folder(&id);
    }
    // Taken after the folder is dealt with: the engine may have answered while that ran,
    // and the message, the rows and the pending note must all say the same.
    let view = view_now(&app, &state, applied.seen)?;
    Ok(ExtensionChange {
        not_loaded: named_refusals(&applied.pane, &view),
        extensions: view.extensions,
        pane: applied.pane,
        subject: Some(removed),
        folder_left: !deleted,
        pane_error: applied.error,
        load_unconfirmed: view.load_pending,
    })
}

/// The pane's extensions menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionMenu {
    pub entries: Vec<ExtensionMenuEntry>,
    /// The engine has not answered for every extension yet: an entry that is not loaded is
    /// still loading, not refused.
    pub load_pending: bool,
}

/// One entry of the pane's extensions menu.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExtensionMenuEntry {
    pub id: String,
    pub name: String,
    pub has_popup: bool,
    pub has_options: bool,
    /// Whether the running engine loaded it; its pages can only be opened when it did.
    pub loaded: bool,
}

/// The menu for a list and the folders the engine loaded: every extension that is switched
/// on, in the order they were added.
pub fn menu_entries(
    store: &ExtensionStore,
    extensions: &[ExtensionInfo],
    loaded_dirs: &HashSet<PathBuf>,
) -> Vec<ExtensionMenuEntry> {
    extensions
        .iter()
        .filter(|extension| extension.enabled)
        .map(|extension| ExtensionMenuEntry {
            id: extension.id.clone(),
            name: extension.name.clone(),
            has_popup: extension.has_popup,
            has_options: extension.has_options,
            loaded: loaded_dirs.contains(&store.folder(&extension.id)),
        })
        .collect()
}

#[tauri::command]
pub async fn browser_extensions_menu(app: AppHandle) -> Result<ExtensionMenu, String> {
    let state = extensions(&app)?;
    let _guard = state.changes.lock().await;
    observe_engine(&app, &state);
    let load_pending = load_is_pending(
        app.get_webview(browser::PANE_LABEL).is_some(),
        browser::extension_load(&app)?.is_some(),
    );
    let loaded: HashSet<PathBuf> = usable_engine_ids(browser::loaded_extensions(&app)?)
        .into_keys()
        .collect();
    Ok(ExtensionMenu {
        entries: menu_entries(&state.store, &state.store.list()?, &loaded),
        load_pending,
    })
}

/// A page of an extension the toolbar it does not have would open.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExtensionPage {
    Popup,
    Options,
}

/// The address of a page of a loaded extension. `engine_id` comes from the engine.
pub fn extension_page_url(engine_id: &str, page: &str) -> Result<Url, String> {
    let valid_id = !engine_id.is_empty() && engine_id.bytes().all(|b| b.is_ascii_lowercase());
    let page = extension_page_path(page);
    match (valid_id, page) {
        (true, Some(page)) => Url::parse(&format!("chrome-extension://{engine_id}/{page}"))
            .map_err(|_| "That page of the extension could not be opened.".to_string()),
        _ => Err("That page of the extension could not be opened.".to_string()),
    }
}

/// Open an extension's pop-up or options page in the pane, as a page.
#[tauri::command]
pub async fn browser_extensions_open(
    app: AppHandle,
    id: String,
    page: ExtensionPage,
) -> Result<(), String> {
    let state = extensions(&app)?;
    let _guard = state.changes.lock().await;
    let manifest = state.store.enabled_manifest(&id)?;
    let path = match page {
        ExtensionPage::Popup => manifest.popup,
        ExtensionPage::Options => manifest.options,
    }
    .ok_or_else(|| "This extension has no such page.".to_string())?;
    let folder = state.store.folder(&id);
    let engine_id = usable_engine_ids(browser::loaded_extensions(&app)?)
        .remove(&folder)
        .ok_or_else(|| {
            "The browser engine did not load this extension, so its pages cannot be opened.".to_string()
        })?;
    if browser::navigate(&app, extension_page_url(&engine_id, &path)?)? {
        Ok(())
    } else {
        Err("The Browser tab is not open.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    const MANIFEST: &str = r#"{
        "manifest_version": 3,
        "name": "Demo Notes",
        "version": "1.4.2",
        "description": "Keeps notes beside a page.",
        "action": { "default_popup": "popup/index.html" },
        "options_ui": { "page": "options.html" }
    }"#;

    fn no_messages(_: &str) -> Option<String> {
        None
    }

    /// An unpacked extension with a pop-up and an options page.
    fn demo_extension(dir: &Path) {
        fs::create_dir_all(dir.join("popup")).unwrap();
        fs::write(dir.join(MANIFEST_FILE), MANIFEST).unwrap();
        fs::write(dir.join("popup/index.html"), "<p>pop-up</p>").unwrap();
        fs::write(dir.join("options.html"), "<p>options</p>").unwrap();
        fs::write(dir.join("background.js"), "// worker").unwrap();
    }

    fn zip_of(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut writer = zip::ZipWriter::new(io::Cursor::new(Vec::new()));
        for (name, body) in entries {
            if name.ends_with('/') {
                writer.add_directory(*name, SimpleFileOptions::default()).unwrap();
            } else {
                writer.start_file(*name, SimpleFileOptions::default()).unwrap();
                writer.write_all(body.as_bytes()).unwrap();
            }
        }
        writer.finish().unwrap().into_inner()
    }

    fn write_zip(path: &Path, entries: &[(&str, &str)]) {
        fs::write(path, zip_of(entries)).unwrap();
    }

    /// Everything below `dir`, as paths relative to it.
    fn files_below(dir: &Path) -> Vec<String> {
        fn walk(dir: &Path, base: &Path, found: &mut Vec<String>) {
            for entry in fs::read_dir(dir).unwrap().flatten() {
                let path = entry.path();
                if path.is_dir() {
                    walk(&path, base, found);
                } else {
                    found.push(path.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/"));
                }
            }
        }
        let mut found = Vec::new();
        if dir.exists() {
            walk(dir, dir, &mut found);
        }
        found.sort();
        found
    }

    // --- manifest ---

    #[test]
    fn a_manifest_gives_name_version_and_pages() {
        let info = parse_manifest(MANIFEST, no_messages).unwrap();
        assert_eq!(info.name, "Demo Notes");
        assert_eq!(info.version, "1.4.2");
        assert_eq!(info.description.as_deref(), Some("Keeps notes beside a page."));
        assert_eq!(info.popup.as_deref(), Some("popup/index.html"));
        assert_eq!(info.options.as_deref(), Some("options.html"));
    }

    #[test]
    fn older_manifests_name_their_pages_differently() {
        let info = parse_manifest(
            r#"{ "manifest_version": 2, "name": "Old", "version": "2",
                 "browser_action": { "default_popup": "/popup.html?from=button" },
                 "options_page": "settings/index.html#general" }"#,
            no_messages,
        )
        .unwrap();
        assert_eq!(info.popup.as_deref(), Some("popup.html?from=button"));
        assert_eq!(info.options.as_deref(), Some("settings/index.html#general"));
        let minimal =
            parse_manifest(r#"{ "manifest_version": 3, "name": "Bare", "version": "0.1" }"#, no_messages)
                .unwrap();
        assert_eq!((minimal.popup, minimal.options, minimal.description), (None, None, None));
        assert_eq!(minimal.identity, None);
    }

    #[test]
    fn relative_page_paths_are_resolved_inside_the_extension() {
        let info = parse_manifest(
            r#"{ "manifest_version": 3, "name": "Dots", "version": "1",
                 "action": { "default_popup": "./popup.html" },
                 "options_ui": { "page": "./options.html" } }"#,
            no_messages,
        )
        .unwrap();
        assert_eq!(info.popup.as_deref(), Some("popup.html"));
        assert_eq!(info.options.as_deref(), Some("options.html"));

        // The files are found, so both pages are offered, and they open at the resolved address.
        let temp = tempfile::tempdir().unwrap();
        fs::write(
            temp.path().join(MANIFEST_FILE),
            r#"{ "manifest_version": 2, "name": "Dots", "version": "1",
                 "browser_action": { "default_popup": "./ui/../popup.html?from=button" },
                 "options_page": "./settings/./index.html#general" }"#,
        )
        .unwrap();
        fs::create_dir_all(temp.path().join("settings")).unwrap();
        fs::write(temp.path().join("popup.html"), "pop-up").unwrap();
        fs::write(temp.path().join("settings/index.html"), "options").unwrap();
        let read = read_manifest(temp.path()).unwrap();
        assert_eq!(read.popup.as_deref(), Some("popup.html?from=button"));
        assert_eq!(read.options.as_deref(), Some("settings/index.html#general"));
        assert_eq!(
            extension_page_url("abcdefghijklmnop", "./popup.html").unwrap().as_str(),
            "chrome-extension://abcdefghijklmnop/popup.html"
        );
    }

    #[test]
    fn a_declared_page_that_is_not_text_makes_the_manifest_invalid() {
        let with = |fields: &str| {
            format!(r#"{{ "manifest_version": 3, "name": "A", "version": "1", {fields} }}"#)
        };
        for (fields, reason) in [
            (r#""action": { "default_popup": 42 }"#, "\"action.default_popup\" in its manifest.json is not text"),
            (r#""action": { "default_popup": null }"#, "action.default_popup"),
            (r#""browser_action": { "default_popup": ["popup.html"] }"#, "browser_action.default_popup"),
            (r#""page_action": { "default_popup": true }"#, "page_action.default_popup"),
            (r#""options_ui": { "page": {} }"#, "options_ui.page"),
            (r#""options_page": 7"#, "\"options_page\" in its manifest.json is not text"),
            (r#""action": "popup.html""#, "\"action\" in its manifest.json is not an object"),
            (r#""options_ui": []"#, "\"options_ui\" in its manifest.json is not an object"),
            // A malformed page is an error also where another declaration would be used.
            (
                r#""action": { "default_popup": "popup.html" }, "browser_action": { "default_popup": 1 }"#,
                "browser_action.default_popup",
            ),
        ] {
            let err = parse_manifest(&with(fields), no_messages).unwrap_err();
            assert!(err.contains(reason), "{fields} gave {err}");
        }
        // An action without a pop-up, and an empty pop-up, are simply no pop-up.
        assert_eq!(parse_manifest(&with(r#""action": {}"#), no_messages).unwrap().popup, None);
        assert_eq!(
            parse_manifest(&with(r#""action": { "default_popup": "" }"#), no_messages).unwrap().popup,
            None
        );

        // Such an extension is refused before anything is kept.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join(MANIFEST_FILE), with(r#""action": { "default_popup": 42 }"#)).unwrap();
        let store = ExtensionStore::new(root.path());
        assert!(store.add_folder(source.path()).unwrap_err().contains("action.default_popup"));
        assert!(store.list().unwrap().is_empty());
    }

    /// A manifest with a public key, as an extension has that keeps its id wherever it is
    /// loaded from. The key is invented.
    fn keyed_manifest(version: &str, popup: &str) -> String {
        format!(
            r#"{{ "manifest_version": 3, "name": "Keyed", "version": "{version}",
                 "key": "ZGVtby1wdWJsaWMta2V5LWZvci10ZXN0cw==",
                 "action": {{ "default_popup": "{popup}" }} }}"#
        )
    }

    #[test]
    fn a_manifest_key_gives_the_id_the_engine_uses() {
        // SHA-256 of the three bytes "abc" starts ba 78 16 bf ...; each hex digit becomes a letter.
        assert_eq!(
            identity_from_key("YWJj").as_deref(),
            Some("lkhibglpipabmpokebebeanofnkocccd")
        );
        // Line breaks inside the key do not change it.
        assert_eq!(identity_from_key("YW\n Jj"), identity_from_key("YWJj"));
        assert_eq!(identity_from_key("not base64 !"), None);
        assert_eq!(identity_from_key(""), None);

        let info = parse_manifest(&keyed_manifest("1.0", "popup.html"), no_messages).unwrap();
        assert_eq!(info.identity, identity_from_key("ZGVtby1wdWJsaWMta2V5LWZvci10ZXN0cw=="));
        for bad in [r#""key": 5"#, r#""key": "%%%""#] {
            let text = format!(r#"{{ "manifest_version": 3, "name": "A", "version": "1", {bad} }}"#);
            assert!(parse_manifest(&text, no_messages).unwrap_err().contains("not a valid public key"));
        }
    }

    #[test]
    fn a_second_copy_of_an_extension_with_the_same_key_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let store = ExtensionStore::new(root.path());
        let first = tempfile::tempdir().unwrap();
        fs::write(first.path().join(MANIFEST_FILE), keyed_manifest("1.0", "first.html")).unwrap();
        fs::write(first.path().join("first.html"), "first pop-up").unwrap();
        let second = tempfile::tempdir().unwrap();
        fs::write(second.path().join(MANIFEST_FILE), keyed_manifest("2.0", "second.html")).unwrap();
        fs::write(second.path().join("second.html"), "second pop-up").unwrap();

        let kept = store.add_folder(first.path()).unwrap();
        let err = store.add_folder(second.path()).unwrap_err();
        assert!(err.contains("already added as \u{201c}Keyed\u{201d} (version 1.0)"), "{err}");
        // Nothing of the second copy is kept, and the first one still opens its own pop-up.
        assert_eq!(store.list().unwrap(), vec![kept.clone()]);
        assert_eq!(read_manifest(&store.folder(&kept.id)).unwrap().popup.as_deref(), Some("first.html"));
        // It is refused also while the first copy is switched off: switching that one on
        // again would bring the clash back.
        store.set_enabled(&kept.id, false).unwrap();
        assert!(store.add_folder(second.path()).is_err());
        assert_eq!(store.list().unwrap().len(), 1);

        // After the first one is removed the other copy can be added.
        store.forget(&kept.id).unwrap();
        assert!(store.delete_folder(&kept.id));
        let replaced = store.add_folder(second.path()).unwrap();
        assert_eq!(replaced.version, "2.0");
        assert_eq!(
            read_manifest(&store.folder(&replaced.id)).unwrap().popup.as_deref(),
            Some("second.html")
        );
        // Extensions without a key never collide: the engine tells them apart by folder.
        let plain = tempfile::tempdir().unwrap();
        demo_extension(plain.path());
        store.add_folder(plain.path()).unwrap();
        store.add_folder(plain.path()).unwrap();
        assert_eq!(store.list().unwrap().len(), 3);
    }

    #[test]
    fn folders_the_engine_gave_one_id_do_not_count_as_loaded() {
        let loaded =
            |dir: &str, id: &str| browser::LoadedExtension { dir: PathBuf::from(dir), id: id.to_string() };
        let usable = usable_engine_ids(vec![
            loaded("/data/browser/extensions/a", "aaaa"),
            loaded("/data/browser/extensions/b", "shared"),
            loaded("/data/browser/extensions/c", "shared"),
        ]);
        assert_eq!(usable.len(), 1);
        assert_eq!(
            usable.get(Path::new("/data/browser/extensions/a")).map(String::as_str),
            Some("aaaa")
        );
        assert!(usable_engine_ids(Vec::new()).is_empty());
    }

    #[test]
    fn a_refusal_at_a_later_open_reaches_the_list_without_the_menu() {
        // Added while the Browser tab was closed: nothing is known about the engine yet.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let good = store.add_folder(source.path()).unwrap();
        let bad = store.add_folder(source.path()).unwrap();
        let mut refused = HashSet::new();
        assert!(record_load(&mut refused, None).is_empty());
        assert!(mark_refused(store.list().unwrap(), &refused).iter().all(|e| e.problem.is_none()));

        // The tab is opened and the engine refuses one of the two. While it is still loading
        // there is no finished result, and nothing is said yet.
        assert!(record_load(&mut refused, None).is_empty());
        assert!(refused.is_empty());
        // Settings reads the list next, with the finished result and nothing else in between.
        let load = |loaded: &[&ExtensionInfo]| {
            Some(browser::ExtensionLoad {
                asked: vec![store.folder(&good.id), store.folder(&bad.id)],
                loaded: loaded
                    .iter()
                    .map(|e| browser::LoadedExtension { dir: store.folder(&e.id), id: format!("engine-{}", e.id) })
                    .collect(),
            })
        };
        assert_eq!(record_load(&mut refused, load(&[&good])), vec![store.folder(&bad.id)]);
        let listed = mark_refused(store.list().unwrap(), &refused);
        let problem_of = |id: &str| listed.iter().find(|e| e.id == id).unwrap().problem.clone();
        assert!(problem_of(&bad.id).unwrap().contains("did not load this extension"));
        assert_eq!(problem_of(&good.id), None);

        // The tab is closed: what was seen stays on the list until the engine says otherwise.
        assert!(record_load(&mut refused, None).is_empty());
        assert!(refused.contains(&bad.id));
        // The next engine loads both, and the mark is gone.
        assert!(record_load(&mut refused, load(&[&good, &bad])).is_empty());
        assert!(refused.is_empty());
    }

    #[test]
    fn a_load_the_engine_has_not_finished_is_said_and_its_late_result_is_used() {
        // The page is back but the wait for the engine ran out: that is said, and nothing is
        // concluded about any extension. It is the engine's state that is said, with every
        // change, so one that leaves the engine alone does not end a load that is still out.
        assert!(load_is_pending(true, false));
        assert!(!load_is_pending(true, true));
        let rejected = PathBuf::from("/data/browser/extensions/aaaa");
        let slow = PathBuf::from("/data/browser/extensions/bbbb");
        let mut refused = HashSet::new();
        assert!(record_load(&mut refused, None).is_empty());
        assert!(refused.is_empty());
        // The delayed answer has arrived by the time Settings reads the list again: the
        // extension the engine rejected is found then.
        let late = browser::ExtensionLoad {
            asked: vec![rejected.clone(), slow.clone()],
            loaded: vec![browser::LoadedExtension { dir: slow, id: "slow-id".to_string() }],
        };
        assert_eq!(record_load(&mut refused, Some(late)), vec![rejected]);
        assert!(refused.contains("aaaa"));
    }

    #[test]
    fn a_refusal_that_arrives_late_in_a_change_is_in_its_message_its_rows_and_its_note_alike() {
        // Two extensions are on; the first is removed while the engine takes long over the
        // second. The restart has returned without a finished result.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let removed = store.add_folder(source.path()).unwrap();
        let slow = store.add_folder(source.path()).unwrap();
        store.forget(&removed.id).unwrap();
        let mut refused = HashSet::new();

        // Looked at then, everything says "not known yet": no name, no mark, pending.
        let early = engine_view(&store, &mut refused, true, None, None).unwrap();
        assert!(early.load_pending);
        assert!(early.refused_now.is_empty());
        assert!(early.extensions.iter().all(|extension| extension.problem.is_none()));
        assert!(named_refusals(&PaneOutcome::Reloaded, &early).is_empty());

        // The engine refuses the second one while the removed folder is being deleted. The
        // answer is built from one look after that: it is not pending, names the refusal
        // and marks the row. A message without the name over a marked row cannot be built.
        assert!(store.delete_folder(&removed.id));
        let load = browser::ExtensionLoad { asked: vec![store.folder(&slow.id)], loaded: Vec::new() };
        let late = engine_view(&store, &mut refused, true, Some(load.clone()), None).unwrap();
        assert!(!late.load_pending);
        assert_eq!(late.refused_now, vec![slow.name.clone()]);
        assert_eq!(late.extensions.len(), 1);
        assert!(late.extensions[0].problem.as_deref().unwrap().contains("did not load this extension"));
        assert_eq!(named_refusals(&PaneOutcome::Reloaded, &late), vec![slow.name.clone()]);

        // In every view, an extension is named exactly when its row is marked for this load.
        for view in [&early, &late] {
            let marked: Vec<String> = view
                .extensions
                .iter()
                .filter(|extension| extension.problem.is_some())
                .map(|extension| extension.name.clone())
                .collect();
            assert_eq!(view.refused_now, marked);
        }

        // A change that left the engine alone names nothing new; the row keeps its mark.
        let unchanged = engine_view(&store, &mut refused, true, Some(load), None).unwrap();
        assert!(named_refusals(&PaneOutcome::Unchanged, &unchanged).is_empty());
        assert!(unchanged.extensions[0].problem.is_some());
        // One that is switched off is not named, whatever the engine said about its folder.
        store.set_enabled(&slow.id, false).unwrap();
        let off = engine_view(
            &store,
            &mut refused,
            true,
            Some(browser::ExtensionLoad { asked: vec![store.folder(&slow.id)], loaded: Vec::new() }),
            None,
        )
        .unwrap();
        assert!(off.refused_now.is_empty());
    }

    #[test]
    fn a_refusal_is_kept_when_the_engine_is_closed_before_the_change_answers() {
        // Two extensions are on. The first is removed; the restarted engine refuses the
        // second, and its finished result is there as the restart returns.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let removed = store.add_folder(source.path()).unwrap();
        let other = store.add_folder(source.path()).unwrap();
        store.forget(&removed.id).unwrap();
        let seen = browser::ExtensionLoad { asked: vec![store.folder(&other.id)], loaded: Vec::new() };

        // The Browser tab is closed while the removed folder is being deleted: the engine is
        // gone and has no result any more. The answer still names the refusal and marks it.
        assert!(store.delete_folder(&removed.id));
        let mut refused = HashSet::new();
        let view = engine_view(&store, &mut refused, false, None, Some(seen.clone())).unwrap();
        assert!(!view.load_pending);
        assert_eq!(view.refused_now, vec![other.name.clone()]);
        assert!(view.extensions[0].problem.as_deref().unwrap().contains("did not load this extension"));
        assert_eq!(named_refusals(&PaneOutcome::Reloaded, &view), vec![other.name.clone()]);

        // Later reads while the tab stays closed keep the mark.
        for _ in 0..2 {
            let read = engine_view(&store, &mut refused, false, None, None).unwrap();
            assert!(!read.load_pending);
            assert!(read.extensions[0].problem.is_some());
        }

        // A result that is there as the answer is made is the more current one and is used:
        // here the engine has loaded the extension after all.
        let loaded = browser::ExtensionLoad {
            asked: vec![store.folder(&other.id)],
            loaded: vec![browser::LoadedExtension { dir: store.folder(&other.id), id: "engine-id".to_string() }],
        };
        assert_eq!(latest_load(true, Some(loaded.clone()), Some(seen.clone())), Some(loaded.clone()));
        let current =
            engine_view(&store, &mut refused, true, Some(loaded), Some(seen.clone())).unwrap();
        assert!(current.refused_now.is_empty());
        assert_eq!(current.extensions[0].problem, None);
        // Still loading as the restart returned, answered since: the answer is used.
        assert_eq!(latest_load(true, Some(seen.clone()), None), Some(seen.clone()));
        assert_eq!(latest_load(false, None, Some(seen.clone())), Some(seen));
        assert_eq!(latest_load(false, None, None), None);
        assert_eq!(latest_load(true, None, None), None);
    }

    #[test]
    fn an_engine_that_was_reopened_and_still_loads_is_pending_whatever_the_earlier_one_did() {
        // An extension is removed; the restarted engine loads the other one, and its result
        // is saved. While the removed folder is being deleted the Browser tab is closed and
        // opened again: a new engine runs and has not answered yet.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let other = store.add_folder(source.path()).unwrap();
        let dir = store.folder(&other.id);
        let saved = browser::ExtensionLoad {
            asked: vec![dir.clone()],
            loaded: vec![browser::LoadedExtension { dir: dir.clone(), id: "engine-id".to_string() }],
        };
        let mut refused = HashSet::new();

        // The saved result is not taken for the new engine's: the load is pending, so
        // Settings keeps reading, and nothing is concluded yet.
        assert_eq!(latest_load(true, None, Some(saved.clone())), None);
        let view = engine_view(&store, &mut refused, true, None, Some(saved.clone())).unwrap();
        assert!(view.load_pending);
        assert!(view.refused_now.is_empty());
        assert_eq!(view.extensions[0].problem, None);

        // The new engine then refuses the extension: the next read has it.
        let refusal = browser::ExtensionLoad { asked: vec![dir.clone()], loaded: Vec::new() };
        let read = engine_view(&store, &mut refused, true, Some(refusal), None).unwrap();
        assert!(!read.load_pending);
        assert!(read.extensions[0].problem.is_some());

        // The other way round: the earlier engine refused it and that is remembered (as the
        // change does when its restart returns). While the reopened engine still loads, the
        // row keeps its mark, the load is pending, and the message names nothing for an
        // engine that has not answered.
        let mut refused = HashSet::new();
        let earlier = browser::ExtensionLoad { asked: vec![dir], loaded: Vec::new() };
        record_load(&mut refused, Some(earlier.clone()));
        let view = engine_view(&store, &mut refused, true, None, Some(earlier)).unwrap();
        assert!(view.load_pending);
        assert!(view.refused_now.is_empty());
        assert!(view.extensions[0].problem.is_some());
    }

    #[test]
    fn the_list_says_the_load_is_pending_on_every_read_until_the_engine_answers_or_closes() {
        let rejected = PathBuf::from("/data/browser/extensions/aaaa");
        let slow = PathBuf::from("/data/browser/extensions/bbbb");
        let mut refused = HashSet::new();
        // Settings is opened again while the engine still loads: every such read says so,
        // and nothing is concluded about any extension.
        for _ in 0..2 {
            assert!(load_is_pending(true, false));
            assert!(record_load(&mut refused, None).is_empty());
            assert!(refused.is_empty());
        }
        // The delayed answer is in: the next read is not pending and has the refusal.
        let late = browser::ExtensionLoad {
            asked: vec![rejected.clone(), slow.clone()],
            loaded: vec![browser::LoadedExtension { dir: slow, id: "slow-id".to_string() }],
        };
        assert!(!load_is_pending(true, true));
        assert_eq!(record_load(&mut refused, Some(late)), vec![rejected]);
        assert!(refused.contains("aaaa"));
        // A closed engine has nothing pending, whether or not it ever answered.
        assert!(!load_is_pending(false, false));
        assert!(!load_is_pending(false, true));

        let list = serde_json::to_value(ExtensionList { extensions: Vec::new(), load_pending: true }).unwrap();
        assert_eq!(list["loadPending"], true);
        assert!(list["extensions"].as_array().unwrap().is_empty());
    }

    #[test]
    fn a_restart_that_lost_the_page_is_a_failure_whatever_was_there_before() {
        // The tab opened its page while the restart waited; the restart closed it and could
        // not start it again. No page is left and the restart says why.
        assert_eq!(
            outcome_of_restart(false, Err("The page could not be started".to_string())),
            (PaneOutcome::Failed, Some("The page could not be started".to_string()))
        );
        // A closed pane: the options are stored and the restart succeeds.
        assert_eq!(outcome_of_restart(false, Ok(())), (PaneOutcome::NextOpen, None));
        // The page is back. An error then names extensions the engine refused, not a lost page.
        assert_eq!(outcome_of_restart(true, Ok(())), (PaneOutcome::Reloaded, None));
        assert_eq!(
            outcome_of_restart(true, Err("demo: not loaded".to_string())),
            (PaneOutcome::Reloaded, None)
        );
    }

    #[test]
    fn an_extension_the_engine_refused_is_marked_in_the_list() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let refused = store.add_folder(source.path()).unwrap();
        let fine = store.add_folder(source.path()).unwrap();
        let off = store.add_folder(source.path()).unwrap();
        store.set_enabled(&off.id, false).unwrap();

        let known: HashSet<String> = [refused.id.clone(), off.id.clone()].into_iter().collect();
        let listed = mark_refused(store.list().unwrap(), &known);
        let problem_of = |id: &str| listed.iter().find(|e| e.id == id).unwrap().problem.clone();
        assert!(problem_of(&refused.id).unwrap().contains("did not load this extension"));
        assert_eq!(problem_of(&fine.id), None);
        // One that is switched off is not loaded at all, so nothing is said about it.
        assert_eq!(problem_of(&off.id), None);
        assert_eq!(mark_refused(store.list().unwrap(), &HashSet::new()), store.list().unwrap());
    }

    #[test]
    fn an_invalid_manifest_is_refused_with_a_reason() {
        for (text, reason) in [
            ("not json", "not valid JSON"),
            ("[1, 2]", "not a JSON object"),
            (r#"{ "name": "A", "version": "1" }"#, "no manifest_version"),
            (r#"{ "manifest_version": 1, "name": "A", "version": "1" }"#, "version 1 is not supported"),
            (r#"{ "manifest_version": "3", "name": "A", "version": "1" }"#, "no manifest_version"),
            (r#"{ "manifest_version": 3, "version": "1" }"#, "no name"),
            (r#"{ "manifest_version": 3, "name": "  ", "version": "1" }"#, "no name"),
            (r#"{ "manifest_version": 3, "name": "A" }"#, "no version"),
            (r#"{ "manifest_version": 3, "name": "A", "version": "1.x" }"#, "numbers separated by dots"),
            (r#"{ "manifest_version": 3, "name": "A", "version": "1.2.3.4.5" }"#, "numbers separated by dots"),
            (r#"{ "manifest_version": 3, "name": "A", "version": "70000" }"#, "numbers separated by dots"),
        ] {
            let err = parse_manifest(text, no_messages).unwrap_err();
            assert!(err.contains(reason), "{text} gave {err}");
        }
        // A byte order mark in front of the text is not an error.
        assert!(parse_manifest(&format!("\u{feff}{MANIFEST}"), no_messages).is_ok());
    }

    #[test]
    fn a_page_must_be_a_file_inside_the_extension() {
        assert_eq!(extension_page_path("/popup/index.html").as_deref(), Some("popup/index.html"));
        assert_eq!(extension_page_path("popup.html?x=1#top").as_deref(), Some("popup.html?x=1#top"));
        assert_eq!(extension_page_path("./popup.html").as_deref(), Some("popup.html"));
        assert_eq!(extension_page_path("/./ui/./popup.html").as_deref(), Some("ui/popup.html"));
        assert_eq!(extension_page_path("ui/../popup.html#a/../b").as_deref(), Some("popup.html#a/../b"));
        for refused in [
            "",
            "   ",
            "/",
            "https://example.com/popup.html",
            "//example.com/popup.html",
            "javascript:alert(1)",
            "../outside.html",
            "./../outside.html",
            "popup/../../outside.html",
            "popup//index.html",
            "popup/",
            ".",
            "./",
            "popup\\index.html",
            "C:/demo/popup.html",
            "popup page.html",
            "?only=query",
        ] {
            assert_eq!(extension_page_path(refused), None, "{refused:?}");
        }
        let manifest = r#"{ "manifest_version": 3, "name": "A", "version": "1",
            "action": { "default_popup": "https://example.com/phish.html" },
            "options_page": "../../outside.html" }"#;
        let info = parse_manifest(manifest, no_messages).unwrap();
        assert_eq!((info.popup, info.options), (None, None));
    }

    #[test]
    fn a_translated_name_is_read_from_the_default_language() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        fs::create_dir_all(dir.join("_locales/en")).unwrap();
        fs::write(
            dir.join(MANIFEST_FILE),
            r#"{ "manifest_version": 3, "name": "__MSG_appName__", "version": "1.0",
                 "description": "__MSG_missing__", "default_locale": "en" }"#,
        )
        .unwrap();
        fs::write(
            dir.join("_locales/en/messages.json"),
            r#"{ "appname": { "message": "Demo Vault" } }"#,
        )
        .unwrap();
        let info = read_manifest(dir).unwrap();
        assert_eq!(info.name, "Demo Vault");
        assert_eq!(info.description, None);

        // Without the language file the placeholder is never shown as a name.
        fs::remove_dir_all(dir.join("_locales")).unwrap();
        assert_eq!(read_manifest(dir).unwrap().name, "Unnamed extension");
    }

    #[test]
    fn a_page_the_folder_does_not_hold_is_left_out() {
        let temp = tempfile::tempdir().unwrap();
        demo_extension(temp.path());
        fs::remove_file(temp.path().join("options.html")).unwrap();
        let info = read_manifest(temp.path()).unwrap();
        assert_eq!(info.popup.as_deref(), Some("popup/index.html"));
        assert_eq!(info.options, None);

        let empty = tempfile::tempdir().unwrap();
        assert!(read_manifest(empty.path()).unwrap_err().contains("no manifest.json"));
    }

    // --- adding ---

    #[test]
    fn adding_a_folder_copies_it_into_the_browser_root() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        assert_eq!(store.list().unwrap(), Vec::new());

        let added = store.add_folder(source.path()).unwrap();
        assert_eq!(added.name, "Demo Notes");
        assert_eq!(added.version, "1.4.2");
        assert!(added.enabled && added.has_popup && added.has_options);
        assert!(is_extension_id(&added.id));

        let folder = store.folder(&added.id);
        assert!(folder.starts_with(root.path().join("extensions")));
        assert_eq!(
            files_below(&folder),
            ["background.js", "manifest.json", "options.html", "popup/index.html"]
        );
        // The original is left as it was, and no staging folder stays behind.
        assert!(source.path().join(MANIFEST_FILE).is_file());
        assert_eq!(fs::read_dir(store.dir()).unwrap().count(), 2);
        assert_eq!(store.list().unwrap(), vec![added.clone()]);
        assert_eq!(store.enabled_dirs(), vec![folder]);
    }

    #[test]
    fn a_folder_that_is_not_an_extension_is_refused_and_nothing_is_copied() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        fs::write(source.path().join("notes.txt"), "not an extension").unwrap();
        let store = ExtensionStore::new(root.path());
        assert!(store.add_folder(source.path()).unwrap_err().contains("no manifest.json"));
        fs::write(source.path().join(MANIFEST_FILE), "{ broken").unwrap();
        assert!(store.add_folder(source.path()).unwrap_err().contains("not valid JSON"));
        assert!(store.add_folder(&source.path().join("missing")).unwrap_err().contains("does not exist"));
        assert_eq!(files_below(root.path()), Vec::<String>::new());
        assert_eq!(store.list().unwrap(), Vec::new());
    }

    #[cfg(unix)]
    #[test]
    fn links_in_a_source_folder_are_not_followed() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        fs::write(outside.path().join("private.txt"), "private").unwrap();
        std::os::unix::fs::symlink(outside.path(), source.path().join("linked")).unwrap();
        let store = ExtensionStore::new(root.path());
        let added = store.add_folder(source.path()).unwrap();
        assert!(!files_below(&store.folder(&added.id)).iter().any(|file| file.contains("private")));
    }

    #[test]
    fn adding_a_zip_unpacks_it() {
        let root = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let archive = scratch.path().join("demo-notes.zip");
        write_zip(
            &archive,
            &[
                ("manifest.json", MANIFEST),
                ("popup/", ""),
                ("popup/index.html", "<p>pop-up</p>"),
                ("options.html", "<p>options</p>"),
            ],
        );
        let store = ExtensionStore::new(root.path());
        let added = store.add_zip(&archive).unwrap();
        assert_eq!((added.name.as_str(), added.version.as_str()), ("Demo Notes", "1.4.2"));
        assert_eq!(
            files_below(&store.folder(&added.id)),
            ["manifest.json", "options.html", "popup/index.html"]
        );
        assert_eq!(fs::read_dir(store.dir()).unwrap().count(), 2);
    }

    #[test]
    fn a_zip_that_wraps_the_extension_in_one_folder_is_accepted() {
        let root = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let archive = scratch.path().join("wrapped.zip");
        write_zip(
            &archive,
            &[
                ("demo-notes-1.4.2/manifest.json", MANIFEST),
                ("demo-notes-1.4.2/popup/index.html", "<p>pop-up</p>"),
                ("__MACOSX/demo-notes-1.4.2/._manifest.json", "junk"),
            ],
        );
        let store = ExtensionStore::new(root.path());
        let added = store.add_zip(&archive).unwrap();
        assert_eq!(files_below(&store.folder(&added.id)), ["manifest.json", "popup/index.html"]);
        assert!(added.has_popup && !added.has_options);
        // Nothing but the list and the extension's folder is left.
        assert_eq!(fs::read_dir(store.dir()).unwrap().count(), 2);
    }

    #[test]
    fn archive_entry_names_never_lead_outside() {
        assert_eq!(archive_entry_path("popup/index.html"), Some(PathBuf::from("popup").join("index.html")));
        assert_eq!(archive_entry_path("./a//b.js"), Some(PathBuf::from("a").join("b.js")));
        assert_eq!(archive_entry_path("a\\b.js"), Some(PathBuf::from("a").join("b.js")));
        for refused in [
            "",
            "../evil.js",
            "a/../../evil.js",
            "a/../b.js",
            "..\\evil.js",
            "a\\..\\..\\evil.js",
            "/etc/evil.js",
            "\\evil.js",
            "C:/evil.js",
            "C:\\evil.js",
            "c:evil.js",
            "a/b.js:stream",
            "\\\\server\\share\\evil.js",
            "a\0b.js",
            ".",
            "./",
        ] {
            assert_eq!(archive_entry_path(refused), None, "{refused:?}");
        }
    }

    #[test]
    fn a_zip_with_an_entry_that_escapes_is_refused_whole() {
        for evil in ["../escaped.txt", "popup/../../escaped.txt", "/escaped.txt", "C:/escaped.txt", "..\\escaped.txt"] {
            let outer = tempfile::tempdir().unwrap();
            let root = outer.path().join("data").join("browser");
            fs::create_dir_all(&root).unwrap();
            let archive = outer.path().join("evil.zip");
            // The escaping entry comes last: nothing before it may be kept either.
            write_zip(&archive, &[("manifest.json", MANIFEST), ("popup/index.html", "x"), (evil, "escaped")]);
            let store = ExtensionStore::new(&root);
            let err = store.add_zip(&archive).unwrap_err();
            assert!(err.contains("outside the extension's folder"), "{evil} gave {err}");
            assert_eq!(store.list().unwrap(), Vec::new());
            // Only the archive itself exists anywhere below the outer folder.
            assert_eq!(files_below(outer.path()), ["evil.zip"], "{evil}");
        }
    }

    #[test]
    fn a_zip_that_is_not_an_extension_is_refused() {
        let root = tempfile::tempdir().unwrap();
        let scratch = tempfile::tempdir().unwrap();
        let store = ExtensionStore::new(root.path());

        let no_manifest = scratch.path().join("plain.zip");
        write_zip(&no_manifest, &[("readme.txt", "hello"), ("src/app.js", "x")]);
        assert!(store.add_zip(&no_manifest).unwrap_err().contains("no manifest.json"));

        let two_folders = scratch.path().join("two.zip");
        write_zip(&two_folders, &[("one/manifest.json", MANIFEST), ("two/manifest.json", MANIFEST)]);
        assert!(store.add_zip(&two_folders).unwrap_err().contains("no manifest.json"));

        let bad_manifest = scratch.path().join("bad.zip");
        write_zip(&bad_manifest, &[("manifest.json", r#"{ "name": "A" }"#)]);
        assert!(store.add_zip(&bad_manifest).unwrap_err().contains("no manifest_version"));

        let not_zip = scratch.path().join("text.zip");
        fs::write(&not_zip, "this is not an archive").unwrap();
        assert!(store.add_zip(&not_zip).unwrap_err().contains("not a .zip archive"));
        assert!(store.add_zip(&scratch.path().join("missing.zip")).unwrap_err().contains("could not be opened"));

        assert_eq!(store.list().unwrap(), Vec::new());
        assert_eq!(files_below(root.path()), Vec::<String>::new());
    }

    #[test]
    fn copying_stops_at_the_size_limit() {
        let temp = tempfile::tempdir().unwrap();
        let mut budget = Budget { files: 2, bytes: 10 };
        budget.take_file().unwrap();
        budget.copy(&mut "12345678".as_bytes(), &temp.path().join("a")).unwrap();
        budget.take_file().unwrap();
        // More than is left: refused, and no more than the limit was read.
        let err = budget.copy(&mut "1234567890".as_bytes(), &temp.path().join("b")).unwrap_err();
        assert!(err.contains("too large"));
        assert!(fs::metadata(temp.path().join("b")).unwrap().len() <= 3);
        assert!(budget.take_file().unwrap_err().contains("too large"));
    }

    // --- list, enable, remove ---

    #[test]
    fn extensions_are_listed_in_the_order_they_were_added_and_survive_a_restart() {
        let root = tempfile::tempdir().unwrap();
        let first_source = tempfile::tempdir().unwrap();
        let second_source = tempfile::tempdir().unwrap();
        demo_extension(first_source.path());
        fs::write(
            second_source.path().join(MANIFEST_FILE),
            r#"{ "manifest_version": 3, "name": "Second", "version": "0.9" }"#,
        )
        .unwrap();
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(first_source.path()).unwrap();
        let second = store.add_folder(second_source.path()).unwrap();
        assert_ne!(first.id, second.id);

        // A new store on the same folder is what the next start of the app sees.
        let again = ExtensionStore::new(root.path());
        let names: Vec<_> = again.list().unwrap().into_iter().map(|e| (e.name, e.version)).collect();
        assert_eq!(
            names,
            [("Demo Notes".to_string(), "1.4.2".to_string()), ("Second".to_string(), "0.9".to_string())]
        );
    }

    #[test]
    fn switching_an_extension_off_keeps_its_folder_and_stops_loading_it() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let added = store.add_folder(source.path()).unwrap();

        assert!(store.set_enabled(&added.id, false).unwrap());
        assert!(!store.set_enabled(&added.id, false).unwrap());
        assert!(!store.list().unwrap()[0].enabled);
        assert_eq!(store.enabled_dirs(), Vec::<PathBuf>::new());
        assert!(store.folder(&added.id).join(MANIFEST_FILE).is_file());

        assert!(store.set_enabled(&added.id, true).unwrap());
        assert_eq!(store.enabled_dirs(), vec![store.folder(&added.id)]);
        assert!(store.set_enabled("0123456789abcdef", true).unwrap_err().contains("not added"));
    }

    #[test]
    fn removing_an_extension_deletes_its_folder() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let kept = store.add_folder(source.path()).unwrap();
        let removed = store.add_folder(source.path()).unwrap();

        let info = store.forget(&removed.id).unwrap();
        assert_eq!(info.name, "Demo Notes");
        // Off the list at once; the folder goes when it is deleted.
        assert_eq!(store.list().unwrap(), vec![kept.clone()]);
        assert!(store.folder(&removed.id).exists());
        assert!(store.delete_folder(&removed.id));
        assert!(!store.folder(&removed.id).exists());
        assert!(store.folder(&kept.id).join(MANIFEST_FILE).is_file());

        assert!(store.forget(&removed.id).unwrap_err().contains("not added"));
        // Deleting again, or deleting something that is not an extension folder, harms nothing.
        assert!(store.delete_folder(&removed.id));
        assert!(!store.delete_folder(".."));
        assert!(!store.delete_folder("index.json"));
        assert!(store.index_path().is_file());
    }

    #[test]
    fn a_damaged_folder_is_listed_as_such_and_not_loaded() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let added = store.add_folder(source.path()).unwrap();
        fs::remove_file(store.folder(&added.id).join(MANIFEST_FILE)).unwrap();

        let listed = store.list().unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].problem.is_some());
        assert!(!listed[0].has_popup);
        assert_eq!(store.enabled_dirs(), Vec::<PathBuf>::new());
        // It can still be removed.
        store.forget(&added.id).unwrap();
        assert!(store.delete_folder(&added.id));
    }

    #[test]
    fn leftovers_are_swept_but_never_when_the_list_cannot_be_read() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let kept = store.add_folder(source.path()).unwrap();
        let orphan = store.dir().join("00112233445566ff");
        let staging = store.dir().join(".incoming-0011223344556677");
        let unrelated = store.dir().join("notes");
        for dir in [&orphan, &staging, &unrelated] {
            fs::create_dir_all(dir).unwrap();
            fs::write(dir.join("file.txt"), "x").unwrap();
        }

        // A damaged list: nothing is deleted, and the damage is reported.
        let index = fs::read_to_string(store.index_path()).unwrap();
        fs::write(store.index_path(), "{ damaged").unwrap();
        store.sweep();
        assert!(orphan.exists() && staging.exists() && store.folder(&kept.id).exists());
        assert!(store.list().unwrap_err().contains("damaged"));
        assert!(store.add_folder(source.path()).unwrap_err().contains("damaged"));

        fs::write(store.index_path(), index).unwrap();
        store.sweep();
        assert!(!orphan.exists() && !staging.exists());
        assert!(unrelated.exists());
        assert!(store.folder(&kept.id).join(MANIFEST_FILE).is_file());
    }

    #[test]
    fn an_incomplete_or_unknown_index_deletes_nothing() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let good = fs::read_to_string(store.index_path()).unwrap();
        let both_there = || store.folder(&first.id).join(MANIFEST_FILE).is_file()
            && store.folder(&second.id).join(MANIFEST_FILE).is_file();

        for (index, reason) in [
            // Valid JSON that lost its list, as after a damaged restore.
            (r#"{"version":1}"#, "damaged"),
            (r#"{}"#, "damaged"),
            (r#"{"extensions":[]}"#, "damaged"),
            (r#"{"version":1,"extensions":null}"#, "damaged"),
            (r#"{"version":1,"extensions":"none"}"#, "damaged"),
            // Written by a build with another format.
            (r#"{"version":2,"extensions":[]}"#, "format 2"),
            (r#"{"version":0,"extensions":[]}"#, "format 0"),
        ] {
            fs::write(store.index_path(), index).unwrap();
            store.sweep();
            assert!(both_there(), "{index} deleted a folder");
            assert!(store.list().unwrap_err().contains(reason), "{index}");
            // Nothing is loaded, added or removed on the strength of such an index.
            assert!(store.enabled_dirs().is_empty());
            assert!(store.add_folder(source.path()).is_err());
            assert!(store.forget(&first.id).is_err());
            assert!(both_there());
        }

        // The index back as it was: everything is as before.
        fs::write(store.index_path(), good).unwrap();
        store.sweep();
        assert_eq!(store.list().unwrap(), vec![first, second]);
    }

    #[test]
    fn a_damaged_entry_in_the_index_deletes_nothing() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let good = fs::read_to_string(store.index_path()).unwrap();
        let both_there = || store.folder(&first.id).join(MANIFEST_FILE).is_file()
            && store.folder(&second.id).join(MANIFEST_FILE).is_file();
        let entry = |id: &str| format!(r#"{{"id":"{id}","enabled":true}}"#);

        for extensions in [
            // An id that was cut short, as after a damaged restore.
            r#"{"id":"1234","enabled":true}"#.to_string(),
            format!("{},{}", entry(&first.id), r#"{"id":"1234","enabled":true}"#),
            // Not an id Iris writes.
            format!("{},{}", entry(&first.id), r#"{"id":"../../outside00000","enabled":true}"#),
            // The same extension twice.
            format!("{},{}", entry(&first.id), entry(&first.id)),
            // An entry that lost its switch: nothing is switched on by leaving it out.
            format!(r#"{},{{"id":"{}"}}"#, entry(&first.id), second.id),
            format!(r#"{{"id":"{}","enabled":"yes"}}"#, first.id),
        ] {
            let index = format!(r#"{{"version":1,"extensions":[{extensions}]}}"#);
            fs::write(store.index_path(), &index).unwrap();
            store.sweep();
            assert!(both_there(), "{index} deleted a folder");
            assert!(store.list().unwrap_err().contains("damaged"), "{index}");
            assert!(store.enabled_dirs().is_empty(), "{index} loads an extension");
            assert!(store.set_enabled(&first.id, true).is_err());
            assert!(store.forget(&second.id).is_err());
            assert!(both_there());
        }

        fs::write(store.index_path(), good).unwrap();
        store.sweep();
        assert_eq!(store.list().unwrap(), vec![first, second]);
    }

    #[test]
    fn an_extension_loaded_with_settings_never_opened_is_held_to_being_off() {
        // Two extensions are added with the Browser tab closed. The tab is opened, both
        // load, and the tab is closed again; Settings and the menu were never opened. The
        // only thing that ran is the listener for a finished load.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let known = std::sync::Mutex::new(Vec::new());
        let loaded = vec![
            browser::LoadedExtension { dir: store.folder(&first.id), id: "engine-first".to_string() },
            browser::LoadedExtension { dir: store.folder(&second.id), id: "engine-second".to_string() },
        ];
        remember_loaded(&store, &known, &loaded);

        // Settings is opened afterwards and one is switched off: its id must not run.
        store.set_enabled(&first.id, false).unwrap();
        let forbidden: HashSet<String> = store.forbidden_engine_ids().unwrap().into_iter().collect();
        assert_eq!(forbidden, ["engine-first".to_string()].into_iter().collect());

        // The next engine cannot take it out of its profile: it is closed, no page opens.
        let line = browser::cleanup_failure(&forbidden, Some("engine-first"), "could not be removed", "busy")
            .expect("the failure counts");
        let failure = browser::sync_outcome(&[], &[line]).unwrap_err();
        assert!(matches!(browser::sync_verdict(Ok(Err(failure))), browser::SyncVerdict::Close(_)));
        // The same when the profile could not be gone through at all.
        assert!(browser::cleanup_failure(&forbidden, None, "could not be listed", "denied").is_some());
    }

    #[test]
    fn an_extension_switched_off_while_it_first_loads_is_held_to_being_off() {
        // Two extensions are added with the Browser tab closed. The tab is opened; while
        // the engine is still loading them, one is switched off in Settings.
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let known = std::sync::Mutex::new(Vec::new());

        // The change is saved. Nothing is known about the extension at this moment, so a
        // set worked out now would let a failed removal of it pass.
        store.record_engine_ids(&[]);
        store.set_enabled(&first.id, false).unwrap();
        let at_the_change: HashSet<String> = forbidden_at_start(&store, &known).unwrap().into_iter().collect();
        assert!(at_the_change.is_empty());

        // The restart waits for its turn; the first engine answers for both meanwhile, one
        // at a time, and is closed.
        for (info, id) in [(&first, "engine-first"), (&second, "engine-second")] {
            let loaded = browser::LoadedExtension { dir: store.folder(&info.id), id: id.to_string() };
            remember_loaded(&store, &known, std::slice::from_ref(&loaded));
        }

        // The replacement engine asks as it starts.
        let forbidden: HashSet<String> = forbidden_at_start(&store, &known).unwrap().into_iter().collect();
        assert_eq!(forbidden, ["engine-first".to_string()].into_iter().collect());
        let line = browser::cleanup_failure(&forbidden, Some("engine-first"), "could not be removed", "busy")
            .expect("the failure counts");
        let failure = browser::sync_outcome(&[], &[line]).unwrap_err();
        assert!(matches!(browser::sync_verdict(Ok(Err(failure))), browser::SyncVerdict::Close(_)));
    }

    #[test]
    fn cached_enabled_folders_cannot_start_when_the_index_becomes_unreadable() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let off = store.add_folder(source.path()).unwrap();
        let enabled = store.add_folder(source.path()).unwrap();
        let removed = store.add_folder(source.path()).unwrap();
        assert!(store.record_engine_ids(&[
            browser::LoadedExtension { dir: store.folder(&off.id), id: "off".into() },
            browser::LoadedExtension { dir: store.folder(&removed.id), id: "retired".into() },
        ]));
        store.set_enabled(&off.id, false).unwrap();
        store.forget(&removed.id).unwrap();

        // New process: initialization cached the enabled folder. Neither restriction
        // has been learned from a running engine in this process.
        let store = ExtensionStore::new(root.path());
        let known = std::sync::Mutex::new(Vec::new());
        let options = engine_options_for(store.enabled_dirs());
        assert!(options.extensions_enabled);
        assert_eq!(options.extension_dirs, vec![store.folder(&enabled.id)]);
        let good = fs::read(store.index_path()).unwrap();
        fs::write(store.index_path(), "{ damaged").unwrap();
        assert!(forbidden_at_start(&store, &known).unwrap_err().contains("damaged"));
        fs::remove_file(store.index_path()).unwrap();
        assert!(forbidden_at_start(&store, &known).unwrap_err().contains("missing"));
        fs::write(store.index_path(), good).unwrap();
        assert_eq!(forbidden_at_start(&store, &known).unwrap(), ["off", "retired"]);
    }

    #[test]
    fn an_engine_id_that_could_not_be_written_down_still_counts() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let known = std::sync::Mutex::new(Vec::new());
        let loaded = |info: &ExtensionInfo, id: &str| browser::LoadedExtension {
            dir: store.folder(&info.id),
            id: id.to_string(),
        };

        // The load finishes while the index cannot be written (it is unreadable here).
        let good = fs::read_to_string(store.index_path()).unwrap();
        fs::write(store.index_path(), "{ damaged").unwrap();
        assert!(!store.record_engine_ids(&[loaded(&first, "engine-first")]));
        remember_loaded(&store, &known, &[loaded(&first, "engine-first"), loaded(&second, "engine-second")]);
        fs::write(store.index_path(), good).unwrap();
        assert!(store.forbidden_engine_ids().unwrap().is_empty());

        // Switched off without the id on record: what is known from this run still counts.
        store.set_enabled(&first.id, false).unwrap();
        let remembered = known.lock().unwrap().clone();
        assert_eq!(store.forbidden_engine_ids_with(&remembered).unwrap(), vec!["engine-first".to_string()]);
        // Removed without it on record: the folder is not on the list any more.
        store.forget(&second.id).unwrap();
        assert_eq!(
            store.forbidden_engine_ids_with(&remembered).unwrap(),
            vec!["engine-first".to_string(), "engine-second".to_string()]
        );
        // Writing it down before a change, as every change does, puts it on record.
        assert!(store.record_engine_ids(&remembered));
        assert_eq!(store.forbidden_engine_ids().unwrap(), vec!["engine-first".to_string()]);
        // A newer id for the same folder replaces the older one in what is remembered.
        remember_loaded(&store, &known, &[loaded(&first, "engine-first-new")]);
        assert_eq!(known.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_store_that_lost_its_index_keeps_its_extensions_switched_off() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());

        // A new store has no index and nothing in it: an empty list, and nothing to keep.
        assert_eq!(store.list().unwrap(), Vec::new());
        store.sweep();

        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        fs::remove_file(store.index_path()).unwrap();
        let staging = store.dir().join(".incoming-0011223344556677");
        let unrelated = store.dir().join("notes");
        let empty = store.dir().join("00112233445566ff");
        for dir in [&staging, &unrelated, &empty] {
            fs::create_dir_all(dir).unwrap();
        }

        // Startup: no extension folder is deleted. Only the staging folder, which is never
        // an installed extension, goes.
        store.sweep();
        assert!(store.folder(&first.id).join(MANIFEST_FILE).is_file());
        assert!(store.folder(&second.id).join(MANIFEST_FILE).is_file());
        assert!(empty.exists() && unrelated.exists());
        assert!(!staging.exists());

        // The extensions are listed, switched off, so nothing is loaded unasked.
        let mut ids = vec![first.id.clone(), second.id.clone()];
        ids.sort();
        let listed = store.list().unwrap();
        assert_eq!(listed.iter().map(|e| e.id.clone()).collect::<Vec<_>>(), ids);
        assert!(listed.iter().all(|extension| !extension.enabled && extension.name == "Demo Notes"));
        assert!(store.enabled_dirs().is_empty());

        // Switching one on writes the index again, with both on it.
        store.set_enabled(&first.id, true).unwrap();
        assert_eq!(store.enabled_dirs(), vec![store.folder(&first.id)]);
        assert_eq!(store.list().unwrap().len(), 2);
        // From here the index is complete, and a folder it does not name is a leftover.
        store.sweep();
        assert!(!empty.exists());
        assert!(store.folder(&second.id).exists());
    }

    #[test]
    fn extensions_iris_loaded_and_that_are_off_or_removed_must_not_run() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let first = store.add_folder(source.path()).unwrap();
        let second = store.add_folder(source.path()).unwrap();
        let loaded = |info: &ExtensionInfo, id: &str| browser::LoadedExtension {
            dir: store.folder(&info.id),
            id: id.to_string(),
        };

        // Nothing was loaded yet, so nothing is known that could wrongly run.
        assert!(store.forbidden_engine_ids().unwrap().is_empty());
        store.set_enabled(&first.id, false).unwrap();
        assert!(store.forbidden_engine_ids().unwrap().is_empty());
        store.set_enabled(&first.id, true).unwrap();

        // The engine loads both; the ids it gave them are remembered across a restart.
        store.record_engine_ids(&[loaded(&first, "engine-first"), loaded(&second, "engine-second")]);
        assert!(store.forbidden_engine_ids().unwrap().is_empty());
        let reopened = ExtensionStore::new(root.path());
        assert_eq!(reopened.list().unwrap(), store.list().unwrap());

        // Switched off: its engine id must not run. Switched on again: it may.
        store.set_enabled(&first.id, false).unwrap();
        assert_eq!(reopened.forbidden_engine_ids().unwrap(), vec!["engine-first".to_string()]);
        store.set_enabled(&first.id, true).unwrap();
        assert!(store.forbidden_engine_ids().unwrap().is_empty());

        // Removed: the id stays known after the entry is gone, also when another is removed.
        store.forget(&first.id).unwrap();
        assert_eq!(store.forbidden_engine_ids().unwrap(), vec!["engine-first".to_string()]);
        store.set_enabled(&second.id, false).unwrap();
        assert_eq!(
            store.forbidden_engine_ids().unwrap(),
            vec!["engine-first".to_string(), "engine-second".to_string()]
        );
        store.forget(&second.id).unwrap();
        assert_eq!(
            ExtensionStore::new(root.path()).forbidden_engine_ids().unwrap(),
            vec!["engine-first".to_string(), "engine-second".to_string()]
        );

        // An extension that is switched on and has an id that was retired (the same manifest
        // key, added again) may run.
        let again = store.add_folder(source.path()).unwrap();
        store.record_engine_ids(&[loaded(&again, "engine-first")]);
        assert_eq!(store.forbidden_engine_ids().unwrap(), vec!["engine-second".to_string()]);

        // Recording the same ids again writes nothing new, and a list that cannot be read
        // is left alone.
        let before = fs::read_to_string(store.index_path()).unwrap();
        store.record_engine_ids(&[loaded(&again, "engine-first")]);
        assert_eq!(fs::read_to_string(store.index_path()).unwrap(), before);
        fs::write(store.index_path(), "{ damaged").unwrap();
        store.record_engine_ids(&[loaded(&again, "engine-other")]);
        assert_eq!(fs::read_to_string(store.index_path()).unwrap(), "{ damaged");
        assert!(store.forbidden_engine_ids().is_err());
    }

    #[test]
    fn a_refusal_nothing_read_before_the_tab_was_closed_is_on_the_next_list() {
        // Added with the tab closed; the tab is opened, the engine refuses the extension,
        // and the tab is closed again without Settings or the menu being opened. The pane
        // module keeps that engine's finished result (`last_extension_load`).
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let added = store.add_folder(source.path()).unwrap();
        let kept = browser::ExtensionLoad { asked: vec![store.folder(&added.id)], loaded: Vec::new() };

        // Settings is opened afterwards: no engine runs, nothing was remembered so far.
        let mut refused = HashSet::new();
        let view = engine_view(&store, &mut refused, false, None, Some(kept)).unwrap();
        assert!(!view.load_pending);
        assert!(view.extensions[0].problem.as_deref().unwrap().contains("did not load this extension"));
    }

    #[test]
    fn the_menu_says_whether_the_engine_has_answered() {
        let menu = serde_json::to_value(ExtensionMenu { entries: Vec::new(), load_pending: true }).unwrap();
        assert_eq!(menu["loadPending"], true);
        assert!(menu["entries"].as_array().unwrap().is_empty());
    }

    #[test]
    fn extension_folders_are_beside_the_profile_that_clear_browsing_data_empties() {
        let pane = browser::BrowserPane::new(PathBuf::from("/workspace/local-data/browser"));
        let store = ExtensionStore::new(pane.root());
        assert_eq!(store.dir(), Path::new("/workspace/local-data/browser").join("extensions"));
        assert!(store.dir().starts_with(pane.root()));
        assert!(!store.dir().starts_with(pane.data_dir()));
        assert!(!pane.data_dir().starts_with(store.dir()));
    }

    // --- the restart rule ---

    fn options(dirs: &[&str]) -> EngineOptions {
        engine_options_for(dirs.iter().map(PathBuf::from).collect())
    }

    #[test]
    fn with_no_extension_the_engine_starts_without_extension_support() {
        let root = tempfile::tempdir().unwrap();
        let store = ExtensionStore::new(root.path());
        let none = engine_options_for(store.enabled_dirs());
        assert_eq!(none, EngineOptions::default());
        assert!(!none.extensions_enabled);

        // Every extension switched off is the same as none added.
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let added = store.add_folder(source.path()).unwrap();
        assert!(engine_options_for(store.enabled_dirs()).extensions_enabled);
        store.set_enabled(&added.id, false).unwrap();
        assert_eq!(engine_options_for(store.enabled_dirs()), EngineOptions::default());
    }

    #[test]
    fn the_first_extension_and_the_last_one_restart_the_pane() {
        let none = options(&[]);
        let one = options(&["/data/browser/extensions/a"]);
        let two = options(&["/data/browser/extensions/a", "/data/browser/extensions/b"]);

        // Extension support goes on with the first one and off with the last one.
        assert_eq!(pane_effect(&none, &one), PaneEffect::Restart { support_changes: true });
        assert_eq!(pane_effect(&one, &none), PaneEffect::Restart { support_changes: true });
        // Another one, or one fewer, changes what the engine loads but not its support.
        assert_eq!(pane_effect(&one, &two), PaneEffect::Restart { support_changes: false });
        assert_eq!(pane_effect(&two, &one), PaneEffect::Restart { support_changes: false });
    }

    #[test]
    fn a_change_that_leaves_what_is_loaded_alone_does_not_restart_the_pane() {
        let none = options(&[]);
        let two = options(&["/data/browser/extensions/a", "/data/browser/extensions/b"]);
        let swapped = options(&["/data/browser/extensions/b", "/data/browser/extensions/a"]);
        assert_eq!(pane_effect(&none, &none), PaneEffect::Unchanged);
        assert_eq!(pane_effect(&two, &two), PaneEffect::Unchanged);
        assert_eq!(pane_effect(&two, &swapped), PaneEffect::Unchanged);
        // Folders listed while support is off are not loaded, so they change nothing.
        let off_with_folders = EngineOptions {
            extensions_enabled: false,
            extension_dirs: vec![PathBuf::from("/data/browser/extensions/a")],
        };
        assert_eq!(pane_effect(&none, &off_with_folders), PaneEffect::Unchanged);
    }

    #[test]
    fn removing_an_extension_that_is_switched_off_does_not_restart_the_pane() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let on = store.add_folder(source.path()).unwrap();
        let off = store.add_folder(source.path()).unwrap();
        store.set_enabled(&off.id, false).unwrap();

        let before = engine_options_for(store.enabled_dirs());
        store.forget(&off.id).unwrap();
        assert_eq!(pane_effect(&before, &engine_options_for(store.enabled_dirs())), PaneEffect::Unchanged);

        // Removing the last one that is on switches extension support off.
        store.forget(&on.id).unwrap();
        assert_eq!(
            pane_effect(&before, &engine_options_for(store.enabled_dirs())),
            PaneEffect::Restart { support_changes: true }
        );
    }

    #[test]
    fn a_page_of_an_extension_that_goes_away_is_not_kept() {
        let loaded = vec![
            browser::LoadedExtension {
                dir: PathBuf::from("/data/browser/extensions/a"),
                id: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
            },
            browser::LoadedExtension {
                dir: PathBuf::from("/data/browser/extensions/b"),
                id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb".to_string(),
            },
        ];
        let page_of_a = Url::parse("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html").unwrap();
        let site = Url::parse("https://example.com/").unwrap();
        let both = options(&["/data/browser/extensions/a", "/data/browser/extensions/b"]);
        let only_b = options(&["/data/browser/extensions/b"]);
        let none = options(&[]);

        // An ordinary page is shown again whatever changes.
        for after in [&both, &only_b, &none] {
            assert!(page_survives(&site, &loaded, after));
        }
        assert!(page_survives(&page_of_a, &loaded, &both));
        assert!(!page_survives(&page_of_a, &loaded, &only_b));
        assert!(!page_survives(&page_of_a, &loaded, &none));
        // A page of an extension the engine does not know is never kept.
        let unknown = Url::parse("chrome-extension://cccccccccccccccccccccccccccccccc/popup.html").unwrap();
        assert!(!page_survives(&unknown, &loaded, &both));
    }

    #[test]
    fn a_remembered_extension_page_is_dropped_while_the_tab_is_closed() {
        // A closed pane has no engine, so nothing is loaded and no id is known.
        let loaded: Vec<browser::LoadedExtension> = Vec::new();
        let remembered = Url::parse("chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html").unwrap();
        let site = Url::parse("https://example.com/docs").unwrap();
        // Switching off or removing the last extension, and one of several.
        for after in [options(&[]), options(&["/data/browser/extensions/b"])] {
            assert!(!page_survives(&remembered, &loaded, &after));
            // An ordinary page is where the tab opens again.
            assert!(page_survives(&site, &loaded, &after));
        }
    }

    // --- the menu ---

    #[test]
    fn the_menu_lists_every_extension_that_is_switched_on() {
        let root = tempfile::tempdir().unwrap();
        let source = tempfile::tempdir().unwrap();
        demo_extension(source.path());
        let store = ExtensionStore::new(root.path());
        let loaded = store.add_folder(source.path()).unwrap();
        let refused = store.add_folder(source.path()).unwrap();
        let off = store.add_folder(source.path()).unwrap();
        store.set_enabled(&off.id, false).unwrap();

        let engine_loaded: HashSet<PathBuf> = [store.folder(&loaded.id)].into_iter().collect();
        let menu = menu_entries(&store, &store.list().unwrap(), &engine_loaded);
        assert_eq!(menu.len(), 2);
        assert_eq!(menu[0].id, loaded.id);
        assert!(menu[0].loaded && menu[0].has_popup && menu[0].has_options);
        assert_eq!(menu[1].id, refused.id);
        assert!(!menu[1].loaded);
        assert!(menu_entries(&store, &[], &engine_loaded).is_empty());
    }

    #[test]
    fn a_page_of_an_extension_opens_at_its_own_address() {
        let url = extension_page_url("abcdefghijklmnopabcdefghijklmnop", "popup/index.html?from=menu").unwrap();
        assert_eq!(url.as_str(), "chrome-extension://abcdefghijklmnopabcdefghijklmnop/popup/index.html?from=menu");
        assert_eq!(url.scheme(), "chrome-extension");
        // The pane shows such a page only while extension support is on.
        let origins = browser::AppOrigins::default();
        assert_eq!(browser::destination_for(&url, &origins, true), browser::Destination::Pane);
        assert_eq!(browser::destination_for(&url, &origins, false), browser::Destination::Refused);

        assert!(extension_page_url("", "popup.html").is_err());
        assert!(extension_page_url("example.com", "popup.html").is_err());
        assert!(extension_page_url("abcdefghijklmnop", "https://example.com/").is_err());
        assert!(extension_page_url("abcdefghijklmnop", "../popup.html").is_err());
    }

    #[test]
    fn what_the_interface_receives_is_camel_case() {
        let info = ExtensionInfo {
            id: "0123456789abcdef".to_string(),
            name: "Demo Notes".to_string(),
            version: "1.4.2".to_string(),
            description: None,
            enabled: true,
            has_popup: true,
            has_options: false,
            problem: None,
        };
        let change = serde_json::to_value(ExtensionChange {
            extensions: vec![info.clone()],
            pane: PaneOutcome::NextOpen,
            subject: Some(info),
            not_loaded: vec!["Second".to_string()],
            folder_left: true,
            pane_error: Some("The page could not be started".to_string()),
            load_unconfirmed: true,
        })
        .unwrap();
        assert_eq!(change["pane"], "next_open");
        assert_eq!(change["paneError"], "The page could not be started");
        assert_eq!(change["loadUnconfirmed"], true);
        assert_eq!(serde_json::to_value(PaneOutcome::Failed).unwrap(), "failed");
        assert_eq!(change["extensions"][0]["hasPopup"], true);
        assert_eq!(change["notLoaded"][0], "Second");
        assert_eq!(change["folderLeft"], true);
        assert_eq!(serde_json::from_str::<AddSource>("\"zip\"").unwrap(), AddSource::Zip);
        assert_eq!(serde_json::from_str::<ExtensionPage>("\"options\"").unwrap(), ExtensionPage::Options);
        let entry = serde_json::to_value(ExtensionMenuEntry {
            id: "0123456789abcdef".to_string(),
            name: "Demo Notes".to_string(),
            has_popup: true,
            has_options: true,
            loaded: false,
        })
        .unwrap();
        assert_eq!(entry["hasOptions"], true);
    }
}
