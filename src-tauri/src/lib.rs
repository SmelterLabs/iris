pub mod account_pool;
pub mod account_usage;
pub mod custom_endpoints;
#[cfg(feature = "desktop")]
pub mod local_models;
pub mod agent_models;
pub mod attachment_commands;
pub mod attachment_host;
pub mod attachment_send;
pub mod attachments;
pub mod background_tasks;
#[cfg(test)]
mod bridge_fingerprint;
pub mod bridge_plugin;
pub mod bridge_update;
#[cfg(test)]
mod build_git;
#[cfg(feature = "desktop")]
pub mod browser_leftovers;
pub mod config;
pub mod deep_link;
pub mod deploy;
pub mod app_log;
pub mod diagnostics;
#[cfg(feature = "desktop")]
pub mod downloads;
pub mod folders;
pub mod gateway;
mod gateway_answers;
pub mod gpu;
pub mod hermes_update;
pub mod gateway_contract;
pub mod inline_media;
mod local_links;
mod loopback;
mod media_stream;
#[cfg(feature = "web")]
mod missed_events;
#[cfg(feature = "desktop")]
pub mod microphone;
pub mod local_state;
pub mod native_gateway;
#[cfg(all(feature = "desktop", any(windows, test)))]
mod navigation;
mod private_files;
pub mod project_files;
pub mod provider_auth;
pub mod restart_resume;
pub mod sandboxes;
mod sealed_git;
mod secret_files;
pub mod secrets;
pub mod session_link;
pub mod session_models;
pub mod session_seen;
pub mod running_sessions;
#[cfg(feature = "desktop")]
pub mod save_file;
pub mod session_metrics;
pub mod session_titles;
#[cfg(feature = "desktop")]
pub mod terminal;
#[cfg(feature = "desktop")]
pub mod toasts;
pub mod updater;
pub mod voice;
#[cfg(feature = "desktop")]
pub mod keep_running;
#[cfg(feature = "web")]
pub mod private_address;
#[cfg(feature = "web")]
pub mod web_access;
#[cfg(feature = "web")]
pub mod web_auth;
#[cfg(feature = "web")]
pub mod web_connections;
#[cfg(feature = "web")]
pub mod web_server;
pub mod workspace_files;
pub mod workspace_settings;

use config::{
    default_config_path, load_or_init_config, AgentSettings, IrisConfig, NewSessionDefaults,
    ProjectConfig, UiPreferences,
};
use deploy::{BuildStamps, DeployActionResult, DeployManager, DeployStatus};
use gateway::{
    AllJobsResponse, AllSessionsResponse, CreateSessionRequest, GatewayClient, HostHealthStatus,
    JobRecord, ModelOptionsResponse, NormalizedSession, PatchSessionRequest,
    PendingApprovalsResponse, RespondPendingApprovalRequest, SessionListPage, SessionListQuery,
    SkillInfo, SseFrame,
};
use reqwest::Method;
#[cfg(feature = "desktop")]
use secrets::OsSecretStore;
use secrets::FileSecretStore;
use serde::Serialize;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
#[cfg(feature = "desktop")]
use tauri::{AppHandle, Emitter};
use tokio::sync::broadcast;
use tokio::task::AbortHandle;
use workspace_settings::{apply_and_save, SettingsError};

#[cfg(feature = "desktop")]
pub use tauri::State as IrisState;

#[cfg(not(feature = "desktop"))]
pub struct IrisState<'a, T>(pub &'a T);

#[cfg(not(feature = "desktop"))]
impl<'a, T> std::ops::Deref for IrisState<'a, T> {
    type Target = T;
    fn deref(&self) -> &Self::Target {
        self.0
    }
}

use crate::IrisState as State;

/// Events the web event channel keeps for a reader that is behind.
const WEB_EVENT_SLOTS: usize = 256;
/// Memory one slot of that channel stands for. An event that takes up more is followed by empty
/// events, which push out older ones, so what waits for a slow reader stays within 64 MB, or
/// within one event if that is larger.
const WEB_EVENT_SLOT_BYTES: usize = 256 * 1024;
/// Max events kept in the bounded SSE reconnect replay ring.
pub const WEB_EVENT_REPLAY_MAX_EVENTS: usize = 256;
/// Max total serialized bytes kept in the bounded SSE reconnect replay ring (2 MiB).
pub const WEB_EVENT_REPLAY_MAX_BYTES: usize = 2 * 1024 * 1024;

/// One without a name is empty: it only takes up a slot, and readers pass over it.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebEvent {
    pub seq: u64,
    pub event: String,
    pub payload: Value,
}

#[derive(Debug, Clone)]
pub struct ReplayEvent {
    pub seq: u64,
    pub event: String,
    pub data: Arc<str>,
    bytes: usize,
}

#[derive(Debug)]
struct ReplayState {
    latest_seq: u64,
    evicted_through_seq: u64,
    total_bytes: usize,
    ring: VecDeque<ReplayEvent>,
}

#[derive(Debug)]
pub struct ReplaySubscription {
    pub epoch: String,
    pub seq: u64,
    pub caught_up: bool,
    pub replay: Vec<ReplayEvent>,
    pub rx: broadcast::Receiver<WebEvent>,
}

/// Per-process monotonic sequence cursor and bounded replay ring for `/api/events`.
///
/// Both `publish` and `subscribe` take the same short mutex around the broadcast channel
/// operation so no event can slip between the replay snapshot and the live receiver.
pub struct WebEventReplay {
    epoch: String,
    max_events: usize,
    max_bytes: usize,
    state: Mutex<ReplayState>,
}

impl WebEventReplay {
    pub fn new() -> Self {
        Self::with_limits(WEB_EVENT_REPLAY_MAX_EVENTS, WEB_EVENT_REPLAY_MAX_BYTES)
    }

    pub fn with_limits(max_events: usize, max_bytes: usize) -> Self {
        Self {
            epoch: uuid::Uuid::new_v4().to_string(),
            max_events,
            max_bytes,
            state: Mutex::new(ReplayState {
                latest_seq: 0,
                evicted_through_seq: 0,
                total_bytes: 0,
                ring: VecDeque::new(),
            }),
        }
    }

    pub fn epoch(&self) -> &str {
        &self.epoch
    }

    pub fn publish(
        &self,
        web_tx: &broadcast::Sender<WebEvent>,
        event: String,
        payload: Value,
        extra_slots: usize,
    ) {
        if event.is_empty() {
            let _ = web_tx.send(WebEvent::default());
            return;
        }
        let data: Arc<str> = serde_json::to_string(&payload)
            .unwrap_or_else(|_| "null".to_string())
            .into();
        let bytes = event.len() + data.len();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let seq = state.latest_seq + 1;
        state.latest_seq = seq;
        if bytes > self.max_bytes || self.max_events == 0 {
            state.ring.clear();
            state.total_bytes = 0;
            state.evicted_through_seq = seq;
        } else {
            state.ring.push_back(ReplayEvent {
                seq,
                event: event.clone(),
                data,
                bytes,
            });
            state.total_bytes += bytes;
            while state.ring.len() > self.max_events || state.total_bytes > self.max_bytes {
                if let Some(old) = state.ring.pop_front() {
                    state.total_bytes = state.total_bytes.saturating_sub(old.bytes);
                    state.evicted_through_seq = old.seq;
                } else {
                    break;
                }
            }
        }
        let _ = web_tx.send(WebEvent { seq, event, payload });
        for _ in 0..extra_slots {
            let _ = web_tx.send(WebEvent::default());
        }
    }

    pub fn subscribe(
        &self,
        web_tx: &broadcast::Sender<WebEvent>,
        requested_epoch: Option<&str>,
        after_seq: Option<u64>,
    ) -> ReplaySubscription {
        let state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        let rx = web_tx.subscribe();
        let latest = state.latest_seq;
        let (caught_up, replay) = match (requested_epoch, after_seq) {
            (Some(ep), Some(after)) if ep == self.epoch && after <= latest => {
                if after == latest {
                    (true, Vec::new())
                } else if after >= state.evicted_through_seq {
                    let events = state
                        .ring
                        .iter()
                        .filter(|entry| entry.seq > after)
                        .cloned()
                        .collect();
                    (true, events)
                } else {
                    (false, Vec::new())
                }
            }
            _ => (false, Vec::new()),
        };
        ReplaySubscription {
            epoch: self.epoch.clone(),
            seq: latest,
            caught_up,
            replay,
            rx,
        }
    }
}

impl Default for WebEventReplay {
    fn default() -> Self {
        Self::new()
    }
}

/// Roughly the memory a JSON value takes up.
fn json_memory(value: &Value) -> usize {
    std::mem::size_of::<Value>()
        + match value {
            Value::String(text) => text.len(),
            Value::Array(items) => items.iter().map(json_memory).sum(),
            Value::Object(fields) => fields
                .iter()
                .map(|(name, field)| 256 + name.len() + json_memory(field))
                .sum(),
            _ => 0,
        }
}

#[derive(Clone)]
pub struct EventEmitter {
    web_tx: broadcast::Sender<WebEvent>,
    web_replay: Option<Arc<WebEventReplay>>,
    #[cfg(feature = "desktop")]
    app_handle: Arc<RwLock<Option<AppHandle>>>,
}

