//! Read-only file access for the Artifacts and Files tabs of the right rail.
//!
//! `preview_file` reads one file for display and never writes, lists or runs anything.
//!
//! - On a local host (loopback gateway address) the path is resolved and canonicalized, checked
//!   against the refused locations, opened once and read through a hard byte cap.
//! - On a remote host the bytes come from the optional `iris-gateway-bridge` route
//!   (`GET /api/iris/fs/read`), which applies the same rules on that computer. The host's bearer
//!   token is attached in Rust. A gateway without the route is reported as `no_bridge`.
//!
//! Every outcome is a `FilePreview` with a `status`; a refused or failed read is not an `Err`, so
//! the viewer can show the matching state.
//!
//! The Files tab of the right rail uses the second half of this module:
//!
//! - `list_dir` lists one folder, one level deep, for a tree that asks for a folder's children
//!   only when it is expanded. A remote host answers through `GET /api/iris/fs/tree`.
//! - `git_status` reports the changed files below a folder by running `git status` there
//!   (`GET /api/iris/fs/git-status` on a remote host). Nothing is written: optional index locks
//!   are off and the repository's own file-system monitor hook is not run.
//! - `open_folder_in_file_manager` shows a folder of this computer in the platform file manager.

use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use crate::inline_media::{is_denied_path, strip_file_scheme};
use base64::Engine;
use directories::BaseDirs;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const PREVIEW_ROUTE: &str = "/api/iris/fs/read";
const MAX_PATH_CHARS: usize = 4096;
/// Largest text file (Markdown, HTML, code, diffs) read for a preview: 2 MB.
pub const MAX_TEXT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
/// Largest image or PDF read for a preview: 25 MB.
pub const MAX_BINARY_PREVIEW_BYTES: usize = 25 * 1024 * 1024;
/// How much of a text file is inspected for NUL bytes before it is treated as text.
const BINARY_SNIFF_BYTES: usize = 8192;

/// File names that hold private keys, key stores or saved sign-in details, refused whatever folder they are in.
const SECRET_FILE_NAMES: &[&str] = &[
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
];
const SECRET_FILE_EXTS: &[&str] = &["pem", "key", "pfx", "p12", "kdbx", "keystore", "jks"];

/// Formats that are known not to be text and that the viewer cannot draw.
const UNSUPPORTED_BINARY_EXTS: &[&str] = &[
    "zip", "tar", "gz", "tgz", "bz2", "xz", "7z", "rar", "exe", "dll", "so", "dylib", "bin", "msi",
    "dmg", "iso", "class", "jar", "wasm", "o", "obj", "lib", "a", "pyc", "doc", "docx", "xls",
    "xlsx", "ppt", "pptx", "odt", "ods", "odp", "epub", "mp3", "wav", "ogg", "oga", "opus", "m4a",
    "aac", "flac", "mp4", "m4v", "mov", "webm", "mkv", "ogv", "avi", "ttf", "otf", "woff", "woff2",
    "psd", "sqlite", "db", "tif", "tiff", "heic",
];

/// How a file is read, decided from its extension.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewClass {
    /// Read as UTF-8 text, up to `MAX_TEXT_PREVIEW_BYTES`.
    Text,
    /// Read as bytes of the given media type, up to `MAX_BINARY_PREVIEW_BYTES`.
    Binary(&'static str),
    /// A known binary format with no viewer.
    Unsupported,
}

fn extension_of(path: &Path) -> String {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default()
}

pub fn classify_preview(path: &Path) -> PreviewClass {
    let ext = extension_of(path);
    match ext.as_str() {
        "png" => PreviewClass::Binary("image/png"),
        "jpg" | "jpeg" => PreviewClass::Binary("image/jpeg"),
        "gif" => PreviewClass::Binary("image/gif"),
        "webp" => PreviewClass::Binary("image/webp"),
        "bmp" => PreviewClass::Binary("image/bmp"),
        "avif" => PreviewClass::Binary("image/avif"),
        "ico" => PreviewClass::Binary("image/x-icon"),
        "svg" => PreviewClass::Binary("image/svg+xml"),
        "pdf" => PreviewClass::Binary("application/pdf"),
        other if UNSUPPORTED_BINARY_EXTS.contains(&other) => PreviewClass::Unsupported,
        _ => PreviewClass::Text,
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FilePreview {
    /// `ok`, `missing`, `too_large`, `unsupported`, `denied`, `invalid`, `no_bridge`,
    /// `unreachable` or `error`.
    pub status: String,
    pub name: String,
    /// The file that was read: the canonical path on a local host, the requested path joined to
    /// its base folder on a remote one.
    pub path: String,
    pub size: Option<u64>,
    /// The byte limit that applied to this file.
    pub limit: Option<u64>,
    /// `text` (`content` is the file's text) or `base64` (`content` is its bytes).
    pub encoding: Option<String>,
    pub content: Option<String>,
    pub mime: Option<String>,
    /// True when the file is on this computer.
    pub local: bool,
    pub reason: Option<String>,
}

impl FilePreview {
    fn failed(status: &str, name: &str, path: &str, local: bool, reason: impl Into<String>) -> Self {
        Self {
            status: status.to_string(),
            name: name.to_string(),
            path: path.to_string(),
            size: None,
            limit: None,
            encoding: None,
            content: None,
            mime: None,
            local,
            reason: Some(reason.into()),
        }
    }

    fn too_large(name: &str, path: &str, local: bool, size: Option<u64>, limit: usize) -> Self {
        let mut preview = Self::failed(
            "too_large",
            name,
            path,
            local,
            format!("This file is larger than the {} a preview reads.", format_limit(limit)),
        );
        preview.size = size;
        preview.limit = Some(limit as u64);
        preview
    }
}

fn format_limit(bytes: usize) -> String {
    const MB: usize = 1024 * 1024;
    if bytes >= MB {
        format!("{} MB", bytes / MB)
    } else if bytes >= 1024 {
        format!("{} KB", bytes / 1024)
    } else {
        format!("{bytes} bytes")
    }
}

fn filename_of(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or("file")
        .to_string()
}

/// A path as it is shown: Windows extended-length prefixes removed.
fn display_path(path: &Path) -> String {
    let text = path.to_string_lossy();
    if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{rest}");
    }
    let shown = text.strip_prefix(r"\\?\").unwrap_or(&text);
    // A path that was never made canonical (a missing file) can mix both separators on Windows.
    if cfg!(windows) {
        shown.replace('/', "\\")
    } else {
        shown.to_string()
    }
}

fn is_network_path(text: &str) -> bool {
    text.starts_with("\\\\") || text.starts_with("//")
}

fn is_plain_text_path(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_PATH_CHARS && !text.contains('\0')
}

/// Whether a file holds a private key or a key store, judged by its name.
fn is_secret_file(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.to_ascii_lowercase())
        .unwrap_or_default();
    SECRET_FILE_NAMES.contains(&name.as_str())
        || SECRET_FILE_EXTS.contains(&extension_of(path).as_str())
}

/// Turn a requested path into an absolute one. A relative path is joined to `base`, which must
/// itself be absolute. Network (UNC) paths are refused so a link in a chat cannot make the
/// computer authenticate to a file server.
fn resolve_local_target(raw: &str, base: Option<&str>) -> Result<PathBuf, &'static str> {
    let cleaned = strip_file_scheme(raw);
    if !is_plain_text_path(&cleaned) {
        return Err("This is not a valid file path.");
    }
    if is_network_path(&cleaned) {
        return Err("Files on a network share are not previewed.");
    }
    if cleaned == "~" || cleaned.starts_with("~/") || cleaned.starts_with("~\\") {
        let home = BaseDirs::new()
            .ok_or("The home folder could not be found.")?
            .home_dir()
            .to_path_buf();
        let rest = cleaned.get(2..).unwrap_or("");
        return Ok(if rest.is_empty() { home } else { home.join(rest) });
    }
    let path = PathBuf::from(&cleaned);
    if path.is_absolute() {
        return Ok(path);
    }
    // `C:name` and `\name` are relative to a drive's current folder on Windows: refuse them
    // instead of guessing.
    if path.has_root() || path.components().next().is_some_and(|c| matches!(c, std::path::Component::Prefix(_))) {
        return Err("This is not a valid file path.");
    }
    let base = base.map(str::trim).filter(|b| !b.is_empty());
    let Some(base) = base else {
        return Err("This path is relative and the session has no project folder to look in.");
    };
    if !is_plain_text_path(base) || is_network_path(base) {
        return Err("The session's project folder is not a valid path.");
    }
    let base_path = PathBuf::from(base);
    if !base_path.is_absolute() {
        return Err("The session's project folder is not a valid path.");
    }
    Ok(base_path.join(path))
}

