use directories::ProjectDirs;
use serde::{Deserialize, Serialize};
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

pub fn save_config(path: &Path, cfg: &IrisConfig) -> Result<(), ConfigError> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|source| ConfigError::Write {
            path: path.to_path_buf(),
            source,
        })?;
    }
    let body = serde_json::to_string_pretty(cfg).expect("config serializes");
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

pub fn default_config_path() -> Result<PathBuf, ConfigError> {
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
