//! File access for the Artifacts, Files and Changes tabs of the right rail.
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
//! `open_page_in_browser` and `download_file` take a file out of the viewer when the user asks:
//! a web page of this computer in the default browser, or a copy of any file as a download.
//!
//! The Files tab of the right rail uses the next part of this module:
//!
//! - `list_dir` lists one folder, one level deep, for a tree that asks for a folder's children
//!   only when it is expanded. A remote host answers through `GET /api/iris/fs/tree`.
//! - `git_status` reports the changed files below a folder by running `git status` there
//!   (`GET /api/iris/fs/git-status` on a remote host). Nothing is written, and no program that
//!   the repository names is run (see `sealed_git.rs`).
//! - `open_folder_in_file_manager` shows a folder of this computer in the platform file manager.
//!
//! The last part of the file serves the Changes tab: the changed files of a session's git
//! repository with the diff of each (read-only, local git or the bridge plugin), and the
//! Markdown note Iris keeps for each project in its own config folder.

use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use crate::gateway_answers::{parse_json, MAX_ANSWER_BYTES};
use crate::inline_media::strip_file_scheme;
use crate::local_links;
use crate::media_stream::{content_disposition, Source};
use crate::sealed_git::{GitFailure, GitOutput, Limits, SealedRepo};
use crate::secret_files::{in_refused_folder, names_secret, open_checked, shows_iris_keys, OpenError, SecretRule};
use base64::Engine;
use directories::BaseDirs;
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

const PREVIEW_ROUTE: &str = "/api/iris/fs/read";
const OPEN_DENIED_REASON: &str = "Iris does not open files that usually hold passwords or keys.";
const MAX_PATH_CHARS: usize = 4096;
/// Largest text file (Markdown, code, diffs) read for a preview: 2 MB.
pub const MAX_TEXT_PREVIEW_BYTES: usize = 2 * 1024 * 1024;
/// Largest web page read for a preview: 25 MB. A self-contained page carries its pictures and
/// fonts inside it, so it is as large as they are.
pub const MAX_HTML_PREVIEW_BYTES: usize = 25 * 1024 * 1024;
/// Largest image or PDF read for a preview: 25 MB.
pub const MAX_BINARY_PREVIEW_BYTES: usize = 25 * 1024 * 1024;
/// How much of a text file is inspected for NUL bytes before it is treated as text.
const BINARY_SNIFF_BYTES: usize = 8192;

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
    /// A web page: read as UTF-8 text, up to `MAX_HTML_PREVIEW_BYTES`.
    Html,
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
        "html" | "htm" => PreviewClass::Html,
        other if UNSUPPORTED_BINARY_EXTS.contains(&other) => PreviewClass::Unsupported,
        _ => PreviewClass::Text,
    }
}