/// Read a file on this computer for a preview, with the default limits.
pub fn read_local_preview(raw_path: &str, base: Option<&str>) -> FilePreview {
    read_local_preview_with_limits(
        raw_path,
        base,
        MAX_TEXT_PREVIEW_BYTES,
        MAX_BINARY_PREVIEW_BYTES,
    )
}

/// `read_local_preview` with explicit limits, so the limits can be tested with small files.
pub fn read_local_preview_with_limits(
    raw_path: &str,
    base: Option<&str>,
    text_limit: usize,
    binary_limit: usize,
) -> FilePreview {
    let requested = strip_file_scheme(raw_path);
    let fallback_name = filename_of(&requested);
    let fail = |status: &str, reason: &str| {
        FilePreview::failed(status, &fallback_name, &requested, true, reason)
    };

    let target = match resolve_local_target(raw_path, base) {
        Ok(path) => path,
        Err(reason) => return fail("invalid", reason),
    };
    let canonical = match fs::canonicalize(&target) {
        Ok(path) => path,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return FilePreview::failed(
                "missing",
                &fallback_name,
                &display_path(&target),
                true,
                "This file was not found. It may have been moved, renamed or deleted.",
            );
        }
        Err(_) => return fail("error", "This file could not be accessed."),
    };

    // Everything below is decided from the canonical target, never from the name of a link.
    let shown = display_path(&canonical);
    let name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .map(ToString::to_string)
        .unwrap_or_else(|| fallback_name.clone());
    let fail = |status: &str, reason: &str| FilePreview::failed(status, &name, &shown, true, reason);

    if is_denied_path(&canonical) || is_secret_file(&canonical) {
        return fail(
            "denied",
            "Iris does not open files that usually hold passwords or keys.",
        );
    }

    // Checked before opening: opening a folder fails with a permission error on Windows.
    if canonical.is_dir() {
        return fail("invalid", "This path is a folder, not a file.");
    }

    let class = classify_preview(&canonical);
    if class == PreviewClass::Unsupported {
        return fail("unsupported", "Iris has no viewer for this kind of file.");
    }

    let file = match File::open(&canonical) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return fail(
                "missing",
                "This file was not found. It may have been moved, renamed or deleted.",
            );
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return fail("denied", "This file cannot be read with your account's permissions.");
        }
        Err(_) => return fail("error", "This file could not be read."),
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return fail("error", "This file could not be read."),
    };
    if !meta.is_file() {
        return fail("invalid", "This path is a folder, not a file.");
    }

    let limit = match class {
        PreviewClass::Binary(_) => binary_limit,
        _ => text_limit,
    };
    let size = meta.len();
    if size > limit as u64 {
        return FilePreview::too_large(&name, &shown, true, Some(size), limit);
    }

    // Bounded read from the handle that was checked, so a file that grows cannot pass the limit.
    let mut bytes = Vec::with_capacity(size as usize);
    if file.take(limit as u64 + 1).read_to_end(&mut bytes).is_err() {
        return fail("error", "This file could not be read.");
    }
    if bytes.len() > limit {
        return FilePreview::too_large(&name, &shown, true, None, limit);
    }

    finish_preview(&name, &shown, true, class, bytes, limit)
}

/// Build the answer from bytes that passed every check.
fn finish_preview(
    name: &str,
    path: &str,
    local: bool,
    class: PreviewClass,
    bytes: Vec<u8>,
    limit: usize,
) -> FilePreview {
    let size = bytes.len() as u64;
    let (encoding, content, mime) = match class {
        PreviewClass::Binary(mime) => (
            "base64",
            base64::engine::general_purpose::STANDARD.encode(&bytes),
            Some(mime.to_string()),
        ),
        _ => {
            let sniff = &bytes[..bytes.len().min(BINARY_SNIFF_BYTES)];
            if sniff.contains(&0) {
                return FilePreview::failed(
                    "unsupported",
                    name,
                    path,
                    local,
                    "This looks like a binary file, which Iris has no viewer for.",
                );
            }
            match String::from_utf8(bytes) {
                Ok(text) => {
                    let text = text.strip_prefix('\u{feff}').map(str::to_string).unwrap_or(text);
                    ("text", text, None)
                }
                Err(_) => {
                    return FilePreview::failed(
                        "unsupported",
                        name,
                        path,
                        local,
                        "This file is not UTF-8 text, so Iris cannot show it.",
                    );
                }
            }
        }
    };
    FilePreview {
        status: "ok".to_string(),
        name: name.to_string(),
        path: path.to_string(),
        size: Some(size),
        limit: Some(limit as u64),
        encoding: Some(encoding.to_string()),
        content: Some(content),
        mime,
        local,
        reason: None,
    }
}

/// The path a remote host is asked for, as it is shown: a relative path joined to its base with
/// the separator the base uses.
fn remote_display_path(path: &str, base: Option<&str>) -> String {
    let absolute = path.starts_with('/')
        || path.starts_with('~')
        || path.as_bytes().get(1) == Some(&b':')
        || path.starts_with('\\');
    match base.map(str::trim).filter(|b| !b.is_empty()) {
        Some(base) if !absolute => {
            let separator = if base.contains('\\') && !base.contains('/') { '\\' } else { '/' };
            format!("{}{separator}{path}", base.trim_end_matches(['/', '\\']))
        }
        _ => path.to_string(),
    }
}

/// Status and reason for an answer of the remote route that is not a success.
fn classify_remote_failure(status: u16, body: &Value) -> (&'static str, String) {
    let from_bridge =
        body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
    let bridge_message = || {
        body.pointer("/error/message")
            .and_then(Value::as_str)
            .map(|m| m.chars().take(200).collect::<String>())
    };
    match status {
        404 | 405 | 501 if !from_bridge => (
            "no_bridge",
            "This host's gateway does not offer file previews. Install or update the optional \
             iris-gateway-bridge plugin on that host to read its files here."
                .to_string(),
        ),
        404 => (
            "missing",
            "This file was not found on the host. It may have been moved, renamed or deleted."
                .to_string(),
        ),
        403 => (
            "denied",
            bridge_message().unwrap_or_else(|| "The host refused to open this file.".to_string()),
        ),
        413 => ("too_large", "This file is larger than a preview reads.".to_string()),
        415 => ("unsupported", "Iris has no viewer for this kind of file.".to_string()),
        400 => (
            "invalid",
            bridge_message().unwrap_or_else(|| "This is not a valid file path.".to_string()),
        ),
        401 => ("error", "The host rejected the access token.".to_string()),
        _ => (
            "error",
            bridge_message().unwrap_or_else(|| format!("The host answered with HTTP {status}.")),
        ),
    }
}

