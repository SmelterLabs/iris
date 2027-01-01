use crate::private_files;
use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ConfigError {
    #[error("unable to determine platform config directory")]
    NoConfigDir,
    #[error("failed reading config file {path}: {source}")]
    Read {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("failed parsing config file {path}: {source}")]
    Parse {
        path: PathBuf,
        #[source]
        source: serde_json::Error,
    },
    #[error("failed writing config file {path}: {source}")]
    Write {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
}

/// How the conversations of a host's agents are run.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionConnection {
    /// Over the gateway's own session connection when the gateway runs on this computer,
    /// otherwise over the HTTP API (preserves backward compatibility for existing remote hosts).
    #[default]
    Auto,
    /// Explicitly over the native Hermes gateway connection (`LocalNative` for loopback hosts,
    /// `RemoteNative` over HTTPS/WSS for non-loopback hosts). Never silently falls back to `:8642`.
    Native,
    /// Always over the HTTP API.
    Api,
}

impl SessionConnection {
    pub fn is_auto(&self) -> bool {
        matches!(self, Self::Auto)
    }

    pub fn parse(raw: &str) -> Self {
        match raw.trim() {
            value if value.eq_ignore_ascii_case("api") => Self::Api,
            value if value.eq_ignore_ascii_case("native") => Self::Native,
            _ => Self::Auto,
        }
    }
}

/// Reads `sessionConnection` without ever failing the whole config: `api` -> `Api`,
/// `native` -> `Native`, anything else -> `Auto`.
fn lenient_session_connection<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<SessionConnection, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw
        .as_ref()
        .and_then(Value::as_str)
        .map(SessionConnection::parse)
        .unwrap_or(SessionConnection::Auto))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostConfig {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub secret_ref: String,
    #[serde(default)]
    pub hermes_home: Option<String>,
    #[serde(default)]
    pub gateway_restart_command: Option<String>,
    /// Overall time allowed for a local gateway restart, in seconds (default 300).
    #[serde(default)]
    pub gateway_restart_timeout_secs: Option<u64>,
    /// How conversations of this host's agents are run. Written only when it is not `auto`.
    #[serde(
        default,
        deserialize_with = "lenient_session_connection",
        skip_serializing_if = "SessionConnection::is_auto"
    )]
    pub session_connection: SessionConnection,
}

/// Authoritative transport mode for a configured Hermes host.
///
/// A host uses EITHER a native Hermes gateway connection (`LocalNative` or `RemoteNative`)
/// OR the explicit legacy HTTP API (`LegacyHttpApi`) — never both on the same host, and
/// never silently falling back from native to `:8642`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostTransportMode {
    /// Local host (loopback address) with `sessionConnection != "api"`. Communicates exclusively
    /// over Hermes's shared gateway socket (`/api/ws`) and authenticated loopback `native-http`
    /// on `api_origin` via `hermes gateway tickets --serve`; never touches port `:8642`.
    LocalNative,
    /// Non-loopback host explicitly configured with `sessionConnection: "native"`. Requires
    /// `https://`, authenticates REST routes with `X-Hermes-Session-Token`, mints single-use
    /// gateway tickets via `POST /api/webapp/socket-ticket?socket=gateway`, and speaks JSON-RPC
    /// over `wss://.../api/ws`. Never silently falls back to `:8642`.
    RemoteNative,
    /// Explicit legacy HTTP API mode (`:8642`): either a remote host without
    /// `sessionConnection: "native"` or a local host explicitly configured as
    /// `sessionConnection: "api"` (HTTP API — older mode) in Settings.
    LegacyHttpApi,
}

impl HostTransportMode {
    pub fn is_native(self) -> bool {
        matches!(self, Self::LocalNative | Self::RemoteNative)
    }

    pub fn is_local_native(self) -> bool {
        matches!(self, Self::LocalNative)
    }

    pub fn is_remote_native(self) -> bool {
        matches!(self, Self::RemoteNative)
    }
}

impl HostConfig {
    /// Returns the single transport mode Iris uses for this host.
    pub fn transport_mode(&self) -> HostTransportMode {
        if self.session_connection == SessionConnection::Api
            || std::env::var("IRIS_SESSION_CONNECTION")
                .is_ok_and(|v| v.trim().eq_ignore_ascii_case("api"))
        {
            return HostTransportMode::LegacyHttpApi;
        }
        if crate::deploy::is_local_base_url(&self.base_url) {
            HostTransportMode::LocalNative
        } else if self.session_connection == SessionConnection::Native {
            HostTransportMode::RemoteNative
        } else {
            HostTransportMode::LegacyHttpApi
        }
    }

    /// True only when this host uses legacy HTTP API mode (`:8642`).
    pub fn uses_legacy_http_api(&self) -> bool {
        self.transport_mode() == HostTransportMode::LegacyHttpApi
    }

    /// True when this host uses native gateway transport (`LocalNative` or `RemoteNative`).
    pub fn uses_native_transport(&self) -> bool {
        self.transport_mode().is_native()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub id: String,
    pub host_id: String,
    #[serde(default)]
    pub profile: Option<String>,
    pub name: String,
    pub color: String,
    #[serde(default)]
    pub default_project: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectConfig {
    pub id: String,
    pub name: String,
    pub path: String,
    /// `agents[].id` of the agent a new session in this project starts on. Unset means Iris
    /// works it out (the agent whose default project this is, then the agent last used here).
    /// Always written, as `null` when unset, so clearing it is not undone by `save_config`.
    #[serde(default)]
    pub default_agent_id: Option<String>,
}

/// Where a browser sandbox is shown: inside the right rail, or in a window of its own.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SandboxDisplayMode {
    #[default]
    Embedded,
    Window,
}

impl<'de> Deserialize<'de> for SandboxDisplayMode {
    /// Any value other than `window` reads as `embedded`, so a hand-edited or newer file
    /// never fails the whole config load over this one field.
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Value::deserialize(deserializer)?;
        Ok(match raw.as_str().map(str::trim) {
            Some(mode) if mode.eq_ignore_ascii_case("window") => Self::Window,
            _ => Self::Embedded,
        })
    }
}

/// A remote browser the user runs themselves (noVNC, Kasm, a browser in Docker, ...) and
/// opens in the Sandbox tab of the right rail. Holds no credentials: signing in happens
/// inside the sandbox.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxConfig {
    pub id: String,
    pub name: String,
    /// An `http://` or `https://` address (see `sandboxes::validate_sandbox_url`).
    pub url: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub display_mode: SandboxDisplayMode,
    /// Names (or parts of names) of the agent tools that work in this sandbox. When an agent
    /// starts one, Iris shows this sandbox in the right rail. Empty: never opened that way.
    #[serde(default)]
    pub agent_tools: Vec<String>,
    /// Names (or parts of names) of the agent tools that give this sandbox back. When an
    /// agent's call of one succeeds, Iris closes the Sandbox tab it opened for that agent.
    #[serde(default)]
    pub release_tools: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FavoriteModel {
    pub provider: String,
    pub model: String,
}

/// What a new session starts with. Every field is optional: an unset
/// field (or one naming something that no longer exists) keeps the built-in behavior.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NewSessionDefaults {
    #[serde(default)]
    pub host_id: Option<String>,
    #[serde(default)]
    pub agent_id: Option<String>,
    /// `projects[].id`; unset means the agent's own default project.
    #[serde(default)]
    pub project_id: Option<String>,
    /// Where the default model lived before `agentSettings` existed. It is only read, by
    /// `IrisConfig::migrate`, which moves it to `agentSettings.global.defaultModel`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<FavoriteModel>,
    /// Whether a new session is named from its first message. Unset means on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_name: Option<bool>,
    /// The model that writes session names. Unset means automatic.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub naming_model: Option<FavoriteModel>,
}

impl NewSessionDefaults {
    /// Trim ids and drop blank or half-filled values so the file never stores noise.
    pub fn normalized(self) -> Self {
        fn clean(value: Option<String>) -> Option<String> {
            value
                .map(|v| v.trim().to_string())
                .filter(|v| !v.is_empty())
        }
        fn clean_model(value: Option<FavoriteModel>) -> Option<FavoriteModel> {
            value.and_then(|m| {
                let provider = m.provider.trim().to_string();
                let model = m.model.trim().to_string();
                (!provider.is_empty() && !model.is_empty())
                    .then_some(FavoriteModel { provider, model })
            })
        }
        Self {
            host_id: clean(self.host_id),
            agent_id: clean(self.agent_id),
            project_id: clean(self.project_id),
            // Moved to `agentSettings.global.defaultModel`; never written here again.
            model: None,
            // Only the non-default choice is stored.
            auto_name: self.auto_name.filter(|on| !*on),
            naming_model: clean_model(self.naming_model),
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SmartFolderRule {
    pub id: String,
    pub name: String,
    pub title_prefix: String,
    pub also_show_in_regular: bool,
    pub open: bool,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, Value>,
}

/// A folder whose sessions the project-grouped sidebar list leaves out. The folder is the key,
/// not the heading: headings are folder names, which unrelated folders can share.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HiddenProject {
    /// The heading it had, for the list in Settings.
    pub name: String,
    pub path: String,
    /// The host of a folder Iris only knew from its sessions; that exact folder is hidden.
    /// `None` for a removed project, which had no host: its folder and everything below it is
    /// hidden on every host, the same sessions the project held.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_id: Option<String>,
    /// Unix seconds. A new session started after this is shown before its first message.
    #[serde(default)]
    pub hidden_at: i64,
}

/// A request the user saved from a message, offered under the message box of a new chat.
/// Plain text: no attachment, permission or agent goes with it.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SavedRequest {
    pub id: String,
    pub text: String,
    /// The name the user gave it; `None` shows its first line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Folder of the one project it is offered in; `None` offers it in every project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_path: Option<String>,
}

/// A document pinned to a project: a link to the live file, never a copy.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectPin {
    pub id: String,
    /// Folder of the project it is pinned in.
    pub project_path: String,
    /// Full path of the file on the agent's host.
    pub path: String,
    pub agent_id: String,
    /// The agent's name when the file was pinned, for when it is no longer in Iris.
    #[serde(default)]
    pub agent_name: String,
    /// Unix seconds.
    #[serde(default)]
    pub pinned_at: i64,
}