/// Most bytes of a file of this class that are read for a preview.
fn preview_limit(class: PreviewClass) -> usize {
    match class {
        PreviewClass::Binary(_) => MAX_BINARY_PREVIEW_BYTES,
        PreviewClass::Html => MAX_HTML_PREVIEW_BYTES,
        _ => MAX_TEXT_PREVIEW_BYTES,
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
pub(crate) fn display_path(path: &Path) -> String {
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

/// Whether a path starts with two slashes of either kind. Windows reads `\\host`, `//host`,
/// `\/host` and `/\host` alike as the name of another computer.
pub(crate) fn is_network_path(text: &str) -> bool {
    matches!(text.as_bytes(), [b'/' | b'\\', b'/' | b'\\', ..])
}

fn is_plain_text_path(text: &str) -> bool {
    !text.is_empty() && text.len() <= MAX_PATH_CHARS && !text.contains('\0')
}

/// Turn a requested path into an absolute one. A relative path is joined to `base`, which must
/// itself be absolute. Network (UNC) paths are refused so a link in a chat cannot make the
/// computer authenticate to a file server.
fn resolve_local_target(raw: &str, base: Option<&str>) -> Result<PathBuf, &'static str> {
    let cleaned = strip_file_scheme(raw);
    if !is_plain_text_path(&cleaned) {
        return Err("This is not a valid file path.");
    }
    const NETWORK_REFUSED: &str = "Files on a network share are not previewed.";
    if is_network_path(&cleaned) {
        return Err(NETWORK_REFUSED);
    }
    if cleaned == "~" || cleaned.starts_with("~/") || cleaned.starts_with("~\\") {
        let home = BaseDirs::new()
            .ok_or("The home folder could not be found.")?
            .home_dir()
            .to_path_buf();
        let rest = cleaned.get(2..).unwrap_or("");
        // Joining a network path would replace the home folder with it.
        if is_network_path(rest) {
            return Err(NETWORK_REFUSED);
        }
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
    read_local_preview_with_limits(raw_path, base, preview_limit)
}

/// `read_local_preview` with explicit limits, so the limits can be tested with small files.
pub fn read_local_preview_with_limits(
    raw_path: &str,
    base: Option<&str>,
    limit_of: impl Fn(PreviewClass) -> usize,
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
    let canonical = match local_links::canonicalize(&target) {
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
        Err(e) if local_links::leads_away(&e) => {
            return fail("denied", "This link leads to another computer, so Iris does not open it.");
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

    let mut rule = SecretRule::new();
    if rule.refuses(&canonical) {
        return fail("denied", OPEN_DENIED_REASON);
    }

    // Checked before opening: opening a folder fails with a permission error on Windows.
    if canonical.is_dir() {
        return fail("invalid", "This path is a folder, not a file.");
    }

    let class = classify_preview(&canonical);
    if class == PreviewClass::Unsupported {
        return fail("unsupported", "Iris has no viewer for this kind of file.");
    }

    let file = match open_checked(&canonical, &mut rule) {
        Ok((file, _)) => file,
        Err(OpenError::Secret) => return fail("denied", OPEN_DENIED_REASON),
        Err(OpenError::NotAFile) => return fail("invalid", "This path is not a regular file."),
        Err(OpenError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return fail(
                "missing",
                "This file was not found. It may have been moved, renamed or deleted.",
            );
        }
        Err(OpenError::Io(e)) if e.kind() == std::io::ErrorKind::PermissionDenied => {
            return fail("denied", "This file cannot be read with your account's permissions.");
        }
        Err(OpenError::Io(_)) => return fail("error", "This file could not be read."),
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => return fail("error", "This file could not be read."),
    };
    let limit = limit_of(class);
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
    let limit = preview_limit(class);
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
        let json: Value = parse_json(&body, MAX_ANSWER_BYTES).unwrap_or(Value::Null);
        let (kind, reason) = classify_remote_failure(status, &json);
        if kind == "too_large" {
            // A plugin from before web pages had a limit of their own stops them at the text
            // limit, and does not name the limit it applied.
            if class == PreviewClass::Html && json.pointer("/error/limit").is_none() {
                return Ok(fail("too_large", OLD_BRIDGE_PAGE_LIMIT));
            }
            return Ok(FilePreview::too_large(&name, &shown, false, None, limit));
        }
        return Ok(fail(kind, &reason));
    }
    Ok(finish_preview(&name, &shown, false, class, body, limit))
}

const OLD_BRIDGE_PAGE_LIMIT: &str = "The iris-gateway-bridge plugin on this host is an older \
    version that reads web pages up to 2 MB. Update the plugin on that host to preview larger ones.";

// --- Artifacts tab: taking a file out of the viewer ----------------------------------------
//
// Both run only from a button of the viewer. Nothing in a chat reaches them: a chip or a link
// there goes through `inline_media::open_local_file`, which keeps refusing web pages.

/// Open a web page of this computer in the default browser, outside the viewer's sandbox.
pub fn open_page_in_browser(
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    base: Option<&str>,
) -> Result<(), String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if !is_local_base_url(&host.base_url) {
        return Err("Only pages on this computer can be opened in the browser.".into());
    }
    let page = selection_target(raw_path, base)?;
    if !page.is_file() || classify_preview(&page) != PreviewClass::Html {
        return Err("Only web pages can be opened in the browser.".into());
    }
    if SecretRule::new().refuses(&page) {
        return Err(OPEN_DENIED_REASON.into());
    }
    crate::provider_auth::open_in_system_browser(&display_path(&page))
}

/// A copy of a file, for the interface to start as an ordinary download.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDownload {
    /// Temporary address that streams the file as an attachment (`media_stream.rs`).
    pub url: String,
    pub name: String,
}

/// Offer a file of any kind and size as a download, streamed from disk or through the bridge
/// plugin. The files a preview refuses for what they hold are refused here too.
pub(crate) async fn download_file(
    state: &crate::AppState,
    web: bool,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    base: Option<&str>,
) -> Result<FileDownload, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    let (source, size, name) = if is_local_base_url(&host.base_url) {
        let target = selection_target(raw_path, base)?;
        if !target.is_file() {
            return Err("Only files can be downloaded.".into());
        }
        let file = open_for_download(&target)?;
        let size = file.metadata().map_err(|e| format!("This file could not be read: {e}"))?.len();
        (Source::Local(file.into()), size, filename_of(&display_path(&target)))
    } else {
        let path = strip_file_scheme(raw_path);
        if !is_plain_text_path(&path) || is_network_path(&path) {
            return Err("This is not a valid file path.".into());
        }
        let name = filename_of(&path);
        let mut query = vec![("path", path), ("download", "1".to_string())];
        if let Some(base) = base.map(str::trim).filter(|b| !b.is_empty() && is_plain_text_path(b)) {
            query.push(("base", base.to_string()));
        }
        let size = remote_download_size(&state.gateway, cfg, agent_id, host, &query).await?;
        (Source::Remote { route: PREVIEW_ROUTE, query }, size, name)
    };
    if size == 0 {
        return Err("This file is empty.".into());
    }
    let disposition = content_disposition("attachment", &name);
    // Never the file's own type: on the web client this address is on Iris's own origin.
    let mime = "application/octet-stream";
    let url = state.media.register(state, cfg, agent_id, web, source, size, mime, disposition).await?;
    Ok(FileDownload { url, name })
}

/// Open a file of this computer that is to be saved. It is streamed from this handle.
fn open_for_download(target: &Path) -> Result<File, String> {
    let mut rule = SecretRule::new();
    if rule.refuses(target) {
        return Err(OPEN_DENIED_REASON.into());
    }
    match open_checked(target, &mut rule) {
        Ok((file, _)) => Ok(file),
        Err(OpenError::Secret) => Err(OPEN_DENIED_REASON.into()),
        Err(OpenError::NotAFile) => Err("Only files can be downloaded.".into()),
        Err(OpenError::Io(e)) => Err(format!("This file could not be read: {e}")),
    }
}

/// Most of an error answer that is read. The bridge plugin's own are a few hundred bytes.
const MAX_ERROR_ANSWER_BYTES: usize = 64 * 1024;
/// Longest the body of an error answer may take to arrive as a whole.
const ERROR_ANSWER_TIMEOUT: Duration = Duration::from_secs(20);

/// The JSON body of an error answer. `Null` when it is not JSON, is over the limit or has not
/// ended within `wait`: the host decides how much it sends and for how long.
async fn read_error_answer(mut answer: reqwest::Response, wait: Duration) -> Value {
    let read = async {
        let mut body = Vec::new();
        while let Some(chunk) = answer.chunk().await.ok()? {
            if body.len() + chunk.len() > MAX_ERROR_ANSWER_BYTES {
                return None;
            }
            body.extend_from_slice(&chunk);
        }
        parse_json(&body, MAX_ANSWER_BYTES).ok()
    };
    tokio::time::timeout(wait, read).await.ok().flatten().unwrap_or_default()
}

/// Ask the bridge plugin for the first byte of a download, which tells the size of the file and
/// whether the plugin offers downloads at all.
async fn remote_download_size(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    host: &crate::config::HostConfig,
    query: &[(&'static str, String)],
) -> Result<u64, String> {
    let agent_url = cfg.agent_base_url(agent_id).ok_or("This agent no longer exists.")?;
    let answer = gateway
        .host_range(host, &agent_url, PREVIEW_ROUTE, query, "bytes=0-0".into())
        .await
        .map_err(|_| "The host could not be reached. Check that its gateway is running.")?;
    let status = answer.status().as_u16();
    // `bytes 0-0/<size>`, or `bytes */0` with a 416 for an empty file.
    let size = answer
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok()?.rsplit('/').next()?.parse::<u64>().ok());
    if let (206 | 416, Some(size)) = (status, size) {
        return Ok(size);
    }
    // An older plugin ignores `download` and answers as it does for a preview.
    if !matches!(status, 200 | 413 | 415) {
        let body = read_error_answer(answer, ERROR_ANSWER_TIMEOUT).await;
        let (kind, reason) = classify_remote_failure(status, &body);
        if kind != "no_bridge" {
            return Err(reason);
        }
    }
    Err("Downloading files from this host needs a newer iris-gateway-bridge plugin. Install or \
         update it on that host."
        .into())
}

// --- Files tab: folder listing -------------------------------------------------------------

const TREE_ROUTE: &str = "/api/iris/fs/tree";
const GIT_STATUS_ROUTE: &str = "/api/iris/fs/git-status";
/// Most entries of one folder that are listed.
pub const MAX_DIR_ENTRIES: usize = 2000;
/// Most changed paths a git status answer carries.
pub const MAX_GIT_ENTRIES: usize = 5000;
/// Most bytes of `git status` output that are read.
const MAX_GIT_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Longest that git may take for the dots of the Files tab, submodules included.
const GIT_STATUS_TIME: Duration = Duration::from_secs(10);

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
    let canonical = local_links::canonicalize(&target).map_err(|e| match e.kind() {
        _ if local_links::leads_away(&e) => ("invalid", "Folders on a network share are not listed."),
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
    if in_refused_folder(&canonical) {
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
        let target = local_links::look(&entry).ok();
        let is_dir = target.as_ref().is_some_and(|target| target.is_dir);
        entries.push(DirEntry {
            hidden: is_hidden_name(&name) || own.as_ref().is_some_and(has_hidden_attribute),
            kind: if is_dir { "folder" } else { "file" }.to_string(),
            size: target.and_then(|target| target.size),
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

/// The changed files below a folder on this computer.
pub fn local_git_status(raw_path: &str) -> GitStatusOutcome {
    let Ok(folder) = resolve_local_folder(raw_path) else {
        return GitStatusOutcome::without_entries("not_a_repo");
    };
    let limits = Limits::new(GIT_STATUS_TIME);
    let read = SealedRepo::open(&folder, &limits).and_then(|repo| {
        let options = ["--untracked-files=normal", "--", "."];
        Ok((repo.status(&folder, &options, MAX_GIT_OUTPUT_BYTES)?, repo.prefix(&folder)))
    });
    match read {
        Ok((output, prefix)) => {
            let (entries, cut) = parse_porcelain_status(&output.bytes, &prefix, MAX_GIT_ENTRIES);
            GitStatusOutcome { status: "ok".to_string(), entries, truncated: cut || output.truncated }
        }
        Err(GitFailure::NotInstalled | GitFailure::TimedOut) => GitStatusOutcome::without_entries("unavailable"),
        Err(GitFailure::Failed) => GitStatusOutcome::without_entries("error"),
        Err(_) => GitStatusOutcome::without_entries("not_a_repo"),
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

/// Whether macOS could take a folder for an application or another package, which `open` starts or
/// hands to a program instead of showing it. Any extension counts, because installed programs add
/// package extensions of their own, and so does the `Contents` entry of a bundle. A folder that
/// cannot be examined counts as well.
fn may_be_macos_package(folder: &Path) -> bool {
    // `Path::extension` does not see one in a bare `.app`.
    folder.file_name().is_some_and(|name| name.eq_ignore_ascii_case(".app"))
        || folder.extension().is_some()
        || !matches!(fs::symlink_metadata(folder.join("Contents")), Err(e) if e.kind() == std::io::ErrorKind::NotFound)
}

/// Program and arguments that show a folder in the platform file manager.
fn file_manager_command(folder: &Path) -> (&'static str, Vec<String>) {
    file_manager_command_on(std::env::consts::OS, folder)
}

/// `file_manager_command` for a platform, so that each can be tested on every other.
fn file_manager_command_on(platform: &str, folder: &Path) -> (&'static str, Vec<String>) {
    let path = display_path(folder);
    match platform {
        "windows" => ("explorer.exe", vec![path]),
        // Selected in the folder it is in, and never opened: that could start a program.
        "macos" if may_be_macos_package(folder) => ("open", vec!["-R".into(), path]),
        "macos" => ("open", vec![path]),
        _ => ("xdg-open", vec![path]),
    }
}

/// Resolve a file or folder that is shown outside Iris, with the same base as local previews. Only
/// its place is shown, so it is refused by its name; what may be read is asked separately.
fn selection_target(raw: &str, base: Option<&str>) -> Result<PathBuf, String> {
    let path = resolve_local_target(raw, base)?;
    if !path.is_absolute() || is_network_path(&display_path(&path)) {
        return Err("Select a path on this computer.".into());
    }
    let target = local_links::canonicalize(&path).map_err(|e| {
        if local_links::leads_away(&e) {
            "This link leads to another computer, so Iris does not open or reveal it."
        } else {
            "This file or folder was not found or cannot be accessed."
        }
    })?;
    if is_network_path(&display_path(&target)) || names_secret(&target) {
        return Err("Iris does not open or reveal network paths or private files and folders.".into());
    }
    if !target.is_file() && !target.is_dir() {
        return Err("Only files and folders can be revealed.".into());
    }
    Ok(target)
}

pub(crate) fn selection_command(target: &Path) -> (&'static str, Vec<String>) {
    if let Some(parent) = target.parent() {
        if cfg!(windows) {
            return ("explorer.exe", vec!["/select,".into(), display_path(target)]);
        }
        if cfg!(target_os = "macos") {
            return ("open", vec!["-R".into(), display_path(target)]);
        }
        return file_manager_command(parent);
    }
    file_manager_command(target)
}

/// Files opens a folder. Chat selects an entry on the host captured at menu time.
pub fn open_folder_in_file_manager(
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    select_host_id: Option<&str>,
    base: Option<&str>,
) -> Result<(), String> {
    let (_, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if !is_local_base_url(&host.base_url) || select_host_id.is_some_and(|id| id != host.id) {
        return Err("Only paths on this computer's current host can be revealed.".into());
    }
    let (program, args) = if select_host_id.is_some() {
        selection_command(&selection_target(raw_path, base)?)
    } else {
        let folder = resolve_local_folder(raw_path).map_err(|(_, reason)| reason.to_string())?;
        file_manager_command(&folder)
    };
    Command::new(program)
        .args(args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the folder with {program}: {e}"))
}

// --- Changed files of a session (Changes tab) ---------------------------------------------
//
// `session_changes` lists what differs from the last commit in the repository a session works
// in, and `session_change_diff` returns the unified diff of one of those files. Both only read:
// nothing is staged, committed, checked out or written.
//
// - On a local host Iris runs `git` itself, in the session's folder.
// - On a remote host the optional `iris-gateway-bridge` routes (`GET /api/iris/git/changes`,
//   `GET /api/iris/git/diff`) run the same commands on that computer and return git's output,
//   which is parsed here, so there is one parser for both.
//
// As with previews, every outcome is an answer with a `status`.

const CHANGES_ROUTE: &str = "/api/iris/git/changes";
const DIFF_ROUTE: &str = "/api/iris/git/diff";
/// Longest that git may take for one list of changes or one diff.
const GIT_CHANGES_TIME: Duration = Duration::from_secs(60);
/// Most output of `git status` or of the diff stat that is read.
const MAX_GIT_LIST_BYTES: usize = 4 * 1024 * 1024;
/// Most changed files that are listed.
pub const MAX_CHANGED_FILES: usize = 2000;
/// Most untracked files whose lines are counted, and the largest one that is read for it.
const MAX_UNTRACKED_COUNTED: usize = 300;
const MAX_UNTRACKED_COUNT_BYTES: u64 = 1024 * 1024;
/// Largest answer of a remote route: the lists above plus the JSON around them.
const MAX_REMOTE_CHANGES_BYTES: usize = 2 * MAX_GIT_LIST_BYTES + 1024 * 1024;

/// One entry of `git status --porcelain=v1 -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PorcelainEntry {
    /// State of the staged copy (`X`).
    pub index: char,
    /// State of the working copy (`Y`).
    pub worktree: char,
    pub path: String,
    /// The earlier path of a renamed or copied file.
    pub old_path: Option<String>,
}

/// Parse `git status --porcelain=v1 -z`: `XY <path>\0`, with `<old path>\0` after a renamed or
/// copied entry. Anything that is not an entry is skipped.
pub fn parse_porcelain(text: &str) -> Vec<PorcelainEntry> {
    let mut entries = Vec::new();
    let mut tokens = text.split('\0');
    while let Some(token) = tokens.next() {
        let mut chars = token.chars();
        let (Some(index), Some(worktree), Some(' ')) = (chars.next(), chars.next(), chars.next())
        else {
            continue;
        };
        let path = chars.as_str();
        if path.is_empty() {
            continue;
        }
        let moved = matches!(index, 'R' | 'C') || matches!(worktree, 'R' | 'C');
        let old_path = if moved {
            tokens.next().filter(|t| !t.is_empty()).map(str::to_string)
        } else {
            None
        };
        entries.push(PorcelainEntry { index, worktree, path: path.to_string(), old_path });
    }
    entries
}

/// Lines added and deleted in one file. Both are `None` for a binary file.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DiffStat {
    pub added: Option<u32>,
    pub deleted: Option<u32>,
}

/// Parse the diff stat in its machine-readable form, `git diff --numstat -z`:
/// `<added>\t<deleted>\t<path>\0`, or `<added>\t<deleted>\t\0<old path>\0<new path>\0` for a
/// renamed file (kept under its new path). A binary file has `-` for both counts.
pub fn parse_numstat(text: &str) -> std::collections::HashMap<String, DiffStat> {
    let count = |field: &str| -> Option<Option<u32>> {
        if field == "-" {
            Some(None)
        } else {
            field.parse::<u32>().ok().map(Some)
        }
    };
    let mut stats = std::collections::HashMap::new();
    let mut tokens = text.split('\0');
    while let Some(token) = tokens.next() {
        let mut fields = token.splitn(3, '\t');
        let (Some(added), Some(deleted), Some(path)) = (fields.next(), fields.next(), fields.next())
        else {
            continue;
        };
        let (Some(added), Some(deleted)) = (count(added), count(deleted)) else {
            continue;
        };
        let path = if path.is_empty() {
            let _old = tokens.next();
            match tokens.next() {
                Some(new) if !new.is_empty() => new,
                _ => continue,
            }
        } else {
            path
        };
        stats.insert(path.to_string(), DiffStat { added, deleted });
    }
    stats
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangedFile {
    /// Path below the repository root, with forward slashes.
    pub path: String,
    pub old_path: Option<String>,
    /// `modified`, `added`, `deleted`, `renamed`, `copied`, `untracked` or `conflicted`.
    pub kind: String,
    /// Whether any part of the change is staged.
    pub staged: bool,
    /// Lines added and deleted since the last commit; `None` when not counted.
    pub added: Option<u32>,
    pub deleted: Option<u32>,
    pub binary: bool,
}

fn change_kind(index: char, worktree: char) -> &'static str {
    let either = |c: char| index == c || worktree == c;
    if index == '?' {
        "untracked"
    } else if either('U') || (index == 'A' && worktree == 'A') || (index == 'D' && worktree == 'D') {
        "conflicted"
    } else if either('R') {
        "renamed"
    } else if either('C') {
        "copied"
    } else if either('A') {
        "added"
    } else if either('D') {
        "deleted"
    } else {
        "modified"
    }
}

/// Join the status entries with their line counts, sorted by path. Ignored files are left out.
/// Returns the list and whether it was cut at `limit`.
pub fn build_changed_files(
    entries: Vec<PorcelainEntry>,
    stats: &std::collections::HashMap<String, DiffStat>,
    untracked_lines: &std::collections::HashMap<String, u32>,
    limit: usize,
) -> (Vec<ChangedFile>, bool) {
    let mut files: Vec<ChangedFile> = entries
        .into_iter()
        .filter(|entry| entry.index != '!')
        .map(|entry| {
            let kind = change_kind(entry.index, entry.worktree);
            let (added, deleted, binary) = if kind == "untracked" {
                let lines = untracked_lines.get(&entry.path).copied();
                (lines, lines.map(|_| 0), false)
            } else {
                match stats.get(&entry.path) {
                    Some(stat) => (stat.added, stat.deleted, stat.added.is_none()),
                    None => (None, None, false),
                }
            };
            ChangedFile {
                staged: !matches!(entry.index, ' ' | '?'),
                path: entry.path,
                old_path: entry.old_path,
                kind: kind.to_string(),
                added,
                deleted,
                binary,
            }
        })
        .collect();
    files.sort_by(|a, b| {
        a.path.to_lowercase().cmp(&b.path.to_lowercase()).then_with(|| a.path.cmp(&b.path))
    });
    let truncated = files.len() > limit;
    files.truncate(limit);
    (files, truncated)
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SessionChanges {
    /// `ok`, `no_folder`, `not_repo`, `no_git`, `no_bridge`, `unreachable` or `error`.
    pub status: String,
    /// The repository root, which a diff is asked for with.
    pub root: Option<String>,
    /// The checked-out branch; `None` when no branch is (a detached head).
    pub branch: Option<String>,
    pub files: Vec<ChangedFile>,
    /// True when there are more changed files than are listed.
    pub truncated: bool,
    /// True when the repository is on this computer.
    pub local: bool,
    pub reason: Option<String>,
}

impl SessionChanges {
    fn failed(status: &str, local: bool, reason: Option<String>) -> Self {
        Self {
            status: status.to_string(),
            root: None,
            branch: None,
            files: Vec::new(),
            truncated: false,
            local,
            reason,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ChangeDiff {
    /// `ok`, `empty` (nothing textual differs), `too_large`, `denied`, `invalid`, `missing`,
    /// `not_repo`, `no_git`, `no_bridge`, `unreachable` or `error`.
    pub status: String,
    pub path: String,
    pub diff: Option<String>,
    pub reason: Option<String>,
}

impl ChangeDiff {
    fn failed(status: &str, path: &str, reason: impl Into<String>) -> Self {
        Self {
            status: status.to_string(),
            path: path.to_string(),
            diff: None,
            reason: Some(reason.into()),
        }
    }

    fn from_text(path: &str, diff: String) -> Self {
        if diff.trim().is_empty() {
            return Self::failed("empty", path, "This file has no differences that can be shown as text.");
        }
        Self { status: "ok".to_string(), path: path.to_string(), diff: Some(diff), reason: None }
    }
}

/// Whether a path names a file below a repository root: relative, with no `..`, drive or root
/// part, so that it cannot lead out of the repository.
pub fn is_safe_repo_path(rel: &str) -> bool {
    use std::path::Component;
    is_plain_text_path(rel)
        && !is_network_path(rel)
        && !rel.starts_with(['/', '\\'])
        && Path::new(rel).components().all(|part| matches!(part, Component::Normal(_)))
}

/// A session folder that can be handed to git: absolute, not on a network share, and a folder.
fn usable_folder(raw: Option<&str>) -> Option<PathBuf> {
    let text = raw.map(str::trim).filter(|t| !t.is_empty())?;
    if !is_plain_text_path(text) || is_network_path(text) {
        return None;
    }
    let path = PathBuf::from(text);
    (path.is_absolute() && local_links::check(&path).is_ok() && path.is_dir()).then_some(path)
}

/// A list of NUL-ended entries as text, without a last one that was cut off.
fn complete_entries(output: &GitOutput) -> String {
    let end = match output.bytes.iter().rposition(|b| *b == 0) {
        Some(at) if output.truncated => at + 1,
        None if output.truncated => 0,
        _ => output.bytes.len(),
    };
    String::from_utf8_lossy(&output.bytes[..end]).into_owned()
}

/// Minimum untracked files before spawning worker threads to count lines.
const UNTRACKED_PARALLEL_MIN: usize = 8;
/// Upper bound on worker threads used for untracked line counting.
const UNTRACKED_MAX_WORKERS: usize = 8;
/// Stack read buffer size for chunked untracked line counting (covers `BINARY_SNIFF_BYTES`).
const UNTRACKED_READ_BUF_BYTES: usize = 32 * 1024;

/// Lines of an untracked text file whose parent folder already passed `local_links::check`.
/// Still checks the file's own `symlink_metadata` so symlinks, folders, oversized files, binary
/// files (NUL byte in the first `BINARY_SNIFF_BYTES`), and unreadable files return `None`.
fn count_untracked_file_lines(path: &Path) -> Option<u32> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_UNTRACKED_COUNT_BYTES {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let mut buf = [0u8; UNTRACKED_READ_BUF_BYTES];
    let mut total: u64 = 0;
    let mut newlines: usize = 0;
    let mut last_byte: Option<u8> = None;
    loop {
        let read = match file.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None,
        };
        let chunk = &buf[..read];
        let checked = usize::try_from(total).unwrap_or(BINARY_SNIFF_BYTES);
        let sniff_remaining = BINARY_SNIFF_BYTES.saturating_sub(checked);
        if sniff_remaining > 0 && chunk[..read.min(sniff_remaining)].contains(&0) {
            return None;
        }
        total += read as u64;
        if total > MAX_UNTRACKED_COUNT_BYTES {
            return None;
        }
        newlines += chunk.iter().filter(|&&b| b == b'\n').count();
        last_byte = Some(chunk[read - 1]);
    }
    let unfinished = usize::from(last_byte.is_some_and(|b| b != b'\n'));
    u32::try_from(newlines + unfinished).ok()
}

/// Lines of up to `MAX_UNTRACKED_COUNTED` untracked text files, which all count as added.
/// Deduplicates `local_links::check` per unique parent folder for this call only, checks every
/// file's own `symlink_metadata`, and counts in bounded parallel workers when enough files exist.
fn count_untracked_lines(
    root: &Path,
    entries: &[PorcelainEntry],
) -> std::collections::HashMap<String, u32> {
    count_untracked_lines_with(root, entries, |parent| local_links::check(parent).is_ok())
}

fn count_untracked_lines_with(
    root: &Path,
    entries: &[PorcelainEntry],
    check_parent: impl Fn(&Path) -> bool + Sync,
) -> std::collections::HashMap<String, u32> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::OnceLock;

    let mut parent_ids: HashMap<PathBuf, usize> = HashMap::new();
    let mut parents: Vec<(PathBuf, OnceLock<bool>)> = Vec::new();
    let mut items: Vec<(&str, PathBuf, usize)> = Vec::new();

    for entry in entries.iter().filter(|entry| entry.index == '?').take(MAX_UNTRACKED_COUNTED) {
        if !is_safe_repo_path(&entry.path) {
            continue;
        }
        let path = root.join(&entry.path);
        let Some(parent) = path.parent() else {
            continue;
        };
        let parent_id = if let Some(&id) = parent_ids.get(parent) {
            id
        } else {
            let id = parents.len();
            let owned = parent.to_path_buf();
            parent_ids.insert(owned.clone(), id);
            parents.push((owned, OnceLock::new()));
            id
        };
        items.push((entry.path.as_str(), path, parent_id));
    }

    if items.is_empty() {
        return HashMap::new();
    }

    let check_item = |path: &Path, parent_id: usize| -> Option<u32> {
        let (parent, ok) = &parents[parent_id];
        if !*ok.get_or_init(|| check_parent(parent)) {
            return None;
        }
        count_untracked_file_lines(path)
    };

    if items.len() < UNTRACKED_PARALLEL_MIN {
        let mut out = HashMap::with_capacity(items.len());
        for (rel, path, parent_id) in items {
            if let Some(lines) = check_item(&path, parent_id) {
                out.insert(rel.to_string(), lines);
            }
        }
        return out;
    }

    let workers = std::thread::available_parallelism()
        .map(std::num::NonZeroUsize::get)
        .unwrap_or(4)
        .min(UNTRACKED_MAX_WORKERS)
        .min((items.len() / 4).max(1));
    let next = AtomicUsize::new(0);
    let items_ref = &items;
    let check_item_ref = &check_item;
    let next_ref = &next;

    let mut results = vec![None; items.len()];
    let batches = std::thread::scope(|scope| {
        let work = move || {
            let mut local = Vec::new();
            loop {
                let idx = next_ref.fetch_add(1, Ordering::Relaxed);
                let Some(&(_, ref path, parent_id)) = items_ref.get(idx) else {
                    break;
                };
                if let Some(lines) = check_item_ref(path, parent_id) {
                    local.push((idx, lines));
                }
            }
            local
        };
        let handles: Vec<_> = (1..workers).map(|_| scope.spawn(work)).collect();
        let mut all = Vec::with_capacity(workers);
        all.push(work());
        for handle in handles {
            if let Ok(local) = handle.join() {
                all.push(local);
            }
        }
        all
    });

    for batch in batches {
        for (idx, lines) in batch {
            results[idx] = Some(lines);
        }
    }

    let mut out = HashMap::with_capacity(items.len());
    for ((rel, _, _), lines) in items.into_iter().zip(results) {
        if let Some(lines) = lines {
            out.insert(rel.to_string(), lines);
        }
    }
    out
}

fn git_failure_changes(failure: GitFailure) -> SessionChanges {
    let (status, reason) = match failure {
        GitFailure::NotInstalled => ("no_git", None),
        GitFailure::NotRepo => ("not_repo", None),
        GitFailure::OtherOwner => (
            "error",
            Some(
                "Git refuses to read this repository because its folder belongs to another user. \
                 Add the folder to git's safe.directory setting to allow it.",
            ),
        ),
        GitFailure::OtherWorkTree => (
            "error",
            Some(
                "This repository's settings name another folder as its working folder \
                 (core.worktree). Iris does not list changes there.",
            ),
        ),
        GitFailure::TimedOut => ("error", Some("Git took too long to answer.")),
        GitFailure::Failed => ("error", Some("Git could not be run in this folder.")),
    };
    SessionChanges::failed(status, true, reason.map(ToString::to_string))
}

/// The changed files of the repository that holds `cwd`, on this computer.
pub fn collect_local_changes(cwd: Option<&str>) -> SessionChanges {
    let Some(folder) = usable_folder(cwd) else {
        return SessionChanges::failed("no_folder", true, None);
    };
    let limits = Limits::new(GIT_CHANGES_TIME);
    let listed = SealedRepo::open(&folder, &limits).and_then(|repo| {
        let status = repo.status(&repo.top, &["--untracked-files=all"], MAX_GIT_LIST_BYTES)?;
        let numstat = repo.diff(&["--numstat", "-z"], &[], MAX_GIT_LIST_BYTES)?;
        let entries = parse_porcelain(&complete_entries(&status));
        let stats = parse_numstat(&complete_entries(&numstat));
        let untracked_lines = count_untracked_lines(&repo.top, &entries);
        let (files, cut) = build_changed_files(entries, &stats, &untracked_lines, MAX_CHANGED_FILES);
        Ok(SessionChanges {
            status: "ok".to_string(),
            root: Some(display_path(&repo.top)),
            branch: repo.branch(),
            files,
            truncated: cut || status.truncated,
            local: true,
            reason: None,
        })
    });
    listed.unwrap_or_else(git_failure_changes)
}

const CHANGED_INSIDE_SUBMODULE: &str =
    "Files inside this submodule were changed. Open a session in its folder to see them.";
const DIFF_DENIED_REASON: &str = "Iris does not show files that usually hold passwords or keys.";
/// Files one diff may show, and what their names may take. A folder can hold any number.
const MAX_DIFF_FILES: usize = 500;
const MAX_DIFF_NAMES_BYTES: usize = 1024 * 1024;

/// The file names and the patch in the output of `git diff --raw -z --patch`. `None` when it does
/// not have that form.
fn split_named_patch(output: &[u8]) -> Option<(Vec<PathBuf>, &[u8])> {
    fn field(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
        let end = bytes.iter().position(|b| *b == 0)?;
        Some((&bytes[..end], &bytes[end + 1..]))
    }
    let mut names = Vec::new();
    let mut rest = output;
    while rest.first() == Some(&b':') {
        // ":<mode> <mode> <object> <object> <state>", with two names for a renamed or copied file.
        let (entry, after) = field(rest)?;
        let state = entry.rsplit(|b| *b == b' ').next()?;
        rest = after;
        for _ in 0..if matches!(state.first(), Some(b'R' | b'C')) { 2 } else { 1 } {
            let (name, after) = field(rest).filter(|(name, _)| !name.is_empty())?;
            names.push(path_from_git(name));
            rest = after;
        }
    }
    match rest {
        [] => Some((names, rest)),
        [0, patch @ ..] if !names.is_empty() => Some((names, patch)),
        _ => None,
    }
}

fn path_from_git(name: &[u8]) -> PathBuf {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        std::ffi::OsStr::from_bytes(name).into()
    }
    #[cfg(not(unix))]
    PathBuf::from(String::from_utf8_lossy(name).into_owned())
}

/// Where a path leads once its links are followed. `None` when nothing is there, and for a link to
/// another computer: it is not followed, and git shows only its own text.
fn leads_to(path: &Path) -> Option<PathBuf> {
    local_links::canonicalize(path).ok()
}

/// The diff of a new link. It shows where the link leads as text, as git does for a link it knows.
/// Asked about a new one, git can open what the link leads to.
fn link_patch(name: &str, leads: &Path) -> String {
    let mut leads = leads.to_string_lossy().into_owned();
    if cfg!(windows) {
        leads = leads.replace('\\', "/");
    }
    let lines: Vec<String> = leads.split('\n').map(|line| format!("+{line}\n")).collect();
    let count = if lines.len() > 1 { format!(",{}", lines.len()) } else { String::new() };
    format!(
        "diff --git a/{name} b/{name}\nnew file mode 120000\n--- /dev/null\n+++ b/{name}\n\
         @@ -0,0 +1{count} @@\n{}\\ No newline at end of file\n",
        lines.concat()
    )
}

/// Whether one of these files of a repository is never shown. Each is judged by its name in the
/// repository and by where a link leads.
fn any_is_secret(rule: &mut SecretRule, root: &Path, names: &[PathBuf]) -> bool {
    let top = leads_to(root).unwrap_or_else(|| root.to_path_buf());
    names.iter().any(|name| {
        let named = top.join(name);
        rule.refuses(&root.join(name))
            || leads_to(&named).is_some_and(|target| rule.refuses(&target))
            || rule.refuses(&named)
    })
}

/// The unified diff of one changed file against the last commit, on this computer. `root` is the
/// repository root a `SessionChanges` answer named; `path` (and `old_path`, for a renamed file)
/// are paths below it. Git takes such a path as a folder too, and shows a renamed file together
/// with its old name. So the names come from the same git run as the diff, and one file that is
/// never shown refuses all of it.
pub fn read_local_diff(root: &str, path: &str, old_path: Option<&str>, untracked: bool) -> ChangeDiff {
    let fail = |status: &str, reason: &str| ChangeDiff::failed(status, path, reason);
    let old_path = old_path.map(str::trim).filter(|p| !p.is_empty());
    if !is_safe_repo_path(path) || old_path.is_some_and(|p| !is_safe_repo_path(p)) {
        return fail("invalid", "This is not a path inside the repository.");
    }
    let Some(root) = usable_folder(Some(root)) else {
        return fail("not_repo", "The repository folder was not found.");
    };
    let target = root.join(path);
    let mut rule = SecretRule::new();
    let asked: Vec<&str> = old_path.into_iter().chain([path]).collect();
    let mut names: Vec<PathBuf> = asked.iter().map(PathBuf::from).collect();
    if any_is_secret(&mut rule, &root, &names) {
        return fail("denied", DIFF_DENIED_REASON);
    }

    let mut link = None;
    if untracked {
        let above = local_links::check(target.parent().unwrap_or(&root));
        match above.and_then(|()| fs::symlink_metadata(&target)) {
            Ok(meta) if meta.is_symlink() => link = fs::read_link(&target).ok(),
            Ok(meta) if meta.is_dir() => return fail("invalid", "This path is a folder, not a file."),
            Ok(meta) if meta.len() > MAX_TEXT_PREVIEW_BYTES as u64 => {
                return fail("too_large", "This file is too large to show as a diff.");
            }
            Ok(_) => {}
            Err(_) => return fail("missing", "This file was not found. It may have been moved or deleted."),
        }
    }
    let limits = Limits::new(GIT_CHANGES_TIME);
    let result = SealedRepo::open(&root, &limits).and_then(|repo| {
        // Paths are below the working folder, and only that one was listed.
        if fs::canonicalize(&repo.top).ok() != fs::canonicalize(&root).ok() {
            return Err(GitFailure::NotRepo);
        }
        // Any other file is compared with the last commit, whatever the request calls it.
        if untracked && repo.is_untracked(path)? {
            if let Some(link) = &link {
                let bytes = link_patch(path, link).into_bytes();
                return Ok((GitOutput { bytes, exit_code: Some(0), truncated: false }, true));
            }
            return Ok((repo.diff_untracked(path, MAX_TEXT_PREVIEW_BYTES)?, true));
        }
        let limit = MAX_DIFF_NAMES_BYTES + MAX_TEXT_PREVIEW_BYTES;
        Ok((repo.diff(&["--raw", "-z", "--patch"], &asked, limit)?, false))
    });
    let (output, is_new) = match result {
        Err(GitFailure::NotInstalled) => return fail("no_git", "Git is not installed on this computer."),
        Err(GitFailure::TimedOut) => return fail("error", "Git took too long to answer."),
        Err(_) => return fail("error", "Git could not produce this diff."),
        Ok(result) => result,
    };
    if output.truncated {
        return fail("too_large", "This diff is too large to show.");
    }
    // A comparison outside the index ends with 1 when the files differ.
    let finished = output.exit_code == Some(0) || (is_new && output.exit_code == Some(1));
    let split = if is_new { Some((Vec::new(), &output.bytes[..])) } else { split_named_patch(&output.bytes) };
    let Some((shown, patch)) = split.filter(|_| finished) else {
        return fail("error", "Git could not produce this diff.");
    };
    if shown.len() > MAX_DIFF_FILES || patch.len() > MAX_TEXT_PREVIEW_BYTES {
        return fail("too_large", "This diff is too large to show.");
    }
    // The asked paths once more: a link can have taken the place of a folder since the first time.
    names.extend(shown);
    if any_is_secret(&mut rule, &root, &names)
        || names.iter().any(|name| shows_iris_keys(&name.to_string_lossy(), patch))
    {
        return fail("denied", DIFF_DENIED_REASON);
    }
    let marker = target.join(".git");
    if patch.is_empty() && local_links::check(&marker).is_ok() && marker.exists() {
        return fail("empty", CHANGED_INSIDE_SUBMODULE);
    }
    ChangeDiff::from_text(path, String::from_utf8_lossy(patch).into_owned())
}

/// What a failed call of a remote git route means, and the words for it.
fn classify_remote_git_failure(status: u16, body: &Value) -> (&'static str, String) {
    let from_bridge =
        body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
    let bridge_message = body
        .pointer("/error/message")
        .and_then(Value::as_str)
        .map(|m| m.chars().take(200).collect::<String>());
    match status {
        404 | 405 | 501 if !from_bridge => (
            "no_bridge",
            "This session runs on another computer, and its gateway does not report changed \
             files. Install or update the optional iris-gateway-bridge plugin on that host to \
             see them here."
                .to_string(),
        ),
        401 => ("error", "The host rejected the access token.".to_string()),
        403 => ("denied", bridge_message.unwrap_or_else(|| DIFF_DENIED_REASON.to_string())),
        413 => ("too_large", "This diff is too large to show.".to_string()),
        400 => (
            "invalid",
            bridge_message.unwrap_or_else(|| "The host refused this request.".to_string()),
        ),
        _ => (
            "error",
            bridge_message.unwrap_or_else(|| format!("The host answered with HTTP {status}.")),
        ),
    }
}

const UNREACHABLE_REASON: &str =
    "The host could not be reached. Check that its gateway is running, then try again.";

/// Call a remote git route and return its JSON answer, or the status and reason of a failure.
async fn remote_git_json(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    route: &str,
    query: &[(&str, &str)],
    limit: usize,
) -> Result<Value, (&'static str, String)> {
    let (status, _content_type, body) = match gateway
        .agent_get_bytes(cfg, agent_id, route, query, limit)
        .await
    {
        Ok(answer) => answer,
        Err(GatewayError::Api { status: 413, .. }) => {
            return Err(("too_large", "The host's answer is too large to show.".to_string()));
        }
        Err(_) => return Err(("unreachable", UNREACHABLE_REASON.to_string())),
    };
    let json: Value = parse_json(&body, MAX_ANSWER_BYTES).unwrap_or(Value::Null);
    if !(200..300).contains(&status) {
        return Err(classify_remote_git_failure(status, &json));
    }
    if !json.is_object() {
        return Err(("error", "The host sent an answer Iris could not read.".to_string()));
    }
    Ok(json)
}

/// Turn the answer of the remote changes route into the same list a local repository gives.
pub fn changes_from_remote(json: &Value) -> SessionChanges {
    let text = |key: &str| json.get(key).and_then(Value::as_str);
    let reason = text("message").map(|m| m.chars().take(200).collect::<String>());
    match text("status") {
        Some("ok") => {}
        Some(status @ ("no_folder" | "not_repo" | "no_git")) => {
            return SessionChanges::failed(status, false, None);
        }
        _ => return SessionChanges::failed("error", false, reason),
    }
    let untracked_lines = json
        .get("untracked_lines")
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(path, lines)| Some((path.clone(), u32::try_from(lines.as_u64()?).ok()?)))
                .collect()
        })
        .unwrap_or_default();
    let (files, cut) = build_changed_files(
        parse_porcelain(text("porcelain").unwrap_or_default()),
        &parse_numstat(text("numstat").unwrap_or_default()),
        &untracked_lines,
        MAX_CHANGED_FILES,
    );
    SessionChanges {
        status: "ok".to_string(),
        root: text("root").map(str::to_string),
        branch: text("branch").filter(|b| !b.is_empty()).map(str::to_string),
        files,
        truncated: cut || json.get("truncated").and_then(Value::as_bool).unwrap_or(false),
        local: false,
        reason: None,
    }
}

/// The changed files of the repository a session works in: from git on this computer for a
/// local agent, through the bridge plugin for an agent on another one.
pub async fn session_changes(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    cwd: Option<&str>,
) -> Result<SessionChanges, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let cwd = cwd.map(ToString::to_string);
        return tokio::task::spawn_blocking(move || collect_local_changes(cwd.as_deref()))
            .await
            .map_err(|e| e.to_string());
    }
    let Some(cwd) = cwd.map(str::trim).filter(|c| is_plain_text_path(c) && !is_network_path(c)) else {
        return Ok(SessionChanges::failed("no_folder", false, None));
    };
    Ok(
        match remote_git_json(gateway, cfg, agent_id, CHANGES_ROUTE, &[("cwd", cwd)], MAX_REMOTE_CHANGES_BYTES)
            .await
        {
            Ok(json) => changes_from_remote(&json),
            // Only a diff can be refused or too large; for the list both mean it failed.
            Err((status @ ("no_bridge" | "unreachable"), reason)) => {
                SessionChanges::failed(status, false, Some(reason))
            }
            Err((_, reason)) => SessionChanges::failed("error", false, Some(reason)),
        },
    )
}

/// The unified diff of one changed file of a session's repository.
pub async fn session_change_diff(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    root: &str,
    path: &str,
    old_path: Option<&str>,
    untracked: bool,
) -> Result<ChangeDiff, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let (root, path) = (root.to_string(), path.to_string());
        let old_path = old_path.map(ToString::to_string);
        return tokio::task::spawn_blocking(move || {
            read_local_diff(&root, &path, old_path.as_deref(), untracked)
        })
        .await
        .map_err(|e| e.to_string());
    }
    let old_path = old_path.map(str::trim).filter(|p| !p.is_empty());
    if !is_safe_repo_path(path) || old_path.is_some_and(|p| !is_safe_repo_path(p)) {
        return Ok(ChangeDiff::failed("invalid", path, "This is not a path inside the repository."));
    }
    let mut query = vec![("root", root), ("path", path), ("untracked", if untracked { "1" } else { "0" })];
    if let Some(old_path) = old_path {
        query.push(("old_path", old_path));
    }
    // The diff travels as a JSON string, which can be longer than the text it holds.
    let limit = 2 * MAX_TEXT_PREVIEW_BYTES + 64 * 1024;
    Ok(match remote_git_json(gateway, cfg, agent_id, DIFF_ROUTE, &query, limit).await {
        Err((status, reason)) => ChangeDiff::failed(status, path, reason),
        Ok(json) => {
            let text = |key: &str| json.get(key).and_then(Value::as_str);
            match text("status") {
                Some("ok") => {
                    let diff = text("diff").unwrap_or_default();
                    if diff.len() > MAX_TEXT_PREVIEW_BYTES {
                        ChangeDiff::failed("too_large", path, "This diff is too large to show.")
                    } else {
                        ChangeDiff::from_text(path, diff.to_string())
                    }
                }
                Some(status @ ("empty" | "too_large" | "denied" | "invalid" | "missing" | "not_repo" | "no_git")) => {
                    ChangeDiff::failed(
                        status,
                        path,
                        text("message").unwrap_or("The host could not produce this diff."),
                    )
                }
                _ => ChangeDiff::failed(
                    "error",
                    path,
                    text("message").unwrap_or("The host could not produce this diff."),
                ),
            }
        }
    })
}

// --- Project scratchpad (Changes tab) -----------------------------------------------------
//
// One Markdown note per project, kept in `notes/<project id>.md` beside `config.json`, on the
// computer Iris runs on. A note is never written into the project's own folder, and is never
// sent to a gateway.

pub const NOTES_DIR: &str = "notes";
/// Largest note that is stored: 1 MB.
pub const MAX_NOTE_BYTES: usize = 1024 * 1024;
const MAX_PROJECT_ID_CHARS: usize = 80;
/// File names Windows reserves, whatever their extension.
const RESERVED_FILE_STEMS: &[&str] = &[
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8",
    "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
];

// One writer at a time: two saves of one note share a temp file name.
static NOTE_SAVE_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

/// Whether a project id can be used as a file name as it is: lower-case letters, digits, `-`,
/// `_` and `.`, not starting or ending with a dot, and not a name Windows reserves. Everything
/// that could name another folder (a separator, `..`, a drive) is thereby refused.
pub fn is_safe_project_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_PROJECT_ID_CHARS
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'.'))
        && !id.starts_with('.')
        && !id.ends_with('.')
        && !id.contains("..")
        && !RESERVED_FILE_STEMS.contains(&id.split('.').next().unwrap_or(id))
}