/// Read one file for the Artifacts tab: from disk for an agent on this computer, through the
/// bridge plugin for an agent on another one.
pub async fn preview_file(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    base: Option<&str>,
) -> Result<FilePreview, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let path = raw_path.to_string();
        let base = base.map(ToString::to_string);
        return tokio::task::spawn_blocking(move || read_local_preview(&path, base.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }

    let cleaned = strip_file_scheme(raw_path);
    let name = filename_of(&cleaned);
    let shown = remote_display_path(&cleaned, base);
    let fail = |status: &str, reason: &str| FilePreview::failed(status, &name, &shown, false, reason);
    if !is_plain_text_path(&cleaned) || is_network_path(&cleaned) {
        return Ok(fail("invalid", "This is not a valid file path."));
    }
    let class = classify_preview(Path::new(&cleaned));
    if class == PreviewClass::Unsupported {
        return Ok(fail("unsupported", "Iris has no viewer for this kind of file."));
    }
    let limit = match class {
        PreviewClass::Binary(_) => MAX_BINARY_PREVIEW_BYTES,
        _ => MAX_TEXT_PREVIEW_BYTES,
    };
    let limit_text = limit.to_string();
    let mut query: Vec<(&str, &str)> = vec![("path", cleaned.as_str()), ("max", limit_text.as_str())];
    let base = base.map(str::trim).filter(|b| !b.is_empty() && is_plain_text_path(b));
    if let Some(base) = base {
        query.push(("base", base));
    }

    let (status, _content_type, body) = match gateway
        .agent_get_bytes(cfg, agent_id, PREVIEW_ROUTE, &query, limit)
        .await
    {
        Ok(answer) => answer,
        Err(GatewayError::Api { status: 413, .. }) => {
            return Ok(FilePreview::too_large(&name, &shown, false, None, limit));
        }
        Err(_) => {
            return Ok(fail(
                "unreachable",
                "The host could not be reached. Check that its gateway is running, then try again.",
            ));
        }
    };

    if !(200..300).contains(&status) {
        let json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let (kind, reason) = classify_remote_failure(status, &json);
        if kind == "too_large" {
            return Ok(FilePreview::too_large(&name, &shown, false, None, limit));
        }
        return Ok(fail(kind, &reason));
    }
    Ok(finish_preview(&name, &shown, false, class, body, limit))
}

// --- Files tab: folder listing -------------------------------------------------------------

const TREE_ROUTE: &str = "/api/iris/fs/tree";
const GIT_STATUS_ROUTE: &str = "/api/iris/fs/git-status";
/// Most entries of one folder that are listed.
pub const MAX_DIR_ENTRIES: usize = 2000;
/// Most changed paths a git status answer carries.
pub const MAX_GIT_ENTRIES: usize = 5000;
/// Most bytes of `git status` output that are read.
const MAX_GIT_OUTPUT_BYTES: u64 = 4 * 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Names the tree hides until hidden entries are asked for: version-control data, dependencies
/// and build output.
pub const HIDDEN_NAMES: &[&str] = &[".git", "node_modules", "target", "__pycache__"];

/// Whether an entry is hidden by default, judged by its name alone.
pub fn is_hidden_name(name: &str) -> bool {
    HIDDEN_NAMES.contains(&name.to_ascii_lowercase().as_str())
}

#[cfg(windows)]
fn has_hidden_attribute(meta: &fs::Metadata) -> bool {
    use std::os::windows::fs::MetadataExt;
    const HIDDEN_OR_SYSTEM: u32 = 0x2 | 0x4;
    meta.file_attributes() & HIDDEN_OR_SYSTEM != 0
}

#[cfg(not(windows))]
fn has_hidden_attribute(_meta: &fs::Metadata) -> bool {
    false
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirEntry {
    pub name: String,
    /// Full path on the host the folder is on.
    pub path: String,
    /// `file` or `folder`.
    pub kind: String,
    pub size: Option<u64>,
    /// Hidden until the tree is asked to show hidden entries.
    pub hidden: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirListing {
    /// `ok`, `missing`, `denied`, `invalid`, `no_bridge`, `unreachable` or `error`.
    pub status: String,
    /// The folder that was listed: canonical on a local host.
    pub path: String,
    pub name: String,
    /// Folders first, each group by name.
    pub entries: Vec<DirEntry>,
    /// True when the folder holds more than `MAX_DIR_ENTRIES` entries.
    pub truncated: bool,
    pub local: bool,
    pub reason: Option<String>,
}

impl DirListing {
    fn failed(status: &str, path: &str, local: bool, reason: impl Into<String>) -> Self {
        Self {
            status: status.to_string(),
            path: path.to_string(),
            name: filename_of(path),
            entries: Vec::new(),
            truncated: false,
            local,
            reason: Some(reason.into()),
        }
    }
}

/// Why a folder on this computer is not used, as a status and a sentence.
type FolderProblem = (&'static str, &'static str);

/// The canonical folder a request names: an absolute path that exists, is a folder, is not on a
/// network share and is not one of the refused locations.
fn resolve_local_folder(raw: &str) -> Result<PathBuf, FolderProblem> {
    let target = resolve_local_target(raw, None).map_err(|reason| {
        if reason.contains("relative") {
            ("invalid", "The folder path must be a full path.")
        } else if reason.contains("network share") {
            ("invalid", "Folders on a network share are not listed.")
        } else {
            ("invalid", "This is not a valid folder path.")
        }
    })?;
    let canonical = fs::canonicalize(&target).map_err(|e| match e.kind() {
        std::io::ErrorKind::NotFound => (
            "missing",
            "This folder was not found. It may have been moved, renamed or deleted.",
        ),
        std::io::ErrorKind::PermissionDenied => (
            "denied",
            "This folder cannot be opened with your account's permissions.",
        ),
        _ => ("error", "This folder could not be accessed."),
    })?;
    if is_denied_path(&canonical) {
        return Err(("denied", "Iris does not list folders that usually hold passwords or keys."));
    }
    if !canonical.is_dir() {
        return Err(("invalid", "This path is a file, not a folder."));
    }
    Ok(canonical)
}

/// Folders first, then by name without regard to case.
fn sort_entries(entries: &mut [DirEntry]) {
    entries.sort_by_cached_key(|e| (e.kind != "folder", e.name.to_lowercase(), e.name.clone()));
}

/// List one folder on this computer, one level deep.
pub fn list_local_dir(raw_path: &str) -> DirListing {
    list_local_dir_with_limit(raw_path, MAX_DIR_ENTRIES)
}

/// `list_local_dir` with an explicit entry limit, so the limit can be tested with a small folder.
pub fn list_local_dir_with_limit(raw_path: &str, limit: usize) -> DirListing {
    let requested = strip_file_scheme(raw_path);
    let folder = match resolve_local_folder(raw_path) {
        Ok(folder) => folder,
        Err((status, reason)) => return DirListing::failed(status, &requested, true, reason),
    };
    let shown = display_path(&folder);
    let reader = match fs::read_dir(&folder) {
        Ok(reader) => reader,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return DirListing::failed(
                "denied",
                &shown,
                true,
                "This folder cannot be opened with your account's permissions.",
            );
        }
        Err(_) => return DirListing::failed("error", &shown, true, "This folder could not be listed."),
    };

    let mut entries = Vec::new();
    for entry in reader.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name.is_empty() {
            continue;
        }
        let path = entry.path();
        // What a link points at decides whether it is a folder; the link itself whether it is hidden.
        let own = entry.metadata().ok();
        let target = fs::metadata(&path).ok();
        let is_dir = target.as_ref().is_some_and(fs::Metadata::is_dir);
        entries.push(DirEntry {
            hidden: is_hidden_name(&name) || own.as_ref().is_some_and(has_hidden_attribute),
            kind: if is_dir { "folder" } else { "file" }.to_string(),
            size: target.filter(|m| m.is_file()).map(|m| m.len()),
            path: display_path(&path),
            name,
        });
    }
    sort_entries(&mut entries);
    let truncated = entries.len() > limit;
    entries.truncate(limit);
    DirListing {
        status: "ok".to_string(),
        name: filename_of(&shown),
        path: shown,
        entries,
        truncated,
        local: true,
        reason: None,
    }
}

