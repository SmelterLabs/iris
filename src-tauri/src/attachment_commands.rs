//! Tauri commands for attachments.
//!
//! The webview only ever holds an attachment's id, name, size and a small thumbnail. Files are
//! read, fitted, uploaded and sent from here, so file bytes and the gateway token stay in Rust.

use crate::attachment_host::{self, HostCapabilities};
use crate::attachment_send::{
    compose, hash_from_stored_path, listed_line, load_item, Composed, Item, Payload, SentImage, SentImageCache,
};
#[cfg(feature = "desktop")]
use crate::attachments::capture_target;
use crate::attachments::{
    list_capture_targets, read_clipboard, AttachmentKind, AttachmentPreview,
    AttachmentStore, CaptureTarget, ClipboardContent, StageOutcome, StagedAttachment, UploadedCopy,
};
use crate::deploy::is_local_base_url;
use crate::project_files::{self, ProjectFilesOutcome};
use crate::AppState;
use futures_util::{stream, StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
#[cfg(feature = "desktop")]
use std::time::Duration;
use crate::IrisState as State;
#[cfg(feature = "desktop")]
use tauri::WebviewWindow;
use tokio::task::AbortHandle;

/// Largest pasted or dropped text accepted as an attachment.
const MAX_STAGED_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// Maximum steer pictures uploaded concurrently over HTTP/1.1 to the bridge upload route,
/// matching standard per-host HTTP/1.1 connection pool limits.
const MAX_CONCURRENT_HTTP_IMAGE_UPLOADS: usize = 6;
/// Time the desktop gets to repaint after Iris hides itself for a capture.
#[cfg(feature = "desktop")]
const HIDE_SETTLE: Duration = Duration::from_millis(350);
const PROGRESS_EVENT: &str = "iris://attachment-progress";

pub struct AttachmentState {
    pub store: Arc<AttachmentStore>,
    pub sent: Arc<SentImageCache>,
    uploads: Mutex<HashMap<String, AbortHandle>>,
}

impl AttachmentState {
    pub fn beside_config(config_path: &Path) -> Self {
        let store = AttachmentStore::beside_config(config_path);
        let sent = SentImageCache::new(store.dir());
        Self {
            store: Arc::new(store),
            sent: Arc::new(sent),
            uploads: Mutex::new(HashMap::new()),
        }
    }

    fn cancel_upload(&self, id: &str) {
        if let Ok(mut uploads) = self.uploads.lock() {
            if let Some(handle) = uploads.remove(id) {
                handle.abort();
            }
        }
    }
}

async fn blocking<T, F>(work: F) -> Result<T, String>
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
{
    tokio::task::spawn_blocking(work).await.map_err(|e| e.to_string())
}

/// Stage files by path: files picked in the native dialog, dropped on the window, or chosen from
/// the recent list. The user's files stay where they are.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_stage_paths(
    attachments: State<'_, AttachmentState>,
    paths: Vec<String>,
    source: String,
) -> Result<StageOutcome, String> {
    let store = Arc::clone(&attachments.store);
    blocking(move || store.stage_paths(&paths, &source)).await
}