impl EventEmitter {
    /// An emitter that feeds only the web event channel (no desktop window yet, or none at all).
    pub fn for_channel(web_tx: broadcast::Sender<WebEvent>) -> Self {
        Self {
            web_tx,
            web_replay: None,
            #[cfg(feature = "desktop")]
            app_handle: Arc::new(RwLock::new(None)),
        }
    }

    pub fn emit<T: Serialize>(&self, event: &str, payload: &T) {
        if let Ok(value) = serde_json::to_value(payload) {
            let extra_slots = (json_memory(&value) / WEB_EVENT_SLOT_BYTES).min(WEB_EVENT_SLOTS - 1);
            if let Some(replay) = &self.web_replay {
                replay.publish(&self.web_tx, event.to_string(), value, extra_slots);
            } else {
                let _ = self.web_tx.send(WebEvent {
                    seq: 0,
                    event: event.to_string(),
                    payload: value,
                });
                for _ in 0..extra_slots {
                    let _ = self.web_tx.send(WebEvent::default());
                }
            }
        }
        #[cfg(feature = "desktop")]
        if let Ok(guard) = self.app_handle.read() {
            if let Some(app) = guard.as_ref() {
                let _ = app.emit(event, payload);
            }
        }
    }
}

pub struct AppState {
    pub config_path: PathBuf,
    pub config: Arc<RwLock<IrisConfig>>,
    media: media_stream::Registry,
    pub gateway: Arc<GatewayClient>,
    /// Conversations and native host operations run over a local gateway's shared connection.
    pub links: Arc<session_link::SessionLinks>,
    /// Startup session metadata cache (`session-cache.json` beside `config.json`, zero secrets).
    pub session_cache: Arc<native_gateway::SessionCacheStore>,
    pub deploy: Arc<DeployManager>,
    pub restart_resume: Arc<restart_resume::RestartResumeManager>,
    pub bridge_update_batch: Arc<bridge_update::CompanionUpdateBatchStore>,
    pub active_streams: Arc<Mutex<HashMap<String, AbortHandle>>>,
    pub local_model_lock: Arc<tokio::sync::RwLock<()>>,
    pub web_events: broadcast::Sender<WebEvent>,
    pub web_event_replay: Arc<WebEventReplay>,
    #[cfg(feature = "desktop")]
    pub app_handle: Arc<RwLock<Option<AppHandle>>>,
}

impl AppState {
    #[cfg(feature = "desktop")]
    fn load() -> Result<Self, config::ConfigError> {
        let config_path = default_config_path()?;
        private_files::restrict_existing(&config_path, config::platform_config_dir().as_deref());
        secret_files::protect_config_folder(&config_path);
        let cfg = load_or_init_config(&config_path)?;
        let session_cwds_path = config_path.parent().map(|dir| dir.join("session-folders.json"));
        let session_models_path = config_path.parent().map(|dir| dir.join("session-models.json"));
        let session_cache = Arc::new(native_gateway::SessionCacheStore::beside_config(&config_path));
        let restart_resume = Arc::new(restart_resume::RestartResumeManager::beside_config(&config_path));
        let bridge_update_batch = Arc::new(bridge_update::CompanionUpdateBatchStore::beside_config(&config_path));
        let gateway = Arc::new(GatewayClient::with_local_stores(
            Arc::new(OsSecretStore::new()),
            session_cwds_path,
            session_models_path,
        ));
        let (web_events, _) = broadcast::channel(WEB_EVENT_SLOTS);
        let web_event_replay = Arc::new(WebEventReplay::new());
        let app_handle = Arc::new(RwLock::new(None));
        let links = Arc::new(session_link::SessionLinks::with_secrets(
            EventEmitter {
                web_tx: web_events.clone(),
                web_replay: Some(Arc::clone(&web_event_replay)),
                app_handle: Arc::clone(&app_handle),
            },
            Arc::clone(gateway.secret_store()),
        ));
        Ok(Self {
            config_path,
            config: Arc::new(RwLock::new(cfg)),
            media: Default::default(),
            gateway,
            links,
            session_cache,
            deploy: Arc::new(DeployManager::default()),
            restart_resume,
            bridge_update_batch,
            active_streams: Arc::new(Mutex::new(HashMap::new())),
            local_model_lock: Default::default(),
            web_events,
            web_event_replay,
            app_handle,
        })
    }

    pub fn load_headless(config_path: Option<PathBuf>) -> Result<Self, String> {
        let config_path = match config_path {
            Some(path) => path,
            None => default_config_path().map_err(|e| e.to_string())?,
        };
        private_files::restrict_existing(&config_path, config::platform_config_dir().as_deref());
        secret_files::protect_config_folder(&config_path);
        let cfg = load_or_init_config(&config_path).map_err(|e| e.to_string())?;
        let session_cwds_path = config_path.parent().map(|dir| dir.join("session-folders.json"));
        let session_models_path = config_path.parent().map(|dir| dir.join("session-models.json"));
        let session_cache = Arc::new(native_gateway::SessionCacheStore::beside_config(&config_path));
        let restart_resume = Arc::new(restart_resume::RestartResumeManager::beside_config(&config_path));
        let bridge_update_batch = Arc::new(bridge_update::CompanionUpdateBatchStore::beside_config(&config_path));
        let secret_store: Arc<dyn secrets::SecretStore> =
            Arc::new(FileSecretStore::beside_config(&config_path));
        let gateway = Arc::new(GatewayClient::with_local_stores(
            secret_store,
            session_cwds_path,
            session_models_path,
        ));
        let (web_events, _) = broadcast::channel(WEB_EVENT_SLOTS);
        let web_event_replay = Arc::new(WebEventReplay::new());
        #[cfg(feature = "desktop")]
        let app_handle = Arc::new(RwLock::new(None));
        let links = Arc::new(session_link::SessionLinks::with_secrets(
            EventEmitter {
                web_tx: web_events.clone(),
                web_replay: Some(Arc::clone(&web_event_replay)),
                #[cfg(feature = "desktop")]
                app_handle: Arc::clone(&app_handle),
            },
            Arc::clone(gateway.secret_store()),
        ));
        Ok(Self {
            config_path,
            config: Arc::new(RwLock::new(cfg)),
            media: Default::default(),
            gateway,
            links,
            session_cache,
            deploy: Arc::new(DeployManager::default()),
            restart_resume,
            bridge_update_batch,
            active_streams: Arc::new(Mutex::new(HashMap::new())),
            local_model_lock: Default::default(),
            web_events,
            web_event_replay,
            #[cfg(feature = "desktop")]
            app_handle,
        })
    }

    pub fn event_emitter(&self) -> EventEmitter {
        EventEmitter {
            web_tx: self.web_events.clone(),
            web_replay: Some(Arc::clone(&self.web_event_replay)),
            #[cfg(feature = "desktop")]
            app_handle: Arc::clone(&self.app_handle),
        }
    }

    pub fn emit_event<T: Serialize>(&self, event: &str, payload: &T) {
        self.event_emitter().emit(event, payload);
    }

    fn active_stream_count(&self) -> u32 {
        self.active_streams
            .lock()
            .map(|m| m.len() as u32)
            .unwrap_or(0)
    }

