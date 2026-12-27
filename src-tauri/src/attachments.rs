//! Staging of chat attachments on this computer.
//!
//! The webview never holds a file's bytes. It asks Rust to *stage* something (files picked or
//! dropped by path, the clipboard, a screenshot, pasted text) and gets back a small description:
//! name, size, kind and, for pictures, a thumbnail. When the message is sent, Rust reads the bytes
//! again and builds the request (`attachment_send.rs`).
//!
//! Layout, beside the config file (so `IRIS_CONFIG_PATH` isolates it too):
//!
//! ```text
//! attachments/<id>.json   description of one staged attachment
//! attachments/<id>.bin    its bytes, only when Iris owns them (clipboard, screenshot, pasted text)
//! ```
//!
//! A file the user picked stays where it is and is read from there when the message is sent, so a
//! large file is never copied. Nothing here talks to a gateway.

use crate::local_links;
use crate::private_files;
use crate::secret_files::{open_attached, read_attached};
use base64::Engine;
use image::{DynamicImage, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs;
use std::io::{Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const ATTACHMENTS_DIR_NAME: &str = "attachments";

/// Largest text file whose content is written into the message itself. Anything larger is
/// handed over as a file.
pub const MAX_INLINE_TEXT_BYTES: u64 = 256 * 1024;
/// How much of a file is looked at to tell text from binary.
const SNIFF_BYTES: usize = 8192;
/// Longest edge of a chip thumbnail.
const THUMBNAIL_EDGE: u32 = 160;
/// Longest edge of the picture shown when a chip is clicked.
const PREVIEW_EDGE: u32 = 1600;
/// A picture at most this large is previewed as it is.
const PREVIEW_PASSTHROUGH_BYTES: u64 = 1_500_000;
/// How much of a text attachment a preview shows.
const PREVIEW_TEXT_BYTES: usize = 200 * 1024;
/// Pictures larger than this are not decoded for a thumbnail (they are handed over as files).
const MAX_DECODE_BYTES: u64 = 64 * 1024 * 1024;
/// Staged attachments nobody refers to are removed once they are this old.
const ORPHAN_AGE: Duration = Duration::from_secs(24 * 60 * 60);
/// A file Iris made and handed to an agent by path (its record is gone after sending) is kept
/// this long, so the agent can still open it in a later turn.
const HANDED_OVER_AGE: Duration = Duration::from_secs(30 * 24 * 60 * 60);

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AttachmentKind {
    /// A picture the model is shown directly.
    Image,
    /// A text file small enough to be written into the message.
    Text,
    /// Anything else: handed to the agent as a file on its host.
    File,
}

/// One staged attachment, as the webview sees it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StagedAttachment {
    pub id: String,
    pub name: String,
    pub mime_type: String,
    pub size: u64,
    pub kind: AttachmentKind,
    /// Where it came from: `upload`, `drop`, `clipboard`, `screenshot`, `paste` or `recent`.
    pub source: String,
    /// The file on this computer the bytes are read from.
    pub path: String,
    /// Iris made this file (clipboard, screenshot, pasted text) and removes it when discarded.
    pub owned: bool,
    pub width: Option<u32>,
    pub height: Option<u32>,
    /// A small `data:` picture for the chip; images only.
    pub thumbnail: Option<String>,
    /// The copy on another computer's gateway host, once it was uploaded there.
    #[serde(default)]
    pub uploaded: Option<UploadedCopy>,
}

/// Where an uploaded copy of a staged file lives.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UploadedCopy {
    /// The agent whose gateway received the file.
    pub agent_id: String,
    pub host_id: String,
    /// Absolute path on that host.
    pub path: String,
}

/// Why something could not be staged. `code` is stable; `message` is ready to show.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StageError {
    pub name: String,
    pub path: Option<String>,
    pub code: String,
    pub message: String,
}

impl StageError {
    fn new(name: &str, path: Option<&Path>, code: &str, message: impl Into<String>) -> Self {
        Self {
            name: name.to_string(),
            path: path.map(|p| p.display().to_string()),
            code: code.to_string(),
            message: message.into(),
        }
    }
}

/// What a batch of staging requests produced, in the order asked.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StageOutcome {
    pub attachments: Vec<StagedAttachment>,
    /// Folders among the paths: they are not staged, the caller refers to them by path.
    pub folders: Vec<String>,
    pub errors: Vec<StageError>,
}

/// What a chip shows when it is clicked.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AttachmentPreview {
    Image { data_url: String },
    Text { text: String, truncated: bool },
    /// No preview for this kind of file; the chip's own details are all there is.
    None,
}

// --- Telling kinds apart ---------------------------------------------------------------------

const TEXT_EXTENSIONS: &[&str] = &[
    "txt", "md", "markdown", "rst", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "xml", "csv",
    "tsv", "log", "ini", "cfg", "conf", "env", "properties", "ts", "tsx", "js", "jsx", "mjs", "cjs",
    "py", "pyi", "rs", "go", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs",
    "rb", "php", "pl", "lua", "r", "scala", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
    "sql", "html", "htm", "css", "scss", "less", "svelte", "vue", "astro", "svg", "tex", "diff",
    "patch", "gradle", "dockerfile", "makefile", "lock", "gitignore", "editorconfig",
];

const MIME_BY_EXTENSION: &[(&str, &str)] = &[
    ("pdf", "application/pdf"),
    ("doc", "application/msword"),
    ("docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
    ("xls", "application/vnd.ms-excel"),
    ("xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
    ("ppt", "application/vnd.ms-powerpoint"),
    ("pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
    ("zip", "application/zip"),
    ("gz", "application/gzip"),
    ("tar", "application/x-tar"),
    ("7z", "application/x-7z-compressed"),
    ("mp3", "audio/mpeg"),
    ("wav", "audio/wav"),
    ("ogg", "audio/ogg"),
    ("m4a", "audio/mp4"),
    ("mp4", "video/mp4"),
    ("mov", "video/quicktime"),
    ("webm", "video/webm"),
    ("heic", "image/heic"),
    ("avif", "image/avif"),
    ("tif", "image/tiff"),
    ("tiff", "image/tiff"),
    ("ico", "image/x-icon"),
    ("json", "application/json"),
    ("md", "text/markdown"),
    ("markdown", "text/markdown"),
    ("csv", "text/csv"),
    ("html", "text/html"),
    ("htm", "text/html"),
    ("css", "text/css"),
    ("xml", "application/xml"),
    ("svg", "image/svg+xml"),
    ("yaml", "application/yaml"),
    ("yml", "application/yaml"),
];

fn extension_of(name: &str) -> String {
    let lower = name.to_ascii_lowercase();
    match lower.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() => ext.to_string(),
        // `Makefile`, `Dockerfile`, `.gitignore`: the whole name is what tells them apart.
        _ => lower.trim_start_matches('.').to_string(),
    }
}

/// The picture format the first bytes announce, among the ones a model can be shown.
pub fn sniff_image(head: &[u8]) -> Option<(&'static str, ImageFormat)> {
    if head.starts_with(&[0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A]) {
        Some(("image/png", ImageFormat::Png))
    } else if head.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some(("image/jpeg", ImageFormat::Jpeg))
    } else if head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a") {
        Some(("image/gif", ImageFormat::Gif))
    } else if head.len() >= 12 && &head[..4] == b"RIFF" && &head[8..12] == b"WEBP" {
        Some(("image/webp", ImageFormat::WebP))
    } else if head.starts_with(b"BM") && head.len() >= 14 {
        Some(("image/bmp", ImageFormat::Bmp))
    } else {
        None
    }
}