/// Skips entries that cannot be read, so one bad row never fails the whole config load.
fn lenient_rows<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    deserializer: D,
) -> Result<Vec<T>, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    let Some(Value::Array(items)) = raw else {
        return Ok(Vec::new());
    };
    Ok(items
        .into_iter()
        .filter_map(|item| serde_json::from_value(item).ok())
        .collect())
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferences {
    pub group_by: String,
    pub order_by: String,
    pub order_direction: String,
    pub density: String,
    /// Saved manual order of project group keys in the sidebar, used while
    /// `project_order_mode` is `manual`.
    #[serde(default)]
    pub project_order: Vec<String>,
    /// How sidebar project groups are ordered: `manual` (the saved order) or `recent`
    /// (most recently updated first). `None` in a file written before the setting
    /// existed; the UI then picks `manual` when an order is saved and `recent` otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_order_mode: Option<String>,
    /// Order the user gave the sidebar's agent chips, as `agents[].id`. Empty is the
    /// configured order. Agents it does not name follow the ones it does, and an id that
    /// matches no agent is ignored by the UI and dropped on its next save.
    #[serde(default)]
    pub agent_order: Vec<String>,
    /// Folders taken out of the project-grouped sidebar list. Changed only through the
    /// commands in `workspace_settings.rs`; a `save_ui_preferences` payload leaves it out,
    /// which keeps the saved list.
    #[serde(default, deserialize_with = "lenient_rows")]
    pub hidden_projects: Vec<HiddenProject>,
    /// Omission preserves saved rules. An explicit empty array removes the last folder
    /// and must still be serialized when merging with the previous file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub smart_folders: Option<Vec<SmartFolderRule>>,
    /// Models starred in the model picker (non-secret UI state).
    #[serde(default)]
    pub favorite_models: Vec<FavoriteModel>,
    /// Requests saved from messages, in the order a new chat offers them.
    #[serde(default, deserialize_with = "lenient_rows")]
    pub saved_requests: Vec<SavedRequest>,
    /// Documents pinned to a project, for all projects.
    #[serde(default, deserialize_with = "lenient_rows")]
    pub project_pins: Vec<ProjectPin>,
    /// Whether a new chat shows the ready-made ideas under its message box.
    #[serde(default = "default_true", deserialize_with = "lenient_bool_default_true")]
    pub show_new_chat_ideas: bool,
    /// Width of the chat column inside the chat area: `narrow`, `comfortable`, `wide` or
    /// `full`. The UI treats any other value as `comfortable`.
    #[serde(default = "default_chat_width")]
    pub chat_width: String,
    /// How much agent activity the chat transcript lists: `compact`, `expanded` or
    /// `hidden`. The UI treats any other value as `compact`.
    #[serde(default = "default_activity_detail")]
    pub activity_detail: String,
    /// Whether each chat bubble shows when it was sent or finished.
    #[serde(default = "default_true")]
    pub show_message_timestamps: bool,
    /// Whether assistant replies show the compact per-message token usage pill.
    #[serde(default = "default_true")]
    pub show_message_usage: bool,
    /// Sidebar width in pixels. The UI clamps it to its own limits and to the window.
    #[serde(default = "default_sidebar_width")]
    pub sidebar_width: u32,
    /// Whether the sidebar is hidden.
    #[serde(default)]
    pub sidebar_collapsed: bool,
    /// Collapsed sidebar groups, each as `<groupBy>:<group key>`.
    #[serde(default)]
    pub collapsed_groups: Vec<String>,
    /// Text size of the chat area in percent (100 is the standard size). The UI clamps
    /// it to its own limits when read.
    #[serde(default = "default_text_size")]
    pub chat_text_size: u32,
    /// Text size of the session sidebar in percent, independent of the chat text size.
    #[serde(default = "default_text_size")]
    pub sidebar_text_size: u32,
    /// Text size of the rest of the app (top bar, status bar, workspace rail, Settings,
    /// dialogs and menus) in percent, independent of the chat and sidebar text sizes.
    #[serde(default = "default_text_size")]
    pub app_text_size: u32,
    /// Whether the status bar along the bottom of the window is shown.
    #[serde(default = "default_true")]
    pub status_bar_visible: bool,
    /// Items the user took off the status bar (right-click on the bar), by segment id, for
    /// example `cache` or `rate`. The UI ignores ids it does not know.
    #[serde(default)]
    pub status_bar_hidden_items: Vec<String>,
    /// Address of the user's own that reports account usage beside the gateway (docs/models.md);
    /// empty for none.
    #[serde(default)]
    pub usage_source: String,
    /// The theme: `dusk` (dark), `morning` (light) or `system`. The UI treats any other value
    /// as `dusk`.
    #[serde(default = "default_theme")]
    pub theme: String,
    /// How see-through menus, popovers and dialogs are: `glass`, `more-solid` or
    /// `solid`. The UI treats any other value as `glass`.
    #[serde(default = "default_menu_transparency")]
    pub menu_transparency: String,
    /// Release channel for in-app update checks: `stable` (tagged releases, default)
    /// or `main` (latest commits on the `main` branch).
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    /// Whether Iris automatically resumes active sessions after an Iris update/restart
    /// or local gateway restart. Defaults to `true`.
    #[serde(default = "default_true", deserialize_with = "lenient_bool_default_true")]
    pub auto_resume_after_restart: bool,
    /// Kinds of computer alert that are turned off: `waiting`, `finished` or `failed`. The UI
    /// ignores any other value.
    #[serde(default, deserialize_with = "lenient_string_vec")]
    pub muted_alerts: Vec<String>,
    /// Whether the right rail (the workspace panel beside the chat) is open.
    #[serde(default)]
    pub right_rail_open: bool,
    /// Right rail width in pixels. The UI clamps it to its own limits and to the window.
    #[serde(default = "default_right_rail_width")]
    pub right_rail_width: u32,
    /// The right rail tab last shown: `artifacts`, `files`, `terminal`, `browser` or
    /// `changes`. The UI treats any other value as `artifacts`.
    #[serde(default = "default_right_rail_tab")]
    pub right_rail_tab: String,
    /// Whether the right rail is split into two side-by-side panes (capped at 2).
    #[serde(default)]
    pub right_rail_split: bool,
    /// Active tab of the second right-rail pane when split.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub right_rail_secondary_tab: Option<String>,
    /// Section IDs hidden in the Environment tab via Customize Sections.
    #[serde(default)]
    pub environment_hidden_sections: Vec<String>,
    /// Host selected in the header; `None` is the All hosts view. Always written, also as
    /// `null`, so choosing All hosts replaces a saved host. The UI treats the id of a host
    /// that is no longer configured as All hosts.
    #[serde(default)]
    pub host_filter: Option<String>,
    /// The agent (`agents[].id`) whose chip the sidebar opens on; unset is All agents and
    /// is left out of the file. In a `save_ui_preferences` payload `None` means "not sent"
    /// and a blank string clears the setting (see `UiPreferences::carrying_over`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub startup_agent_id: Option<String>,
    /// What a new session starts with. `None` in a `save_ui_preferences` payload
    /// means "not sent": the saved value is kept (see `UiPreferences::carrying_over`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub new_session_defaults: Option<NewSessionDefaults>,
    /// Folder the folder chooser last picked from, per host id, so it opens there next time.
    /// Saved through its own command; `None` in a `save_ui_preferences` payload means
    /// "not sent" and the saved value is kept.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folder_start_dirs: Option<BTreeMap<String, String>>,
    /// `ui` keys this build does not know (written by a newer or differently built
    /// Iris). They are kept and written back so a save never deletes them.
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl UiPreferences {
    /// Return the number of invalid rows removed. Ignore them in a hand-edited file,
    /// but reject a bad preferences update before replacing the saved list.
    pub fn normalize_smart_folders(&mut self) -> usize {
        let Some(rules) = &mut self.smart_folders else {
            return 0;
        };
        let count = rules.len();
        let mut ids = HashSet::new();
        rules.retain_mut(|rule| {
            rule.id = rule.id.trim().to_owned();
            rule.name = rule.name.trim().to_owned();
            rule.title_prefix = rule.title_prefix.trim().to_owned();
            !rule.id.is_empty()
                && !rule.name.is_empty()
                && !rule.title_prefix.is_empty()
                && ids.insert(rule.id.clone())
        });
        count - rules.len()
    }

    /// These preferences with the keys of `patch` laid over them: what `save_ui_preferences`
    /// stores. A key the patch leaves out keeps its saved value, so a client can save the
    /// keys that are its to save (a browser client never sends the layout of its screen)
    /// without knowing or disturbing the rest.
    pub fn patched(&self, patch: Value) -> Result<UiPreferences, String> {
        let Value::Object(patch) = patch else {
            return Err("Interface preferences must be an object of settings.".to_string());
        };
        let validates_usage_source = patch.contains_key("usageSource");
        let mut merged = serde_json::to_value(self).expect("ui preferences serialize");
        merged
            .as_object_mut()
            .expect("ui preferences serialize as an object")
            .extend(patch);
        let mut ui: UiPreferences = serde_json::from_value(merged)
            .map_err(|e| format!("Iris could not read the interface preferences: {e}"))?;
        if validates_usage_source {
            ui.usage_source = crate::account_usage::validate_usage_source_url(&ui.usage_source)?;
        }
        if ui.normalize_smart_folders() != 0 {
            return Err("Each Smart Folder needs a unique ID, a name and a title prefix.".to_string());
        }
        Ok(ui.carrying_over(self))
    }

    /// Keep omitted settings and unknown fields when a caller replaces the UI section.
    pub fn carrying_over(mut self, previous: &UiPreferences) -> Self {
        fn keep_extra(
            next: &mut serde_json::Map<String, Value>,
            old: &serde_json::Map<String, Value>,
        ) {
            for (key, value) in old {
                next.entry(key).or_insert_with(|| value.clone());
            }
        }

        if let Some(saved) = &previous.smart_folders {
            if let Some(rules) = &mut self.smart_folders {
                for rule in rules {
                    if let Some(old) = saved.iter().find(|old| old.id == rule.id) {
                        keep_extra(&mut rule.extra, &old.extra);
                    }
                }
            } else {
                self.smart_folders = Some(saved.clone());
            }
        }
        self.startup_agent_id = match self.startup_agent_id {
            None => previous.startup_agent_id.clone(),
            Some(id) => Some(id.trim().to_string()).filter(|id| !id.is_empty()),
        };
        if self.new_session_defaults.is_none() {
            self.new_session_defaults = previous.new_session_defaults.clone();
        }
        if self.folder_start_dirs.is_none() {
            self.folder_start_dirs = previous.folder_start_dirs.clone();
        }
        keep_extra(&mut self.extra, &previous.extra);
        self
    }
}

/// Most entries a fallback chain may hold. The settings page offers no more, and a longer
/// list in the file is cut here.
pub const MAX_FALLBACK_MODELS: usize = 10;

fn clean_model(model: FavoriteModel) -> Option<FavoriteModel> {
    let provider = model.provider.trim().to_string();
    let model = model.model.trim().to_string();
    (!provider.is_empty() && !model.is_empty()).then_some(FavoriteModel { provider, model })
}

/// Whether two entries name the same model. Case is ignored, as it is where a chain is
/// sent to a gateway (`agent_models.rs`) and stored by the bridge plugin.
fn same_chain_model(a: &FavoriteModel, b: &FavoriteModel) -> bool {
    a.provider.eq_ignore_ascii_case(&b.provider) && a.model.eq_ignore_ascii_case(&b.model)
}

fn clean_chain(chain: Vec<FavoriteModel>) -> Vec<FavoriteModel> {
    let mut out: Vec<FavoriteModel> = Vec::new();
    for model in chain.into_iter().filter_map(clean_model) {
        if !out.iter().any(|kept| same_chain_model(kept, &model)) {
            out.push(model);
        }
    }
    out.truncate(MAX_FALLBACK_MODELS);
    out
}

/// Valid Hermes reasoning effort levels.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

impl ReasoningEffort {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
            Self::Max => "max",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "none" => Some(Self::None),
            "minimal" => Some(Self::Minimal),
            "low" => Some(Self::Low),
            "medium" => Some(Self::Medium),
            "high" => Some(Self::High),
            "xhigh" => Some(Self::Xhigh),
            "max" => Some(Self::Max),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for ReasoningEffort {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw)
            .ok_or_else(|| serde::de::Error::custom(format!("unknown reasoning effort '{raw}'")))
    }
}

/// Reads an optional reasoning effort leniently: unknown values or non-strings load as `None`
/// so a hand-edited or future config file never fails to parse.
fn lenient_opt_reasoning_effort<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<ReasoningEffort>, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw
        .as_ref()
        .and_then(Value::as_str)
        .and_then(ReasoningEffort::parse))
}

/// Default model and reasoning effort used for delegated sub-agents.
/// Either field may be omitted/null to inherit from the parent agent.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct SubagentModelConfig {
    /// Unset means inherit the parent agent's model.
    #[serde(default)]
    pub model: Option<FavoriteModel>,
    /// Unset means inherit the parent agent's reasoning effort.
    #[serde(default, deserialize_with = "lenient_opt_reasoning_effort")]
    pub reasoning_effort: Option<ReasoningEffort>,
}

impl SubagentModelConfig {
    pub fn normalized(self) -> Self {
        Self {
            model: self.model.and_then(clean_model),
            reasoning_effort: self.reasoning_effort,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.model.is_none() && self.reasoning_effort.is_none()
    }
}

/// Maximum number of scope entries (MCP servers, extra tools, exit tools) stored per route.
pub const MAX_TOOL_ROUTE_SCOPES: usize = 64;

fn clean_scope_list(items: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in items {
        let trimmed = item.trim();
        if trimmed.is_empty()
            || trimmed.len() > 200
            || trimmed.chars().any(char::is_control)
        {
            continue;
        }
        if !out.iter().any(|existing| existing == trimmed) {
            out.push(trimmed.to_string());
        }
        if out.len() >= MAX_TOOL_ROUTE_SCOPES {
            break;
        }
    }
    out
}

/// Reads a string list leniently so malformed or future config values never break config load.
fn lenient_string_vec<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Vec<String>, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    let Some(Value::Array(items)) = raw else {
        return Ok(Vec::new());
    };
    Ok(items
        .into_iter()
        .filter_map(|v| v.as_str().map(str::to_string))
        .collect())
}

fn lenient_bool_default_false<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<bool, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw.as_ref().and_then(Value::as_bool).unwrap_or(false))
}

fn lenient_bool_default_true<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<bool, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw.as_ref().and_then(Value::as_bool).unwrap_or(true))
}

fn lenient_opt_model<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<FavoriteModel>, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?;
    Ok(raw.and_then(|v| serde_json::from_value::<FavoriteModel>(v).ok()))
}

/// When the temporary computer-use model activates during a matching tool loop.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ComputerUseActivation {
    /// Switch after the 2nd matching tool round (`min_calls = 2`, recommended default).
    #[default]
    SecondCall,
    /// Switch immediately after the 1st matching tool round (`min_calls = 1`).
    Immediate,
}