fn bridge_error<'a>(body: &'a Value) -> Option<(&'a str, String)> {
    if body.pointer("/error/type").and_then(Value::as_str) != Some("iris_bridge_error") {
        return None;
    }
    let code = body.pointer("/error/code").and_then(Value::as_str).unwrap_or("");
    let message = body
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(|m| m.chars().take(200).collect::<String>())
        .unwrap_or_default();
    Some((code, message))
}

/// Status and reason for an answer of the remote folder route that is not a success.
fn classify_remote_tree_failure(status: u16, body: &Value) -> (&'static str, String) {
    let or = |message: String, fallback: &str| {
        if message.is_empty() { fallback.to_string() } else { message }
    };
    match (status, bridge_error(body)) {
        (404 | 405 | 501, None) => (
            "no_bridge",
            "This host's gateway does not list files. Install or update the optional \
             iris-gateway-bridge plugin on that host to browse its files here."
                .to_string(),
        ),
        (401, None) => ("error", "The host rejected the access token.".to_string()),
        (_, None) => ("error", format!("The host answered with HTTP {status}.")),
        (404, Some(_)) => (
            "missing",
            "This folder was not found on the host. It may have been moved, renamed or deleted."
                .to_string(),
        ),
        (403, Some((_, message))) => ("denied", or(message, "The host refused to list this folder.")),
        (400, Some((_, message))) => ("invalid", or(message, "This is not a valid folder path.")),
        (_, Some((_, message))) => ("error", or(message, "The host could not list this folder.")),
    }
}

fn json_text(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .filter(|s| is_plain_text_path(s))
        .map(ToString::to_string)
}

/// Read the remote folder route's answer. `None` when it is not what the plugin sends.
fn parse_remote_listing(body: &Value) -> Option<DirListing> {
    let path = json_text(body.get("path"))?;
    let mut entries = Vec::new();
    for raw in body.get("entries")?.as_array()?.iter().take(MAX_DIR_ENTRIES) {
        let (Some(name), Some(entry_path)) = (json_text(raw.get("name")), json_text(raw.get("path")))
        else {
            continue;
        };
        let is_dir = raw.get("kind").and_then(Value::as_str) == Some("folder");
        entries.push(DirEntry {
            hidden: raw.get("hidden").and_then(Value::as_bool).unwrap_or(false) || is_hidden_name(&name),
            kind: if is_dir { "folder" } else { "file" }.to_string(),
            size: raw.get("size").and_then(Value::as_u64).filter(|_| !is_dir),
            path: entry_path,
            name,
        });
    }
    sort_entries(&mut entries);
    Some(DirListing {
        status: "ok".to_string(),
        name: json_text(body.get("name")).unwrap_or_else(|| filename_of(&path)),
        path,
        entries,
        truncated: body.get("truncated").and_then(Value::as_bool).unwrap_or(false),
        local: false,
        reason: None,
    })
}

const HOST_UNREACHABLE: &str =
    "The host could not be reached. Check that its gateway is running, then try again.";

/// List one folder for the Files tab: from disk for an agent on this computer, through the bridge
/// plugin for an agent on another one.
pub async fn list_dir(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
) -> Result<DirListing, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let path = raw_path.to_string();
        return tokio::task::spawn_blocking(move || list_local_dir(&path))
            .await
            .map_err(|e| e.to_string());
    }

    let cleaned = strip_file_scheme(raw_path);
    let fail = |status: &str, reason: &str| DirListing::failed(status, &cleaned, false, reason);
    if !is_plain_text_path(&cleaned) || is_network_path(&cleaned) {
        return Ok(fail("invalid", "This is not a valid folder path."));
    }
    let (status, body) = match gateway
        .agent_call_raw(cfg, agent_id, Method::GET, TREE_ROUTE, &[("path", cleaned.as_str())])
        .await
    {
        Ok(answer) => answer,
        Err(_) => return Ok(fail("unreachable", HOST_UNREACHABLE)),
    };
    if !(200..300).contains(&status) {
        let (kind, reason) = classify_remote_tree_failure(status, &body);
        return Ok(fail(kind, &reason));
    }
    Ok(parse_remote_listing(&body)
        .unwrap_or_else(|| fail("error", "The host sent an answer Iris could not read.")))
}

// --- Files tab: git status -----------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitFileStatus {
    /// Path below the folder that was asked about, with forward slashes and no trailing slash.
    pub path: String,
    /// `modified`, `added`, `untracked` or `deleted`.
    pub status: String,
    /// True for an untracked folder, which stands for everything inside it.
    pub dir: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusOutcome {
    /// `ok`, `not_a_repo` (also: no folder, or a refused one), `unavailable` (git is not
    /// installed, did not finish in time, or the host has no such route) or `error`.
    pub status: String,
    pub entries: Vec<GitFileStatus>,
    pub truncated: bool,
}

impl GitStatusOutcome {
    fn without_entries(status: &str) -> Self {
        Self { status: status.to_string(), entries: Vec::new(), truncated: false }
    }
}

/// The status a two-letter porcelain code stands for; `None` for an ignored file.
fn classify_porcelain_code(x: u8, y: u8) -> Option<&'static str> {
    Some(match (x, y) {
        (b'!', b'!') => return None,
        (b'?', b'?') => "untracked",
        // Unmerged paths are files with conflicts to resolve.
        (b'U', _) | (_, b'U') | (b'A', b'A') | (b'D', b'D') => "modified",
        (_, b'D') | (b'D', _) => "deleted",
        (b'A', _) | (_, b'A') => "added",
        _ => "modified",
    })
}

/// Read the output of `git status --porcelain=v1 -z`.
///
/// Git names paths from the top of the repository; `prefix` is the asked folder's own path
/// below that top (`git rev-parse --show-prefix`, empty or ending in `/`) and is removed, so the
/// answer is relative to the asked folder. Paths outside it are dropped.
pub fn parse_porcelain_status(output: &[u8], prefix: &str, limit: usize) -> (Vec<GitFileStatus>, bool) {
    let mut entries = Vec::new();
    let mut truncated = false;
    let mut records = output.split(|b| *b == 0);
    while let Some(record) = records.next() {
        if record.len() < 4 || record[2] != b' ' {
            continue;
        }
        let (x, y) = (record[0], record[1]);
        // A rename or copy is followed by the path it came from, as a record of its own.
        if matches!(x, b'R' | b'C') || matches!(y, b'R' | b'C') {
            records.next();
        }
        let Some(status) = classify_porcelain_code(x, y) else {
            continue;
        };
        let full = String::from_utf8_lossy(&record[3..]);
        let Some(below) = full.strip_prefix(prefix) else {
            continue;
        };
        let dir = below.ends_with('/');
        let path = below.trim_end_matches('/');
        if path.is_empty() {
            continue;
        }
        if entries.len() >= limit {
            truncated = true;
            break;
        }
        entries.push(GitFileStatus { path: path.to_string(), status: status.to_string(), dir });
    }
    (entries, truncated)
}

