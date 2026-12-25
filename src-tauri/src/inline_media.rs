//! Inline media resolution for assistant replies (`MEDIA:<path>` and local Markdown images).
//!
//! - On a local host (loopback gateway address), Iris canonicalizes the path, classifies it from
//!   the canonical target, keeps an open handle for audio/video range reads, caps image reads,
//!   resizes large raster images for inline display, and returns original full-resolution
//!   bytes on demand for the preview dialog.
//! - On a remote host, Iris fetches validated media bytes or file metadata through the optional
//!   `iris-gateway-bridge` endpoint (`GET /api/iris/media?path=...`) using the host's bearer token
//!   (which never leaves Rust). When the remote host lacks the plugin, Iris reports an honest
//!   unavailable status.
//! - Only recognized image, audio, and video extensions are read as bytes; non-media files only
//!   return metadata. Opening local files enforces an explicit safe-document allowlist so
//!   executables and scripts can never be launched from a chat pill.

use crate::config::IrisConfig;
use crate::deploy::is_local_base_url;
use crate::gateway::GatewayError;
use crate::gateway_answers::{parse_json, MAX_ANSWER_BYTES};
use crate::local_links;
use crate::media_stream::{content_disposition, Source};
use crate::secret_files::{names_secret, open_checked, OpenError, SecretRule};
use crate::workspace_files::is_network_path;
use base64::Engine;
use directories::BaseDirs;
use image::{imageops::FilterType, ImageFormat, ImageReader};
use reqwest::Method;
use serde::Serialize;
use serde_json::Value;
use std::fs::File;
use std::io::{Cursor, Read};
#[cfg(windows)]
use std::path::Component;
use std::path::{Path, PathBuf};
use std::process::Command;

const MEDIA_ROUTE: &str = "/api/iris/media";
const MAX_PATH_CHARS: usize = 4096;
/// Maximum file size read into memory for inline media (25 MB).
pub const MAX_MEDIA_BYTES: usize = 25 * 1024 * 1024;
/// Longest side (px) for inline raster image previews.
const INLINE_MAX_EDGE: u32 = 1280;
/// Inline raster images larger than this byte threshold are re-encoded to stay lean.
const INLINE_REENCODE_BYTES: usize = 600 * 1024;
const JPEG_QUALITY: u8 = 86;

/// Explicit allowlist of non-executable document and media extensions that `open_local_file` may
/// hand to the OS default viewer. Executables, scripts, shortcuts, and HTML are intentionally excluded.
const SAFE_OPENABLE_DOC_EXTS: &[&str] = &[
    "pdf", "txt", "md", "csv", "tsv", "json", "yaml", "yml", "xml", "doc", "docx", "xls", "xlsx",
    "ppt", "pptx", "rtf", "epub", "log",
];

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
    pub stream_url: Option<String>,
    /// True when the file lives on this computer.
    pub local: bool,
    /// True when the file is local AND its canonical extension is on the safe-to-open allowlist.
    pub openable: bool,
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
            stream_url: None,
            data_url: None,
            local,
            openable: false,
            reason: Some(reason.into()),
        }
    }
}

