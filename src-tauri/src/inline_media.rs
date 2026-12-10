//! Inline media resolution for assistant replies (`MEDIA:<path>` and local Markdown images).
//!
//! - On a local host (loopback gateway address), Iris reads validated media files directly from
//!   disk, resizes large raster images for crisp, low-RAM inline display, and serves full
//!   resolution on demand for the preview dialog.
//! - On a remote host, Iris fetches the media bytes through the optional `iris-gateway-bridge`
//!   endpoint (`GET /api/iris/media?path=...`) using the host's bearer token (which never leaves
//!   Rust). When the remote host lacks the plugin, Iris reports an honest unavailable status.
//! - Only recognized image, audio, and video extensions are read as bytes; non-media files only
//!   return metadata (name, size) so sensitive files can never be exfiltrated into the webview.

use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::{GatewayClient, GatewayError};
use base64::Engine;
use directories::BaseDirs;
use image::{imageops::FilterType, ImageFormat, ImageReader};
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::Cursor;
use std::path::{Component, Path, PathBuf};
use std::process::Command;

const MEDIA_ROUTE: &str = "/api/iris/media";
const MAX_PATH_CHARS: usize = 4096;
/// Maximum file size read into memory for inline media (25 MB).
pub const MAX_MEDIA_BYTES: usize = 25 * 1024 * 1024;
/// Longest side (px) for inline raster image previews.
const INLINE_MAX_EDGE: u32 = 1280;
/// Inline raster images larger than this byte threshold are re-encoded to stay lean.
const INLINE_REENCODE_BYTES: usize = 600 * 1024;
/// Full-preview raster images larger than both limits are scaled down to keep the webview snappy.
const FULL_MAX_EDGE: u32 = 2560;
const FULL_REENCODE_BYTES: usize = 4 * 1024 * 1024;
const JPEG_QUALITY: u8 = 86;