enum GitRun {
    Done { success: bool, stdout: Vec<u8> },
    /// Git is not installed, or did not finish in time.
    Unavailable,
}

/// Run git in `folder` and collect its output, without ever writing to the repository: optional
/// index locks are off and a file-system monitor hook named by the repository's config is not run.
fn run_git(folder: &Path, args: &[&str], timeout: Duration) -> GitRun {
    let mut cmd = Command::new("git");
    cmd.arg("--no-optional-locks")
        .args(["-c", "core.fsmonitor=false", "-c", "core.quotepath=false"])
        .arg("-C")
        .arg(folder)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let Ok(mut child) = cmd.spawn() else {
        return GitRun::Unavailable;
    };
    let Some(stdout) = child.stdout.take() else {
        let _ = child.kill();
        return GitRun::Unavailable;
    };
    // Read on a thread so a large answer cannot fill the pipe and stall git.
    let reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(MAX_GIT_OUTPUT_BYTES).read_to_end(&mut bytes);
        bytes
    });
    let started = Instant::now();
    let success = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if started.elapsed() < timeout => std::thread::sleep(Duration::from_millis(15)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return GitRun::Unavailable;
            }
        }
    };
    GitRun::Done { success, stdout: reader.join().unwrap_or_default() }
}

/// The changed files below a folder on this computer.
pub fn local_git_status(raw_path: &str) -> GitStatusOutcome {
    let Ok(folder) = resolve_local_folder(raw_path) else {
        return GitStatusOutcome::without_entries("not_a_repo");
    };
    let prefix = match run_git(&folder, &["rev-parse", "--show-prefix"], GIT_TIMEOUT) {
        GitRun::Unavailable => return GitStatusOutcome::without_entries("unavailable"),
        GitRun::Done { success: false, .. } => return GitStatusOutcome::without_entries("not_a_repo"),
        GitRun::Done { stdout, .. } => String::from_utf8_lossy(&stdout).trim().to_string(),
    };
    let args = ["status", "--porcelain=v1", "-z", "--untracked-files=normal", "--", "."];
    match run_git(&folder, &args, GIT_TIMEOUT) {
        GitRun::Unavailable => GitStatusOutcome::without_entries("unavailable"),
        GitRun::Done { success: false, .. } => GitStatusOutcome::without_entries("error"),
        GitRun::Done { stdout, .. } => {
            let (entries, truncated) = parse_porcelain_status(&stdout, &prefix, MAX_GIT_ENTRIES);
            GitStatusOutcome { status: "ok".to_string(), entries, truncated }
        }
    }
}

/// Read the remote git status route's answer.
fn parse_remote_git_status(body: &Value) -> GitStatusOutcome {
    let status = match body.get("status").and_then(Value::as_str) {
        Some("ok") => "ok",
        Some("not_a_repo") => "not_a_repo",
        Some("unavailable") => "unavailable",
        _ => "error",
    };
    let mut entries = Vec::new();
    if let Some(list) = body.get("entries").and_then(Value::as_array) {
        for raw in list.iter().take(MAX_GIT_ENTRIES) {
            let Some(path) = json_text(raw.get("path")) else {
                continue;
            };
            let kind = match raw.get("status").and_then(Value::as_str) {
                Some("modified") => "modified",
                Some("added") => "added",
                Some("untracked") => "untracked",
                Some("deleted") => "deleted",
                _ => continue,
            };
            entries.push(GitFileStatus {
                path,
                status: kind.to_string(),
                dir: raw.get("dir").and_then(Value::as_bool).unwrap_or(false),
            });
        }
    }
    GitStatusOutcome {
        status: status.to_string(),
        entries,
        truncated: body.get("truncated").and_then(Value::as_bool).unwrap_or(false),
    }
}

/// The changed files below a folder, for the dots of the Files tab. A host that cannot say (no
/// git, no plugin, not reachable) answers `unavailable`, and the tree shows no dots.
pub async fn git_status(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
) -> Result<GitStatusOutcome, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let path = raw_path.to_string();
        return tokio::task::spawn_blocking(move || local_git_status(&path))
            .await
            .map_err(|e| e.to_string());
    }
    let cleaned = strip_file_scheme(raw_path);
    if !is_plain_text_path(&cleaned) || is_network_path(&cleaned) {
        return Ok(GitStatusOutcome::without_entries("not_a_repo"));
    }
    let answer = gateway
        .agent_call_raw(cfg, agent_id, Method::GET, GIT_STATUS_ROUTE, &[("path", cleaned.as_str())])
        .await;
    Ok(match answer {
        Ok((status, body)) if (200..300).contains(&status) => parse_remote_git_status(&body),
        _ => GitStatusOutcome::without_entries("unavailable"),
    })
}

// --- Files tab: the platform file manager --------------------------------------------------

/// Program and argument that show a folder in the platform file manager.
fn file_manager_command(folder: &Path) -> (&'static str, String) {
    let program = if cfg!(target_os = "windows") {
        "explorer.exe"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    (program, display_path(folder))
}

/// The folder `open_folder_in_file_manager` would show, after every check.
fn folder_to_show(cfg: &IrisConfig, agent_id: &str, raw_path: &str) -> Result<PathBuf, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if !is_local_base_url(&host.base_url) {
        return Err("Only folders on this computer can be opened in the file manager.".to_string());
    }
    resolve_local_folder(raw_path).map_err(|(_, reason)| reason.to_string())
}

