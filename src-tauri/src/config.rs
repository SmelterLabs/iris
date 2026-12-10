use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;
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
    /// The default model as it was stored before the Agents section existed. It is moved
    /// to `agentSettings.global.defaultModel` when the file is loaded (see
    /// `migrate_default_model`) and never written again.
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
            model: clean_model(self.model),
            // Only the non-default choice is stored.
            auto_name: self.auto_name.filter(|on| !*on),
            naming_model: clean_model(self.naming_model),
        }
    }
}

/// One model setting of the Agents section: a specific model, or the explicit choice of
/// none. For a default model "none" means the agent's own default; for a fallback model
/// it means no fallback. A setting that is not made at all is an absent field.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    #[serde(default, skip_serializing_if = "is_false")]
    pub none: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl ModelChoice {
    pub fn model(provider: &str, model: &str) -> Self {
        Self {
            none: false,
            provider: Some(provider.to_string()),
            model: Some(model.to_string()),
        }
    }

    /// A usable choice, or `None` for a blank or half-filled one. A provider and model
    /// pair wins over the `none` flag.
    pub fn normalized(self) -> Option<Self> {
        let provider = self.provider.map(|v| v.trim().to_string()).unwrap_or_default();
        let model = self.model.map(|v| v.trim().to_string()).unwrap_or_default();
        if !provider.is_empty() && !model.is_empty() {
            return Some(Self {
                none: false,
                provider: Some(provider),
                model: Some(model),
            });
        }
        self.none.then_some(Self {
            none: true,
            provider: None,
            model: None,
        })
    }
}

/// The two model settings every level of the Agents section has.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelSettings {
    /// The model new sessions start on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_model: Option<ModelChoice>,
    /// The model used when the default model cannot serve a turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fallback_model: Option<ModelChoice>,
}

impl AgentModelSettings {
    fn normalized(self) -> Self {
        Self {
            default_model: self.default_model.and_then(ModelChoice::normalized),
            fallback_model: self.fallback_model.and_then(ModelChoice::normalized),
        }
    }

    fn is_empty(&self) -> bool {
        self.default_model.is_none() && self.fallback_model.is_none()
    }
}

/// The settings that override the global ones for one agent. Keyed by host id plus agent
/// id, so agents with the same id on different hosts never share an entry. The entry of an
/// agent that is no longer configured is kept until the user removes it.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettingsOverride {
    pub host_id: String,
    pub agent_id: String,
    /// The agent's name when the entry was last saved, to label it once the agent is gone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(flatten)]
    pub models: AgentModelSettings,
}

/// The Agents section of Settings: values for all agents, and overrides per agent.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentSettings {
    #[serde(default)]
    pub global: AgentModelSettings,
    #[serde(default)]
    pub agents: Vec<AgentSettingsOverride>,
}