/// Whether the first bytes of a file read as text: valid UTF-8 (a cut-off last character is
/// fine) with no control bytes other than tab, line feed, form feed and carriage return.
pub fn looks_like_text(head: &[u8]) -> bool {
    if head.is_empty() {
        return true;
    }
    let text = match std::str::from_utf8(head) {
        Ok(text) => text,
        Err(err) if err.error_len().is_none() => {
            // The sample ended inside a multi-byte character.
            std::str::from_utf8(&head[..err.valid_up_to()]).unwrap_or("")
        }
        Err(_) => return false,
    };
    !text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r' | '\u{c}'))
}

/// Kind and MIME type of a file from its name, size and first bytes.
pub fn classify(name: &str, size: u64, head: &[u8]) -> (AttachmentKind, String) {
    if let Some((mime, _)) = sniff_image(head) {
        return (AttachmentKind::Image, mime.to_string());
    }
    let ext = extension_of(name);
    let known_mime = MIME_BY_EXTENSION
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, mime)| mime.to_string());
    let binary_by_name = known_mime
        .as_deref()
        .is_some_and(|m| !m.starts_with("text/") && !matches!(m, "application/json" | "application/xml" | "application/yaml" | "image/svg+xml"));
    let texty = !binary_by_name && looks_like_text(head) && (TEXT_EXTENSIONS.contains(&ext.as_str()) || !head.is_empty());
    if texty {
        let mime = known_mime.unwrap_or_else(|| "text/plain".to_string());
        let kind = if size <= MAX_INLINE_TEXT_BYTES {
            AttachmentKind::Text
        } else {
            AttachmentKind::File
        };
        return (kind, mime);
    }
    (
        AttachmentKind::File,
        known_mime.unwrap_or_else(|| "application/octet-stream".to_string()),
    )
}

// --- Pictures --------------------------------------------------------------------------------

fn data_url(mime: &str, bytes: &[u8]) -> String {
    format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(bytes)
    )
}

fn has_transparency(image: &DynamicImage) -> bool {
    image.color().has_alpha() && image.to_rgba8().pixels().any(|p| p.0[3] < 255)
}

/// Encode a picture for transport: PNG when it has transparent pixels, JPEG otherwise.
pub fn encode_picture(image: &DynamicImage, jpeg_quality: u8) -> Result<(Vec<u8>, &'static str), String> {
    let mut out = Vec::new();
    if has_transparency(image) {
        image
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(|e| format!("Could not encode the picture: {e}"))?;
        Ok((out, "image/png"))
    } else {
        let rgb = image.to_rgb8();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, jpeg_quality)
            .encode_image(&rgb)
            .map_err(|e| format!("Could not encode the picture: {e}"))?;
        Ok((out, "image/jpeg"))
    }
}

/// Decode a picture file. Refuses files too large to decode safely.
pub fn decode_picture(path: &Path) -> Result<DynamicImage, String> {
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if size > MAX_DECODE_BYTES {
        return Err("The picture is too large to open.".to_string());
    }
    ImageReader::open(path)
        .and_then(|r| r.with_guessed_format())
        .map_err(|e| format!("Could not open the picture: {e}"))?
        .decode()
        .map_err(|e| format!("Could not read the picture: {e}"))
}

fn thumbnail_of(image: &DynamicImage) -> Option<String> {
    let small = image.thumbnail(THUMBNAIL_EDGE, THUMBNAIL_EDGE);
    encode_picture(&small, 78).ok().map(|(bytes, mime)| data_url(mime, &bytes))
}

// --- The store -------------------------------------------------------------------------------

fn is_safe_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 80 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