/// Where the note of a project is stored, given the path of `config.json`.
pub fn project_note_path(config_path: &Path, project_id: &str) -> Result<PathBuf, String> {
    if !is_safe_project_id(project_id) {
        return Err("This project has no usable id for a note.".to_string());
    }
    let dir = config_path.parent().map(Path::to_path_buf).unwrap_or_default();
    Ok(dir.join(NOTES_DIR).join(format!("{project_id}.md")))
}

/// The text of a note. A note that was never written is empty.
pub fn read_project_note(path: &Path) -> Result<String, String> {
    match fs::read(path) {
        Ok(bytes) if bytes.len() > MAX_NOTE_BYTES => {
            Err("This note is larger than Iris reads.".to_string())
        }
        Ok(bytes) => Ok(String::from_utf8_lossy(&bytes).into_owned()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(String::new()),
        Err(e) => Err(format!("The note could not be read: {e}")),
    }
}

/// Store a note through a temp file and a rename. An empty note removes its file.
pub fn write_project_note(path: &Path, text: &str) -> Result<(), String> {
    if text.len() > MAX_NOTE_BYTES {
        return Err("This note is too long to save. Notes can hold up to 1 MB.".to_string());
    }
    let failed = |e: std::io::Error| format!("The note could not be saved: {e}");
    let _guard = NOTE_SAVE_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if text.is_empty() {
        return match fs::remove_file(path) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(failed(e)),
            _ => Ok(()),
        };
    }
    if let Some(parent) = path.parent() {
        crate::private_files::create_dir_all(parent).map_err(failed)?;
    }
    let tmp = path.with_extension("md.tmp");
    crate::private_files::write(&tmp, text).map_err(failed)?;
    fs::rename(&tmp, path).map_err(failed)
}