/// Classify a file path's extension into `(MediaKind, Option<mime>)`.
pub fn classify_extension(path: &Path) -> (MediaKind, Option<&'static str>) {
    let ext = path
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

/// True when `path`'s extension is a safe media or document format that can be opened via the OS.
pub fn is_safe_openable_path(path: &Path) -> bool {
    let (kind, _) = classify_extension(path);
    if kind != MediaKind::File {
        // SVG can carry scripts in browsers; do not launch SVG externally.
        return path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| !e.eq_ignore_ascii_case("svg"))
            .unwrap_or(false);
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    SAFE_OPENABLE_DOC_EXTS.contains(&ext.as_str())
}

fn filename_of(path: &str) -> String {
    path.rsplit(['/', '\\'])
        .find(|seg| !seg.is_empty())
        .unwrap_or("media")
        .to_string()
}

/// Decode a `file://` URL (if given) into a plain OS path string. Rejects remote authority / UNC
/// URLs (`file://server/share/...`) so auto-hydration never triggers Windows SMB authentication.
pub fn strip_file_scheme(raw: &str) -> String {
    let trimmed = raw.trim();
    let lower = trimmed.to_ascii_lowercase();
    if !lower.starts_with("file://") {
        return trimmed.to_string();
    }
    let after = &trimmed[7..];
    let local_part = if after.starts_with('/') {
        after.to_string()
    } else if let Some(rest) = after.strip_prefix("localhost/") {
        format!("/{rest}")
    } else {
        // Non-localhost authority (`file://server/share/...`) is refused.
        return String::new();
    };
    let decoded = percent_decode(&local_part);
    let bytes = decoded.as_bytes();
    if bytes.len() >= 3 && bytes[0] == b'/' && bytes[1].is_ascii_alphabetic() && bytes[2] == b':' {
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
    // Reject UNC network paths (`\\server\share` or `//server/share`) to avoid implicit SMB auth.
    if is_network_path(&cleaned) {
        return None;
    }
    if cleaned == "~" || cleaned.starts_with("~/") || cleaned.starts_with("~\\") {
        let home = BaseDirs::new()?.home_dir().to_path_buf();
        let rest = cleaned.get(2..).unwrap_or("");
        // Joining a network path would replace the home folder with it.
        if is_network_path(rest) {
            return None;
        }
        return Some(if rest.is_empty() {
            home
        } else {
            home.join(rest)
        });
    }
    let pb = PathBuf::from(&cleaned);
    if pb.is_absolute() {
        Some(pb)
    } else {
        None
    }
}

/// Encode raster image bytes.
///
/// - `MediaMode::Full`: validates the raster image and returns the original bytes untouched so the
///   preview dialog always shows true full resolution.
/// - `MediaMode::Inline`: downscales raster images exceeding `INLINE_MAX_EDGE` or
///   `INLINE_REENCODE_BYTES` to keep transcript RAM lean.
/// - Rejects corrupt/unreadable raster images with `Err(...)` instead of forwarding broken bytes.
fn prepare_image_payload(
    raw: &[u8],
    mime: &str,
    mode: MediaMode,
) -> Result<(String, Option<u32>, Option<u32>, String), String> {
    let raster = matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/bmp"
    );
    if !raster {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return Ok((
            format!("data:{mime};base64,{encoded}"),
            None,
            None,
            mime.to_string(),
        ));
    }

    let img = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?
        .decode()
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?;

    let (w, h) = (img.width(), img.height());

    if mode == MediaMode::Full {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return Ok((
            format!("data:{mime};base64,{encoded}"),
            Some(w),
            Some(h),
            mime.to_string(),
        ));
    }

    let needs_resize = w > INLINE_MAX_EDGE || h > INLINE_MAX_EDGE;
    let needs_reencode = needs_resize || raw.len() > INLINE_REENCODE_BYTES;
    if !needs_reencode {
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw);
        return Ok((
            format!("data:{mime};base64,{encoded}"),
            Some(w),
            Some(h),
            mime.to_string(),
        ));
    }

    let target = if needs_resize {
        img.resize(INLINE_MAX_EDGE, INLINE_MAX_EDGE, FilterType::Triangle)
    } else {
        img
    };

    let has_alpha = target.color().has_alpha();
    let mut buf = Vec::new();
    let out_mime = if has_alpha {
        target
            .write_to(&mut Cursor::new(&mut buf), ImageFormat::Png)
            .map_err(|_| "Could not encode image preview.".to_string())?;
        "image/png"
    } else {
        let rgb = target.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut buf, JPEG_QUALITY)
            .encode_image(&rgb)
            .map_err(|_| "Could not encode image preview.".to_string())?;
        "image/jpeg"
    };

    let (final_bytes, final_mime) = if !needs_resize && buf.len() >= raw.len() {
        (raw, mime)
    } else {
        (buf.as_slice(), out_mime)
    };
    let encoded = base64::engine::general_purpose::STANDARD.encode(final_bytes);
    Ok((
        format!("data:{final_mime};base64,{encoded}"),
        Some(w),
        Some(h),
        final_mime.to_string(),
    ))
}