impl AgentSettings {
    /// Trim ids, drop unusable choices, entries without ids, entries that override nothing
    /// and repeated entries for one agent (the first one wins).
    pub fn normalized(self) -> Self {
        let mut agents: Vec<AgentSettingsOverride> = Vec::new();
        for entry in self.agents {
            let host_id = entry.host_id.trim().to_string();
            let agent_id = entry.agent_id.trim().to_string();
            let models = entry.models.normalized();
            if host_id.is_empty() || agent_id.is_empty() || models.is_empty() {
                continue;
            }
            if agents
                .iter()
                .any(|a| a.host_id == host_id && a.agent_id == agent_id)
            {
                continue;
            }
            agents.push(AgentSettingsOverride {
                host_id,
                agent_id,
                name: entry
                    .name
                    .map(|n| n.trim().to_string())
                    .filter(|n| !n.is_empty()),
                models,
            });
        }
        Self {
            global: self.global.normalized(),
            agents,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct UiPreferences {
    pub group_by: String,
    pub order_by: String,
    pub order_direction: String,
    pub density: String,
    /// Custom order of project group keys in the sidebar; empty means automatic order.
    #[serde(default)]
    pub project_order: Vec<String>,
    /// Models starred in the model picker (non-secret UI state).
    #[serde(default)]
    pub favorite_models: Vec<FavoriteModel>,
    /// Width of the chat column inside the chat area: `narrow`, `comfortable`, `wide` or
    /// `full`. The UI treats any other value as `comfortable`.
    #[serde(default = "default_chat_width")]
    pub chat_width: String,
    /// How much agent activity the chat transcript lists: `compact`, `expanded` or
    /// `hidden`. The UI treats any other value as `compact`.
    #[serde(default = "default_activity_detail")]
    pub activity_detail: String,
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
    /// Whether the status bar along the bottom of the window is shown.
    #[serde(default = "default_true")]
    pub status_bar_visible: bool,
    /// How see-through menus, popovers and dialogs are: `glass`, `more-solid` or
    /// `solid`. The UI treats any other value as `glass`.
    #[serde(default = "default_menu_transparency")]
    pub menu_transparency: String,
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
    /// Keep what the caller did not send when it replaces the `ui` section: settings
    /// that have their own save command, and keys this build does not know.
    pub fn carrying_over(mut self, previous: &UiPreferences) -> Self {
        if self.new_session_defaults.is_none() {
            self.new_session_defaults = previous.new_session_defaults.clone();
        }
        if self.folder_start_dirs.is_none() {
            self.folder_start_dirs = previous.folder_start_dirs.clone();
        }
        for (key, value) in &previous.extra {
            if !self.extra.contains_key(key) {
                self.extra.insert(key.clone(), value.clone());
            }
        }
        self
    }
}

fn default_sidebar_width() -> u32 {
    320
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

fn default_menu_transparency() -> String {
    "glass".to_string()
}

impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            group_by: "updated".to_string(),
            order_by: "updated".to_string(),
            order_direction: "desc".to_string(),
            density: "comfortable".to_string(),
            project_order: Vec::new(),
            favorite_models: Vec::new(),
            chat_width: default_chat_width(),
            activity_detail: default_activity_detail(),
            sidebar_width: default_sidebar_width(),
            sidebar_collapsed: false,
            collapsed_groups: Vec::new(),
            chat_text_size: default_text_size(),
            sidebar_text_size: default_text_size(),
            status_bar_visible: true,
            menu_transparency: default_menu_transparency(),
            new_session_defaults: None,
            folder_start_dirs: None,
            extra: serde_json::Map::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountSwitcherConfig {
    #[serde(default = "default_true")]
    pub enabled: bool,
    pub python_path: String,
    pub dashboard_dir: String,
    pub host_id: Option<String>,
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
    #[serde(default)]
    pub ui: UiPreferences,
    #[serde(default)]
    pub account_switcher: Option<AccountSwitcherConfig>,
    /// Default and fallback model for all agents and per agent. Absent until the Agents
    /// section is first used or an older default model is migrated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_settings: Option<AgentSettings>,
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
            ui: UiPreferences::default(),
            account_switcher: None,
            agent_settings: None,
        }
    }
}

/// Move the default model of the new-session defaults (where it lived before the Agents
/// section existed) to the global default model. It runs only while the file has no
/// `agentSettings` yet, so a global default that was later cleared is never brought back.
/// Returns whether anything changed.
pub fn migrate_default_model(cfg: &mut IrisConfig) -> bool {
    let Some(defaults) = cfg.ui.new_session_defaults.as_mut() else {
        return false;
    };
    let Some(old) = defaults.model.take() else {
        return false;
    };
    if cfg.agent_settings.is_none() {
        let choice = ModelChoice::model(&old.provider, &old.model).normalized();
        cfg.agent_settings = Some(AgentSettings {
            global: AgentModelSettings {
                default_model: choice,
                fallback_model: None,
            },
            agents: Vec::new(),
        });
    }
    true
}

impl IrisConfig {
    /// Look up an agent and its owning host configuration.
    pub fn host_for_agent(&self, agent_id: &str) -> Option<(&AgentConfig, &HostConfig)> {
        let agent = self.agents.iter().find(|a| a.id == agent_id)?;
        let host = self.hosts.iter().find(|h| h.id == agent.host_id)?;
        Some((agent, host))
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
/// Only the fixed-shape parts of the file are merged: the top level, `ui`, `accountSwitcher`,
/// and the entries of `hosts`, `agents` and `projects` (matched by `id`). Values inside those are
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
    for section in ["ui", "accountSwitcher"] {
        if let (Some(new), Some(old)) = (next.get_mut(section), existing.get(section)) {
            copy_missing_keys(new, old);
        }
    }
    for list in ["hosts", "agents", "projects"] {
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
        fs::create_dir_all(parent).map_err(|source| ConfigError::Write {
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
    let body = serde_json::to_string_pretty(&value).expect("config serializes");
    let tmp = path.with_extension("json.tmp");
    fs::write(&tmp, &body).map_err(|source| ConfigError::Write {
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
    let dirs = ProjectDirs::from("dev", "iris", "Iris").ok_or(ConfigError::NoConfigDir)?;
    Ok(dirs.config_dir().join("config.json"))
}

pub fn load_or_init_config(path: &Path) -> Result<IrisConfig, ConfigError> {
    if !path.exists() {
        let cfg = IrisConfig::default();
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|source| ConfigError::Write {
                path: path.to_path_buf(),
                source,
            })?;
        }
        let body = serde_json::to_string_pretty(&cfg).expect("default config serializes");
        fs::write(path, body).map_err(|source| ConfigError::Write {
            path: path.to_path_buf(),
            source,
        })?;
        return Ok(cfg);
    }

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
    if migrate_default_model(&mut cfg) {
        // Best effort: a file that cannot be written now is migrated again at the next start.
        let _ = save_config(path, &cfg);
    }
    Ok(cfg)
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
        assert!(cfg.ui.favorite_models.is_empty());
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
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.new_session_defaults, cfg.ui.new_session_defaults);
        assert_eq!(loaded.agent_settings, None);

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

    fn write_config_with_old_default_model(path: &Path, extra: &str) {
        fs::write(
            path,
            format!(
                r#"{{
                "version": 1,
                "hosts": [],
                "agents": [],
                "projects": [],
                "ui": {{
                    "groupBy": "agent", "orderBy": "updated", "orderDirection": "desc",
                    "density": "compact",
                    "newSessionDefaults": {{
                        "agentId": "agent-alpha",
                        "model": {{ "provider": "provider-alpha", "model": "alpha-large" }}
                    }}
                }}{extra}
            }}"#
            ),
        )
        .expect("write config");
    }

    #[test]
    fn the_old_default_model_becomes_the_global_default_model() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        write_config_with_old_default_model(&path, "");

        let cfg = load_or_init_config(&path).expect("load config");
        let settings = cfg.agent_settings.clone().expect("agent settings");
        assert_eq!(
            settings.global.default_model,
            Some(ModelChoice::model("provider-alpha", "alpha-large"))
        );
        assert_eq!(settings.global.fallback_model, None);
        assert!(settings.agents.is_empty());
        let defaults = cfg.ui.new_session_defaults.clone().expect("defaults");
        assert_eq!(defaults.model, None, "the old field is emptied");
        assert_eq!(defaults.agent_id.as_deref(), Some("agent-alpha"), "the rest is kept");

        // The file itself was rewritten, so the move happens once.
        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        assert_eq!(raw["agentSettings"]["global"]["defaultModel"]["model"], "alpha-large");
        assert!(raw["ui"]["newSessionDefaults"].get("model").is_none());
        assert_eq!(load_or_init_config(&path).expect("reload"), cfg);
    }

    #[test]
    fn an_old_default_model_never_replaces_existing_agent_settings() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        write_config_with_old_default_model(
            &path,
            r#", "agentSettings": { "global": {}, "agents": [] }"#,
        );
        let cfg = load_or_init_config(&path).expect("load config");
        let settings = cfg.agent_settings.expect("agent settings");
        assert_eq!(settings.global.default_model, None, "a cleared global default stays cleared");
        assert_eq!(cfg.ui.new_session_defaults.expect("defaults").model, None);
    }

    #[test]
    fn a_config_without_a_default_model_gains_no_agent_settings() {
        let mut cfg = IrisConfig::default();
        assert!(!migrate_default_model(&mut cfg));
        cfg.ui.new_session_defaults = Some(NewSessionDefaults {
            agent_id: Some("agent-alpha".to_string()),
            ..NewSessionDefaults::default()
        });
        assert!(!migrate_default_model(&mut cfg));
        assert_eq!(cfg.agent_settings, None);
    }

    #[test]
    fn agent_settings_round_trip_through_the_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.agent_settings = Some(AgentSettings {
            global: AgentModelSettings {
                default_model: Some(ModelChoice::model("provider-alpha", "alpha-large")),
                fallback_model: Some(ModelChoice::model("provider-beta", "beta-one")),
            },
            agents: vec![AgentSettingsOverride {
                host_id: "host-local".to_string(),
                agent_id: "agent-alpha".to_string(),
                name: Some("Alpha".to_string()),
                models: AgentModelSettings {
                    default_model: Some(ModelChoice::model("provider-alpha", "alpha-small")),
                    fallback_model: Some(ModelChoice {
                        none: true,
                        ..ModelChoice::default()
                    }),
                },
            }],
        });
        save_config(&path, &cfg).expect("save config");

        let raw: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("json");
        let entry = &raw["agentSettings"]["agents"][0];
        assert_eq!(entry["hostId"], "host-local");
        assert_eq!(entry["agentId"], "agent-alpha");
        assert_eq!(entry["defaultModel"]["model"], "alpha-small");
        assert_eq!(entry["fallbackModel"], serde_json::json!({ "none": true }));
        assert_eq!(load_or_init_config(&path).expect("load config"), cfg);
    }

