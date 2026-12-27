//! Turning a draft with attachments into the `input` of `POST /v1/runs`.
//!
//! What the gateway accepts decides the shape (see TECHNICAL-GUIDE, "Attachments"):
//!
//! - **Pictures** go as `image_url` parts with a `data:` URL. At most ten per message, only PNG,
//!   JPEG, GIF and WebP, and the whole request must stay under 10 MB, so large or unsupported
//!   pictures are re-encoded here.
//! - **Small text files** are written into the message text as a fenced section.
//! - **Everything else** cannot travel in the request at all: the gateway has no upload route and
//!   no file part. The agent is told where the file is on *its* host and opens it with its own
//!   tools. On this computer that is the file's own path; on another computer it is the copy the
//!   bridge plugin received (`upload_file`).
//! - **References** (`@file:` / `@folder:` mentions, project files picked by path) are resolved to
//!   absolute paths on the agent's host, because the API server neither expands them nor runs
//!   tools in the session's folder.
//!
//! The composed text is returned to the webview, which shows the sent message from it. The same
//! text comes back from the gateway's history, so a message looks the same live and reloaded.

use crate::attachments::{
    decode_picture, encode_picture, encode_picture_with_transparency, has_transparency, sniff_image,
    AttachmentKind, StagedAttachment,
};
use crate::local_links;
use crate::private_files;
use crate::secret_files::{open_attached, read_attached};
use base64::Engine;
use image::DynamicImage;
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::borrow::Cow;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;

/// The gateway refuses more pictures than this in one message.
pub const MAX_IMAGES_PER_MESSAGE: usize = 10;
/// Request size the gateway accepts (`MAX_REQUEST_BYTES` of the API server).
pub const GATEWAY_REQUEST_LIMIT: usize = 10_000_000;
/// What Iris allows itself, leaving room for JSON framing and headers.
const REQUEST_BUDGET: usize = 9_400_000;
/// A supported picture at most this large is sent exactly as it is.
const PASSTHROUGH_IMAGE_BYTES: usize = 3_000_000;
/// Longest edge after each round of shrinking, with the JPEG quality used.
const SHRINK_STEPS: [(u32, u8); 3] = [(2048, 85), (1568, 80), (1024, 72)];
/// Longest edge of the picture shown in the transcript, and of the larger view.
const SENT_THUMBNAIL_EDGE: u32 = 480;
const SENT_PREVIEW_EDGE: u32 = 1600;
/// How many sent pictures keep a local copy for the transcript.
const SENT_CACHE_LIMIT: usize = 400;
pub const SENT_DIR_NAME: &str = "sent";

/// Text sent when a message holds pictures and nothing typed. The gateway would add the first
/// wording itself; sending it keeps the stored message equal to what Iris shows.
pub const DEFAULT_IMAGE_PROMPT: &str = "What do you see in this image?";
pub const DEFAULT_IMAGES_PROMPT: &str = "What do you see in these images?";

pub const FILES_BLOCK_HEADER: &str =
    "[Attached files: these paths are on your host. Open them with your file tools when you need their content.]";
pub const FILES_BLOCK_FOOTER: &str = "[End of attached files]";
/// Web pages are named with the reference a Hermes gateway fetches by itself; one that does not
/// leaves the address for the agent's own web tools.
pub const PAGES_BLOCK_HEADER: &str =
    "[Attached web pages: read them with your web tools if their content is not included with this message.]";
pub const PAGES_BLOCK_FOOTER: &str = "[End of attached web pages]";
/// The most web pages one message carries.
pub const MAX_PAGES_PER_MESSAGE: usize = 5;
/// The full-width `@`, put in place of an `@` that would start a reference in text the user did
/// not type. People and the agent still read it; no gateway expands it.
const INERT_AT: char = '\u{FF20}';
/// Tells the agent about the replacement: the first line of a text file it was made in, and the
/// remark beside a listed path.
pub const INERT_TEXT_NOTE: &str =
    "[Note from Iris: \u{FF20} before a word such as diff, file: or url: stands for a plain @ in the original file. Write @ when you reproduce that text.]";
pub const INERT_PATH_NOTE: &str = "\u{FF20} stands for @";

// --- References ------------------------------------------------------------------------------

/// One `@file:` or `@folder:` mention found in the typed text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Mention {
    /// `file` or `folder`.
    pub kind: String,
    /// The path as written, without quotes and without a line range.
    pub value: String,
    /// The mention exactly as typed, e.g. `@file:src/app.ts:10-20`.
    pub raw: String,
}

fn strip_line_range(value: &str) -> &str {
    // `path:10` or `path:10-20`; a drive letter (`C:\...`) is not a range.
    if let Some((path, range)) = value.rsplit_once(':') {
        let numeric = !range.is_empty()
            && range.split('-').all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit()))
            && range.split('-').count() <= 2;
        if numeric && !path.is_empty() {
            return path;
        }
    }
    value
}

/// Find the `@file:` and `@folder:` mentions in a message, in order, without duplicates. The
/// value may be bare (up to the next whitespace) or wrapped in backticks or quotes, which is the
/// convention Hermes uses for paths with spaces.
pub fn parse_mentions(text: &str) -> Vec<Mention> {
    let mut found: Vec<Mention> = Vec::new();
    let chars: Vec<(usize, char)> = text.char_indices().collect();
    let mut i = 0;
    while i < chars.len() {
        let (pos, c) = chars[i];
        let at_boundary = i == 0 || chars[i - 1].1.is_whitespace() || matches!(chars[i - 1].1, '(' | '[' | '{' | '"' | '\'');
        if c != '@' || !at_boundary {
            i += 1;
            continue;
        }
        let rest = &text[pos + 1..];
        let Some(kind) = ["file", "folder"].into_iter().find(|k| {
            rest.starts_with(k) && rest[k.len()..].starts_with(':')
        }) else {
            i += 1;
            continue;
        };
        let value_start = pos + 1 + kind.len() + 1;
        let tail = &text[value_start..];
        let (value, consumed) = match tail.chars().next() {
            Some(q @ ('"' | '\'' | '`')) => match tail[1..].find(|ch| ch == q || ch == '\n') {
                Some(end) if tail[1 + end..].starts_with(q) => (tail[1..1 + end].to_string(), end + 2),
                _ => (String::new(), 0),
            },
            Some(_) => {
                let end = tail.find(char::is_whitespace).unwrap_or(tail.len());
                let bare = tail[..end].trim_end_matches([',', ';', '.', ')', ']', '}', '!', '?']);
                (bare.to_string(), bare.len())
            }
            None => (String::new(), 0),
        };
        if value.is_empty() {
            i += 1;
            continue;
        }
        let raw = text[pos..value_start + consumed].to_string();
        let value = if kind == "file" { strip_line_range(&value).to_string() } else { value };
        if !value.is_empty() && !found.iter().any(|m| m.raw == raw) {
            found.push(Mention { kind: kind.to_string(), value, raw });
        }
        // Continue after the mention.
        let next = value_start + consumed;
        while i < chars.len() && chars[i].0 < next {
            i += 1;
        }
    }
    found
}

/// What a mention becomes in the text that is sent. A Hermes gateway looks a `@file:` reference up
/// in its own working folder, which is not the session's project folder, so Iris resolves the
/// path itself (see the files block) and leaves a plain `@path` in the sentence. The user chose the
/// file, not its name, so a reference within the name (`notes @diff.md`) is made inert.
pub fn mention_as_sent(mention: &Mention) -> String {
    let written = &mention.raw[mention.kind.len() + 2..];
    // `@diff.txt` would be read as `@diff`, and `@word:rest` could be read as a reference of
    // another kind (a drive letter, for one).
    let reads_as_reference = starts_reference(written)
        || written.split_once(':').is_some_and(|(head, _)| {
            head.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
                && head.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        });
    let sent = if reads_as_reference {
        format!("`{}`", written.replace('`', "'"))
    } else {
        format!("@{written}")
    };
    inert_references(&sent).into_owned()
}

/// A web address Iris sends: `http` or `https`, no spaces, no sign-in details.
pub fn checked_page_url(url: &str) -> Result<String, String> {
    let url = url.trim();
    let rest = url
        .strip_prefix("https://")
        .or_else(|| url.strip_prefix("http://"))
        .ok_or_else(|| "A web page address must start with http:// or https://.".to_string())?;
    let host = rest.split(['/', '?', '#']).next().unwrap_or("");
    if host.is_empty() || url.len() > 2000 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("That web page address is not valid.".to_string());
    }
    if host.contains('@') {
        return Err("A web page address with a user name or password in it cannot be attached.".to_string());
    }
    Ok(url.to_string())
}

fn is_windows_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':') || path.starts_with("\\\\")
}

fn is_absolute_host_path(path: &str) -> bool {
    path.starts_with('/') || path.starts_with('~') || is_windows_path(path)
}

