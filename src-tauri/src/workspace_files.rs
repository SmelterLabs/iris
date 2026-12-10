//! Read-only file previews for the Artifacts tab of the right rail.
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

use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use crate::inline_media::{is_denied_path, strip_file_scheme};
use base64::Engine;
use directories::BaseDirs;
use serde::Serialize;
use serde_json::Value;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};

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
}