/// Resolve a media file from the local filesystem.
#[cfg(test)]
fn resolve_local_media(raw_path: &str, mode: MediaMode) -> InlineMediaResult {
    inspect_local(raw_path, mode, &mut None)
}

fn inspect_local(
    raw_path: &str,
    mode: MediaMode,
    playback: &mut Option<(File, &'static str)>,
) -> InlineMediaResult {
    let cleaned = strip_file_scheme(raw_path);
    let fallback_name = filename_of(&cleaned);
    let (raw_kind, _) = classify_extension(Path::new(&cleaned));

    let Some(expanded) = expand_local_path(&cleaned) else {
        return InlineMediaResult::unavailable(raw_kind, fallback_name, true, "Invalid file path.");
    };
    if names_secret(&expanded)
        || expanded
            .to_string_lossy()
            .replace('\\', "/")
            .starts_with("//")
    {
        return InlineMediaResult::unavailable(
            raw_kind,
            fallback_name,
            true,
            "Access to this path is restricted.",
        );
    }
    let canonical = match local_links::canonicalize(&expanded) {
        Ok(p) => p,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return InlineMediaResult::unavailable(
                raw_kind,
                fallback_name,
                true,
                "File not found.",
            );
        }
        Err(e) => {
            let away = local_links::leads_away(&e);
            return InlineMediaResult::unavailable(
                raw_kind,
                fallback_name,
                true,
                if away { "This link leads to another computer." } else { "File could not be accessed." },
            );
        }
    };

    #[cfg(windows)]
    if !matches!(canonical.components().next(),Some(Component::Prefix(prefix)) if matches!(prefix.kind(),std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_)))
    {
        return InlineMediaResult::unavailable(raw_kind, fallback_name, true, "Invalid file path.");
    }
    // Always classify from the canonicalized target, never the requested symlink name.
    let (kind, mime_opt) = classify_extension(&canonical);
    let file_name = canonical
        .file_name()
        .and_then(|n| n.to_str())
        .map(ToString::to_string)
        .unwrap_or(fallback_name);

    let mut rule = SecretRule::new();
    let opened = if rule.refuses(&canonical) {
        Err(OpenError::Secret)
    } else {
        open_checked(&canonical, &mut rule)
    };
    let file = match opened {
        // Of the same kind too: a link can lead to another file by now.
        Ok((file, opened)) if classify_extension(&opened) == (kind, mime_opt) => file,
        Ok(_) | Err(OpenError::Secret) => {
            return InlineMediaResult::unavailable(
                kind,
                file_name,
                true,
                "Access to this path is restricted.",
            );
        }
        Err(OpenError::NotAFile) => {
            return InlineMediaResult::unavailable(kind, file_name, true, "Path is not a file.");
        }
        Err(OpenError::Io(e)) if e.kind() == std::io::ErrorKind::NotFound => {
            return InlineMediaResult::unavailable(kind, file_name, true, "File not found.");
        }
        Err(OpenError::Io(_)) => {
            return InlineMediaResult::unavailable(
                kind,
                file_name,
                true,
                "File could not be read.",
            );
        }
    };
    let meta = match file.metadata() {
        Ok(m) => m,
        Err(_) => {
            return InlineMediaResult::unavailable(
                kind,
                file_name,
                true,
                "File could not be read.",
            );
        }
    };
    let size = meta.len();
    let openable = is_safe_openable_path(&canonical);

    if kind != MediaKind::Image {
        if let Some(mime) = mime_opt {
            *playback = Some((file, mime));
        }
        return InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name: file_name,
            mime: mime_opt.map(String::from),
            size: Some(size),
            width: None,
            height: None,
            stream_url: None,
            data_url: None,
            local: true,
            openable,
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

    // Bounded read from the already-opened handle so a growing file cannot exceed MAX_MEDIA_BYTES.
    let mut raw = Vec::with_capacity((size as usize).min(MAX_MEDIA_BYTES));
    if file
        .take((MAX_MEDIA_BYTES + 1) as u64)
        .read_to_end(&mut raw)
        .is_err()
    {
        return InlineMediaResult::unavailable(kind, file_name, true, "File could not be read.");
    }
    if raw.len() > MAX_MEDIA_BYTES {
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

    let mime = mime_opt.unwrap_or("application/octet-stream");
    match prepare_image_payload(&raw, mime, mode) {
        Ok((data_url, width, height, out_mime)) => InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name: file_name,
            mime: Some(out_mime),
            size: Some(raw.len() as u64),
            width,
            height,
            stream_url: None,
            data_url: Some(data_url),
            local: true,
            openable,
            reason: None,
        },
        Err(reason) => InlineMediaResult::unavailable(kind, file_name, true, reason),
    }
}