impl ComputerUseActivation {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::SecondCall => "second_call",
            Self::Immediate => "immediate",
        }
    }

    pub fn min_calls(&self) -> u32 {
        match self {
            Self::SecondCall => 2,
            Self::Immediate => 1,
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "second_call" | "second-call" | "secondcall" => Some(Self::SecondCall),
            "immediate" | "first_call" | "first-call" => Some(Self::Immediate),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for ComputerUseActivation {
    /// Any unknown or non-string value reads as `second_call` so hand-edited or future
    /// config files never fail to load.
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Value::deserialize(deserializer)?;
        Ok(raw
            .as_str()
            .and_then(Self::parse)
            .unwrap_or(Self::SecondCall))
    }
}

/// Temporary per-turn computer-use model routing settings, synced to Hermes `tool_routes`
/// under `name: computer_use`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(default, rename_all = "camelCase")]
pub struct ComputerUseRouteConfig {
    /// Whether temporary computer-use routing is enabled.
    #[serde(default, deserialize_with = "lenient_bool_default_false")]
    pub enabled: bool,
    /// Target model used during computer-use loops; `None` means no model selected.
    #[serde(default, deserialize_with = "lenient_opt_model")]
    pub model: Option<FavoriteModel>,
    /// Optional reasoning effort for the routed model; `None` keeps target default.
    #[serde(default, deserialize_with = "lenient_opt_reasoning_effort")]
    pub reasoning_effort: Option<ReasoningEffort>,
    /// Include Hermes's built-in `browser` and `computer_use` toolsets (default true).
    #[serde(default = "default_true", deserialize_with = "lenient_bool_default_true")]
    pub include_builtin_tools: bool,
    /// Configured MCP server slugs whose tools trigger this route (`mcp__<slug>__*`).
    #[serde(default, deserialize_with = "lenient_string_vec")]
    pub mcp_servers: Vec<String>,
    /// Optional exact tool names or glob patterns that trigger this route.
    #[serde(default, deserialize_with = "lenient_string_vec")]
    pub extra_tools: Vec<String>,
    /// Optional tool names or globs that immediately restore the primary model.
    #[serde(default, deserialize_with = "lenient_string_vec")]
    pub exit_tools: Vec<String>,
    /// Whether to switch after the 2nd matching tool round (`second_call`) or 1st (`immediate`).
    #[serde(default)]
    pub activation: ComputerUseActivation,
}

impl Default for ComputerUseRouteConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            model: None,
            reasoning_effort: None,
            include_builtin_tools: true,
            mcp_servers: Vec::new(),
            extra_tools: Vec::new(),
            exit_tools: Vec::new(),
            activation: ComputerUseActivation::SecondCall,
        }
    }
}

impl ComputerUseRouteConfig {
    pub fn normalized(self) -> Self {
        let model = self.model.and_then(clean_model);
        Self {
            enabled: self.enabled && model.is_some(),
            model,
            reasoning_effort: self.reasoning_effort,
            include_builtin_tools: self.include_builtin_tools,
            mcp_servers: clean_scope_list(self.mcp_servers),
            extra_tools: clean_scope_list(self.extra_tools),
            exit_tools: clean_scope_list(self.exit_tools),
            activation: self.activation,
        }
    }

    pub fn is_default_off(&self) -> bool {
        !self.enabled
            && self.model.is_none()
            && self.reasoning_effort.is_none()
            && self.include_builtin_tools
            && self.mcp_servers.is_empty()
            && self.extra_tools.is_empty()
            && self.exit_tools.is_empty()
            && self.activation == ComputerUseActivation::SecondCall
    }
}

/// The model settings that apply to every agent unless an agent overrides them.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GlobalAgentSettings {
    /// Unset means each agent's own default model.
    #[serde(default)]
    pub default_model: Option<FavoriteModel>,
    /// Models tried in this order when the current one is unavailable; empty means none.
    #[serde(default)]
    pub fallback_models: Vec<FavoriteModel>,
    /// Default model and effort for delegated sub-agents; unset means inherit parent agent.
    #[serde(default)]
    pub subagent_model: Option<SubagentModelConfig>,
    /// Temporary computer-use model routing; unset means off.
    #[serde(default)]
    pub computer_use: Option<ComputerUseRouteConfig>,
}

/// One agent's own settings. The agent is named by host id plus agent id, so agents with
/// the same id on different hosts never share an entry.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOverride {
    pub host_id: String,
    pub agent_id: String,
    /// Unset means the global default model is used.
    #[serde(default)]
    pub default_model: Option<FavoriteModel>,
    /// Unset means the global chain is used. An empty list is a choice of its own: this
    /// agent has no fallback. A list replaces the global chain; the two are never merged.
    #[serde(default)]
    pub fallback_models: Option<Vec<FavoriteModel>>,
    /// Unset means the global sub-agent setting is used. `Some(...)` is this agent's own
    /// override, even when `{ model: None, reasoning_effort: None }` (explicitly inherit
    /// parent agent model and effort despite a global sub-agent setting).
    #[serde(default)]
    pub subagent_model: Option<SubagentModelConfig>,
    /// Unset means the global computer-use setting is used. `Some(...)` is this agent's own
    /// override, even when disabled (`enabled: false`) despite a global computer-use route.
    #[serde(default)]
    pub computer_use: Option<ComputerUseRouteConfig>,
}

/// Settings → Agents: default model, fallback chain, sub-agent model, and computer-use route.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    #[serde(default)]
    pub global: GlobalAgentSettings,
    /// Entries are kept for agents that are no longer configured, until the user removes them.
    #[serde(default)]
    pub agents: Vec<AgentOverride>,
}

impl AgentSettings {
    /// Trim ids, drop blank or half-filled models and repeated chain entries, drop entries
    /// that override nothing, and keep one entry per agent (the last one wins).
    pub fn normalized(self) -> Self {
        let mut agents: Vec<AgentOverride> = Vec::new();
        for entry in self.agents {
            let host_id = entry.host_id.trim().to_string();
            let agent_id = entry.agent_id.trim().to_string();
            if host_id.is_empty() || agent_id.is_empty() {
                continue;
            }
            let cleaned = AgentOverride {
                host_id,
                agent_id,
                default_model: entry.default_model.and_then(clean_model),
                fallback_models: entry.fallback_models.map(clean_chain),
                subagent_model: entry.subagent_model.map(SubagentModelConfig::normalized),
                computer_use: entry.computer_use.map(ComputerUseRouteConfig::normalized),
            };
            agents.retain(|a| !(a.host_id == cleaned.host_id && a.agent_id == cleaned.agent_id));
            if cleaned.default_model.is_some()
                || cleaned.fallback_models.is_some()
                || cleaned.subagent_model.is_some()
                || cleaned.computer_use.is_some()
            {
                agents.push(cleaned);
            }
        }
        Self {
            global: GlobalAgentSettings {
                default_model: self.global.default_model.and_then(clean_model),
                fallback_models: clean_chain(self.global.fallback_models),
                subagent_model: self
                    .global
                    .subagent_model
                    .map(SubagentModelConfig::normalized)
                    .filter(|cfg| !cfg.is_empty()),
                computer_use: self
                    .global
                    .computer_use
                    .map(ComputerUseRouteConfig::normalized)
                    .filter(|cfg| !cfg.is_default_off()),
            },
            agents,
        }
    }
}

fn default_sidebar_width() -> u32 {
    320
}

fn default_right_rail_width() -> u32 {
    420
}

fn default_right_rail_tab() -> String {
    "artifacts".to_string()
}

fn default_text_size() -> u32 {
    100
}

fn default_chat_width() -> String {
    "comfortable".to_string()
}

fn default_activity_detail() -> String {
    "compact".to_string()
}

fn default_theme() -> String {
    "dusk".to_string()
}

fn default_menu_transparency() -> String {
    "glass".to_string()
}

fn default_update_channel() -> String {
    "stable".to_string()
}

impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            group_by: "updated".to_string(),
            order_by: "updated".to_string(),
            order_direction: "desc".to_string(),
            density: "comfortable".to_string(),
            project_order: Vec::new(),
            project_order_mode: None,
            agent_order: Vec::new(),
            hidden_projects: Vec::new(),
            smart_folders: None,
            favorite_models: Vec::new(),
            saved_requests: Vec::new(),
            project_pins: Vec::new(),
            show_new_chat_ideas: true,
            chat_width: default_chat_width(),
            activity_detail: default_activity_detail(),
            show_message_timestamps: true,
            show_message_usage: true,
            sidebar_width: default_sidebar_width(),
            sidebar_collapsed: false,
            collapsed_groups: Vec::new(),
            chat_text_size: default_text_size(),
            sidebar_text_size: default_text_size(),
            app_text_size: default_text_size(),
            status_bar_visible: true,
            status_bar_hidden_items: Vec::new(),
            usage_source: String::new(),
            theme: default_theme(),
            menu_transparency: default_menu_transparency(),
            update_channel: default_update_channel(),
            auto_resume_after_restart: true,
            muted_alerts: Vec::new(),
            right_rail_open: false,
            right_rail_width: default_right_rail_width(),
            right_rail_tab: default_right_rail_tab(),
            right_rail_split: false,
            right_rail_secondary_tab: None,
            environment_hidden_sections: Vec::new(),
            host_filter: None,
            startup_agent_id: None,
            new_session_defaults: None,
            folder_start_dirs: None,
            extra: serde_json::Map::new(),
        }
    }
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct IrisConfig {
    pub version: u32,
    pub hosts: Vec<HostConfig>,
    pub agents: Vec<AgentConfig>,
    pub projects: Vec<ProjectConfig>,
    /// Browser sandboxes of the right rail's Sandbox tab. Missing in older config files.
    #[serde(default)]
    pub sandboxes: Vec<SandboxConfig>,
    #[serde(default)]
    pub ui: UiPreferences,
    #[serde(default)]
    pub agent_settings: AgentSettings,
    /// Web and mobile access. Missing in older config files, where it is off.
    #[serde(default, deserialize_with = "lenient_web_access")]
    pub web_access: WebAccessConfig,
}

/// Web and mobile access: whether the desktop app serves its interface to a browser, and on
/// which port of this computer. Read only by the desktop app; `iris-web` takes its address
/// from the command line.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WebAccessConfig {
    pub enabled: bool,
    /// The port to listen on. When it is taken, the next few ports are tried,
    /// unless a paired device or a private address depends on it.
    pub port: u16,
    /// Whether Iris starts, hidden in the tray, when the person signs in to the computer.
    /// Only ever on while `enabled` is.
    pub start_at_login: bool,
    /// Whether the person has been told, once, that closing the window keeps Iris running.
    pub close_notice_shown: bool,
    /// A private address serves this Iris, so the server keeps to this computer and is
    /// reached through that address alone, not on the home network. Stays on until the
    /// address is given up (`private_address::keep`).
    pub private_only: bool,
    /// The port of this computer that private address leads to, as far as Iris knows.
    pub private_port: Option<u16>,
}

impl WebAccessConfig {
    pub const DEFAULT_PORT: u16 = 8760;
    /// Ports a person may choose: above the range an operating system reserves.
    pub const PORTS: std::ops::RangeInclusive<u16> = 1024..=u16::MAX;
}

impl Default for WebAccessConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            port: Self::DEFAULT_PORT,
            start_at_login: false,
            close_notice_shown: false,
            private_only: false,
            private_port: None,
        }
    }
}

/// A `webAccess` value that cannot be read never fails the whole file and never turns access
/// on: each field that is missing or malformed takes its default.
fn lenient_web_access<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<WebAccessConfig, D::Error> {
    let raw = Option::<Value>::deserialize(deserializer)?.unwrap_or(Value::Null);
    let flag = |key: &str| raw.get(key).and_then(Value::as_bool).unwrap_or(false);
    let port = |key: &str| {
        raw.get(key)
            .and_then(Value::as_u64)
            .and_then(|port| u16::try_from(port).ok())
            .filter(|port| WebAccessConfig::PORTS.contains(port))
    };
    Ok(WebAccessConfig {
        enabled: flag("enabled"),
        start_at_login: flag("startAtLogin"),
        close_notice_shown: flag("closeNoticeShown"),
        private_only: flag("privateOnly"),
        private_port: port("privatePort"),
        port: port("port").unwrap_or(WebAccessConfig::DEFAULT_PORT),
    })
}

impl Default for IrisConfig {
    fn default() -> Self {
        Self {
            version: 1,
            hosts: vec![HostConfig {
                id: "local".to_string(),
                name: "Local Gateway".to_string(),
                base_url: "http://127.0.0.1:8642".to_string(),
                secret_ref: "iris:host:local".to_string(),
                hermes_home: None,
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: SessionConnection::Auto,
            }],
            agents: vec![AgentConfig {
                id: "local-root".to_string(),
                host_id: "local".to_string(),
                profile: None,
                name: "Primary".to_string(),
                color: "#6366f1".to_string(),
                default_project: None,
            }],
            projects: Vec::new(),
            sandboxes: Vec::new(),
            ui: UiPreferences::default(),
            agent_settings: AgentSettings::default(),
            web_access: WebAccessConfig::default(),
        }
    }
}