    #[test]
    fn normalizing_agent_settings_drops_what_cannot_be_used() {
        let entry = |host: &str, agent: &str, models: AgentModelSettings| AgentSettingsOverride {
            host_id: host.to_string(),
            agent_id: agent.to_string(),
            name: Some("  ".to_string()),
            models,
        };
        let small = AgentModelSettings {
            default_model: Some(ModelChoice::model(" provider-alpha ", " alpha-small ")),
            fallback_model: None,
        };
        let cleaned = AgentSettings {
            global: AgentModelSettings {
                default_model: Some(ModelChoice {
                    none: false,
                    provider: Some("provider-alpha".to_string()),
                    model: Some("  ".to_string()),
                }),
                fallback_model: Some(ModelChoice {
                    none: true,
                    ..ModelChoice::default()
                }),
            },
            agents: vec![
                entry(" host-local ", "agent-alpha", small.clone()),
                entry("host-local", "agent-alpha", AgentModelSettings::default()),
                // The same agent id on another host is a different agent.
                entry("host-remote", "agent-alpha", small.clone()),
                entry("host-local", "agent-beta", AgentModelSettings::default()),
                entry("", "agent-gamma", small.clone()),
            ],
        }
        .normalized();

        assert_eq!(cleaned.global.default_model, None, "half-filled choice");
        assert!(cleaned.global.fallback_model.expect("none choice").none);
        let keys: Vec<(&str, &str)> = cleaned
            .agents
            .iter()
            .map(|a| (a.host_id.as_str(), a.agent_id.as_str()))
            .collect();
        assert_eq!(keys, vec![("host-local", "agent-alpha"), ("host-remote", "agent-alpha")]);
        assert_eq!(cleaned.agents[0].name, None);
        assert_eq!(
            cleaned.agents[0].models.default_model,
            Some(ModelChoice::model("provider-alpha", "alpha-small"))
        );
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
        assert_eq!(UiPreferences::default().chat_text_size, 100);
        assert_eq!(UiPreferences::default().sidebar_text_size, 100);
    }

    #[test]
    fn text_sizes_round_trip_independently_through_config_file() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = IrisConfig::default();
        cfg.ui.chat_text_size = 130;
        cfg.ui.sidebar_text_size = 80;
        save_config(&path, &cfg).expect("save config");

        let raw = fs::read_to_string(&path).expect("read config");
        assert!(raw.contains("\"chatTextSize\": 130"));
        assert!(raw.contains("\"sidebarTextSize\": 80"));
        let loaded = load_or_init_config(&path).expect("load config");
        assert_eq!(loaded.ui.chat_text_size, 130);
        assert_eq!(loaded.ui.sidebar_text_size, 80);
        assert_eq!(loaded.ui, cfg.ui);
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
}