const DENIED_DIR_COMPONENTS: &[&str] = &[".ssh", ".aws", ".gnupg", ".kube", ".docker"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaKind {
    Image,
    Audio,
    Video,
    File,
}

impl MediaKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MediaKind::Image => "image",
            MediaKind::Audio => "audio",
            MediaKind::Video => "video",
            MediaKind::File => "file",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MediaMode {
    Inline,
    Full,
}

impl MediaMode {
    pub fn parse(raw: Option<&str>) -> Self {
        match raw.map(str::trim).unwrap_or("inline") {
            "full" => MediaMode::Full,
            _ => MediaMode::Inline,
        }
    }
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct InlineMediaResult {
    /// `"ok"` when displayable, `"unavailable"` when missing, denied, or unsupported.
    pub status: String,
    /// `"image"`, `"audio"`, `"video"`, or `"file"`.
    pub kind: String,
    pub name: String,
    pub mime: Option<String>,
    pub size: Option<u64>,
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub data_url: Option<String>,
    /// True when the file lives on this computer and can be opened locally.
    pub local: bool,
    pub reason: Option<String>,
}

impl InlineMediaResult {
    fn unavailable(kind: MediaKind, name: String, local: bool, reason: impl Into<String>) -> Self {
        Self {
            status: "unavailable".to_string(),
            kind: kind.as_str().to_string(),
            name,
            mime: None,
            size: None,
            width: None,
            height: None,
            data_url: None,
            local,
            reason: Some(reason.into()),
        }
    }
}

/// Classify a file path's extension into `(MediaKind, Option<mime>)`.
pub fn classify_extension(path: &str) -> (MediaKind, Option<&'static str>) {
    let ext = Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => (MediaKind::Image, Some("image/png")),
        "jpg" | "jpeg" => (MediaKind::Image, Some("image/jpeg")),
        "gif" => (MediaKind::Image, Some("image/gif")),
        "webp" => (MediaKind::Image, Some("image/webp")),
        "bmp" => (MediaKind::Image, Some("image/bmp")),
        "avif" => (MediaKind::Image, Some("image/avif")),
        "ico" => (MediaKind::Image, Some("image/x-icon")),
        "svg" => (MediaKind::Image, Some("image/svg+xml")),
        "mp3" => (MediaKind::Audio, Some("audio/mpeg")),
        "wav" => (MediaKind::Audio, Some("audio/wav")),
        "ogg" | "oga" => (MediaKind::Audio, Some("audio/ogg")),
        "opus" => (MediaKind::Audio, Some("audio/opus")),
        "m4a" => (MediaKind::Audio, Some("audio/mp4")),
        "aac" => (MediaKind::Audio, Some("audio/aac")),
        "flac" => (MediaKind::Audio, Some("audio/flac")),
        "mp4" | "m4v" => (MediaKind::Video, Some("video/mp4")),
        "mov" => (MediaKind::Video, Some("video/quicktime")),
        "webm" => (MediaKind::Video, Some("video/webm")),
        "mkv" => (MediaKind::Video, Some("video/x-matroska")),
        "ogv" => (MediaKind::Video, Some("video/ogg")),
        _ => (MediaKind::File, None),
    }
}

fn filename_of(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or("media")
        .to_string()
}

/// Decode a `file://` URL (if given) into a plain OS path string.
pub fn strip_file_scheme(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("file://") {
        return trimmed.to_string();
    }
    let after = &trimmed[7..];
    // `file:///C:/...` -> `C:/...`; `file:///home/...` -> `/home/...`; `file://localhost/...` -> `/...`
    let without_host = if let Some(rest) = after.strip_prefix("localhost/") {
        format!("/{rest}")
    } else if after.starts_with('/') {
        after.to_string()
    } else {
        after.to_string()
    };
    let decoded = percent_decode(&without_host);
    // On Windows-style `/C:/...`, drop the leading slash before the drive letter.
    let bytes = decoded.as_bytes();
    if bytes.len() >= 3
        && bytes[0] == b'/'
        && bytes[1].is_ascii_alphabetic()
        && bytes[2] == b':'
    {
        decoded[1..].to_string()
    } else {
        decoded
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn expand_local_path(raw: &str) -> Option<PathBuf> {
    let cleaned = strip_file_scheme(raw);
    if cleaned.is_empty() || cleaned.len() > MAX_PATH_CHARS || cleaned.contains('\0') {
        return None;
    }
    if cleaned == "~" || cleaned.starts_with("~/") || cleaned.starts_with("~\\") {
        let home = BaseDirs::new()?.home_dir().to_path_buf();
        let rest = cleaned.get(2..).unwrap_or("");
        return Some(if rest.is_empty() { home } else { home.join(rest) });
    }
    let pb = PathBuf::from(&cleaned);
    if pb.is_absolute() {
        Some(pb)
    } else {
        None
    }
}

fn is_denied_path(path: &Path) -> bool {
    for comp in path.components() {
        if let Component::Normal(os) = comp {
            let lowered = os.to_string_lossy().to_ascii_lowercase();
            if DENIED_DIR_COMPONENTS.contains(&lowered.as_str()) {
                return true;
            }
        }
    }
    false
}

/// Encode raster image bytes, resizing when larger than the mode's thresholds to keep RAM low.
fn prepare_image_payload(
    raw: &[u8],
    mime: &str,
    mode: MediaMode,
) -> (String, Option<u32>, Option<u32>, String) {
    // Keep animated GIF, SVG, AVIF, and ICO untouched.
    let resizable = matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/bmp"
    );
    if !resizable {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return (
            format!("data:{mime};base64,{encoded}"),
            None,
            None,
            mime.to_string(),
        );
    }

    let decoded = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.decode().ok());

    let Some(img) = decoded else {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return (
            format!("data:{mime};base64,{encoded}"),
            None,
            None,
            mime.to_string(),
        );
    };

    let (w, h) = (img.width(), img.height());
    let (max_edge, byte_limit) = match mode {
        MediaMode::Inline => (INLINE_MAX_EDGE, INLINE_REENCODE_BYTES),
        MediaMode::Full => (FULL_MAX_EDGE, FULL_REENCODE_BYTES),
    };
    let needs_resize = w > max_edge || h > max_edge;
    let needs_reencode = needs_resize || raw.len() > byte_limit;

    if !needs_reencode {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return (
            format!("data:{mime};base64,{encoded}"),
            Some(w),
            Some(h),
            mime.to_string(),
        );
    }

    let target = if needs_resize {
        img.resize(max_edge, max_edge, FilterType::Triangle)
    } else {
        img
    };

    let has_alpha = target.color().has_alpha();
    let mut buf = Vec::new();
    let out_mime = if has_alpha {
        if target
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .is_ok()
        {
            "image/png"
        } else {
            let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
            return (
                format!("data:{mime};base64,{encoded}"),
                Some(w),
                Some(h),
                mime.to_string(),
            );
        }
    } else {
        let rgb = target.to_rgb8();
        if image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, JPEG_QUALITY)
            .encode_image(&rgb)
            .is_ok()
        {
            "image/jpeg"
        } else {
            let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
            return (
                format!("data:{mime};base64,{encoded}"),
                Some(w),
                Some(h),
                mime.to_string(),
            );
        }
    };

    // Only keep the re-encoded copy if it is actually smaller (or we had to resize).
    let (final_bytes, final_mime) = if !needs_resize && buf.len() >= raw.len() {
        (raw, mime)
    } else {
        (buf.as_slice(), out_mime)
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(final_bytes);
    (
        format!("data:{final_mime};base64,{encoded}"),
        Some(w),
        Some(h),
        final_mime.to_string(),
    )
}

/// Resolve a media file from the local filesystem.
pub fn resolve_local_media(raw_path: &str, mode: MediaMode) -> InlineMediaResult {
    let cleaned = strip_file_scheme(raw_path);
    let name = filename_of(&cleaned);
    let (kind, mime_opt) = classify_extension(&cleaned);

    let Some(expanded) = expand_local_path(&cleaned) else {
        return InlineMediaResult::unavailable(kind, name, true, "Invalid file path.");
    };
    let canonical = match fs::canonicalize(&expanded) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return InlineMediaResult::unavailable(kind, name, true, "File not found.");
        }
        Err(_) => {
            return InlineMediaResult::unavailable(kind, name, true, "File could not be accessed.");
        }
    };
    if is_denied_path(&canonical) {
        return InlineMediaResult::unavailable(kind, name, true, "Access to this path is restricted.");
    }
    let meta = match fs::metadata(&canonical) {
        Ok(m) => m,
        Err(_) => {
            return InlineMediaResult::unavailable(kind, name, true, "File could not be read.");
        }
    };
    if !meta.is_file() {
        return InlineMediaResult::unavailable(kind, name, true, "Path is not a file.");
    }
    let file_name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .map(ToString::to_string)
        .unwrap_or(name);
    let size = meta.len();

    // Non-media files only return metadata (never read bytes into the webview).
    if kind == MediaKind::File {
        return InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name: file_name,
            mime: None,
            size: Some(size),
            width: None,
            height: None,
            data_url: None,
            local: true,
            reason: None,
        };
    }

    if size as usize > MAX_MEDIA_BYTES {
        return InlineMediaResult::unavailable(
            kind,
            file_name,
            true,
            format!(
                "File is larger than the {} MB inline limit.",
                MAX_MEDIA_BYTES / (1024 * 1024)
            ),
        );
    }

    let raw = match fs::read(&canonical) {
        Ok(bytes) => bytes,
        Err(_) => {
            return InlineMediaResult::unavailable(kind, file_name, true, "File could not be read.");
        }
    };
    let mime = mime_opt.unwrap_or("application/octet-stream");
    if kind == MediaKind::Image {
        let (data_url, width, height, out_mime) = prepare_image_payload(&raw, mime, mode);
        return InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name: file_name,
            mime: Some(out_mime),
            size: Some(size),
            width,
            height,
            data_url: Some(data_url),
            local: true,
            reason: None,
        };
    }

    let encoded = base64::engine::general_purpose::STANDARD.encode(&raw);
    InlineMediaResult {
        status: "ok".to_string(),
        kind: kind.as_str().to_string(),
        name: file_name,
        mime: Some(mime.to_string()),
        size: Some(size),
        width: None,
        height: None,
        data_url: Some(format!("data:{mime};base64,{encoded}")),
        local: true,
        reason: None,
    }
}