    pub fn snapshot_config(&self) -> Result<IrisConfig, String> {
        self.config
            .read()
            .map(|c| c.clone())
            .map_err(|_| "config lock poisoned".to_string())
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppBootstrap {
    pub app_version: String,
    /// Commit the running binary was built from (`unstamped` when git was unavailable).
    pub build_sha: String,
    /// Build date stamped into the running binary (`unstamped` when unavailable).
    pub build_date: String,
    /// Release tag for this app version if reachable from the build commit.
    pub latest_tag: Option<String>,
    /// Number of commits this build is ahead of `latest_tag` (`0` on an exact tag).
    pub commits_ahead_of_tag: Option<u32>,
    pub config_path: String,
    pub config: IrisConfig,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunStreamPayload {
    pub agent_id: String,
    pub run_id: String,
    pub kind: String,
    pub frame: Option<SseFrame>,
    pub error: Option<String>,
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn get_app_bootstrap(state: State<'_, AppState>) -> Result<AppBootstrap, String> {
    // Locked before the file is read: a settings change saved in between would otherwise be
    // undone in memory by the older copy read here.
    let guard = state.config.write();
    let cfg = load_or_init_config(&state.config_path).map_err(|e| e.to_string())?;
    if let Ok(mut guard) = guard {
        *guard = cfg.clone();
    }
    let stamps = BuildStamps::compiled();
    let latest_tag = option_env!("IRIS_LATEST_TAG")
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let commits_ahead_of_tag = option_env!("IRIS_COMMITS_AHEAD_OF_TAG")
        .and_then(|s| s.trim().parse::<u32>().ok());
    Ok(AppBootstrap {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        build_sha: stamps.build_sha,
        build_date: stamps.build_date,
        latest_tag,
        commits_ahead_of_tag,
        config_path: state.config_path.display().to_string(),
        config: cfg,
    })
}

/// Sent to every client when the saved interface preferences changed: `{ ui, by }`, the
/// whole `ui` section and the `by` the saving client gave, so it can tell its own save
/// from another device's.
pub const UI_CHANGED_EVENT: &str = "iris://ui-changed";

/// Save interface preferences. `ui` holds the keys to change; a key it leaves out keeps
/// its saved value (`UiPreferences::patched`). Returns the whole section as stored.
#[cfg_attr(feature = "desktop", tauri::command)]
fn save_ui_preferences(
    state: State<'_, AppState>,
    ui: Value,
    by: Option<String>,
) -> Result<UiPreferences, String> {
    let (changed, cfg) = apply_and_save(&state.config_path, &state.config, |cfg| {
        let ui = cfg.ui.patched(ui).map_err(SettingsError::general)?;
        let changed = ui != cfg.ui;
        cfg.ui = ui;
        Ok(changed)
    })
    .map_err(|e| e.message)?;
    if changed {
        state.emit_event(UI_CHANGED_EVENT, &serde_json::json!({ "ui": cfg.ui, "by": by }));
    }
    Ok(cfg.ui)
}

/// Program and arguments that show `config_path` in the platform file manager.
///
/// The path always comes from `AppState`, never from the webview, so this cannot be
/// used to open an arbitrary location.
fn reveal_in_file_manager_command(config_path: &Path) -> (&'static str, Vec<OsString>) {
    let folder = config_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(config_path);
    let program = if cfg!(target_os = "windows") {
        "explorer.exe"
    } else if cfg!(target_os = "macos") {
        "open"
    } else {
        "xdg-open"
    };
    (program, vec![folder.as_os_str().to_os_string()])
}

/// Build a plain-text, secret-free diagnostics summary for bug reports.
#[cfg_attr(feature = "desktop", tauri::command)]
fn get_diagnostics_summary(state: State<'_, AppState>) -> Result<String, String> {
    let cfg = state.snapshot_config()?;
    Ok(app_log::build_diagnostics_summary(
        env!("CARGO_PKG_VERSION"),
        state.deploy.running_build_sha(),
        option_env!("IRIS_BUILD_DATE").unwrap_or("unknown"),
        &cfg,
        &state.config_path,
    ))
}

/// Open the folder that holds the Iris config file in the platform file manager.
#[cfg_attr(feature = "desktop", tauri::command)]
fn open_config_folder(state: State<'_, AppState>) -> Result<(), String> {
    let (program, args) = reveal_in_file_manager_command(&state.config_path);
    std::process::Command::new(program)
        .args(&args)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("Could not open the config folder with {program}: {e}"))
}

/// Save only the new-session defaults, leaving every other setting as it is on record.
#[cfg_attr(feature = "desktop", tauri::command)]
fn save_new_session_defaults(
    state: State<'_, AppState>,
    defaults: NewSessionDefaults,
) -> Result<NewSessionDefaults, String> {
    let defaults = defaults.normalized();
    let (_, cfg) = apply_and_save(&state.config_path, &state.config, |cfg| {
        cfg.ui.new_session_defaults = Some(defaults.clone());
        Ok(())
    })
    .map_err(|e| e.message)?;
    // New-session defaults belong to the person, so every open device takes them over.
    state.emit_event(UI_CHANGED_EVENT, &serde_json::json!({ "ui": cfg.ui, "by": null }));
    Ok(defaults)
}

/// Save only the agent model settings (Settings → Agents), leaving every other setting as
/// it is on record. Returns what was stored.
#[cfg_attr(feature = "desktop", tauri::command)]
fn save_agent_settings(
    state: State<'_, AppState>,
    settings: AgentSettings,
) -> Result<AgentSettings, String> {
    let settings = settings.normalized();
    apply_and_save(&state.config_path, &state.config, |cfg| {
        cfg.agent_settings = settings.clone();
        Ok(())
    })
    .map_err(|e| e.message)?;
    Ok(settings)
}

/// Read the local session state file (see `local_state.rs`). Never fails: a missing or
/// damaged file is an empty state.
#[cfg_attr(feature = "desktop", tauri::command)]
fn load_local_session_state(state: State<'_, AppState>) -> Value {
    local_state::load_local_state(&local_state::local_state_path(&state.config_path))
}

/// Replace the local session state file. The path is derived from the config path in Rust.
#[cfg_attr(feature = "desktop", tauri::command)]
fn save_local_session_state(app_state: State<'_, AppState>, state: Value) -> Result<(), String> {
    local_state::save_local_state(
        &local_state::local_state_path(&app_state.config_path),
        &state,
    )
    .map_err(|e| format!("Could not save session state: {e}"))
}

/// Apply a key-level patch to `session-state.json` atomically so concurrent desktop and web
/// clients never clobber each other's unrelated drafts or metadata. Returns the new revision.
#[cfg_attr(feature = "desktop", tauri::command)]
fn patch_local_session_state(
    app_state: State<'_, AppState>,
    patch: local_state::LocalStatePatch,
) -> Result<u64, String> {
    local_state::patch_local_state(
        &local_state::local_state_path(&app_state.config_path),
        &patch,
    )
    .map_err(|e| format!("Could not save session state: {e}"))
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn remove_project(
    state: State<'_, AppState>,
    project_id: String,
) -> Result<Vec<ProjectConfig>, String> {
    workspace_settings::settings_remove_project(state, project_id, None)
        .map(|snapshot| snapshot.projects)
        .map_err(|e| e.message)
}

/// A session started in a folder that was taken out of the sidebar brings that folder back. The
/// session exists by now, so a failed save is not reported as a failure to create it.
fn show_started_folder(state: &AppState, session: &NormalizedSession) {
    let mut probe = match state.snapshot_config() {
        Ok(cfg) => cfg,
        Err(_) => return,
    };
    if !workspace_settings::unhide_started_session(&mut probe, session) {
        return;
    }
    let saved = apply_and_save(&state.config_path, &state.config, |cfg| {
        Ok(workspace_settings::unhide_started_session(cfg, session))
    });
    if let Ok((_, cfg)) = saved {
        state.emit_event(UI_CHANGED_EVENT, &serde_json::json!({ "ui": cfg.ui, "by": null }));
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn set_host_secret(
    state: State<'_, AppState>,
    host_id: String,
    secret_value: String,
) -> Result<bool, String> {
    let cfg = state.snapshot_config()?;
    let host = cfg
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("unknown host id '{host_id}'"))?;
    state
        .gateway
        .secret_store()
        .set_secret(&host.secret_ref, &secret_value)
        .map_err(|e| e.to_string())?;
    state
        .gateway
        .secret_store()
        .has_secret(&host.secret_ref)
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
#[cfg_attr(not(feature = "desktop"), allow(dead_code))]
fn delete_host_secret(state: State<'_, AppState>, host_id: String) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    let host = cfg
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("unknown host id '{host_id}'"))?;
    state
        .gateway
        .secret_store()
        .delete_secret(&host.secret_ref)
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn check_host_secret(state: State<'_, AppState>, host_id: String) -> Result<bool, String> {
    let cfg = state.snapshot_config()?;
    let host = cfg
        .hosts
        .iter()
        .find(|h| h.id == host_id)
        .ok_or_else(|| format!("unknown host id '{host_id}'"))?;
    state
        .gateway
        .secret_store()
        .has_secret(&host.secret_ref)
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_hosts_health(state: State<'_, AppState>) -> Result<Vec<HostHealthStatus>, String> {
    let cfg = state.snapshot_config()?;
    let mut hosts = native_gateway::all_hosts_health_hybrid(&state, &cfg).await;
    native_gateway::enrich_hosts_health_with_bridge(&state, &cfg, &mut hosts).await;
    Ok(hosts)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_host_health(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<HostHealthStatus, String> {
    let cfg = state.snapshot_config()?;
    if !cfg.hosts.iter().any(|h| h.id == host_id) {
        return Err(format!("unknown host id '{host_id}'"));
    }
    let mut health = if let Some(native) = native_gateway::host_health_native(&state, &cfg, &host_id).await {
        native
    } else {
        state.gateway.host_health(&cfg, &host_id).await
    };
    native_gateway::enrich_host_health_with_bridge(&state, &cfg, &mut health).await;
    Ok(health)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_all_sessions(
    state: State<'_, AppState>,
    query: Option<SessionListQuery>,
    host_id: Option<String>,
) -> Result<AllSessionsResponse, String> {
    let cfg = state.snapshot_config()?;
    let query = query.unwrap_or_default();
    match host_id {
        Some(host_id) => native_gateway::list_host_sessions(&state, cfg, &host_id, &query).await,
        None => Ok(native_gateway::list_all_sessions_hybrid(&state, &cfg, &query).await),
    }
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_agent_sessions(
    state: State<'_, AppState>,
    agent_id: String,
    query: Option<SessionListQuery>,
) -> Result<SessionListPage, String> {
    let cfg = state.snapshot_config()?;
    let q = query.unwrap_or_default();
    if let Some(page) = native_gateway::list_sessions_native(&state, &cfg, &agent_id, &q).await? {
        return Ok(page);
    }
    state
        .gateway
        .list_sessions(&cfg, &agent_id, &q)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn create_session(
    state: State<'_, AppState>,
    agent_id: String,
    request: CreateSessionRequest,
) -> Result<NormalizedSession, String> {
    let cfg = state.snapshot_config()?;
    // An agent whose gateway runs on this computer gets its sessions over the gateway's own
    // session connection; everything else, and any time that connection is not available,
    // over the HTTP API.
    let session = match session_link::create_session(&state, &cfg, &agent_id, &request).await? {
        Some(session) => session,
        None => state
            .gateway
            .create_session(&cfg, &agent_id, &request)
            .await
            .map_err(|e| e.to_string())?,
    };
    show_started_folder(&state, &session);
    Ok(session)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<NormalizedSession, String> {
    let cfg = state.snapshot_config()?;
    if let Some(session) =
        native_gateway::get_session_native(&state, &cfg, &agent_id, &session_id).await?
    {
        return Ok(session);
    }
    let session = state
        .gateway
        .get_session(&cfg, &agent_id, &session_id)
        .await
        .map_err(|e| e.to_string())?;
    state
        .links
        .note_source(&agent_id, &session.id, session.source.as_deref());
    Ok(session)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn patch_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    patch: PatchSessionRequest,
) -> Result<NormalizedSession, String> {
    let cfg = state.snapshot_config()?;
    if let Some(session) =
        native_gateway::patch_session_native(&state, &cfg, &agent_id, &session_id, &patch).await?
    {
        return Ok(session);
    }
    state
        .gateway
        .patch_session(&cfg, &agent_id, &session_id, &patch)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn delete_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    if native_gateway::delete_session_native(&state, &cfg, &agent_id, &session_id)
        .await?
        .is_some()
    {
        return Ok(());
    }
    state
        .gateway
        .delete_session(&cfg, &agent_id, &session_id)
        .await
        .map_err(|e| e.to_string())?;
    state.links.forget_session(&agent_id, &session_id);
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn fork_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<NormalizedSession, String> {
    let cfg = state.snapshot_config()?;
    if let Some(session) =
        native_gateway::fork_session_native(&state, &cfg, &agent_id, &session_id, None, None)
            .await?
    {
        return Ok(session);
    }
    state
        .gateway
        .fork_session(&cfg, &agent_id, &session_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn fork_through_message(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    message_id: u64,
    revision: String,
    request_id: String,
) -> Result<NormalizedSession, String> {
    let cfg = state.snapshot_config()?;
    if let Some(session) = native_gateway::fork_session_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        Some(message_id),
        Some(&request_id),
    )
    .await?
    {
        return Ok(session);
    }
    state
        .gateway
        .fork_through_message(&cfg, &agent_id, &session_id, message_id, &revision, &request_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn set_session_workspace(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    cwd: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    let trimmed = cwd.trim();
    if trimmed.is_empty() {
        return Err("Working folder cannot be empty.".to_string());
    }
    let res = native_gateway::mutate_session_action_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        "workspace",
        serde_json::json!({ "cwd": trimmed }),
        true,
    )
    .await?;
    state
        .gateway
        .remember_session_cwd_for_native(&agent_id, &session_id, trimmed);
    Ok(res)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn rewind_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    target_message_id: u64,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::mutate_session_action_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        "rewind",
        serde_json::json!({ "target_message_id": target_message_id }),
        true,
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn compress_session(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::mutate_session_action_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        "compress",
        serde_json::json!({}),
        true,
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_session_messages(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    limit: Option<u32>,
    offset: Option<u32>,
    before_cursor: Option<String>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(messages) = native_gateway::get_session_messages_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        limit,
        offset,
        before_cursor.as_deref(),
    )
    .await?
    {
        return Ok(messages);
    }
    state
        .gateway
        .get_session_messages(
            &cfg,
            &agent_id,
            &session_id,
            limit,
            offset,
            before_cursor.as_deref(),
        )
        .await
        .map_err(|e| e.to_string())
}

/// The chats of one agent whose messages hold the words of `query`, where the host can search.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn search_messages(
    state: State<'_, AppState>,
    agent_id: String,
    query: String,
) -> Result<native_gateway::MessageSearchResult, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::search_messages(&state, &cfg, &agent_id, &query).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_skills(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<SkillInfo>, String> {
    let cfg = state.snapshot_config()?;
    if let Some(skills) = native_gateway::list_skills_native(&state, &cfg, &agent_id).await? {
        return Ok(skills);
    }
    state
        .gateway
        .list_skills(&cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_model_options(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<ModelOptionsResponse, String> {
    let cfg = state.snapshot_config()?;
    if let Some(opts) =
        native_gateway::get_model_options_native(&state, &cfg, &agent_id, false).await?
    {
        return Ok(opts);
    }
    state
        .gateway
        .get_model_options(&cfg, &agent_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn set_session_model(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    body: Value,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        state.gateway.remember_session_model(&agent_id, &session_id, &body);
        if let Some(pick) = session_link::pick_from_body(&body) {
            // When the session cannot be changed right now, the next message carries the
            // choice instead.
            let result = link.set_model(&session_id, &pick).await;
            if pick.fast.is_some() {
                result.map_err(|_| "Gateway could not confirm session speed. Check gateway support and retry.".to_string())?;
            }
        }
        state.gateway.remember_session_model(&agent_id, &session_id, &body);
        return Ok(serde_json::json!({ "ok": true }));
    }
    state
        .gateway
        .set_session_model(&cfg, &agent_id, &session_id, &body)
        .await
        .map_err(|e| e.to_string())
}

#[cfg(feature = "desktop")]
#[tauri::command]
async fn resolve_inline_media(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
    mode: Option<String>,
) -> Result<inline_media::InlineMediaResult, String> {
    resolve_playback(&state, agent_id, path, mode, false).await
}

async fn resolve_playback(
    state: &AppState,
    agent_id: String,
    path: String,
    mode: Option<String>,
    web: bool,
) -> Result<inline_media::InlineMediaResult, String> {
    let cfg = state.snapshot_config()?;
    inline_media::resolve_media(
        state,
        web,
        &cfg,
        &agent_id,
        &path,
        inline_media::MediaMode::parse(mode.as_deref()),
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn preview_workspace_file(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
    base: Option<String>,
) -> Result<workspace_files::FilePreview, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::preview_file(&state.gateway, &cfg, &agent_id, &path, base.as_deref()).await
}

/// Register an HTML artifact on the local loopback preview server so its own scripts run
/// inside a sandboxed iframe without inheriting the desktop webview's CSP.
#[cfg(feature = "desktop")]
#[tauri::command]
async fn create_html_preview_url(
    state: State<'_, AppState>,
    html: String,
) -> Result<String, String> {
    state.media.register_html_preview(html).await
}

/// Open a web page the Artifacts tab shows in the default browser of this computer.
#[cfg(feature = "desktop")]
#[tauri::command]
fn open_page_in_browser(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
    base: Option<String>,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    workspace_files::open_page_in_browser(&cfg, &agent_id, &path, base.as_deref())
}

/// A temporary address the interface downloads a copy of a file from.
#[cfg(feature = "desktop")]
#[tauri::command]
async fn download_workspace_file(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
    base: Option<String>,
) -> Result<workspace_files::FileDownload, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::download_file(&state, false, &cfg, &agent_id, &path, base.as_deref()).await
}

/// One folder, one level deep, for the Files tab of the right rail.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_workspace_dir(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
) -> Result<workspace_files::DirListing, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::list_dir(&state.gateway, &cfg, &agent_id, &path).await
}

/// The changed files below a folder, for the git dots of the Files tab.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn workspace_git_status(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
) -> Result<workspace_files::GitStatusOutcome, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::git_status(&state.gateway, &cfg, &agent_id, &path).await
}

/// Show a folder of this computer in the platform file manager.
#[cfg_attr(feature = "desktop", tauri::command)]
fn open_workspace_folder(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
    select_host_id: Option<String>,
    base: Option<String>,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    workspace_files::open_folder_in_file_manager(
        &cfg, &agent_id, &path, select_host_id.as_deref(), base.as_deref(),
    )
}

/// The changed files of the git repository a session works in (Changes tab).
#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_session_changes(
    state: State<'_, AppState>,
    agent_id: String,
    cwd: Option<String>,
) -> Result<workspace_files::SessionChanges, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::session_changes(&state.gateway, &cfg, &agent_id, cwd.as_deref()).await
}

/// The unified diff of one changed file, against the last commit.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_session_change_diff(
    state: State<'_, AppState>,
    agent_id: String,
    root: String,
    path: String,
    old_path: Option<String>,
    untracked: Option<bool>,
) -> Result<workspace_files::ChangeDiff, String> {
    let cfg = state.snapshot_config()?;
    workspace_files::session_change_diff(
        &state.gateway,
        &cfg,
        &agent_id,
        &root,
        &path,
        old_path.as_deref(),
        untracked.unwrap_or(false),
    )
    .await
}

/// The scratchpad note of a project, from the `notes` folder beside the config file.
#[cfg_attr(feature = "desktop", tauri::command)]
fn get_project_note(state: State<'_, AppState>, project_id: String) -> Result<String, String> {
    let path = workspace_files::project_note_path(&state.config_path, &project_id)?;
    workspace_files::read_project_note(&path)
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn save_project_note(
    state: State<'_, AppState>,
    project_id: String,
    text: String,
) -> Result<(), String> {
    let path = workspace_files::project_note_path(&state.config_path, &project_id)?;
    workspace_files::write_project_note(&path, &text)
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn open_local_media(
    state: State<'_, AppState>,
    agent_id: String,
    path: String,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    inline_media::open_local_file(&cfg, &agent_id, &path)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_all_jobs(state: State<'_, AppState>) -> Result<AllJobsResponse, String> {
    let cfg = state.snapshot_config()?;
    Ok(native_gateway::list_all_jobs_hybrid(&state, &cfg).await)
}

/// One agent's scheduled jobs: what a chat reads to find the jobs it created.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_agent_jobs(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<Vec<JobRecord>, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::list_agent_jobs_hybrid(&state, &cfg, &agent_id).await
}

/// The newest runs of one scheduled job, where the host serves them.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_job_runs(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
) -> Result<native_gateway::JobRuns, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::list_job_runs(&state, &cfg, &agent_id, &job_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn create_job(
    state: State<'_, AppState>,
    agent_id: String,
    body: Value,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) =
        native_gateway::job_action_native(&state, &cfg, &agent_id, Method::POST, None, None, Some(&body))
            .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::POST, None, None, Some(&body))
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn patch_job(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
    body: Value,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) = native_gateway::job_action_native(
        &state,
        &cfg,
        &agent_id,
        Method::PATCH,
        Some(&job_id),
        None,
        Some(&body),
    )
    .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::PATCH, Some(&job_id), None, Some(&body))
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn delete_job(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) = native_gateway::job_action_native(
        &state,
        &cfg,
        &agent_id,
        Method::DELETE,
        Some(&job_id),
        None,
        None,
    )
    .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::DELETE, Some(&job_id), None, None)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn pause_job(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) = native_gateway::job_action_native(
        &state,
        &cfg,
        &agent_id,
        Method::POST,
        Some(&job_id),
        Some("pause"),
        None,
    )
    .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::POST, Some(&job_id), Some("pause"), None)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn resume_job(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) = native_gateway::job_action_native(
        &state,
        &cfg,
        &agent_id,
        Method::POST,
        Some(&job_id),
        Some("resume"),
        None,
    )
    .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::POST, Some(&job_id), Some("resume"), None)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn run_job_now(
    state: State<'_, AppState>,
    agent_id: String,
    job_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) = native_gateway::job_action_native(
        &state,
        &cfg,
        &agent_id,
        Method::POST,
        Some(&job_id),
        Some("run"),
        None,
    )
    .await?
    {
        return Ok(val);
    }
    state
        .gateway
        .job_action(&cfg, &agent_id, Method::POST, Some(&job_id), Some("run"), None)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn start_run(
    state: State<'_, AppState>,
    agent_id: String,
    body: Value,
    idempotency_key: Option<String>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    let _guard = if cfg.host_for_agent(&agent_id).is_some_and(|(_, host)| crate::deploy::is_local_base_url(&host.base_url)) {
        Some(state.local_model_lock.try_read().map_err(|_| "A local model operation is in progress. Try again shortly.")?)
    } else { None };
    if session_link::session_uses_link(&cfg, &agent_id) {
        return Err(
            "start_run is only for hosts in HTTP API (older mode); native hosts send turns via send_turn."
                .to_string(),
        );
    }
    state
        .gateway
        .start_run(&cfg, &agent_id, &body, idempotency_key.as_deref())
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_run(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        return link.get_run(&run_id).await.map_err(|e| match e {
            session_link::LinkError::Unavailable(r) => {
                session_link::format_native_unavailable_error(&r)
            }
            other => other.to_string(),
        });
    }
    state
        .gateway
        .get_run(&cfg, &agent_id, &run_id)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn approve_run(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
    body: Value,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        let request_id = body
            .get("request_id")
            .and_then(Value::as_str)
            .ok_or_else(|| "This approval can no longer be answered.".to_string())?;
        let choice = body.get("choice").and_then(Value::as_str).unwrap_or("deny");
        let generation = body.get("execution_generation").and_then(Value::as_i64);
        return link
            .respond(&run_id, "approval", request_id, generation, choice)
            .await
            .map_err(|e| match e {
                session_link::LinkError::Unavailable(r) => {
                    session_link::format_native_unavailable_error(&r)
                }
                other => other.to_string(),
            });
    }
    state
        .gateway
        .control_run(&cfg, &agent_id, &run_id, "approval", &body)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn steer_run(
    state: State<'_, AppState>,
    attachments: State<'_, attachment_commands::AttachmentState>,
    agent_id: String,
    run_id: String,
    body: Value,
) -> Result<Value, String> {
    // Said aloud on a live voice call, which runs over the session connection only.
    let spoken = body.get("spoken").and_then(Value::as_bool) == Some(true);
    let steer = attachment_commands::read_steer_body(&body)?;
    // A steer reaches the agent as text on both transports: chips are turned into text, and
    // their pictures put on the host, before anything is steered. Any failure leaves them all.
    let (text, staged) = if steer.items.is_empty() {
        (session_link::steer_text_of(&body)?, None)
    } else {
        let (text, staged, local) =
            attachment_commands::steer_text_with_attachments(&state, &attachments, &agent_id, &run_id, steer).await?;
        (text, Some((staged, local)))
    };
    let cfg = state.snapshot_config()?;
    let answer = if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        link.steer(&run_id, &text, spoken).await.map_err(|e| match e {
            session_link::LinkError::Unavailable(r) => {
                session_link::format_native_unavailable_error(&r)
            }
            other => other.to_string(),
        })?
    } else {
        state
            .gateway
            .control_run(&cfg, &agent_id, &run_id, "steer", &serde_json::json!({ "input": text }))
            .await
            .map_err(|e| e.to_string())?
    };
    if let Some((staged, local)) = staged {
        attachment_commands::release_steered(&attachments, staged, local).await;
    }
    Ok(answer)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn stop_run(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        return link.stop(&run_id).await.map_err(|e| match e {
            session_link::LinkError::Unavailable(r) => {
                session_link::format_native_unavailable_error(&r)
            }
            other => other.to_string(),
        });
    }
    state
        .gateway
        .control_run(&cfg, &agent_id, &run_id, "stop", &serde_json::json!({}))
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn subscribe_run_events(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
    last_event_id: Option<String>,
) -> Result<(), String> {
    let cfg = state.snapshot_config()?;
    if session_link::session_uses_link(&cfg, &agent_id) {
        let link = state.links.link(&cfg, &agent_id).ok_or_else(|| {
            session_link::format_native_unavailable_error("host transport unavailable")
        })?;
        // A run of the session connection has no stream of its own: following it releases the
        // frames held for it, and a last event id asks for what a gap swallowed.
        return link
            .subscribe(&run_id, last_event_id.is_some())
            .await
            .map_err(|e| match e {
                session_link::LinkError::Unavailable(r) => {
                    session_link::format_native_unavailable_error(&r)
                }
                other => other.to_string(),
            });
    }
    let key = format!("{agent_id}:{run_id}");
    if let Ok(mut streams) = state.active_streams.lock() {
        if let Some(prev) = streams.remove(&key) {
            prev.abort();
        }
    }
    state.gateway.set_run_position(&agent_id, &run_id, last_event_id.as_deref());

    let gateway = Arc::clone(&state.gateway);
    let streams_ref = Arc::clone(&state.active_streams);
    let emitter = state.event_emitter();
    let key_for_cleanup = key.clone();
    let aid = agent_id.clone();
    let rid = run_id.clone();
    let handle = tokio::spawn(async move {
        let res = gateway
            .stream_run_events(&cfg, &aid, &rid, last_event_id.as_deref(), |frame| {
                gateway.advance_run_position(&aid, &rid, &frame);
                emitter.emit(
                    "iris://run-event",
                    &RunStreamPayload {
                        agent_id: aid.clone(),
                        run_id: rid.clone(),
                        kind: "frame".to_string(),
                        frame: Some(frame),
                        error: None,
                    },
                );
                true
            })
            .await;

        if let Ok(mut streams) = streams_ref.lock() {
            streams.remove(&key_for_cleanup);
        }
        gateway.forget_run_position(&aid, &rid);

        let payload = match res {
            Ok(()) => RunStreamPayload {
                agent_id: aid,
                run_id: rid,
                kind: "closed".to_string(),
                frame: None,
                error: None,
            },
            Err(err) => RunStreamPayload {
                agent_id: aid,
                run_id: rid,
                kind: "error".to_string(),
                frame: None,
                error: Some(err.to_string()),
            },
        };
        emitter.emit("iris://run-event", &payload);
    });

    if let Ok(mut streams) = state.active_streams.lock() {
        streams.insert(key, handle.abort_handle());
    }
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn unsubscribe_run_events(
    state: State<'_, AppState>,
    agent_id: String,
    run_id: String,
) -> Result<(), String> {
    let key = format!("{agent_id}:{run_id}");
    if let Ok(mut streams) = state.active_streams.lock() {
        if let Some(handle) = streams.remove(&key) {
            handle.abort();
        }
    }
    state.gateway.forget_run_position(&agent_id, &run_id);
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_pending_approvals(
    state: State<'_, AppState>,
    agent_ids: Option<Vec<String>>,
) -> Result<PendingApprovalsResponse, String> {
    let cfg = state.snapshot_config()?;
    Ok(native_gateway::list_pending_approvals_with_coverage(
        &state,
        &cfg,
        agent_ids.as_deref(),
    )
    .await)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn respond_pending_approval(
    state: State<'_, AppState>,
    agent_id: String,
    body: RespondPendingApprovalRequest,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    if let Some(val) =
        native_gateway::respond_pending_approval_native(&state, &cfg, &agent_id, &body).await?
    {
        return Ok(val);
    }
    state
        .gateway
        .respond_pending_approval(&cfg, &agent_id, &body)
        .await
        .map_err(|e| e.to_string())
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn take_pending_deep_link(
    pending: State<'_, deep_link::PendingDeepLink>,
) -> Option<deep_link::DeepLinkTarget> {
    pending.take()
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_deploy_status(state: State<'_, AppState>) -> Result<DeployStatus, String> {
    let cfg = state.snapshot_config()?;
    let active = state.active_stream_count();
    Ok(state
        .deploy
        .get_status(&cfg, &state.gateway, &state.links, active)
        .await)
}

#[cfg(feature = "desktop")]
#[tauri::command]
async fn reload_or_restart_app(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<DeployActionResult, String> {
    let cfg = state.snapshot_config()?;
    let active = state.active_stream_count();
    let resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
    state
        .deploy
        .reload_or_restart_app(app, &cfg, &state.gateway, &state.links, active, Some(resume_ctx))
        .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn restart_local_gateway(
    state: State<'_, AppState>,
    host_id: Option<String>,
) -> Result<DeployActionResult, String> {
    let cfg = state.snapshot_config()?;
    let resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
    state
        .deploy
        .restart_local_gateway(
            &cfg,
            host_id.as_deref(),
            &state.gateway,
            &state.links,
            Some(resume_ctx),
        )
        .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn install_local_bridge_plugin(
    state: State<'_, AppState>,
    host_id: Option<String>,
) -> Result<DeployActionResult, String> {
    let cfg = state.snapshot_config()?;
    let resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
    state
        .deploy
        .install_local_bridge_plugin(
            &cfg,
            host_id.as_deref(),
            &state.gateway,
            &state.links,
            Some(resume_ctx),
        )
        .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_session_subagents(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::list_session_subagents_native(&state, &cfg, &agent_id, &session_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_subagent_tail(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    subagent_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::get_subagent_tail_native(&state, &cfg, &agent_id, &session_id, &subagent_id)
        .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_subagent_transcript(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    subagent_id: String,
    limit: Option<usize>,
    cursor: Option<String>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::get_subagent_transcript_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        &subagent_id,
        limit,
        cursor.as_deref(),
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn steer_subagent(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    subagent_id: String,
    text: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::steer_subagent_native(&state, &cfg, &agent_id, &session_id, &subagent_id, &text)
        .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn continue_subagent(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    subagent_id: String,
    text: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::continue_subagent_native(
        &state,
        &cfg,
        &agent_id,
        &session_id,
        &subagent_id,
        &text,
    )
    .await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn stop_subagent(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: String,
    subagent_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::stop_subagent_native(&state, &cfg, &agent_id, &session_id, &subagent_id).await
}

/// Background tasks of one agent, optionally only those of one session.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_background_tasks(
    state: State<'_, AppState>,
    agent_id: String,
    session_id: Option<String>,
    include_exited: Option<bool>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    background_tasks::list_for_one(&state, &cfg, &agent_id, session_id.as_deref(), include_exited)
        .await
}

/// Background tasks of every configured agent in one list.
#[cfg_attr(feature = "desktop", tauri::command)]
async fn list_all_background_tasks(
    state: State<'_, AppState>,
    include_exited: Option<bool>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    Ok(background_tasks::list_for_all(&state, &cfg, include_exited).await)
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_background_task_output(
    state: State<'_, AppState>,
    agent_id: String,
    task_id: String,
    tail_lines: Option<u32>,
    max_bytes: Option<u32>,
    since: Option<u64>,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    background_tasks::read_output(&state, &cfg, &agent_id, &task_id, tail_lines, max_bytes, since)
        .await
}

/// `action` is `stop`, `pause` or `resume` (`terminate` and `kill` are read as `stop`).
#[cfg_attr(feature = "desktop", tauri::command)]
async fn control_background_task(
    state: State<'_, AppState>,
    agent_id: String,
    task_id: String,
    action: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    background_tasks::control(&state, &cfg, &agent_id, &task_id, &action).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn get_delegation_routing(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::get_delegation_routing_native(&state, &cfg, &agent_id).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn set_delegation_backend(
    state: State<'_, AppState>,
    agent_id: String,
    backend: String,
) -> Result<Value, String> {
    let cfg = state.snapshot_config()?;
    native_gateway::set_delegation_backend_native(&state, &cfg, &agent_id, &backend).await
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn interrupt_gateway_restart(state: State<'_, AppState>) -> Result<DeployActionResult, String> {
    state.deploy.interrupt_waiting_gateway_restart()
}

#[cfg_attr(feature = "desktop", tauri::command)]
fn dismiss_deploy_error(state: State<'_, AppState>) -> Result<(), String> {
    state.deploy.dismiss_error();
    Ok(())
}

#[cfg_attr(feature = "desktop", tauri::command)]
async fn check_app_updates(
    state: State<'_, AppState>,
    channel: Option<String>,
) -> Result<updater::UpdateCheckResult, String> {
    let cfg = state.snapshot_config()?;
    let active = state.active_stream_count();
    let resolved = updater::UpdateChannel::parse(
        channel.as_deref().or(Some(cfg.ui.update_channel.as_str())),
    );
    updater::check_for_updates(resolved, &state.deploy, &cfg, &state.gateway, &state.links, active)
        .await
}

#[cfg(feature = "desktop")]
#[tauri::command]
async fn apply_app_update(
    app: AppHandle,
    state: State<'_, AppState>,
    channel: Option<String>,
    gateway_host_ids: Option<Vec<String>>,
) -> Result<updater::UpdateApplyResult, String> {
    let cfg = state.snapshot_config()?;
    let active = state.active_stream_count();
    let resolved = updater::UpdateChannel::parse(
        channel.as_deref().or(Some(cfg.ui.update_channel.as_str())),
    );
    let resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
    let host_ids = gateway_host_ids.unwrap_or_default();
    updater::apply_update(
        app,
        resolved,
        &state.deploy,
        &cfg,
        &state.gateway,
        &state.links,
        active,
        &resume_ctx,
        &host_ids,
        &state.bridge_update_batch,
    )
    .await
}

/// Label of the main window and of its own webview.
#[cfg(feature = "desktop")]
pub(crate) const MAIN_LABEL: &str = "main";

/// Wrap the command handler so that only the Iris interface can call a command.
///
/// Tauri checks the capability files for plugin commands and for every call from a remote
/// page, but an app command called from a page it counts as local is let through. Iris shows
/// a sandbox in a window of its own; that page may never reach a command, whatever address
/// it manages to load, so every webview but `main` is refused here before a command runs.
#[cfg(feature = "desktop")]
fn main_webview_only<F>(handler: F) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static
where
    F: Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
{
    move |invoke| {
        if invoke.message.webview_ref().label() != MAIN_LABEL {
            invoke
                .resolver
                .reject("Iris commands are not available to this page.");
            return true;
        }
        handler(invoke)
    }
}

#[cfg(feature = "desktop")]
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // When relaunched by Rebuild & Restart, wait for the exiting instance to finish
    // releasing its single-instance lock before initializing Tauri plugins.
    deploy::wait_for_relaunch_parent_if_requested();

    let state = match AppState::load() {
        Ok(s) => s,
        Err(err) => {
            let cfg_path = default_config_path().ok();
            if let Some(ref p) = cfg_path {
                app_log::append_log(p, "ERROR", &app_log::format_startup_log_entry(&err));
            }
            let message = app_log::format_startup_config_error(cfg_path.as_deref(), &err);
            app_log::show_startup_error_dialog("Iris could not start", &message);
            std::process::exit(1);
        }
    };
    app_log::append_log(
        &state.config_path,
        "INFO",
        &format!("Iris v{} started", env!("CARGO_PKG_VERSION")),
    );
    let pending_deep_link = deep_link::PendingDeepLink::default();
    if let Some(target) = deep_link::extract_from_args(std::env::args().skip(1)) {
        pending_deep_link.set(target);
    }
    deep_link::register_windows_protocol_best_effort();

    let allow_multi = std::env::var("IRIS_ALLOW_MULTI_INSTANCE")
        .ok()
        .map(|v| matches!(v.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes"))
        .unwrap_or(false);

    let attachment_state = attachment_commands::AttachmentState::beside_config(&state.config_path);

    let mut builder = tauri::Builder::default();
    if !allow_multi {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            use tauri::Manager;
            if let Some(target) = deep_link::extract_from_args(args.iter().skip(1)) {
                if let Some(pending) = app.try_state::<deep_link::PendingDeepLink>() {
                    pending.set(target.clone());
                }
                let _ = app.emit("iris://deep-link", target);
            }
            // Started again by the person: bring the window back, also from the tray. A
            // second start at sign-in stays quiet.
            if !args.iter().any(|arg| arg == keep_running::START_HIDDEN_ARG) {
                keep_running::show_window(app);
            }
        }));
    }

    let app_handle_slot = Arc::clone(&state.app_handle);
    let startup_deploy = Arc::clone(&state.deploy);
    let startup_links = Arc::clone(&state.links);
    let startup_cfg = state.snapshot_config().ok();
    let startup_resume_ctx = restart_resume::RestartResumeContext::from_app_state(&state);
    let startup_events_rx = state.web_events.subscribe();

    builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            if let Ok(mut guard) = app_handle_slot.write() {
                *guard = Some(app.handle().clone());
            }
            {
                use tauri::Manager;
                if let Ok(resource_dir) = app.path().resource_dir() {
                    startup_deploy.set_resource_dir(resource_dir);
                }
            }
            toasts::register(app.handle());
            // The main window is built here rather than from the config alone so that its
            // webview reports downloads (`tauri.conf.json` marks it `create: false`).
            if let Some(window_config) = app
                .config()
                .app
                .windows
                .iter()
                .find(|w| w.label == MAIN_LABEL)
                .cloned()
            {
                let download_app = app.handle().clone();
                // Started at sign-in for paired devices: Iris waits in the tray, window unseen.
                let start_hidden = std::env::args().any(|arg| arg == keep_running::START_HIDDEN_ARG)
                    && startup_cfg.as_ref().is_some_and(|cfg| cfg.web_access.enabled);
                let window_builder =
                    tauri::WebviewWindowBuilder::from_config(app.handle(), &window_config)?
                        .visible(!start_hidden)
                        .on_download(move |_webview, event| downloads::handle(&download_app, event));
                // Only WebView2 asks about the window alone; elsewhere the question is also
                // asked for frames, and the pages the Artifacts tab shows would not load.
                #[cfg(windows)]
                let window_builder = {
                    let dev_url = app.config().build.dev_url.clone().filter(|_| tauri::is_dev());
                    window_builder.on_navigation(move |url| navigation::stays_in_iris(url, dev_url.as_ref()))
                };
                let main_window = window_builder.build()?;
                keep_running::watch_close(&main_window);
                keep_running::watch_window_visibility(&main_window, !start_hidden);
                // Voice calls on Linux: WebKitGTK captures no microphone until the setting is
                // on, and refuses a permission request nobody answers. Both are done for this
                // webview alone, and granted to the Iris page for audio and its own alerts only.
                #[cfg(target_os = "linux")]
                {
                    let dev_url = app.config().build.dev_url.clone();
                    main_window.with_webview(move |webview| {
                        use webkit2gtk::glib::prelude::Cast;
                        use webkit2gtk::{
                            NotificationPermissionRequest, PermissionRequestExt, SettingsExt,
                            UserMediaPermissionRequest, UserMediaPermissionRequestExt, WebViewExt,
                        };
                        let webview = webview.inner();
                        if let Some(settings) = WebViewExt::settings(&webview) {
                            settings.set_enable_media_stream(true);
                        }
                        // Until 2.50.4 WebKitGTK also asked for a page in a frame, such as the one
                        // in the browser sandbox, without saying whose question it was.
                        let asks_for_iris_only = unsafe {
                            use webkit2gtk::ffi;
                            (
                                ffi::webkit_get_major_version(),
                                ffi::webkit_get_minor_version(),
                                ffi::webkit_get_micro_version(),
                            ) >= (2, 50, 4)
                        };
                        webview.connect_permission_request(move |webview, request| {
                            let media = request.downcast_ref::<UserMediaPermissionRequest>();
                            let alerts = request.downcast_ref::<NotificationPermissionRequest>();
                            if media.is_none() && alerts.is_none() {
                                return false;
                            }
                            let iris_page = webview
                                .uri()
                                .and_then(|uri| tauri::Url::parse(&uri).ok())
                                .is_some_and(|url| {
                                    (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
                                        || (tauri::is_dev()
                                            && dev_url
                                                .as_ref()
                                                .is_some_and(|dev| dev.origin() == url.origin()))
                                });
                            let wanted = match media {
                                Some(media) => {
                                    media.is_for_audio_device() && !media.is_for_video_device()
                                }
                                None => asks_for_iris_only,
                            };
                            if iris_page && wanted {
                                request.allow();
                            } else {
                                request.deny();
                            }
                            true
                        });
                    })?;
                }
            }
            // Web and mobile access costs nothing while it is off: no listener, no task.
            if startup_cfg.as_ref().is_some_and(|cfg| cfg.web_access.enabled) {
                let web_app = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let _ = web_access::apply_saved(&web_app).await;
                    let _ = web_access::follow_private_address(&web_app).await;
                });
            }
            tauri::async_runtime::spawn(async move {
                restart_resume::spawn_startup_resume_listener(
                    startup_resume_ctx,
                    startup_events_rx,
                );
                if let Some(cfg) = startup_cfg {
                    // Start warming local host ticket channels immediately at launch so native-http
                    // and WS are ready as soon as possible (cached session lists paint immediately).
                    startup_links.warm_local_hosts(&cfg);
                }
            });
            Ok(())
        })
        .manage(state)
        .manage(pending_deep_link)
        .manage(attachment_state)
        .manage(terminal::TerminalManager::new())
        .manage(downloads::DownloadTracker::default())
        .manage(web_access::WebAccess::default())
        .manage(web_access::PairedDevices::default())
        .manage(web_access::PrivateAddressSeen::default())
        .manage(keep_running::Quitting::default())
        .manage(keep_running::WindowVisibility::default())
        .invoke_handler(main_webview_only(tauri::generate_handler![
            get_app_bootstrap,
            save_ui_preferences,
            open_config_folder,
            get_diagnostics_summary,
            save_new_session_defaults,
            save_agent_settings,
            load_local_session_state,
            save_local_session_state,
            patch_local_session_state,
            remove_project,
            set_host_secret,
            delete_host_secret,
            check_host_secret,
            get_hosts_health,
            get_host_health,
            list_all_sessions,
            list_agent_sessions,
            create_session,
            get_session,
            patch_session,
            delete_session,
            fork_session,
            fork_through_message,
            set_session_workspace,
            rewind_session,
            compress_session,
            get_session_messages,
            search_messages,
            list_skills,
            get_model_options,
            set_session_model,
            list_all_jobs,
            list_agent_jobs,
            list_job_runs,
            create_job,
            patch_job,
            delete_job,
            pause_job,
            resume_job,
            run_job_now,
            start_run,
            get_run,
            approve_run,
            list_pending_approvals,
            respond_pending_approval,
            take_pending_deep_link,
            steer_run,
            stop_run,
            subscribe_run_events,
            unsubscribe_run_events,
            get_deploy_status,
            diagnostics::get_connection_readiness,
            reload_or_restart_app,
            restart_local_gateway,
            install_local_bridge_plugin,
            interrupt_gateway_restart,
            dismiss_deploy_error,
            check_app_updates,
            apply_app_update,
            restart_resume::set_active_session_hint,
            restart_resume::get_restart_resume_state,
            restart_resume::run_restart_resume,
            account_pool::get_account_pool,
            account_usage::get_account_usage,
            account_usage::check_usage_source,
            gpu::get_host_gpus,
            hermes_update::get_hermes_update,
            voice::voice_live,
            microphone::reset_microphone_permission,
            toasts::toast_access,
            toasts::show_toast,
            toasts::withdraw_toasts,
            keep_running::show_main_window,
            account_pool::set_account_pool_priority,
            account_pool::reset_account_pool_cooldowns,
            account_pool::rename_account_pool_credential,
            account_pool::reorder_account_pool_credentials,
            session_seen::get_session_seen,
            session_seen::save_session_seen,
            provider_auth::get_provider_auth,
             custom_endpoints::custom_endpoints,
             local_models::local_model_runtime,
            provider_auth::refresh_model_options,
            provider_auth::start_provider_login,
            provider_auth::poll_provider_login,
            provider_auth::cancel_provider_login,
            provider_auth::set_provider_api_key,
            provider_auth::open_external_url,
            provider_auth::open_web_link,
            session_metrics::get_session_metrics,
            running_sessions::list_running_sessions,
            session_link::watch_session,
            session_link::answer_run_question,
            session_link::get_session_links,
            list_session_subagents,
            get_subagent_tail,
            get_subagent_transcript,
            steer_subagent,
            continue_subagent,
            stop_subagent,
            list_background_tasks,
            list_all_background_tasks,
            get_background_task_output,
            control_background_task,
            get_delegation_routing,
            set_delegation_backend,
            agent_models::get_agent_models_bundle,
            agent_models::get_agent_fallback_chain,
            agent_models::set_agent_fallback_chain,
            agent_models::get_agent_delegation_defaults,
            agent_models::set_agent_delegation_defaults,
            agent_models::get_agent_tool_routes,
            agent_models::set_agent_tool_routes,
            agent_models::get_session_model_events,
            session_titles::get_title_capabilities,
            session_titles::generate_session_title,
            workspace_settings::settings_get_workspace,
            workspace_settings::settings_create_host,
            workspace_settings::settings_update_host,
            workspace_settings::settings_remove_host,
            workspace_settings::settings_set_host_token,
            workspace_settings::settings_clear_host_token,
            workspace_settings::settings_test_host_connection,
            workspace_settings::settings_list_host_profiles,
            bridge_update::inspect_host_bridge_update,
            bridge_update::start_host_bridge_update,
            bridge_update::interrupt_host_bridge_update,
            bridge_update::cancel_host_bridge_update,
            bridge_update::get_host_bridge_update_status,
            bridge_update::get_bridge_update_batch,
            bridge_update::dismiss_bridge_update_batch,
            workspace_settings::settings_create_agent,
            workspace_settings::settings_update_agent,
            workspace_settings::settings_remove_agent,
            workspace_settings::settings_create_project,
            workspace_settings::settings_update_project,
            workspace_settings::settings_remove_project,
            workspace_settings::settings_hide_projects,
            workspace_settings::settings_restore_project,
            sandboxes::sandboxes_list,
            sandboxes::sandboxes_create,
            sandboxes::sandboxes_update,
            sandboxes::sandboxes_rename,
            sandboxes::sandboxes_remove,
            sandboxes::sandboxes_test_connection,
            sandboxes::sandboxes_open_window,
            sandboxes::sandboxes_open_external,
            folders::inspect_folder,
            folders::list_host_folders,
            folders::get_folder_start_dir,
            folders::remember_folder_start_dir,
            attachment_commands::attachments_stage_paths,
            attachment_commands::attachments_stage_text,
            attachment_commands::attachments_read_clipboard,
            attachment_commands::attachments_capture_targets,
            attachment_commands::attachments_capture,
            attachment_commands::attachments_preview,
            attachment_commands::attachments_lookup,
            attachment_commands::attachments_discard,
            attachment_commands::attachments_prune,
            attachment_commands::attachments_upload,
            attachment_commands::attachments_cancel_upload,
            attachment_commands::attachments_capabilities,
            attachment_commands::attachments_model_vision,
            attachment_commands::search_project_files,
            attachment_commands::check_workspace_files,
            attachment_commands::send_turn,
            attachment_commands::sent_image_thumbnails,
            attachment_commands::sent_image_preview,
            resolve_inline_media,
            preview_workspace_file,
            create_html_preview_url,
            open_page_in_browser,
            download_workspace_file,
            list_workspace_dir,
            workspace_git_status,
            open_workspace_folder,
            get_session_changes,
            get_session_change_diff,
            get_project_note,
            save_project_note,
            open_local_media,
            terminal::terminal_spawn,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill,
            save_file::save_text_file,
            downloads::reveal_download,
            browser_leftovers::browser_leftovers,
            browser_leftovers::browser_leftovers_delete,
            web_access::get_web_access,
            web_access::set_web_access,
            web_access::web_access_new_code,
            web_access::web_access_rename_device,
            web_access::web_access_remove_devices,
            web_access::web_access_set_up_private_address,
            web_access::web_access_remove_private_address,
            web_access::web_access_set_start_at_login,
        ]))
        .build(tauri::generate_context!())
        .expect("error while running Iris application")
        .run(|app, event| {
            // No shell of the workspace rail's terminal outlives the app.
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                if let Some(terminals) = app.try_state::<terminal::TerminalManager>() {
                    terminals.kill_all();
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_events_leave_a_slow_reader_fewer_to_catch_up_on() {
        let (tx, mut slow) = broadcast::channel(WEB_EVENT_SLOTS);
        let mut quick = tx.subscribe();
        let emitter = EventEmitter::for_channel(tx);
        let take = |reader: &mut broadcast::Receiver<WebEvent>| {
            let mut taken = Vec::new();
            loop {
                match reader.try_recv() {
                    Ok(ev) if ev.event.is_empty() => {}
                    Ok(ev) => taken.push(ev.payload["n"].as_u64().unwrap()),
                    Err(broadcast::error::TryRecvError::Lagged(_)) => {}
                    Err(_) => return taken,
                }
            }
        };

        // Ordinary events take one slot each.
        let count = WEB_EVENT_SLOTS as u64;
        for n in 0..count {
            emitter.emit("small", &serde_json::json!({ "n": n }));
        }
        assert_eq!(take(&mut slow).len(), WEB_EVENT_SLOTS);
        assert_eq!(take(&mut quick).len(), WEB_EVENT_SLOTS);

        let text = "A".repeat(1024 * 1024);
        for n in 0..100 {
            emitter.emit("large", &serde_json::json!({ "n": n, "text": text }));
            assert_eq!(take(&mut quick), [n]);
        }
        let waited = take(&mut slow);
        assert!((32..=64).contains(&waited.len()), "{}", waited.len());
        assert_eq!(waited.last(), Some(&99));
    }

    #[test]
    fn reveal_command_targets_the_folder_that_holds_the_config_file() {
        let path = Path::new("workspace").join("iris-config").join("config.json");
        let (program, args) = reveal_in_file_manager_command(&path);
        assert!(!program.is_empty());
        assert_eq!(
            args,
            vec![Path::new("workspace").join("iris-config").into_os_string()]
        );
    }

    #[test]
    fn reveal_command_falls_back_to_the_path_itself_without_a_parent() {
        let (_, args) = reveal_in_file_manager_command(Path::new("config.json"));
        assert_eq!(args, vec![OsString::from("config.json")]);
    }

    #[test]
    fn bootstrap_serializes_build_stamps_in_camel_case() {
        let boot = AppBootstrap {
            app_version: "0.1.0".to_string(),
            build_sha: "aaaa1111bbbb".to_string(),
            build_date: "2026-01-01T00:00:00Z".to_string(),
            latest_tag: Some("v0.1.0".to_string()),
            commits_ahead_of_tag: Some(2),
            config_path: "/workspace/iris-config/config.json".to_string(),
            config: IrisConfig::default(),
        };
        let json = serde_json::to_value(&boot).expect("serialize bootstrap");
        assert_eq!(json["buildSha"], "aaaa1111bbbb");
        assert_eq!(json["buildDate"], "2026-01-01T00:00:00Z");
        assert_eq!(json["config"]["ui"]["chatWidth"], "comfortable");
    }

    /// Commands that replace the configuration. They take a plain `AppState` only in the web
    /// build.
    #[cfg(not(feature = "desktop"))]
    const REPLACING_COMMANDS: [(&str, fn(&AppState) -> Result<(), String>); 6] = [
        ("get_app_bootstrap", |state| get_app_bootstrap(IrisState(state)).map(|_| ())),
        ("save_ui_preferences", |state| {
            let ui = serde_json::json!({ "density": "compact" });
            save_ui_preferences(IrisState(state), ui, None).map(|_| ())
        }),
        ("save_new_session_defaults", |state| {
            let defaults = NewSessionDefaults { auto_name: Some(false), ..Default::default() };
            save_new_session_defaults(IrisState(state), defaults).map(|_| ())
        }),
        ("save_agent_settings", |state| {
            save_agent_settings(IrisState(state), AgentSettings::default()).map(|_| ())
        }),
        ("remove_project", |state| remove_project(IrisState(state), "demo-app".to_string()).map(|_| ())),
        ("remember_folder_start_dir", |state| {
            folders::remember_folder_start_dir(IrisState(state), None, "/workspace/demo-app".to_string())
        }),
    ];

    #[cfg(not(feature = "desktop"))]
    fn state_with_web_access_on(dir: &Path) -> (PathBuf, AppState) {
        let path = dir.join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.web_access.enabled = true;
        cfg.projects.push(ProjectConfig {
            id: "demo-app".to_string(),
            name: "Demo App".to_string(),
            path: "/workspace/demo-app".to_string(),
            default_agent_id: None,
        });
        config::save_config(&path, &cfg).unwrap();
        let state = AppState::load_headless(Some(path.clone())).unwrap();
        (path, state)
    }

    /// Each command is held up just before it may replace the configuration, while another
    /// part of Iris turns web access off. It must not bring back the value from before.
    #[cfg(not(feature = "desktop"))]
    #[test]
    fn a_command_in_flight_never_undoes_a_settings_change() {
        for (name, command) in REPLACING_COMMANDS {
            let dir = tempfile::tempdir().unwrap();
            let (path, state) = state_with_web_access_on(dir.path());
            let before = std::fs::read_to_string(&path).unwrap();

            std::thread::scope(|scope| {
                // A reader keeps the command from replacing the configuration, not from
                // copying it.
                let reading = state.config.read().unwrap();
                let running = scope.spawn(|| command(&state));
                std::thread::sleep(std::time::Duration::from_millis(200));
                assert_eq!(
                    std::fs::read_to_string(&path).unwrap(),
                    before,
                    "{name} wrote the file without the lock"
                );
                drop(reading);
                apply_and_save(&path, &state.config, |cfg| {
                    cfg.web_access.enabled = false;
                    Ok(())
                })
                .unwrap();
                running.join().unwrap().unwrap();
            });

            assert!(!state.config.read().unwrap().web_access.enabled, "{name} in memory");
            assert!(!load_or_init_config(&path).unwrap().web_access.enabled, "{name} on disk");
        }
    }

    /// The desktop app and `iris-web` may share one config folder.
    #[cfg(not(feature = "desktop"))]
    #[test]
    fn a_command_never_undoes_what_another_program_saved() {
        for (name, command) in REPLACING_COMMANDS {
            let dir = tempfile::tempdir().unwrap();
            let (path, state) = state_with_web_access_on(dir.path());
            let other = AppState::load_headless(Some(path.clone())).unwrap();
            apply_and_save(&path, &other.config, |cfg| {
                cfg.web_access.enabled = false;
                Ok(())
            })
            .unwrap();

            command(&state).unwrap();
            assert!(!load_or_init_config(&path).unwrap().web_access.enabled, "{name} on disk");
            assert!(!state.config.read().unwrap().web_access.enabled, "{name} in memory");
        }
    }

    /// The file is read only once the lock is held, so the answer and the live configuration
    /// both have a change that was saved while the command waited.
    #[cfg(not(feature = "desktop"))]
    #[test]
    fn bootstrap_reads_the_file_under_the_lock() {
        let dir = tempfile::tempdir().unwrap();
        let (path, state) = state_with_web_access_on(dir.path());

        let boot = std::thread::scope(|scope| {
            let mut changing = state.config.write().unwrap();
            let running = scope.spawn(|| get_app_bootstrap(IrisState(&state)));
            std::thread::sleep(std::time::Duration::from_millis(200));
            changing.web_access.enabled = false;
            config::save_config(&path, &changing).unwrap();
            drop(changing);
            running.join().unwrap().unwrap()
        });
        assert!(!boot.config.web_access.enabled);
        assert!(!state.config.read().unwrap().web_access.enabled);
    }
}
