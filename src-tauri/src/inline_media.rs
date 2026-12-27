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
use image::{imageops::FilterType, DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits};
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

#[cfg(test)]
std::thread_local! {
    static FULL_PIXEL_DECODES: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

fn encode_data_url(mime: &str, bytes: &[u8]) -> String {
    let mut url =
        String::with_capacity("data:;base64,".len() + mime.len() + bytes.len().div_ceil(3) * 4);
    url.push_str("data:");
    url.push_str(mime);
    url.push_str(";base64,");
    base64::engine::general_purpose::STANDARD.encode_string(bytes, &mut url);
    url
}

/// Encode raster image bytes.
///
/// - `MediaMode::Full`: validates the raster image header and default decode limits, then returns
///   the original bytes untouched so the preview dialog always shows true full resolution without
///   decoding every pixel first.
/// - `MediaMode::Inline`: probes header dimensions first and passes through images within
///   `INLINE_MAX_EDGE` and `INLINE_REENCODE_BYTES` untouched; only decodes pixels when resizing
///   or re-encoding is needed to keep transcript RAM lean.
/// - Rejects corrupt/unreadable raster images and headers exceeding default decode limits with
///   `Err(...)` instead of forwarding broken bytes.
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
        return Ok((encode_data_url(mime, raw), None, None, mime.to_string()));
    }

    let mut decoder = ImageReader::new(Cursor::new(raw))
        .with_guessed_format()
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?
        .into_decoder()
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?;
    let mut limits = Limits::default();
    limits
        .reserve(decoder.total_bytes())
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?;

    let (w, h) = decoder.dimensions();
    if w == 0 || h == 0 {
        return Err("Image file is damaged or unreadable.".to_string());
    }

    let needs_resize = w > INLINE_MAX_EDGE || h > INLINE_MAX_EDGE;
    let needs_reencode =
        mode == MediaMode::Inline && (needs_resize || raw.len() > INLINE_REENCODE_BYTES);
    if !needs_reencode {
        return Ok((encode_data_url(mime, raw), Some(w), Some(h), mime.to_string()));
    }

    #[cfg(test)]
    FULL_PIXEL_DECODES.with(|count| count.set(count.get() + 1));

    decoder
        .set_limits(limits)
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?;
    let img = DynamicImage::from_decoder(decoder)
        .map_err(|_| "Image file is damaged or unreadable.".to_string())?;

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
    Ok((
        encode_data_url(final_mime, final_bytes),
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
    use image::{Rgb, RgbImage, Rgba, RgbaImage};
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

    fn reset_full_pixel_decodes() {
        FULL_PIXEL_DECODES.with(|count| count.set(0));
    }

    fn full_pixel_decodes() -> usize {
        FULL_PIXEL_DECODES.with(|count| count.get())
    }

    fn sample_jpeg(width: u32, height: u32, quality: u8) -> Vec<u8> {
        let img = RgbImage::from_fn(width, height, |x, y| {
            Rgb([(x % 251) as u8, (y % 241) as u8, ((x ^ y) % 239) as u8])
        });
        let mut out = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
            .encode_image(&img)
            .unwrap();
        out
    }

    fn sample_encoded(width: u32, height: u32, format: ImageFormat) -> Vec<u8> {
        let img = RgbaImage::from_pixel(width, height, Rgba([40, 120, 210, 255]));
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut out), format)
            .unwrap();
        out
    }

    fn sample_png_header_only(width: u32, height: u32) -> Vec<u8> {
        fn crc32(data: &[u8]) -> u32 {
            let mut crc = 0xFFFF_FFFFu32;
            for &b in data {
                crc ^= b as u32;
                for _ in 0..8 {
                    crc = if crc & 1 != 0 {
                        (crc >> 1) ^ 0xEDB8_8320
                    } else {
                        crc >> 1
                    };
                }
            }
            !crc
        }
        fn chunk(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
            let mut out = Vec::with_capacity(12 + body.len());
            out.extend_from_slice(&(body.len() as u32).to_be_bytes());
            out.extend_from_slice(kind);
            out.extend_from_slice(body);
            out.extend_from_slice(&crc32(&out[4..]).to_be_bytes());
            out
        }
        let mut ihdr = Vec::with_capacity(13);
        ihdr.extend_from_slice(&width.to_be_bytes());
        ihdr.extend_from_slice(&height.to_be_bytes());
        ihdr.extend_from_slice(&[8, 6, 0, 0, 0]);
        let mut out = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        out.extend_from_slice(&chunk(b"IHDR", &ihdr));
        out.extend_from_slice(&chunk(b"IEND", &[]));
        out
    }

    fn sample_animated_webp() -> Vec<u8> {
        let single = sample_encoded(32, 32, ImageFormat::WebP);
        let vp8l_chunk = &single[12..];
        let mut body = Vec::new();
        body.extend_from_slice(b"WEBP");
        body.extend_from_slice(b"VP8X");
        body.extend_from_slice(&10u32.to_le_bytes());
        body.extend_from_slice(&[0x12, 0, 0, 0, 31, 0, 0, 31, 0, 0]);
        body.extend_from_slice(b"ANIM");
        body.extend_from_slice(&6u32.to_le_bytes());
        body.extend_from_slice(&[0, 0, 0, 0, 0, 0]);
        for _ in 0..2 {
            let mut anmf = Vec::new();
            anmf.extend_from_slice(&[0, 0, 0, 0, 0, 0, 31, 0, 0, 31, 0, 0, 100, 0, 0, 0]);
            anmf.extend_from_slice(vp8l_chunk);
            body.extend_from_slice(b"ANMF");
            body.extend_from_slice(&(anmf.len() as u32).to_le_bytes());
            body.extend_from_slice(&anmf);
            if anmf.len() % 2 == 1 {
                body.push(0);
            }
        }
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(body.len() as u32).to_le_bytes());
        out.extend_from_slice(&body);
        out
    }

    #[test]
    fn passthrough_inline_and_full_mode_skip_full_pixel_decode() {
        let png_1280 = sample_png(1280, 720, 255);
        let jpg_1200 = sample_jpeg(1200, 800, 80);
        let webp_320 = sample_encoded(320, 240, ImageFormat::WebP);
        let anim_webp = sample_animated_webp();
        let bmp_128 = sample_encoded(128, 128, ImageFormat::Bmp);
        let png_large = sample_png(2000, 1000, 255);
        let jpg_large = sample_jpeg(1600, 1200, 85);
        let gif_bytes = sample_encoded(32, 32, ImageFormat::Gif);
        let svg_bytes = b"<svg xmlns='http://www.w3.org/2000/svg' width='32' height='32'></svg>";

        reset_full_pixel_decodes();

        let raster_passthrough_cases: &[(&[u8], &str, MediaMode, u32, u32)] = &[
            (&png_1280, "image/png", MediaMode::Inline, 1280, 720),
            (&jpg_1200, "image/jpeg", MediaMode::Inline, 1200, 800),
            (&webp_320, "image/webp", MediaMode::Inline, 320, 240),
            (&anim_webp, "image/webp", MediaMode::Inline, 32, 32),
            (&bmp_128, "image/bmp", MediaMode::Inline, 128, 128),
            (&png_large, "image/png", MediaMode::Full, 2000, 1000),
            (&jpg_large, "image/jpeg", MediaMode::Full, 1600, 1200),
            (&anim_webp, "image/webp", MediaMode::Full, 32, 32),
        ];
        for &(raw, mime, mode, expected_w, expected_h) in raster_passthrough_cases {
            let (data_url, w, h, out_mime) = prepare_image_payload(raw, mime, mode).unwrap();
            assert_eq!(out_mime, mime);
            assert_eq!((w, h), (Some(expected_w), Some(expected_h)));
            assert_eq!(data_url, encode_data_url(mime, raw));
        }

        for &(raw, mime) in &[(gif_bytes.as_slice(), "image/gif"), (svg_bytes.as_slice(), "image/svg+xml")] {
            let (data_url, w, h, out_mime) = prepare_image_payload(raw, mime, MediaMode::Inline).unwrap();
            assert_eq!(out_mime, mime);
            assert_eq!((w, h), (None, None));
            assert_eq!(data_url, encode_data_url(mime, raw));
        }

        assert_eq!(
            full_pixel_decodes(),
            0,
            "passthrough inline and MediaMode::Full images must not decode pixels"
        );
    }

    #[test]
    fn inline_mode_decodes_when_resize_or_reencode_is_needed() {
        let wide_png = sample_png(2000, 1000, 255);
        reset_full_pixel_decodes();
        let (inline_url, w, h, out_mime) =
            prepare_image_payload(&wide_png, "image/png", MediaMode::Inline).unwrap();
        assert_eq!(full_pixel_decodes(), 1);
        assert_eq!((w, h), (Some(2000), Some(1000)));
        assert_eq!(out_mime, "image/png");
        assert_eq!(decode_data_url_dimensions(&inline_url), (1280, 640));

        // Within INLINE_MAX_EDGE, but exceeding INLINE_REENCODE_BYTES (>600 KB) triggers re-encode.
        let mut seed: u64 = 0x2545_f491_4f6c_dd1d;
        let noisy = RgbImage::from_fn(700, 600, |x, y| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            Rgb([
                (x as u8).wrapping_add(seed as u8),
                (y as u8).wrapping_add((seed >> 8) as u8),
                ((x ^ y) as u8).wrapping_add((seed >> 16) as u8),
            ])
        });
        let mut heavy_png = Vec::new();
        DynamicImage::ImageRgb8(noisy)
            .write_to(&mut Cursor::new(&mut heavy_png), ImageFormat::Png)
            .unwrap();
        assert!(heavy_png.len() > INLINE_REENCODE_BYTES);

        reset_full_pixel_decodes();
        let (reencoded_url, rw, rh, reencoded_mime) =
            prepare_image_payload(&heavy_png, "image/png", MediaMode::Inline).unwrap();
        assert_eq!(full_pixel_decodes(), 1);
        assert_eq!((rw, rh), (Some(700), Some(600)));
        assert_eq!(reencoded_mime, "image/jpeg");
        assert_eq!(decode_data_url_dimensions(&reencoded_url), (700, 600));

        // Same >600 KB image in MediaMode::Full skips pixel decode and keeps original PNG bytes.
        reset_full_pixel_decodes();
        let (full_url, fw, fh, full_mime) =
            prepare_image_payload(&heavy_png, "image/png", MediaMode::Full).unwrap();
        assert_eq!(full_pixel_decodes(), 0);
        assert_eq!((fw, fh), (Some(700), Some(600)));
        assert_eq!(full_mime, "image/png");
        assert_eq!(full_url, encode_data_url("image/png", &heavy_png));
    }

    #[test]
    fn rejects_corrupt_truncated_spoofed_unsupported_and_decompression_bomb_headers() {
        let valid_png = sample_png(64, 64, 255);
        let valid_jpg = sample_jpeg(64, 64, 80);
        let bomb_png = sample_png_header_only(20_000, 20_000);
        let zero_dim_png = sample_png_header_only(0, 100);

        let bad_cases: &[(&str, &[u8], &str)] = &[
            ("empty", b"", "image/png"),
            ("plain_text", b"not actually a png", "image/png"),
            ("spoofed_html", b"<!DOCTYPE html><html><body>hi</body></html>", "image/png"),
            ("truncated_png_header", &valid_png[..16], "image/png"),
            ("truncated_jpg_header", &valid_jpg[..16], "image/jpeg"),
            ("unsupported_tiff_magic", b"II*\x00\x08\x00\x00\x00\x00\x00\x00\x00", "image/png"),
            ("decompression_bomb_header", &bomb_png, "image/png"),
            ("zero_dimension_header", &zero_dim_png, "image/png"),
        ];

        reset_full_pixel_decodes();
        let dir = tempdir().unwrap();
        for &(label, raw, mime) in bad_cases {
            for mode in [MediaMode::Inline, MediaMode::Full] {
                let err = prepare_image_payload(raw, mime, mode).unwrap_err();
                assert_eq!(err, "Image file is damaged or unreadable.", "{label} ({mode:?})");
            }
            let ext = if mime == "image/jpeg" { "jpg" } else { "png" };
            let file = dir.path().join(format!("{label}.{ext}"));
            fs::write(&file, raw).unwrap();
            for mode in [MediaMode::Inline, MediaMode::Full] {
                let res = resolve_local_media(file.to_str().unwrap(), mode);
                assert_eq!(res.status, "unavailable", "{label} ({mode:?})");
                assert!(res.data_url.is_none(), "{label} ({mode:?})");
            }
        }
        assert_eq!(full_pixel_decodes(), 0);
    }
}