/// Stage text (a long paste) as a text attachment.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_stage_text(
    attachments: State<'_, AttachmentState>,
    name: String,
    text: String,
    source: String,
) -> Result<StagedAttachment, String> {
    if text.len() > MAX_STAGED_TEXT_BYTES {
        return Err("The text is too large to attach. Save it as a file and attach the file.".to_string());
    }
    let store = Arc::clone(&attachments.store);
    blocking(move || store.stage_bytes(&name, text.as_bytes(), &source).map_err(|e| e.message)).await?
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_read_clipboard(
    attachments: State<'_, AttachmentState>,
    image_name: String,
) -> Result<ClipboardContent, String> {
    let store = Arc::clone(&attachments.store);
    blocking(move || read_clipboard(&store, &image_name)).await?
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_capture_targets() -> Result<Vec<CaptureTarget>, String> {
    blocking(list_capture_targets).await?
}

/// Capture a screen or window. Iris hides itself first so it is not in the picture, and always
/// comes back, also when the capture fails.
#[cfg(feature = "desktop")]
#[tauri::command]
pub async fn attachments_capture(
    window: WebviewWindow,
    attachments: State<'_, AttachmentState>,
    kind: String,
    id: u32,
    name: String,
) -> Result<StagedAttachment, String> {
    let _ = window.hide();
    tokio::time::sleep(HIDE_SETTLE).await;
    let store = Arc::clone(&attachments.store);
    let captured = blocking(move || {
        let png = capture_target(&kind, id)?;
        store.stage_bytes(&name, &png, "screenshot").map_err(|e| e.message)
    })
    .await;
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    captured?
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_preview(
    attachments: State<'_, AttachmentState>,
    id: String,
) -> Result<AttachmentPreview, String> {
    let store = Arc::clone(&attachments.store);
    blocking(move || store.preview(&id)).await?
}

/// The staged attachments among `ids` that still exist, with their files. Used after a restart
/// to drop chips whose file has gone.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_lookup(
    attachments: State<'_, AttachmentState>,
    ids: Vec<String>,
) -> Result<Vec<StagedAttachment>, String> {
    let store = Arc::clone(&attachments.store);
    blocking(move || {
        ids.iter()
            .filter_map(|id| store.get(id))
            .filter(|staged| Path::new(&staged.path).is_file())
            .collect()
    })
    .await
}

/// Remove a chip: stop its upload, remove an uploaded copy from the host and forget it.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_discard(
    state: State<'_, AppState>,
    attachments: State<'_, AttachmentState>,
    id: String,
) -> Result<(), String> {
    attachments.cancel_upload(&id);
    if let Some(copy) = attachments.store.get(&id).and_then(|staged| staged.uploaded) {
        let cfg = state.snapshot_config()?;
        attachment_host::delete_upload(&state.gateway, &cfg, &copy.agent_id, &copy.path).await;
    }
    attachments.store.discard(&id);
    Ok(())
}

/// Clear staged attachments no saved draft refers to, and old copies of sent pictures.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_prune(
    attachments: State<'_, AttachmentState>,
    keep: Vec<String>,
) -> Result<(), String> {
    let store = Arc::clone(&attachments.store);
    let sent = Arc::clone(&attachments.sent);
    blocking(move || {
        let keep: HashSet<String> = keep.into_iter().collect();
        store.prune(&keep);
        sent.prune();
    })
    .await
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadProgress {
    id: String,
    sent: u64,
    total: u64,
}

struct AbortOnDrop(AbortHandle);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

/// Copy a staged file to the agent's host. Progress arrives as `iris://attachment-progress`
/// events. Resolves with the attachment, now carrying where its copy is.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_upload(
    state: State<'_, AppState>,
    attachments: State<'_, AttachmentState>,
    agent_id: String,
    id: String,
) -> Result<StagedAttachment, String> {
    let cfg = state.snapshot_config()?;
    let host_id = cfg
        .host_for_agent(&agent_id)
        .map(|(_, host)| host.id.clone())
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    let staged = attachments
        .store
        .get(&id)
        .ok_or_else(|| "This attachment is no longer available.".to_string())?;
    if staged.uploaded.as_ref().is_some_and(|copy| copy.agent_id == agent_id) {
        return Ok(staged);
    }
    attachments.cancel_upload(&id);

    let gateway = Arc::clone(&state.gateway);
    let emitter = state.event_emitter();
    let (progress_id, total) = (id.clone(), staged.size);
    let (aid, file) = (agent_id.clone(), staged.clone());
    let task = tokio::spawn(async move {
        attachment_host::upload_file(&gateway, &cfg, &aid, &file, move |sent| {
            emitter.emit(PROGRESS_EVENT, &UploadProgress { id: progress_id.clone(), sent, total });
        })
        .await
    });
    // The upload ends with the request that asked for it, also when that is dropped where it
    // waits: a browser that went away, or whose access ended.
    let _ends_with_request = AbortOnDrop(task.abort_handle());
    if let Ok(mut uploads) = attachments.uploads.lock() {
        uploads.insert(id.clone(), task.abort_handle());
    }
    let outcome = task.await;
    if let Ok(mut uploads) = attachments.uploads.lock() {
        uploads.remove(&id);
    }
    let path = match outcome {
        Ok(result) => result?,
        Err(err) if err.is_cancelled() => return Err("The upload was cancelled.".to_string()),
        Err(err) => return Err(err.to_string()),
    };
    match attachments.store.set_uploaded(&id, UploadedCopy { agent_id: agent_id.clone(), host_id, path: path.clone() }) {
        Ok(updated) => Ok(updated),
        Err(err) => {
            // The chip was removed while the file was on its way: do not leave the copy behind.
            let cfg = state.snapshot_config()?;
            attachment_host::delete_upload(&state.gateway, &cfg, &agent_id, &path).await;
            Err(err)
        }
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn attachments_cancel_upload(attachments: State<'_, AttachmentState>, id: String) {
    attachments.cancel_upload(&id);
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_capabilities(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<HostCapabilities, String> {
    let cfg = state.snapshot_config()?;
    if state.links.host_link_for_agent(&cfg, &agent_id).is_some() {
        return Ok(HostCapabilities {
            local: true,
            reachable: true,
            bridge: true,
            uploads: false,
            max_upload_bytes: None,
            project_files: true,
            vision_lookup: true,
            steer_attachments: true,
        });
    }
    attachment_host::host_capabilities(&state.gateway, &cfg, &agent_id).await
}

/// Whether the model accepts pictures: `true`, `false`, or `null` when the host cannot tell.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn attachments_model_vision(
    state: State<'_, AppState>,
    agent_id: String,
    provider: String,
    model: String,
) -> Result<Option<bool>, String> {
    let cfg = state.snapshot_config()?;
    if state.links.host_link_for_agent(&cfg, &agent_id).is_some() {
        return Ok(
            crate::native_gateway::model_supports_vision_native(
                &state, &cfg, &agent_id, &provider, &model,
            )
            .await
            .flatten(),
        );
    }
    Ok(attachment_host::model_supports_vision(&state.gateway, &cfg, &agent_id, &provider, &model).await)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn search_project_files(
    state: State<'_, AppState>,
    agent_id: String,
    root: String,
    query: String,
    limit: Option<usize>,
    show_hidden: Option<bool>,
) -> Result<ProjectFilesOutcome, String> {
    let cfg = state.snapshot_config()?;
    project_files::search_project_files(
        &state.gateway,
        &cfg,
        &agent_id,
        &root,
        &query,
        limit.unwrap_or(200),
        show_hidden.unwrap_or(false),
    )
    .await
}

// --- Sending ---------------------------------------------------------------------------------

/// One chip of the message being sent, in the order shown.
#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum SendItem {
    /// A staged attachment, by id.
    Staged { id: String },
    /// A file or folder of the project, named by its path on the agent's host.
    #[serde(rename_all = "camelCase")]
    Path { name: String, path: String, is_dir: bool },
    /// A web page, named by its address.
    Url { url: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnRequest {
    /// The body of `POST /v1/runs` without `input`.
    pub body: Value,
    pub text: String,
    #[serde(default)]
    pub items: Vec<SendItem>,
    /// The session's project folder on the agent's host; `@file:` mentions are resolved in it.
    pub cwd: Option<String>,
    pub idempotency_key: Option<String>,
    /// Set when a live voice call hands this request off: the recent spoken exchange, which
    /// the model reads and the stored message does not carry.
    #[serde(default)]
    pub voice_context: Option<String>,
    /// With `voice_context`: the words corrected a turn that had ended, and the voice already
    /// answered them aloud.
    #[serde(default)]
    pub voice_aside: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SendTurnResult {
    pub run_id: String,
    pub status: String,
    /// The message text exactly as sent. The transcript shows the message by reading this the
    /// same way it reads a stored message.
    pub input_text: String,
    pub images: Vec<SentImage>,
}

fn is_plain_host_path(path: &str) -> bool {
    let path = path.trim();
    !path.is_empty() && path.len() <= 4096 && !path.chars().any(|c| c.is_control())
}

/// Read every chip and build the request input. `on_this_computer` says whether the agent's host
/// is this computer.
pub fn prepare_turn(
    store: &AttachmentStore,
    text: &str,
    items: &[SendItem],
    cwd: Option<&str>,
    on_this_computer: bool,
    agent_id: &str,
) -> Result<(Composed, Vec<StagedAttachment>), String> {
    let mut loaded: Vec<Item> = Vec::with_capacity(items.len());
    let mut staged_items: Vec<StagedAttachment> = Vec::new();
    for item in items {
        match item {
            SendItem::Staged { id } => {
                let staged = store
                    .get(id)
                    .ok_or_else(|| "An attachment is no longer available. Remove it and attach it again.".to_string())?;
                loaded.push(load_item(&staged, on_this_computer, agent_id)?);
                staged_items.push(staged);
            }
            SendItem::Path { name, path, is_dir } => {
                if !is_plain_host_path(path) {
                    return Err(format!("\"{name}\" has a path Iris cannot send."));
                }
                loaded.push(Item {
                    name: name.clone(),
                    payload: Payload::HostPath { path: path.trim().to_string(), is_dir: *is_dir },
                });
            }
            SendItem::Url { url } => {
                loaded.push(Item { name: url.clone(), payload: Payload::Page { url: url.clone() } });
            }
        }
    }
    Ok((compose(text, loaded, cwd)?, staged_items))
}

/// Start a run whose message is built here from the typed text and the chips.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn send_turn(
    state: State<'_, AppState>,
    attachments: State<'_, AttachmentState>,
    agent_id: String,
    request: SendTurnRequest,
) -> Result<SendTurnResult, String> {
    let cfg = state.snapshot_config()?;
    let on_this_computer = cfg
        .host_for_agent(&agent_id)
        .map(|(_, host)| is_local_base_url(&host.base_url))
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    let _guard = if on_this_computer {
        Some(state.local_model_lock.try_read().map_err(|_| "A local model operation is in progress. Try again shortly.")?)
    } else { None };
    if !request.body.is_object() {
        return Err("The run request is not valid.".to_string());
    }

    let store = Arc::clone(&attachments.store);
    let SendTurnRequest { mut body, text, items, cwd, idempotency_key, voice_context, voice_aside } = request;
    let aid = agent_id.clone();
    let (composed, staged) = blocking(move || {
        prepare_turn(&store, &text, &items, cwd.as_deref(), on_this_computer, &aid)
    })
    .await??;

    let Composed { input, input_text, images } = composed;
    // Phase 5: a host uses EITHER the native gateway connection OR the explicit legacy HTTP API
    // mode — never silently falling back from native to `:8642`.
    let session_id = body.get("session_id").and_then(Value::as_str).map(str::to_string);
    let (run_id, status) = if crate::session_link::session_uses_link(&cfg, &agent_id) {
        let session_id = session_id
            .as_deref()
            .ok_or_else(|| "A session id is required to send a turn.".to_string())?;
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            crate::session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        let pick = state.gateway.session_model_choice(&agent_id, session_id).map(|choice| {
            crate::session_link::ModelPick {
                model: choice.model,
                provider: choice.provider,
                effort: choice
                    .model_options
                    .as_ref()
                    .and_then(|options| options.get("reasoning_effort"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            }
        });
        let pictures = images
            .iter()
            .map(|image| crate::session_link::OutgoingImage {
                name: image.name.clone(),
                mime: image.mime.clone(),
                bytes: image.bytes.clone(),
            })
            .collect();
        let submission = idempotency_key
            .as_deref()
            .map(str::trim)
            .filter(|key| !key.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| format!("iris-{}", crate::attachment_send::image_hash(input_text.as_bytes())));
        let sent = match voice_context.as_deref() {
            Some(context) => {
                let voice = crate::session_link::VoiceTurn { context, correction: voice_aside };
                link.send_voice_turn(session_id, &input_text, pick.as_ref(), &submission, voice).await
            }
            None => link.send_turn(session_id, &input_text, pictures, pick.as_ref(), &submission).await,
        };
        sent.map_err(|e| match e {
                crate::session_link::LinkError::Unavailable(reason) => {
                    crate::session_link::format_native_unavailable_error(&reason)
                }
                other => other.to_string(),
            })?
    } else if voice_context.is_some() {
        return Err("Live voice needs a host that uses the session connection.".to_string());
    } else {
        body["input"] = input;
        let answer = state
            .gateway
            .start_run(&cfg, &agent_id, &body, idempotency_key.as_deref())
            .await
            .map_err(|e| e.to_string())?;
        let run_id = answer
            .get("run_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "The gateway did not return a run id.".to_string())?
            .to_string();
        let status = answer.get("status").and_then(Value::as_str).unwrap_or("started").to_string();
        (run_id, status)
    };
    drop(body);

    // The message is on its way: keep a small copy of each picture for the transcript, and let
    // go of the staged files.
    let store = Arc::clone(&attachments.store);
    let sent = Arc::clone(&attachments.sent);
    let images = blocking(move || {
        let sent_images: Vec<SentImage> = images
            .iter()
            .map(|image| {
                let hash = image.hash();
                SentImage { thumbnail: sent.store(&hash, &image.bytes), hash, name: image.name.clone() }
            })
            .collect();
        for item in &staged {
            // A file Iris made that the agent was pointed at by path must stay readable.
            let by_path = on_this_computer && item.kind == AttachmentKind::File;
            store.release(&item.id, by_path);
        }
        sent_images
    })
    .await?;

    Ok(SendTurnResult { run_id, status, input_text, images })
}

// --- Steering with attachments --------------------------------------------------------------

/// Opens the list of pictures a steer names by path. The agent reads them with its vision tool.
pub const PICTURES_BLOCK_HEADER: &str =
    "[Attached pictures: these image files are on your host. Look at each one with your vision tool (vision_analyze) before you continue.]";
pub const PICTURES_BLOCK_FOOTER: &str = "[End of attached pictures]";
/// The longest steer Iris sends, in characters. The HTTP API cuts a steer's text at 65,536
/// characters without saying so; a steer that would be cut is refused instead.
pub const MAX_STEER_CHARS: usize = 64_000;
pub const STEER_TOO_LONG: &str =
    "This is too long to add to a running turn. Stop the run to send it as a message, or attach large text as a file.";

/// The body of a `steer_run` command.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SteerBody {
    #[serde(default)]
    pub input: String,
    #[serde(default)]
    pub items: Vec<SendItem>,
    /// The session's project folder on the agent's host; `@file:` mentions are resolved in it.
    #[serde(default)]
    pub cwd: Option<String>,
}

/// Read a steer body. `items` that are not the chips the composer sends are refused, so nothing
/// is dropped on the way.
pub fn read_steer_body(body: &Value) -> Result<SteerBody, String> {
    // Attachments are named only as chips (`items`); anything else would not reach the agent.
    if body.get("attachments").and_then(Value::as_array).is_some_and(|list| !list.is_empty()) {
        return Err("These attachments cannot be added to a running turn. Remove them and attach them again.".to_string());
    }
    serde_json::from_value::<SteerBody>(body.clone())
        .map_err(|_| "These attachments cannot be added to a running turn. Remove them and attach them again.".to_string())
}

/// The file name a picture is stored under on the host: its own name with the extension of what
/// is sent (a fitted picture can be a different format).
fn picture_file_name(name: &str, mime: &str) -> String {
    let ext = match mime {
        "image/jpeg" => "jpg",
        "image/gif" => "gif",
        "image/webp" => "webp",
        _ => "png",
    };
    let stem = Path::new(name).file_stem().and_then(|s| s.to_str()).filter(|s| !s.trim().is_empty()).unwrap_or("picture");
    format!("{stem}.{ext}")
}

/// The steer text: what `compose` built, then one line per picture with its path on the host.
pub fn steer_text_with_pictures(input_text: &str, pictures: &[(String, String, String)]) -> Result<String, String> {
    let mut text = input_text.to_string();
    if !pictures.is_empty() {
        let lines: Vec<String> = pictures
            .iter()
            .map(|(name, mime, path)| {
                let name = name.replace('\\', "\\\\").replace('"', "\\\"");
                listed_line("picture", &name, Some(mime.clone()), path)
            })
            .collect();
        if !text.is_empty() {
            text.push_str("\n\n");
        }
        text.push_str(&format!("{PICTURES_BLOCK_HEADER}\n{}\n{PICTURES_BLOCK_FOOTER}", lines.join("\n")));
    }
    if text.trim().is_empty() {
        return Err("There is nothing to send.".to_string());
    }
    if text.chars().count() > MAX_STEER_CHARS {
        return Err(STEER_TOO_LONG.to_string());
    }
    Ok(text)
}

/// Turn a steer with chips into the text a running turn takes, and put its pictures on the
/// agent's host first. A Hermes steer reaches the agent as text only, so the chips become text
/// the way a message's do (a text file written in, other files by their path on the host) and
/// each picture is named by its path there. Answers with the text and the staged attachments to
/// let go of once the steer is accepted. Fails, before anything is steered, rather than drop a chip.
pub async fn steer_text_with_attachments(
    state: &AppState,
    attachments: &AttachmentState,
    agent_id: &str,
    run_id: &str,
    body: SteerBody,
) -> Result<(String, Vec<StagedAttachment>, bool), String> {
    let cfg = state.snapshot_config()?;
    let on_this_computer = cfg
        .host_for_agent(agent_id)
        .map(|(_, host)| is_local_base_url(&host.base_url))
        .ok_or_else(|| "This agent no longer exists.".to_string())?;
    let store = Arc::clone(&attachments.store);
    let aid = agent_id.to_string();
    let SteerBody { input, items, cwd } = body;
    let (composed, staged) =
        blocking(move || prepare_turn(&store, &input, &items, cwd.as_deref(), on_this_computer, &aid)).await??;
    let Composed { input_text, images, .. } = composed;
    // The text alone already too long: refuse before anything is put on the host.
    steer_text_with_pictures(&input_text, &[])?;

    let pictures: Vec<(String, String, String)> = if crate::session_link::session_uses_link(&cfg, agent_id) {
        let link = state.links.link(&cfg, agent_id).ok_or_else(|| {
            crate::session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        let outgoing: Vec<crate::session_link::OutgoingImage> = images
            .iter()
            .map(|image| crate::session_link::OutgoingImage {
                name: picture_file_name(&image.name, &image.mime),
                mime: image.mime.clone(),
                bytes: image.bytes.clone(),
            })
            .collect();
        let stored = link.stage_steer_images(run_id, &outgoing).await.map_err(|e| match e {
            crate::session_link::LinkError::Unavailable(reason) => {
                crate::session_link::format_native_unavailable_error(&reason)
            }
            other => other.to_string(),
        })?;
        images.into_iter().zip(stored).map(|(image, (path, mime))| (image.name, mime, path)).collect()
    } else if images.len() <= 1 {
        let mut uploaded = Vec::with_capacity(images.len());
        if let Some(image) = images.into_iter().next() {
            let file_name = picture_file_name(&image.name, &image.mime);
            let path = attachment_host::upload_picture(&state.gateway, &cfg, agent_id, &file_name, image.bytes).await?;
            uploaded.push((image.name, image.mime, path));
        }
        uploaded
    } else {
        let gateway = &state.gateway;
        let cfg = &cfg;
        let futs: Vec<_> = images
            .into_iter()
            .map(|image| async move {
                let file_name = picture_file_name(&image.name, &image.mime);
                let path = attachment_host::upload_picture(gateway, cfg, agent_id, &file_name, image.bytes).await?;
                Ok::<_, String>((image.name, image.mime, path))
            })
            .collect();
        stream::iter(futs)
            .buffered(MAX_CONCURRENT_HTTP_IMAGE_UPLOADS)
            .try_collect()
            .await?
    };
    let text = steer_text_with_pictures(&input_text, &pictures)?;
    Ok((text, staged, on_this_computer))
}

/// Let go of the staged files of a steer the gateway accepted, as `send_turn` does for a message.
pub async fn release_steered(attachments: &AttachmentState, staged: Vec<StagedAttachment>, on_this_computer: bool) {
    let store = Arc::clone(&attachments.store);
    let _ = blocking(move || {
        for item in &staged {
            // A file Iris made that the agent was pointed at by path must stay readable.
            let by_path = on_this_computer && item.kind == AttachmentKind::File;
            store.release(&item.id, by_path);
        }
    })
    .await;
}

/// A picture of a stored message, found by the path the gateway recorded for it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StoredImage {
    pub path: String,
    pub hash: Option<String>,
    pub thumbnail: Option<String>,
}

pub fn stored_images(cache: &SentImageCache, paths: &[String], on_this_computer: bool) -> Vec<StoredImage> {
    paths
        .iter()
        .map(|path| {
            let hash = hash_from_stored_path(path);
            let thumbnail = hash.as_deref().and_then(|hash| {
                cache.thumbnail(hash).or_else(|| {
                    on_this_computer.then(|| cache.adopt_from_disk(hash, path)).flatten()
                })
            });
            StoredImage { path: path.clone(), hash, thumbnail }
        })
        .collect()
}

/// Thumbnails for the pictures of stored messages. A picture sent from this Iris is in its local
/// copy; one recorded by a gateway on this computer is read from the recorded path; anything else
/// has no thumbnail and the transcript shows a named placeholder.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn sent_image_thumbnails(
    state: State<'_, AppState>,
    attachments: State<'_, AttachmentState>,
    agent_id: String,
    paths: Vec<String>,
) -> Result<Vec<StoredImage>, String> {
    let cfg = state.snapshot_config()?;
    let on_this_computer = cfg
        .host_for_agent(&agent_id)
        .map(|(_, host)| is_local_base_url(&host.base_url))
        .unwrap_or(false);
    let cache = Arc::clone(&attachments.sent);
    blocking(move || stored_images(&cache, &paths[..paths.len().min(200)], on_this_computer)).await
}

/// The larger view of a sent picture, as a `data:` URL.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn sent_image_preview(
    attachments: State<'_, AttachmentState>,
    hash: String,
) -> Result<Option<String>, String> {
    let cache = Arc::clone(&attachments.sent);
    blocking(move || cache.preview(&hash)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attachment_send::{DEFAULT_IMAGE_PROMPT, FILES_BLOCK_FOOTER, FILES_BLOCK_HEADER};
    use tempfile::tempdir;

    fn tiny_png() -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(4, 3, image::Rgba([200, 30, 30, 255]));
        let mut out = Vec::new();
        image::DynamicImage::ImageRgba8(image)
            .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
            .unwrap();
        out
    }

    /// The command takes a plain `AppState` only in the web build.
    #[cfg(not(feature = "desktop"))]
    #[tokio::test]
    async fn an_upload_to_an_agents_host_ends_with_the_request_that_asked_for_it() {
        use tokio::io::AsyncReadExt;
        // A host that takes the connection and never answers.
        let host = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dir = tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let config = serde_json::json!({
            "version": 1, "projects": [],
            "hosts": [{ "id": "host-remote", "name": "Remote", "baseUrl": format!("http://{}", host.local_addr().unwrap()),
                        "secretRef": "iris:host:host-remote", "sessionConnection": "api" }],
            "agents": [{ "id": "agent-alpha", "hostId": "host-remote", "profile": null, "name": "Alpha", "color": "#6366f1" }],
        });
        std::fs::write(&config_path, config.to_string()).unwrap();
        let state = AppState::load_headless(Some(config_path.clone())).unwrap();
        state.gateway.secret_store().set_secret("iris:host:host-remote", "test-secret-123456").unwrap();
        let attachments = AttachmentState::beside_config(&config_path);
        let staged = attachments.store.stage_bytes("notes.txt", b"alpha", "upload").unwrap();

        let upload = attachments_upload(State(&state), State(&attachments), "agent-alpha".to_string(), staged.id);
        let mut connection = tokio::select! {
            outcome = upload => panic!("the upload did not wait for the host: {outcome:?}"),
            accepted = host.accept() => accepted.unwrap().0,
        };
        // The request is gone by now. The upload must not go on without it.
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut sent = Vec::new();
            let _ = connection.read_to_end(&mut sent).await;
        })
        .await;
        assert!(ended.is_ok(), "the upload outlived its request");
    }

    #[test]
    fn send_items_are_read_from_the_webview_shape() {
        let items: Vec<SendItem> = serde_json::from_value(serde_json::json!([
            {"type": "staged", "id": "att-1"},
            {"type": "path", "name": "app.ts", "path": "/workspace/demo-app/src/app.ts", "isDir": false},
            {"type": "url", "url": "https://example.test/guide"}
        ]))
        .unwrap();
        assert_eq!(items[0], SendItem::Staged { id: "att-1".to_string() });
        assert_eq!(
            items[1],
            SendItem::Path {
                name: "app.ts".to_string(),
                path: "/workspace/demo-app/src/app.ts".to_string(),
                is_dir: false
            }
        );
        assert_eq!(items[2], SendItem::Url { url: "https://example.test/guide".to_string() });
        let dir = tempfile::tempdir().unwrap();
        let (composed, staged) = prepare_turn(
            &AttachmentStore::new(dir.path().join("attachments")),
            "Read this",
            &items[2..],
            None,
            false,
            "agent-alpha",
        )
        .unwrap();
        assert!(composed.input_text.ends_with("- @url:https://example.test/guide
[End of attached web pages]"));
        assert!(staged.is_empty());
    }

    #[test]
    fn a_turn_is_built_from_chips_in_order() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let picture = store.stage_bytes("shot.png", &tiny_png(), "clipboard").unwrap();
        let notes = store.stage_bytes("notes.txt", b"alpha\nbeta", "upload").unwrap();
        let items = vec![
            SendItem::Staged { id: picture.id.clone() },
            SendItem::Staged { id: notes.id.clone() },
            SendItem::Path {
                name: "src".to_string(),
                path: "/workspace/demo-app/src".to_string(),
                is_dir: true,
            },
        ];
        let (composed, staged) = prepare_turn(
            &store,
            "Review @file:README.md",
            &items,
            Some("/workspace/demo-app"),
            false,
            "agent-alpha",
        )
        .unwrap();
        assert_eq!(staged.len(), 2);
        assert_eq!(composed.images.len(), 1);
        let text = &composed.input_text;
        assert!(text.starts_with("Review @README.md\n\n--- Attached file: notes.txt ---\nalpha\nbeta\n"), "{text}");
        assert!(text.contains(FILES_BLOCK_HEADER) && text.ends_with(FILES_BLOCK_FOOTER));
        assert!(text.contains("- folder \"src\": /workspace/demo-app/src"));
        assert!(text.contains("- file \"README.md\": /workspace/demo-app/README.md"));
        let content = composed.input[0]["content"].as_array().unwrap();
        assert_eq!(content[0]["text"], *text);
        assert!(content[1]["image_url"]["url"].as_str().unwrap().starts_with("data:image/png;base64,"));
    }

    #[test]
    fn a_picture_alone_gets_the_default_question() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let picture = store.stage_bytes("shot.png", &tiny_png(), "screenshot").unwrap();
        let (composed, _) =
            prepare_turn(&store, "  ", &[SendItem::Staged { id: picture.id }], None, true, "agent-alpha").unwrap();
        assert_eq!(composed.input_text, DEFAULT_IMAGE_PROMPT);
    }

    #[test]
    fn a_turn_is_refused_with_a_reason() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let gone = prepare_turn(&store, "hi", &[SendItem::Staged { id: "att-missing".to_string() }], None, true, "agent-alpha");
        assert!(gone.unwrap_err().contains("no longer available"));

        // A plain file for an agent on another computer must be uploaded first.
        let archive = store.stage_bytes("data.bin", &[0u8, 159, 146, 150, 0, 1, 2, 3], "upload").unwrap();
        assert_eq!(archive.kind, AttachmentKind::File);
        let items = [SendItem::Staged { id: archive.id.clone() }];
        let waiting = prepare_turn(&store, "hi", &items, None, false, "agent-alpha");
        assert!(waiting.unwrap_err().contains("has not been uploaded"));

        store
            .set_uploaded(
                &archive.id,
                UploadedCopy {
                    agent_id: "agent-alpha".to_string(),
                    host_id: "host-remote".to_string(),
                    path: "/srv/hermes/attachments/iris_0123456789ab_data.bin".to_string(),
                },
            )
            .unwrap();
        let (composed, _) = prepare_turn(&store, "hi", &items, None, false, "agent-alpha").unwrap();
        assert!(composed.input_text.contains("/srv/hermes/attachments/iris_0123456789ab_data.bin"));
        // The copy belongs to one agent's host; another agent needs its own.
        assert!(prepare_turn(&store, "hi", &items, None, false, "agent-beta").is_err());

        let odd = [SendItem::Path { name: "x".to_string(), path: "/workspace/a\nb".to_string(), is_dir: false }];
        assert!(prepare_turn(&store, "hi", &odd, None, true, "agent-alpha").unwrap_err().contains("cannot send"));
        assert!(prepare_turn(&store, " ", &[], None, true, "agent-alpha").is_err());
    }

    #[test]
    fn a_steer_body_names_chips_only() {
        let body = read_steer_body(&serde_json::json!({
            "input": "Match this",
            "items": [{"type": "staged", "id": "att-1"}],
            "cwd": "/workspace/demo-app",
            "spoken": false
        }))
        .unwrap();
        assert_eq!(body.input, "Match this");
        assert_eq!(body.items, vec![SendItem::Staged { id: "att-1".to_string() }]);
        assert_eq!(body.cwd.as_deref(), Some("/workspace/demo-app"));
        // A chip Iris does not know, or attachments in another spelling, are refused, not dropped.
        assert!(read_steer_body(&serde_json::json!({"input": "x", "items": [{"id": "shot"}]})).is_err());
        assert!(read_steer_body(&serde_json::json!({"input": "x", "attachments": [{"path": "/a.png"}]})).is_err());
        assert!(read_steer_body(&serde_json::json!({"input": "x", "attachments": []})).is_ok());
    }

    #[test]
    fn a_steer_names_each_picture_by_its_path_on_the_host() {
        let pictures = vec![
            ("shot.png".to_string(), "image/png".to_string(), "/srv/hermes/cache/images/upload_1.png".to_string()),
            ("say \"hi\".jpg".to_string(), "image/jpeg".to_string(), "/srv/hermes/cache/iris-pictures/iris_ab_x.jpg".to_string()),
        ];
        let text = steer_text_with_pictures("Match this layout", &pictures).unwrap();
        assert_eq!(
            text,
            format!(
                "Match this layout\n\n{PICTURES_BLOCK_HEADER}\n- picture \"shot.png\" (image/png): /srv/hermes/cache/images/upload_1.png\n- picture \"say \\\"hi\\\".jpg\" (image/jpeg): /srv/hermes/cache/iris-pictures/iris_ab_x.jpg\n{PICTURES_BLOCK_FOOTER}"
            )
        );
        // A reference in a picture's name is made inert: a gateway can read a steer as a message.
        let named = [("a @diff.png".to_string(), "image/png".to_string(), "/cache/iris_ab_a @diff.png".to_string())];
        assert_eq!(
            steer_text_with_pictures("", &named).unwrap(),
            format!("{PICTURES_BLOCK_HEADER}\n- picture \"a \u{FF20}diff.png\" (image/png, \u{FF20} stands for @): /cache/iris_ab_a \u{FF20}diff.png\n{PICTURES_BLOCK_FOOTER}")
        );
        assert_eq!(steer_text_with_pictures("", &[]), Err("There is nothing to send.".to_string()));
        let long = "x".repeat(MAX_STEER_CHARS + 1);
        assert_eq!(steer_text_with_pictures(&long, &[]), Err(STEER_TOO_LONG.to_string()));
        assert_eq!(picture_file_name("shot.png", "image/jpeg"), "shot.jpg");
        assert_eq!(picture_file_name("", "image/png"), "picture.png");
    }

    #[test]
    fn a_steer_with_chips_is_built_like_a_message() {
        let dir = tempdir().unwrap();
        let store = AttachmentStore::new(dir.path().join("attachments"));
        let notes = store.stage_bytes("notes.txt", b"alpha", "upload").unwrap();
        let picture = store.stage_bytes("shot.png", &tiny_png(), "clipboard").unwrap();
        let items = [SendItem::Staged { id: notes.id }, SendItem::Staged { id: picture.id }];
        let (composed, _) = prepare_turn(&store, "", &items, None, true, "agent-alpha").unwrap();
        // The text file travels in the text; the picture is left to be named by its path.
        assert!(composed.input_text.contains("--- Attached file: notes.txt ---\nalpha"));
        assert_eq!(composed.images.len(), 1);
        let text = steer_text_with_pictures(&composed.input_text, &[(
            "shot.png".to_string(),
            "image/png".to_string(),
            "/cache/images/upload_1.png".to_string(),
        )])
        .unwrap();
        assert!(text.ends_with(&format!("- picture \"shot.png\" (image/png): /cache/images/upload_1.png\n{PICTURES_BLOCK_FOOTER}")));
    }

    #[test]
    fn stored_pictures_are_found_by_the_recorded_name() {
        let dir = tempdir().unwrap();
        let cache = SentImageCache::new(&dir.path().join("attachments"));
        let png = tiny_png();
        let hash = crate::attachment_send::image_hash(&png);
        let thumb = cache.store(&hash, &png).expect("stored");

        // Sent from this Iris: found for any host, by the name alone.
        let remote_path = format!("/srv/hermes/cache/documents/native-inputs/{hash}00/api_{hash}.png");
        let found = stored_images(&cache, &[remote_path.clone(), "/srv/other/picture.png".to_string()], false);
        assert_eq!(found[0].hash.as_deref(), Some(hash.as_str()));
        assert_eq!(found[0].thumbnail.as_deref(), Some(thumb.as_str()));
        assert_eq!(found[1], StoredImage { path: "/srv/other/picture.png".to_string(), hash: None, thumbnail: None });

        // Recorded by a gateway on this computer but not sent from here: read from the path.
        let other = {
            let image = image::RgbaImage::from_pixel(5, 5, image::Rgba([10, 120, 220, 255]));
            let mut out = Vec::new();
            image::DynamicImage::ImageRgba8(image)
                .write_to(&mut std::io::Cursor::new(&mut out), image::ImageFormat::Png)
                .unwrap();
            out
        };
        let other_hash = crate::attachment_send::image_hash(&other);
        let on_disk = dir.path().join(format!("api_{other_hash}.png"));
        std::fs::write(&on_disk, &other).unwrap();
        let path = on_disk.display().to_string();
        assert!(stored_images(&cache, &[path.clone()], false)[0].thumbnail.is_none());
        assert!(stored_images(&cache, &[path], true)[0].thumbnail.is_some());
    }

    fn http_steer_fixture(base_url: &str, count: usize) -> (tempfile::TempDir, AppState, AttachmentState, SteerBody) {
        let dir = tempdir().unwrap();
        let config_path = dir.path().join("config.json");
        let config = serde_json::json!({
            "version": 1, "projects": [],
            "hosts": [{ "id": "host-remote", "name": "Remote", "baseUrl": base_url,
                        "secretRef": "iris:host:host-remote", "sessionConnection": "api" }],
            "agents": [{ "id": "agent-alpha", "hostId": "host-remote", "profile": null, "name": "Alpha", "color": "#6366f1" }],
        });
        std::fs::write(&config_path, config.to_string()).unwrap();
        let state = AppState::load_headless(Some(config_path.clone())).unwrap();
        state.gateway.secret_store().set_secret("iris:host:host-remote", "test-secret-123456").unwrap();
        let attachments = AttachmentState::beside_config(&config_path);
        let png = tiny_png();
        let mut items = Vec::with_capacity(count);
        for i in 0..count {
            let staged = attachments.store.stage_bytes(&format!("pic-{i}.png"), &png, "upload").unwrap();
            items.push(SendItem::Staged { id: staged.id });
        }
        let body = SteerBody { input: "Review these".to_string(), items, cwd: None };
        (dir, state, attachments, body)
    }

    #[tokio::test]
    async fn http_steer_uploads_pictures_concurrently_bounded_in_input_order() {
        use axum::extract::{Query, State as AxumState};
        use axum::http::StatusCode;
        use axum::routing::put;
        use axum::{Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Clone)]
        struct MockUpload {
            calls: Arc<AtomicUsize>,
            in_flight: Arc<AtomicUsize>,
            peak: Arc<AtomicUsize>,
            wave_barrier: Arc<tokio::sync::Barrier>,
            reverse_gates: Arc<Vec<tokio::sync::Notify>>,
            use_barrier: Arc<std::sync::atomic::AtomicBool>,
        }

        async fn upload_handler(
            AxumState(st): AxumState<MockUpload>,
            Query(q): Query<HashMap<String, String>>,
            body: axum::body::Bytes,
        ) -> (StatusCode, Json<Value>) {
            let name = q.get("name").cloned().unwrap_or_else(|| "pic.png".to_string());
            let call_idx = st.calls.fetch_add(1, Ordering::SeqCst);
            let active = st.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
            st.peak.fetch_max(active, Ordering::SeqCst);
            if st.use_barrier.load(Ordering::SeqCst) && call_idx < MAX_CONCURRENT_HTTP_IMAGE_UPLOADS {
                tokio::time::timeout(std::time::Duration::from_secs(3), st.wave_barrier.wait())
                    .await
                    .expect("first HTTP upload wave must run concurrently");
                let idx: usize = name
                    .trim_start_matches("pic-")
                    .trim_end_matches(".png")
                    .parse()
                    .expect("index");
                if idx < MAX_CONCURRENT_HTTP_IMAGE_UPLOADS - 1 {
                    st.reverse_gates[idx].notified().await;
                }
                if idx > 0 {
                    st.reverse_gates[idx - 1].notify_one();
                }
            }
            st.in_flight.fetch_sub(1, Ordering::SeqCst);
            (
                StatusCode::CREATED,
                Json(serde_json::json!({
                    "path": format!("/srv/hermes/cache/iris-pictures/{name}"),
                    "name": name,
                    "size": body.len(),
                })),
            )
        }

        let st = MockUpload {
            calls: Arc::new(AtomicUsize::new(0)),
            in_flight: Arc::new(AtomicUsize::new(0)),
            peak: Arc::new(AtomicUsize::new(0)),
            wave_barrier: Arc::new(tokio::sync::Barrier::new(MAX_CONCURRENT_HTTP_IMAGE_UPLOADS)),
            reverse_gates: Arc::new((0..MAX_CONCURRENT_HTTP_IMAGE_UPLOADS).map(|_| tokio::sync::Notify::new()).collect()),
            use_barrier: Arc::new(std::sync::atomic::AtomicBool::new(false)),
        };
        let app = Router::new().route("/api/iris/attachments/uploads", put(upload_handler)).with_state(st.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let srv = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        // Single-image fast path: exactly 1 upload, peak concurrency 1.
        {
            let (_dir, state, attachments, body) = http_steer_fixture(&base_url, 1);
            let (text, _, _) = steer_text_with_attachments(&state, &attachments, "agent-alpha", "run-1", body)
                .await
                .expect("single http steer");
            assert!(text.contains("- picture \"pic-0.png\" (image/png): /srv/hermes/cache/iris-pictures/pic-0.png"));
            assert_eq!(st.calls.load(Ordering::SeqCst), 1);
            assert_eq!(st.peak.load(Ordering::SeqCst), 1);
        }

        // 10 pictures: wave 1 fills all 6 concurrent HTTP slots and replies in reversed order;
        // final steer text still preserves exact input order pic-0..pic-9 and respects bound 6.
        st.calls.store(0, Ordering::SeqCst);
        st.peak.store(0, Ordering::SeqCst);
        st.use_barrier.store(true, Ordering::SeqCst);
        let (_dir, state, attachments, body) = http_steer_fixture(&base_url, 10);
        let (text, _, _) = steer_text_with_attachments(&state, &attachments, "agent-alpha", "run-1", body)
            .await
            .expect("10-picture http steer");
        assert_eq!(st.calls.load(Ordering::SeqCst), 10);
        assert_eq!(st.peak.load(Ordering::SeqCst), MAX_CONCURRENT_HTTP_IMAGE_UPLOADS);
        let mut cursor = 0usize;
        for i in 0..10 {
            let needle = format!("- picture \"pic-{i}.png\" (image/png): /srv/hermes/cache/iris-pictures/pic-{i}.png");
            let found = text[cursor..].find(&needle).unwrap_or_else(|| panic!("missing {needle} in order: {text}"));
            cursor += found + needle.len();
        }
        srv.abort();
    }

    #[tokio::test]
    async fn http_steer_propagates_mid_batch_upload_error_and_stops_queued_tail() {
        use axum::extract::{Query, State as AxumState};
        use axum::http::StatusCode;
        use axum::routing::put;
        use axum::{Json, Router};
        use std::sync::atomic::{AtomicUsize, Ordering};

        #[derive(Clone)]
        struct FailState {
            calls: Arc<AtomicUsize>,
            barrier: Arc<tokio::sync::Barrier>,
        }

        async fn fail_handler(
            AxumState(st): AxumState<FailState>,
            Query(q): Query<HashMap<String, String>>,
            body: axum::body::Bytes,
        ) -> (StatusCode, Json<Value>) {
            let name = q.get("name").cloned().unwrap_or_default();
            let idx = st.calls.fetch_add(1, Ordering::SeqCst);
            if idx < MAX_CONCURRENT_HTTP_IMAGE_UPLOADS {
                let _ = tokio::time::timeout(std::time::Duration::from_secs(3), st.barrier.wait()).await;
            }
            if name == "pic-3.png" || name == "pic-4.png" {
                return (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(serde_json::json!({
                        "error": { "message": "too big", "type": "iris_bridge_error", "code": "too_large" }
                    })),
                );
            }
            (
                StatusCode::CREATED,
                Json(serde_json::json!({
                    "path": format!("/srv/hermes/cache/iris-pictures/{name}"),
                    "name": name,
                    "size": body.len(),
                })),
            )
        }

        let st = FailState {
            calls: Arc::new(AtomicUsize::new(0)),
            barrier: Arc::new(tokio::sync::Barrier::new(MAX_CONCURRENT_HTTP_IMAGE_UPLOADS)),
        };
        let app = Router::new().route("/api/iris/attachments/uploads", put(fail_handler)).with_state(st.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base_url = format!("http://{}", listener.local_addr().unwrap());
        let srv = tokio::spawn(async move { let _ = axum::serve(listener, app).await; });

        let (_dir, state, attachments, body) = http_steer_fixture(&base_url, 10);
        let err = steer_text_with_attachments(&state, &attachments, "agent-alpha", "run-1", body)
            .await
            .expect_err("mid-batch upload failure must error");
        assert!(err.contains("pic-3.png"), "expected first failing image pic-3.png, got: {err}");
        assert!(
            st.calls.load(Ordering::SeqCst) < 10,
            "queued tail pictures must not all be dispatched after mid-batch failure"
        );
        srv.abort();

        // Dropped HTTP connection mid-batch returns a clean host error without hanging.
        let drop_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let drop_url = format!("http://{}", drop_listener.local_addr().unwrap());
        let drop_srv = tokio::spawn(async move {
            loop {
                let Ok((mut sock, _)) = drop_listener.accept().await else { return };
                tokio::spawn(async move {
                    use tokio::io::AsyncReadExt;
                    let mut buf = [0u8; 2048];
                    let _ = sock.read(&mut buf).await;
                    drop(sock);
                });
            }
        });
        let (_dir2, state2, attachments2, body2) = http_steer_fixture(&drop_url, 6);
        let drop_err = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            steer_text_with_attachments(&state2, &attachments2, "agent-alpha", "run-2", body2),
        )
        .await
        .expect("must not hang on dropped HTTP connection")
        .expect_err("dropped HTTP upload must error");
        assert!(drop_err.contains("did not answer"), "unexpected drop error: {drop_err}");
        drop_srv.abort();
    }
}
