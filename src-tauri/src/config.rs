use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
use serde_json::Value;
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
}

fn default_chat_width() -> String {
    "comfortable".to_string()
}

impl Default for UiPreferences {
    fn default() -> Self {
        Self {
            group_by: "project".to_string(),
            order_by: "updated".to_string(),
            order_direction: "desc".to_string(),
            density: "comfortable".to_string(),
            project_order: Vec::new(),
            favorite_models: Vec::new(),
            chat_width: default_chat_width(),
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
        }
    }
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
    serde_json::from_str(cleaned).map_err(|source| ConfigError::Parse {
        path: path.to_path_buf(),
        source,
    })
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