/// A file name without path separators or control characters, never empty.
pub fn clean_file_name(raw: &str, fallback: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = base
        .chars()
        .filter(|c| !c.is_control() && !matches!(c, ':' | '*' | '?' | '"' | '<' | '>' | '|'))
        .take(180)
        .collect();
    let cleaned = cleaned.trim().trim_matches('.').trim().to_string();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// Cap on concurrent workers when staging a batch of picked or dropped paths.
const MAX_STAGE_WORKERS: usize = 8;

fn stage_worker_count(work_items: usize) -> usize {
    if work_items <= 1 {
        return 1;
    }
    std::thread::available_parallelism()
        .map(|n| n.get())
        .unwrap_or(1)
        .min(MAX_STAGE_WORKERS)
        .min(work_items)
}

pub struct AttachmentStore {
    dir: PathBuf,
    counter: AtomicU64,
}

impl AttachmentStore {
    /// The store beside the given config file.
    pub fn beside_config(config_path: &Path) -> Self {
        Self::new(config_path.with_file_name(ATTACHMENTS_DIR_NAME))
    }

    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            counter: AtomicU64::new(0),
        }
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    fn new_id(&self) -> String {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let n = self.counter.fetch_add(1, Ordering::Relaxed);
        // Uniqueness across launches comes from the clock; the hasher adds a per-process salt.
        let salt = {
            use std::hash::{BuildHasher, Hasher};
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(n);
            h.finish() & 0xffff_ffff
        };
        format!("att-{millis:x}-{n:x}-{salt:08x}")
    }

    fn meta_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn data_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.bin"))
    }

    fn save_meta(&self, meta: &StagedAttachment) -> Result<(), String> {
        private_files::create_dir_all(&self.dir)
            .map_err(|e| format!("Could not prepare the attachment folder: {e}"))?;
        let body = serde_json::to_vec(meta).map_err(|e| e.to_string())?;
        private_files::write(&self.meta_path(&meta.id), body)
            .map_err(|e| format!("Could not record the attachment: {e}"))
    }

    fn describe(
        &self,
        id: String,
        name: String,
        path: &Path,
        owned: bool,
        source: &str,
    ) -> Result<StagedAttachment, StageError> {
        let meta = fs::metadata(path).map_err(|e| {
            let code = if e.kind() == std::io::ErrorKind::NotFound { "not_found" } else { "unreadable" };
            StageError::new(&name, Some(path), code, format!("\"{name}\" could not be read: {e}"))
        })?;
        let size = meta.len();
        let mut head = vec![0u8; SNIFF_BYTES];
        let read = open_attached(path)
            .and_then(|mut f| f.read(&mut head))
            .map_err(|e| StageError::new(&name, Some(path), "unreadable", format!("\"{name}\" could not be read: {e}")))?;
        head.truncate(read);
        let (mut kind, mime_type) = classify(&name, size, &head);

        let (mut width, mut height, mut thumbnail) = (None, None, None);
        if kind == AttachmentKind::Image {
            match decode_picture(path) {
                Ok(image) => {
                    width = Some(image.width());
                    height = Some(image.height());
                    thumbnail = thumbnail_of(&image);
                }
                // A picture Iris cannot open is still worth handing over as a file.
                Err(_) => kind = AttachmentKind::File,
            }
        }
        Ok(StagedAttachment {
            id,
            name,
            mime_type,
            size,
            kind,
            source: source.to_string(),
            path: path.display().to_string(),
            owned,
            width,
            height,
            thumbnail,
            uploaded: None,
        })
    }

    /// Stage a file that stays where it is. Folders are reported back, not staged.
    pub fn stage_path(&self, raw: &str, source: &str) -> Result<Result<StagedAttachment, String>, StageError> {
        let path = Path::new(raw.trim());
        let name = clean_file_name(raw.trim(), "file");
        if raw.trim().is_empty() || !path.is_absolute() {
            return Err(StageError::new(&name, None, "invalid_path", format!("\"{name}\" is not a full path.")));
        }
        // The file can be on another computer, but only when the person chose it there.
        if local_links::check(path).is_err_and(|e| local_links::leads_away(&e)) {
            let message = format!("\"{name}\" is a link to a file on another computer. Attach that file itself.");
            return Err(StageError::new(&name, Some(path), "unreadable", message));
        }
        match fs::metadata(path) {
            Ok(meta) if meta.is_dir() => return Ok(Err(path.display().to_string())),
            Ok(_) => {}
            Err(e) => {
                let code = if e.kind() == std::io::ErrorKind::NotFound { "not_found" } else { "unreadable" };
                return Err(StageError::new(&name, Some(path), code, format!("\"{name}\" could not be read: {e}")));
            }
        }
        let staged = self.describe(self.new_id(), name, path, false, source)?;
        self.save_meta(&staged)
            .map_err(|m| StageError::new(&staged.name, Some(path), "staging_failed", m))?;
        Ok(Ok(staged))
    }

    /// Stage several paths, keeping going after one fails.
    pub fn stage_paths(&self, paths: &[String], source: &str) -> StageOutcome {
        self.stage_paths_with(paths, |raw| self.stage_path(raw, source))
    }

    fn stage_paths_with<F>(&self, paths: &[String], stage_one: F) -> StageOutcome
    where
        F: Fn(&str) -> Result<Result<StagedAttachment, String>, StageError> + Sync,
    {
        let mut outcome = StageOutcome::default();
        if paths.len() <= 1 {
            for raw in paths {
                match stage_one(raw) {
                    Ok(Ok(staged)) => outcome.attachments.push(staged),
                    Ok(Err(folder)) => outcome.folders.push(folder),
                    Err(err) => outcome.errors.push(err),
                }
            }
            return outcome;
        }

        let workers = stage_worker_count(paths.len());
        let next = std::sync::atomic::AtomicUsize::new(0);
        let slots: Vec<std::sync::Mutex<Option<Result<Result<StagedAttachment, String>, StageError>>>> =
            (0..paths.len()).map(|_| std::sync::Mutex::new(None)).collect();

        std::thread::scope(|scope| {
            for _ in 0..workers {
                scope.spawn(|| loop {
                    let idx = next.fetch_add(1, Ordering::Relaxed);
                    if idx >= paths.len() {
                        break;
                    }
                    let result = stage_one(&paths[idx]);
                    *slots[idx].lock().unwrap_or_else(|e| e.into_inner()) = Some(result);
                });
            }
        });

        for slot in slots {
            if let Some(result) = slot.into_inner().unwrap_or_else(|e| e.into_inner()) {
                match result {
                    Ok(Ok(staged)) => outcome.attachments.push(staged),
                    Ok(Err(folder)) => outcome.folders.push(folder),
                    Err(err) => outcome.errors.push(err),
                }
            }
        }
        outcome
    }

    /// Stage bytes Iris produced itself (clipboard picture, screenshot, pasted text).
    pub fn stage_bytes(&self, name: &str, bytes: &[u8], source: &str) -> Result<StagedAttachment, StageError> {
        let name = clean_file_name(name, "attachment");
        if bytes.is_empty() {
            return Err(StageError::new(&name, None, "empty", format!("\"{name}\" is empty.")));
        }
        let id = self.new_id();
        let path = self.data_path(&id);
        private_files::create_dir_all(&self.dir)
            .and_then(|_| private_files::write(&path, bytes))
            .map_err(|e| StageError::new(&name, None, "staging_failed", format!("Could not keep \"{name}\": {e}")))?;
        let staged = self.describe(id, name, &path, true, source).inspect_err(|_| {
            let _ = fs::remove_file(&path);
        })?;
        self.save_meta(&staged).map_err(|m| {
            let _ = fs::remove_file(&path);
            StageError::new(&staged.name, None, "staging_failed", m)
        })?;
        Ok(staged)
    }

    /// Where the bytes of an upload from another device are written as they arrive (the web
    /// server streams a browser's file here). Follow with `finish_upload` or `abandon_upload`.
    pub fn begin_upload(&self) -> Result<(String, PathBuf), String> {
        private_files::create_dir_all(&self.dir)
            .map_err(|e| format!("Could not prepare the attachment folder: {e}"))?;
        let id = self.new_id();
        let path = self.data_path(&id);
        Ok((id, path))
    }

    /// Stage the file `begin_upload` named, once all of it is written. Iris owns it, as it owns
    /// a clipboard picture. A file that cannot be staged is removed.
    pub fn finish_upload(&self, id: &str, name: &str, source: &str) -> Result<StagedAttachment, StageError> {
        let name = clean_file_name(name, "attachment");
        let path = self.data_path(id);
        let fail = |err: StageError| {
            let _ = fs::remove_file(&path);
            err
        };
        if !is_safe_id(id) {
            return Err(StageError::new(&name, None, "staging_failed", "This upload is not valid."));
        }
        if fs::metadata(&path).map(|m| m.len()).unwrap_or(0) == 0 {
            return Err(fail(StageError::new(&name, None, "empty", format!("\"{name}\" is empty."))));
        }
        let staged = self.describe(id.to_string(), name, &path, true, source).map_err(fail)?;
        self.save_meta(&staged)
            .map_err(|m| fail(StageError::new(&staged.name, None, "staging_failed", m)))?;
        Ok(staged)
    }

    /// Remove what an upload that did not finish left behind.
    pub fn abandon_upload(&self, id: &str) {
        if is_safe_id(id) {
            let _ = fs::remove_file(self.data_path(id));
        }
    }

    /// The staged attachment with this id, if it is still on record.
    pub fn get(&self, id: &str) -> Option<StagedAttachment> {
        if !is_safe_id(id) {
            return None;
        }
        let raw = fs::read(self.meta_path(id)).ok()?;
        let meta: StagedAttachment = serde_json::from_slice(&raw).ok()?;
        (meta.id == id).then_some(meta)
    }

    /// Record where the uploaded copy of a staged file lives.
    pub fn set_uploaded(&self, id: &str, copy: UploadedCopy) -> Result<StagedAttachment, String> {
        let mut meta = self.get(id).ok_or_else(|| "This attachment is no longer available.".to_string())?;
        meta.uploaded = Some(copy);
        self.save_meta(&meta)?;
        Ok(meta)
    }

    /// Forget a staged attachment. A file Iris made is removed; the user's own file is never touched.
    pub fn discard(&self, id: &str) {
        if !is_safe_id(id) {
            return;
        }
        let _ = fs::remove_file(self.meta_path(id));
        let _ = fs::remove_file(self.data_path(id));
    }

    /// Forget a staged attachment after its message was sent. A file Iris made that the agent was
    /// pointed at by path stays on disk (see `HANDED_OVER_AGE`); everything else goes.
    pub fn release(&self, id: &str, handed_over_by_path: bool) {
        if !is_safe_id(id) {
            return;
        }
        let _ = fs::remove_file(self.meta_path(id));
        if !handed_over_by_path {
            let _ = fs::remove_file(self.data_path(id));
        }
    }

    /// Remove staged attachments that are neither in `keep` nor recent. Runs at launch with the
    /// ids the saved drafts still refer to.
    pub fn prune(&self, keep: &HashSet<String>) -> usize {
        self.prune_older_than(keep, ORPHAN_AGE, HANDED_OVER_AGE)
    }

    pub fn prune_older_than(&self, keep: &HashSet<String>, record_age: Duration, file_age: Duration) -> usize {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return 0;
        };
        let now = SystemTime::now();
        let mut records = HashSet::new();
        let mut files: Vec<(String, Duration)> = Vec::new();
        let mut stale_records = HashSet::new();
        for entry in entries.flatten() {
            let file_name = entry.file_name();
            let Some(name) = file_name.to_str() else { continue };
            let elapsed = entry
                .metadata()
                .and_then(|m| m.modified())
                .ok()
                .and_then(|t| now.duration_since(t).ok())
                .unwrap_or(Duration::ZERO);
            if let Some(id) = name.strip_suffix(".json").filter(|id| is_safe_id(id)) {
                records.insert(id.to_string());
                if !keep.contains(id) && elapsed >= record_age {
                    stale_records.insert(id.to_string());
                }
            } else if let Some(id) = name.strip_suffix(".bin").filter(|id| is_safe_id(id)) {
                files.push((id.to_string(), elapsed));
            }
        }
        let mut removed = 0;
        for id in &stale_records {
            self.discard(id);
            removed += 1;
        }
        // Bytes without a record: handed to an agent by path after sending, or left by a crash.
        for (id, elapsed) in files {
            if !records.contains(&id) && !keep.contains(&id) && elapsed >= file_age {
                let _ = fs::remove_file(self.data_path(&id));
                removed += 1;
            }
        }
        removed
    }

    /// What the chip shows when clicked.
    pub fn preview(&self, id: &str) -> Result<AttachmentPreview, String> {
        let meta = self.get(id).ok_or_else(|| "This attachment is no longer available.".to_string())?;
        let path = Path::new(&meta.path);
        match meta.kind {
            AttachmentKind::Image => {
                if meta.size <= PREVIEW_PASSTHROUGH_BYTES {
                    let bytes = read_attached(path).map_err(|e| format!("Could not read \"{}\": {e}", meta.name))?;
                    return Ok(AttachmentPreview::Image { data_url: data_url(&meta.mime_type, &bytes) });
                }
                let image = decode_picture(path)?;
                let fitted = if image.width().max(image.height()) > PREVIEW_EDGE {
                    image.thumbnail(PREVIEW_EDGE, PREVIEW_EDGE)
                } else {
                    image
                };
                let (bytes, mime) = encode_picture(&fitted, 85)?;
                Ok(AttachmentPreview::Image { data_url: data_url(mime, &bytes) })
            }
            AttachmentKind::Text => {
                let mut buf = Vec::new();
                open_attached(path)
                    .and_then(|f| f.take(PREVIEW_TEXT_BYTES as u64 + 1).read_to_end(&mut buf))
                    .map_err(|e| format!("Could not read \"{}\": {e}", meta.name))?;
                let truncated = buf.len() > PREVIEW_TEXT_BYTES;
                buf.truncate(PREVIEW_TEXT_BYTES);
                Ok(AttachmentPreview::Text {
                    text: String::from_utf8_lossy(&buf).into_owned(),
                    truncated,
                })
            }
            AttachmentKind::File => Ok(AttachmentPreview::None),
        }
    }
}