impl IrisConfig {
    /// Bring a config file written by an earlier version up to date. Returns whether
    /// anything changed.
    ///
    /// The default model used to be `ui.newSessionDefaults.model`. It becomes the global
    /// default model, unless one is already set, and the old field is removed.
    pub fn migrate(&mut self) -> bool {
        let Some(model) = self
            .ui
            .new_session_defaults
            .as_mut()
            .and_then(|defaults| defaults.model.take())
        else {
            return false;
        };
        if self.agent_settings.global.default_model.is_none() {
            self.agent_settings.global.default_model = clean_model(model);
        }
        true
    }

    /// Look up an agent and its owning host configuration.
    pub fn host_for_agent(&self, agent_id: &str) -> Option<(&AgentConfig, &HostConfig)> {
        let agent = self.agents.iter().find(|a| a.id == agent_id)?;
        let host = self.hosts.iter().find(|h| h.id == agent.host_id)?;
        Some((agent, host))
    }

    /// Returns the authoritative transport mode for a configured host.
    pub fn host_transport_mode(&self, host_id: &str) -> HostTransportMode {
        self.hosts
            .iter()
            .find(|h| h.id == host_id)
            .map(HostConfig::transport_mode)
            .unwrap_or(HostTransportMode::LegacyHttpApi)
    }

    /// True only when the host is explicitly configured for legacy HTTP API mode.
    pub fn host_uses_legacy_http_api(&self, host_id: &str) -> bool {
        self.host_transport_mode(host_id) == HostTransportMode::LegacyHttpApi
    }

    /// True only when the agent's host is explicitly configured for legacy HTTP API mode.
    pub fn agent_uses_legacy_http_api(&self, agent_id: &str) -> bool {
        self.host_for_agent(agent_id)
            .map(|(_, host)| host.uses_legacy_http_api())
            .unwrap_or(true)
    }

    /// Resolve the effective base URL for an agent profile on its configured host.
    pub fn agent_base_url(&self, agent_id: &str) -> Option<String> {
        let (agent, host) = self.host_for_agent(agent_id)?;
        let base = host.base_url.trim_end_matches('/');
        match &agent.profile {
            Some(profile) if !profile.trim().is_empty() => {
                Some(format!("{base}/p/{}", profile.trim()))
            }
            _ => Some(base.to_string()),
        }
    }
}

/// Copy fields that this version of Iris does not know about from the file already on disk
/// into the value about to be written, so saving never drops them (for example settings written
/// by a newer version).
///
/// Only the fixed-shape parts of the file are merged: the top level, `ui`,
/// and the entries of `hosts`, `agents`, `projects` and `sandboxes` (matched by `id`). Values inside those are
/// never merged, so a field that holds a free-form map can still have keys removed. Every field
/// Iris knows is always serialized, so a key missing from `next` is an unknown one.
fn keep_unknown_fields(next: &mut Value, existing: &Value) {
    fn copy_missing_keys(next: &mut Value, existing: &Value) {
        if let (Value::Object(next_map), Value::Object(existing_map)) = (next, existing) {
            for (key, old) in existing_map {
                if !next_map.contains_key(key) {
                    next_map.insert(key.clone(), old.clone());
                }
            }
        }
    }

    copy_missing_keys(next, existing);
    if let (Some(new), Some(old)) = (next.get_mut("ui"), existing.get("ui")) {
        copy_missing_keys(new, old);
    }
    for list in ["hosts", "agents", "projects", "sandboxes"] {
        let (Some(Value::Array(items)), Some(Value::Array(old_items))) =
            (next.get_mut(list), existing.get(list))
        else {
            continue;
        };
        for item in items.iter_mut() {
            let id = item.get("id").and_then(Value::as_str).map(str::to_owned);
            if let Some(old) = old_items
                .iter()
                .find(|o| id.is_some() && o.get("id").and_then(Value::as_str) == id.as_deref())
            {
                copy_missing_keys(item, old);
            }
        }
    }
}

/// Write the configuration atomically (temp file, then rename), keeping unknown fields.
pub fn save_config(path: &Path, cfg: &IrisConfig) -> Result<(), ConfigError> {
    if let Some(parent) = path.parent() {
        private_files::create_dir_all(parent).map_err(|source| ConfigError::Write {
            path: path.to_path_buf(),
            source,
        })?;
    }
    // serde_json keeps insertion order (`preserve_order`), so known fields stay in the documented
    // order and unknown ones follow them.
    let mut value = serde_json::to_value(cfg).expect("config serializes");
    if let Some(existing) = fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok())
    {
        keep_unknown_fields(&mut value, &existing);
    }
    // A known key that is left out when unset: the copy from disk above must not bring a
    // cleared value back.
    if cfg.ui.startup_agent_id.is_none() {
        if let Some(ui) = value.get_mut("ui").and_then(Value::as_object_mut) {
            ui.remove("startupAgentId");
        }
    }
    let body = serde_json::to_string_pretty(&value).expect("config serializes");
    let tmp = path.with_extension("json.tmp");
    private_files::write(&tmp, &body).map_err(|source| ConfigError::Write {
        path: tmp.clone(),
        source,
    })?;
    fs::rename(&tmp, path).map_err(|source| ConfigError::Write {
        path: path.to_path_buf(),
        source,
    })
}

/// Environment variable naming a config file to use instead of the platform default. Meant for
/// development and testing, so a test window never edits your real hosts and agents.
pub const CONFIG_PATH_ENV: &str = "IRIS_CONFIG_PATH";

fn config_path_override(value: Option<String>) -> Option<PathBuf> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

pub fn default_config_path() -> Result<PathBuf, ConfigError> {
    if let Some(path) = config_path_override(std::env::var(CONFIG_PATH_ENV).ok()) {
        return Ok(path);
    }
    Ok(platform_config_dir().ok_or(ConfigError::NoConfigDir)?.join("config.json"))
}

/// Iris's own config folder on this platform, whether or not another config file is in use.
pub fn platform_config_dir() -> Option<PathBuf> {
    ProjectDirs::from("dev", "iris", "Iris").map(|dirs| dirs.config_dir().to_path_buf())
}

pub fn load_or_init_config(path: &Path) -> Result<IrisConfig, ConfigError> {
    if !path.exists() {
        let cfg = IrisConfig::default();
        if let Some(parent) = path.parent() {
            private_files::create_dir_all(parent).map_err(|source| ConfigError::Write {
                path: path.to_path_buf(),
                source,
            })?;
        }
        let body = serde_json::to_string_pretty(&cfg).expect("default config serializes");
        private_files::write(path, body).map_err(|source| ConfigError::Write {
            path: path.to_path_buf(),
            source,
        })?;
        return Ok(cfg);
    }

    let (cfg, migrated) = read_config(path)?;
    if !migrated {
        return Ok(cfg);
    }
    // Best effort: an unwritable file is migrated again, the same way, on the next load. Read
    // again under the lock, so another program's change made just now is not undone.
    let Ok(_lock) = private_files::lock_for_change(path) else {
        return Ok(cfg);
    };
    let (cfg, migrated) = read_config(path)?;
    if migrated {
        let _ = save_config(path, &cfg);
    }
    Ok(cfg)
}