#[cfg(test)]
pub(crate) mod tests {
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
        for page in ["report.html", "report.HTM"] {
            assert_eq!(classify_preview(Path::new(page)), PreviewClass::Html, "{page}");
        }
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

    /// These paths are only resolved, never opened, so a failure here cannot contact the host.
    #[test]
    fn refuses_network_paths_with_either_slash_and_after_the_home_folder() {
        for path in [
            r"\/192.0.2.1/share/notes.md",
            r"/\192.0.2.1\share\notes.md",
            "file:///%5C192.0.2.1/share/notes.md",
            "~///192.0.2.1/share/notes.md",
            r"~\\\192.0.2.1\share\notes.md",
            r"~/\/192.0.2.1/share/notes.md",
            r"~//\192.0.2.1\share\notes.md",
        ] {
            let reason = resolve_local_target(path, None).unwrap_err();
            assert!(reason.contains("network share"), "{path:?}: {reason}");
        }
        for base in [r"\/192.0.2.1/share", r"/\192.0.2.1\share"] {
            assert!(resolve_local_target("notes.md", Some(base)).is_err(), "{base:?}");
        }

        let home = BaseDirs::new().unwrap().home_dir().to_path_buf();
        assert_eq!(resolve_local_target("~", None).unwrap(), home);
        assert_eq!(resolve_local_target("~/notes.md", None).unwrap(), home.join("notes.md"));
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
    fn keys_of_hermes_iris_and_git_are_neither_read_nor_saved_but_can_be_revealed() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("hermes-home");
        for name in ["SOUL.md", "state.db", "config.yaml", "auth.json", "mcp-tokens/demo.json", "attachments/a.json"] {
            fs::create_dir_all(home.join(name).parent().unwrap()).unwrap();
            fs::write(home.join(name), "demo").unwrap();
        }
        let project = dir.path().join("demo-app");
        fs::create_dir_all(project.join(".git/objects/1a")).unwrap();
        fs::write(project.join(".git/config"), "demo").unwrap();
        fs::write(project.join(".git/objects/1a/2b"), "demo").unwrap();
        let iris = dir.path().join("iris-config");
        fs::create_dir(&iris).unwrap();
        fs::write(iris.join("secrets.json"), r#"{"iris:host:host-local": "invented"}"#).unwrap();
        fs::write(iris.join("web-devices.json"), "[]").unwrap();

        for path in [
            home.join("config.yaml"),
            home.join("auth.json"),
            home.join("mcp-tokens/demo.json"),
            project.join(".git/config"),
            project.join(".git/objects/1a/2b"),
            iris.join("secrets.json"),
            iris.join("web-devices.json"),
        ] {
            let preview = read_local_preview(&path_text(&path), None);
            assert_eq!(preview.status, "denied", "{path:?}");
            assert!(preview.content.is_none());
            let canonical = fs::canonicalize(&path).unwrap();
            assert_eq!(open_for_download(&canonical).unwrap_err(), OPEN_DENIED_REASON, "{path:?}");
        }
        // Showing where a file lies gives nothing of it away.
        assert!(selection_target(&path_text(&home.join("config.yaml")), None).is_ok());

        fs::write(project.join("secrets.json"), r#"{"stage": "demo"}"#).unwrap();
        for path in [home.join("SOUL.md"), home.join("attachments/a.json"), project.join("secrets.json")] {
            assert_eq!(read_local_preview(&path_text(&path), None).status, "ok", "{path:?}");
            assert!(open_for_download(&fs::canonicalize(&path).unwrap()).is_ok(), "{path:?}");
        }
    }

    #[test]
    fn a_download_is_refused_when_a_link_took_the_place_of_its_folder() {
        let dir = tempdir().unwrap();
        for (folder, text) in [("docs", "public"), (".ssh", "invented")] {
            fs::create_dir(dir.path().join(folder)).unwrap();
            fs::write(dir.path().join(folder).join("config"), text).unwrap();
        }
        let checked = selection_target(&path_text(&dir.path().join("docs/config")), None).unwrap();
        let mut file = open_for_download(&checked).unwrap();
        let mut sent = String::new();
        file.read_to_string(&mut sent).unwrap();
        assert_eq!(sent, "public");
        drop(file);
        fs::rename(dir.path().join("docs"), dir.path().join("before")).unwrap();
        crate::secret_files::tests::link_folder(&dir.path().join(".ssh"), &dir.path().join("docs"));
        assert_eq!(open_for_download(&checked).unwrap_err(), OPEN_DENIED_REASON);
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
    fn enforces_the_limit_of_each_class_separately() {
        let dir = tempdir().unwrap();
        let text = dir.path().join("big.log");
        fs::write(&text, "x".repeat(65)).unwrap();
        let image = dir.path().join("big.png");
        fs::write(&image, vec![7u8; 65]).unwrap();
        let page = dir.path().join("big.html");
        fs::write(&page, "x".repeat(65)).unwrap();
        let read = |path: &Path, text: usize, html: usize, binary: usize| {
            read_local_preview_with_limits(&path_text(path), None, |class| match class {
                PreviewClass::Binary(_) => binary,
                PreviewClass::Html => html,
                _ => text,
            })
        };

        assert_eq!(read(&text, 65, 1, 1).status, "ok");

        let over = read(&text, 64, 128, 128);
        assert_eq!(over.status, "too_large");
        assert_eq!(over.size, Some(65));
        assert_eq!(over.limit, Some(64));
        assert!(over.content.is_none());

        // The same 65 bytes pass as an image or a page under the limit of that class and fail
        // under a smaller one, whatever the others are.
        assert_eq!(read(&image, 64, 64, 128).status, "ok");
        let image_over = read(&image, 128, 128, 64);
        assert_eq!(image_over.status, "too_large");
        assert_eq!(image_over.limit, Some(64));
        assert_eq!(read(&page, 64, 128, 64).status, "ok");
        let page_over = read(&page, 128, 64, 128);
        assert_eq!(page_over.status, "too_large");
        assert_eq!(page_over.limit, Some(64));
    }

    #[test]
    fn default_limits_are_two_and_twenty_five_megabytes() {
        assert_eq!(MAX_TEXT_PREVIEW_BYTES, 2 * 1024 * 1024);
        assert_eq!(MAX_HTML_PREVIEW_BYTES, 25 * 1024 * 1024);
        assert_eq!(MAX_BINARY_PREVIEW_BYTES, 25 * 1024 * 1024);
        let dir = tempdir().unwrap();
        let big = dir.path().join("big.txt");
        fs::write(&big, vec![b'a'; MAX_TEXT_PREVIEW_BYTES + 1]).unwrap();
        let preview = read_local_preview(&path_text(&big), None);
        assert_eq!(preview.status, "too_large");
        assert!(preview.reason.unwrap().contains("2 MB"));

        // A self-contained page of the same size and more is read whole, up to its own limit.
        for name in ["album.html", "album.HTM"] {
            let page = dir.path().join(name);
            fs::write(&page, vec![b'a'; MAX_HTML_PREVIEW_BYTES]).unwrap();
            let preview = read_local_preview(&path_text(&page), None);
            assert_eq!(preview.status, "ok", "{name}");
            assert_eq!(preview.encoding.as_deref(), Some("text"));
            assert_eq!(preview.content.unwrap().len(), MAX_HTML_PREVIEW_BYTES);
            fs::write(&page, vec![b'a'; MAX_HTML_PREVIEW_BYTES + 1]).unwrap();
            let over = read_local_preview(&path_text(&page), None);
            assert_eq!(over.status, "too_large", "{name}");
            assert_eq!(over.limit, Some(MAX_HTML_PREVIEW_BYTES as u64));
            fs::remove_file(&page).unwrap();
        }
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

    /// A gateway on another computer (a loopback alias Iris does not take for this one) whose
    /// plugin holds `/demo/<name>` files. `old` is a plugin from before pages had a limit of
    /// their own and before downloads: it ignores `download` and names no limit.
    async fn spawn_bridge(old: bool) -> (String, tokio::task::JoinHandle<()>) {
        use axum::extract::Query;
        use axum::http::HeaderMap;
        use axum::response::{IntoResponse, Response};
        async fn read(old: bool, headers: HeaderMap, q: std::collections::HashMap<String, String>) -> Response {
            let error = |status: u16, code: &str, limit: Option<usize>| {
                let mut error = json!({ "type": "iris_bridge_error", "code": code, "message": code });
                if let Some(limit) = limit {
                    error["limit"] = limit.into();
                }
                (axum::http::StatusCode::from_u16(status).unwrap(), axum::Json(json!({ "error": error })))
                    .into_response()
            };
            assert_eq!(headers["authorization"], "Bearer test-only");
            assert_eq!(q["base"], "/demo");
            let size = match q["path"].as_str() {
                "small.html" => 40,
                "report.html" => 5 * 1024 * 1024,
                "film.html" => MAX_HTML_PREVIEW_BYTES + 1,
                "data.zip" => 3000,
                "empty.html" => 0,
                "private.pem" => return error(403, "path_denied", None),
                _ => return error(404, "not_found", None),
            };
            if !old && q.contains_key("download") {
                let range = headers["range"].to_str().unwrap().trim_start_matches("bytes=").to_string();
                if size == 0 {
                    return (axum::http::StatusCode::RANGE_NOT_SATISFIABLE, [("content-range", "bytes */0")])
                        .into_response();
                }
                let (start, end) = range.split_once('-').unwrap();
                let len = end.parse::<usize>().unwrap() - start.parse::<usize>().unwrap() + 1;
                return (
                    axum::http::StatusCode::PARTIAL_CONTENT,
                    [
                        ("content-range", format!("bytes {range}/{size}")),
                        ("content-type", "application/octet-stream".to_string()),
                    ],
                    vec![b'x'; len],
                )
                    .into_response();
            }
            let page_limit = if old { MAX_TEXT_PREVIEW_BYTES } else { MAX_HTML_PREVIEW_BYTES };
            if q["path"].ends_with(".zip") {
                error(415, "unsupported_type", None)
            } else if size > page_limit {
                error(413, "too_large", (!old).then_some(page_limit))
            } else {
                vec![b'x'; size].into_response()
            }
        }
        let route = axum::routing::get(
            move |headers: HeaderMap, Query(q): Query<std::collections::HashMap<String, String>>| {
                read(old, headers, q)
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://127.1:{}", listener.local_addr().unwrap().port());
        let app = axum::Router::new().route(PREVIEW_ROUTE, route);
        (base, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
    }

    #[tokio::test]
    async fn a_large_page_on_another_host_is_read_and_an_older_plugin_is_named() {
        for old in [false, true] {
            let (url, server) = spawn_bridge(old).await;
            let dir = tempdir().unwrap();
            let state = crate::media_stream::tests::fixture(&dir, &url);
            let cfg = state.snapshot_config().unwrap();
            let preview = |path: &'static str| preview_file(&state.gateway, &cfg, "alpha", path, Some("/demo"));

            assert_eq!(preview("small.html").await.unwrap().status, "ok");
            let report = preview("report.html").await.unwrap();
            let film = preview("film.html").await.unwrap();
            assert_eq!(film.status, "too_large");
            if old {
                for refused in [report, film] {
                    assert_eq!(refused.status, "too_large");
                    // The 25 MB limit is not the one that applied, so it is not named.
                    assert_eq!(refused.limit, None);
                    assert!(refused.reason.unwrap().contains("Update the plugin"));
                }
            } else {
                assert_eq!(report.status, "ok");
                assert_eq!(report.encoding.as_deref(), Some("text"));
                assert_eq!(report.content.unwrap().len(), 5 * 1024 * 1024);
                assert_eq!(film.limit, Some(MAX_HTML_PREVIEW_BYTES as u64));
            }
            server.abort();
        }
    }

    #[tokio::test]
    async fn a_file_on_another_host_is_downloaded_through_its_plugin() {
        let (url, server) = spawn_bridge(false).await;
        let dir = tempdir().unwrap();
        let state = crate::media_stream::tests::fixture(&dir, &url);
        let cfg = state.snapshot_config().unwrap();
        let download = |path: &'static str| download_file(&state, false, &cfg, "alpha", path, Some("/demo"));

        // Over the preview limit, and in a format without a viewer.
        for (name, size) in [("film.html", MAX_HTML_PREVIEW_BYTES + 1), ("data.zip", 3000)] {
            let offered = download(name).await.unwrap();
            assert_eq!(offered.name, name);
            let answer = reqwest::get(&offered.url).await.unwrap();
            assert_eq!(answer.status(), 200);
            assert_eq!(answer.headers()["content-type"], "application/octet-stream");
            assert!(answer.headers()["content-disposition"].to_str().unwrap().starts_with("attachment; "));
            assert_eq!(answer.bytes().await.unwrap().len(), size, "{name}");
        }
        assert!(download("empty.html").await.unwrap_err().contains("empty"));
        assert_eq!(download("private.pem").await.unwrap_err(), "path_denied");
        assert!(download("gone.zip").await.unwrap_err().contains("not found"));
        assert!(download("//fileserver/share/a.zip").await.unwrap_err().contains("not a valid"));
        server.abort();

        let (url, server) = spawn_bridge(true).await;
        let state = crate::media_stream::tests::fixture(&dir, &url);
        let cfg = state.snapshot_config().unwrap();
        for name in ["small.html", "film.html", "data.zip"] {
            let refused = download_file(&state, false, &cfg, "alpha", name, Some("/demo")).await.unwrap_err();
            assert!(refused.contains("newer iris-gateway-bridge"), "{name}: {refused}");
        }
        server.abort();
    }

    /// A loopback server that answers the preview route with a 500 and the body `body` makes.
    async fn spawn_failing_bridge(
        body: impl Fn() -> axum::body::Body + Clone + Send + Sync + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let route = axum::routing::get(move || {
            let body = body();
            async move { (axum::http::StatusCode::INTERNAL_SERVER_ERROR, body) }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let app = axum::Router::new().route(PREVIEW_ROUTE, route);
        (base, tokio::spawn(async move { axum::serve(listener, app).await.unwrap() }))
    }

    #[tokio::test]
    async fn an_error_answer_to_a_download_is_read_up_to_a_limit() {
        // Both answers are valid; only the length tells them apart.
        let padded = |len: usize| {
            let error = json!({ "error": { "type": "iris_bridge_error", "message": "disk failed" } });
            format!("{error}{}", " ".repeat(len - error.to_string().len()))
        };
        for (len, reason) in [
            (MAX_ERROR_ANSWER_BYTES, "disk failed"),
            (MAX_ERROR_ANSWER_BYTES + 1, "The host answered with HTTP 500."),
        ] {
            let body = padded(len);
            let (url, server) = spawn_failing_bridge(move || body.clone().into()).await;
            let dir = tempdir().unwrap();
            let state = crate::media_stream::tests::fixture(&dir, &url);
            let cfg = state.snapshot_config().unwrap();
            let host = cfg.host_for_agent("alpha").unwrap().1;
            let refused = remote_download_size(&state.gateway, &cfg, "alpha", host, &[]).await;
            assert_eq!(refused.unwrap_err(), reason, "{len}");
            server.abort();
        }
    }

    #[tokio::test]
    async fn an_error_answer_that_never_ends_is_given_up() {
        // One byte at a time, never idle for long and far below the size limit.
        let (url, server) = spawn_failing_bridge(|| {
            axum::body::Body::from_stream(futures_util::stream::unfold((), |()| async {
                tokio::time::sleep(Duration::from_millis(20)).await;
                Some((Ok::<_, std::io::Error>(" "), ()))
            }))
        })
        .await;
        let dir = tempdir().unwrap();
        let state = crate::media_stream::tests::fixture(&dir, &url);
        let cfg = state.snapshot_config().unwrap();
        let host = cfg.host_for_agent("alpha").unwrap().1;
        let range = "bytes=0-0".to_string();
        let answer = state.gateway.host_range(host, &url, PREVIEW_ROUTE, &[], range).await.unwrap();
        assert_eq!(answer.status(), 500);
        let read = read_error_answer(answer, Duration::from_millis(300));
        let body = tokio::time::timeout(Duration::from_secs(10), read).await.expect("gives up");
        assert_eq!(body, Value::Null);
        server.abort();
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

    #[test]
    fn reads_the_status_of_a_real_repository_relative_to_the_asked_folder() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let root = dir.path();
        git_in(root, &["init", "--quiet"]);
        fs::create_dir(root.join("web")).unwrap();
        fs::write(root.join("web").join("staged.ts"), "export {};\n").unwrap();
        fs::write(root.join("web").join("loose.ts"), "export {};\n").unwrap();
        fs::write(root.join("top.md"), "# Top\n").unwrap();
        git_in(root, &["add", "web/staged.ts"]);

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
    fn selects_existing_files_and_folders_without_opening_files() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("demo app");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("index.html");
        fs::write(&file, "hello").unwrap();
        let base = path_text(dir.path());
        let target = selection_target("demo app/index.html", Some(&base)).unwrap();
        assert_eq!(target, fs::canonicalize(&file).unwrap());
        for path in [target, selection_target(&path_text(&folder), None).unwrap()] {
            let (program, args) = selection_command(&path);
            if cfg!(windows) {
                assert_eq!(program, "explorer.exe");
                assert_eq!(args, ["/select,", &display_path(&path)]);
            } else if cfg!(target_os = "macos") {
                assert_eq!(args, ["-R", &display_path(&path)]);
            } else {
                assert_eq!(args, [display_path(path.parent().unwrap())]);
            }
        }
        fs::write(folder.join("id_rsa"), "private").unwrap();
        assert!(selection_target("demo app/id_rsa", Some(&base)).is_err());
        assert!(selection_target("missing", Some(&base)).is_err());
        assert!(selection_target("demo app/index.html", None).is_err());
        assert!(selection_target(r"\\server\share", None).is_err());
    }

    /// Only the refusals: a page that passes would open in the browser of whoever runs the test.
    #[test]
    fn only_web_pages_of_this_computer_open_in_the_browser() {
        let dir = tempdir().unwrap();
        let base = path_text(dir.path());
        for name in ["notes.md", "setup.exe", "logo.svg", "run.bat", "page.html.lnk"] {
            fs::write(dir.path().join(name), "x").unwrap();
        }
        fs::create_dir(dir.path().join("folder.html")).unwrap();
        fs::create_dir(dir.path().join(".ssh")).unwrap();
        fs::write(dir.path().join(".ssh").join("page.html"), "x").unwrap();
        let mut cfg = IrisConfig::default();
        cfg.hosts[0].base_url = "http://localhost".into();
        let open = |cfg: &IrisConfig, path: &str| {
            open_page_in_browser(cfg, "local-root", path, Some(&base)).unwrap_err()
        };
        for name in ["notes.md", "setup.exe", "logo.svg", "run.bat", "page.html.lnk", "folder.html"] {
            assert!(open(&cfg, name).contains("Only web pages"), "{name}");
        }
        assert!(open(&cfg, ".ssh/page.html").contains("private files"));
        assert!(open(&cfg, "gone.html").contains("not found"));
        open(&cfg, r"\\fileserver\share\page.html");
        cfg.hosts[0].base_url = "http://remote.example".into();
        assert!(open(&cfg, "gone.html").contains("this computer"));
    }

    #[test]
    fn refuses_remote_or_reassigned_agents_before_resolving_a_chat_path() {
        let mut cfg = IrisConfig::default();
        for (url, expected) in [("http://remote.example", "local"), ("http://localhost", "other")] {
            cfg.hosts[0].base_url = url.into();
            let error = open_folder_in_file_manager(&cfg, "local-root", "", Some(expected), None)
                .unwrap_err();
            assert!(error.contains("host"));
        }
    }

    #[test]
    fn the_file_manager_is_handed_a_plain_folder_path() {
        let dir = tempdir().unwrap();
        let folder = resolve_local_folder(&path_text(dir.path())).unwrap();
        let (program, args) = file_manager_command(&folder);
        assert!(!program.is_empty());
        assert!(!args[0].starts_with(r"\\?\"));
        assert!(Path::new(args.last().unwrap()).is_dir());

        let file = dir.path().join("notes.md");
        fs::write(&file, "# Notes").unwrap();
        assert!(resolve_local_folder(&path_text(&file)).is_err());
        assert!(resolve_local_folder(r"\\fileserver\share").is_err());
        assert!(resolve_local_folder("demo-app").is_err());
    }

    // --- Changed files ---

    #[test]
    fn parses_porcelain_entries_with_renames_spaces_and_untracked_files() {
        let text = " M src/app.ts\0M  README.md\0R  docs/new name.md\0docs/old.md\0?? notes/todo.md\0\
                    UU src/merge.rs\0!! target/out.bin\0";
        let entries = parse_porcelain(text);
        assert_eq!(entries.len(), 6);
        assert_eq!(
            entries[0],
            PorcelainEntry { index: ' ', worktree: 'M', path: "src/app.ts".into(), old_path: None }
        );
        assert_eq!(entries[1].index, 'M');
        assert_eq!(entries[2].path, "docs/new name.md");
        assert_eq!(entries[2].old_path.as_deref(), Some("docs/old.md"));
        assert_eq!((entries[3].index, entries[3].worktree), ('?', '?'));
        assert_eq!(entries[4].path, "src/merge.rs");
        assert_eq!(entries[5].index, '!');
    }

    #[test]
    fn porcelain_parsing_skips_what_is_not_an_entry() {
        assert!(parse_porcelain("").is_empty());
        assert!(parse_porcelain("\0\0").is_empty());
        assert!(parse_porcelain("M\0MM\0 M \0nonsense\0").is_empty());
        // A renamed entry whose old path was cut off is still listed.
        let cut = parse_porcelain("R  new.md\0");
        assert_eq!(cut.len(), 1);
        assert_eq!(cut[0].old_path, None);
    }

    #[test]
    fn parses_the_diff_stat_with_binary_and_renamed_files() {
        let text = "12\t3\tsrc/app.ts\0-\t-\tlogo.png\x000\t0\t\0docs/old.md\0docs/new name.md\0\
                    7\t0\tpath with\ttab.txt\0bad\t1\tskipped.txt\0";
        let stats = parse_numstat(text);
        assert_eq!(stats.len(), 4);
        assert_eq!(stats["src/app.ts"], DiffStat { added: Some(12), deleted: Some(3) });
        assert_eq!(stats["logo.png"], DiffStat { added: None, deleted: None });
        assert_eq!(stats["docs/new name.md"], DiffStat { added: Some(0), deleted: Some(0) });
        assert_eq!(stats["path with\ttab.txt"].added, Some(7));
        assert!(!stats.contains_key("docs/old.md"));
        assert!(parse_numstat("").is_empty());
    }

    #[test]
    fn joins_status_and_counts_into_a_sorted_list() {
        let entries = parse_porcelain(
            "?? notes/todo.md\0 M src/app.ts\0A  src/new.rs\0 D old.txt\0R  b.md\0a.md\0\
             UU src/merge.rs\0 M logo.png\0?? data.bin\0!! target/out.bin\0",
        );
        let stats = parse_numstat(
            "12\t3\tsrc/app.ts\x0040\t0\tsrc/new.rs\x000\t9\told.txt\x001\t1\t\0a.md\0b.md\0-\t-\tlogo.png\0",
        );
        let untracked = [("notes/todo.md".to_string(), 5u32)].into_iter().collect();
        let (files, truncated) = build_changed_files(entries, &stats, &untracked, 100);
        assert!(!truncated);
        let summary: Vec<(&str, &str)> =
            files.iter().map(|f| (f.path.as_str(), f.kind.as_str())).collect();
        assert_eq!(
            summary,
            vec![
                ("b.md", "renamed"),
                ("data.bin", "untracked"),
                ("logo.png", "modified"),
                ("notes/todo.md", "untracked"),
                ("old.txt", "deleted"),
                ("src/app.ts", "modified"),
                ("src/merge.rs", "conflicted"),
                ("src/new.rs", "added"),
            ]
        );
        let by_path = |path: &str| files.iter().find(|f| f.path == path).unwrap();
        assert_eq!((by_path("src/app.ts").added, by_path("src/app.ts").deleted), (Some(12), Some(3)));
        assert!(!by_path("src/app.ts").staged);
        assert!(by_path("src/new.rs").staged);
        assert_eq!(by_path("b.md").old_path.as_deref(), Some("a.md"));
        assert!(by_path("logo.png").binary);
        assert_eq!((by_path("notes/todo.md").added, by_path("notes/todo.md").deleted), (Some(5), Some(0)));
        assert_eq!(by_path("data.bin").added, None);
        assert_eq!(by_path("src/merge.rs").added, None);

        let many = parse_porcelain(" M a\0 M b\0 M c\0");
        let (cut, truncated) = build_changed_files(many, &stats, &untracked, 2);
        assert_eq!(cut.len(), 2);
        assert!(truncated);
    }

    #[test]
    fn repository_paths_cannot_lead_out_of_the_repository() {
        for good in ["README.md", "src/lib/app.ts", "docs/new name.md", "-dash.txt", ":colon"] {
            assert!(is_safe_repo_path(good), "{good:?}");
        }
        for bad in ["", "../outside.md", "src/../../outside.md", "/etc/hosts", "\\share", "./a.md", "a\0b"] {
            assert!(!is_safe_repo_path(bad), "{bad:?}");
        }
        #[cfg(windows)]
        for bad in [r"C:\demo\a.md", "C:a.md", r"..\outside.md", r"\\fileserver\share\a.md"] {
            assert!(!is_safe_repo_path(bad), "{bad:?}");
        }
        let refused = read_local_diff("/workspace/demo-app", "../outside.md", None, false);
        assert_eq!(refused.status, "invalid");
        let refused_old = read_local_diff("/workspace/demo-app", "a.md", Some("/etc/hosts"), false);
        assert_eq!(refused_old.status, "invalid");
    }

    #[test]
    fn a_missing_folder_or_none_at_all_is_reported_as_no_folder() {
        let dir = tempdir().unwrap();
        assert_eq!(collect_local_changes(None).status, "no_folder");
        assert_eq!(collect_local_changes(Some("  ")).status, "no_folder");
        assert_eq!(collect_local_changes(Some("demo-app")).status, "no_folder");
        assert_eq!(collect_local_changes(Some(r"\\fileserver\share")).status, "no_folder");
        let gone = dir.path().join("gone");
        assert_eq!(collect_local_changes(Some(&path_text(&gone))).status, "no_folder");
    }

    /// Runs on every platform: the command is only put together, nothing is opened.
    #[test]
    fn macos_selects_a_possible_program_and_opens_other_folders() {
        let dir = tempdir().unwrap();
        let args_for = |name: &str, inside: &str| {
            let folder = dir.path().join(name);
            fs::create_dir_all(folder.join(inside)).unwrap();
            let folder = resolve_local_folder(&path_text(&folder)).unwrap();
            let (program, args) = file_manager_command_on("macos", &folder);
            assert_eq!(program, "open");
            assert_eq!(args.last(), Some(&display_path(&folder)));
            args.len()
        };
        for (name, inside) in
            [("docs.app", "src"), ("Tools.APP", "Contents"), (".app", "src"), ("notes.workflow", "src"), ("plain", "Contents")]
        {
            assert_eq!(args_for(name, inside), 2, "{name} is selected");
        }
        for (name, inside) in [("demo-app", "src"), ("demo app", "docs"), (".github", "workflows")] {
            assert_eq!(args_for(name, inside), 1, "{name} is opened");
        }
        assert_eq!(file_manager_command_on("macos", &dir.path().join("docs.app")).1[0], "-R");
        assert_eq!(file_manager_command_on("linux", &dir.path().join("docs.app")).1.len(), 1);
    }

    pub(crate) fn git_available() -> bool {
        std::process::Command::new("git").arg("--version").output().is_ok_and(|o| o.status.success())
    }

    pub(crate) fn git_in(dir: &Path, args: &[&str]) {
        let output = std::process::Command::new("git")
            .current_dir(dir)
            .args(["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .unwrap();
        assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    }

    #[test]
    fn lists_and_diffs_the_changes_of_a_real_repository() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let repo = dir.path().join("demo-app");
        fs::create_dir_all(repo.join("src")).unwrap();
        let repo_text = path_text(&repo);

        // A folder that is not a repository. (A temp folder is not expected to be inside one.)
        assert_eq!(collect_local_changes(Some(&repo_text)).status, "not_repo");

        git_in(&repo, &["init", "--quiet", "--initial-branch=main"]);
        // No commit yet: an untracked file is still listed and can be shown.
        fs::write(repo.join("README.md"), "# Demo\n").unwrap();
        let unborn = collect_local_changes(Some(&repo_text));
        assert_eq!(unborn.status, "ok");
        assert_eq!(unborn.files.len(), 1);
        assert_eq!(unborn.files[0].kind, "untracked");

        fs::write(repo.join("src").join("app.ts"), "one\ntwo\nthree\n").unwrap();
        fs::write(repo.join("old.txt"), "bye\n").unwrap();
        git_in(&repo, &["add", "."]);
        git_in(&repo, &["commit", "--quiet", "-m", "first"]);

        let clean = collect_local_changes(Some(&repo_text));
        assert_eq!(clean.status, "ok");
        assert!(clean.files.is_empty());
        assert_eq!(clean.branch.as_deref(), Some("main"));
        assert!(clean.local);

        fs::write(repo.join("src").join("app.ts"), "one\n2\nthree\nfour\n").unwrap();
        fs::remove_file(repo.join("old.txt")).unwrap();
        fs::write(repo.join("notes.md"), "a\nb").unwrap();
        fs::write(repo.join(".env"), "TOKEN=demo\n").unwrap();

        // Asked from a sub-folder, the whole repository is listed.
        let changes = collect_local_changes(Some(&path_text(&repo.join("src"))));
        assert_eq!(changes.status, "ok");
        let root = changes.root.clone().unwrap();
        let by_path = |path: &str| changes.files.iter().find(|f| f.path == path).unwrap();
        assert_eq!(changes.files.len(), 4);
        assert_eq!(by_path("src/app.ts").kind, "modified");
        assert_eq!((by_path("src/app.ts").added, by_path("src/app.ts").deleted), (Some(2), Some(1)));
        assert_eq!(by_path("old.txt").kind, "deleted");
        assert_eq!(by_path("old.txt").deleted, Some(1));
        assert_eq!(by_path("notes.md").kind, "untracked");
        assert_eq!(by_path("notes.md").added, Some(2));

        let modified = read_local_diff(&root, "src/app.ts", None, false);
        assert_eq!(modified.status, "ok", "{:?}", modified.reason);
        let text = modified.diff.unwrap();
        assert!(text.contains("-two") && text.contains("+2") && text.contains("+four"), "{text}");

        let untracked = read_local_diff(&root, "notes.md", None, true);
        assert_eq!(untracked.status, "ok", "{:?}", untracked.reason);
        let text = untracked.diff.unwrap();
        assert!(text.contains("new file") && text.contains("+a") && text.contains("+b"), "{text}");

        let deleted = read_local_diff(&root, "old.txt", None, false);
        assert_eq!(deleted.status, "ok");
        assert!(deleted.diff.unwrap().contains("-bye"));

        // A file that usually holds secrets is listed by name but never shown.
        let secret = read_local_diff(&root, ".env", None, true);
        assert_eq!(secret.status, "denied");
        assert!(secret.diff.is_none());

        assert_eq!(read_local_diff(&root, "README.md", None, false).status, "empty");
        assert_eq!(read_local_diff(&root, "gone.md", None, true).status, "missing");
    }

    /// A repository with one commit of these files.
    fn committed(dir: &Path, files: &[(&str, &str)]) -> (PathBuf, String) {
        let repo = dir.join("demo-app");
        for (name, text) in files {
            let path = repo.join(name);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        git_in(&repo, &["init", "--quiet", "--initial-branch=main"]);
        git_in(&repo, &["add", "--force", "."]);
        git_in(&repo, &["commit", "--quiet", "-m", "first"]);
        let root = path_text(&repo);
        (repo, root)
    }

    #[test]
    fn names_and_patch_are_split() {
        let output = b":100644 100644 1a 2b M\0a b\0:100644 100644 1a 1a R100\0old\0new\0\0diff --git";
        let (names, patch) = split_named_patch(output).unwrap();
        assert_eq!(names, ["a b", "old", "new"].map(PathBuf::from));
        assert_eq!(patch, b"diff --git");
        assert_eq!(split_named_patch(b""), Some((Vec::new(), &b""[..])));
        assert_eq!(split_named_patch(b":1 1 1a 2b M\0a\0").unwrap().1, b"");
        let others: [&[u8]; 4] = [b"diff --git a", b"\0diff --git a", b":1 1 1a 2b M\0a", b":1 1 a b R100\0a\0"];
        for other in others {
            assert_eq!(split_named_patch(other), None);
        }
    }

    #[test]
    fn a_folder_is_shown_unless_a_file_that_holds_keys_is_in_it() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let (repo, root) = committed(dir.path(), &[("config/app.txt", "one\n"), ("config/server.pem", "invented\n")]);
        fs::write(repo.join("config/app.txt"), "two\n").unwrap();
        assert!(read_local_diff(&root, "config", None, false).diff.unwrap().contains("+two"));
        fs::write(repo.join("config/server.pem"), "other\n").unwrap();
        let refused = read_local_diff(&root, "config", None, false);
        assert_eq!((refused.status.as_str(), refused.diff), ("denied", None));
        // The folder has become a file: git shows what was in the folder.
        fs::remove_dir_all(repo.join("config")).unwrap();
        fs::write(repo.join("config"), "three\n").unwrap();
        assert_eq!(read_local_diff(&root, "config", None, false).status, "denied");
        let new = read_local_diff(&root, "config", None, true).diff.unwrap();
        assert!(new.contains("+three") && !new.contains("invented"));
    }

    #[test]
    fn a_renamed_file_is_judged_by_both_names() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let text = "one\ntwo\nthree\nfour\nfive\n";
        let (repo, root) = committed(dir.path(), &[("server.key", text), ("README.md", "# Demo\n")]);
        git_in(&repo, &["mv", "server.key", "notes.txt"]);
        git_in(&repo, &["mv", "README.md", "GUIDE.md"]);
        assert_eq!(read_local_diff(&root, "notes.txt", Some("server.key"), false).status, "denied");
        let renamed = read_local_diff(&root, "GUIDE.md", Some("README.md"), false).diff.unwrap();
        assert!(renamed.contains("rename from README.md"));
    }

    #[test]
    fn only_a_file_git_does_not_know_is_shown_as_new() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let (repo, root) = committed(dir.path(), &[("app.ts", "one\ntwo\n"), (".gitignore", "*.local\n")]);
        fs::write(repo.join("token.local"), "invented\n").unwrap();
        fs::write(repo.join("app.ts"), "one\n2\n").unwrap();
        let ignored = read_local_diff(&root, "token.local", None, true);
        assert_eq!((ignored.status.as_str(), ignored.diff), ("empty", None));
        // A tracked file is compared with the last commit whatever it is called in the request.
        assert!(read_local_diff(&root, "app.ts", None, true).diff.unwrap().contains("-two"));
    }

    #[test]
    fn keys_of_hermes_and_iris_kept_in_a_repository_are_refused() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let keys = "{\"iris:host:host-local\": \"invented\"}\n";
        let files = [("SOUL.md", "# A\n"), ("state.db", "a\n"), ("config.yaml", "a\n"), ("iris/secrets.json", keys), ("iris/web-devices.json", "[]\n")];
        let (repo, root) = committed(dir.path(), &files);
        fs::write(repo.join("SOUL.md"), "# B\n").unwrap();
        for name in ["config.yaml", "iris/web-devices.json"] {
            fs::write(repo.join(name), "changed\n").unwrap();
        }
        fs::remove_file(repo.join("iris/secrets.json")).unwrap();
        for name in ["config.yaml", "iris/secrets.json", "iris/web-devices.json", "iris"] {
            let refused = read_local_diff(&root, name, None, false);
            assert_eq!((refused.status.as_str(), refused.diff), ("denied", None), "{name}");
        }
        fs::write(repo.join("auth.json"), "invented\n").unwrap();
        assert_eq!(read_local_diff(&root, "auth.json", None, true).status, "denied");
        assert!(read_local_diff(&root, "SOUL.md", None, false).diff.unwrap().contains("+# B"));
    }

    #[test]
    fn a_link_in_or_to_a_repository_is_judged_by_where_it_leads() {
        if !git_available() {
            return;
        }
        use crate::secret_files::tests::link_folder;
        let dir = tempdir().unwrap();
        let (repo, root) = committed(dir.path(), &[("a.txt", "one\n")]);
        fs::create_dir(repo.join(".ssh")).unwrap();
        fs::write(repo.join(".ssh/config"), "invented\n").unwrap();
        link_folder(&repo.join(".ssh"), &repo.join("linked"));
        assert_eq!(read_local_diff(&root, "linked/config", None, true).status, "denied");

        let hidden = dir.path().join(".aws");
        fs::create_dir(&hidden).unwrap();
        let (inner, _) = committed(&hidden, &[("a.txt", "one\n")]);
        fs::write(inner.join("a.txt"), "invented\n").unwrap();
        link_folder(&inner, &dir.path().join("project"));
        let refused = read_local_diff(&path_text(&dir.path().join("project")), "a.txt", None, false);
        assert_eq!(refused.status, "denied");
    }

    #[test]
    fn the_patch_is_what_git_shows_for_unusual_names() {
        if !git_available() {
            return;
        }
        let dir = tempdir().unwrap();
        let mut names = vec!["d\u{e9}mo n\u{f6}te.txt", "[a] b.txt"];
        if cfg!(unix) {
            names.extend(["tab\t\"q\".txt", ":a*b.txt"]);
        }
        let files: Vec<(&str, &str)> = names.iter().map(|name| (*name, "one\n")).collect();
        let (repo, root) = committed(dir.path(), &files);
        for name in names {
            fs::write(repo.join(name), "two\n").unwrap();
            let plain = std::process::Command::new("git")
                .current_dir(&repo)
                .args(["-c", "core.quotepath=false", "--literal-pathspecs", "diff", "HEAD", "--", name])
                .output()
                .unwrap();
            let shown = read_local_diff(&root, name, None, false).diff.unwrap();
            assert!(shown.contains("+two"));
            assert_eq!(shown, String::from_utf8(plain.stdout).unwrap(), "{name}");
        }
    }

    #[test]
    fn remote_answers_become_the_same_list() {
        let ok = changes_from_remote(&json!({
            "status": "ok",
            "root": "/workspace/demo-app",
            "branch": "main",
            "porcelain": " M src/app.ts\0?? notes.md\0",
            "numstat": "2\t1\tsrc/app.ts\0",
            "untracked_lines": { "notes.md": 4 },
            "truncated": false,
        }));
        assert_eq!(ok.status, "ok");
        assert!(!ok.local);
        assert_eq!(ok.root.as_deref(), Some("/workspace/demo-app"));
        assert_eq!(ok.branch.as_deref(), Some("main"));
        assert_eq!(ok.files.len(), 2);
        assert_eq!(ok.files[0].path, "notes.md");
        assert_eq!(ok.files[0].added, Some(4));
        assert_eq!(ok.files[1].deleted, Some(1));

        for status in ["no_folder", "not_repo", "no_git"] {
            assert_eq!(changes_from_remote(&json!({ "status": status })).status, status);
        }
        assert_eq!(changes_from_remote(&json!({ "status": "surprise" })).status, "error");
        assert_eq!(changes_from_remote(&json!({})).status, "error");

        let bridge = json!({ "error": { "type": "iris_bridge_error", "code": "x", "message": "no" } });
        let (kind, reason) = classify_remote_git_failure(404, &Value::Null);
        assert_eq!(kind, "no_bridge");
        assert!(reason.contains("iris-gateway-bridge"));
        assert_eq!(classify_remote_git_failure(404, &bridge).0, "error");
        assert_eq!(classify_remote_git_failure(403, &bridge).0, "denied");
        assert_eq!(classify_remote_git_failure(400, &bridge).0, "invalid");
        assert_eq!(classify_remote_git_failure(413, &Value::Null).0, "too_large");
        assert_eq!(classify_remote_git_failure(401, &Value::Null).0, "error");
    }

    // --- Project scratchpad ---

    #[test]
    fn project_ids_that_could_name_another_file_are_refused() {
        for good in ["demo-app", "docs_site", "app.v2", "a", "p-9f3k2"] {
            assert!(is_safe_project_id(good), "{good:?}");
        }
        let long = "a".repeat(MAX_PROJECT_ID_CHARS + 1);
        for bad in [
            "", ".", "..", "../config", "..\\config", "notes/demo", "notes\\demo", "/demo", "c:demo",
            ".hidden", "demo.", "a..b", "Demo", "demo app", "demo\0", "démo", "con", "nul", "com1",
            "aux.v2", long.as_str(),
        ] {
            assert!(!is_safe_project_id(bad), "{bad:?}");
            assert!(project_note_path(Path::new("/workspace/config/config.json"), bad).is_err());
        }
    }

    #[test]
    fn notes_are_stored_in_a_notes_folder_beside_the_config_file() {
        let path = project_note_path(Path::new("/workspace/config/config.json"), "demo-app").unwrap();
        assert_eq!(path, Path::new("/workspace/config").join("notes").join("demo-app.md"));
    }

    #[test]
    fn a_note_round_trips_and_an_empty_one_leaves_no_file() {
        let dir = tempdir().unwrap();
        let config = dir.path().join("config.json");
        let path = project_note_path(&config, "demo-app").unwrap();

        assert_eq!(read_project_note(&path).unwrap(), "");
        assert!(!dir.path().join(NOTES_DIR).exists());

        write_project_note(&path, "# Todo\n\n- ship it ✓\n").unwrap();
        assert_eq!(read_project_note(&path).unwrap(), "# Todo\n\n- ship it ✓\n");
        write_project_note(&path, "second").unwrap();
        assert_eq!(read_project_note(&path).unwrap(), "second");
        assert_eq!(fs::read_dir(dir.path().join(NOTES_DIR)).unwrap().count(), 1);

        // Another project has its own note.
        let other = project_note_path(&config, "docs-site").unwrap();
        assert_eq!(read_project_note(&other).unwrap(), "");

        write_project_note(&path, "").unwrap();
        assert!(!path.exists());
        write_project_note(&path, "").unwrap();

        let too_long = "x".repeat(MAX_NOTE_BYTES + 1);
        assert!(write_project_note(&path, &too_long).is_err());
        assert!(!path.exists());
    }

    fn untracked_entry(path: impl Into<String>) -> PorcelainEntry {
        PorcelainEntry { index: '?', worktree: '?', path: path.into(), old_path: None }
    }

    #[test]
    fn count_untracked_lines_deduplicates_parent_checks_and_caps_at_limit() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempdir().unwrap();
        let root = dir.path().join("demo-app");
        let mut entries = Vec::new();
        // Mix in tracked and ignored entries that must not consume the untracked cap.
        entries.push(PorcelainEntry {
            index: 'M',
            worktree: ' ',
            path: "tracked.txt".to_string(),
            old_path: None,
        });
        entries.push(PorcelainEntry {
            index: '!',
            worktree: '!',
            path: "ignored.txt".to_string(),
            old_path: None,
        });
        for i in 0..(MAX_UNTRACKED_COUNTED + 20) {
            let rel = format!("a/b/c/d/dir_{}/file_{:03}.txt", i % 10, i);
            let full = root.join(&rel);
            fs::create_dir_all(full.parent().unwrap()).unwrap();
            let lines = (i % 7) + 1;
            let content = "line\n".repeat(lines);
            fs::write(&full, content).unwrap();
            entries.push(untracked_entry(rel));
        }

        let parent_checks = AtomicUsize::new(0);
        let first = count_untracked_lines_with(&root, &entries, |parent| {
            parent_checks.fetch_add(1, Ordering::SeqCst);
            local_links::check(parent).is_ok()
        });

        // Only the 10 unique parent directories are checked instead of all 300 files.
        assert_eq!(parent_checks.load(Ordering::SeqCst), 10);
        assert_eq!(first.len(), MAX_UNTRACKED_COUNTED);
        assert!(!first.contains_key("tracked.txt"));
        assert!(!first.contains_key("ignored.txt"));
        for i in 0..MAX_UNTRACKED_COUNTED {
            let rel = format!("a/b/c/d/dir_{}/file_{:03}.txt", i % 10, i);
            assert_eq!(first.get(&rel), Some(&u32::try_from((i % 7) + 1).unwrap()), "{rel}");
        }
        for i in MAX_UNTRACKED_COUNTED..(MAX_UNTRACKED_COUNTED + 20) {
            let rel = format!("a/b/c/d/dir_{}/file_{:03}.txt", i % 10, i);
            assert!(!first.contains_key(&rel), "past cap: {rel}");
        }

        // Parallel runs produce identical maps every time.
        for _ in 0..5 {
            assert_eq!(count_untracked_lines(&root, &entries), first);
        }
    }

    #[test]
    fn count_untracked_lines_matches_edge_cases_inline_and_parallel() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("demo-app");
        fs::create_dir_all(root.join("sub")).unwrap();

        // Empty, single-line, multi-line, CRLF, with/without trailing newline.
        fs::write(root.join("empty.txt"), b"").unwrap();
        fs::write(root.join("one_no_nl.txt"), b"hello").unwrap();
        fs::write(root.join("one_nl.txt"), b"hello\n").unwrap();
        fs::write(root.join("only_nl.txt"), b"\n").unwrap();
        fs::write(root.join("multi_no_nl.txt"), b"a\nb\nc").unwrap();
        fs::write(root.join("multi_nl.txt"), b"a\nb\nc\n").unwrap();
        fs::write(root.join("crlf_nl.txt"), b"a\r\nb\r\n").unwrap();
        fs::write(root.join("crlf_no_nl.txt"), b"a\r\nb").unwrap();

        // Large multi-chunk files spanning multiple UNTRACKED_READ_BUF_BYTES reads.
        let big_nl = "alpha beta gamma delta\n".repeat(5000);
        assert!(big_nl.len() > UNTRACKED_READ_BUF_BYTES * 3);
        fs::write(root.join("big_nl.txt"), &big_nl).unwrap();
        let mut big_no_nl = big_nl.clone();
        big_no_nl.push_str("tail");
        fs::write(root.join("big_no_nl.txt"), &big_no_nl).unwrap();

        // Binary sniff boundary: NUL inside BINARY_SNIFF_BYTES -> None; after -> counted.
        fs::write(root.join("bin_zero.bin"), b"\0hello\n").unwrap();
        let mut nul_at_end = vec![b'a'; BINARY_SNIFF_BYTES];
        nul_at_end[BINARY_SNIFF_BYTES - 1] = 0;
        fs::write(root.join("bin_boundary.bin"), &nul_at_end).unwrap();
        let mut nul_after = vec![b'a'; BINARY_SNIFF_BYTES + 4];
        nul_after[BINARY_SNIFF_BYTES] = 0;
        nul_after[BINARY_SNIFF_BYTES + 1] = b'\n';
        fs::write(root.join("text_nul_after_sniff.txt"), &nul_after).unwrap();

        // Size cap boundary: exact MAX_UNTRACKED_COUNT_BYTES is counted; +1 byte is skipped.
        let exact_cap = vec![b'x'; MAX_UNTRACKED_COUNT_BYTES as usize];
        fs::write(root.join("exact_cap.txt"), &exact_cap).unwrap();
        let over_cap = vec![b'x'; MAX_UNTRACKED_COUNT_BYTES as usize + 1];
        fs::write(root.join("over_cap.txt"), &over_cap).unwrap();

        // Folder entry, missing file, and unsafe paths.
        fs::create_dir_all(root.join("a_dir")).unwrap();

        let all_entries = vec![
            untracked_entry("empty.txt"),
            untracked_entry("one_no_nl.txt"),
            untracked_entry("one_nl.txt"),
            untracked_entry("only_nl.txt"),
            untracked_entry("multi_no_nl.txt"),
            untracked_entry("multi_nl.txt"),
            untracked_entry("crlf_nl.txt"),
            untracked_entry("crlf_no_nl.txt"),
            untracked_entry("big_nl.txt"),
            untracked_entry("big_no_nl.txt"),
            untracked_entry("bin_zero.bin"),
            untracked_entry("bin_boundary.bin"),
            untracked_entry("text_nul_after_sniff.txt"),
            untracked_entry("exact_cap.txt"),
            untracked_entry("over_cap.txt"),
            untracked_entry("a_dir"),
            untracked_entry("vanished.txt"),
            untracked_entry("../outside.txt"),
            untracked_entry("/abs.txt"),
            untracked_entry(r"\\fileserver\share\x.txt"),
        ];

        // Parallel path (>= UNTRACKED_PARALLEL_MIN).
        let got = count_untracked_lines(&root, &all_entries);
        assert_eq!(got.get("empty.txt"), Some(&0));
        assert_eq!(got.get("one_no_nl.txt"), Some(&1));
        assert_eq!(got.get("one_nl.txt"), Some(&1));
        assert_eq!(got.get("only_nl.txt"), Some(&1));
        assert_eq!(got.get("multi_no_nl.txt"), Some(&3));
        assert_eq!(got.get("multi_nl.txt"), Some(&3));
        assert_eq!(got.get("crlf_nl.txt"), Some(&2));
        assert_eq!(got.get("crlf_no_nl.txt"), Some(&2));
        assert_eq!(got.get("big_nl.txt"), Some(&5000));
        assert_eq!(got.get("big_no_nl.txt"), Some(&5001));
        assert_eq!(got.get("text_nul_after_sniff.txt"), Some(&2));
        assert_eq!(got.get("exact_cap.txt"), Some(&1));
        for skipped in [
            "bin_zero.bin",
            "bin_boundary.bin",
            "over_cap.txt",
            "a_dir",
            "vanished.txt",
            "../outside.txt",
            "/abs.txt",
            r"\\fileserver\share\x.txt",
        ] {
            assert!(!got.contains_key(skipped), "must skip {skipped}");
        }

        // Inline fast path (< UNTRACKED_PARALLEL_MIN) matches per-entry results identically.
        for chunk in all_entries.chunks(3) {
            let inline = count_untracked_lines(&root, chunk);
            for entry in chunk {
                assert_eq!(inline.get(&entry.path), got.get(&entry.path), "{}", entry.path);
            }
        }
    }

    #[test]
    fn count_untracked_lines_refuses_rejected_parent_dirs_and_caches_refusal() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempdir().unwrap();
        let root = dir.path().join("demo-app");
        let refused_dir = root.join("refused");
        let allowed_dir = root.join("allowed");
        fs::create_dir_all(&refused_dir).unwrap();
        fs::create_dir_all(&allowed_dir).unwrap();

        let mut entries = Vec::new();
        for i in 0..20 {
            let name = format!("refused/f_{i:02}.txt");
            fs::write(root.join(&name), "secret\nline2\n").unwrap();
            entries.push(untracked_entry(name));
        }
        for i in 0..10 {
            let name = format!("allowed/f_{i:02}.txt");
            fs::write(root.join(&name), "ok\nline2\n").unwrap();
            entries.push(untracked_entry(name));
        }

        let checks = AtomicUsize::new(0);
        let got = count_untracked_lines_with(&root, &entries, |parent| {
            checks.fetch_add(1, Ordering::SeqCst);
            parent != refused_dir
        });
        assert_eq!(checks.load(Ordering::SeqCst), 2, "checked once per unique parent");
        assert_eq!(got.len(), 10);
        for i in 0..20 {
            assert!(!got.contains_key(&format!("refused/f_{i:02}.txt")));
        }
        for i in 0..10 {
            assert_eq!(got.get(&format!("allowed/f_{i:02}.txt")), Some(&2));
        }
    }

    #[cfg(windows)]
    #[test]
    fn count_untracked_lines_windows_refuses_symlink_files_and_links_leading_away() {
        use crate::local_links::tests::{junction_to, link_to, REFUSED_TARGET};
        use std::sync::atomic::{AtomicUsize, Ordering};

        let dir = tempdir().unwrap();
        let root = dir.path().join("demo-app");
        let outside = dir.path().join("outside");
        fs::create_dir_all(root.join("good")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "outside1\noutside2\n").unwrap();
        for i in 0..10 {
            fs::write(root.join(format!("good/ok_{i:02}.txt")), "one\ntwo\n").unwrap();
        }

        // A local directory junction containing a regular file behaves identically to origin/main.
        let local_junc = root.join("local_junc");
        junction_to(&outside, &local_junc);
        let mut entries: Vec<PorcelainEntry> = (0..10)
            .map(|i| untracked_entry(format!("good/ok_{i:02}.txt")))
            .collect();
        entries.push(untracked_entry("local_junc/secret.txt"));
        let got = count_untracked_lines(&root, &entries);
        assert_eq!(got.get("local_junc/secret.txt"), Some(&2));

        // Symlink tests require Developer Mode or symlink privilege on Windows.
        if !link_to(outside.join("secret.txt"), &root.join("good/escape_file.txt"), false) {
            return;
        }
        link_to(REFUSED_TARGET, &root.join("good/away_file.txt"), false);
        link_to(REFUSED_TARGET, &root.join("away_dir"), true);
        link_to(REFUSED_TARGET, &dir.path().join("far"), true);
        junction_to(&dir.path().join("far"), &root.join("away_junc"));

        let mut sec_entries: Vec<PorcelainEntry> = (0..10)
            .map(|i| untracked_entry(format!("good/ok_{i:02}.txt")))
            .collect();
        sec_entries.push(untracked_entry("good/escape_file.txt"));
        sec_entries.push(untracked_entry("good/away_file.txt"));
        for i in 0..20 {
            sec_entries.push(untracked_entry(format!("away_dir/file_{i:02}.txt")));
            sec_entries.push(untracked_entry(format!("away_junc/file_{i:02}.txt")));
        }

        let checks = AtomicUsize::new(0);
        let sec = count_untracked_lines_with(&root, &sec_entries, |parent| {
            checks.fetch_add(1, Ordering::SeqCst);
            local_links::check(parent).is_ok()
        });
        // Only 3 unique parent folders: good, away_dir, away_junc.
        assert_eq!(checks.load(Ordering::SeqCst), 3);
        assert_eq!(sec.len(), 10);
        assert!(!sec.contains_key("good/escape_file.txt"));
        assert!(!sec.contains_key("good/away_file.txt"));
        for i in 0..20 {
            assert!(!sec.contains_key(&format!("away_dir/file_{i:02}.txt")));
            assert!(!sec.contains_key(&format!("away_junc/file_{i:02}.txt")));
        }
    }

    #[cfg(unix)]
    #[test]
    fn count_untracked_lines_unix_refuses_symlink_files() {
        let dir = tempdir().unwrap();
        let root = dir.path().join("demo-app");
        let outside = dir.path().join("outside");
        fs::create_dir_all(root.join("good")).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "outside1\noutside2\n").unwrap();
        std::os::unix::fs::symlink(outside.join("secret.txt"), root.join("good/escape.txt")).unwrap();
        let mut entries: Vec<PorcelainEntry> = (0..10)
            .map(|i| {
                let rel = format!("good/ok_{i:02}.txt");
                fs::write(root.join(&rel), "one\ntwo\n").unwrap();
                untracked_entry(rel)
            })
            .collect();
        entries.push(untracked_entry("good/escape.txt"));
        let got = count_untracked_lines(&root, &entries);
        assert_eq!(got.len(), 10);
        assert!(!got.contains_key("good/escape.txt"));
    }
}