fn classify_remote_error(status: u16, body: &Value, fallback_bridge_msg: &str) -> String {
    let from_bridge =
        body.pointer("/error/type").and_then(Value::as_str) == Some("iris_bridge_error");
    match status {
        404 | 405 | 501 if !from_bridge => fallback_bridge_msg.to_string(),
        404 => "File not found on host.".to_string(),
        403 => "Access to this path is restricted.".to_string(),
        413 => format!(
            "File is larger than the {} MB inline limit.",
            MAX_MEDIA_BYTES / (1024 * 1024)
        ),
        401 => "Host rejected the access token.".to_string(),
        _ => body
            .pointer("/error/message")
            .and_then(Value::as_str)
            .map(|m| m.chars().take(200).collect())
            .unwrap_or_else(|| format!("Host answered with HTTP {status}.")),
    }
}

/// Resolve a media file for an agent (local disk for loopback hosts, bridge plugin for remote hosts).
pub(crate) async fn resolve_media(
    state: &crate::AppState,
    web: bool,
    cfg: &IrisConfig,
    agent_id: &str,
    raw_path: &str,
    mode: MediaMode,
) -> Result<InlineMediaResult, String> {
    let gateway = &state.gateway;
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if is_local_base_url(&host.base_url) {
        let owned = raw_path.to_string();
        let (mut result, playback) = tokio::task::spawn_blocking(move || {
            let mut playback = None;
            let result = inspect_local(&owned, mode, &mut playback);
            (result, playback)
        })
        .await
        .map_err(|e| e.to_string())?;
        if let Some((file, mime)) = playback {
            result.stream_url = Some(
                state
                    .media
                    .register(
                        state,
                        cfg,
                        agent_id,
                        web,
                        Source::Local(file.into()),
                        result.size.unwrap(),
                        mime,
                        content_disposition("inline", &result.name),
                    )
                    .await?,
            );
        }
        return Ok(result);
    }

    let cleaned = strip_file_scheme(raw_path);
    let name = filename_of(&cleaned);
    let (kind, mime_opt) = classify_extension(Path::new(&cleaned));
    if cleaned.is_empty() || cleaned.len() > MAX_PATH_CHARS || cleaned.contains('\0') {
        return Ok(InlineMediaResult::unavailable(
            kind,
            name,
            false,
            "Invalid file path.",
        ));
    }

    if matches!(kind, MediaKind::Audio | MediaKind::Video) {
        let normalized = cleaned.replace('\\', "/");
        if normalized.starts_with("//") || names_secret(Path::new(&normalized)) {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                "Access to this path is restricted.",
            ));
        }
        let Ok((status, _, bytes)) = gateway
            .agent_get_bytes(
                cfg,
                agent_id,
                MEDIA_ROUTE,
                &[("path", &cleaned), ("meta", "1")],
                16384,
            )
            .await
        else {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                "Could not reach the remote host.",
            ));
        };
        let meta: Value = parse_json(&bytes, MAX_ANSWER_BYTES).unwrap_or_default();
        let upgrade = "Update the Iris bridge on this host to stream audio and video.";
        if status != 200 {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                classify_remote_error(status, &meta, upgrade),
            ));
        }
        let (Some(size), Some(version), Some(remote_name)) = (
            meta["size"].as_u64(),
            meta["rangeVersion"].as_str(),
            meta["name"].as_str(),
        ) else {
            return Ok(InlineMediaResult::unavailable(kind, name, false, upgrade));
        };
        let (actual, mime) = classify_extension(Path::new(remote_name));
        if actual != kind || mime != meta["mime"].as_str() || version.is_empty() {
            return Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                "Unsupported media type.",
            ));
        }
        let mime = mime.unwrap();
        let source = Source::Remote {
            route: MEDIA_ROUTE,
            query: vec![("path", cleaned), ("version", version.into())],
        };
        let disposition = content_disposition("inline", remote_name);
        let url = state
            .media
            .register(state, cfg, agent_id, web, source, size, mime, disposition)
            .await?;
        return Ok(InlineMediaResult {
            status: "ok".into(),
            kind: kind.as_str().into(),
            name: remote_name.into(),
            size: Some(size),
            mime: Some(mime.into()),
            width: None,
            height: None,
            data_url: None,
            stream_url: Some(url),
            local: false,
            openable: false,
            reason: None,
        });
    }

    // Remote general files validate existence & size through the bridge metadata endpoint.
    if kind == MediaKind::File {
        return match gateway
            .agent_call_raw(
                cfg,
                agent_id,
                Method::GET,
                MEDIA_ROUTE,
                &[("path", cleaned.as_str()), ("meta", "1")],
            )
            .await
        {
            Ok((status, body)) if (200..300).contains(&status) => {
                let remote_name = body
                    .get("name")
                    .and_then(Value::as_str)
                    .map(ToString::to_string)
                    .unwrap_or(name);
                let remote_size = body.get("size").and_then(Value::as_u64);
                Ok(InlineMediaResult {
                    status: "ok".to_string(),
                    kind: MediaKind::File.as_str().to_string(),
                    name: remote_name,
                    mime: None,
                    size: remote_size,
                    width: None,
                    height: None,
                    stream_url: None,
                    data_url: None,
                    local: false,
                    openable: false,
                    reason: None,
                })
            }
            Ok((status, body)) => Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                classify_remote_error(
                    status,
                    &body,
                    "Remote host needs the Iris bridge plugin to verify files.",
                ),
            )),
            Err(_) => Ok(InlineMediaResult::unavailable(
                kind,
                name,
                false,
                "Could not reach the remote host.",
            )),
        };
    }

    let fetched = gateway
        .agent_get_bytes(
            cfg,
            agent_id,
            MEDIA_ROUTE,
            &[("path", cleaned.as_str())],
            MAX_MEDIA_BYTES,
        )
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
        let json_body: Value = parse_json(&body, MAX_ANSWER_BYTES).unwrap_or(Value::Null);
        let reason = classify_remote_error(
            status,
            &json_body,
            "Remote host needs the Iris bridge plugin to display media inline.",
        );
        return Ok(InlineMediaResult::unavailable(kind, name, false, reason));
    }

    let size = body.len() as u64;
    let mime = content_type
        .as_deref()
        .filter(|ct| ct.contains('/'))
        .or(mime_opt)
        .unwrap_or("application/octet-stream")
        .to_string();
    if !mime.starts_with("image/") {
        return Ok(InlineMediaResult::unavailable(
            kind,
            name,
            false,
            "Unsupported image type.",
        ));
    }
    let mime_clone = mime.clone();
    let processed =
        tokio::task::spawn_blocking(move || prepare_image_payload(&body, &mime_clone, mode))
            .await
            .map_err(|e| e.to_string())?;
    match processed {
        Ok((data_url, width, height, out_mime)) => Ok(InlineMediaResult {
            status: "ok".to_string(),
            kind: kind.as_str().to_string(),
            name,
            mime: Some(out_mime),
            size: Some(size),
            width,
            height,
            stream_url: None,
            data_url: Some(data_url),
            local: false,
            openable: false,
            reason: None,
        }),
        Err(reason) => Ok(InlineMediaResult::unavailable(kind, name, false, reason)),
    }
}