/// The absolute path on the agent's host that a mention or project-relative path names. `cwd` is
/// the session's folder; without one, a relative path cannot be resolved.
pub fn resolve_host_path(cwd: Option<&str>, value: &str) -> Option<String> {
    let value = value.trim();
    if value.is_empty() {
        return None;
    }
    if is_absolute_host_path(value) {
        return Some(value.to_string());
    }
    let cwd = cwd.map(str::trim).filter(|c| !c.is_empty())?;
    let windows = is_windows_path(cwd) || (cwd.contains('\\') && !cwd.contains('/'));
    let sep = if windows { '\\' } else { '/' };
    let base = cwd.trim_end_matches(['/', '\\']);
    let mut parts: Vec<&str> = Vec::new();
    for part in value.split(['/', '\\']) {
        match part {
            "" | "." => {}
            // Never climb out of the session's folder through a relative reference.
            ".." => {
                parts.pop()?;
            }
            other => parts.push(other),
        }
    }
    if parts.is_empty() {
        return Some(if base.is_empty() { sep.to_string() } else { base.to_string() });
    }
    Some(format!("{base}{sep}{}", parts.join(&sep.to_string())))
}

// --- Text ------------------------------------------------------------------------------------

/// A size as people read it: `812 B`, `1.2 MB`.
pub fn format_size(bytes: u64) -> String {
    const UNITS: [&str; 4] = ["KB", "MB", "GB", "TB"];
    if bytes < 1024 {
        return format!("{bytes} B");
    }
    let mut value = bytes as f64 / 1024.0;
    let mut unit = 0;
    while value >= 1024.0 && unit < UNITS.len() - 1 {
        value /= 1024.0;
        unit += 1;
    }
    if value >= 100.0 {
        format!("{value:.0} {}", UNITS[unit])
    } else {
        format!("{value:.1} {}", UNITS[unit])
    }
}

fn quoted_name(name: &str) -> String {
    name.replace(['"', '\n', '\r'], "'")
}

/// Whether what follows an `@` makes it one of the references built into Hermes: the whole word
/// `diff` or `staged`, or `file:`, `folder:`, `git:` or `url:` with a value. One that ends the text
/// right after the colon counts too, because a value may be joined to it. Any other `@word:value`
/// is ordinary text (`@update:modelValue`, `@get:Rule`), also where a gateway plugin adds that kind.
fn starts_reference(after_at: &str) -> bool {
    let is_word = ["diff", "staged"].iter().any(|word| {
        after_at
            .strip_prefix(word)
            .is_some_and(|rest| !rest.starts_with(|c: char| c.is_ascii_alphanumeric() || c == '_'))
    });
    is_word
        || ["file:", "folder:", "git:", "url:"].iter().any(|kind| {
            after_at.strip_prefix(kind).is_some_and(|value| !value.starts_with(char::is_whitespace))
        })
}

/// Text the user did not type, with the `@` of every reference built into Hermes (see
/// `starts_reference`) replaced by `INERT_AT`, so a gateway leaves it as text. Without this, the
/// author of an attached file could make the gateway fetch a page or read a file.
pub fn inert_references(text: &str) -> Cow<'_, str> {
    let mut out = String::new();
    let mut copied = 0;
    for (at, _) in text.match_indices('@') {
        // Inside a word or a path (`demo@file:server`) no gateway reads a reference. Only ASCII
        // counts as a word here, so a letter the gateway judges differently hides nothing.
        let inside_word = text[..at]
            .ends_with(|c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '/'));
        if !inside_word && starts_reference(&text[at + 1..]) {
            out.push_str(&text[copied..at]);
            out.push(INERT_AT);
            copied = at + 1;
        }
    }
    if copied == 0 {
        return Cow::Borrowed(text);
    }
    out.push_str(&text[copied..]);
    Cow::Owned(out)
}

/// A text file written into the message. The same wording older versions of Iris used, so
/// messages sent before this module read the same. References in it are made inert, and the
/// agent is told when that changed something.
pub fn inline_text_section(name: &str, content: &str) -> String {
    let name = inert_references(name);
    let content = inert_references(content);
    let note = if matches!(content, Cow::Owned(_)) { format!("{INERT_TEXT_NOTE}\n") } else { String::new() };
    format!("--- Attached file: {name} ---\n{note}{content}\n--- End of {name} ---")
}

/// One attachment the agent opens by its path: `- file "name" (detail): path`, with `name` already
/// safe to put in quotes. A name or path that holds a reference is made inert like the text of a
/// file, with a remark so the agent can still open the path.
pub fn listed_line(kind: &str, name: &str, detail: Option<String>, path: &str) -> String {
    let (name, path) = (inert_references(name), inert_references(path));
    let changed = matches!(name, Cow::Owned(_)) || matches!(path, Cow::Owned(_));
    let details: Vec<String> = detail.into_iter().chain(changed.then(|| INERT_PATH_NOTE.to_string())).collect();
    let details = if details.is_empty() { String::new() } else { format!(" ({})", details.join(", ")) };
    format!("- {kind} \"{name}\"{details}: {path}")
}

// --- What a message is made of ---------------------------------------------------------------