/// The configuration as the file at `path` holds it now, brought up to date in memory only,
/// and whether that changed anything.
pub fn read_config(path: &Path) -> Result<(IrisConfig, bool), ConfigError> {
    let raw = fs::read_to_string(path).map_err(|source| ConfigError::Read {
        path: path.to_path_buf(),
        source,
    })?;
    let cleaned = raw.trim_start_matches('\u{feff}');
    let mut cfg: IrisConfig =
        serde_json::from_str(cleaned).map_err(|source| ConfigError::Parse {
            path: path.to_path_buf(),
            source,
        })?;
    cfg.ui.normalize_smart_folders();
    let parted = crate::workspace_settings::part_moved_hosts_from_tokens(&mut cfg.hosts);
    let migrated = cfg.migrate() || parted;
    Ok((cfg, migrated))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn initializes_default_config_when_missing() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("iris").join("config.json");
        let cfg = load_or_init_config(&path).expect("init config");
        assert!(path.exists());
        assert_eq!(cfg.version, 1);
        assert_eq!(cfg.hosts.len(), 1);
        assert_eq!(cfg.agents.len(), 1);
    }

    #[test]
    fn web_access_is_off_in_older_files_and_round_trips() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(&path, r#"{"version":1,"hosts":[],"agents":[],"projects":[]}"#)
            .expect("write config");

        let mut cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(
            cfg.web_access,
            WebAccessConfig { enabled: false, port: 8760, start_at_login: false, close_notice_shown: false, private_only: false, private_port: None }
        );
        // Loading alone leaves the older file as it was.
        assert!(!fs::read_to_string(&path).unwrap().contains("webAccess"));

        cfg.web_access = WebAccessConfig { enabled: true, port: 9100, start_at_login: true, close_notice_shown: true, private_only: true, private_port: Some(9101) };
        save_config(&path, &cfg).expect("save config");
        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(
            saved["webAccess"],
            serde_json::json!({ "enabled": true, "port": 9100, "startAtLogin": true, "closeNoticeShown": true, "privateOnly": true, "privatePort": 9101 })
        );
        assert_eq!(load_or_init_config(&path).expect("reload").web_access, cfg.web_access);
    }

    #[test]
    fn a_malformed_web_access_section_loads_as_off_with_the_default_port() {
        for section in [
            "null",
            "true",
            r#""on""#,
            "{}",
            r#"{"enabled":"yes","port":"9100"}"#,
            r#"{"enabled":1,"port":80}"#,
            r#"{"startAtLogin":"yes","closeNoticeShown":1}"#,
            r#"{"port":70000}"#,
            r#"{"privateOnly":"no","privatePort":"8760"}"#,
        ] {
            let raw = format!(
                r#"{{"version":1,"hosts":[],"agents":[],"projects":[],"webAccess":{section}}}"#
            );
            let cfg: IrisConfig = serde_json::from_str(&raw).expect(section);
            assert_eq!(cfg.web_access, WebAccessConfig::default(), "{section}");
        }
        let kept: IrisConfig = serde_json::from_str(
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],"webAccess":{"enabled":true,"port":"x"}}"#,
        )
        .unwrap();
        assert_eq!(kept.web_access, WebAccessConfig { enabled: true, ..WebAccessConfig::default() });
        // A file written before the two newer settings existed keeps what it has.
        let older: IrisConfig = serde_json::from_str(
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],"webAccess":{"enabled":true,"port":9100}}"#,
        )
        .unwrap();
        assert_eq!(older.web_access, WebAccessConfig { enabled: true, port: 9100, ..WebAccessConfig::default() });
    }

    #[test]
    fn a_patch_changes_the_keys_it_names_and_keeps_every_other_saved_value() {
        let saved: UiPreferences = serde_json::from_value(serde_json::json!({
            "groupBy": "project",
            "orderBy": "updated",
            "orderDirection": "desc",
            "density": "compact",
            "sidebarWidth": 412,
            "sidebarCollapsed": true,
            "rightRailOpen": true,
            "rightRailWidth": 520,
            "chatTextSize": 130,
            "statusBarVisible": false,
            "statusBarHiddenItems": ["gpu"],
            "smartFolders": [{ "id": "f1", "name": "Reviews", "titlePrefix": "Review:", "futureField": 1 }],
            "startupAgentId": "agent-alpha",
            "newSessionDefaults": { "hostId": "host-local", "agentId": null, "projectId": null },
            "futureSetting": 42
        }))
        .unwrap();

        // What a browser client sends: shared keys only, and only the ones it changed.
        let patched = saved
            .patched(serde_json::json!({
                "groupBy": "agent",
                "smartFolders": [
                    { "id": "f1", "name": "Reviews", "titlePrefix": "Review:" },
                    { "id": "f2", "name": "Drafts", "titlePrefix": "Draft:" }
                ]
            }))
            .unwrap();
        assert_eq!(patched.group_by, "agent");
        let folders = patched.smart_folders.as_ref().unwrap();
        assert_eq!(folders.len(), 2);
        assert_eq!(folders[0].extra["futureField"], 1);
        // The layout of the desktop's own screen, and everything else, is as it was.
        let mut expected = saved.clone();
        expected.group_by = patched.group_by.clone();
        expected.smart_folders = patched.smart_folders.clone();
        assert_eq!(patched, expected);
        assert_eq!((patched.sidebar_width, patched.right_rail_width, patched.chat_text_size), (412, 520, 130));
        assert_eq!(patched.extra["futureSetting"], 42);

        // Nothing named, nothing changed.
        assert_eq!(saved.patched(serde_json::json!({})).unwrap(), saved);
        // The whole section, as the desktop window sends it, replaces every key it names.
        let mut whole = serde_json::to_value(&saved).unwrap();
        whole["density"] = "comfortable".into();
        whole["sidebarWidth"] = 300.into();
        whole["startupAgentId"] = "".into();
        let replaced = saved.patched(whole).unwrap();
        assert_eq!((replaced.density.as_str(), replaced.sidebar_width), ("comfortable", 300));
        assert_eq!(replaced.startup_agent_id, None);
        assert_eq!(replaced.new_session_defaults, saved.new_session_defaults);

        // A bad patch is refused whole.
        for bad in [
            serde_json::json!(["groupBy"]),
            serde_json::json!("groupBy"),
            serde_json::json!({ "sidebarWidth": "wide" }),
            serde_json::json!({ "smartFolders": [{ "id": "", "name": "x", "titlePrefix": "y" }] }),
        ] {
            assert!(saved.patched(bad.clone()).is_err(), "{bad}");
        }
    }

    #[test]
    fn loads_ui_section_written_before_project_order_existed() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{
                "version": 1,
                "hosts": [],
                "agents": [],
                "projects": [],
                "ui": {
                    "groupBy": "agent",
                    "orderBy": "updated",
                    "orderDirection": "desc",
                    "density": "compact"
                }
            }"#,
        )
        .expect("write config");

        let cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(cfg.ui.group_by, "agent");
        assert!(cfg.ui.project_order.is_empty());
        assert_eq!(cfg.ui.project_order_mode, None);
        assert!(cfg.ui.favorite_models.is_empty());
        assert!(cfg.ui.smart_folders.is_none());
    }

    #[test]
    fn smart_folders_survive_other_saves_and_explicit_removal_survives_reload() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut file = serde_json::to_value(IrisConfig::default()).unwrap();
        assert!(file["ui"].get("smartFolders").is_none());
        file["ui"]["futureSetting"] = serde_json::json!(42);
        file["ui"]["smartFolders"] = serde_json::json!([{
            "id": "folder-a", "name": " Checks ", "titlePrefix": " [Check] ",
            "futureStyle": { "color": "green" }
        }]);
        fs::write(&path, file.to_string()).unwrap();
        let mut cfg = load_or_init_config(&path).unwrap();
        let rule = &cfg.ui.smart_folders.as_ref().unwrap()[0];
        assert_eq!(rule.name, "Checks");
        assert_eq!(rule.title_prefix, "[Check]");
        assert!(!rule.open && !rule.also_show_in_regular);

        // A caller that only knows today's fields edits the same rule by id.
        let mut payload = serde_json::to_value(UiPreferences::default()).unwrap();
        payload["sidebarWidth"] = serde_json::json!(375);
        payload["smartFolders"] = serde_json::json!([{
            "id": "folder-a", "name": " Build ", "titlePrefix": " [Build] ",
            "alsoShowInRegular": true, "open": true
        }]);
        let mut ui: UiPreferences = serde_json::from_value(payload).unwrap();
        assert_eq!(ui.normalize_smart_folders(), 0);
        cfg.ui = ui.carrying_over(&cfg.ui);
        save_config(&path, &cfg).unwrap();
        cfg = load_or_init_config(&path).unwrap();
        let saved = serde_json::to_value(&cfg.ui).unwrap();
        assert_eq!(
            saved["smartFolders"],
            serde_json::json!([{
                "id": "folder-a", "name": "Build", "titlePrefix": "[Build]",
                "alsoShowInRegular": true, "open": true, "futureStyle": { "color": "green" }
            }])
        );

        let unrelated = UiPreferences {
            smart_folders: None,
            density: "compact".into(),
            ..cfg.ui.clone()
        };
        cfg.ui = unrelated.carrying_over(&cfg.ui);
        save_config(&path, &cfg).unwrap();
        let loaded = load_or_init_config(&path).unwrap();
        assert_eq!(
            serde_json::to_value(&loaded.ui.smart_folders).unwrap(),
            saved["smartFolders"]
        );

        cfg.ui.smart_folders = Some(vec![]);
        cfg.ui = cfg.ui.carrying_over(&loaded.ui);
        save_config(&path, &cfg).unwrap();
        let cleared = load_or_init_config(&path).unwrap();
        assert_eq!(cleared.ui.smart_folders, Some(vec![]));
        assert_eq!(cleared.ui.sidebar_width, 375);
        assert_eq!(cleared.ui.density, "compact");
        assert_eq!(cleared.ui.extra["futureSetting"], 42);
    }

    #[test]
    fn smart_folders_require_unique_ids_and_nonblank_names_and_prefixes() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("config.json");
        let mut file = serde_json::to_value(IrisConfig::default()).unwrap();
        file["ui"]["smartFolders"] = serde_json::json!([
            {"id": "a", "name": "Reports", "titlePrefix": "[Report]"},
            {"id": " a ", "name": "Other", "titlePrefix": "[Other]"},
            {"id": " ", "name": "Reports", "titlePrefix": "[Report]"},
            {"id": "b", "name": "\t ", "titlePrefix": "[Report]"},
            {"id": "c", "name": "Reports", "titlePrefix": "\n "},
            {"id": "d", "name": "Reports", "titlePrefix": "[Report]"}
        ]);
        let mut ui: UiPreferences = serde_json::from_value(file["ui"].clone()).unwrap();
        assert_eq!(ui.normalize_smart_folders(), 4);
        fs::write(&path, file.to_string()).unwrap();
        let loaded = load_or_init_config(&path).unwrap();
        let rules = loaded.ui.smart_folders.unwrap();
        assert_eq!(rules.len(), 2);
        assert_eq!(rules[0].id, "a");
        assert_eq!(rules[1].id, "d");
    }

    #[test]
    fn project_order_mode_is_absent_until_chosen_and_round_trips() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.project_order = vec!["demo-app".to_string(), "docs-site".to_string()];
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(!raw.contains("\"projectOrderMode\""), "no mode is written before one is chosen");

        // Choosing the automatic order keeps the saved manual order in the file.
        cfg.ui.project_order_mode = Some("recent".to_string());
        save_config(&path, &cfg).expect("save config");
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.project_order_mode.as_deref(), Some("recent"));
        assert_eq!(loaded.ui.project_order, cfg.ui.project_order);
    }

    #[test]
    fn round_trips_project_order() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.project_order = vec!["demo-app".to_string(), "docs-site".to_string()];
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"projectOrder\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.project_order, cfg.ui.project_order);
    }

    #[test]
    fn agent_order_is_empty_in_older_files_and_round_trips() {
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"title","orderDirection":"asc","density":"compact"}"#,
        )
        .expect("parse ui preferences");
        assert!(older.agent_order.is_empty());

        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.agent_order = vec!["agent-beta".to_string(), "agent-alpha".to_string()];
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"agentOrder\""));
        assert_eq!(load_or_init_config(&path).expect("load config").ui.agent_order, cfg.ui.agent_order);

        // Resetting the order writes an empty list over the saved one.
        cfg.ui.agent_order.clear();
        save_config(&path, &cfg).expect("save config");
        assert!(load_or_init_config(&path).expect("load config").ui.agent_order.is_empty());
    }

    #[test]
    fn favorite_models_round_trip_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.favorite_models = vec![FavoriteModel {
            provider: "provider-alpha".to_string(),
            model: "alpha-large".to_string(),
        }];
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"favoriteModels\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.favorite_models, cfg.ui.favorite_models);
    }

    #[test]
    fn ui_preferences_without_favorites_still_parse() {
        let ui: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"title","orderDirection":"asc","density":"compact"}"#,
        )
        .expect("parse ui preferences");
        assert_eq!(ui.group_by, "agent");
        assert!(ui.favorite_models.is_empty());
        assert!(ui.project_order.is_empty());
        assert_eq!(ui.sidebar_width, 320);
        assert!(!ui.sidebar_collapsed);
        assert!(ui.collapsed_groups.is_empty());
        assert!(ui.status_bar_hidden_items.is_empty());
    }

    #[test]
    fn hidden_status_bar_items_round_trip_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.status_bar_hidden_items = vec!["cache".to_string(), "rate".to_string()];
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"statusBarHiddenItems\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.status_bar_hidden_items, vec!["cache", "rate"]);

        // Showing everything again is saved as an empty list, not as a missing key.
        let mut shown = loaded.ui.clone();
        shown.status_bar_hidden_items.clear();
        assert!(shown.carrying_over(&loaded.ui).status_bar_hidden_items.is_empty());
    }

    #[test]
    fn sidebar_layout_round_trips_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.sidebar_width = 412;
        cfg.ui.sidebar_collapsed = true;
        cfg.ui.collapsed_groups = vec!["project:demo-app".to_string()];
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"sidebarWidth\": 412"));
        assert!(raw.contains("\"sidebarCollapsed\": true"));
        assert!(raw.contains("\"collapsedGroups\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn right_rail_preferences_round_trip_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        assert!(!cfg.ui.right_rail_open);
        assert_eq!(cfg.ui.right_rail_width, 420);
        assert_eq!(cfg.ui.right_rail_tab, "artifacts");
        cfg.ui.right_rail_open = true;
        cfg.ui.right_rail_width = 640;
        cfg.ui.right_rail_tab = "terminal".to_string();
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"rightRailOpen\": true"));
        assert!(raw.contains("\"rightRailWidth\": 640"));
        assert!(raw.contains("\"rightRailTab\": \"terminal\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn config_file_without_right_rail_preferences_still_loads() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        save_config(&path, &IrisConfig::default()).expect("save config");
        // A file written before the right rail existed has none of its keys.
        let mut value: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read config"))
                .expect("parse config");
        let ui = value["ui"].as_object_mut().expect("ui section");
        for key in ["rightRailOpen", "rightRailWidth", "rightRailTab"] {
            assert!(ui.remove(key).is_some(), "{key} is written by default");
        }
        fs::write(&path, serde_json::to_string_pretty(&value).expect("serialize"))
            .expect("write config");

        let loaded = load_or_init_config(&path).expect("load config");
        assert!(!loaded.ui.right_rail_open);
        assert_eq!(loaded.ui.right_rail_width, 420);
        assert_eq!(loaded.ui.right_rail_tab, "artifacts");
        assert!(loaded.ui.extra.is_empty());
    }

    #[test]
    fn config_without_new_session_defaults_loads_and_does_not_gain_the_key() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let cfg = IrisConfig::default();
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(!raw.contains("newSessionDefaults"));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.new_session_defaults, None);
    }

    #[test]
    fn new_session_defaults_round_trip_and_tolerate_partial_objects() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.new_session_defaults = Some(NewSessionDefaults {
            host_id: Some("host-local".to_string()),
            agent_id: Some("agent-alpha".to_string()),
            project_id: Some("demo-app".to_string()),
            model: None,
            auto_name: Some(false),
            naming_model: Some(FavoriteModel {
                provider: "provider-alpha".to_string(),
                model: "alpha-small".to_string(),
            }),
        });
        save_config(&path, &cfg).expect("save config");
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert!(raw["ui"]["newSessionDefaults"].get("model").is_none());
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.new_session_defaults, cfg.ui.new_session_defaults);

        let ui: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"title","orderDirection":"asc","density":"compact",
                "newSessionDefaults":{"agentId":"agent-alpha"}}"#,
        )
        .expect("parse partial defaults");
        let defaults = ui.new_session_defaults.expect("defaults present");
        assert_eq!(defaults.agent_id.as_deref(), Some("agent-alpha"));
        assert_eq!(defaults.host_id, None);
        assert_eq!(defaults.model, None);
    }

    #[test]
    fn a_project_default_agent_round_trips_and_can_be_cleared() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.projects.push(ProjectConfig {
            id: "demo-app".to_string(),
            name: "Demo App".to_string(),
            path: "/workspace/demo-app".to_string(),
            default_agent_id: Some("agent-alpha".to_string()),
        });
        save_config(&path, &cfg).expect("save config");
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.projects[0].default_agent_id.as_deref(), Some("agent-alpha"));

        // Clearing it must survive the merge that keeps unknown fields of the file on disk.
        cfg.projects[0].default_agent_id = None;
        save_config(&path, &cfg).expect("save config");
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.projects[0].default_agent_id, None);

        // A project written before the field existed loads without it.
        let old: ProjectConfig =
            serde_json::from_str(r#"{"id":"docs-site","name":"Docs Site","path":"/workspace/docs-site"}"#)
                .expect("parse old project");
        assert_eq!(old.default_agent_id, None);
    }

    #[test]
    fn normalizing_defaults_drops_blank_and_half_filled_values() {
        let cleaned = NewSessionDefaults {
            host_id: Some("  ".to_string()),
            agent_id: Some(" agent-alpha ".to_string()),
            project_id: None,
            model: Some(FavoriteModel {
                provider: "provider-alpha".to_string(),
                model: " ".to_string(),
            }),
            // Naming is on unless switched off, so "on" is not written to the file.
            auto_name: Some(true),
            naming_model: Some(FavoriteModel {
                provider: " ".to_string(),
                model: "alpha-small".to_string(),
            }),
        }
        .normalized();
        assert_eq!(cleaned.host_id, None);
        assert_eq!(cleaned.agent_id.as_deref(), Some("agent-alpha"));
        assert_eq!(cleaned.model, None);
        assert_eq!(cleaned.auto_name, None);
        assert_eq!(cleaned.naming_model, None);
        let off = NewSessionDefaults { auto_name: Some(false), ..NewSessionDefaults::default() }
            .normalized();
        assert_eq!(off.auto_name, Some(false));
    }

    fn model(provider: &str, model: &str) -> FavoriteModel {
        FavoriteModel {
            provider: provider.to_string(),
            model: model.to_string(),
        }
    }

    #[test]
    fn config_without_agent_settings_loads_with_nothing_set() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],
                "ui":{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}}"#,
        )
        .expect("write config");
        let before = fs::read_to_string(&path).expect("read");
        let cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(cfg.agent_settings, AgentSettings::default());
        assert_eq!(fs::read_to_string(&path).expect("read"), before, "nothing to migrate, no write");
    }

    #[test]
    fn agent_settings_round_trip_with_inherited_and_explicitly_empty_chains() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.agent_settings = AgentSettings {
            global: GlobalAgentSettings {
                default_model: Some(model("provider-alpha", "alpha-large")),
                fallback_models: vec![
                    model("provider-beta", "beta-one"),
                    model("provider-alpha", "alpha-small"),
                    model("provider-gamma", "gamma-one"),
                ],
                subagent_model: Some(SubagentModelConfig {
                    model: Some(model("provider-beta", "beta-one")),
                    reasoning_effort: Some(ReasoningEffort::Low),
                }),
                computer_use: Some(ComputerUseRouteConfig {
                    enabled: true,
                    model: Some(model("provider-gamma", "gamma-gui")),
                    reasoning_effort: Some(ReasoningEffort::Medium),
                    include_builtin_tools: true,
                    mcp_servers: vec!["workstation".to_string()],
                    extra_tools: Vec::new(),
                    exit_tools: vec!["release_workstation".to_string()],
                    activation: ComputerUseActivation::SecondCall,
                }),
            },
            agents: vec![
                AgentOverride {
                    host_id: "host-local".to_string(),
                    agent_id: "agent-alpha".to_string(),
                    default_model: Some(model("provider-beta", "beta-two")),
                    fallback_models: None,
                    subagent_model: None,
                    computer_use: None,
                },
                AgentOverride {
                    host_id: "host-remote".to_string(),
                    agent_id: "agent-alpha".to_string(),
                    default_model: None,
                    fallback_models: Some(Vec::new()),
                    subagent_model: Some(SubagentModelConfig {
                        model: None,
                        reasoning_effort: None,
                    }),
                    computer_use: Some(ComputerUseRouteConfig::default()),
                },
            ],
        };
        save_config(&path, &cfg).expect("save config");

        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        let saved = &raw["agentSettings"];
        assert_eq!(saved["global"]["defaultModel"]["model"], "alpha-large");
        // The chain is an ordered array.
        assert_eq!(saved["global"]["fallbackModels"][0]["model"], "beta-one");
        assert_eq!(saved["global"]["fallbackModels"][2]["model"], "gamma-one");
        // The same agent id on two hosts keeps two entries.
        assert_eq!(saved["agents"][0]["hostId"], "host-local");
        assert_eq!(saved["agents"][1]["hostId"], "host-remote");
        // Inherited is null; "no fallback for this agent" is an empty array.
        assert_eq!(saved["agents"][0]["fallbackModels"], Value::Null);
        assert_eq!(saved["agents"][1]["fallbackModels"], serde_json::json!([]));

        assert_eq!(load_or_init_config(&path).expect("reload"), cfg);
    }

    #[test]
    fn normalizing_agent_settings_cleans_models_and_keeps_one_entry_per_agent() {
        let entry = |host: &str, default_model, fallback_models| AgentOverride {
            host_id: host.to_string(),
            agent_id: "agent-alpha".to_string(),
            default_model,
            fallback_models,
            subagent_model: None,
            computer_use: None,
        };
        let long_chain: Vec<FavoriteModel> = (0..MAX_FALLBACK_MODELS + 4)
            .map(|i| model("provider-alpha", &format!("alpha-{i}")))
            .collect();
        let cleaned = AgentSettings {
            global: GlobalAgentSettings {
                default_model: Some(model(" provider-alpha ", "  ")),
                fallback_models: vec![
                    model(" provider-beta ", " beta-one "),
                    model("", "beta-two"),
                    model("provider-beta", "beta-one"),
                ],
                subagent_model: None,
                computer_use: None,
            },
            agents: vec![
                entry("host-local", Some(model("provider-alpha", "alpha-small")), None),
                entry("host-local", None, Some(long_chain)),
                entry("host-remote", None, None),
                entry("  ", Some(model("provider-alpha", "alpha-large")), None),
                entry("host-other", None, Some(Vec::new())),
            ],
        }
        .normalized();

        assert_eq!(cleaned.global.default_model, None);
        assert_eq!(cleaned.global.fallback_models, vec![model("provider-beta", "beta-one")]);
        assert_eq!(cleaned.agents.len(), 2);
        // The later entry for the same host and agent replaced the earlier one.
        assert_eq!(cleaned.agents[0].host_id, "host-local");
        assert_eq!(cleaned.agents[0].default_model, None);
        assert_eq!(
            cleaned.agents[0].fallback_models.as_ref().map(Vec::len),
            Some(MAX_FALLBACK_MODELS)
        );
        // An explicitly empty chain is a setting and is kept.
        assert_eq!(cleaned.agents[1].host_id, "host-other");
        assert_eq!(cleaned.agents[1].fallback_models, Some(Vec::new()));
    }

    #[test]
    fn a_chain_entry_repeated_in_another_case_is_dropped() {
        let cleaned = AgentSettings {
            global: GlobalAgentSettings {
                default_model: None,
                fallback_models: vec![
                    model("provider-beta", "beta-one"),
                    model("Provider-Beta", "BETA-ONE"),
                    model("provider-beta", "beta-two"),
                ],
                subagent_model: None,
                computer_use: None,
            },
            agents: Vec::new(),
        }
        .normalized();
        assert_eq!(
            cleaned.global.fallback_models,
            vec![model("provider-beta", "beta-one"), model("provider-beta", "beta-two")]
        );
    }

    #[test]
    fn subagent_model_settings_load_leniently_and_retain_explicit_inherit_overrides() {
        // Older config without subagentModel fields loads cleanly.
        let older: AgentSettings = serde_json::from_str(
            r#"{
                "global": { "defaultModel": null, "fallbackModels": [] },
                "agents": [{ "hostId": "host-local", "agentId": "agent-alpha", "defaultModel": null, "fallbackModels": [] }]
            }"#,
        )
        .expect("parse older agentSettings");
        assert_eq!(older.global.subagent_model, None);
        assert_eq!(older.agents[0].subagent_model, None);

        // Unknown reasoningEffort string in config degrades to None instead of failing load.
        let lenient: SubagentModelConfig = serde_json::from_str(
            r#"{ "model": { "provider": "provider-alpha", "model": "alpha-small" }, "reasoningEffort": "future-tier" }"#,
        )
        .expect("parse lenient subagentModel");
        assert_eq!(lenient.model, Some(model("provider-alpha", "alpha-small")));
        assert_eq!(lenient.reasoning_effort, None);

        // AgentOverride with only subagent_model set (even explicit inherit { None, None }) is retained.
        let cleaned = AgentSettings {
            global: GlobalAgentSettings {
                default_model: None,
                fallback_models: Vec::new(),
                subagent_model: Some(SubagentModelConfig {
                    model: Some(model(" provider-alpha ", "  ")),
                    reasoning_effort: None,
                }),
                computer_use: None,
            },
            agents: vec![
                AgentOverride {
                    host_id: "host-local".to_string(),
                    agent_id: "agent-inherit".to_string(),
                    default_model: None,
                    fallback_models: None,
                    subagent_model: Some(SubagentModelConfig {
                        model: None,
                        reasoning_effort: None,
                    }),
                    computer_use: None,
                },
                AgentOverride {
                    host_id: "host-local".to_string(),
                    agent_id: "agent-effort-only".to_string(),
                    default_model: None,
                    fallback_models: None,
                    subagent_model: Some(SubagentModelConfig {
                        model: None,
                        reasoning_effort: Some(ReasoningEffort::Xhigh),
                    }),
                    computer_use: None,
                },
            ],
        }
        .normalized();

        // Empty global subagent_model collapses to None.
        assert_eq!(cleaned.global.subagent_model, None);
        // Both agent overrides survive normalization.
        assert_eq!(cleaned.agents.len(), 2);
        assert_eq!(
            cleaned.agents[0].subagent_model,
            Some(SubagentModelConfig {
                model: None,
                reasoning_effort: None,
            })
        );
        assert_eq!(
            cleaned.agents[1].subagent_model,
            Some(SubagentModelConfig {
                model: None,
                reasoning_effort: Some(ReasoningEffort::Xhigh),
            })
        );
    }

    #[test]
    fn computer_use_route_settings_load_leniently_and_retain_computer_use_only_overrides() {
        // Older config.json without computerUse loads cleanly.
        let older: AgentSettings = serde_json::from_str(
            r#"{
                "global": { "defaultModel": null, "fallbackModels": [] },
                "agents": [{ "hostId": "host-local", "agentId": "agent-alpha", "defaultModel": null, "fallbackModels": [] }]
            }"#,
        )
        .expect("parse older agentSettings");
        assert_eq!(older.global.computer_use, None);
        assert_eq!(older.agents[0].computer_use, None);

        // Unknown activation / reasoningEffort / malformed fields degrade leniently.
        let lenient: ComputerUseRouteConfig = serde_json::from_str(
            r#"{
                "enabled": true,
                "model": { "provider": "provider-beta", "model": "beta-gui" },
                "reasoningEffort": "future-tier",
                "includeBuiltinTools": "not-a-bool",
                "mcpServers": ["workstation", 42, "  workstation  ", "bad\nname"],
                "extraTools": "not-an-array",
                "exitTools": ["release_workstation"],
                "activation": "future_mode"
            }"#,
        )
        .expect("parse lenient computerUse");
        assert!(lenient.enabled);
        assert_eq!(lenient.reasoning_effort, None);
        assert!(lenient.include_builtin_tools);
        assert_eq!(lenient.activation, ComputerUseActivation::SecondCall);
        assert!(lenient.extra_tools.is_empty());

        let normalized_lenient = lenient.normalized();
        assert_eq!(normalized_lenient.mcp_servers, vec!["workstation".to_string()]);
        assert_eq!(normalized_lenient.exit_tools, vec!["release_workstation".to_string()]);

        // AgentOverride with ONLY computer_use set (even explicit off) is retained by normalized().
        let cleaned = AgentSettings {
            global: GlobalAgentSettings {
                default_model: None,
                fallback_models: Vec::new(),
                subagent_model: None,
                computer_use: Some(ComputerUseRouteConfig {
                    enabled: true,
                    model: Some(model(" provider-alpha ", "  ")),
                    ..ComputerUseRouteConfig::default()
                }),
            },
            agents: vec![
                AgentOverride {
                    host_id: "host-local".to_string(),
                    agent_id: "agent-off".to_string(),
                    default_model: None,
                    fallback_models: None,
                    subagent_model: None,
                    computer_use: Some(ComputerUseRouteConfig::default()),
                },
                AgentOverride {
                    host_id: "host-local".to_string(),
                    agent_id: "agent-immediate".to_string(),
                    default_model: None,
                    fallback_models: None,
                    subagent_model: None,
                    computer_use: Some(ComputerUseRouteConfig {
                        enabled: true,
                        model: Some(model(" provider-beta ", " beta-gui ")),
                        reasoning_effort: Some(ReasoningEffort::Medium),
                        include_builtin_tools: false,
                        mcp_servers: vec![" workstation ".to_string(), "workstation".to_string()],
                        extra_tools: vec!["remote_click".to_string()],
                        exit_tools: vec!["release_workstation".to_string()],
                        activation: ComputerUseActivation::Immediate,
                    }),
                },
            ],
        }
        .normalized();

        // Blank-model enabled global config collapses to disabled default -> None.
        assert_eq!(cleaned.global.computer_use, None);
        assert_eq!(cleaned.agents.len(), 2);
        assert_eq!(cleaned.agents[0].agent_id, "agent-off");
        assert_eq!(cleaned.agents[0].computer_use, Some(ComputerUseRouteConfig::default()));
        assert_eq!(cleaned.agents[1].agent_id, "agent-immediate");
        let cu = cleaned.agents[1].computer_use.as_ref().expect("computer_use");
        assert!(cu.enabled);
        assert_eq!(cu.model, Some(model("provider-beta", "beta-gui")));
        assert_eq!(cu.activation, ComputerUseActivation::Immediate);
        assert_eq!(cu.mcp_servers, vec!["workstation".to_string()]);
    }

    #[test]
    fn default_model_of_an_earlier_version_becomes_the_global_default_and_is_written_back() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],"futureSection":{"kept":true},
                "ui":{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact",
                      "newSessionDefaults":{"agentId":"agent-alpha",
                                            "model":{"provider":"provider-alpha","model":"alpha-large"}}}}"#,
        )
        .expect("write config");

        let cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(
            cfg.agent_settings.global.default_model,
            Some(model("provider-alpha", "alpha-large"))
        );
        let defaults = cfg.ui.new_session_defaults.clone().expect("defaults kept");
        assert_eq!(defaults.agent_id.as_deref(), Some("agent-alpha"));
        assert_eq!(defaults.model, None);

        // The file itself was migrated, and nothing else in it was lost.
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert_eq!(raw["agentSettings"]["global"]["defaultModel"]["model"], "alpha-large");
        assert_eq!(raw["ui"]["newSessionDefaults"]["agentId"], "agent-alpha");
        assert!(raw["ui"]["newSessionDefaults"].get("model").is_none());
        assert_eq!(raw["futureSection"]["kept"], true);
        assert_eq!(load_or_init_config(&path).expect("second load"), cfg);
    }

    #[test]
    fn migration_never_replaces_a_global_default_that_is_already_set() {
        let mut cfg = IrisConfig::default();
        cfg.agent_settings.global.default_model = Some(model("provider-beta", "beta-one"));
        cfg.ui.new_session_defaults = Some(NewSessionDefaults {
            model: Some(model("provider-alpha", "alpha-large")),
            ..NewSessionDefaults::default()
        });
        assert!(cfg.migrate());
        assert_eq!(
            cfg.agent_settings.global.default_model,
            Some(model("provider-beta", "beta-one"))
        );
        assert_eq!(cfg.ui.new_session_defaults.as_ref().and_then(|d| d.model.clone()), None);
        assert!(!cfg.migrate(), "a second pass finds nothing to do");
    }

    #[test]
    fn replacing_ui_preferences_keeps_defaults_the_caller_did_not_send() {
        let mut saved = UiPreferences::default();
        saved.new_session_defaults = Some(NewSessionDefaults {
            agent_id: Some("agent-alpha".to_string()),
            ..NewSessionDefaults::default()
        });
        saved.folder_start_dirs = Some(BTreeMap::from([(
            "host-local".to_string(),
            "/workspace".to_string(),
        )]));

        let incoming = UiPreferences {
            density: "compact".to_string(),
            ..UiPreferences::default()
        };
        let merged = incoming.carrying_over(&saved);
        assert_eq!(merged.density, "compact");
        assert_eq!(merged.new_session_defaults, saved.new_session_defaults);
        assert_eq!(merged.folder_start_dirs, saved.folder_start_dirs);

        let explicit = UiPreferences {
            new_session_defaults: Some(NewSessionDefaults::default()),
            ..UiPreferences::default()
        };
        assert_eq!(
            explicit.carrying_over(&saved).new_session_defaults,
            Some(NewSessionDefaults::default())
        );
    }

    #[test]
    fn ui_keys_from_another_build_survive_load_save_and_a_ui_replace() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{
                "version": 1,
                "hosts": [],
                "agents": [],
                "projects": [],
                "ui": {
                    "groupBy": "agent",
                    "orderBy": "updated",
                    "orderDirection": "desc",
                    "density": "compact",
                    "futurePanelWidth": 412,
                    "futureCollapsed": ["demo-app"]
                }
            }"#,
        )
        .expect("write config");

        let mut cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(cfg.ui.extra["futurePanelWidth"], 412);

        // The webview replaces the section with only the fields it knows.
        let incoming: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"project","orderBy":"title","orderDirection":"asc","density":"comfortable"}"#,
        )
        .expect("parse incoming");
        assert!(incoming.extra.is_empty());
        cfg.ui = incoming.carrying_over(&cfg.ui);
        save_config(&path, &cfg).expect("save config");

        let raw: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert_eq!(raw["ui"]["groupBy"], "project");
        assert_eq!(raw["ui"]["futurePanelWidth"], 412);
        assert_eq!(raw["ui"]["futureCollapsed"][0], "demo-app");
    }

    #[test]
    fn chat_width_defaults_to_comfortable() {
        assert_eq!(UiPreferences::default().chat_width, "comfortable");
        assert_eq!(IrisConfig::default().ui.chat_width, "comfortable");
    }

    #[test]
    fn config_file_written_before_chat_width_existed_loads_with_default() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{
                "version": 1,
                "hosts": [],
                "agents": [],
                "projects": [],
                "ui": {
                    "groupBy": "agent",
                    "orderBy": "title",
                    "orderDirection": "asc",
                    "density": "compact",
                    "projectOrder": ["demo-app"]
                }
            }"#,
        )
        .expect("write config");

        let cfg = load_or_init_config(&path).expect("load config");
        assert_eq!(cfg.ui.chat_width, "comfortable");
        assert_eq!(cfg.ui.group_by, "agent");
        assert_eq!(cfg.ui.density, "compact");
        assert_eq!(cfg.ui.project_order, vec!["demo-app".to_string()]);
    }

    #[test]
    fn text_sizes_default_to_100_for_config_files_written_before_they_existed() {
        let ui: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"title","orderDirection":"asc","density":"compact"}"#,
        )
        .expect("parse ui preferences");
        assert_eq!(ui.chat_text_size, 100);
        assert_eq!(ui.sidebar_text_size, 100);
        assert_eq!(ui.app_text_size, 100);
        assert_eq!(UiPreferences::default().chat_text_size, 100);
        assert_eq!(UiPreferences::default().sidebar_text_size, 100);
        assert_eq!(UiPreferences::default().app_text_size, 100);
    }

    #[test]
    fn text_sizes_round_trip_independently_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.chat_text_size = 130;
        cfg.ui.sidebar_text_size = 80;
        cfg.ui.app_text_size = 150;
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"chatTextSize\": 130"));
        assert!(raw.contains("\"sidebarTextSize\": 80"));
        assert!(raw.contains("\"appTextSize\": 150"));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.chat_text_size, 130);
        assert_eq!(loaded.ui.sidebar_text_size, 80);
        assert_eq!(loaded.ui.app_text_size, 150);
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn theme_stays_dusk_for_an_existing_install_and_round_trips() {
        // A config file written before the setting existed keeps the dark theme.
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}"#,
        )
        .expect("parse ui section");
        assert_eq!(older.theme, "dusk");
        assert_eq!(UiPreferences::default().theme, "dusk");

        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.theme = "morning".to_string();
        save_config(&path, &cfg).expect("save config");
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.theme, "morning");
    }

    #[test]
    fn menu_transparency_defaults_to_glass_and_round_trips() {
        assert_eq!(UiPreferences::default().menu_transparency, "glass");

        // A config file written before the setting existed loads with the default.
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}"#,
        )
        .expect("parse ui section");
        assert_eq!(older.menu_transparency, "glass");

        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.menu_transparency = "solid".to_string();
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"menuTransparency\": \"solid\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn host_filter_defaults_to_all_hosts_and_round_trips() {
        assert_eq!(UiPreferences::default().host_filter, None);

        // A config file written before the setting existed loads as All hosts.
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}"#,
        )
        .expect("parse ui section");
        assert_eq!(older.host_filter, None);

        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.host_filter = Some("host-remote".to_string());
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"hostFilter\": \"host-remote\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);

        // Going back to All hosts must survive the merge that keeps unknown fields of the
        // file on disk: the saved host is replaced, not carried over.
        cfg.ui.host_filter = None;
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"hostFilter\": null"));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.host_filter, None);
    }

    #[test]
    fn startup_agent_round_trips_and_an_unset_one_is_not_written() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        save_config(&path, &cfg).expect("save config");
        assert!(!fs::read_to_string(&path).expect("read").contains("startupAgentId"));
        assert_eq!(load_or_init_config(&path).expect("load").ui.startup_agent_id, None);

        cfg.ui.startup_agent_id = Some("agent-alpha".to_string());
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"startupAgentId\": \"agent-alpha\""));
        assert_eq!(load_or_init_config(&path).expect("load").ui, cfg.ui);

        // Clearing it removes the key, also past the merge that keeps unknown fields of
        // the file on disk.
        cfg.ui.startup_agent_id = None;
        save_config(&path, &cfg).expect("save config");
        assert!(!fs::read_to_string(&path).expect("read").contains("startupAgentId"));
        assert_eq!(load_or_init_config(&path).expect("load").ui.startup_agent_id, None);
    }

    #[test]
    fn replacing_ui_preferences_keeps_trims_or_clears_the_startup_agent() {
        let mut saved = UiPreferences::default();
        saved.startup_agent_id = Some("agent-alpha".to_string());
        let incoming = |id: Option<&str>| UiPreferences {
            sidebar_width: 400,
            host_filter: Some("host-remote".to_string()),
            startup_agent_id: id.map(str::to_string),
            ..UiPreferences::default()
        };

        // Not sent: a save of other preferences keeps it.
        let merged = incoming(None).carrying_over(&saved);
        assert_eq!(merged.sidebar_width, 400);
        assert_eq!(merged.startup_agent_id.as_deref(), Some("agent-alpha"));

        assert_eq!(
            incoming(Some("  agent-beta ")).carrying_over(&saved).startup_agent_id.as_deref(),
            Some("agent-beta")
        );
        // A blank value is the way to clear it.
        assert_eq!(incoming(Some("  ")).carrying_over(&saved).startup_agent_id, None);
    }

    #[test]
    fn activity_detail_defaults_to_compact_and_round_trips() {
        assert_eq!(UiPreferences::default().activity_detail, "compact");

        // A config file written before the setting existed loads with the default.
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}"#,
        )
        .expect("parse ui section");
        assert_eq!(older.activity_detail, "compact");

        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.activity_detail = "hidden".to_string();
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"activityDetail\": \"hidden\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn chat_width_round_trips_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.chat_width = "wide".to_string();
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"chatWidth\": \"wide\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui, cfg.ui);
    }

    #[test]
    fn config_path_override_ignores_empty_values() {
        assert_eq!(config_path_override(None), None);
        assert_eq!(config_path_override(Some("   ".to_string())), None);
        assert_eq!(
            config_path_override(Some(" /workspace/scratch/config.json ".to_string())),
            Some(PathBuf::from("/workspace/scratch/config.json"))
        );
    }

    #[test]
    fn saving_without_unknown_fields_keeps_the_struct_field_order() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let cfg = IrisConfig::default();
        save_config(&path, &cfg).expect("first save");
        save_config(&path, &cfg).expect("second save over an existing file");
        let raw = fs::read_to_string(&path).expect("read");
        assert_eq!(raw, serde_json::to_string_pretty(&cfg).expect("serialize"));
        assert!(raw.find("\"version\"").unwrap() < raw.find("\"hosts\"").unwrap());
    }

    #[test]
    fn saving_keeps_fields_this_version_does_not_know() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(
            &path,
            r#"{
                "version": 1,
                "futureSection": { "enabled": true },
                "hosts": [
                    { "id": "host-local", "name": "Host Local", "baseUrl": "http://127.0.0.1:8642",
                      "secretRef": "iris:host:host-local", "futureHostField": 7 },
                    { "id": "host-gone", "name": "Host Gone", "baseUrl": "http://127.0.0.1:9000",
                      "secretRef": "iris:host:host-gone", "futureHostField": 9 }
                ],
                "agents": [],
                "projects": [],
                "ui": { "groupBy": "agent", "orderBy": "updated", "orderDirection": "desc",
                        "density": "compact", "futureUiField": "kept",
                        "projectOrder": ["demo-app"] }
            }"#,
        )
        .expect("write config");

        let mut cfg = load_or_init_config(&path).expect("load config");
        cfg.hosts[0].name = "Renamed".to_string();
        cfg.hosts.remove(1);
        cfg.ui.project_order.clear();
        save_config(&path, &cfg).expect("save config");

        let saved: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert_eq!(saved["futureSection"]["enabled"], Value::Bool(true));
        assert_eq!(saved["ui"]["futureUiField"], "kept");
        assert_eq!(saved["ui"]["groupBy"], "agent");
        assert_eq!(saved["ui"]["projectOrder"], serde_json::json!([]), "known values are replaced");
        let hosts = saved["hosts"].as_array().expect("hosts");
        assert_eq!(hosts.len(), 1, "a removed entry is not brought back");
        assert_eq!(hosts[0]["name"], "Renamed");
        assert_eq!(hosts[0]["futureHostField"], 7);
        assert_eq!(load_or_init_config(&path).expect("reload"), cfg);

        // Known fields keep their documented order; unknown ones come after them.
        let raw = fs::read_to_string(&path).expect("read");
        let at = |key: &str| raw.find(&format!("\"{key}\"")).expect(key);
        assert!(at("version") < at("hosts"));
        assert!(at("hosts") < at("agents"));
        assert!(at("ui") < at("futureSection"));
        assert!(at("baseUrl") < at("futureHostField"));
    }

    #[test]
    fn sandboxes_round_trip_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        assert!(cfg.sandboxes.is_empty());
        cfg.sandboxes = vec![
            SandboxConfig {
                id: "sandbox-main".to_string(),
                name: "Workstation Sandbox".to_string(),
                url: "https://sandbox.example.com/".to_string(),
                description: Some("Persistent browser with saved logins".to_string()),
                display_mode: SandboxDisplayMode::Embedded,
                agent_tools: vec!["remote_browser".to_string()],
                release_tools: vec!["remote_release".to_string()],
            },
            SandboxConfig {
                id: "sandbox-local".to_string(),
                name: "Local Docker Browser".to_string(),
                url: "http://localhost:6901/".to_string(),
                description: None,
                display_mode: SandboxDisplayMode::Window,
                agent_tools: Vec::new(),
                release_tools: Vec::new(),
            },
        ];
        save_config(&path, &cfg).expect("save config");

        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert_eq!(raw["sandboxes"][0]["url"], "https://sandbox.example.com/");
        assert_eq!(raw["sandboxes"][0]["displayMode"], "embedded");
        assert_eq!(raw["sandboxes"][1]["displayMode"], "window");
        assert_eq!(raw["sandboxes"][0]["agentTools"][0], "remote_browser");
        assert_eq!(raw["sandboxes"][0]["releaseTools"][0], "remote_release");
        assert_eq!(raw["sandboxes"][1]["description"], Value::Null);
        assert_eq!(load_or_init_config(&path).expect("reload"), cfg);

        // Removing one is not undone by the merge that keeps unknown fields of the file.
        cfg.sandboxes.remove(0);
        save_config(&path, &cfg).expect("save config");
        assert_eq!(load_or_init_config(&path).expect("reload").sandboxes, cfg.sandboxes);
    }

    #[test]
    fn config_without_sandboxes_loads_and_an_unknown_display_mode_reads_as_embedded() {
        let older: IrisConfig = serde_json::from_str(
            r#"{"version":1,"hosts":[],"agents":[],"projects":[],
                "ui":{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}}"#,
        )
        .expect("parse config written before sandboxes existed");
        assert!(older.sandboxes.is_empty());

        let sandbox: SandboxConfig = serde_json::from_str(
            r#"{"id":"sandbox-main","name":"Workstation Sandbox",
                "url":"https://sandbox.example.com/","displayMode":"floating"}"#,
        )
        .expect("parse sandbox");
        assert_eq!(sandbox.display_mode, SandboxDisplayMode::Embedded);
        assert_eq!(sandbox.description, None);
        let minimal: SandboxConfig = serde_json::from_str(
            r#"{"id":"sandbox-main","name":"Workstation Sandbox","url":"https://sandbox.example.com/"}"#,
        )
        .expect("parse sandbox without a display mode");
        assert_eq!(minimal.display_mode, SandboxDisplayMode::Embedded);
        assert!(minimal.agent_tools.is_empty());
        let before_release: SandboxConfig = serde_json::from_str(
            r#"{"id":"sandbox-main","name":"Workstation Sandbox","url":"https://sandbox.example.com/",
                "displayMode":"window","agentTools":["remote_browser"]}"#,
        )
        .expect("parse sandbox written before release tools existed");
        assert_eq!(before_release.agent_tools, vec!["remote_browser"]);
        assert_eq!(before_release.display_mode, SandboxDisplayMode::Window);
        assert!(before_release.release_tools.is_empty());
    }

    #[test]
    fn resolves_root_and_named_profile_urls() {
        let mut cfg = IrisConfig::default();
        cfg.agents.push(AgentConfig {
            id: "local-worker".to_string(),
            host_id: "local".to_string(),
            profile: Some("worker".to_string()),
            name: "Worker".to_string(),
            color: "#10b981".to_string(),
            default_project: None,
        });

        assert_eq!(
            cfg.agent_base_url("local-root").as_deref(),
            Some("http://127.0.0.1:8642")
        );
        assert_eq!(
            cfg.agent_base_url("local-worker").as_deref(),
            Some("http://127.0.0.1:8642/p/worker")
        );
        assert_eq!(cfg.agent_base_url("missing"), None);
    }

    #[test]
    fn host_transport_mode_strictly_separates_native_and_legacy_http_api() {
        let mut cfg = IrisConfig::default();
        cfg.hosts.push(HostConfig {
            id: "local-legacy".to_string(),
            name: "Local Legacy".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris-host:local-legacy".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Api,
        });
        cfg.hosts.push(HostConfig {
            id: "remote".to_string(),
            name: "Remote".to_string(),
            base_url: "https://gateway.example.test".to_string(),
            secret_ref: "iris-host:remote".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        });
        cfg.hosts.push(HostConfig {
            id: "remote-native".to_string(),
            name: "Remote Native".to_string(),
            base_url: "https://gateway.example.test:9120".to_string(),
            secret_ref: "iris-host:remote-native".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Native,
        });
        cfg.hosts.push(HostConfig {
            id: "remote-native-http".to_string(),
            name: "Remote Native Plain HTTP".to_string(),
            base_url: "http://gateway.example.test:9120".to_string(),
            secret_ref: "iris-host:remote-native-http".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Native,
        });
        cfg.agents.push(AgentConfig {
            id: "legacy-agent".to_string(),
            host_id: "local-legacy".to_string(),
            profile: None,
            name: "Legacy".to_string(),
            color: "#6366f1".to_string(),
            default_project: None,
        });
        cfg.agents.push(AgentConfig {
            id: "remote-agent".to_string(),
            host_id: "remote".to_string(),
            profile: None,
            name: "Remote".to_string(),
            color: "#0ea5e9".to_string(),
            default_project: None,
        });
        cfg.agents.push(AgentConfig {
            id: "remote-native-agent".to_string(),
            host_id: "remote-native".to_string(),
            profile: None,
            name: "Remote Native".to_string(),
            color: "#10b981".to_string(),
            default_project: None,
        });

        assert_eq!(
            cfg.host_transport_mode("local"),
            HostTransportMode::LocalNative
        );
        assert!(!cfg.host_uses_legacy_http_api("local"));
        assert!(!cfg.agent_uses_legacy_http_api("local-root"));

        assert_eq!(
            cfg.host_transport_mode("local-legacy"),
            HostTransportMode::LegacyHttpApi
        );
        assert!(cfg.host_uses_legacy_http_api("local-legacy"));
        assert!(cfg.agent_uses_legacy_http_api("legacy-agent"));

        // Existing remote host with `auto` preserves LegacyHttpApi for backward compatibility.
        assert_eq!(
            cfg.host_transport_mode("remote"),
            HostTransportMode::LegacyHttpApi
        );
        assert!(cfg.host_uses_legacy_http_api("remote"));
        assert!(cfg.agent_uses_legacy_http_api("remote-agent"));

        // Remote host opted into `native` resolves to RemoteNative and never uses legacy HTTP API.
        assert_eq!(
            cfg.host_transport_mode("remote-native"),
            HostTransportMode::RemoteNative
        );
        assert!(!cfg.host_uses_legacy_http_api("remote-native"));
        assert!(!cfg.agent_uses_legacy_http_api("remote-native-agent"));

        // Hand-edited plain http:// with `native` stays RemoteNative (refused by dialer)
        // and NEVER silently falls back to LegacyHttpApi.
        assert_eq!(
            cfg.host_transport_mode("remote-native-http"),
            HostTransportMode::RemoteNative
        );
        assert!(!cfg.host_uses_legacy_http_api("remote-native-http"));

        assert!(cfg.agent_uses_legacy_http_api("missing-agent"));
    }

    #[test]
    fn session_connection_native_round_trips_and_parses_leniently() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.hosts.push(HostConfig {
            id: "remote-native".to_string(),
            name: "Remote Native".to_string(),
            base_url: "https://gateway.example.test:9120".to_string(),
            secret_ref: "iris:host:remote-native@https://gateway.example.test:9120".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Native,
        });
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"sessionConnection\": \"native\""));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(
            loaded
                .hosts
                .iter()
                .find(|h| h.id == "remote-native")
                .unwrap()
                .session_connection,
            SessionConnection::Native
        );
        assert_eq!(SessionConnection::parse("NATIVE"), SessionConnection::Native);
        assert_eq!(SessionConnection::parse("api"), SessionConnection::Api);
        assert_eq!(SessionConnection::parse("unknown"), SessionConnection::Auto);
    }

    #[test]
    fn legacy_account_switcher_field_is_ignored_on_load_and_preserved_on_save() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let raw = serde_json::json!({
            "version": 1,
            "hosts": [],
            "agents": [],
            "projects": [],
            "accountSwitcher": {
                "enabled": true,
                "pythonPath": "python",
                "dashboardDir": "/opt/switcher"
            }
        });
        fs::write(&path, serde_json::to_string_pretty(&raw).unwrap()).unwrap();

        let cfg = load_or_init_config(&path).expect("load config with legacy field");
        save_config(&path, &cfg).expect("save config");

        let saved: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(saved["accountSwitcher"]["dashboardDir"], "/opt/switcher");
    }

    #[test]
    fn auto_resume_after_restart_defaults_to_true_leniently_and_round_trips() {
        assert!(UiPreferences::default().auto_resume_after_restart);

        // Absent in older config files -> true.
        let older: UiPreferences = serde_json::from_str(
            r#"{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact"}"#,
        )
        .expect("parse older ui preferences");
        assert!(older.auto_resume_after_restart);

        // Malformed / non-bool values -> leniently true.
        for raw in [r#""yes""#, "123", "null"] {
            let parsed: UiPreferences = serde_json::from_str(&format!(
                r#"{{"groupBy":"agent","orderBy":"updated","orderDirection":"desc","density":"compact","autoResumeAfterRestart":{raw}}}"#
            ))
            .expect("parse lenient autoResumeAfterRestart");
            assert!(parsed.auto_resume_after_restart, "raw={raw}");
        }

        // Explicit false round-trips through save/load.
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.auto_resume_after_restart = false;
        save_config(&path, &cfg).expect("save config");
        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"autoResumeAfterRestart\": false"));
        let loaded = load_or_init_config(&path).expect("load config");
        assert!(!loaded.ui.auto_resume_after_restart);
    }

    #[test]
    fn muted_alerts_default_to_none_and_survive_a_restart() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        fs::write(&path, r#"{"version":1,"hosts":[],"agents":[],"projects":[]}"#).unwrap();
        let mut cfg = load_or_init_config(&path).expect("load a file from before the setting");
        assert!(cfg.ui.muted_alerts.is_empty());

        cfg.ui.muted_alerts = vec!["finished".to_string()];
        save_config(&path, &cfg).expect("save config");
        assert_eq!(load_or_init_config(&path).expect("load config").ui.muted_alerts, ["finished"]);
    }

    #[test]
    fn patching_ui_preferences_validates_usage_source_url() {
        let base = UiPreferences::default();
        for blocked in [
            "http://169.254.169.254/latest/meta-data/",
            "http://[fe80::1]/usage",
            "http://0.0.0.0:8080/usage",
            "http://[::]:8080/usage",
            "file:///etc/hosts",
        ] {
            assert!(
                base.patched(serde_json::json!({ "usageSource": blocked })).is_err(),
                "{blocked} must be refused"
            );
        }
        for allowed in [
            "",
            "http://127.0.0.1:8787/usage",
            "http://[::1]:8787/usage",
            "http://192.168.1.50:8787/usage",
            "http://100.64.0.10:8787/usage",
            "https://usage.example.com/feed",
        ] {
            let patched = base
                .patched(serde_json::json!({ "usageSource": allowed }))
                .unwrap_or_else(|e| panic!("{allowed} should be allowed: {e}"));
            assert_eq!(patched.usage_source, allowed);
        }
    }
}