/// Resolve a media file for an agent (local disk for loopback hosts, bridge plugin for remote hosts).
pub async fn resolve_media(
    gateway: &GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    mode: MediaMode,
) -> Result<InlineMediaResult, String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let owned = raw_path.to_string();
        return tokio::task::spawn_blocking(move || resolve_local_media(&owned, mode))
            .await
            .map_err(|e| e.to_string());
    }

    let cleaned = strip_file_scheme(raw_path);
    let name = filename_of(&cleaned);
    let (kind, mime_opt) = classify_extension(&cleaned);
    if cleaned.is_empty() || cleaned.len() > MAX_PATH_CHARS || cleaned.contains('\0') {
        return Ok(InlineMediaResult::unavailable(kind, name, false, "Invalid file path."));
    }
    if kind == MediaKind::File {
        return Ok(InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name,
            mime: None,
            size: None,
            width: None,
            height: None,
            data_url: None,
            local: false,
            reason: None,
        });
    }

    let fetched = gateway
        .agent_get_bytes(cfg, agent_id, MEDIA_ROUTE, &[("path", cleaned.as_str())], MAX_MEDIA_BYTES)
        .await;
    let (status, content_type, body) = match fetched {
        Ok(tuple) => tuple,
        Err(GatewayError::Api { status: 413, .. }) => {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                format!(
                    "File is larger than the {} MB inline limit.",
                    MAX_MEDIA_BYTES / (1024 * 1024)
                ),
            ));
        }
        Err(_) => {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                "Could not reach the remote host.",
            ));
        }
    };

    if !(200..300).contains(&status) {
        let json_body: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        let from_bridge =
            json_body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
        let reason = match status {
            404 | 405 | 501 if !from_bridge => {
                "Remote host needs the Iris bridge plugin to display media inline.".to_string()
            }
            404 => "File not found on host.".to_string(),
            403 => "Access to this path is restricted.".to_string(),
            413 => format!(
                "File is larger than the {} MB inline limit.",
                MAX_MEDIA_BYTES / (1024 * 1024)
            ),
            401 => "Host rejected the access token.".to_string(),
            _ => json_body
                .pointer("/error/message")
                .and_then(Value::as_str)
                .map(|m| m.chars().take(200).collect())
                .unwrap_or_else(|| format!("Host answered with HTTP {status}.")),
        };
        return Ok(InlineMediaResult::unavailable(kind, name, false, reason));
    }

    let size = body.len() as u64;
    let mime = content_type
        .as_deref()
        .filter(|ct| ct.contains('/'))
        .or(mime_opt)
        .unwrap_or("application/octet-stream")
        .to_string();

    if kind == MediaKind::Image {
        let mime_clone = mime.clone();
        let (data_url, width, height, out_mime) =
            tokio::task::spawn_blocking(move || prepare_image_payload(&body, &mime_clone, mode))
                .await
                .map_err(|e| e.to_string())?;
        return Ok(InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name,
            mime: Some(out_mime),
            size: Some(size),
            width,
            height,
            data_url: Some(data_url),
            local: false,
            reason: None,
        });
    }

    let encoded = base64::engine::general_purpose::STANDARD.encode(&body);
    Ok(InlineMediaResult {
        status: "ok".to_string(),
        kind: kind.as_str().to_string(),
        name,
        mime: Some(mime.clone()),
        size: Some(size),
        width: None,
        height: None,
        data_url: Some(format!("data:{mime};base64,{encoded}")),
        local: false,
        reason: None,
    })
}