// --- Clipboard -------------------------------------------------------------------------------

/// What the clipboard held.
#[derive(Debug, Clone, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardContent {
    /// `files`, `image`, `text` or `empty`.
    pub kind: String,
    pub attachments: Vec<StagedAttachment>,
    pub folders: Vec<String>,
    pub errors: Vec<StageError>,
    /// Clipboard text. The webview decides whether it is long enough to become an attachment.
    pub text: Option<String>,
}

fn rgba_to_png(width: u32, height: u32, bytes: Vec<u8>) -> Result<Vec<u8>, String> {
    let image = image::RgbaImage::from_raw(width, height, bytes)
        .ok_or_else(|| "The picture on the clipboard could not be read.".to_string())?;
    let mut out = Vec::new();
    DynamicImage::ImageRgba8(image)
        .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| format!("Could not encode the picture: {e}"))?;
    Ok(out)
}

/// Read the system clipboard: copied files first, then a picture, then text.
#[cfg(feature = "desktop")]
pub fn read_clipboard(store: &AttachmentStore, image_name: &str) -> Result<ClipboardContent, String> {
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("The clipboard could not be opened: {e}"))?;

    if let Ok(files) = clipboard.get().file_list() {
        let paths: Vec<String> = files.iter().map(|p| p.display().to_string()).collect();
        if !paths.is_empty() {
            let staged = store.stage_paths(&paths, "clipboard");
            return Ok(ClipboardContent {
                kind: "files".to_string(),
                attachments: staged.attachments,
                folders: staged.folders,
                errors: staged.errors,
                text: None,
            });
        }
    }

    if let Ok(picture) = clipboard.get_image() {
        let png = rgba_to_png(
            picture.width as u32,
            picture.height as u32,
            picture.bytes.into_owned(),
        )?;
        return Ok(match store.stage_bytes(image_name, &png, "clipboard") {
            Ok(staged) => ClipboardContent {
                kind: "image".to_string(),
                attachments: vec![staged],
                ..ClipboardContent::default()
            },
            Err(err) => ClipboardContent {
                kind: "image".to_string(),
                errors: vec![err],
                ..ClipboardContent::default()
            },
        });
    }

    match clipboard.get_text() {
        Ok(text) if !text.trim().is_empty() => Ok(ClipboardContent {
            kind: "text".to_string(),
            text: Some(text),
            ..ClipboardContent::default()
        }),
        _ => Ok(ClipboardContent {
            kind: "empty".to_string(),
            ..ClipboardContent::default()
        }),
    }
}