/// One attachment with everything needed to send it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Payload {
    /// A picture's bytes as staged; fitted to the request before sending.
    Image { bytes: Vec<u8> },
    /// Text written into the message.
    Text { content: String },
    /// A file the agent opens on its own host.
    HostFile { path: String, mime: String, size: u64 },
    /// A project file or folder named by path.
    HostPath { path: String, is_dir: bool },
    /// A web page, named by its address.
    Page { url: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Item {
    pub name: String,
    pub payload: Payload,
}

/// A picture as it went out, for the transcript.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SentImage {
    /// The first 32 hex characters of the SHA-256 of the bytes sent: the name the gateway stores
    /// the picture under, and the key of the local copy.
    pub hash: String,
    pub name: String,
    /// `data:` picture for the transcript.
    pub thumbnail: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Composed {
    /// The `input` of `POST /v1/runs`.
    pub input: Value,
    /// The message text as the gateway stores it (before its own picture markers).
    pub input_text: String,
    /// Pictures in the order sent: name, MIME type and the bytes that went out.
    pub images: Vec<FittedImage>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FittedImage {
    pub name: String,
    pub mime: String,
    pub bytes: Vec<u8>,
}

impl FittedImage {
    pub fn hash(&self) -> String {
        image_hash(&self.bytes)
    }
}

pub fn image_hash(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
}

fn base64_len(raw: usize) -> usize {
    raw.div_ceil(3) * 4
}

/// Cap on concurrent workers when decoding or shrinking multiple pictures in one message.
const MAX_FIT_WORKERS: usize = MAX_IMAGES_PER_MESSAGE;

struct CachedImage {
    image: DynamicImage,
    transparent: bool,
}

fn fit_worker_count(work_items: usize) -> usize {
    if work_items <= 1 {
        return 1;
    }
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(MAX_FIT_WORKERS)
        .min(work_items)
}

fn decode_and_cache<F>(bytes: &[u8], decode: &F) -> Result<CachedImage, String>
where
    F: Fn(&[u8]) -> image::ImageResult<DynamicImage>,
{
    let image = decode(bytes).map_err(|e| format!("could not be read as a picture ({e})"))?;
    let transparent = has_transparency(&image);
    Ok(CachedImage { image, transparent })
}

fn encode_at_step(cached: &CachedImage, edge: u32, quality: u8) -> Result<(Vec<u8>, &'static str), String> {
    if cached.image.width().max(cached.image.height()) > edge {
        let resized = cached.image.resize(edge, edge, image::imageops::FilterType::Triangle);
        encode_picture_with_transparency(&resized, cached.transparent, quality)
    } else {
        encode_picture_with_transparency(&cached.image, cached.transparent, quality)
    }
}

/// Make the pictures fit the request: formats the gateway accepts, and together no more than
/// `budget` characters of base64. Pictures are sent as they are when possible and shrunk, largest
/// first, only as far as needed.
pub fn fit_images(originals: Vec<(String, Vec<u8>)>, budget: usize) -> Result<Vec<FittedImage>, String> {
    fit_images_with(originals, budget, image::load_from_memory)
}

fn fit_images_with<F>(
    originals: Vec<(String, Vec<u8>)>,
    budget: usize,
    decode: F,
) -> Result<Vec<FittedImage>, String>
where
    F: Fn(&[u8]) -> image::ImageResult<DynamicImage> + Sync,
{
    if originals.len() > MAX_IMAGES_PER_MESSAGE {
        return Err(format!(
            "A message can carry at most {MAX_IMAGES_PER_MESSAGE} pictures. Remove {} and send again.",
            originals.len() - MAX_IMAGES_PER_MESSAGE
        ));
    }
    let count = originals.len();
    let mut fitted: Vec<Option<FittedImage>> = vec![None; count];
    let mut cached: Vec<Option<CachedImage>> = (0..count).map(|_| None).collect();
    // Which shrink step each picture has been through; 0 means untouched.
    let mut step_of: Vec<usize> = vec![0; count];
    let mut pending: Vec<(usize, String, Vec<u8>)> = Vec::new();

    for (idx, (name, bytes)) in originals.into_iter().enumerate() {
        let supported = sniff_image(&bytes)
            .map(|(mime, _)| mime)
            .filter(|mime| matches!(*mime, "image/png" | "image/jpeg" | "image/gif" | "image/webp"));
        match supported {
            Some(mime) if bytes.len() <= PASSTHROUGH_IMAGE_BYTES => {
                fitted[idx] = Some(FittedImage { name, mime: mime.to_string(), bytes });
            }
            _ => pending.push((idx, name, bytes)),
        }
    }

    let (edge0, quality0) = SHRINK_STEPS[0];
    let workers = fit_worker_count(pending.len());
    if workers <= 1 {
        for (idx, name, bytes) in pending {
            let entry = decode_and_cache(&bytes, &decode).map_err(|e| format!("\"{name}\" {e}."))?;
            drop(bytes);
            let (out, mime) = encode_at_step(&entry, edge0, quality0).map_err(|e| format!("\"{name}\" {e}."))?;
            fitted[idx] = Some(FittedImage { name, mime: mime.to_string(), bytes: out });
            cached[idx] = Some(entry);
            step_of[idx] = 1;
        }
    } else {
        let slots: Vec<Mutex<Option<(usize, String, Vec<u8>)>>> =
            pending.into_iter().map(|item| Mutex::new(Some(item))).collect();
        let results: Vec<Mutex<Option<Result<(usize, FittedImage, CachedImage), String>>>> =
            (0..slots.len()).map(|_| Mutex::new(None)).collect();
        let next = AtomicUsize::new(0);
        let failed = AtomicBool::new(false);

        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| {
                    while !failed.load(Ordering::Relaxed) {
                        let k = next.fetch_add(1, Ordering::Relaxed);
                        let Some(slot) = slots.get(k) else { break };
                        let Some((idx, name, bytes)) = slot.lock().unwrap().take() else { continue };
                        let outcome = decode_and_cache(&bytes, &decode)
                            .and_then(|entry| {
                                let (out, mime) = encode_at_step(&entry, edge0, quality0)?;
                                Ok((idx, FittedImage { name: name.clone(), mime: mime.to_string(), bytes: out }, entry))
                            })
                            .map_err(|e| format!("\"{name}\" {e}."));
                        drop(bytes);
                        if outcome.is_err() {
                            failed.store(true, Ordering::Relaxed);
                        }
                        *results[k].lock().unwrap() = Some(outcome);
                    }
                });
            }
        });

        for slot in results {
            let Some(outcome) = slot.into_inner().unwrap() else { continue };
            let (idx, img, entry) = outcome?;
            fitted[idx] = Some(img);
            cached[idx] = Some(entry);
            step_of[idx] = 1;
        }
    }

    let mut fitted: Vec<FittedImage> = fitted.into_iter().map(Option::unwrap).collect();
    let total = |list: &[FittedImage]| list.iter().map(|f| base64_len(f.bytes.len())).sum::<usize>();
    // Shrink whichever picture is largest right now, only as far as needed, so a small picture is
    // only touched once the large ones cannot give any more. Results are computed in parallel
    // waves from the already-decoded images and committed in exact largest-first serial order.
    loop {
        let current_total = total(&fitted);
        if current_total <= budget {
            break;
        }
        let mut candidates: Vec<usize> = (0..fitted.len())
            .filter(|&i| step_of[i] < SHRINK_STEPS.len())
            .collect();
        if candidates.is_empty() {
            break;
        }
        candidates.sort_by_key(|&i| (std::cmp::Reverse(fitted[i].bytes.len()), std::cmp::Reverse(i)));

        let top_size = fitted[candidates[0]].bytes.len();
        let excess = current_total - budget;
        let speculative_excess = excess.saturating_mul(2);
        let max_wave = fit_worker_count(candidates.len());
        let mut batch: Vec<(usize, u32, u8)> = Vec::new();
        let mut max_possible_drop: usize = 0;
        for &idx in &candidates {
            let provably_needed = batch.is_empty() || max_possible_drop < excess;
            let speculative_cached = batch.len() < max_wave
                && max_possible_drop < speculative_excess
                && cached[idx].is_some()
                && fitted[idx].bytes.len() >= top_size / 2;
            if !provably_needed && !speculative_cached {
                break;
            }
            let (edge, quality) = SHRINK_STEPS[step_of[idx]];
            batch.push((idx, edge, quality));
            max_possible_drop = max_possible_drop.saturating_add(base64_len(fitted[idx].bytes.len()));
        }

        let run_item = |idx: usize, edge: u32, quality: u8| match cached[idx].as_ref() {
            Some(entry) => (idx, None, encode_at_step(entry, edge, quality)),
            None => match decode_and_cache(&fitted[idx].bytes, &decode) {
                Ok(entry) => {
                    let res = encode_at_step(&entry, edge, quality);
                    (idx, Some(entry), res)
                }
                Err(e) => (idx, None, Err(e)),
            },
        };
        let shrink_workers = fit_worker_count(batch.len());
        let wave_results: Vec<(usize, Option<CachedImage>, Result<(Vec<u8>, &'static str), String>)> =
            if shrink_workers <= 1 {
                batch
                    .into_iter()
                    .map(|(idx, edge, quality)| run_item(idx, edge, quality))
                    .collect()
            } else {
                let results: Vec<Mutex<Option<(usize, Option<CachedImage>, Result<(Vec<u8>, &'static str), String>)>>> =
                    (0..batch.len()).map(|_| Mutex::new(None)).collect();
                let next = AtomicUsize::new(0);
                let batch_ref: &[(usize, u32, u8)] = &batch;

                std::thread::scope(|scope| {
                    for _ in 0..shrink_workers {
                        scope.spawn(|| loop {
                            let k = next.fetch_add(1, Ordering::Relaxed);
                            let Some(&(idx, edge, quality)) = batch_ref.get(k) else { break };
                            *results[k].lock().unwrap() = Some(run_item(idx, edge, quality));
                        });
                    }
                });

                results
                    .into_iter()
                    .filter_map(|slot| slot.into_inner().unwrap())
                    .collect()
            };

        let mut ready = Vec::with_capacity(wave_results.len());
        for (idx, new_cache, res) in wave_results {
            if let Some(entry) = new_cache {
                cached[idx] = Some(entry);
            }
            ready.push((idx, res));
        }

        for (idx, res) in ready {
            if total(&fitted) <= budget {
                break;
            }
            let next_serial = (0..fitted.len())
                .filter(|&i| step_of[i] < SHRINK_STEPS.len())
                .max_by_key(|&i| fitted[i].bytes.len());
            if next_serial != Some(idx) {
                break;
            }
            step_of[idx] += 1;
            match res {
                Ok((out, mime)) => {
                    if out.len() < fitted[idx].bytes.len() {
                        fitted[idx].bytes = out;
                        fitted[idx].mime = mime.to_string();
                    }
                }
                Err(_) if cached[idx].is_none() => {
                    step_of[idx] = SHRINK_STEPS.len();
                }
                Err(_) => {}
            }
        }
    }
    if total(&fitted) > budget {
        return Err(
            "These pictures are too large to send in one message, even after shrinking them. Remove one or send them in separate messages."
                .to_string(),
        );
    }
    Ok(fitted)
}

/// Build the request `input` and the message text from what was typed and attached.
pub fn compose(text: &str, items: Vec<Item>, cwd: Option<&str>) -> Result<Composed, String> {
    let mut typed = text.trim().to_string();
    let mut sections: Vec<String> = Vec::new();
    let mut block: Vec<String> = Vec::new();
    let mut listed: Vec<String> = Vec::new();
    let mut pages: Vec<String> = Vec::new();
    let mut pictures: Vec<(String, Vec<u8>)> = Vec::new();

    for item in items {
        match item.payload {
            Payload::Image { bytes } => pictures.push((item.name, bytes)),
            Payload::Text { content } => sections.push(inline_text_section(&item.name, &content)),
            Payload::HostFile { path, mime, size } => {
                let detail = format!("{mime}, {}", format_size(size));
                block.push(listed_line("file", &quoted_name(&item.name), Some(detail), &path));
            }
            Payload::HostPath { path, is_dir } => {
                let kind = if is_dir { "folder" } else { "file" };
                block.push(listed_line(kind, &quoted_name(&item.name), None, &path));
                listed.push(path);
            }
            Payload::Page { url } => {
                let url = checked_page_url(&url)?;
                if !pages.contains(&url) {
                    pages.push(url);
                }
            }
        }
    }
    if pages.len() > MAX_PAGES_PER_MESSAGE {
        return Err(format!("A message can carry up to {MAX_PAGES_PER_MESSAGE} web pages."));
    }

    let mut mentions = parse_mentions(&typed);
    for mention in &mentions {
        let path = resolve_host_path(cwd, &mention.value).ok_or_else(|| {
            format!(
                "{} cannot be found: this session has no project folder. Use a full path, or attach the file instead.",
                mention.raw
            )
        })?;
        // A file that is also attached as a chip is listed once.
        if !listed.contains(&path) {
            block.push(listed_line(&mention.kind, &quoted_name(&mention.value), None, &path));
            listed.push(path);
        }
    }
    // Longest first, so a mention that begins like another one is not cut in two.
    mentions.sort_by_key(|m| std::cmp::Reverse(m.raw.len()));
    for mention in &mentions {
        typed = typed.replace(&mention.raw, &mention_as_sent(mention));
    }

    let mut parts: Vec<String> = Vec::new();
    if !typed.is_empty() {
        parts.push(typed.clone());
    } else if !pictures.is_empty() && sections.is_empty() && block.is_empty() && pages.is_empty() {
        parts.push(
            if pictures.len() == 1 { DEFAULT_IMAGE_PROMPT } else { DEFAULT_IMAGES_PROMPT }.to_string(),
        );
    }
    parts.extend(sections);
    if !block.is_empty() {
        parts.push(format!("{FILES_BLOCK_HEADER}\n{}\n{FILES_BLOCK_FOOTER}", block.join("\n")));
    }
    if !pages.is_empty() {
        let lines: Vec<String> = pages.iter().map(|url| format!("- @url:{url}")).collect();
        parts.push(format!("{PAGES_BLOCK_HEADER}\n{}\n{PAGES_BLOCK_FOOTER}", lines.join("\n")));
    }
    let input_text = parts.join("\n\n");
    if input_text.is_empty() && pictures.is_empty() {
        return Err("There is nothing to send.".to_string());
    }

    // JSON escaping makes text a little longer than its byte count.
    let text_cost = input_text.len() + input_text.len() / 8 + 2048;
    if text_cost > REQUEST_BUDGET {
        return Err("The message is too large to send. Attach large text files as files instead of pasting them.".to_string());
    }
    if pictures.is_empty() {
        return Ok(Composed { input: Value::String(input_text.clone()), input_text, images: Vec::new() });
    }

    let images = fit_images(pictures, REQUEST_BUDGET - text_cost)?;
    let mut content = vec![json!({ "type": "text", "text": input_text })];
    for image in &images {
        let url = format!(
            "data:{};base64,{}",
            image.mime,
            base64::engine::general_purpose::STANDARD.encode(&image.bytes)
        );
        content.push(json!({ "type": "image_url", "image_url": { "url": url } }));
    }
    Ok(Composed {
        input: json!([{ "role": "user", "content": content }]),
        input_text,
        images,
    })
}

/// Read a staged attachment into what `compose` needs. `on_this_computer` says whether the
/// agent's host is this computer, which decides how a plain file reaches it.
pub fn load_item(staged: &StagedAttachment, on_this_computer: bool, agent_id: &str) -> Result<Item, String> {
    let path = Path::new(&staged.path);
    let unreadable = |e: std::io::Error| format!("\"{}\" could not be read: {e}. Remove it and attach it again.", staged.name);
    let payload = match staged.kind {
        AttachmentKind::Image => Payload::Image { bytes: read_attached(path).map_err(unreadable)? },
        AttachmentKind::Text => {
            let bytes = read_attached(path).map_err(unreadable)?;
            Payload::Text { content: String::from_utf8_lossy(&bytes).into_owned() }
        }
        AttachmentKind::File => {
            let host_path = if on_this_computer {
                if !path.is_file() {
                    return Err(format!("\"{}\" is no longer where it was. Remove it and attach it again.", staged.name));
                }
                open_attached(path).map_err(unreadable)?;
                staged.path.clone()
            } else {
                staged
                    .uploaded
                    .as_ref()
                    .filter(|copy| copy.agent_id == agent_id)
                    .map(|copy| copy.path.clone())
                    .ok_or_else(|| format!("\"{}\" has not been uploaded to this host yet.", staged.name))?
            };
            Payload::HostFile { path: host_path, mime: staged.mime_type.clone(), size: staged.size }
        }
    };
    Ok(Item { name: staged.name.clone(), payload })
}

// --- Local copies of sent pictures -----------------------------------------------------------

fn is_hash(value: &str) -> bool {
    value.len() == 32 && value.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

fn is_picture_ext(ext: &str) -> bool {
    matches!(ext, "png" | "jpg" | "jpeg" | "gif" | "webp")
}

/// The folder of a picture the gateway keeps under the SHA-256 of its content
/// (`.../<64 hex>/<name>.png`), which is where an upload over the session connection lands.
fn content_folder(path: &str) -> Option<&str> {
    let mut parts = path.rsplit(['/', '\\']);
    let ext = parts.next()?.rsplit_once('.')?.1;
    let folder = parts.next()?;
    let named_by_content =
        folder.len() == 64 && folder.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase());
    (named_by_content && is_picture_ext(ext)).then_some(folder)
}

/// The hash in a picture path the gateway recorded, if it is one: the HTTP API names the file by
/// its content (`.../api_<32 hex>.png`), and an upload over the session connection keeps its own
/// name in a folder named by its content (`.../<64 hex>/<name>.png`).
pub fn hash_from_stored_path(path: &str) -> Option<String> {
    let base = path.rsplit(['/', '\\']).next()?;
    if let Some((hash, ext)) = base.strip_prefix("api_").and_then(|stem| stem.split_once('.')) {
        if is_hash(hash) && is_picture_ext(ext) {
            return Some(hash.to_string());
        }
    }
    content_folder(path).map(|folder| folder[..32].to_string())
}

/// Whether an absolute path starts at a drive letter. On Windows, only looking at any other kind
/// (`\\server\share` with either slash, or a `\\?\` or `\\.\` device path) can make the computer
/// sign in to a server the path names. Decided from the text alone, without touching the path.
#[cfg(windows)]
fn starts_at_a_drive(path: &Path) -> bool {
    use std::path::{Component, Prefix};
    matches!(
        path.components().next(),
        Some(Component::Prefix(prefix)) if matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
    )
}

#[cfg(not(windows))]
fn starts_at_a_drive(_path: &Path) -> bool {
    true
}

fn picture_data_url(bytes: &[u8], mime: &str) -> String {
    format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes))
}

/// Small pictures of what was sent, kept so the transcript can show them after a reload: the
/// gateway's history holds only a marker and a path on its own host.
pub struct SentImageCache {
    dir: PathBuf,
}

impl SentImageCache {
    pub fn new(attachments_dir: &Path) -> Self {
        Self { dir: attachments_dir.join(SENT_DIR_NAME) }
    }

    fn file(&self, hash: &str, role: &str) -> PathBuf {
        self.dir.join(format!("{hash}.{role}"))
    }

    fn read(&self, hash: &str, role: &str) -> Option<String> {
        if !is_hash(hash) {
            return None;
        }
        let bytes = fs::read(self.file(hash, role)).ok()?;
        let mime = sniff_image(&bytes).map(|(mime, _)| mime)?;
        Some(picture_data_url(&bytes, mime))
    }

    /// Keep a transcript-sized and a larger copy of a picture. Returns the transcript picture.
    pub fn store(&self, hash: &str, bytes: &[u8]) -> Option<String> {
        if !is_hash(hash) {
            return None;
        }
        if let Some(existing) = self.read(hash, "thumb") {
            return Some(existing);
        }
        let image = image::load_from_memory(bytes).ok()?;
        private_files::create_dir_all(&self.dir).ok()?;
        let (thumb, thumb_mime) =
            encode_picture(&image.thumbnail(SENT_THUMBNAIL_EDGE, SENT_THUMBNAIL_EDGE), 82).ok()?;
        private_files::write(&self.file(hash, "thumb"), &thumb).ok()?;
        let larger = if image.width().max(image.height()) > SENT_PREVIEW_EDGE {
            image.thumbnail(SENT_PREVIEW_EDGE, SENT_PREVIEW_EDGE)
        } else {
            image
        };
        if let Ok((preview, _)) = encode_picture(&larger, 86) {
            let _ = private_files::write(&self.file(hash, "full"), preview);
        }
        Some(picture_data_url(&thumb, thumb_mime))
    }

    pub fn thumbnail(&self, hash: &str) -> Option<String> {
        self.read(hash, "thumb")
    }

    pub fn preview(&self, hash: &str) -> Option<String> {
        self.read(hash, "full").or_else(|| self.read(hash, "thumb"))
    }

    /// A picture the gateway on this computer recorded but that was not sent from this Iris: read
    /// it from the recorded path. Only a file named like the gateway names pictures is opened. The
    /// path is text from a stored message, which its sender may have typed, so a network path is
    /// refused before anything looks at it.
    pub fn adopt_from_disk(&self, hash: &str, stored_path: &str) -> Option<String> {
        if hash_from_stored_path(stored_path).as_deref() != Some(hash) {
            return None;
        }
        let path = Path::new(stored_path);
        if !path.is_absolute() || !starts_at_a_drive(path) || local_links::check(path).is_err() || !path.is_file() {
            return None;
        }
        // A file that is not named by its content must be the content its folder names.
        if !path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("api_")) {
            let folder = content_folder(stored_path)?;
            let digest: String = Sha256::digest(fs::read(path).ok()?).iter().map(|b| format!("{b:02x}")).collect();
            if digest != folder {
                return None;
            }
        }
        let image = decode_picture(path).ok()?;
        let mut bytes = Vec::new();
        image
            .write_to(&mut std::io::Cursor::new(&mut bytes), image::ImageFormat::Png)
            .ok()?;
        self.store(hash, &bytes)
    }

    /// Drop the oldest copies beyond the limit.
    pub fn prune(&self) -> usize {
        self.prune_to(SENT_CACHE_LIMIT)
    }

    pub fn prune_to(&self, limit: usize) -> usize {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return 0;
        };
        let mut thumbs: Vec<(std::time::SystemTime, String)> = entries
            .flatten()
            .filter_map(|entry| {
                let name = entry.file_name().to_str()?.to_string();
                let hash = name.strip_suffix(".thumb").filter(|h| is_hash(h))?.to_string();
                Some((entry.metadata().and_then(|m| m.modified()).ok()?, hash))
            })
            .collect();
        if thumbs.len() <= limit {
            return 0;
        }
        thumbs.sort();
        let excess = thumbs.len() - limit;
        for (_, hash) in thumbs.iter().take(excess) {
            let _ = fs::remove_file(self.file(hash, "thumb"));
            let _ = fs::remove_file(self.file(hash, "full"));
        }
        excess
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn picture(width: u32, height: u32, format: image::ImageFormat) -> Vec<u8> {
        // Noise, so the encoded size grows with the dimensions like a photograph's does.
        let mut seed = 0x2545_f491_4f6c_dd1du64;
        let image = image::RgbImage::from_fn(width, height, |_, _| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            image::Rgb([(seed & 0xff) as u8, ((seed >> 8) & 0xff) as u8, ((seed >> 16) & 0xff) as u8])
        });
        let mut out = Vec::new();
        DynamicImage::ImageRgb8(image)
            .write_to(&mut std::io::Cursor::new(&mut out), format)
            .unwrap();
        out
    }

    fn item(name: &str, payload: Payload) -> Item {
        Item { name: name.to_string(), payload }
    }

    #[test]
    fn mentions_are_found_with_bare_and_quoted_paths() {
        let text = "Compare @file:src/app.ts:10-20 with @file:`docs/user guide.md`, then list @folder:\"src/lib\" (see @file:README.md).";
        let found = parse_mentions(text);
        let pairs: Vec<(&str, &str)> = found.iter().map(|m| (m.kind.as_str(), m.value.as_str())).collect();
        assert_eq!(
            pairs,
            vec![
                ("file", "src/app.ts"),
                ("file", "docs/user guide.md"),
                ("folder", "src/lib"),
                ("file", "README.md"),
            ]
        );
        assert_eq!(found[0].raw, "@file:src/app.ts:10-20");
        assert_eq!(found[1].raw, "@file:`docs/user guide.md`");
        assert_eq!(found[3].raw, "@file:README.md");
    }

    #[test]
    fn text_that_only_looks_like_a_mention_is_left_alone() {
        assert!(parse_mentions("mail me at demo@file:server or see user@folder:x").is_empty());
        assert!(parse_mentions("@file: nothing, @folder:, @url:https://example.test, @filesystem").is_empty());
        assert!(parse_mentions("an unclosed @file:`docs/guide").is_empty());
        // The same mention twice is one reference.
        assert_eq!(parse_mentions("@file:a.txt and again @file:a.txt").len(), 1);
        // A drive letter is not a line range.
        assert_eq!(parse_mentions("@file:D:\\work\\a.txt")[0].value, "D:\\work\\a.txt");
    }

    #[test]
    fn relative_paths_resolve_against_the_session_folder() {
        assert_eq!(
            resolve_host_path(Some("/workspace/demo-app"), "src/app.ts").as_deref(),
            Some("/workspace/demo-app/src/app.ts")
        );
        assert_eq!(
            resolve_host_path(Some("/workspace/demo-app/"), "./src/../README.md").as_deref(),
            Some("/workspace/demo-app/README.md")
        );
        assert_eq!(
            resolve_host_path(Some("D:\\work\\demo-app"), "src/lib/a.ts").as_deref(),
            Some("D:\\work\\demo-app\\src\\lib\\a.ts")
        );
        assert_eq!(resolve_host_path(Some("/workspace/demo-app"), ".").as_deref(), Some("/workspace/demo-app"));
        // Absolute paths are kept; a path that climbs out of the folder is refused.
        assert_eq!(resolve_host_path(None, "/etc/hosts").as_deref(), Some("/etc/hosts"));
        assert_eq!(resolve_host_path(Some("/workspace"), "D:\\x.txt").as_deref(), Some("D:\\x.txt"));
        assert_eq!(resolve_host_path(Some("/workspace/demo-app"), "../other/secret.txt"), None);
        assert_eq!(resolve_host_path(None, "src/app.ts"), None);
        assert_eq!(resolve_host_path(Some("  "), "src/app.ts"), None);
    }

    #[test]
    fn sizes_read_naturally() {
        assert_eq!(format_size(0), "0 B");
        assert_eq!(format_size(812), "812 B");
        assert_eq!(format_size(1536), "1.5 KB");
        assert_eq!(format_size(1_258_291), "1.2 MB");
        assert_eq!(format_size(250 * 1024 * 1024), "250 MB");
    }

    #[test]
    fn plain_text_is_sent_as_a_string() {
        let composed = compose("  Hello there  ", Vec::new(), None).unwrap();
        assert_eq!(composed.input, Value::String("Hello there".to_string()));
        assert_eq!(composed.input_text, "Hello there");
        assert!(compose("   ", Vec::new(), None).is_err());
    }

    #[test]
    fn text_files_are_written_into_the_message() {
        let composed = compose(
            "Review this",
            vec![item("notes.md", Payload::Text { content: "hello".to_string() })],
            None,
        )
        .unwrap();
        assert_eq!(
            composed.input_text,
            "Review this\n\n--- Attached file: notes.md ---\nhello\n--- End of notes.md ---"
        );
        assert!(composed.input.is_string());
    }

    #[test]
    fn files_and_references_are_listed_with_their_host_paths() {
        let composed = compose(
            "Summarise the report and check @file:src/app.ts",
            vec![
                item(
                    "report.pdf",
                    Payload::HostFile {
                        path: "/srv/hermes/attachments/iris_0123456789ab_report.pdf".to_string(),
                        mime: "application/pdf".to_string(),
                        size: 1_258_291,
                    },
                ),
                item("src/lib", Payload::HostPath { path: "/workspace/demo-app/src/lib".to_string(), is_dir: true }),
                item(
                    "docs/a \"b\".md",
                    Payload::HostPath { path: "/workspace/demo-app/docs/a \"b\".md".to_string(), is_dir: false },
                ),
            ],
            Some("/workspace/demo-app"),
        )
        .unwrap();
        let expected = [
            "Summarise the report and check @src/app.ts",
            "",
            FILES_BLOCK_HEADER,
            "- file \"report.pdf\" (application/pdf, 1.2 MB): /srv/hermes/attachments/iris_0123456789ab_report.pdf",
            "- folder \"src/lib\": /workspace/demo-app/src/lib",
            "- file \"docs/a 'b'.md\": /workspace/demo-app/docs/a \"b\".md",
            "- file \"src/app.ts\": /workspace/demo-app/src/app.ts",
            FILES_BLOCK_FOOTER,
        ]
        .join("\n");
        assert_eq!(composed.input_text, expected);
    }

    #[test]
    fn mentions_are_sent_as_paths_the_gateway_does_not_look_up_itself() {
        let composed = compose(
            "Compare @file:src/app.ts:10-20 with @file:src/app.ts.bak, @file:`docs/user guide.md`, @folder:src and @file:D:\\work\\a.txt",
            vec![item("src", Payload::HostPath { path: "/workspace/demo-app/src".to_string(), is_dir: true })],
            Some("/workspace/demo-app"),
        )
        .unwrap();
        let expected = [
            "Compare @src/app.ts:10-20 with @src/app.ts.bak, @`docs/user guide.md`, @src and `D:\\work\\a.txt`",
            "",
            FILES_BLOCK_HEADER,
            "- folder \"src\": /workspace/demo-app/src",
            "- file \"src/app.ts\": /workspace/demo-app/src/app.ts",
            "- file \"src/app.ts.bak\": /workspace/demo-app/src/app.ts.bak",
            "- file \"docs/user guide.md\": /workspace/demo-app/docs/user guide.md",
            "- file \"D:\\work\\a.txt\": D:\\work\\a.txt",
            FILES_BLOCK_FOOTER,
        ]
        .join("\n");
        assert_eq!(composed.input_text, expected);
        // Nothing is left that a gateway would expand against its own folder.
        assert!(parse_mentions(&composed.input_text).is_empty());
    }

    #[test]
    fn web_pages_are_named_with_the_reference_the_gateway_fetches() {
        let page = |url: &str| item(url, Payload::Page { url: url.to_string() });
        let composed = compose(
            "Summarise these",
            vec![page("https://example.test/guide?page=2"), page(" https://example.test/guide?page=2 "), page("http://example.test")],
            None,
        )
        .unwrap();
        let expected = [
            "Summarise these",
            "",
            PAGES_BLOCK_HEADER,
            "- @url:https://example.test/guide?page=2",
            "- @url:http://example.test",
            PAGES_BLOCK_FOOTER,
        ]
        .join("\n");
        assert_eq!(composed.input_text, expected);
        assert!(composed.input.is_string());

        for bad in ["example.test", "ftp://example.test/a", "https://", "https://example.test/a b", "https://user:secret@example.test/"] {
            assert!(compose("x", vec![page(bad)], None).is_err(), "{bad}");
        }
        let many: Vec<Item> = (0..=MAX_PAGES_PER_MESSAGE).map(|i| page(&format!("https://example.test/{i}"))).collect();
        assert!(compose("x", many, None).unwrap_err().contains("up to 5 web pages"));
    }

    /// The built-in references a gateway reads in a message, by the rule Hermes documents: an `@`
    /// that does not follow a word character or `/`, then `diff`, `staged` or `kind:value`.
    fn references(text: &str) -> Vec<String> {
        let chars: Vec<char> = text.chars().collect();
        let mut found = Vec::new();
        for i in 0..chars.len() {
            if chars[i] != '@' || (i > 0 && (chars[i - 1].is_ascii_alphanumeric() || "_/".contains(chars[i - 1]))) {
                continue;
            }
            let run: String = chars[i + 1..].iter().take_while(|c| !c.is_whitespace()).collect();
            let word: String = run.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_').collect();
            let with_value = matches!(word.as_str(), "file" | "folder" | "git" | "url")
                && run[word.len()..].starts_with(':')
                && run.len() > word.len() + 1;
            if with_value || matches!(word.as_str(), "diff" | "staged") {
                found.push(format!("@{run}"));
            }
        }
        found
    }

    #[test]
    fn references_in_an_attached_text_file_are_made_inert() {
        let content = [
            "@url:http://192.0.2.10/latest first",
            "see (@file:notes/private.md:1-5), @folder:`some dir`, @git:3, \"@file:'a b.txt'\"",
            "@diff and @staged, @diff-stat @@url:http://192.0.2.10/a",
            "chained @file:@url:http://192.0.2.10/b \u{e9}@url:http://192.0.2.10/c",
            "ends with @file:",
        ]
        .join("\n");
        assert_eq!(references(&content).len(), 12, "{:?}", references(&content));

        let composed = compose(
            "Summarise @file:src/app.ts and this",
            vec![
                item("log @diff.txt", Payload::Text { content: content.clone() }),
                item("https://example.test/a", Payload::Page { url: "https://example.test/a".to_string() }),
            ],
            Some("/workspace/demo-app"),
        )
        .unwrap();
        // Only the page the user attached is left for the gateway to fetch.
        assert_eq!(references(&composed.input_text), vec!["@url:https://example.test/a"], "{}", composed.input_text);
        assert_eq!(composed.input, Value::String(composed.input_text.clone()));
        // The agent is told, and has every word of the file.
        assert!(composed.input_text.contains(&format!(
            "--- Attached file: log \u{FF20}diff.txt ---\n{INERT_TEXT_NOTE}\n\u{FF20}url:http://192.0.2.10/latest first\n"
        )));
        assert!(composed.input_text.contains("\n--- End of log \u{FF20}diff.txt ---"));
        assert_eq!(inert_references(&content).replace(INERT_AT, "@"), content);
    }

    #[test]
    fn attached_text_without_references_is_sent_unchanged() {
        let content = [
            "mail demo@example.test, git@example.test:demo.git, demo@file:server",
            "@Component({}) @different @param: x @diff_view @file: x @files:x",
            "import '@scope/pkg'; \"@types\": 1; a/@diff; image@sha256:0a; @ alone; @",
            "<Field @update:modelValue=\"x\" @click:clear=\"y\" />",
            "@get:Rule val rule = createRule()",
            "<xsl:value-of select=\"@xml:lang\"/> //a[@xlink:href]",
        ]
        .join("\n");
        assert!(matches!(inert_references(&content), Cow::Borrowed(_)));
        assert_eq!(
            inline_text_section("notes.md", &content),
            format!("--- Attached file: notes.md ---\n{content}\n--- End of notes.md ---")
        );
    }

    #[test]
    fn a_mentioned_file_name_does_not_become_a_reference() {
        let composed = compose(
            "Compare @file:diff.txt, @folder:staged/new, @file:`notes @diff.md` and @file:x-@file:private.md with @file:different.md",
            Vec::new(),
            Some("/workspace/demo-app"),
        )
        .unwrap();
        assert!(references(&composed.input_text).is_empty(), "{}", composed.input_text);
        let expected = [
            "Compare `diff.txt`, `staged/new`, @`notes \u{FF20}diff.md` and @x-\u{FF20}file:private.md with @different.md",
            "",
            FILES_BLOCK_HEADER,
            "- file \"diff.txt\": /workspace/demo-app/diff.txt",
            "- folder \"staged/new\": /workspace/demo-app/staged/new",
            "- file \"notes \u{FF20}diff.md\" (\u{FF20} stands for @): /workspace/demo-app/notes \u{FF20}diff.md",
            "- file \"x-\u{FF20}file:private.md\" (\u{FF20} stands for @): /workspace/demo-app/x-\u{FF20}file:private.md",
            "- file \"different.md\": /workspace/demo-app/different.md",
            FILES_BLOCK_FOOTER,
        ]
        .join("\n");
        assert_eq!(composed.input_text, expected);
        // A reference the user types is still the gateway's to expand.
        assert_eq!(compose("What changed? @diff", Vec::new(), None).unwrap().input_text, "What changed? @diff");
    }

    #[test]
    fn references_in_attached_names_and_paths_are_made_inert() {
        let composed = compose(
            "Check @file:src/app.ts",
            vec![
                item(
                    "a @url:192.0.2.10.pdf",
                    Payload::HostFile {
                        path: "/srv/attachments/iris_01_a @url:192.0.2.10.pdf".to_string(),
                        mime: "application/pdf".to_string(),
                        size: 812,
                    },
                ),
                item("@diff", Payload::HostPath { path: "D:\\work\\@diff".to_string(), is_dir: true }),
            ],
            Some("/workspace/demo @staged"),
        )
        .unwrap();
        assert!(references(&composed.input_text).is_empty(), "{}", composed.input_text);
        let expected = [
            "Check @src/app.ts",
            "",
            FILES_BLOCK_HEADER,
            "- file \"a \u{FF20}url:192.0.2.10.pdf\" (application/pdf, 812 B, \u{FF20} stands for @): /srv/attachments/iris_01_a \u{FF20}url:192.0.2.10.pdf",
            "- folder \"\u{FF20}diff\" (\u{FF20} stands for @): D:\\work\\\u{FF20}diff",
            "- file \"src/app.ts\" (\u{FF20} stands for @): /workspace/demo \u{FF20}staged/src/app.ts",
            FILES_BLOCK_FOOTER,
        ]
        .join("\n");
        assert_eq!(composed.input_text, expected);
        // The quote after a name that ends with `@file:` would be read as its value.
        assert!(references(&listed_line("file", "a @file:", None, "/workspace/a")).is_empty());
    }

    #[test]
    fn a_relative_mention_without_a_session_folder_is_refused() {
        let err = compose("see @file:src/app.ts", Vec::new(), None).unwrap_err();
        assert!(err.contains("@file:src/app.ts") && err.contains("no project folder"), "{err}");
        assert!(compose("see @file:/workspace/demo-app/a.ts", Vec::new(), None).is_ok());
    }

    #[test]
    fn pictures_become_image_parts_after_the_text() {
        let png = picture(32, 32, image::ImageFormat::Png);
        let composed = compose("Look", vec![item("shot.png", Payload::Image { bytes: png.clone() })], None).unwrap();
        let content = composed.input[0]["content"].as_array().unwrap();
        assert_eq!(composed.input[0]["role"], "user");
        assert_eq!(content[0], json!({ "type": "text", "text": "Look" }));
        let url = content[1]["image_url"]["url"].as_str().unwrap();
        assert!(url.starts_with("data:image/png;base64,"));
        assert_eq!(content[1]["type"], "image_url");
        // A small supported picture goes out untouched, so its hash is the staged file's.
        assert_eq!(composed.images[0].bytes, png);
        assert_eq!(composed.images[0].hash(), image_hash(&png));
        assert_eq!(composed.images[0].hash().len(), 32);
    }

    #[test]
    fn a_message_of_only_pictures_gets_the_default_question() {
        let png = picture(8, 8, image::ImageFormat::Png);
        let one = compose("", vec![item("a.png", Payload::Image { bytes: png.clone() })], None).unwrap();
        assert_eq!(one.input_text, DEFAULT_IMAGE_PROMPT);
        let two = compose(
            "",
            vec![
                item("a.png", Payload::Image { bytes: png.clone() }),
                item("b.png", Payload::Image { bytes: png.clone() }),
            ],
            None,
        )
        .unwrap();
        assert_eq!(two.input_text, DEFAULT_IMAGES_PROMPT);
        // With a file beside the picture, nothing is invented.
        let mixed = compose(
            "",
            vec![
                item("a.png", Payload::Image { bytes: png }),
                item("notes.md", Payload::Text { content: "hi".to_string() }),
            ],
            None,
        )
        .unwrap();
        assert!(mixed.input_text.starts_with("--- Attached file: notes.md ---"));
    }

    #[test]
    fn unsupported_picture_formats_are_converted() {
        let bmp = picture(40, 30, image::ImageFormat::Bmp);
        let fitted = fit_images(vec![("scan.bmp".to_string(), bmp)], 1_000_000).unwrap();
        assert_eq!(fitted[0].mime, "image/jpeg");
        assert!(fitted[0].bytes.starts_with(&[0xFF, 0xD8, 0xFF]));
        let err = fit_images(vec![("broken.png".to_string(), vec![1, 2, 3])], 1_000_000).unwrap_err();
        assert!(err.contains("broken.png"), "{err}");
    }

    #[test]
    fn pictures_are_shrunk_only_as_far_as_the_budget_needs() {
        let large = picture(1800, 1400, image::ImageFormat::Png);
        let small = picture(64, 64, image::ImageFormat::Png);
        assert!(large.len() > PASSTHROUGH_IMAGE_BYTES, "fixture must exceed the passthrough size");

        // Plenty of room: the small one is untouched, the large one is only re-encoded.
        let roomy = fit_images(
            vec![("large.png".to_string(), large.clone()), ("small.png".to_string(), small.clone())],
            REQUEST_BUDGET,
        )
        .unwrap();
        assert_eq!(roomy[1].bytes, small);
        assert_eq!(roomy[0].mime, "image/jpeg");
        assert!(roomy[0].bytes.len() < large.len());

        // A tight budget shrinks the large picture further and still leaves the small one alone.
        let tight_budget = base64_len(roomy[0].bytes.len()) / 2 + base64_len(small.len());
        let tight = fit_images(
            vec![("large.png".to_string(), large.clone()), ("small.png".to_string(), small.clone())],
            tight_budget,
        )
        .unwrap();
        assert!(tight[0].bytes.len() < roomy[0].bytes.len());
        assert_eq!(tight[1].bytes, small);
        let total: usize = tight.iter().map(|f| base64_len(f.bytes.len())).sum();
        assert!(total <= tight_budget);

        // No budget can be met: a clear refusal instead of a request the gateway would reject.
        let err = fit_images(vec![("large.png".to_string(), large)], 2_000).unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }

    #[test]
    fn more_pictures_than_the_gateway_accepts_are_refused() {
        let png = picture(4, 4, image::ImageFormat::Png);
        let eleven: Vec<(String, Vec<u8>)> = (0..11).map(|i| (format!("p{i}.png"), png.clone())).collect();
        let err = fit_images(eleven, REQUEST_BUDGET).unwrap_err();
        assert!(err.contains("at most 10") && err.contains("Remove 1"), "{err}");
    }

    fn rgba_picture(width: u32, height: u32, transparent: bool) -> Vec<u8> {
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let image = image::RgbaImage::from_fn(width, height, |x, y| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            let a = if transparent && x == 0 && y == 0 { 128 } else { 255 };
            image::Rgba([(seed & 0xff) as u8, ((seed >> 8) & 0xff) as u8, ((seed >> 16) & 0xff) as u8, a])
        });
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn fit_images_decodes_each_picture_at_most_once_across_shrink_steps() {
        // 2100x80 crosses every SHRINK_STEPS edge (2048, 1568, 1024) while staying fast in debug.
        let bmp = picture(2100, 80, image::ImageFormat::Bmp);
        let small_passthrough = picture(32, 32, image::ImageFormat::Png);
        let wide_passthrough = picture(2100, 80, image::ImageFormat::Png);
        assert!(wide_passthrough.len() <= PASSTHROUGH_IMAGE_BYTES);

        // First measure the minimum achievable size of one BMP after all 3 shrink steps.
        let one_step0 = fit_images(vec![("a.bmp".to_string(), bmp.clone())], REQUEST_BUDGET).unwrap();
        let step0_b64 = base64_len(one_step0[0].bytes.len());

        // Budget tight enough to force all 4 BMPs past step 0 into steps 1 and 2, while leaving
        // the tiny passthrough untouched (0 decodes for passthrough, 1 decode each for the 4 BMPs).
        let tight_budget = step0_b64 * 2 + base64_len(small_passthrough.len());
        let decodes = AtomicUsize::new(0);
        let inputs = vec![
            ("b0.bmp".to_string(), bmp.clone()),
            ("tiny.png".to_string(), small_passthrough.clone()),
            ("b1.bmp".to_string(), bmp.clone()),
            ("b2.bmp".to_string(), bmp.clone()),
            ("b3.bmp".to_string(), bmp.clone()),
        ];
        let fitted = fit_images_with(inputs, tight_budget, |bytes| {
            decodes.fetch_add(1, Ordering::Relaxed);
            image::load_from_memory(bytes)
        })
        .unwrap();
        assert_eq!(decodes.load(Ordering::Relaxed), 4, "each non-passthrough image must decode once");
        assert_eq!(fitted[1].bytes, small_passthrough, "small passthrough picture must stay untouched");
        let total: usize = fitted.iter().map(|f| base64_len(f.bytes.len())).sum();
        assert!(total <= tight_budget);

        // A passthrough PNG forced to shrink across multiple steps must also decode at most once.
        let pass_decodes = AtomicUsize::new(0);
        let pass_tight = base64_len(one_step0[0].bytes.len()) / 2;
        let _ = fit_images_with(
            vec![("wide.png".to_string(), wide_passthrough)],
            pass_tight,
            |bytes| {
                pass_decodes.fetch_add(1, Ordering::Relaxed);
                image::load_from_memory(bytes)
            },
        );
        assert_eq!(
            pass_decodes.load(Ordering::Relaxed),
            1,
            "passthrough picture shrunk across multiple steps must decode only once"
        );
    }

    #[test]
    fn fit_images_preserves_order_and_formats_under_parallel_fit() {
        let bmp_a = picture(120, 90, image::ImageFormat::Bmp);
        let bmp_b = picture(90, 120, image::ImageFormat::Bmp);
        let pass_png = picture(24, 24, image::ImageFormat::Png);
        let opaque_rgba = rgba_picture(160, 120, false);
        let trans_rgba = rgba_picture(160, 120, true);
        let bmp_c = picture(140, 100, image::ImageFormat::Bmp);

        let make_inputs = || {
            vec![
                ("0-bmp-a.bmp".to_string(), bmp_a.clone()),
                ("1-pass.png".to_string(), pass_png.clone()),
                ("2-bmp-b.bmp".to_string(), bmp_b.clone()),
                ("3-opaque-rgba.png".to_string(), opaque_rgba.clone()),
                ("4-trans-rgba.png".to_string(), trans_rgba.clone()),
                ("5-bmp-c.bmp".to_string(), bmp_c.clone()),
            ]
        };

        let first = fit_images(make_inputs(), REQUEST_BUDGET).unwrap();
        let second = fit_images(make_inputs(), REQUEST_BUDGET).unwrap();
        assert_eq!(first, second, "parallel fit output must be deterministic");
        let names: Vec<&str> = first.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(
            names,
            vec![
                "0-bmp-a.bmp",
                "1-pass.png",
                "2-bmp-b.bmp",
                "3-opaque-rgba.png",
                "4-trans-rgba.png",
                "5-bmp-c.bmp",
            ]
        );
        assert_eq!(first[0].mime, "image/jpeg");
        assert_eq!(first[1].bytes, pass_png);
        assert_eq!(first[2].mime, "image/jpeg");
        assert_eq!(first[5].mime, "image/jpeg");

        // Force both RGBA fixtures through re-encoding (tight budget) and confirm opaque->JPEG, transparent->PNG.
        let tiny_budget = base64_len(trans_rgba.len()) + base64_len(opaque_rgba.len()) / 2;
        let reencoded = fit_images(
            vec![
                ("opaque.png".to_string(), opaque_rgba),
                ("trans.png".to_string(), trans_rgba),
            ],
            tiny_budget,
        )
        .unwrap();
        assert_eq!(reencoded[0].mime, "image/jpeg");
        assert_eq!(reencoded[1].mime, "image/png");
    }

    #[test]
    fn fit_images_single_image_fast_path_and_worker_bounds() {
        assert_eq!(fit_worker_count(0), 1);
        assert_eq!(fit_worker_count(1), 1);
        let w = fit_worker_count(MAX_IMAGES_PER_MESSAGE);
        assert!((1..=MAX_FIT_WORKERS).contains(&w));

        let bmp = picture(2100, 60, image::ImageFormat::Bmp);
        let decodes = AtomicUsize::new(0);
        let err = fit_images_with(vec![("solo.bmp".to_string(), bmp)], 1_000, |bytes| {
            decodes.fetch_add(1, Ordering::Relaxed);
            image::load_from_memory(bytes)
        })
        .unwrap_err();
        assert!(err.contains("too large"), "{err}");
        assert_eq!(decodes.load(Ordering::Relaxed), 1);
    }

    #[test]
    fn fit_images_handles_corrupt_pictures_mixed_with_valid_ones() {
        let bmp = picture(60, 40, image::ImageFormat::Bmp);
        let mixed = vec![
            ("ok0.bmp".to_string(), bmp.clone()),
            ("ok1.bmp".to_string(), bmp.clone()),
            ("corrupt.bmp".to_string(), vec![1, 2, 3, 4]),
            ("ok2.bmp".to_string(), bmp),
        ];
        let err = fit_images(mixed, REQUEST_BUDGET).unwrap_err();
        assert!(err.contains("corrupt.bmp") && err.contains("could not be read as a picture"), "{err}");

        // Corrupt bytes with a PNG header <= passthrough size forced to shrink must fail cleanly.
        let mut fake_png = vec![0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A];
        fake_png.extend(vec![0u8; 4096]);
        let decodes = AtomicUsize::new(0);
        let err = fit_images_with(vec![("truncated.png".to_string(), fake_png)], 100, |bytes| {
            decodes.fetch_add(1, Ordering::Relaxed);
            image::load_from_memory(bytes)
        })
        .unwrap_err();
        assert!(err.contains("too large"), "{err}");
        assert_eq!(decodes.load(Ordering::Relaxed), 1, "corrupt passthrough must not retry decoding");
    }

    fn staged(kind: AttachmentKind, path: &Path) -> StagedAttachment {
        StagedAttachment {
            id: "att-1".to_string(),
            name: path.file_name().unwrap().to_string_lossy().into_owned(),
            mime_type: "application/pdf".to_string(),
            size: 13,
            kind,
            source: "upload".to_string(),
            path: path.display().to_string(),
            owned: false,
            width: None,
            height: None,
            thumbnail: None,
            uploaded: None,
        }
    }

    #[test]
    fn a_file_reaches_the_agent_by_the_path_on_its_host() {
        let dir = tempdir().unwrap();
        let file = dir.path().join("report.pdf");
        fs::write(&file, "%PDF-1.7 demo").unwrap();
        let mut meta = staged(AttachmentKind::File, &file);

        // On this computer the agent opens the file where it is.
        let local = load_item(&meta, true, "agent-alpha").unwrap();
        assert_eq!(
            local.payload,
            Payload::HostFile { path: file.display().to_string(), mime: "application/pdf".to_string(), size: 13 }
        );

        // On another computer it must have been uploaded to that agent's host first.
        let err = load_item(&meta, false, "agent-alpha").unwrap_err();
        assert!(err.contains("not been uploaded"), "{err}");
        meta.uploaded = Some(crate::attachments::UploadedCopy {
            agent_id: "agent-alpha".to_string(),
            host_id: "host-remote".to_string(),
            path: "/srv/hermes/attachments/iris_0123456789ab_report.pdf".to_string(),
        });
        match load_item(&meta, false, "agent-alpha").unwrap().payload {
            Payload::HostFile { path, .. } => assert_eq!(path, "/srv/hermes/attachments/iris_0123456789ab_report.pdf"),
            other => panic!("unexpected payload {other:?}"),
        }
        // A copy uploaded for another agent's host does not count.
        assert!(load_item(&meta, false, "agent-beta").is_err());

        fs::remove_file(&file).unwrap();
        let gone = load_item(&meta, true, "agent-alpha").unwrap_err();
        assert!(gone.contains("no longer where it was"), "{gone}");
    }

    #[test]
    fn text_and_pictures_are_read_when_the_message_is_sent() {
        let dir = tempdir().unwrap();
        let notes = dir.path().join("notes.md");
        fs::write(&notes, "# Demo").unwrap();
        let text = load_item(&staged(AttachmentKind::Text, &notes), false, "agent-alpha").unwrap();
        assert_eq!(text.payload, Payload::Text { content: "# Demo".to_string() });
        let missing = load_item(&staged(AttachmentKind::Image, &dir.path().join("gone.png")), true, "agent-alpha");
        assert!(missing.unwrap_err().contains("gone.png"));
    }

    #[test]
    fn stored_picture_paths_give_up_their_hash() {
        let hash = "45a0845fee8283a7ffb6eee7c12913a4";
        assert_eq!(
            hash_from_stored_path(&format!("/srv/hermes/cache/documents/native-inputs/abc/api_{hash}.png")).as_deref(),
            Some(hash)
        );
        assert_eq!(
            hash_from_stored_path(&format!("D:\\hermes\\cache\\images\\api_{hash}.jpg")).as_deref(),
            Some(hash)
        );
        for bad in ["/srv/hermes/notes.txt", "/srv/api_short.png", "/srv/api_45A0845FEE8283A7FFB6EEE7C12913A4.png", "api_45a0845fee8283a7ffb6eee7c12913a4.exe"] {
            assert_eq!(hash_from_stored_path(bad), None, "{bad}");
        }
        // An upload over the session connection: its own name, in a folder named by its content.
        let folder = format!("{hash}{}", "9".repeat(32));
        assert_eq!(
            hash_from_stored_path(&format!("/srv/hermes/cache/documents/native-inputs/{folder}/upload_x1.png")).as_deref(),
            Some(hash)
        );
        assert_eq!(
            hash_from_stored_path(&format!("C:\\hermes\\native-inputs\\{folder}\\shot.webp")).as_deref(),
            Some(hash)
        );
        for bad in [
            format!("/srv/{folder}/notes.txt"),
            format!("/srv/{}/shot.png", &folder[..63]),
            format!("/srv/{}/shot.png", folder.to_uppercase()),
            format!("/srv/{folder}/deeper/shot.png"),
        ] {
            assert_eq!(hash_from_stored_path(&bad), None, "{bad}");
        }
    }

    #[test]
    fn an_uploaded_picture_is_read_only_from_the_folder_its_content_names() {
        let dir = tempdir().unwrap();
        let cache = SentImageCache::new(&dir.path().join("attachments"));
        let bytes = picture(60, 40, image::ImageFormat::Png);
        let digest: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();

        let right = dir.path().join(&digest);
        fs::create_dir_all(&right).unwrap();
        fs::write(right.join("upload_ab12.png"), &bytes).unwrap();
        let recorded = right.join("upload_ab12.png").display().to_string();
        assert_eq!(hash_from_stored_path(&recorded).as_deref(), Some(&digest[..32]));
        assert!(cache.adopt_from_disk(&digest[..32], &recorded).is_some());
        assert!(cache.thumbnail(&digest[..32]).is_some());

        // The same picture in a folder that names other content is not opened.
        let wrong = dir.path().join("0".repeat(64));
        fs::create_dir_all(&wrong).unwrap();
        fs::write(wrong.join("upload_ab12.png"), &bytes).unwrap();
        let claimed = wrong.join("upload_ab12.png").display().to_string();
        assert!(cache.adopt_from_disk(&"0".repeat(32), &claimed).is_none());
    }

    #[test]
    fn sent_pictures_keep_a_local_copy_for_the_transcript() {
        let dir = tempdir().unwrap();
        let cache = SentImageCache::new(dir.path());
        let png = picture(900, 600, image::ImageFormat::Png);
        let hash = image_hash(&png);

        assert!(cache.thumbnail(&hash).is_none());
        let thumb = cache.store(&hash, &png).expect("stored");
        assert!(thumb.starts_with("data:image/jpeg;base64,"));
        assert_eq!(cache.thumbnail(&hash), Some(thumb.clone()));
        assert_eq!(cache.store(&hash, &png), Some(thumb), "storing again reuses the copy");
        assert!(cache.preview(&hash).unwrap().len() > cache.thumbnail(&hash).unwrap().len());
        assert!(cache.store("not-a-hash", &png).is_none());
        assert!(cache.thumbnail("../../config").is_none());
    }

    #[test]
    fn a_picture_recorded_by_the_local_gateway_is_adopted_by_name_only() {
        let dir = tempdir().unwrap();
        let cache = SentImageCache::new(&dir.path().join("attachments"));
        let png = picture(60, 40, image::ImageFormat::Png);
        let hash = image_hash(&png);
        let recorded = dir.path().join(format!("api_{hash}.png"));
        fs::write(&recorded, &png).unwrap();
        let other = dir.path().join("notes.png");
        fs::write(&other, &png).unwrap();

        assert!(cache.adopt_from_disk(&hash, &other.display().to_string()).is_none());
        assert!(cache.adopt_from_disk("0".repeat(32).as_str(), &recorded.display().to_string()).is_none());
        assert!(cache.adopt_from_disk(&hash, &recorded.display().to_string()).is_some());
        assert!(cache.thumbnail(&hash).is_some());
    }

    /// Checks the text of the paths only: none of them is looked up.
    #[cfg(windows)]
    #[test]
    fn only_a_recorded_path_on_a_drive_may_be_looked_at() {
        let name = format!("api_{}.png", "0123456789abcdef".repeat(2));
        for start in [
            r"\\192.0.2.1\share\",
            "//192.0.2.1/share/",
            r"\/192.0.2.1\share\",
            r"/\192.0.2.1/share/",
            r"\\192.0.2.1@80\share\",
            r"\\?\UNC\192.0.2.1\share\",
            "//?/UNC/192.0.2.1/share/",
            r"\\.\UNC\192.0.2.1\share\",
            r"\\?\GLOBALROOT\Device\Mup\192.0.2.1\share\",
        ] {
            let recorded = format!("{start}{name}");
            // Everything else about the path is what the gateway would record.
            assert!(hash_from_stored_path(&recorded).is_some(), "{recorded}");
            assert!(Path::new(&recorded).is_absolute(), "{recorded}");
            assert!(!starts_at_a_drive(Path::new(&recorded)), "{recorded}");
        }
        for start in [r"C:\hermes\cache\images\", "d:/hermes/cache/images/", r"\\?\C:\hermes\cache\images\"] {
            assert!(starts_at_a_drive(Path::new(&format!("{start}{name}"))), "{start}");
        }
    }

    #[test]
    fn the_oldest_sent_pictures_are_dropped_beyond_the_limit() {
        let dir = tempdir().unwrap();
        let cache = SentImageCache::new(dir.path());
        let mut hashes = Vec::new();
        for i in 0..3u32 {
            let png = picture(20 + i, 20, image::ImageFormat::Png);
            let hash = image_hash(&png);
            cache.store(&hash, &png).unwrap();
            hashes.push(hash);
            std::thread::sleep(std::time::Duration::from_millis(30));
        }
        assert_eq!(cache.prune_to(5), 0);
        assert_eq!(cache.prune_to(2), 1);
        assert!(cache.thumbnail(&hashes[0]).is_none());
        assert!(cache.thumbnail(&hashes[2]).is_some());
    }
}