/// Open a local file with the OS default application (local hosts + safe allowlisted extensions only).
pub fn open_local_file(cfg: &IrisConfig, agent_id: &str, raw_path: &str) -> Result<(), String> {
    let (_agent, host) = cfg
        .host_for_agent(agent_id)
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    if !is_local_base_url(&host.base_url) {
        return Err("Only files on this computer can be opened directly.".to_string());
    }
    let expanded = expand_local_path(raw_path).ok_or_else(|| "Invalid file path.".to_string())?;
    let canonical = local_links::canonicalize(&expanded).map_err(|_| "File not found.".to_string())?;
    if names_secret(&canonical) {
        return Err("Access to this path is restricted.".to_string());
    }
    if !canonical.is_file() {
        return Err("Path is not a file.".to_string());
    }
    if !is_safe_openable_path(&canonical) {
        return Err("This file type cannot be opened directly from chat.".to_string());
    }

    #[cfg(target_os = "windows")]
    {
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
    use crate::config::{AgentConfig, HostConfig};
    use image::{DynamicImage, Rgba, RgbaImage};
    use std::fs;
    use tempfile::tempdir;

    fn sample_png(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let img = RgbaImage::from_pixel(width, height, Rgba([40, 120, 210, alpha]));
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    fn decode_data_url_dimensions(data_url: &str) -> (u32, u32) {
        let (_, b64) = data_url.split_once(";base64,").expect("base64 data url");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .expect("decode base64");
        let img = ImageReader::new(Cursor::new(bytes))
            .with_guessed_format()
            .unwrap()
            .decode()
            .unwrap();
        (img.width(), img.height())
    }

    #[test]
    fn classifies_media_extensions() {
        assert_eq!(
            classify_extension(Path::new("/tmp/shot.PNG")),
            (MediaKind::Image, Some("image/png"))
        );
        assert_eq!(
            classify_extension(Path::new("C:\\media\\clip.mp3")),
            (MediaKind::Audio, Some("audio/mpeg"))
        );
        assert_eq!(
            classify_extension(Path::new("/tmp/demo.mp4")),
            (MediaKind::Video, Some("video/mp4"))
        );
        assert_eq!(
            classify_extension(Path::new("/tmp/report.pdf")),
            (MediaKind::File, None)
        );
    }

    #[test]
    fn strips_file_urls_and_rejects_unc_network_paths() {
        assert_eq!(
            strip_file_scheme("file:///C:/demo/my%20pic.png"),
            "C:/demo/my pic.png"
        );
        assert_eq!(
            strip_file_scheme("file:///home/demo/pic.jpg"),
            "/home/demo/pic.jpg"
        );
        assert_eq!(strip_file_scheme("file://fileserver/share/plot.png"), "");
        assert!(expand_local_path(r"\\fileserver\share\plot.png").is_none());
        assert!(expand_local_path("//fileserver/share/plot.png").is_none());
        for path in [
            r"\/192.0.2.1/share/plot.png",
            r"/\192.0.2.1\share\plot.png",
            "~///192.0.2.1/share/plot.png",
            r"~\\\192.0.2.1\share\plot.png",
            r"~/\/192.0.2.1/share/plot.png",
        ] {
            assert!(expand_local_path(path).is_none(), "{path:?}");
        }
        let home = BaseDirs::new().unwrap().home_dir().to_path_buf();
        assert_eq!(expand_local_path("~/plot.png"), Some(home.join("plot.png")));
    }

    #[cfg(windows)]
    #[test]
    fn a_picture_that_is_a_link_to_another_computer_is_not_opened() {
        use crate::local_links::tests::{link_to, REFUSED_TARGET};
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("plot.png"), sample_png(20, 10, 255)).unwrap();
        let shown = |name: &str| resolve_local_media(dir.path().join(name).to_str().unwrap(), MediaMode::Inline);
        if !link_to(REFUSED_TARGET, &dir.path().join("away.png"), false) {
            return;
        }
        link_to("plot.png", &dir.path().join("same.png"), false);
        assert_eq!(shown("away.png").reason.as_deref(), Some("This link leads to another computer."));
        assert_eq!(shown("same.png").status, "ok");
    }

    #[test]
    fn inline_mode_resizes_large_images_while_full_mode_preserves_full_resolution() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("wide.png");
        fs::write(&path, sample_png(2000, 1000, 255)).unwrap();

        let inline = resolve_local_media(path.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(inline.status, "ok");
        assert_eq!(inline.width, Some(2000));
        assert_eq!(inline.height, Some(1000));
        assert_eq!(
            decode_data_url_dimensions(inline.data_url.as_deref().unwrap()),
            (1280, 640)
        );

        let full = resolve_local_media(path.to_str().unwrap(), MediaMode::Full);
        assert_eq!(full.status, "ok");
        assert_eq!(
            decode_data_url_dimensions(full.data_url.as_deref().unwrap()),
            (2000, 1000)
        );
    }

    #[test]
    fn corrupt_raster_image_is_reported_unavailable() {
        let dir = tempdir().unwrap();
        let bad = dir.path().join("broken.png");
        fs::write(&bad, b"not actually a png").unwrap();

        let res = resolve_local_media(bad.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(res.status, "unavailable");
        assert!(res.data_url.is_none());
    }

    #[test]
    fn non_media_file_returns_metadata_and_blocks_executables_from_opening() {
        let dir = tempdir().unwrap();
        let pdf = dir.path().join("notes.pdf");
        fs::write(&pdf, b"%PDF-1.4 demo").unwrap();
        let exe = dir.path().join("runner.exe");
        fs::write(&exe, b"MZ").unwrap();

        let pdf_res = resolve_local_media(pdf.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(pdf_res.status, "ok");
        assert_eq!(pdf_res.kind, "file");
        assert_eq!(pdf_res.size, Some(13));
        assert!(pdf_res.data_url.is_none());
        assert!(pdf_res.openable);

        let exe_res = resolve_local_media(exe.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(exe_res.status, "ok");
        assert_eq!(exe_res.kind, "file");
        assert!(!exe_res.openable);

        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![HostConfig {
            id: "local".to_string(),
            name: "Local".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris:host:local".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: crate::config::SessionConnection::Auto,
        }];
        cfg.agents = vec![AgentConfig {
            id: "agent-alpha".to_string(),
            host_id: "local".to_string(),
            profile: None,
            name: "Alpha".to_string(),
            color: "#6366f1".to_string(),
            default_project: None,
        }];
        let err = open_local_file(&cfg, "agent-alpha", exe.to_str().unwrap()).unwrap_err();
        assert!(err.contains("cannot be opened"));
    }

    #[test]
    fn rejects_missing_env_and_denied_local_paths() {
        let dir = tempdir().unwrap();
        let missing = dir.path().join("nope.png");
        assert_eq!(
            resolve_local_media(missing.to_str().unwrap(), MediaMode::Inline).status,
            "unavailable"
        );

        let env_file = dir.path().join(".env");
        fs::write(&env_file, b"SECRET=1").unwrap();
        let env_res = resolve_local_media(env_file.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(env_res.status, "unavailable");
        assert_eq!(
            env_res.reason.as_deref(),
            Some("Access to this path is restricted.")
        );

        let ssh = dir.path().join(".ssh");
        fs::create_dir(&ssh).unwrap();
        let sneaky = ssh.join("key.png");
        fs::write(&sneaky, sample_png(10, 10, 255)).unwrap();
        let denied = resolve_local_media(sneaky.to_str().unwrap(), MediaMode::Inline);
        assert_eq!(denied.status, "unavailable");
        assert_eq!(
            denied.reason.as_deref(),
            Some("Access to this path is restricted.")
        );
    }

    #[test]
    fn media_is_refused_where_a_file_preview_is_refused() {
        let dir = tempdir().unwrap();
        let home = dir.path().join("hermes-home");
        let picture = sample_png(10, 10, 255);
        for name in ["SOUL.md", "state.db"] {
            fs::create_dir_all(&home).unwrap();
            fs::write(home.join(name), "demo").unwrap();
        }
        let status = |path: PathBuf| {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(&path, &picture).unwrap();
            let result = resolve_local_media(path.to_str().unwrap(), MediaMode::Inline);
            assert_eq!(result.status == "ok", result.data_url.is_some());
            (result.status, result.reason)
        };
        let restricted = ("unavailable".to_string(), Some("Access to this path is restricted.".to_string()));
        for place in ["hermes-home/backups/a.png", ".git/objects/a.png", ".config/gcloud/a.png", ".envrc.png"] {
            assert_eq!(status(dir.path().join(place)), restricted, "{place}");
        }
        for place in ["hermes-home/cache/images/a.png", "demo-app/a.png"] {
            assert_eq!(status(dir.path().join(place)).0, "ok", "{place}");
        }
    }
}