// --- Screenshots -----------------------------------------------------------------------------

/// A screen or window that can be captured.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CaptureTarget {
    /// `screen` or `window`.
    pub kind: String,
    pub id: u32,
    pub label: String,
    /// The application a window belongs to; empty for a screen.
    pub detail: String,
    pub width: u32,
    pub height: u32,
    pub primary: bool,
}

/// Screens and open windows, screens first. Windows of this process are left out.
#[cfg(not(feature = "desktop"))]
pub fn read_clipboard(_store: &AttachmentStore, _image_name: &str) -> Result<ClipboardContent, String> {
    Err("System clipboard access is only available in the Iris desktop app.".to_string())
}

#[cfg(feature = "desktop")]
pub fn list_capture_targets() -> Result<Vec<CaptureTarget>, String> {
    let mut targets = Vec::new();
    let monitors = xcap::Monitor::all().map_err(|e| format!("The screens could not be listed: {e}"))?;
    let many = monitors.len() > 1;
    for (index, monitor) in monitors.iter().enumerate() {
        let Ok(id) = monitor.id() else { continue };
        let primary = monitor.is_primary().unwrap_or(false);
        let name = monitor.friendly_name().or_else(|_| monitor.name()).unwrap_or_default();
        let label = if many {
            format!("Screen {}{}", index + 1, if primary { " (main)" } else { "" })
        } else {
            "Entire screen".to_string()
        };
        targets.push(CaptureTarget {
            kind: "screen".to_string(),
            id,
            label,
            detail: name,
            width: monitor.width().unwrap_or(0),
            height: monitor.height().unwrap_or(0),
            primary,
        });
    }
    // The main screen leads, so it is the default choice.
    targets.sort_by_key(|t| !t.primary);

    let own_pid = std::process::id();
    if let Ok(windows) = xcap::Window::all() {
        for window in windows {
            if window.pid().ok() == Some(own_pid) || window.is_minimized().unwrap_or(true) {
                continue;
            }
            let title = window.title().unwrap_or_default();
            let (width, height) = (window.width().unwrap_or(0), window.height().unwrap_or(0));
            if title.trim().is_empty() || width < 120 || height < 80 {
                continue;
            }
            let Ok(id) = window.id() else { continue };
            targets.push(CaptureTarget {
                kind: "window".to_string(),
                id,
                label: title.trim().chars().take(120).collect(),
                detail: window.app_name().unwrap_or_default(),
                width,
                height,
                primary: false,
            });
        }
    }
    Ok(targets)
}

#[cfg(not(feature = "desktop"))]
pub fn list_capture_targets() -> Result<Vec<CaptureTarget>, String> {
    Ok(Vec::new())
}

/// Capture one screen or window as PNG bytes.
#[cfg(feature = "desktop")]
pub fn capture_target(kind: &str, id: u32) -> Result<Vec<u8>, String> {
    let image = match kind {
        "screen" => xcap::Monitor::all()
            .map_err(|e| format!("The screens could not be listed: {e}"))?
            .into_iter()
            .find(|m| m.id().ok() == Some(id))
            .ok_or_else(|| "That screen is no longer connected.".to_string())?
            .capture_image()
            .map_err(|e| format!("The screen could not be captured: {e}"))?,
        "window" => xcap::Window::all()
            .map_err(|e| format!("The windows could not be listed: {e}"))?
            .into_iter()
            .find(|w| w.id().ok() == Some(id))
            .ok_or_else(|| "That window is no longer open.".to_string())?
            .capture_image()
            .map_err(|e| format!("The window could not be captured: {e}"))?,
        _ => return Err("Choose a screen or a window to capture.".to_string()),
    };
    let (width, height) = (image.width(), image.height());
    rgba_to_png(width, height, image.into_raw())
}