/// Open a local file with the OS default application (local hosts only).
pub fn open_local_file(cfg: &IrisConfig, agent_id: &str, raw_path: &str) -> Result<(), String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if !is_local_base_url(&host.base_url) {
        return Err("Only files on this computer can be opened directly.".to_string());
    }
    let expanded = expand_local_path(raw_path).ok_or_else(|| "Invalid file path.".to_string())?;
    let canonical = fs::canonicalize(&expanded).map_err(|_| "File not found.".to_string())?;
    if is_denied_path(&canonical) {
        return Err("Access to this path is restricted.".to_string());
    }
    if !canonical.is_file() {
        return Err("Path is not a file.".to_string());
    }

    #[cfg(target_os = "windows")]
    {
        // Strip Windows verbatim prefix (`\\?\`) so Explorer handles the path cleanly.
        let path_str = canonical.to_string_lossy();
        let clean = path_str.strip_prefix(r"\\?\").unwrap_or(&path_str);
        Command::new("explorer")
            .arg(clean)
            .spawn()
            .map_err(|e| format!("Could not open file: {e}"))?;
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open")
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Could not open file: {e}"))?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open")
            .arg(&canonical)
            .spawn()
            .map_err(|e| format!("Could not open file: {e}"))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{DynamicImage, Rgba, RgbaImage};
    use tempfile::tempdir;

    fn sample_png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let img = RgbaImage::from_pixel(width, height, Rgba([40, 120, 210, alpha]));
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn classifies_media_extensions() {
        assert_eq!(classify_extension("/tmp/shot.PNG"), (MediaKind::Image, Some("image/png")));
        assert_eq!(classify_extension("C:\\media\\clip.mp3"), (MediaKind::Audio, Some("audio/mpeg")));
        assert_eq!(classify_extension("/tmp/demo.mp4"), (MediaKind::Video, Some("video/mp4")));
        assert_eq!(classify_extension("/tmp/report.pdf"), (MediaKind::File, None));
    }

    #[test]
    fn strips_file_urls_including_windows_drives() {
        assert_eq!(strip_file_scheme("file:///C:/demo/my%20pic.png"), "C:/demo/my pic.png");
        assert_eq!(strip_file_scheme("file:///home/demo/pic.jpg"), "/home/demo/pic.jpg");
        assert_eq!(strip_file_scheme("/home/demo/pic.jpg"), "/home/demo/pic.jpg");
    }

    #[test]
    fn resolves_local_image_and_resizes_large_inline_preview() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("wide.png");
        fs::write(&path, sample_png(2000, 1000, 255)).unwrap();

        let inline = resolve_local_media(path.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(inline.status, "ok");
        assert_eq!(inline.kind, "image");
        assert_eq!(inline.width, Some(2000));
        assert_eq!(inline.height, Some(1000));
        assert!(inline.data_url.as_deref().unwrap().starts_with("data:image/"));
        assert!(inline.local);
    }

    #[test]
    fn non_media_file_returns_metadata_without_bytes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("notes.pdf");
        fs::write(&path, b"%PDF-1.4 demo").unwrap();

        let res = resolve_local_media(path.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(res.status, "ok");
        assert_eq!(res.kind, "file");
        assert_eq!(res.name, "notes.pdf");
        assert_eq!(res.size, Some(13));
        assert!(res.data_url.is_none());
    }

    #[test]
    fn rejects_missing_and_denied_local_paths() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nope.png");
        let res = resolve_local_media(missing.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(res.status, "unavailable");

        let ssh = dir.path().join(".ssh");
        fs::create_dir(&ssh).unwrap();
        let sneaky = ssh.join("key.png");
        fs::write(&sneaky, sample_png(10, 10, 255)).unwrap();
        let denied = resolve_local_media(sneaky.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(denied.status, "unavailable");
        assert_eq!(denied.reason.as_deref(), Some("Access to this path is restricted."));
    }
}