/// Show a folder of this computer in the platform file manager. The path is only ever handed
/// over as a folder to show: it must exist, be a folder and pass the same checks as a listing.
pub fn open_folder_in_file_manager(cfg: &IrisConfig, agent_id: &str, raw_path: &str) -> Result<(), String> {
    let folder = folder_to_show(cfg, agent_id, raw_path)?;
    let (program, arg) = file_manager_command(&folder);
    Command::new(program)
        .arg(arg)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the folder with {program}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tempfile::tempdir;

    fn path_text(path: &Path) -> String {
        path.to_str().unwrap().to_string()
    }

    #[test]
    fn classifies_files_by_extension() {
        assert_eq!(classify_preview(Path::new("/workspace/demo-app/README.md")), PreviewClass::Text);
        assert_eq!(classify_preview(Path::new("/workspace/demo-app/Makefile")), PreviewClass::Text);
        assert_eq!(
            classify_preview(Path::new("/workspace/demo-app/logo.SVG")),
            PreviewClass::Binary("image/svg+xml")
        );
        assert_eq!(
            classify_preview(Path::new("/workspace/demo-app/report.pdf")),
            PreviewClass::Binary("application/pdf")
        );
        assert_eq!(
            classify_preview(Path::new("/workspace/demo-app/bundle.zip")),
            PreviewClass::Unsupported
        );
    }

    #[test]
    fn reads_text_with_its_canonical_path_and_strips_a_byte_order_mark() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("notes.md");
        fs::write(&file, "\u{feff}# Notes\n\nHello.\n").unwrap();

        let preview = read_local_preview(&path_text(&file), None);
        assert_eq!(preview.status, "ok");
        assert_eq!(preview.name, "notes.md");
        assert_eq!(preview.encoding.as_deref(), Some("text"));
        assert_eq!(preview.content.as_deref(), Some("# Notes\n\nHello.\n"));
        assert_eq!(preview.limit, Some(MAX_TEXT_PREVIEW_BYTES as u64));
        assert!(preview.local);
        assert!(!preview.path.starts_with(r"\\?\"));
        assert!(preview.path.ends_with("notes.md"));
    }

    #[test]
    fn reads_images_and_pdf_files_as_base64_with_a_media_type() {
        let dir = tempdir().unwrap();
        let pdf = dir.path().join("report.pdf");
        fs::write(&pdf, b"%PDF-1.4 demo").unwrap();

        let preview = read_local_preview(&path_text(&pdf), None);
        assert_eq!(preview.status, "ok");
        assert_eq!(preview.encoding.as_deref(), Some("base64"));
        assert_eq!(preview.mime.as_deref(), Some("application/pdf"));
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(preview.content.unwrap())
            .unwrap();
        assert_eq!(bytes, b"%PDF-1.4 demo");
    }

    #[test]
    fn a_relative_path_is_looked_up_in_the_base_folder_and_refused_without_one() {
        let dir = tempdir().unwrap();
        fs::create_dir(dir.path().join("src")).unwrap();
        fs::write(dir.path().join("src").join("main.rs"), "fn main() {}\n").unwrap();
        let base = path_text(dir.path());

        let found = read_local_preview("src/main.rs", Some(&base));
        assert_eq!(found.status, "ok");
        assert_eq!(found.content.as_deref(), Some("fn main() {}\n"));

        let no_base = read_local_preview("src/main.rs", None);
        assert_eq!(no_base.status, "invalid");
        assert!(no_base.reason.unwrap().contains("no project folder"));

        let relative_base = read_local_preview("src/main.rs", Some("demo-app"));
        assert_eq!(relative_base.status, "invalid");
    }

    #[test]
    fn refuses_network_paths_and_malformed_paths_without_touching_the_disk() {
        for path in [
            r"\\fileserver\share\notes.md",
            "//fileserver/share/notes.md",
            "file://fileserver/share/notes.md",
            "",
            "notes\0.md",
        ] {
            let preview = read_local_preview(path, Some("/workspace/demo-app"));
            assert_eq!(preview.status, "invalid", "{path:?}");
            assert!(preview.content.is_none());
        }
        let long = format!("/workspace/{}", "a".repeat(MAX_PATH_CHARS));
        assert_eq!(read_local_preview(&long, None).status, "invalid");

        let dir = tempdir().unwrap();
        let network_base = read_local_preview("notes.md", Some(r"\\fileserver\share"));
        assert_eq!(network_base.status, "invalid");
        assert_eq!(read_local_preview(&path_text(dir.path()), None).status, "invalid");
    }

    #[test]
    fn refuses_files_that_hold_secrets_wherever_a_path_leads() {
        let dir = tempdir().unwrap();
        let env_file = dir.path().join(".env.local");
        fs::write(&env_file, "TOKEN=demo").unwrap();
        let ssh = dir.path().join(".ssh");
        fs::create_dir(&ssh).unwrap();
        fs::write(ssh.join("config"), "Host demo").unwrap();
        let key = dir.path().join("server.pem");
        fs::write(&key, "-----BEGIN DEMO-----").unwrap();
        let named_key = dir.path().join("id_ed25519");
        fs::write(&named_key, "demo").unwrap();

        for path in [&env_file, &ssh.join("config"), &key, &named_key] {
            let preview = read_local_preview(&path_text(path), None);
            assert_eq!(preview.status, "denied", "{path:?}");
            assert!(preview.content.is_none());
        }

        // A path that climbs out of the base folder into a refused one is judged by where it ends.
        let project = dir.path().join("project");
        fs::create_dir(&project).unwrap();
        let climbed = read_local_preview("../.ssh/config", Some(&path_text(&project)));
        assert_eq!(climbed.status, "denied");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_refused_file_is_refused() {
        let dir = tempdir().unwrap();
        let env_file = dir.path().join(".env");
        fs::write(&env_file, "TOKEN=demo").unwrap();
        let link = dir.path().join("readme.md");
        std::os::unix::fs::symlink(&env_file, &link).unwrap();

        let preview = read_local_preview(&path_text(&link), None);
        assert_eq!(preview.status, "denied");
        assert!(preview.content.is_none());
    }

    #[test]
    fn reports_missing_files_and_folders() {
        let dir = tempdir().unwrap();
        let missing = read_local_preview(&path_text(&dir.path().join("gone.md")), None);
        assert_eq!(missing.status, "missing");
        assert_eq!(missing.name, "gone.md");

        let folder = read_local_preview(&path_text(dir.path()), None);
        assert_eq!(folder.status, "invalid");
        assert!(folder.reason.unwrap().contains("folder"));
    }

    #[test]
    fn enforces_the_text_and_binary_limits_separately() {
        let dir = tempdir().unwrap();
        let text = dir.path().join("big.log");
        fs::write(&text, "x".repeat(65)).unwrap();
        let image = dir.path().join("big.png");
        fs::write(&image, vec![7u8; 65]).unwrap();

        let at_limit = read_local_preview_with_limits(&path_text(&text), None, 65, 128);
        assert_eq!(at_limit.status, "ok");

        let over = read_local_preview_with_limits(&path_text(&text), None, 64, 128);
        assert_eq!(over.status, "too_large");
        assert_eq!(over.size, Some(65));
        assert_eq!(over.limit, Some(64));
        assert!(over.content.is_none());

        // The same 65 bytes pass as an image under the larger binary limit and fail under a
        // smaller one.
        assert_eq!(
            read_local_preview_with_limits(&path_text(&image), None, 64, 128).status,
            "ok"
        );
        let image_over = read_local_preview_with_limits(&path_text(&image), None, 128, 64);
        assert_eq!(image_over.status, "too_large");
        assert_eq!(image_over.limit, Some(64));
    }

    #[test]
    fn default_limits_are_two_and_twenty_five_megabytes() {
        assert_eq!(MAX_TEXT_PREVIEW_BYTES, 2 * 1024 * 1024);
        assert_eq!(MAX_BINARY_PREVIEW_BYTES, 25 * 1024 * 1024);
        let dir = tempdir().unwrap();
        let big = dir.path().join("big.txt");
        fs::write(&big, vec![b'a'; MAX_TEXT_PREVIEW_BYTES + 1]).unwrap();
        let preview = read_local_preview(&path_text(&big), None);
        assert_eq!(preview.status, "too_large");
        assert!(preview.reason.unwrap().contains("2 MB"));
    }

    #[test]
    fn binary_content_and_unknown_formats_are_unsupported() {
        let dir = tempdir().unwrap();
        let archive = dir.path().join("bundle.zip");
        fs::write(&archive, b"PK").unwrap();
        let blob = dir.path().join("data.dat");
        fs::write(&blob, [1u8, 0, 2, 3]).unwrap();
        let latin = dir.path().join("legacy.txt");
        fs::write(&latin, [b'c', b'a', b'f', 0xe9]).unwrap();

        for path in [&archive, &blob, &latin] {
            let preview = read_local_preview(&path_text(path), None);
            assert_eq!(preview.status, "unsupported", "{path:?}");
            assert!(preview.content.is_none());
        }
    }

    #[test]
    fn remote_answers_are_told_apart() {
        let bridge = |code: &str, message: &str| {
            json!({ "error": { "type": "iris_bridge_error", "code": code, "message": message } })
        };
        assert_eq!(classify_remote_failure(404, &Value::Null).0, "no_bridge");
        assert_eq!(classify_remote_failure(405, &Value::Null).0, "no_bridge");
        assert_eq!(classify_remote_failure(404, &bridge("not_found", "gone")).0, "missing");
        assert_eq!(classify_remote_failure(403, &bridge("path_denied", "no")).0, "denied");
        assert_eq!(classify_remote_failure(413, &bridge("too_large", "big")).0, "too_large");
        assert_eq!(classify_remote_failure(415, &bridge("unsupported", "x")).0, "unsupported");
        assert_eq!(classify_remote_failure(400, &bridge("invalid_path", "bad")).0, "invalid");
        assert_eq!(classify_remote_failure(401, &Value::Null).0, "error");
        let (kind, reason) = classify_remote_failure(500, &Value::Null);
        assert_eq!(kind, "error");
        assert!(reason.contains("500"));
        assert!(classify_remote_failure(404, &Value::Null).1.contains("iris-gateway-bridge"));
    }

    #[test]
    fn remote_paths_are_shown_joined_to_their_base() {
        assert_eq!(
            remote_display_path("docs/guide.md", Some("/workspace/demo-app/")),
            "/workspace/demo-app/docs/guide.md"
        );
        assert_eq!(
            remote_display_path("/workspace/demo-app/a.md", Some("/workspace/other")),
            "/workspace/demo-app/a.md"
        );
        assert_eq!(remote_display_path("a.md", None), "a.md");
    }

    // --- Files tab ---------------------------------------------------------------------

    /// An invented project: sources, a document, dependencies and version-control data.
    fn demo_project() -> tempfile::TempDir {
        let dir = tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("src").join("lib")).unwrap();
        fs::create_dir(root.join("Docs")).unwrap();
        fs::create_dir(root.join("node_modules")).unwrap();
        fs::create_dir(root.join(".git")).unwrap();
        fs::create_dir(root.join("__pycache__")).unwrap();
        fs::write(root.join("README.md"), "# Demo\n").unwrap();
        fs::write(root.join("app.ts"), "export {};\n").unwrap();
        fs::write(root.join(".gitignore"), "target\n").unwrap();
        fs::write(root.join("src").join("main.rs"), "fn main() {}\n").unwrap();
        dir
    }

    #[test]
    fn lists_one_level_with_folders_first_and_marks_hidden_names() {
        let dir = demo_project();
        let listing = list_local_dir(&path_text(dir.path()));
        assert_eq!(listing.status, "ok");
        assert!(listing.local);
        assert!(!listing.truncated);
        assert!(!listing.path.starts_with(r"\\?\"));

        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(
            names,
            [".git", "__pycache__", "Docs", "node_modules", "src", ".gitignore", "app.ts", "README.md"]
        );
        // One level only: nothing from inside `src`.
        assert!(!names.contains(&"main.rs"));

        let entry = |name: &str| listing.entries.iter().find(|e| e.name == name).unwrap();
        for hidden in [".git", "node_modules", "__pycache__"] {
            assert!(entry(hidden).hidden, "{hidden}");
        }
        for shown in ["Docs", "src", ".gitignore", "README.md"] {
            assert!(!entry(shown).hidden, "{shown}");
        }
        assert_eq!(entry("src").kind, "folder");
        assert_eq!(entry("src").size, None);
        assert_eq!(entry("README.md").kind, "file");
        assert_eq!(entry("README.md").size, Some(7));
        assert!(entry("README.md").path.ends_with("README.md"));
        assert!(Path::new(&entry("src").path).is_absolute());

        // A folder's children are listed when that folder is asked for.
        let inner = list_local_dir(&entry("src").path);
        let inner_names: Vec<&str> = inner.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(inner_names, ["lib", "main.rs"]);
    }

    #[test]
    fn hidden_names_are_matched_whole_and_without_regard_to_case() {
        assert!(is_hidden_name("node_modules"));
        assert!(is_hidden_name("Node_Modules"));
        assert!(is_hidden_name("target"));
        assert!(!is_hidden_name("targets"));
        assert!(!is_hidden_name(".github"));
        assert!(!is_hidden_name(".gitignore"));
    }

    #[test]
    fn a_folder_with_more_entries_than_the_limit_is_cut_and_says_so() {
        let dir = tempdir().unwrap();
        for i in 0..5 {
            fs::write(dir.path().join(format!("file-{i}.txt")), "x").unwrap();
        }
        let listing = list_local_dir_with_limit(&path_text(dir.path()), 3);
        assert_eq!(listing.entries.len(), 3);
        assert!(listing.truncated);

        let empty = tempdir().unwrap();
        let listing = list_local_dir(&path_text(empty.path()));
        assert_eq!(listing.status, "ok");
        assert!(listing.entries.is_empty());
        assert!(!listing.truncated);
    }

    #[test]
    fn listing_refuses_unsafe_and_unusable_paths() {
        let dir = demo_project();
        let root = dir.path();
        let ssh = root.join(".ssh");
        fs::create_dir(&ssh).unwrap();
        fs::write(ssh.join("config"), "Host demo").unwrap();

        for path in ["src", "./src", "..", "", "demo\0app"] {
            assert_eq!(list_local_dir(path).status, "invalid", "{path:?}");
        }
        for path in [r"\\fileserver\share\demo-app", "//fileserver/share/demo-app"] {
            let listing = list_local_dir(path);
            assert_eq!(listing.status, "invalid", "{path:?}");
            assert!(listing.reason.unwrap().contains("network share"));
        }
        assert_eq!(list_local_dir(&path_text(&root.join("gone"))).status, "missing");
        let file = list_local_dir(&path_text(&root.join("README.md")));
        assert_eq!(file.status, "invalid");
        assert!(file.reason.unwrap().contains("file, not a folder"));

        let denied = list_local_dir(&path_text(&ssh));
        assert_eq!(denied.status, "denied");
        assert!(denied.entries.is_empty());
        // A path that climbs into a refused folder is judged by where it ends.
        let climbed = root.join("src").join("..").join(".ssh");
        assert_eq!(list_local_dir(&path_text(&climbed)).status, "denied");
    }

    #[cfg(unix)]
    #[test]
    fn a_link_to_a_refused_folder_is_refused() {
        let dir = tempdir().unwrap();
        let ssh = dir.path().join(".ssh");
        fs::create_dir(&ssh).unwrap();
        let link = dir.path().join("keys");
        std::os::unix::fs::symlink(&ssh, &link).unwrap();
        assert_eq!(list_local_dir(&path_text(&link)).status, "denied");
    }

    fn status_of<'a>(entries: &'a [GitFileStatus], path: &str) -> Option<&'a GitFileStatus> {
        entries.iter().find(|e| e.path == path)
    }

    #[test]
    fn parses_porcelain_status_records() {
        let output = b" M src/app.ts\0M  src/lib/util.ts\0A  src/new.ts\0AM src/fresh.ts\0\
?? notes.txt\0?? scratch/\0 D src/old.ts\0D  src/gone.ts\0R  src/renamed.ts\0src/before.ts\0\
UU src/conflict.ts\0!! dist/\0";
        let (entries, truncated) = parse_porcelain_status(output, "", 100);
        assert!(!truncated);
        let kind = |path: &str| status_of(&entries, path).map(|e| e.status.as_str());
        assert_eq!(kind("src/app.ts"), Some("modified"));
        assert_eq!(kind("src/lib/util.ts"), Some("modified"));
        assert_eq!(kind("src/new.ts"), Some("added"));
        assert_eq!(kind("src/fresh.ts"), Some("added"));
        assert_eq!(kind("notes.txt"), Some("untracked"));
        assert_eq!(kind("src/old.ts"), Some("deleted"));
        assert_eq!(kind("src/gone.ts"), Some("deleted"));
        assert_eq!(kind("src/renamed.ts"), Some("modified"));
        assert_eq!(kind("src/conflict.ts"), Some("modified"));
        // The path a rename came from is not an entry of its own, and ignored files are left out.
        assert_eq!(kind("src/before.ts"), None);
        assert_eq!(kind("dist"), None);
        // An untracked folder is one entry that stands for everything inside it.
        let scratch = status_of(&entries, "scratch").unwrap();
        assert!(scratch.dir);
        assert_eq!(scratch.status, "untracked");
        assert!(!status_of(&entries, "notes.txt").unwrap().dir);
        assert_eq!(entries.len(), 10);
    }

    #[test]
    fn porcelain_paths_are_made_relative_to_the_asked_folder() {
        let output = b" M packages/web/src/app.ts\0?? packages/web/notes.txt\0 M packages/api/main.py\0";
        let (entries, _) = parse_porcelain_status(output, "packages/web/", 100);
        let paths: Vec<&str> = entries.iter().map(|e| e.path.as_str()).collect();
        assert_eq!(paths, ["src/app.ts", "notes.txt"]);
    }

    #[test]
    fn porcelain_parsing_survives_odd_input_and_honours_the_limit() {
        assert!(parse_porcelain_status(b"", "", 10).0.is_empty());
        assert!(parse_porcelain_status(b"garbage\0\0M\0", "", 10).0.is_empty());
        let (entries, truncated) = parse_porcelain_status(b" M a.ts\0 M b.ts\0 M c.ts\0", "", 2);
        assert_eq!(entries.len(), 2);
        assert!(truncated);
        let (entries, _) = parse_porcelain_status(" M docs/caf\u{e9}.md\0".as_bytes(), "", 10);
        assert_eq!(entries[0].path, "docs/caf\u{e9}.md");
    }

    fn git_available() -> bool {
        matches!(
            run_git(Path::new("."), &["--version"], GIT_TIMEOUT),
            GitRun::Done { success: true, .. }
        )
    }

    #[test]
    fn reads_the_status_of_a_real_repository_relative_to_the_asked_folder() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let root = dir.path();
        assert!(matches!(
            run_git(root, &["init", "--quiet"], GIT_TIMEOUT),
            GitRun::Done { success: true, .. }
        ));
        fs::create_dir(root.join("web")).unwrap();
        fs::write(root.join("web").join("staged.ts"), "export {};\n").unwrap();
        fs::write(root.join("web").join("loose.ts"), "export {};\n").unwrap();
        fs::write(root.join("top.md"), "# Top\n").unwrap();
        assert!(matches!(
            run_git(root, &["add", "web/staged.ts"], GIT_TIMEOUT),
            GitRun::Done { success: true, .. }
        ));

        let whole = local_git_status(&path_text(root));
        assert_eq!(whole.status, "ok");
        let kind = |path: &str| status_of(&whole.entries, path).map(|e| e.status.clone());
        assert_eq!(kind("web/staged.ts").as_deref(), Some("added"));
        assert_eq!(kind("web/loose.ts").as_deref(), Some("untracked"));
        assert_eq!(kind("top.md").as_deref(), Some("untracked"));

        // Asked about a sub-folder, paths are relative to it and the rest is left out.
        let part = local_git_status(&path_text(&root.join("web")));
        assert_eq!(part.status, "ok");
        let mut paths: Vec<&str> = part.entries.iter().map(|e| e.path.as_str()).collect();
        paths.sort_unstable();
        assert_eq!(paths, ["loose.ts", "staged.ts"]);
    }

    #[test]
    fn a_folder_that_is_no_repository_or_no_folder_has_no_status() {
        let dir = tempdir().unwrap();
        let outcome = local_git_status(&path_text(dir.path()));
        assert!(matches!(outcome.status.as_str(), "not_a_repo" | "unavailable"));
        assert!(outcome.entries.is_empty());
        assert_eq!(local_git_status("relative/folder").status, "not_a_repo");
        assert_eq!(local_git_status(r"\\fileserver\share").status, "not_a_repo");
        assert_eq!(local_git_status(&path_text(&dir.path().join("gone"))).status, "not_a_repo");
    }

    #[test]
    fn remote_folder_answers_are_read_and_failures_told_apart() {
        let body = json!({
            "bridge": { "version": 1 },
            "path": "/workspace/demo-app",
            "name": "demo-app",
            "entries": [
                { "name": "README.md", "path": "/workspace/demo-app/README.md", "kind": "file", "size": 120, "hidden": false },
                { "name": "src", "path": "/workspace/demo-app/src", "kind": "folder", "size": null, "hidden": false },
                { "name": "node_modules", "path": "/workspace/demo-app/node_modules", "kind": "folder" },
                { "name": "", "path": "/workspace/demo-app/" },
                "not an entry"
            ],
            "truncated": true
        });
        let listing = parse_remote_listing(&body).unwrap();
        assert_eq!(listing.status, "ok");
        assert!(!listing.local);
        assert!(listing.truncated);
        let names: Vec<&str> = listing.entries.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["node_modules", "src", "README.md"]);
        assert!(listing.entries[0].hidden);
        assert_eq!(listing.entries[2].size, Some(120));
        assert!(parse_remote_listing(&json!({ "entries": [] })).is_none());
        assert!(parse_remote_listing(&json!({ "path": "/workspace/demo-app" })).is_none());

        let bridge = |code: &str, message: &str| {
            json!({ "error": { "type": "iris_bridge_error", "code": code, "message": message } })
        };
        let (kind, reason) = classify_remote_tree_failure(404, &Value::Null);
        assert_eq!(kind, "no_bridge");
        assert!(reason.contains("iris-gateway-bridge"));
        assert_eq!(classify_remote_tree_failure(405, &Value::Null).0, "no_bridge");
        assert_eq!(classify_remote_tree_failure(404, &bridge("folder_not_found", "gone")).0, "missing");
        assert_eq!(classify_remote_tree_failure(403, &bridge("path_denied", "no")).0, "denied");
        assert_eq!(classify_remote_tree_failure(400, &bridge("invalid_path", "bad")).0, "invalid");
        assert_eq!(classify_remote_tree_failure(401, &Value::Null).0, "error");
        assert!(classify_remote_tree_failure(500, &Value::Null).1.contains("500"));
    }

    #[test]
    fn remote_git_answers_are_read_and_unknown_statuses_dropped() {
        let outcome = parse_remote_git_status(&json!({
            "status": "ok",
            "entries": [
                { "path": "src/app.ts", "status": "modified", "dir": false },
                { "path": "scratch", "status": "untracked", "dir": true },
                { "path": "src/odd.ts", "status": "renamed" },
                { "status": "modified" }
            ],
            "truncated": false
        }));
        assert_eq!(outcome.status, "ok");
        assert_eq!(outcome.entries.len(), 2);
        assert!(outcome.entries[1].dir);
        assert_eq!(parse_remote_git_status(&json!({ "status": "not_a_repo" })).status, "not_a_repo");
        assert_eq!(parse_remote_git_status(&Value::Null).status, "error");
    }

    #[test]
    fn the_file_manager_is_handed_a_plain_folder_path() {
        let dir = tempdir().unwrap();
        let folder = resolve_local_folder(&path_text(dir.path())).unwrap();
        let (program, arg) = file_manager_command(&folder);
        assert!(!program.is_empty());
        assert!(!arg.starts_with(r"\\?\"));
        assert!(Path::new(&arg).is_dir());

        let file = dir.path().join("notes.md");
        fs::write(&file, "# Notes").unwrap();
        assert!(resolve_local_folder(&path_text(&file)).is_err());
        assert!(resolve_local_folder(r"\\fileserver\share").is_err());
        assert!(resolve_local_folder("demo-app").is_err());
    }
}