#[cfg(not(feature = "desktop"))]
pub fn capture_target(_kind: &str, _id: u32) -> Result<Vec<u8>, String> {
    Err("Screen capture is only available in the Iris desktop app.".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn png_bytes(width: u32, height: u32, alpha: u8) -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(width, height, image::Rgba([200, 40, 40, alpha]));
        let mut out = Vec::new();
        DynamicImage::ImageRgba8(image)
            .write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn the_files_that_let_someone_into_iris_are_not_attached() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let stage = |name: &str, text: &str| {
            let path = dir.path().join(name);
            fs::write(&path, text).unwrap();
            store.stage_path(path.to_str().unwrap(), "file")
        };
        assert_eq!(stage("secrets.json", r#"{"iris:host:host-local": "invented"}"#).unwrap_err().code, "unreadable");
        assert_eq!(stage("web-devices.json", "[]").unwrap_err().code, "unreadable");
        // Anything else is the person's own choice, and it is checked again when it is read.
        let staged = stage(".env", "TOKEN=demo").unwrap().unwrap();
        assert!(store.preview(&staged.id).is_ok());
        let own = stage("secrets.json", "{}").unwrap().unwrap();
        assert!(store.preview(&own.id).is_ok());
        stage("secrets.json", r#"{"iris:host:host-local": "invented"}"#).unwrap_err();
        assert!(store.preview(&own.id).is_err());
        assert!(crate::attachment_send::load_item(&own, true, "agent-alpha").is_err());
    }

    #[test]
    fn an_upload_from_another_device_is_staged_as_a_file_iris_owns() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));

        let (id, path) = store.begin_upload().unwrap();
        fs::write(&path, png_bytes(8, 6, 255)).unwrap();
        let staged = store.finish_upload(&id, "C:\\Users\\alex\\Camera/IMG 0042.png", "device").unwrap();
        assert_eq!(staged.id, id);
        assert_eq!(staged.name, "IMG 0042.png");
        assert_eq!(staged.kind, AttachmentKind::Image);
        assert_eq!((staged.width, staged.height), (Some(8), Some(6)));
        assert!(staged.owned);
        assert_eq!(staged.source, "device");
        assert_eq!(store.get(&id), Some(staged));
        store.discard(&id);
        assert!(!path.exists());

        // An empty upload is refused and leaves nothing behind.
        let (id, path) = store.begin_upload().unwrap();
        fs::write(&path, b"").unwrap();
        assert_eq!(store.finish_upload(&id, "empty.txt", "device").unwrap_err().code, "empty");
        assert!(!path.exists());
        assert!(store.get(&id).is_none());

        // So is one that stopped part of the way.
        let (id, path) = store.begin_upload().unwrap();
        fs::write(&path, b"half").unwrap();
        store.abandon_upload(&id);
        assert!(!path.exists());
        assert!(store.finish_upload("../outside", "x.txt", "device").is_err());
    }

    #[test]
    fn kinds_are_told_apart_by_content_then_name() {
        let png = png_bytes(4, 4, 255);
        assert_eq!(classify("photo.dat", 100, &png), (AttachmentKind::Image, "image/png".to_string()));
        assert_eq!(
            classify("shot.jpg", 100, &[0xFF, 0xD8, 0xFF, 0xE0]),
            (AttachmentKind::Image, "image/jpeg".to_string())
        );
        assert_eq!(
            classify("notes.md", 12, b"# Demo notes"),
            (AttachmentKind::Text, "text/markdown".to_string())
        );
        // A file without a known extension that reads as text is text.
        assert_eq!(classify("LICENSE", 5, b"MIT\n").0, AttachmentKind::Text);
        assert_eq!(classify("Makefile", 9, b"all:\n\tgo\n").0, AttachmentKind::Text);
        // Text too large to write into the message is handed over as a file.
        assert_eq!(
            classify("big.log", MAX_INLINE_TEXT_BYTES + 1, b"line\n"),
            (AttachmentKind::File, "text/plain".to_string())
        );
        // Binary content, and document formats known by name.
        assert_eq!(classify("data.txt", 4, &[0, 1, 2, 3]).0, AttachmentKind::File);
        assert_eq!(
            classify("report.pdf", 9, b"%PDF-1.7\n"),
            (AttachmentKind::File, "application/pdf".to_string())
        );
        assert_eq!(
            classify("blob.xyz", 3, &[0xC3, 0x28, 0x00]),
            (AttachmentKind::File, "application/octet-stream".to_string())
        );
    }

    #[test]
    fn text_sniffing_tolerates_a_cut_off_character() {
        assert!(looks_like_text("naïve café".as_bytes()));
        let cut = &"é".as_bytes()[..1];
        assert!(looks_like_text(&[b"abc".as_slice(), cut].concat()));
        assert!(!looks_like_text(&[b'a', 0, b'b']));
        assert!(!looks_like_text(&[0xFF, 0xFE, 0x00, 0x41]));
        assert!(looks_like_text(b""));
    }

    #[test]
    fn file_names_are_cleaned() {
        assert_eq!(clean_file_name("/workspace/demo-app/notes.txt", "x"), "notes.txt");
        assert_eq!(clean_file_name("D:\\work\\demo-app\\a:b?.md", "x"), "ab.md");
        assert_eq!(clean_file_name("  ", "fallback"), "fallback");
        assert_eq!(clean_file_name("..", "fallback"), "fallback");
    }

    #[test]
    fn a_picked_file_is_described_and_stays_where_it_is() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let file = dir.path().join("notes.md");
        fs::write(&file, "# Demo\nhello").unwrap();

        let staged = store.stage_path(&file.display().to_string(), "upload").unwrap().unwrap();
        assert_eq!(staged.name, "notes.md");
        assert_eq!(staged.kind, AttachmentKind::Text);
        assert_eq!(staged.size, 12);
        assert!(!staged.owned);
        assert_eq!(staged.path, file.display().to_string());
        assert_eq!(store.get(&staged.id), Some(staged.clone()));

        store.discard(&staged.id);
        assert!(store.get(&staged.id).is_none());
        assert!(file.exists(), "the user's file is never removed");
    }

    #[test]
    fn folders_missing_files_and_relative_paths_are_reported() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let folder = dir.path().join("demo-app");
        fs::create_dir_all(&folder).unwrap();
        let file = dir.path().join("a.txt");
        fs::write(&file, "a").unwrap();

        let outcome = store.stage_paths(
            &[
                file.display().to_string(),
                folder.display().to_string(),
                dir.path().join("gone.txt").display().to_string(),
                "relative.txt".to_string(),
            ],
            "drop",
        );
        assert_eq!(outcome.attachments.len(), 1);
        assert_eq!(outcome.folders, vec![folder.display().to_string()]);
        let codes: Vec<&str> = outcome.errors.iter().map(|e| e.code.as_str()).collect();
        assert_eq!(codes, vec!["not_found", "invalid_path"]);
    }

    #[test]
    fn stage_paths_preserves_input_order_and_uses_bounded_parallelism() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Barrier;

        assert_eq!(stage_worker_count(0), 1);
        assert_eq!(stage_worker_count(1), 1);
        assert!((1..=MAX_STAGE_WORKERS).contains(&stage_worker_count(20)));

        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let caller = std::thread::current().id();
        let one = ["/solo.txt".to_string()];
        let solo = store.stage_paths_with(&one, |raw| {
            assert_eq!(std::thread::current().id(), caller, "single item must stay on caller thread");
            Ok(Err(raw.to_string()))
        });
        assert_eq!(solo.folders, vec!["/solo.txt".to_string()]);

        let paths: Vec<String> = (0..12).map(|i| format!("/item-{i:02}")).collect();
        let expected_workers = stage_worker_count(paths.len());
        let barrier = Barrier::new(expected_workers.min(2));
        let active = AtomicUsize::new(0);
        let peak = AtomicUsize::new(0);
        let outcome = store.stage_paths_with(&paths, |raw| {
            let now = active.fetch_add(1, Ordering::SeqCst) + 1;
            peak.fetch_max(now, Ordering::SeqCst);
            if raw == "/item-00" || raw == "/item-01" {
                barrier.wait();
            }
            let result = if raw.ends_with("02") || raw.ends_with("07") {
                Ok(Err(raw.to_string()))
            } else if raw.ends_with("04") || raw.ends_with("09") {
                Err(StageError::new(raw, None, "not_found", format!("missing {raw}")))
            } else {
                Ok(Ok(StagedAttachment {
                    id: format!("id-{raw}"),
                    name: raw.to_string(),
                    mime_type: "text/plain".to_string(),
                    size: 1,
                    kind: AttachmentKind::Text,
                    source: "drop".to_string(),
                    path: raw.to_string(),
                    owned: false,
                    width: None,
                    height: None,
                    thumbnail: None,
                    uploaded: None,
                }))
            };
            active.fetch_sub(1, Ordering::SeqCst);
            result
        });
        if expected_workers >= 2 {
            assert!(peak.load(Ordering::SeqCst) >= 2, "multi-path staging must run concurrently");
        }
        assert!(peak.load(Ordering::SeqCst) <= MAX_STAGE_WORKERS);
        let att_names: Vec<&str> = outcome.attachments.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(
            att_names,
            vec!["/item-00", "/item-01", "/item-03", "/item-05", "/item-06", "/item-08", "/item-10", "/item-11"]
        );
        assert_eq!(outcome.folders, vec!["/item-02", "/item-07"]);
        let err_names: Vec<&str> = outcome.errors.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(err_names, vec!["/item-04", "/item-09"]);
    }

    #[test]
    fn stage_paths_handles_duplicates_mixed_formats_corrupt_and_oversized_cleanly() {
        let dir = tempdir().unwrap();
        let opaque_png = dir.path().join("0_opaque.png");
        fs::write(&opaque_png, png_bytes(320, 240, 255)).unwrap();
        let trans_png = dir.path().join("1_trans.png");
        fs::write(&trans_png, png_bytes(40, 30, 80)).unwrap();
        let jpg_path = dir.path().join("2_photo.jpg");
        {
            let mut out = Vec::new();
            DynamicImage::ImageRgb8(image::RgbImage::from_pixel(36, 24, image::Rgb([30, 120, 210])))
                .write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
                .unwrap();
            fs::write(&jpg_path, out).unwrap();
        }
        let webp_path = dir.path().join("3_web.webp");
        {
            let mut out = Vec::new();
            DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(28, 20, image::Rgba([90, 40, 200, 255])))
                .write_to(&mut Cursor::new(&mut out), ImageFormat::WebP)
                .unwrap();
            fs::write(&webp_path, out).unwrap();
        }
        let gif_path = dir.path().join("4_anim.gif");
        {
            let mut out = Vec::new();
            DynamicImage::ImageRgba8(image::RgbaImage::from_pixel(20, 16, image::Rgba([20, 180, 90, 255])))
                .write_to(&mut Cursor::new(&mut out), ImageFormat::Gif)
                .unwrap();
            fs::write(&gif_path, out).unwrap();
        }
        let corrupt_png = dir.path().join("5_corrupt.png");
        fs::write(&corrupt_png, &png_bytes(12, 12, 255)[..20]).unwrap();
        let oversized_png = dir.path().join("6_oversized.png");
        {
            let mut f = fs::File::create(&oversized_png).unwrap();
            std::io::Write::write_all(&mut f, &png_bytes(4, 4, 255)).unwrap();
            f.set_len(MAX_DECODE_BYTES + 1).unwrap();
        }
        let notes_txt = dir.path().join("7_notes.txt");
        fs::write(&notes_txt, "hello world\n").unwrap();
        let bin_file = dir.path().join("8_data.bin");
        fs::write(&bin_file, &[0u8, 1, 2, 3, 255]).unwrap();
        let folder = dir.path().join("9_folder");
        fs::create_dir_all(&folder).unwrap();
        let missing = dir.path().join("10_missing.png");

        let paths = vec![
            opaque_png.display().to_string(),
            opaque_png.display().to_string(),
            trans_png.display().to_string(),
            corrupt_png.display().to_string(),
            jpg_path.display().to_string(),
            missing.display().to_string(),
            webp_path.display().to_string(),
            oversized_png.display().to_string(),
            gif_path.display().to_string(),
            folder.display().to_string(),
            notes_txt.display().to_string(),
            bin_file.display().to_string(),
            "relative.png".to_string(),
            opaque_png.display().to_string(),
        ];

        let par_store = AttachmentStore::new(dir.path().join("par_store"));
        let seq_store = AttachmentStore::new(dir.path().join("seq_store"));
        let par = par_store.stage_paths(&paths, "drop");
        let mut seq = StageOutcome::default();
        for raw in &paths {
            match seq_store.stage_path(raw, "drop") {
                Ok(Ok(s)) => seq.attachments.push(s),
                Ok(Err(f)) => seq.folders.push(f),
                Err(e) => seq.errors.push(e),
            }
        }

        assert_eq!(par.attachments.len(), seq.attachments.len());
        assert_eq!(par.folders, seq.folders);
        assert_eq!(par.errors, seq.errors);
        let unique_ids: HashSet<&str> = par.attachments.iter().map(|a| a.id.as_str()).collect();
        assert_eq!(unique_ids.len(), par.attachments.len(), "duplicate paths must receive unique ids");
        for (a, b) in par.attachments.iter().zip(seq.attachments.iter()) {
            assert_eq!(a.name, b.name);
            assert_eq!(a.mime_type, b.mime_type);
            assert_eq!(a.size, b.size);
            assert_eq!(a.kind, b.kind);
            assert_eq!(a.path, b.path);
            assert_eq!((a.width, a.height), (b.width, b.height));
            assert_eq!(a.thumbnail, b.thumbnail);
            assert_eq!(par_store.get(&a.id).as_ref(), Some(a));
        }
        // Corrupt and oversized images downgrade cleanly to File with no thumbnail.
        let corrupt_att = par.attachments.iter().find(|a| a.name == "5_corrupt.png").unwrap();
        assert_eq!(corrupt_att.kind, AttachmentKind::File);
        assert!(corrupt_att.thumbnail.is_none());
        let oversized_att = par.attachments.iter().find(|a| a.name == "6_oversized.png").unwrap();
        assert_eq!(oversized_att.kind, AttachmentKind::File);
        assert!(oversized_att.thumbnail.is_none());
        // Transparent PNG keeps PNG thumbnail; opaque PNG uses JPEG.
        let trans_att = par.attachments.iter().find(|a| a.name == "1_trans.png").unwrap();
        assert!(trans_att.thumbnail.as_deref().unwrap().starts_with("data:image/png;base64,"));
        let opaque_thumb = par.attachments[0].thumbnail.as_deref().unwrap();
        assert!(opaque_thumb.starts_with("data:image/jpeg;base64,"), "unexpected thumb: {opaque_thumb:.40}");
    }

    #[test]
    fn a_picture_gets_its_size_and_a_thumbnail() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let staged = store.stage_bytes("shot.png", &png_bytes(640, 360, 255), "screenshot").unwrap();
        assert_eq!(staged.kind, AttachmentKind::Image);
        assert_eq!((staged.width, staged.height), (Some(640), Some(360)));
        assert!(staged.owned);
        let thumb = staged.thumbnail.clone().expect("thumbnail");
        assert!(thumb.starts_with("data:image/jpeg;base64,"), "{thumb:.40}");
        assert!(thumb.len() < 20_000);

        // Transparent pictures keep their transparency.
        let clear = store.stage_bytes("logo.png", &png_bytes(64, 64, 0), "clipboard").unwrap();
        assert!(clear.thumbnail.unwrap().starts_with("data:image/png;base64,"));

        match store.preview(&staged.id).unwrap() {
            AttachmentPreview::Image { data_url } => assert!(data_url.starts_with("data:image/png;base64,")),
            other => panic!("unexpected preview {other:?}"),
        }

        let data = store.data_path(&staged.id);
        assert!(data.exists());
        store.discard(&staged.id);
        assert!(!data.exists(), "a file Iris made is removed with its record");
    }

    #[test]
    fn a_broken_picture_is_handed_over_as_a_file() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let mut broken = png_bytes(8, 8, 255);
        broken.truncate(20);
        let staged = store.stage_bytes("broken.png", &broken, "upload").unwrap();
        assert_eq!(staged.kind, AttachmentKind::File);
        assert!(staged.thumbnail.is_none());
        assert_eq!(store.preview(&staged.id).unwrap(), AttachmentPreview::None);
        assert!(store.stage_bytes("empty.txt", b"", "paste").is_err());
    }

    #[test]
    fn text_previews_are_cut_at_the_limit() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let staged = store.stage_bytes("pasted-text.txt", b"alpha\nbeta\n", "paste").unwrap();
        assert_eq!(
            store.preview(&staged.id).unwrap(),
            AttachmentPreview::Text { text: "alpha\nbeta\n".to_string(), truncated: false }
        );
        assert!(store.preview("att-unknown").is_err());
        assert!(store.preview("../config").is_err());
    }

    #[test]
    fn pruning_removes_only_old_unreferenced_files() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let kept = store.stage_bytes("kept.txt", b"kept", "paste").unwrap();
        let dropped = store.stage_bytes("dropped.txt", b"dropped", "paste").unwrap();
        fs::write(store.dir().join("unrelated.txt"), "left alone").unwrap();

        let keep: HashSet<String> = [kept.id.clone()].into();
        // Recent files survive even when nothing refers to them: a send may be in flight.
        assert_eq!(store.prune(&keep), 0);
        assert_eq!(store.prune_older_than(&keep, Duration::ZERO, Duration::ZERO), 1);
        assert!(store.get(&kept.id).is_some());
        assert!(store.get(&dropped.id).is_none());
        assert!(!store.data_path(&dropped.id).exists());
        assert!(store.dir().join("unrelated.txt").exists());
    }

    #[test]
    fn a_file_handed_over_by_path_outlives_its_record() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let inlined = store.stage_bytes("note.txt", b"inlined", "paste").unwrap();
        let handed = store.stage_bytes("blob.bin", &[0, 1, 2, 3], "clipboard").unwrap();
        store.release(&inlined.id, false);
        store.release(&handed.id, true);
        assert!(!store.data_path(&inlined.id).exists());
        assert!(store.get(&handed.id).is_none());
        assert!(store.data_path(&handed.id).exists(), "the agent may still open it");

        let none = HashSet::new();
        assert_eq!(store.prune_older_than(&none, Duration::ZERO, Duration::from_secs(3600)), 0);
        assert_eq!(store.prune_older_than(&none, Duration::ZERO, Duration::ZERO), 1);
        assert!(!store.data_path(&handed.id).exists());
    }

    #[test]
    fn the_uploaded_copy_is_recorded() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let staged = store.stage_bytes("report.pdf", b"%PDF-1.7 demo", "upload").unwrap();
        let copy = UploadedCopy {
            agent_id: "agent-alpha".to_string(),
            host_id: "host-remote".to_string(),
            path: "/srv/hermes/attachments/iris_0123456789ab_report.pdf".to_string(),
        };
        let updated = store.set_uploaded(&staged.id, copy.clone()).unwrap();
        assert_eq!(updated.uploaded, Some(copy.clone()));
        assert_eq!(store.get(&staged.id).unwrap().uploaded, Some(copy));
        assert!(store.set_uploaded("att-unknown", updated.uploaded.unwrap()).is_err());
    }

    #[test]
    fn ids_are_unique_and_path_safe() {
        let store = AttachmentStore::new(PathBuf::from("unused"));
        let a = store.new_id();
        let b = store.new_id();
        assert_ne!(a, b);
        assert!(is_safe_id(&a) && is_safe_id(&b));
        assert!(!is_safe_id("../x") && !is_safe_id("") && !is_safe_id("a/b"));
    }
}
