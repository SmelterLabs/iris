use crate::config::{AgentConfig, HostConfig, IrisConfig};
use crate::secrets::{SecretError, SecretStore};
use crate::session_models::{SessionModelChoice, SessionModelStore};
use futures_util::future::join_all;
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use rusqlite::{Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum GatewayError {
    #[error("unknown host id '{0}'")]
    UnknownHost(String),
    #[error("unknown agent id '{0}'")]
    UnknownAgent(String),
    #[error("missing bearer token for host '{host_id}' (secretRef '{secret_ref}')")]
    MissingSecret { host_id: String, secret_ref: String },
    #[error("secret resolution failed: {0}")]
    Secret(#[from] SecretError),
    #[error("HTTP request failed: {0}")]
    Http(String),
    #[error("gateway returned HTTP {status}: {message}")]
    Api { status: u16, message: String },
    #[error("invalid JSON response from gateway: {0}")]
    Parse(#[from] serde_json::Error),
    #[error("SSE stream error: {0}")]
    Stream(String),
}

impl From<reqwest::Error> for GatewayError {
    fn from(err: reqwest::Error) -> Self {
        Self::Http(format_reqwest_error(&err))
    }
}

fn format_reqwest_error(err: &reqwest::Error) -> String {
    let url = err
        .url()
        .map(|u| u.as_str())
        .unwrap_or("gateway");
    let mut root_cause: Option<String> = None;
    let mut current: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(err);
    while let Some(src) = current {
        root_cause = Some(src.to_string());
        current = src.source();
    }

    if err.is_timeout() {
        return format!(
            "request timed out ({url}) — the gateway may be busy admitting another turn"
        );
    }
    if err.is_connect() {
        if let Some(cause) = root_cause {
            return format!("could not connect to {url}: {cause}");
        }
        return format!("could not connect to {url}");
    }
    if let Some(cause) = root_cause {
        let base = err.to_string();
        if !base.contains(&cause) {
            return format!("{base}: {cause}");
        }
    }
    err.to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GatewayPendingApproval {
    pub agent_id: String,
    pub host_id: String,
    pub session_id: String,
    pub run_id: Option<String>,
    pub request_id: String,
    pub execution_generation: Option<i64>,
    pub tool: Option<String>,
    pub command: Option<String>,
    pub description: Option<String>,
    pub reason: Option<String>,
    pub choices: Vec<String>,
    /// Seconds the gateway waits for an answer, when it reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_seconds: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RespondPendingApprovalRequest {
    pub session_id: String,
    pub request_id: String,
    pub execution_generation: i64,
    pub choice: String,
}

#[derive(Debug, Deserialize)]
struct RawApprovalItem {
    session_id: String,
    #[serde(default)]
    run_id: Option<String>,
    request_id: String,
    #[serde(default)]
    execution_generation: Option<i64>,
    #[serde(default)]
    tool: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    choices: Vec<String>,
    #[serde(default)]
    timeout_s: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct RawApprovalsEnvelope {
    #[serde(default)]
    approvals: Vec<RawApprovalItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostHealthStatus {
    pub host_id: String,
    pub name: String,
    pub base_url: String,
    pub online: bool,
    pub status: String,
    pub version: Option<String>,
    pub gateway_state: Option<String>,
    pub active_runs: u64,
    pub latency_ms: u64,
    pub has_secret: bool,
    pub error: Option<String>,
    /// What the gateway itself reports as wrong while it is serving, one sentence each:
    /// messaging platforms that failed to connect. Shown beside the host, never a restart prompt.
    #[serde(default)]
    pub issues: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListQuery {
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub source: Option<String>,
    pub title: Option<String>,
    pub include_hidden: Option<bool>,
    pub include_children: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedSession {
    pub id: String,
    pub title: String,
    pub preview: String,
    pub host_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub agent_color: String,
    pub project_name: String,
    #[serde(default)]
    pub project_inferred: bool,
    pub cwd: Option<String>,
    pub git_branch: Option<String>,
    #[serde(default)]
    pub git_repo_root: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    /// The reasoning effort Iris sends with every run of the session, as chosen with its
    /// model. `None` for a session Iris sends no level for; the gateway reports none itself.
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    pub status: String,
    pub pinned: bool,
    pub archived: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub message_count: u64,
    pub source: Option<String>,
    /// Where `title` comes from: `gateway` (the session has a title of its own), `preview`
    /// (cut from the first message because it has none) or `none` (nothing to show).
    #[serde(default = "default_title_origin")]
    pub title_origin: String,
    /// Who named the session on the gateway (`derived`, `llm` or `user`), when the gateway
    /// says so (the bridge plugin adds it); `None` otherwise.
    #[serde(default)]
    pub title_source: Option<String>,
}

fn default_title_origin() -> String {
    "gateway".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListPage {
    pub agent_id: String,
    pub sessions: Vec<NormalizedSession>,
    pub limit: u32,
    pub offset: u32,
    pub has_more: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentFetchError {
    pub host_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllSessionsResponse {
    pub sessions: Vec<NormalizedSession>,
    pub errors: Vec<AgentFetchError>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSessionRequest {
    pub title: Option<String>,
    pub source: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub cwd: Option<String>,
    pub system_prompt: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PatchSessionRequest {
    pub title: Option<String>,
    pub pinned: Option<bool>,
    pub archived: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillInfo {
    pub name: String,
    pub description: Option<String>,
    pub category: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProviderOption {
    pub slug: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub api_url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub is_current: bool,
    #[serde(default)]
    pub is_user_defined: bool,
    #[serde(default)]
    pub authenticated: Option<bool>,
    #[serde(default)]
    pub models: Vec<String>,
    #[serde(default)]
    pub featured_models: Vec<String>,
    #[serde(default)]
    pub capabilities: Option<Value>,
    /// How the provider signs in (`api_key`, `oauth_device_code`, ...), when the gateway says.
    #[serde(default)]
    pub auth_type: Option<String>,
    /// Name of the environment variable holding the provider's API key (a name, never a value).
    #[serde(default)]
    pub key_env: Option<String>,
    /// The gateway's own one-line setup hint for a provider that is not connected.
    #[serde(default)]
    pub warning: Option<String>,
    /// Model count reported by the gateway; may exceed `models.len()` when the list is capped.
    #[serde(default)]
    pub total_models: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelOptionsResponse {
    pub model: Option<String>,
    pub provider: Option<String>,
    pub providers: Vec<ModelProviderOption>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRecord {
    pub id: String,
    pub host_id: String,
    pub agent_id: String,
    pub agent_name: String,
    pub name: Option<String>,
    pub prompt: Option<String>,
    pub schedule_display: Option<String>,
    pub schedule: Option<Value>,
    pub timezone: Option<String>,
    pub enabled: bool,
    pub state: Option<String>,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub next_run_at: Option<String>,
    pub last_run_at: Option<String>,
    pub paused_reason: Option<String>,
    /// Outcome of the last finished run as the gateway records it (`ok`, `error`, …).
    #[serde(default)]
    pub last_status: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// A run of the job is in progress: the gateway lists a live claimed or running
    /// execution for it (`live_execution`). Never inferred from the schedule.
    #[serde(default)]
    pub running: bool,
    /// The conversation the job was created from (`origin.chat_id`). For chats on the
    /// gateway's own surfaces this is the creating session's id. Other origin fields (user,
    /// chat name) are not carried.
    #[serde(default)]
    pub origin_chat_id: Option<String>,
    #[serde(default)]
    pub origin_platform: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AllJobsResponse {
    pub jobs: Vec<JobRecord>,
    pub errors: Vec<AgentFetchError>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SseFrame {
    pub event: Option<String>,
    pub id: Option<String>,
    pub data: String,
    pub json: Option<Value>,
}

// --- Raw Hermes :8642 wire types ---

#[derive(Debug, Deserialize)]
struct RawHealth {
    status: Option<String>,
    version: Option<String>,
    gateway_state: Option<String>,
    readiness: Option<Value>,
    platforms: Option<Value>,
}

/// Platforms the gateway reports as failed, as `name: reason`, at most eight. Names and
/// reasons come from the gateway, so both are cut to a short single line.
pub fn platform_issues(platforms: Option<&Value>) -> Vec<String> {
    fn short(text: &str, limit: usize) -> String {
        let one_line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        if one_line.chars().count() <= limit {
            one_line
        } else {
            let cut: String = one_line.chars().take(limit).collect();
            format!("{}…", cut.trim_end())
        }
    }
    let Some(map) = platforms.and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut issues = Vec::new();
    for (name, entry) in map {
        let state = entry.get("state").and_then(Value::as_str).unwrap_or("");
        let failed = matches!(state.trim().to_ascii_lowercase().as_str(), "fatal" | "error" | "failed");
        if !failed {
            continue;
        }
        let reason = entry
            .get("error_message")
            .and_then(Value::as_str)
            .filter(|m| !m.trim().is_empty())
            .or_else(|| entry.get("error_code").and_then(Value::as_str))
            .unwrap_or("not connected");
        issues.push(format!("{}: {}", short(name, 40), short(reason, 140)));
        if issues.len() == 8 {
            break;
        }
    }
    issues
}

fn deserialize_bool_or_int<'de, D>(deserializer: D) -> Result<bool, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let val = Option::<Value>::deserialize(deserializer)?;
    Ok(match val {
        Some(Value::Bool(b)) => b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true"),
        _ => false,
    })
}

#[derive(Debug, Deserialize)]
struct RawSession {
    id: String,
    source: Option<String>,
    model: Option<String>,
    title: Option<String>,
    started_at: Option<f64>,
    last_active: Option<f64>,
    last_activity_at: Option<f64>,
    preview: Option<String>,
    #[serde(default)]
    message_count: u64,
    #[serde(default, deserialize_with = "deserialize_bool_or_int")]
    pinned: bool,
    #[serde(default, deserialize_with = "deserialize_bool_or_int")]
    archived: bool,
    cwd: Option<String>,
    git_branch: Option<String>,
    git_repo_root: Option<String>,
    billing_provider: Option<String>,
    #[serde(default)]
    title_source: Option<String>,
    parent_session_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawSessionList {
    #[serde(default)]
    data: Vec<RawSession>,
    #[serde(default)]
    limit: u32,
    #[serde(default)]
    offset: u32,
    #[serde(default)]
    has_more: bool,
}

#[derive(Debug, Deserialize)]
struct RawSessionEnvelope {
    session: RawSession,
}

#[derive(Deserialize)]
struct MessageFork {
    session: RawSession,
    through_message_id: u64,
    revision: String,
}

const FORK_REVISION: &str = "x-iris-fork-revision";

#[derive(Debug, Deserialize)]
struct RawSkillsList {
    #[serde(default)]
    data: Vec<RawSkill>,
}

#[derive(Debug, Deserialize)]
struct RawSkill {
    name: String,
    description: Option<String>,
    category: Option<String>,
}

#[derive(Debug, Deserialize)]
struct RawModelProvider {
    slug: String,
    name: String,
    #[serde(default)]
    api_url: Value,
    #[serde(default)]
    aliases: Value,
    #[serde(default)]
    is_current: bool,
    #[serde(default)]
    is_user_defined: bool,
    authenticated: Option<bool>,
    #[serde(default)]
    models: Vec<String>,
    #[serde(default)]
    featured_models: Vec<String>,
    capabilities: Option<Value>,
    auth_type: Option<String>,
    key_env: Option<String>,
    warning: Option<String>,
    total_models: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct RawModelOptions {
    model: Option<String>,
    provider: Option<String>,
    #[serde(default)]
    providers: Vec<RawModelProvider>,
}

#[derive(Debug, Deserialize)]
struct RawJobsResponse {
    #[serde(default)]
    jobs: Vec<RawJob>,
}

#[derive(Debug, Deserialize)]
struct RawJob {
    id: String,
    name: Option<String>,
    prompt: Option<String>,
    schedule_display: Option<String>,
    schedule: Option<Value>,
    timezone: Option<String>,
    #[serde(default)]
    enabled: bool,
    state: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    next_run_at: Option<String>,
    last_run_at: Option<String>,
    paused_reason: Option<String>,
    #[serde(default)]
    last_status: Option<String>,
    #[serde(default)]
    last_error: Option<String>,
    #[serde(default)]
    live_execution: Option<Value>,
    #[serde(default)]
    origin: Option<Value>,
}

impl RawJob {
    fn into_record(self, agent: &AgentConfig) -> JobRecord {
        let origin_field = |key: &str| {
            self.origin
                .as_ref()
                .and_then(|o| o.get(key))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let origin_chat_id = origin_field("chat_id");
        let origin_platform = origin_field("platform");
        let running = self.live_execution.as_ref().is_some_and(Value::is_object);
        JobRecord {
            id: self.id,
            host_id: agent.host_id.clone(),
            agent_id: agent.id.clone(),
            agent_name: agent.name.clone(),
            name: self.name,
            prompt: self.prompt,
            schedule_display: self.schedule_display,
            schedule: self.schedule,
            timezone: self.timezone,
            enabled: self.enabled,
            state: self.state,
            model: self.model,
            provider: self.provider,
            next_run_at: self.next_run_at,
            last_run_at: self.last_run_at,
            paused_reason: self.paused_reason,
            last_status: self.last_status,
            last_error: self.last_error,
            running,
            origin_chat_id,
            origin_platform,
        }
    }
}

pub struct GatewayClient {
    http: Client,
    stream_http: Client,
    secrets: Arc<dyn SecretStore>,
    /// Remembers the working folder a session was created with when a gateway does not
    /// echo or persist `cwd` on `POST /api/sessions`. Serialized under a mutex so disk
    /// writes never race. Real gateway or local `state.db` values always take precedence
    /// and prune the fallback entry.
    session_cwds: Mutex<BTreeMap<String, BTreeMap<String, String>>>,
    session_cwds_path: Option<PathBuf>,
    /// The model the user chose per session. A turn started through `/v1/runs` is served by
    /// the model the request names, so the choice is kept here, sent with every run of the
    /// session and shown on it.
    session_models: SessionModelStore,
}

impl GatewayClient {
    pub fn new(secrets: Arc<dyn SecretStore>) -> Self {
        Self::with_local_stores(secrets, None, None)
    }

    pub fn with_session_cwd_store(
        secrets: Arc<dyn SecretStore>,
        session_cwds_path: Option<PathBuf>,
    ) -> Self {
        Self::with_local_stores(secrets, session_cwds_path, None)
    }

    /// `session_cwds_path` and `session_models_path` name the files the folder fallback and
    /// the session model choices are kept in; without a path each lives in memory only.
    pub fn with_local_stores(
        secrets: Arc<dyn SecretStore>,
        session_cwds_path: Option<PathBuf>,
        session_models_path: Option<PathBuf>,
    ) -> Self {
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(20))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .expect("reqwest client builds");

        let stream_http = Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .expect("reqwest stream client builds");

        let initial_cwds = session_cwds_path
            .as_deref()
            .map(load_session_cwds)
            .unwrap_or_default();

        Self {
            http,
            stream_http,
            secrets,
            session_cwds: Mutex::new(initial_cwds),
            session_cwds_path,
            session_models: SessionModelStore::load(session_models_path),
        }
    }

    /// Normalizes a gateway session and lays the model chosen for it in Iris over the model
    /// the gateway reports, which is the model of the last turn, not the one the next turn
    /// will ask for, and the reasoning effort chosen with it. A session without a choice of
    /// its own takes over its parent's (a fork, or a session continued under a new id).
    fn finish_session(
        &self,
        raw: RawSession,
        agent: &AgentConfig,
        cfg: &IrisConfig,
        cwd_from_fallback: bool,
    ) -> NormalizedSession {
        let parent_id = raw.parent_session_id.clone().filter(|p| !p.trim().is_empty());
        let mut session = normalize_session(raw, agent, cfg, cwd_from_fallback);
        let choice = match parent_id {
            Some(parent) => self.session_models.inherit(&agent.id, &parent, &session.id),
            None => self.session_models.get(&agent.id, &session.id),
        };
        if let Some(choice) = choice {
            session.reasoning_effort = choice.reasoning_effort();
            session.model = Some(choice.model);
            // The gateway's provider is the one that billed the last turn, which need not be
            // the one that serves the chosen model, so it is never kept beside the choice.
            session.provider = choice.provider;
        }
        session
    }

    /// The model chosen for a session in Iris, if any.
    pub fn session_model_choice(
        &self,
        agent_id: &str,
        session_id: &str,
    ) -> Option<SessionModelChoice> {
        self.session_models.get(agent_id, session_id)
    }

    pub(crate) fn http_client(&self) -> &Client {
        &self.http
    }

    /// Normalize one raw session JSON object (from `native-http GET /api/sessions/{id}` or
    /// WS `session.list`) using the exact same project/cwd/model rules as `:8642`.
    pub(crate) fn normalize_native_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        raw_value: Value,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, _) = self.resolve_agent(cfg, agent_id)?;
        let mut raw: RawSession = serde_json::from_value(raw_value)?;
        let local_meta = read_local_session_metadata(host, agent);
        if let Some(meta) = local_meta.get(&raw.id) {
            apply_local_meta(&mut raw, meta);
        }
        let from_fallback = self.apply_cached_cwd(&agent.id, &mut raw);
        Ok(self.finish_session(raw, agent, cfg, from_fallback))
    }

    /// Normalize a batch of raw session JSON objects for one agent (from `native-http GET /api/sessions`).
    pub(crate) fn normalize_native_sessions(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        raw_values: Vec<Value>,
        prune_orphans: bool,
    ) -> Result<Vec<NormalizedSession>, GatewayError> {
        let (agent, host, _) = self.resolve_agent(cfg, agent_id)?;
        let raw_list: Vec<RawSession> = raw_values
            .into_iter()
            .filter_map(|v| serde_json::from_value::<RawSession>(v).ok())
            .collect();
        if prune_orphans {
            let live_ids: HashSet<&str> = raw_list.iter().map(|s| s.id.as_str()).collect();
            self.prune_orphan_session_cwds(&agent.id, &live_ids);
        }
        let local_meta = read_local_session_metadata(host, agent);
        Ok(raw_list
            .into_iter()
            .map(|mut s| {
                if let Some(meta) = local_meta.get(&s.id) {
                    apply_local_meta(&mut s, meta);
                }
                let from_fallback = self.apply_cached_cwd(&agent.id, &mut s);
                self.finish_session(s, agent, cfg, from_fallback)
            })
            .collect())
    }

    pub(crate) fn parse_model_options_value(raw_value: Value) -> Result<ModelOptionsResponse, GatewayError> {
        let raw: RawModelOptions = serde_json::from_value(raw_value)?;
        Ok(ModelOptionsResponse {
            model: raw.model,
            provider: raw.provider,
            providers: raw
                .providers
                .into_iter()
                .map(|p| ModelProviderOption {
                    slug: p.slug,
                    name: p.name,
                    api_url: p.api_url.as_str().and_then(|url| crate::custom_endpoints::validate_url(url).ok()),
                    aliases: p.aliases.as_array().into_iter().flatten().filter_map(Value::as_str)
                        .filter(|alias| crate::custom_endpoints::valid_identity(alias))
                        .map(str::to_string).collect(),
                    is_current: p.is_current,
                    is_user_defined: p.is_user_defined,
                    authenticated: p.authenticated,
                    models: p.models,
                    featured_models: p.featured_models,
                    capabilities: p.capabilities,
                    auth_type: p.auth_type,
                    key_env: p.key_env,
                    warning: p.warning,
                    total_models: p.total_models,
                })
                .collect(),
        })
    }

    pub(crate) fn normalize_jobs_value(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        raw_value: Value,
    ) -> Result<Vec<JobRecord>, GatewayError> {
        let (agent, _, _) = self.resolve_agent(cfg, agent_id)?;
        let raw_jobs: Vec<RawJob> = if raw_value.is_array() {
            serde_json::from_value(raw_value)?
        } else {
            serde_json::from_value::<RawJobsResponse>(raw_value)?.jobs
        };
        Ok(raw_jobs.into_iter().map(|j| j.into_record(agent)).collect())
    }

    pub(crate) fn forget_session_stores(&self, agent_id: &str, session_id: &str) {
        self.forget_session_cwd(agent_id, session_id);
        self.session_models.forget(agent_id, session_id);
    }

    pub(crate) fn copy_session_model_choice(&self, agent_id: &str, from_id: &str, to_id: &str) {
        self.session_models.inherit(agent_id, from_id, to_id);
    }

    pub(crate) fn remember_session_cwd_for_native(&self, agent_id: &str, session_id: &str, cwd: &str) {
        self.remember_session_cwd(agent_id, session_id, cwd);
    }

    fn persist_session_cwds_locked(
        &self,
        map: &BTreeMap<String, BTreeMap<String, String>>,
    ) {
        if let Some(path) = self.session_cwds_path.as_deref() {
            let _ = save_session_cwds(path, map);
        }
    }

    fn remember_session_cwd(&self, agent_id: &str, session_id: &str, cwd: &str) {
        let trimmed = cwd.trim();
        if trimmed.is_empty() || session_id.trim().is_empty() {
            return;
        }
        if let Ok(mut guard) = self.session_cwds.lock() {
            let entry = guard.entry(agent_id.to_string()).or_default();
            if entry.get(session_id).map(String::as_str) != Some(trimmed) {
                entry.insert(session_id.to_string(), trimmed.to_string());
                self.persist_session_cwds_locked(&guard);
            }
        }
    }

    fn cached_session_cwd(&self, agent_id: &str, session_id: &str) -> Option<String> {
        self.session_cwds
            .lock()
            .ok()
            .and_then(|guard| guard.get(agent_id).and_then(|m| m.get(session_id)).cloned())
    }

    fn forget_session_cwd(&self, agent_id: &str, session_id: &str) {
        if let Ok(mut guard) = self.session_cwds.lock() {
            let removed = guard
                .get_mut(agent_id)
                .map(|m| m.remove(session_id).is_some())
                .unwrap_or(false);
            if removed {
                if guard.get(agent_id).is_some_and(BTreeMap::is_empty) {
                    guard.remove(agent_id);
                }
                self.persist_session_cwds_locked(&guard);
            }
        }
    }

    fn prune_orphan_session_cwds(&self, agent_id: &str, live_ids: &HashSet<&str>) {
        if let Ok(mut guard) = self.session_cwds.lock() {
            let Some(agent_map) = guard.get_mut(agent_id) else {
                return;
            };
            let before = agent_map.len();
            agent_map.retain(|sid, _| live_ids.contains(sid.as_str()));
            if agent_map.len() != before {
                if agent_map.is_empty() {
                    guard.remove(agent_id);
                }
                self.persist_session_cwds_locked(&guard);
            }
        }
    }

    /// Applies a cached local folder fallback when neither the gateway nor local `state.db`
    /// recorded a `cwd` or `git_repo_root`. Returns `true` if the fallback was applied.
    fn apply_cached_cwd(&self, agent_id: &str, raw: &mut RawSession) -> bool {
        let has_cwd = raw
            .cwd
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let has_repo = raw
            .git_repo_root
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        if has_cwd || has_repo {
            // Once the gateway or local state.db records a real folder, drop the fallback entry.
            self.forget_session_cwd(agent_id, &raw.id);
            false
        } else if let Some(cached) = self.cached_session_cwd(agent_id, &raw.id) {
            raw.cwd = Some(cached);
            true
        } else {
            false
        }
    }

    pub fn secret_store(&self) -> &Arc<dyn SecretStore> {
        &self.secrets
    }

    fn resolve_token(&self, host: &HostConfig) -> Result<String, GatewayError> {
        self.secrets
            .get_secret(&host.secret_ref)?
            .ok_or_else(|| GatewayError::MissingSecret {
                host_id: host.id.clone(),
                secret_ref: host.secret_ref.clone(),
            })
    }

    fn resolve_agent<'a>(
        &self,
        cfg: &'a IrisConfig,
        agent_id: &str,
    ) -> Result<(&'a AgentConfig, &'a HostConfig, String), GatewayError> {
        let (agent, host) = cfg
            .host_for_agent(agent_id)
            .ok_or_else(|| GatewayError::UnknownAgent(agent_id.to_string()))?;
        let base_url = cfg
            .agent_base_url(agent_id)
            .ok_or_else(|| GatewayError::UnknownAgent(agent_id.to_string()))?;
        Ok((agent, host, base_url))
    }

    fn authed_request(
        &self,
        client: &Client,
        method: Method,
        url: &str,
        host: &HostConfig,
    ) -> Result<RequestBuilder, GatewayError> {
        let token = self.resolve_token(host)?;
        Ok(client
            .request(method, url)
            .header(AUTHORIZATION, format!("Bearer {token}")))
    }

    async fn send_json<T: serde::de::DeserializeOwned>(
        req: RequestBuilder,
    ) -> Result<T, GatewayError> {
        Self::read_json(req.send().await?).await
    }

    async fn read_json<T: serde::de::DeserializeOwned>(
        resp: reqwest::Response,
    ) -> Result<T, GatewayError> {
        let status = resp.status();
        let bytes = resp.bytes().await?;
        if !status.is_success() {
            let message = extract_error_message(&bytes, status);
            return Err(GatewayError::Api {
                status: status.as_u16(),
                message,
            });
        }
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub async fn host_health(&self, cfg: &IrisConfig, host_id: &str) -> HostHealthStatus {
        let Some(host) = cfg.hosts.iter().find(|h| h.id == host_id) else {
            return HostHealthStatus {
                host_id: host_id.to_string(),
                name: host_id.to_string(),
                base_url: String::new(),
                online: false,
                status: "unknown".to_string(),
                version: None,
                gateway_state: None,
                active_runs: 0,
                latency_ms: 0,
                has_secret: false,
                error: Some(format!("unknown host id '{host_id}'")),
                issues: Vec::new(),
            };
        };

        let base = host.base_url.trim_end_matches('/');
        let has_secret = self.secrets.has_secret(&host.secret_ref).unwrap_or(false);
        let started = Instant::now();

        // Try /health/detailed when a bearer token is configured; fall back to unauthenticated /health.
        let (url, token_opt) = if has_secret {
            (
                format!("{base}/health/detailed"),
                self.secrets.get_secret(&host.secret_ref).ok().flatten(),
            )
        } else {
            (format!("{base}/health"), None)
        };

        let mut req = self.http.get(&url);
        if let Some(tok) = &token_opt {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }

        match req.send().await {
            Ok(resp) => {
                let status_code = resp.status();
                let latency_ms = started.elapsed().as_millis() as u64;
                if status_code.is_success() {
                    let parsed: Result<RawHealth, _> = resp.json().await;
                    match parsed {
                        Ok(h) => {
                            let active_runs = h
                                .readiness
                                .as_ref()
                                .and_then(|r| r.pointer("/checks/background_queues/active_api_runs"))
                                .and_then(Value::as_u64)
                                .unwrap_or(0);
                            HostHealthStatus {
                                host_id: host.id.clone(),
                                name: host.name.clone(),
                                base_url: host.base_url.clone(),
                                online: true,
                                status: h.status.unwrap_or_else(|| "ok".to_string()),
                                version: h.version,
                                gateway_state: h.gateway_state,
                                active_runs,
                                latency_ms,
                                has_secret,
                                error: None,
                                issues: platform_issues(h.platforms.as_ref()),
                            }
                        }
                        Err(err) => HostHealthStatus {
                            host_id: host.id.clone(),
                            name: host.name.clone(),
                            base_url: host.base_url.clone(),
                            online: true,
                            status: "degraded".to_string(),
                            version: None,
                            gateway_state: None,
                            active_runs: 0,
                            latency_ms,
                            has_secret,
                            error: Some(format!("malformed health payload: {err}")),
                            issues: Vec::new(),
                        },
                    }
                } else {
                    let body = resp.bytes().await.unwrap_or_default();
                    let msg = extract_error_message(&body, status_code);
                    HostHealthStatus {
                        host_id: host.id.clone(),
                        name: host.name.clone(),
                        base_url: host.base_url.clone(),
                        online: status_code == StatusCode::UNAUTHORIZED,
                        status: if status_code == StatusCode::UNAUTHORIZED {
                            "auth_error".to_string()
                        } else {
                            "error".to_string()
                        },
                        version: None,
                        gateway_state: None,
                        active_runs: 0,
                        latency_ms,
                        has_secret,
                        error: Some(format!("HTTP {}: {msg}", status_code.as_u16())),
                        issues: Vec::new(),
                    }
                }
            }
            Err(err) => HostHealthStatus {
                host_id: host.id.clone(),
                name: host.name.clone(),
                base_url: host.base_url.clone(),
                online: false,
                status: "offline".to_string(),
                version: None,
                gateway_state: None,
                active_runs: 0,
                latency_ms: started.elapsed().as_millis() as u64,
                has_secret,
                error: Some(err.to_string()),
                issues: Vec::new(),
            },
        }
    }

    pub async fn all_hosts_health(&self, cfg: &IrisConfig) -> Vec<HostHealthStatus> {
        let futs = cfg
            .hosts
            .iter()
            .map(|h| self.host_health(cfg, &h.id));
        join_all(futs).await
    }

    pub async fn list_sessions(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        query: &SessionListQuery,
    ) -> Result<SessionListPage, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions");
        let mut req = self.authed_request(&self.http, Method::GET, &url, host)?;

        let mut params: Vec<(&str, String)> = Vec::new();
        if let Some(limit) = query.limit {
            params.push(("limit", limit.to_string()));
        }
        if let Some(offset) = query.offset {
            params.push(("offset", offset.to_string()));
        }
        if let Some(source) = &query.source {
            params.push(("source", source.clone()));
        }
        if let Some(title) = &query.title {
            params.push(("title", title.clone()));
        }
        if let Some(include_hidden) = query.include_hidden {
            params.push(("include_hidden", include_hidden.to_string()));
        }
        if let Some(include_children) = query.include_children {
            params.push(("include_children", include_children.to_string()));
        }
        if !params.is_empty() {
            req = req.query(&params);
        }

        let raw: RawSessionList = Self::send_json(req).await?;
        let is_full_unfiltered = query.offset.unwrap_or(0) == 0
            && !raw.has_more
            && query.source.is_none()
            && query.title.is_none()
            && query.include_hidden != Some(false);
        if is_full_unfiltered {
            let live_ids: HashSet<&str> = raw.data.iter().map(|s| s.id.as_str()).collect();
            self.prune_orphan_session_cwds(&agent.id, &live_ids);
        }
        let local_meta = read_local_session_metadata(host, agent);
        let sessions = raw
            .data
            .into_iter()
            .map(|mut s| {
                if let Some(meta) = local_meta.get(&s.id) {
                    apply_local_meta(&mut s, meta);
                }
                let from_fallback = self.apply_cached_cwd(&agent.id, &mut s);
                self.finish_session(s, agent, cfg, from_fallback)
            })
            .collect();

        Ok(SessionListPage {
            agent_id: agent.id.clone(),
            sessions,
            limit: raw.limit,
            offset: raw.offset,
            has_more: raw.has_more,
        })
    }

    pub async fn list_all_sessions(
        &self,
        cfg: &IrisConfig,
        query: &SessionListQuery,
    ) -> AllSessionsResponse {
        let futs = cfg.agents.iter().map(|agent| {
            let agent_id = agent.id.clone();
            let host_id = agent.host_id.clone();
            let agent_name = agent.name.clone();
            async move {
                match self.list_sessions(cfg, &agent_id, query).await {
                    Ok(page) => Ok(page.sessions),
                    Err(err) => Err(AgentFetchError {
                        host_id,
                        agent_id,
                        agent_name,
                        message: err.to_string(),
                    }),
                }
            }
        });

        let results = join_all(futs).await;
        let mut sessions = Vec::new();
        let mut errors = Vec::new();
        for res in results {
            match res {
                Ok(mut list) => sessions.append(&mut list),
                Err(err) => errors.push(err),
            }
        }
        AllSessionsResponse { sessions, errors }
    }

    pub async fn create_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        body: &CreateSessionRequest,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions");
        let mut payload = serde_json::Map::new();
        if let Some(title) = &body.title {
            payload.insert("title".to_string(), Value::String(title.clone()));
        }
        if let Some(source) = &body.source {
            payload.insert("source".to_string(), Value::String(source.clone()));
        }
        if let Some(model) = &body.model {
            payload.insert("model".to_string(), Value::String(model.clone()));
        }
        if let Some(provider) = &body.provider {
            payload.insert("provider".to_string(), Value::String(provider.clone()));
        }
        let effective_cwd = resolve_create_session_cwd(body.cwd.as_deref(), agent);
        if let Some(cwd) = &effective_cwd {
            payload.insert("cwd".to_string(), Value::String(cwd.clone()));
        }
        if let Some(sp) = &body.system_prompt {
            payload.insert("system_prompt".to_string(), Value::String(sp.clone()));
        }

        let req = self
            .authed_request(&self.http, Method::POST, &url, host)?
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);
        let mut env: RawSessionEnvelope = Self::send_json(req).await?;
        let mut from_fallback = false;
        if let Some(cwd) = effective_cwd {
            // Always remember the requested folder locally until a subsequent list/get confirms
            // the gateway actually persisted it (apply_cached_cwd prunes the cache once confirmed).
            self.remember_session_cwd(&agent.id, &env.session.id, &cwd);
            if env
                .session
                .cwd
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .is_empty()
            {
                env.session.cwd = Some(cwd);
                from_fallback = true;
            }
        }
        // A starting model is the session's first model choice.
        if let Some(choice) = body
            .model
            .as_deref()
            .and_then(|model| SessionModelChoice::new(model, body.provider.as_deref(), None))
        {
            self.session_models
                .remember(&agent.id, &env.session.id, choice);
        }
        Ok(self.finish_session(env.session, agent, cfg, from_fallback))
    }

    pub async fn get_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}");
        let req = self.authed_request(&self.http, Method::GET, &url, host)?;
        let env: RawSessionEnvelope = Self::send_json(req).await?;
        let mut raw = env.session;
        if let Some(meta) = read_local_session_metadata_for_id(host, agent, &raw.id) {
            apply_local_meta(&mut raw, &meta);
        }
        let from_fallback = self.apply_cached_cwd(&agent.id, &mut raw);
        Ok(self.finish_session(raw, agent, cfg, from_fallback))
    }

    pub async fn patch_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
        patch: &PatchSessionRequest,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}");
        let mut payload = serde_json::Map::new();
        if let Some(title) = &patch.title {
            payload.insert("title".to_string(), Value::String(title.clone()));
        }
        if let Some(pinned) = patch.pinned {
            payload.insert("pinned".to_string(), Value::Bool(pinned));
        }
        if let Some(archived) = patch.archived {
            payload.insert("archived".to_string(), Value::Bool(archived));
        }
        let req = self
            .authed_request(&self.http, Method::PATCH, &url, host)?
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);
        let env: RawSessionEnvelope = Self::send_json(req).await?;
        let mut raw = env.session;
        if let Some(meta) = read_local_session_metadata_for_id(host, agent, &raw.id) {
            apply_local_meta(&mut raw, &meta);
        }
        let from_fallback = self.apply_cached_cwd(&agent.id, &mut raw);
        Ok(self.finish_session(raw, agent, cfg, from_fallback))
    }

    pub async fn delete_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
    ) -> Result<(), GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}");
        let req = self.authed_request(&self.http, Method::DELETE, &url, host)?;
        let resp = req.send().await?;
        let status = resp.status();
        if !status.is_success() {
            let bytes = resp.bytes().await.unwrap_or_default();
            return Err(GatewayError::Api {
                status: status.as_u16(),
                message: extract_error_message(&bytes, status),
            });
        }
        self.forget_session_cwd(agent_id, session_id);
        self.session_models.forget(agent_id, session_id);
        Ok(())
    }

    pub async fn fork_session(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}/fork");
        let req = self
            .authed_request(&self.http, Method::POST, &url, host)?
            .header(CONTENT_TYPE, "application/json")
            .json(&serde_json::json!({}));
        let env: RawSessionEnvelope = Self::send_json(req).await?;
        Ok(self.finish_fork(env.session, agent, cfg, session_id))
    }

    pub async fn fork_through_message(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
        message_id: u64,
        revision: &str,
        request_id: &str,
    ) -> Result<NormalizedSession, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        if session_id.is_empty()
            || matches!(session_id, "." | "..")
            || session_id.contains(['/', '\\', '?', '#', '%'])
            || session_id.chars().any(char::is_control)
            || !(1..(1 << 53)).contains(&message_id)
            || revision.len() != 64
            || request_id.len() != 32
            || !revision.bytes().chain(request_id.bytes()).all(|b| b.is_ascii_hexdigit())
        {
            return Err(GatewayError::Http("Invalid saved message boundary.".into()));
        }
        let url = format!("{base_url}/api/iris/sessions/{session_id}/fork-through");
        let req = self.authed_request(&self.http, Method::POST, &url, host)?
            .json(&serde_json::json!({
                "message_id": message_id, "revision": revision, "request_id": request_id
            }));
        let reply: MessageFork = match Self::send_json(req).await {
            Err(GatewayError::Api { status: 404 | 405, .. }) => {
                return Err(GatewayError::Http(
                    "Fork from here is unavailable on this gateway. Use /fork for the entire chat.".into(),
                ));
            }
            result => result?,
        };
        if reply.through_message_id != message_id
            || reply.revision != revision
            || reply.session.parent_session_id.as_deref() != Some(session_id)
            || reply.session.source.as_deref() != Some("api_server")
            || reply.session.id == session_id
            || reply.session.id.trim().is_empty()
            || reply.session.message_count == 0
        {
            return Err(GatewayError::Http("Could not verify the forked conversation.".into()));
        }
        Ok(self.finish_fork(reply.session, agent, cfg, session_id))
    }

    fn finish_fork(
        &self,
        mut session: RawSession,
        agent: &AgentConfig,
        cfg: &IrisConfig,
        session_id: &str,
    ) -> NormalizedSession {
        let has_cwd = session
            .cwd
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let has_repo = session
            .git_repo_root
            .as_deref()
            .map(str::trim)
            .is_some_and(|s| !s.is_empty());
        let mut from_fallback = false;
        if !has_cwd && !has_repo {
            if let Some(parent_cwd) = self.cached_session_cwd(&agent.id, session_id) {
                self.remember_session_cwd(&agent.id, &session.id, &parent_cwd);
                session.cwd = Some(parent_cwd);
                from_fallback = true;
            }
        }
        // The gateway copies the transcript to the fork but not the model choice.
        self.session_models
            .inherit(&agent.id, session_id, &session.id);
        self.finish_session(session, agent, cfg, from_fallback)
    }

    pub async fn get_session_messages(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
        limit: Option<u32>,
        offset: Option<u32>,
        before_cursor: Option<&str>,
    ) -> Result<Value, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}/messages");
        let mut req = self.authed_request(&self.http, Method::GET, &url, host)?;
        let mut params: Vec<(&str, String)> = vec![
            ("order", "latest".to_string()),
            ("include_compacted", "true".to_string()),
        ];
        if let Some(l) = limit {
            params.push(("limit", l.to_string()));
        }
        if let Some(cursor) = before_cursor.map(str::trim).filter(|c| !c.is_empty()) {
            params.push(("before_cursor", cursor.to_string()));
        } else if let Some(o) = offset {
            if o > 0 {
                params.push(("offset", o.to_string()));
            }
        }
        req = req.query(&params).header(FORK_REVISION, "1");
        let response = req.send().await?;
        let revision = response.headers().get(FORK_REVISION).cloned();
        let mut page: Value = Self::read_json(response).await?;
        if let Some(obj) = page.as_object_mut() {
            obj.remove("forkRevision");
            if let Some(value) = revision.as_ref().and_then(|v| v.to_str().ok()) {
                obj.insert("forkRevision".into(), Value::String(value.into()));
            }
        }
        Ok(page)
    }

    pub async fn list_skills(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Result<Vec<SkillInfo>, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/v1/skills");
        let req = self.authed_request(&self.http, Method::GET, &url, host)?;
        let raw: RawSkillsList = Self::send_json(req).await?;
        Ok(raw
            .data
            .into_iter()
            .map(|s| SkillInfo {
                name: s.name,
                description: s.description,
                category: s.category,
            })
            .collect())
    }

    pub async fn get_model_options(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Result<ModelOptionsResponse, GatewayError> {
        self.get_model_options_with(cfg, agent_id, false).await
    }

    /// `refresh` asks the gateway to re-probe every provider catalog instead of answering from
    /// its cache; that can take much longer, so it gets its own timeout.
    pub async fn get_model_options_with(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        refresh: bool,
    ) -> Result<ModelOptionsResponse, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = if refresh {
            format!("{base_url}/api/model/options?refresh=true")
        } else {
            format!("{base_url}/api/model/options")
        };
        let mut req = self.authed_request(&self.http, Method::GET, &url, host)?;
        if refresh {
            req = req.timeout(Duration::from_secs(90));
        }
        Self::parse_model_options_value(Self::send_json(req).await?)
    }

    /// One JSON call against an agent's base URL, for optional gateway extensions whose payloads
    /// are normalized by their own module. The bearer token is attached here and never returned.
    pub(crate) async fn agent_json(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}{path}");
        let mut req = self.authed_request(&self.http, method, &url, host)?;
        if let Some(payload) = body {
            req = req
                .header(CONTENT_TYPE, "application/json")
                .json(payload);
        }
        Self::send_json(req).await
    }

    /// Configuration requests must not follow redirects to another destination.
    pub(crate) async fn custom_endpoints_json(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        body: &Value,
    ) -> Result<Value, GatewayError> {
        static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        let client = CLIENT.get_or_init(|| Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(20))
            .build().expect("endpoint client builds"));
        let (_, host, base) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base}/api/iris/model/custom-endpoints");
        let req = self.authed_request(client, Method::POST, &url, host)?.json(body);
        Self::send_json(req).await
    }

    /// One GET against a host's own base URL (no profile prefix), for optional gateway extensions
    /// that need the error body as well as the status. Returns the HTTP status and the JSON body
    /// (`Null` when the body is not JSON). The bearer token is attached here and never returned.
    pub(crate) async fn host_get_raw(
        &self,
        cfg: &IrisConfig,
        host_id: &str,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<(u16, Value), GatewayError> {
        let host = cfg
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .ok_or_else(|| GatewayError::UnknownHost(host_id.to_string()))?;
        let url = format!("{}{path}", host.base_url.trim_end_matches('/'));
        let resp = self
            .authed_request(&self.http, Method::GET, &url, host)?
            .query(query)
            .send()
            .await?;
        let status = resp.status().as_u16();
        let bytes = resp.bytes().await?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// One call against an agent's base URL (profile prefix included), for optional gateway
    /// extensions that need the error body as well as the status. Returns the HTTP status and the
    /// JSON body (`Null` when the body is not JSON). The bearer token is attached here and never
    /// returned.
    pub(crate) async fn agent_call_raw(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<(u16, Value), GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}{path}");
        let resp = self
            .authed_request(&self.http, method, &url, host)?
            .query(query)
            .send()
            .await?;
        let status = resp.status().as_u16();
        let bytes = resp.bytes().await?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// One byte range of a file on a host, from a bridge route that answers ranges.
    pub(crate) async fn host_range(
        &self,
        host: &HostConfig,
        base: &str,
        route: &str,
        query: &[(&str, String)],
        range: String,
    ) -> Result<reqwest::Response, GatewayError> {
        // No redirects or whole-transfer deadline. Bound idle reads even on long seeks.
        static CLIENT: std::sync::OnceLock<Client> = std::sync::OnceLock::new();
        let client = CLIENT.get_or_init(|| {
            Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .read_timeout(Duration::from_secs(20))
                .build()
                .expect("media client builds")
        });
        let url = format!("{base}{route}");
        Ok(self.authed_request(client, Method::GET, &url, host)?
            .query(query)
            .header("Range", range)
            .header("Accept-Encoding", "identity")
            .send().await?)
    }

    /// Download raw bytes from an agent's base URL, enforcing a strict maximum byte cap so a
    /// large response cannot exhaust memory. Returns `(status, content_type, body_bytes)`.
    ///
    /// The transfer as a whole has no deadline, so 25 MB over a slow link arrives; a host that
    /// sends nothing for `IDLE` ends it.
    pub(crate) async fn agent_get_bytes(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        path: &str,
        query: &[(&str, &str)],
        max_bytes: usize,
    ) -> Result<(u16, Option<String>, Vec<u8>), GatewayError> {
        const IDLE: Duration = Duration::from_secs(20);
        let stalled = |_| GatewayError::Http("the gateway stopped answering".to_string());
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}{path}");
        let request = self
            .authed_request(&self.stream_http, Method::GET, &url, host)?
            .query(query)
            .send();
        let mut resp = tokio::time::timeout(IDLE, request).await.map_err(stalled)??;
        let status = resp.status().as_u16();
        let content_type = resp
            .headers()
            .get(CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(';').next().unwrap_or(s).trim().to_string());
        if let Some(len) = resp.content_length() {
            if len as usize > max_bytes {
                return Err(GatewayError::Api {
                    status: 413,
                    message: format!("Response exceeds {max_bytes} byte limit"),
                });
            }
        }
        let mut out = Vec::new();
        while let Some(chunk) = tokio::time::timeout(IDLE, resp.chunk()).await.map_err(stalled)?? {
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err(GatewayError::Api {
                    status: 413,
                    message: format!("Response exceeds {max_bytes} byte limit"),
                });
            }
            out.extend_from_slice(&chunk);
        }
        Ok((status, content_type, out))
    }

    /// Send a streamed body to an agent's base URL with `PUT`. The body goes out with chunked
    /// transfer encoding, so a large file is never held in memory, and there is no overall
    /// timeout: the caller reports progress and may drop the future to cancel.
    pub(crate) async fn agent_upload(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        path: &str,
        query: &[(&str, &str)],
        body: reqwest::Body,
    ) -> Result<(u16, Value), GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}{path}");
        let resp = self
            .authed_request(&self.stream_http, Method::PUT, &url, host)?
            .query(query)
            .header(CONTENT_TYPE, "application/octet-stream")
            .body(body)
            .send()
            .await?;
        let status = resp.status().as_u16();
        let bytes = resp.bytes().await?;
        Ok((status, serde_json::from_slice(&bytes).unwrap_or(Value::Null)))
    }

    /// Keeps a model choice for a session without telling the gateway over HTTP: a session
    /// run over the session connection is given its model there (`session_link`).
    pub fn remember_session_model(&self, agent_id: &str, session_id: &str, body: &Value) {
        if let Some(choice) = SessionModelChoice::from_request_body(body) {
            self.session_models.remember(agent_id, session_id, choice);
        }
    }

    pub async fn set_session_model(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        session_id: &str,
        body: &Value,
    ) -> Result<Value, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/sessions/{session_id}/model");
        let req = self
            .authed_request(&self.http, Method::POST, &url, host)?
            .header(CONTENT_TYPE, "application/json")
            .json(body);
        let ack: Value = Self::send_json(req).await?;
        // The gateway has accepted the model. Runs do not read that record, so the choice is
        // kept here and sent with each of them (`start_run`).
        if let Some(choice) = SessionModelChoice::from_request_body(body) {
            self.session_models.remember(&agent.id, session_id, choice);
        }
        Ok(ack)
    }

    pub async fn list_jobs(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Result<Vec<JobRecord>, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/jobs");
        let req = self.authed_request(&self.http, Method::GET, &url, host)?;
        let raw: RawJobsResponse = Self::send_json(req).await?;
        Ok(raw.jobs.into_iter().map(|j| j.into_record(agent)).collect())
    }

    pub async fn list_all_jobs(&self, cfg: &IrisConfig) -> AllJobsResponse {
        let futs = cfg.agents.iter().map(|agent| {
            let agent_id = agent.id.clone();
            let host_id = agent.host_id.clone();
            let agent_name = agent.name.clone();
            async move {
                match self.list_jobs(cfg, &agent_id).await {
                    Ok(list) => Ok(list),
                    Err(err) => Err(AgentFetchError {
                        host_id,
                        agent_id,
                        agent_name,
                        message: err.to_string(),
                    }),
                }
            }
        });

        let results = join_all(futs).await;
        let mut jobs = Vec::new();
        let mut errors = Vec::new();
        for res in results {
            match res {
                Ok(mut list) => jobs.append(&mut list),
                Err(err) => errors.push(err),
            }
        }
        AllJobsResponse { jobs, errors }
    }

    pub async fn job_action(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        method: Method,
        job_id: Option<&str>,
        action: Option<&str>,
        body: Option<&Value>,
    ) -> Result<Value, GatewayError> {
        let job_path =
            crate::native_gateway::job_path(job_id, action).map_err(GatewayError::Http)?;
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/jobs{job_path}");
        let mut req = self.authed_request(&self.http, method, &url, host)?;
        if let Some(payload) = body {
            req = req
                .header(CONTENT_TYPE, "application/json")
                .json(payload);
        }
        Self::send_json(req).await
    }

    // --- Durable Runs (/v1/runs) & SSE ---

    pub async fn start_run(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        body: &Value,
        idempotency_key: Option<&str>,
    ) -> Result<Value, GatewayError> {
        let (agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/v1/runs");
        // A run is served by the model its request names, and by the agent's default model
        // when it names none, whatever was chosen for the session earlier.
        let body = self.session_models.apply_to_run_body(&agent.id, body);
        // Admission on a busy gateway with serialized session writes + media staging can take
        // well over 20s; use a generous per-request timeout so we never strand an admitted run.
        let mut req = self
            .authed_request(&self.stream_http, Method::POST, &url, host)?
            .timeout(Duration::from_secs(180))
            .header(CONTENT_TYPE, "application/json");
        if let Some(key) = idempotency_key.filter(|k| !k.trim().is_empty()) {
            req = req.header("Idempotency-Key", key.trim());
        }
        Self::send_json(req.json(body.as_ref())).await
    }

    pub async fn get_run(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        run_id: &str,
    ) -> Result<Value, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/v1/runs/{run_id}");
        let req = self.authed_request(&self.http, Method::GET, &url, host)?;
        Self::send_json(req).await
    }

    pub async fn control_run(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        run_id: &str,
        action: &str,
        body: &Value,
    ) -> Result<Value, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/v1/runs/{run_id}/{action}");
        let req = self
            .authed_request(&self.stream_http, Method::POST, &url, host)?
            .timeout(Duration::from_secs(45))
            .header(CONTENT_TYPE, "application/json")
            .json(body);
        Self::send_json(req).await
    }

    pub(crate) async fn list_agent_pending_approvals(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Vec<GatewayPendingApproval> {
        let Ok((agent, host, base_url)) = self.resolve_agent(cfg, agent_id) else {
            return Vec::new();
        };
        let host_id = agent.host_id.clone();
        let url = format!("{base_url}/api/iris/approvals");
        let Ok(req) = self.authed_request(&self.http, Method::GET, &url, host) else {
            return Vec::new();
        };
        let Ok(env) = Self::send_json::<RawApprovalsEnvelope>(
            req.timeout(Duration::from_secs(4)),
        )
        .await
        else {
            return Vec::new();
        };
        env.approvals
            .into_iter()
            .map(|item| GatewayPendingApproval {
                agent_id: agent_id.to_string(),
                host_id: host_id.clone(),
                session_id: item.session_id,
                run_id: item.run_id,
                request_id: item.request_id,
                execution_generation: item.execution_generation,
                tool: item.tool,
                command: item.command,
                description: item.description,
                reason: item.reason,
                choices: if item.choices.is_empty() {
                    vec!["once".to_string(), "session".to_string(), "deny".to_string()]
                } else {
                    item.choices
                },
                timeout_seconds: item.timeout_s.filter(|s| s.is_finite() && *s > 0.0),
            })
            .collect()
    }

    pub async fn list_pending_approvals(&self, cfg: &IrisConfig) -> Vec<GatewayPendingApproval> {
        let futs = cfg.agents.iter().map(|agent| {
            let agent_id = agent.id.clone();
            let host_id = agent.host_id.clone();
            async move {
                let Ok((_a, host, base_url)) = self.resolve_agent(cfg, &agent_id) else {
                    return Vec::new();
                };
                let url = format!("{base_url}/api/iris/approvals");
                let Ok(req) = self.authed_request(&self.http, Method::GET, &url, host) else {
                    return Vec::new();
                };
                let Ok(env) = Self::send_json::<RawApprovalsEnvelope>(
                    req.timeout(Duration::from_secs(4)),
                )
                .await
                else {
                    return Vec::new();
                };
                env.approvals
                    .into_iter()
                    .map(|item| GatewayPendingApproval {
                        agent_id: agent_id.clone(),
                        host_id: host_id.clone(),
                        session_id: item.session_id,
                        run_id: item.run_id,
                        request_id: item.request_id,
                        execution_generation: item.execution_generation,
                        tool: item.tool,
                        command: item.command,
                        description: item.description,
                        reason: item.reason,
                        choices: if item.choices.is_empty() {
                            vec!["once".to_string(), "session".to_string(), "deny".to_string()]
                        } else {
                            item.choices
                        },
                        timeout_seconds: item.timeout_s.filter(|s| s.is_finite() && *s > 0.0),
                    })
                    .collect()
            }
        });

        join_all(futs).await.into_iter().flatten().collect()
    }

    pub async fn respond_pending_approval(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        body: &RespondPendingApprovalRequest,
    ) -> Result<Value, GatewayError> {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/api/iris/approvals/respond");
        let payload = serde_json::json!({
            "session_id": body.session_id,
            "request_id": body.request_id,
            "execution_generation": body.execution_generation,
            "choice": body.choice,
        });
        let req = self
            .authed_request(&self.stream_http, Method::POST, &url, host)?
            .timeout(Duration::from_secs(45))
            .header(CONTENT_TYPE, "application/json")
            .json(&payload);
        Self::send_json(req).await
    }

    /// Streams SSE frames from `GET /v1/runs/{run_id}/events` until the server closes the stream
    /// or `on_event` returns `false` to stop early. Pass `last_event_id` to replay missed frames
    /// from the gateway's run backlog after a reconnect.
    pub async fn stream_run_events<F>(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
        run_id: &str,
        last_event_id: Option<&str>,
        mut on_event: F,
    ) -> Result<(), GatewayError>
    where
        F: FnMut(SseFrame) -> bool,
    {
        let (_agent, host, base_url) = self.resolve_agent(cfg, agent_id)?;
        let url = format!("{base_url}/v1/runs/{run_id}/events");
        let mut req = self
            .authed_request(&self.stream_http, Method::GET, &url, host)?
            .header(ACCEPT, "text/event-stream");
        if let Some(last_id) = last_event_id.filter(|s| !s.trim().is_empty()) {
            req = req.header("Last-Event-ID", last_id.trim());
        }

        let resp = req.send().await?;
        let status = resp.status();
        if !status.is_success() {
            let bytes = read_error_body(resp, ERROR_BODY_DEADLINE).await;
            return Err(GatewayError::Api {
                status: status.as_u16(),
                message: extract_error_message(&bytes, status),
            });
        }

        let mut stream = resp.bytes_stream();
        let mut parser = SseParser::default();

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| GatewayError::Stream(e.to_string()))?;
            let text = String::from_utf8_lossy(&bytes);
            for frame in parser.push(&text) {
                if !on_event(frame) {
                    return Ok(());
                }
            }
        }

        if let Some(frame) = parser.finish() {
            let _ = on_event(frame);
        }
        Ok(())
    }
}

/// Incremental Server-Sent Events parser supporting LF and CRLF framing,
/// multi-line `data:` fields, and comment/keepalive lines.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: String,
    event: Option<String>,
    id: Option<String>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn push(&mut self, chunk: &str) -> Vec<SseFrame> {
        self.buffer.push_str(chunk);
        let mut frames = Vec::new();

        while let Some(pos) = self.buffer.find('\n') {
            let mut line = self.buffer[..pos].to_string();
            self.buffer.drain(..=pos);
            if line.ends_with('\r') {
                line.pop();
            }
            if line.is_empty() {
                if let Some(frame) = self.flush_frame() {
                    frames.push(frame);
                }
                continue;
            }
            if line.starts_with(':') {
                // SSE comment / keepalive
                continue;
            }
            let (field, value) = match line.split_once(':') {
                Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
                None => (line.as_str(), ""),
            };
            match field {
                "event" => self.event = Some(value.to_string()),
                "id" => self.id = Some(value.to_string()),
                "data" => self.data_lines.push(value.to_string()),
                _ => {}
            }
        }
        frames
    }

    pub fn finish(&mut self) -> Option<SseFrame> {
        if !self.buffer.is_empty() {
            let leftover = std::mem::take(&mut self.buffer);
            let mut frames = self.push(&format!("{leftover}\n\n"));
            return frames.pop();
        }
        self.flush_frame()
    }

    fn flush_frame(&mut self) -> Option<SseFrame> {
        if self.data_lines.is_empty() && self.event.is_none() && self.id.is_none() {
            return None;
        }
        let data = self.data_lines.join("\n");
        let json = serde_json::from_str::<Value>(&data).ok();
        let frame = SseFrame {
            event: self.event.take(),
            id: self.id.take(),
            data,
            json,
        };
        self.data_lines.clear();
        Some(frame)
    }
}

#[derive(Debug, Default)]
struct LocalSessionMeta {
    cwd: Option<String>,
    git_branch: Option<String>,
    git_repo_root: Option<String>,
    billing_provider: Option<String>,
    last_activity_at: Option<f64>,
}

fn apply_local_meta(raw: &mut RawSession, meta: &LocalSessionMeta) {
    if raw.cwd.as_deref().map(str::trim).unwrap_or("").is_empty() {
        raw.cwd = meta.cwd.clone();
    }
    if raw
        .git_branch
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        raw.git_branch = meta.git_branch.clone();
    }
    if raw
        .git_repo_root
        .as_deref()
        .map(str::trim)
        .unwrap_or("")
        .is_empty()
    {
        raw.git_repo_root = meta.git_repo_root.clone();
    }
    if raw.billing_provider.is_none() {
        raw.billing_provider = meta.billing_provider.clone();
    }
    if raw.last_activity_at.is_none() {
        raw.last_activity_at = meta.last_activity_at;
    }
}

fn local_state_db_path(host: &HostConfig, agent: &AgentConfig) -> Option<PathBuf> {
    let home = host
        .hermes_home
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())?;
    let db_path = match agent
        .profile
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(profile) => Path::new(home).join("profiles").join(profile).join("state.db"),
        None => Path::new(home).join("state.db"),
    };
    db_path.is_file().then_some(db_path)
}

fn open_local_state_db_readonly(host: &HostConfig, agent: &AgentConfig) -> Option<Connection> {
    let db_path = local_state_db_path(host, agent)?;
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    Some(conn)
}

/// Reads real session workspace metadata (`cwd`, `git_branch`, `git_repo_root`, `billing_provider`,
/// `last_activity_at`) directly from a local Hermes `state.db` in read-only mode whenever `:8642`
/// omits those columns (for example before `iris-gateway-bridge` is loaded).
fn read_local_session_metadata(
    host: &HostConfig,
    agent: &AgentConfig,
) -> HashMap<String, LocalSessionMeta> {
    let mut map = HashMap::new();
    let Some(conn) = open_local_state_db_readonly(host, agent) else {
        return map;
    };

    let Ok(mut stmt) = conn.prepare(
        "SELECT id, cwd, git_branch, git_repo_root, billing_provider, last_activity_at FROM sessions",
    ) else {
        return map;
    };

    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            LocalSessionMeta {
                cwd: row.get::<_, Option<String>>(1).ok().flatten(),
                git_branch: row.get::<_, Option<String>>(2).ok().flatten(),
                git_repo_root: row.get::<_, Option<String>>(3).ok().flatten(),
                billing_provider: row.get::<_, Option<String>>(4).ok().flatten(),
                last_activity_at: row.get::<_, Option<f64>>(5).ok().flatten(),
            },
        ))
    }) else {
        return map;
    };

    for item in rows.flatten() {
        map.insert(item.0, item.1);
    }
    map
}

/// Single-row read-only lookup for `get_session` and `patch_session` so per-session actions
/// never scan the full `sessions` table.
fn read_local_session_metadata_for_id(
    host: &HostConfig,
    agent: &AgentConfig,
    session_id: &str,
) -> Option<LocalSessionMeta> {
    let conn = open_local_state_db_readonly(host, agent)?;
    let mut stmt = conn
        .prepare(
            "SELECT cwd, git_branch, git_repo_root, billing_provider, last_activity_at FROM sessions WHERE id = ?1",
        )
        .ok()?;
    stmt.query_row([session_id], |row| {
        Ok(LocalSessionMeta {
            cwd: row.get::<_, Option<String>>(0).ok().flatten(),
            git_branch: row.get::<_, Option<String>>(1).ok().flatten(),
            git_repo_root: row.get::<_, Option<String>>(2).ok().flatten(),
            billing_provider: row.get::<_, Option<String>>(3).ok().flatten(),
            last_activity_at: row.get::<_, Option<f64>>(4).ok().flatten(),
        })
    })
    .ok()
}

fn load_session_cwds(path: &Path) -> BTreeMap<String, BTreeMap<String, String>> {
    let Ok(text) = std::fs::read_to_string(path) else {
        return BTreeMap::new();
    };
    let Ok(nested) = serde_json::from_str::<BTreeMap<String, BTreeMap<String, String>>>(&text)
    else {
        return BTreeMap::new();
    };
    nested
        .into_iter()
        .filter_map(|(agent_id, sessions)| {
            if agent_id.is_empty() {
                return None;
            }
            let cleaned: BTreeMap<String, String> = sessions
                .into_iter()
                .filter_map(|(sid, cwd)| {
                    let trimmed = cwd.trim();
                    if sid.is_empty() || trimmed.is_empty() {
                        None
                    } else {
                        Some((sid, trimmed.to_string()))
                    }
                })
                .collect();
            (!cleaned.is_empty()).then_some((agent_id, cleaned))
        })
        .collect()
}

fn save_session_cwds(
    path: &Path,
    map: &BTreeMap<String, BTreeMap<String, String>>,
) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        crate::private_files::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(map)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::Other, e))?;
    let tmp = path.with_extension("json.tmp");
    crate::private_files::write(&tmp, json)?;
    std::fs::rename(&tmp, path)?;
    Ok(())
}

pub(crate) fn resolve_create_session_cwd(requested_cwd: Option<&str>, agent: &AgentConfig) -> Option<String> {
    requested_cwd
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            agent
                .default_project
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(ToString::to_string)
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct DerivedProject {
    name: String,
    inferred: bool,
}

fn normalize_session(
    raw: RawSession,
    agent: &AgentConfig,
    cfg: &IrisConfig,
    cwd_from_fallback: bool,
) -> NormalizedSession {
    // Use the gateway / read-only state.db folder when present, or the local creation fallback
    // (marked inferred below because the gateway itself has not confirmed or recorded it).
    let cwd = raw
        .cwd
        .clone()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| raw.git_repo_root.clone().filter(|s| !s.trim().is_empty()));

    let derived = derive_project(
        raw.git_repo_root.as_deref(),
        cwd.as_deref(),
        agent.default_project.as_deref(),
        cfg,
    );
    let project_inferred = derived.inferred || cwd_from_fallback;

    let preview = raw.preview.unwrap_or_default().trim().to_string();
    let gateway_title = raw
        .title
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let title_origin = if gateway_title.is_some() {
        "gateway"
    } else if !preview.is_empty() {
        "preview"
    } else {
        "none"
    };
    // Only a session that really has a title has a provenance worth reporting.
    let title_source = gateway_title.as_ref().and_then(|_| {
        raw.title_source
            .as_deref()
            .map(str::trim)
            .filter(|s| matches!(*s, "derived" | "llm" | "user"))
            .map(ToString::to_string)
    });
    let title = gateway_title.unwrap_or_else(|| {
        if !preview.is_empty() {
            truncate_chars(&preview, 64)
        } else {
            "Untitled session".to_string()
        }
    });

    let created_at = raw.started_at.unwrap_or(0.0) as i64;
    let updated_at = raw
        .last_activity_at
        .or(raw.last_active)
        .or(raw.started_at)
        .unwrap_or(0.0) as i64;

    let status = if raw.archived {
        "archived".to_string()
    } else {
        "idle".to_string()
    };

    NormalizedSession {
        id: raw.id,
        title,
        preview,
        host_id: agent.host_id.clone(),
        agent_id: agent.id.clone(),
        agent_name: agent.name.clone(),
        agent_color: agent.color.clone(),
        project_name: derived.name,
        project_inferred,
        cwd,
        git_branch: raw.git_branch,
        git_repo_root: raw.git_repo_root.filter(|s| !s.trim().is_empty()),
        model: raw.model,
        provider: raw.billing_provider,
        reasoning_effort: None,
        status,
        pinned: raw.pinned,
        archived: raw.archived,
        created_at,
        updated_at,
        message_count: raw.message_count,
        source: raw.source,
        title_origin: title_origin.to_string(),
        title_source,
    }
}

fn derive_project(
    git_repo_root: Option<&str>,
    cwd: Option<&str>,
    agent_default_project: Option<&str>,
    cfg: &IrisConfig,
) -> DerivedProject {
    let cwd = cwd.map(str::trim).filter(|s| !s.is_empty());
    let repo_root = git_repo_root.map(str::trim).filter(|s| !s.is_empty());

    // Prefer a configured project matching the session's cwd over an enclosing git_repo_root
    // so nested projects inside a parent repository stay in their own project group while
    // unconfigured subfolders still group by git_repo_root.
    if let Some(cwd_path) = cwd {
        if let Some(project) = find_matching_project(cwd_path, cfg) {
            return DerivedProject {
                name: project.name.clone(),
                inferred: false,
            };
        }
    }

    if let Some(path_str) = repo_root.or(cwd) {
        return DerivedProject {
            name: derive_project_name_for_path(path_str, cfg),
            inferred: false,
        };
    }

    if let Some(default_path) = agent_default_project
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return DerivedProject {
            name: derive_project_name_for_path(default_path, cfg),
            inferred: true,
        };
    }

    DerivedProject {
        name: "Unassigned".to_string(),
        inferred: false,
    }
}

pub(crate) fn find_matching_project<'a>(
    path_str: &str,
    cfg: &'a IrisConfig,
) -> Option<&'a crate::config::ProjectConfig> {
    let norm = normalize_path_key(path_str);
    if norm.is_empty() {
        return None;
    }
    // Match longest configured project root first so nested projects resolve accurately.
    cfg.projects
        .iter()
        .filter(|p| {
            let p_norm = normalize_path_key(&p.path);
            !p_norm.is_empty() && (norm == p_norm || norm.starts_with(&format!("{p_norm}/")))
        })
        .max_by_key(|p| normalize_path_key(&p.path).len())
}

fn derive_project_name_for_path(path_str: &str, cfg: &IrisConfig) -> String {
    if let Some(project) = find_matching_project(path_str, cfg) {
        return project.name.clone();
    }

    Path::new(path_str)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.trim().is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| path_str.to_string())
}

fn normalize_path_key(raw: &str) -> String {
    raw.trim()
        .replace('\\', "/")
        .trim_end_matches('/')
        .to_lowercase()
}

fn truncate_chars(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

/// The most that is kept of an error answer's body: ample for the short message taken from it.
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
/// How long the body of an error answer may take to arrive, as a whole.
const ERROR_BODY_DEADLINE: Duration = Duration::from_secs(10);

/// Reads the body of an error answer to a `stream_http` request, which has no timeout of its
/// own. Stops at `MAX_ERROR_BODY_BYTES` or after `deadline` and returns what arrived by then;
/// a body that breaks off counts as empty.
async fn read_error_body(mut resp: reqwest::Response, deadline: Duration) -> Vec<u8> {
    let mut body = Vec::new();
    let read = async {
        while body.len() < MAX_ERROR_BODY_BYTES {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let room = MAX_ERROR_BODY_BYTES - body.len();
                    body.extend_from_slice(&chunk[..chunk.len().min(room)]);
                }
                Ok(None) => break,
                Err(_) => {
                    body.clear();
                    break;
                }
            }
        }
    };
    let _ = tokio::time::timeout(deadline, read).await;
    body
}

fn extract_error_message(bytes: &[u8], status: StatusCode) -> String {
    if let Ok(val) = serde_json::from_slice::<Value>(bytes) {
        if let Some(msg) = val
            .pointer("/error/message")
            .or_else(|| val.get("message"))
            .or_else(|| val.get("detail"))
            .and_then(Value::as_str)
        {
            return msg.to_string();
        }
    }
    let text = String::from_utf8_lossy(bytes).trim().to_string();
    if text.is_empty() {
        status.canonical_reason().unwrap_or("request failed").to_string()
    } else {
        truncate_chars(&text, 200)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AgentConfig, HostConfig, ProjectConfig};
    use crate::secrets::MemorySecretStore;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    async fn spawn_mock_gateway(
        expected_token: &'static str,
    ) -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("/");
                    let auth_ok = req.lines().any(|l| {
                        l.to_ascii_lowercase()
                            == format!("authorization: bearer {}", expected_token.to_ascii_lowercase())
                    });

                    let (status, content_type, body) = match (method, path) {
                        ("GET", "/health") => (
                            "200 OK",
                            "application/json",
                            r#"{"status":"ok","version":"0.23.6"}"#.to_string(),
                        ),
                        ("GET", "/health/detailed") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"status":"ok","version":"0.23.6","gateway_state":"running","readiness":{"checks":{"background_queues":{"active_api_runs":2}}}}"#.to_string(),
                        ),
                        ("GET", p) if p.starts_with("/api/sessions") && auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"object":"list","data":[{"id":"sess-1","title":"Demo Thread","preview":"Hello","started_at":1700000000.5,"last_active":1700000500.2,"message_count":4,"pinned":true,"archived":false,"cwd":"/workspace/demo-app","git_branch":"main","model":"claude-opus"}],"limit":50,"offset":0,"has_more":false}"#.to_string(),
                        ),
                        ("GET", p) if p.starts_with("/p/worker/api/sessions") && auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"object":"list","data":[{"id":"sess-2","title":null,"preview":"Worker preview text","started_at":1700000100.0,"last_active":1700000600.0,"message_count":2,"pinned":false,"archived":false}],"limit":50,"offset":0,"has_more":false}"#.to_string(),
                        ),
                        ("GET", "/v1/skills") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"object":"list","data":[{"name":"deep-dive","description":"Deep research","category":"research"}]}"#.to_string(),
                        ),
                        ("GET", "/api/model/options") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"model":"demo-model","provider":"demo","providers":[{"slug":"demo","name":"Demo Provider","is_current":true,"models":["demo-model"]}]}"#.to_string(),
                        ),
                        ("GET", "/api/jobs") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"jobs":[{"id":"job-1","name":"Nightly Check","enabled":true,"state":"scheduled","schedule_display":"daily 9am","timezone":"America/Chicago","last_status":"error","last_error":"provider timeout","live_execution":{"id":"exec-1","status":"running"},"origin":{"platform":"local","chat_id":"sess-1","user_id":"guest","chat_name":null}},{"id":"job-2","name":"Idle","enabled":true,"state":"scheduled","live_execution":null,"origin":null}]}"# .to_string(),
                        ),
                        ("POST", "/v1/runs") if auth_ok => {
                            let has_idem = req.lines().any(|l| {
                                l.to_ascii_lowercase().starts_with("idempotency-key: idem-test-1")
                            });
                            if has_idem {
                                (
                                    "202 Accepted",
                                    "application/json",
                                    r#"{"run_id":"run-1","status":"started","replayed":false}"#.to_string(),
                                )
                            } else {
                                (
                                    "400 Bad Request",
                                    "application/json",
                                    r#"{"error":{"message":"missing idempotency key"}}"#.to_string(),
                                )
                            }
                        }
                        ("POST", "/v1/runs/run-1/approval") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"object":"hermes.run.approval_response","run_id":"run-1","choice":"once","resolved":1}"#.to_string(),
                        ),
                        ("POST", "/v1/runs/run-1/steer") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"object":"hermes.run.steer","run_id":"run-1","accepted":true}"#.to_string(),
                        ),
                        ("POST", "/v1/runs/run-1/stop") if auth_ok => (
                            "200 OK",
                            "application/json",
                            r#"{"run_id":"run-1","status":"stopping"}"#.to_string(),
                        ),
                        ("GET", "/v1/runs/run-1/events") if auth_ok => {
                            let resumed = req.lines().any(|l| {
                                l.to_ascii_lowercase() == "last-event-id: 1"
                            });
                            let stream_body = if resumed {
                                "id: 2\ndata: {\"event\":\"run.completed\",\"output\":\"Hello \"}\n\n".to_string()
                            } else {
                                ": keepalive\n\nevent: token\nid: 1\ndata: {\"delta\":\"Hello \"}\n\nevent: done\nid: 2\ndata: {\"status\":\"completed\"}\n\n".to_string()
                            };
                            ("200 OK", "text/event-stream", stream_body)
                        }
                        _ if !auth_ok => (
                            "401 Unauthorized",
                            "application/json",
                            r#"{"error":{"message":"Unauthorized"}}"#.to_string(),
                        ),
                        _ => (
                            "404 Not Found",
                            "application/json",
                            r#"{"error":{"message":"Not found"}}"#.to_string(),
                        ),
                    };

                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        (format!("http://{addr}"), handle)
    }

    fn test_config(base_url: String) -> IrisConfig {
        IrisConfig {
            version: 1,
            hosts: vec![
                HostConfig {
                    id: "host-local".to_string(),
                    name: "Local".to_string(),
                    base_url,
                    secret_ref: "iris:host:local".to_string(),
                    hermes_home: None,
                    gateway_restart_command: None,
                    gateway_restart_timeout_secs: None,
                    session_connection: crate::config::SessionConnection::Auto,
                },
                HostConfig {
                    id: "host-offline".to_string(),
                    name: "Offline".to_string(),
                    base_url: "http://127.0.0.1:1".to_string(),
                    secret_ref: "iris:host:offline".to_string(),
                    hermes_home: None,
                    gateway_restart_command: None,
                    gateway_restart_timeout_secs: None,
                    session_connection: crate::config::SessionConnection::Auto,
                },
            ],
            agents: vec![
                AgentConfig {
                    id: "agent-root".to_string(),
                    host_id: "host-local".to_string(),
                    profile: None,
                    name: "Alpha".to_string(),
                    color: "#6366f1".to_string(),
                    default_project: Some("/workspace/default".to_string()),
                },
                AgentConfig {
                    id: "agent-worker".to_string(),
                    host_id: "host-local".to_string(),
                    profile: Some("worker".to_string()),
                    name: "Beta".to_string(),
                    color: "#10b981".to_string(),
                    default_project: Some("/workspace/worker-proj".to_string()),
                },
                AgentConfig {
                    id: "agent-offline".to_string(),
                    host_id: "host-offline".to_string(),
                    profile: None,
                    name: "Gamma".to_string(),
                    color: "#f59e0b".to_string(),
                    default_project: None,
                },
            ],
            projects: vec![ProjectConfig {
                id: "demo-app".to_string(),
                name: "Demo App".to_string(),
                path: "/workspace/demo-app".to_string(),
                default_agent_id: None,
            }],
            sandboxes: Vec::new(),
            ui: Default::default(),
            agent_settings: Default::default(),
            web_access: Default::default(),
        }
    }

    #[tokio::test]
    async fn health_sessions_skills_models_jobs_and_sse_work_end_to_end() {
        let (base_url, handle) = spawn_mock_gateway("test-secret-123456").await;
        let cfg = test_config(base_url);
        let secrets = Arc::new(
            MemorySecretStore::new()
                .with_secret("iris:host:local", "test-secret-123456")
                .with_secret("iris:host:offline", "unused"),
        );
        let client = GatewayClient::new(secrets);

        // Health across online + offline hosts
        let health = client.all_hosts_health(&cfg).await;
        assert_eq!(health.len(), 2);
        assert!(health[0].online);
        assert_eq!(health[0].active_runs, 2);
        assert_eq!(health[0].version.as_deref(), Some("0.23.6"));
        assert!(!health[1].online);

        // Concurrent session listing degrades cleanly when one host is offline
        let all = client
            .list_all_sessions(&cfg, &SessionListQuery::default())
            .await;
        assert_eq!(all.sessions.len(), 2);
        assert_eq!(all.errors.len(), 1);
        assert_eq!(all.errors[0].agent_id, "agent-offline");

        let root_sess = all.sessions.iter().find(|s| s.id == "sess-1").unwrap();
        assert_eq!(root_sess.project_name, "Demo App");
        assert!(!root_sess.project_inferred);
        assert_eq!(root_sess.git_branch.as_deref(), Some("main"));
        assert!(root_sess.pinned);

        let worker_sess = all.sessions.iter().find(|s| s.id == "sess-2").unwrap();
        assert_eq!(worker_sess.title, "Worker preview text");
        // No title of its own: the text shown is cut from the first message.
        assert_eq!(worker_sess.title_origin, "preview");
        assert_eq!(worker_sess.title_source, None);
        assert_eq!(worker_sess.project_name, "worker-proj");
        assert!(worker_sess.project_inferred);
        assert_eq!(worker_sess.cwd, None);

        // Skills, models, jobs
        let skills = client.list_skills(&cfg, "agent-root").await.unwrap();
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].name, "deep-dive");

        let models = client.get_model_options(&cfg, "agent-root").await.unwrap();
        assert_eq!(models.model.as_deref(), Some("demo-model"));
        assert_eq!(models.providers.len(), 1);

        let jobs = client.list_jobs(&cfg, "agent-root").await.unwrap();
        assert_eq!(jobs.len(), 2);
        assert_eq!(jobs[0].id, "job-1");
        assert_eq!(jobs[0].timezone.as_deref(), Some("America/Chicago"));
        // The creating chat and the run state come through; nothing else of the origin does.
        assert_eq!(jobs[0].origin_chat_id.as_deref(), Some("sess-1"));
        assert_eq!(jobs[0].origin_platform.as_deref(), Some("local"));
        assert!(jobs[0].running);
        assert_eq!(jobs[0].last_status.as_deref(), Some("error"));
        assert_eq!(jobs[0].last_error.as_deref(), Some("provider timeout"));
        let wire = serde_json::to_value(&jobs[0]).unwrap();
        assert_eq!(wire["originChatId"], "sess-1");
        assert!(wire.get("origin").is_none());
        assert_eq!(jobs[1].origin_chat_id, None);
        assert!(!jobs[1].running);

        // Durable run start + control endpoints + Last-Event-ID SSE replay
        let started = client
            .start_run(
                &cfg,
                "agent-root",
                &serde_json::json!({ "session_id": "sess-1", "input": "Hi" }),
                Some("idem-test-1"),
            )
            .await
            .unwrap();
        assert_eq!(started["run_id"].as_str(), Some("run-1"));

        let approved = client
            .control_run(
                &cfg,
                "agent-root",
                "run-1",
                "approval",
                &serde_json::json!({ "choice": "once" }),
            )
            .await
            .unwrap();
        assert_eq!(approved["resolved"].as_i64(), Some(1));

        let steered = client
            .control_run(
                &cfg,
                "agent-root",
                "run-1",
                "steer",
                &serde_json::json!({ "input": "focus on tests" }),
            )
            .await
            .unwrap();
        assert_eq!(steered["accepted"].as_bool(), Some(true));

        let stopped = client
            .control_run(&cfg, "agent-root", "run-1", "stop", &serde_json::json!({}))
            .await
            .unwrap();
        assert_eq!(stopped["status"].as_str(), Some("stopping"));

        // SSE stream parsing + Last-Event-ID resume
        let mut frames = Vec::new();
        client
            .stream_run_events(&cfg, "agent-root", "run-1", None, |frame| {
                frames.push(frame);
                true
            })
            .await
            .unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].event.as_deref(), Some("token"));
        assert_eq!(
            frames[0].json.as_ref().and_then(|v| v["delta"].as_str()),
            Some("Hello ")
        );
        assert_eq!(frames[1].event.as_deref(), Some("done"));

        let mut resumed_frames = Vec::new();
        client
            .stream_run_events(&cfg, "agent-root", "run-1", Some("1"), |frame| {
                resumed_frames.push(frame);
                true
            })
            .await
            .unwrap();
        assert_eq!(resumed_frames.len(), 1);
        assert_eq!(resumed_frames[0].id.as_deref(), Some("2"));
        assert_eq!(
            resumed_frames[0]
                .json
                .as_ref()
                .and_then(|v| v["event"].as_str()),
            Some("run.completed")
        );

        handle.abort();
    }

    #[tokio::test]
    async fn an_endless_error_answer_to_a_run_subscription_is_cut_off() {
        // Far more than the socket buffers hold, so only a client that hangs up ends the write
        // early. After it the server keeps the connection open instead of ending the body.
        const SENT_AT_MOST: usize = 64 * 1024 * 1024;
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let cfg = test_config(format!("http://{}", listener.local_addr().unwrap()));
        let client = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret"),
        ));
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_http_request(&mut socket).await;
            let body = r#"{"error":{"message":"Run not found: run-gone"}}"#;
            let response = format!(
                "HTTP/1.1 404 Not Found\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
            drop(socket);

            let (mut socket, _) = listener.accept().await.unwrap();
            read_http_request(&mut socket).await;
            let head = "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n";
            socket.write_all(head.as_bytes()).await.unwrap();
            let block = vec![b'x'; 64 * 1024];
            for _ in 0..SENT_AT_MOST / block.len() {
                if socket.write_all(&block).await.is_err() {
                    return;
                }
            }
            std::future::pending::<()>().await;
        });

        let subscribe = |run_id: &'static str| {
            let (client, cfg) = (&client, &cfg);
            async move {
                let run = client.stream_run_events(cfg, "agent-root", run_id, None, |_| true);
                match tokio::time::timeout(Duration::from_secs(30), run).await {
                    Ok(Err(GatewayError::Api { status, message })) => (status, message),
                    other => panic!("expected an API error, got {other:?}"),
                }
            }
        };
        assert_eq!(subscribe("run-gone").await, (404, "Run not found: run-gone".to_string()));
        assert_eq!(subscribe("run-endless").await, (500, format!("{}…", "x".repeat(200))));
        tokio::time::timeout(Duration::from_secs(30), server)
            .await
            .expect("the connection is closed")
            .unwrap();
    }

    #[tokio::test]
    async fn an_error_body_is_bounded_in_size_and_in_total_time() {
        use futures_util::stream;
        let answer = |body| reqwest::Response::from(axum::http::Response::new(body));

        let endless = stream::repeat_with(|| Ok::<_, std::io::Error>(vec![b'x'; 1000]));
        let endless = answer(reqwest::Body::wrap_stream(endless));
        let body = read_error_body(endless, Duration::from_secs(30)).await;
        assert_eq!(body.len(), MAX_ERROR_BODY_BYTES);

        // Something keeps arriving, so only a deadline for the whole body ends this one.
        let trickle = stream::unfold((), |()| async {
            tokio::time::sleep(Duration::from_millis(10)).await;
            Some((Ok::<_, std::io::Error>("y"), ()))
        });
        let trickle = answer(reqwest::Body::wrap_stream(trickle));
        let read = read_error_body(trickle, Duration::from_millis(300));
        let body = tokio::time::timeout(Duration::from_secs(30), read).await.expect("deadline");
        assert!(!body.is_empty() && body.len() < MAX_ERROR_BODY_BYTES);
    }

    #[test]
    fn sse_parser_handles_split_chunks_and_crlf() {
        let mut parser = SseParser::default();
        assert!(parser.push(": ping\r\n\r\nevent: delta\r\nda").is_empty());
        let frames = parser.push("ta: {\"text\":\"hi\"}\r\n\r\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event.as_deref(), Some("delta"));
        assert_eq!(frames[0].data, "{\"text\":\"hi\"}");
    }

    #[test]
    fn derive_project_handles_recorded_inferred_and_unassigned_sessions() {
        let cfg = test_config("http://127.0.0.1:8642".to_string());

        // Recorded cwd wins over agent default and is not marked inferred.
        let recorded = derive_project(
            None,
            Some("/workspace/demo-app"),
            Some("/workspace/other-default"),
            &cfg,
        );
        assert_eq!(
            recorded,
            DerivedProject {
                name: "Demo App".to_string(),
                inferred: false,
            }
        );

        // Folderless session with an agent default matching a configured project is marked inferred.
        let inferred_configured =
            derive_project(None, None, Some("/workspace/demo-app"), &cfg);
        assert_eq!(
            inferred_configured,
            DerivedProject {
                name: "Demo App".to_string(),
                inferred: true,
            }
        );

        // Folderless session with an agent default not in projects uses folder basename and is inferred.
        let inferred_basename =
            derive_project(None, None, Some("/workspace/worker-proj"), &cfg);
        assert_eq!(
            inferred_basename,
            DerivedProject {
                name: "worker-proj".to_string(),
                inferred: true,
            }
        );

        // Folderless session without an agent default stays Unassigned (not inferred).
        let unassigned = derive_project(None, None, None, &cfg);
        assert_eq!(
            unassigned,
            DerivedProject {
                name: "Unassigned".to_string(),
                inferred: false,
            }
        );
    }

    #[test]
    fn derive_project_prefers_nested_configured_project_cwd_over_parent_git_repo_root() {
        let mut cfg = test_config("http://127.0.0.1:8642".to_string());
        cfg.projects.push(ProjectConfig {
            id: "nested-pkg".to_string(),
            name: "Nested Pkg".to_string(),
            path: "/workspace/demo-app/packages/nested".to_string(),
            default_agent_id: None,
        });

        // Configured nested project stays in its own group even when git_repo_root is the parent repo.
        let nested = derive_project(
            Some("/workspace/demo-app"),
            Some("/workspace/demo-app/packages/nested"),
            None,
            &cfg,
        );
        assert_eq!(
            nested,
            DerivedProject {
                name: "Nested Pkg".to_string(),
                inferred: false,
            }
        );

        // Subfolders inside the nested project also match the nested project.
        let nested_sub = derive_project(
            Some("/workspace/demo-app"),
            Some("/workspace/demo-app/packages/nested/src"),
            None,
            &cfg,
        );
        assert_eq!(nested_sub.name, "Nested Pkg");

        // Unconfigured subfolder inside an unconfigured git repo still groups under git_repo_root.
        let ad_hoc = derive_project(
            Some("/workspace/ad-hoc"),
            Some("/workspace/ad-hoc/packages/web"),
            None,
            &cfg,
        );
        assert_eq!(ad_hoc.name, "ad-hoc");
    }

    #[tokio::test]
    async fn create_session_sends_selected_cwd_or_agent_default_or_omits_when_neither() {
        use std::sync::Mutex;

        let captured: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let captured_srv = Arc::clone(&captured);

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let captured_conn = Arc::clone(&captured_srv);
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let body_str = req.split("\r\n\r\n").nth(1).unwrap_or("{}");
                    let parsed: Value = serde_json::from_str(body_str).unwrap_or(Value::Null);
                    captured_conn.lock().unwrap().push(parsed.clone());

                    let cwd_val = parsed.get("cwd").cloned().unwrap_or(Value::Null);
                    let resp_body = serde_json::json!({
                        "session": {
                            "id": "sess-created",
                            "title": parsed.get("title").cloned().unwrap_or(Value::Null),
                            "cwd": cwd_val,
                            "source": "api_server"
                        }
                    })
                    .to_string();
                    let response = format!(
                        "HTTP/1.1 201 Created\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{resp_body}",
                        resp_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let mut cfg = test_config(format!("http://{addr}"));
        cfg.agents.push(AgentConfig {
            id: "agent-nodefault".to_string(),
            host_id: "host-local".to_string(),
            profile: None,
            name: "Delta".to_string(),
            color: "#ec4899".to_string(),
            default_project: None,
        });

        let secrets = Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret-123456"),
        );
        let client = GatewayClient::new(secrets);

        // 1. Create with a selected project -> sends selected cwd, overrides agent default.
        let with_selected = client
            .create_session(
                &cfg,
                "agent-root",
                &CreateSessionRequest {
                    title: Some("Selected project".to_string()),
                    cwd: Some("/workspace/demo-app".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect("create with selected project");
        assert_eq!(with_selected.project_name, "Demo App");
        assert!(!with_selected.project_inferred);
        assert_eq!(with_selected.cwd.as_deref(), Some("/workspace/demo-app"));

        // 2. Create with only an agent default -> falls back to agent.default_project.
        let with_default = client
            .create_session(
                &cfg,
                "agent-worker",
                &CreateSessionRequest {
                    title: Some("Agent default".to_string()),
                    cwd: None,
                    ..Default::default()
                },
            )
            .await
            .expect("create with agent default");
        assert_eq!(with_default.project_name, "worker-proj");
        assert!(!with_default.project_inferred);
        assert_eq!(with_default.cwd.as_deref(), Some("/workspace/worker-proj"));

        // 3. Create with neither selected project nor agent default -> omits cwd, stays Unassigned.
        let with_neither = client
            .create_session(
                &cfg,
                "agent-nodefault",
                &CreateSessionRequest {
                    title: Some("No folder".to_string()),
                    cwd: None,
                    ..Default::default()
                },
            )
            .await
            .expect("create with neither");
        assert_eq!(with_neither.project_name, "Unassigned");
        assert!(!with_neither.project_inferred);
        assert_eq!(with_neither.cwd, None);

        let sent = captured.lock().unwrap().clone();
        assert_eq!(sent.len(), 3);
        assert_eq!(sent[0]["cwd"].as_str(), Some("/workspace/demo-app"));
        assert_eq!(sent[1]["cwd"].as_str(), Some("/workspace/worker-proj"));
        assert!(sent[2].get("cwd").is_none());

        handle.abort();
    }

    /// Read-only live integration smoke test against the user's configured `:8642` gateways.
    /// Run manually via: `cargo test --manifest-path src-tauri/Cargo.toml live_configured_gateways_readonly_smoke -- --ignored --nocapture`
    #[cfg(feature = "desktop")]
    #[tokio::test]
    #[ignore]
    async fn live_configured_gateways_readonly_smoke() {
        use crate::config::{default_config_path, load_or_init_config};
        use crate::secrets::OsSecretStore;

        let path = default_config_path().expect("default_config_path");
        let cfg = load_or_init_config(&path).expect("load_or_init_config");
        let client = GatewayClient::new(Arc::new(OsSecretStore::new()));

        let health = client.all_hosts_health(&cfg).await;
        println!("=== Hosts Health ({}) ===", health.len());
        for h in &health {
            println!(
                "  {} ({}): online={} status={} version={:?} active_runs={} latency={}ms has_secret={} err={:?}",
                h.host_id, h.name, h.online, h.status, h.version, h.active_runs, h.latency_ms, h.has_secret, h.error
            );
        }
        assert!(
            health.iter().any(|h| h.online),
            "expected at least one configured gateway host to be online"
        );

        let all_sessions = client
            .list_all_sessions(
                &cfg,
                &SessionListQuery {
                    limit: Some(10),
                    ..Default::default()
                },
            )
            .await;
        println!(
            "=== Sessions: {} loaded, {} agent errors ===",
            all_sessions.sessions.len(),
            all_sessions.errors.len()
        );
        for err in &all_sessions.errors {
            println!("  ERR {}: {}", err.agent_id, err.message);
        }
        assert!(
            !all_sessions.sessions.is_empty(),
            "expected at least one session from live gateways"
        );

        if let Some(first_agent) = cfg.agents.first() {
            let skills = client
                .list_skills(&cfg, &first_agent.id)
                .await
                .expect("list_skills");
            let models = client
                .get_model_options(&cfg, &first_agent.id)
                .await
                .expect("get_model_options");
            println!(
                "=== Agent '{}': {} skills, {} model providers (current={:?}/{:?}) ===",
                first_agent.id,
                skills.len(),
                models.providers.len(),
                models.provider,
                models.model
            );
            assert!(!models.providers.is_empty());
        }

        let jobs = client.list_all_jobs(&cfg).await;
        println!(
            "=== Jobs: {} loaded, {} agent errors ===",
            jobs.jobs.len(),
            jobs.errors.len()
        );
    }

    /// Live end-to-end `/v1/runs` streaming smoke test using a temporary session that is deleted
    /// immediately after the turn completes.
    /// Run manually via: `cargo test --manifest-path src-tauri/Cargo.toml live_run_stream_roundtrip -- --ignored --nocapture`
    #[cfg(feature = "desktop")]
    #[tokio::test]
    #[ignore]
    async fn live_run_stream_roundtrip() {
        use crate::config::{default_config_path, load_or_init_config};
        use crate::secrets::OsSecretStore;

        let path = default_config_path().expect("default_config_path");
        let cfg = load_or_init_config(&path).expect("load_or_init_config");
        let client = GatewayClient::new(Arc::new(OsSecretStore::new()));
        let agent = cfg.agents.first().expect("at least one configured agent");

        let created = client
            .create_session(
                &cfg,
                &agent.id,
                &CreateSessionRequest {
                    title: Some("Iris M3 SSE Smoke (auto-deleted)".to_string()),
                    source: Some("api_server".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect("create_session");

        let idem = format!("iris-smoke-{}", std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis());
        let run_resp = client
            .start_run(
                &cfg,
                &agent.id,
                &serde_json::json!({
                    "session_id": created.id,
                    "input": "Reply with exactly the single word OK and nothing else."
                }),
                Some(&idem),
            )
            .await;

        let mut saw_completed = false;
        let mut streamed_text = String::new();
        let mut frame_count = 0usize;

        if let Ok(resp) = run_resp {
            let run_id = resp["run_id"].as_str().expect("run_id").to_string();
            println!("Started live run {run_id} on agent '{}' session {}", agent.id, created.id);
            client
                .stream_run_events(&cfg, &agent.id, &run_id, None, |frame| {
                    frame_count += 1;
                    if let Some(json) = &frame.json {
                        match json["event"].as_str() {
                            Some("message.delta") => {
                                if let Some(d) = json["delta"].as_str() {
                                    streamed_text.push_str(d);
                                }
                            }
                            Some("run.completed") => {
                                saw_completed = true;
                                if streamed_text.is_empty() {
                                    if let Some(out) = json["output"].as_str() {
                                        streamed_text.push_str(out);
                                    }
                                }
                            }
                            Some("run.failed") => {
                                panic!("live run failed: {json}");
                            }
                            _ => {}
                        }
                    }
                    true
                })
                .await
                .expect("stream_run_events");
            println!(
                "Live SSE completed: frames={frame_count}, output={:?}",
                streamed_text.trim()
            );
        } else {
            let _ = client.delete_session(&cfg, &agent.id, &created.id).await;
            panic!("start_run failed: {:?}", run_resp.unwrap_err());
        }

        // Always clean up temporary session so user's session list stays spotless
        client
            .delete_session(&cfg, &agent.id, &created.id)
            .await
            .expect("delete temporary smoke session");

        assert!(saw_completed, "expected run.completed frame from live gateway");
        assert!(!streamed_text.trim().is_empty(), "expected non-empty output");
    }

    #[tokio::test]
    async fn create_session_preserves_requested_cwd_when_gateway_omits_it() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    if n == 0 {
                        return;
                    }
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let first_line = req.lines().next().unwrap_or("");
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("/");

                    // Simulates a stock gateway that ignores `cwd` on POST /api/sessions
                    // and omits `cwd` on GET/PATCH/fork responses.
                    let (status, body) = match (method, path) {
                        ("POST", "/api/sessions") => (
                            "201 Created",
                            r#"{"session":{"id":"sess-created","title":"Project work","started_at":1700000100.0,"last_active":1700000100.0,"message_count":0,"pinned":false,"archived":false}}"#,
                        ),
                        ("GET", p) if p.starts_with("/api/sessions/sess-created") => (
                            "200 OK",
                            r#"{"session":{"id":"sess-created","title":"Project work","started_at":1700000100.0,"last_active":1700000100.0,"message_count":0,"pinned":false,"archived":false}}"#,
                        ),
                        ("GET", p) if p.starts_with("/api/sessions") => (
                            "200 OK",
                            r#"{"object":"list","data":[{"id":"sess-created","title":"Project work","started_at":1700000100.0,"last_active":1700000100.0,"message_count":0,"pinned":false,"archived":false},{"id":"sess-recorded","title":"Real cwd","started_at":1700000200.0,"last_active":1700000200.0,"message_count":1,"pinned":false,"archived":false,"cwd":"/workspace/demo-app"}],"limit":50,"offset":0,"has_more":false}"#,
                        ),
                        ("PATCH", "/api/sessions/sess-created") => (
                            "200 OK",
                            r#"{"session":{"id":"sess-created","title":"Renamed","started_at":1700000100.0,"last_active":1700000150.0,"message_count":0,"pinned":true,"archived":false}}"#,
                        ),
                        ("POST", "/api/sessions/sess-created/fork") => (
                            "201 Created",
                            r#"{"session":{"id":"sess-forked","title":"Project work (fork)","started_at":1700000200.0,"last_active":1700000200.0,"message_count":0,"pinned":false,"archived":false}}"#,
                        ),
                        ("DELETE", "/api/sessions/sess-created") => ("200 OK", r#"{"deleted":true}"#),
                        _ => ("404 Not Found", r#"{"error":{"message":"Not found"}}"#),
                    };

                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let cfg = test_config(format!("http://{addr}"));
        let secrets = Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret"),
        );
        let temp_dir = std::env::temp_dir().join(format!(
            "iris-session-cwds-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store_path = temp_dir.join("session-folders.json");
        let client = GatewayClient::with_session_cwd_store(
            secrets.clone(),
            Some(store_path.clone()),
        );

        // Agent's default_project is "/workspace/default", but we create the session in "/workspace/demo-app".
        let created = client
            .create_session(
                &cfg,
                "agent-root",
                &CreateSessionRequest {
                    title: Some("Project work".to_string()),
                    cwd: Some("/workspace/demo-app".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect("create_session");

        assert_eq!(created.project_name, "Demo App");
        // Marked inferred because the stock gateway omitted `cwd` and has not confirmed it.
        assert!(created.project_inferred);
        assert_eq!(created.cwd.as_deref(), Some("/workspace/demo-app"));

        // A fresh GatewayClient (simulating an app restart) reloads the persisted folder fallback,
        // including agent IDs that contain colons.
        client.remember_session_cwd("agent:colon", "sess-colon", "/workspace/demo-app");
        let restarted_client = GatewayClient::with_session_cwd_store(
            secrets.clone(),
            Some(store_path.clone()),
        );
        assert_eq!(
            restarted_client
                .cached_session_cwd("agent:colon", "sess-colon")
                .as_deref(),
            Some("/workspace/demo-app")
        );

        // Orphaned entries for sessions deleted outside Iris are pruned on a full list response.
        restarted_client.remember_session_cwd("agent-root", "sess-deleted-outside", "/workspace/demo-app");
        let listed_after_restart = restarted_client
            .list_sessions(&cfg, "agent-root", &SessionListQuery::default())
            .await
            .expect("list_sessions after restart");
        assert!(restarted_client
            .cached_session_cwd("agent-root", "sess-deleted-outside")
            .is_none());
        let found_after_restart = listed_after_restart
            .sessions
            .iter()
            .find(|s| s.id == "sess-created")
            .unwrap();
        assert_eq!(found_after_restart.project_name, "Demo App");
        assert!(found_after_restart.project_inferred);
        assert_eq!(found_after_restart.cwd.as_deref(), Some("/workspace/demo-app"));

        // When the gateway already records a real cwd, any stale fallback entry is pruned and
        // the session is not marked inferred.
        restarted_client.remember_session_cwd("agent-root", "sess-recorded", "/workspace/stale");
        let listed_prune = restarted_client
            .list_sessions(&cfg, "agent-root", &SessionListQuery::default())
            .await
            .expect("list_sessions prune");
        let recorded = listed_prune
            .sessions
            .iter()
            .find(|s| s.id == "sess-recorded")
            .unwrap();
        assert_eq!(recorded.cwd.as_deref(), Some("/workspace/demo-app"));
        assert!(!recorded.project_inferred);
        assert!(restarted_client
            .cached_session_cwd("agent-root", "sess-recorded")
            .is_none());

        // Subsequent get, patch, and fork calls keep the created folder instead of reverting
        // to the agent's default project.
        let fetched = client
            .get_session(&cfg, "agent-root", "sess-created")
            .await
            .expect("get_session");
        assert_eq!(fetched.project_name, "Demo App");
        assert!(fetched.project_inferred);

        let patched = client
            .patch_session(
                &cfg,
                "agent-root",
                "sess-created",
                &PatchSessionRequest {
                    title: Some("Renamed".to_string()),
                    pinned: Some(true),
                    archived: None,
                },
            )
            .await
            .expect("patch_session");
        assert_eq!(patched.project_name, "Demo App");
        assert!(patched.project_inferred);

        let forked = client
            .fork_session(&cfg, "agent-root", "sess-created")
            .await
            .expect("fork_session");
        assert_eq!(forked.project_name, "Demo App");
        assert!(forked.project_inferred);
        assert_eq!(forked.cwd.as_deref(), Some("/workspace/demo-app"));

        // Deleting removes the cached folder entry.
        client
            .delete_session(&cfg, "agent-root", "sess-created")
            .await
            .expect("delete_session");
        assert!(client.cached_session_cwd("agent-root", "sess-created").is_none());

        let _ = std::fs::remove_dir_all(&temp_dir);
        handle.abort();
    }

    /// Reads one HTTP request (headers and the whole body) from a test socket.
    async fn read_http_request(socket: &mut tokio::net::TcpStream) -> String {
        let mut data = Vec::new();
        let mut buf = vec![0u8; 8192];
        loop {
            let n = socket.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            data.extend_from_slice(&buf[..n]);
            let text = String::from_utf8_lossy(&data);
            if let Some(head_end) = text.find("\r\n\r\n") {
                let wanted = text[..head_end]
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())?
                    })
                    .unwrap_or(0);
                if data.len() >= head_end + 4 + wanted {
                    break;
                }
            }
        }
        String::from_utf8_lossy(&data).into_owned()
    }

    #[tokio::test]
    async fn message_fork_is_authenticated_profile_scoped_and_never_falls_back() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = test_config(format!("http://{}", listener.local_addr().unwrap()));
        let client = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret"),
        ));
        client.session_models.remember(
            "agent-worker", "sample", SessionModelChoice::new("chosen", None, None).unwrap(),
        );
        let handle = tokio::spawn(async move {
            for index in 0..5 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let request = read_http_request(&mut socket).await;
                let (head, body) = request.split_once("\r\n\r\n").unwrap();
                assert!(head.to_lowercase().contains("authorization: bearer test-secret"));
                let mut extra = String::new();
                let (status, payload) = if index == 0 {
                    assert!(head.starts_with("GET /p/worker/api/sessions/sample/messages?order=latest&include_compacted=true&limit=200"));
                    assert!(head.contains("x-iris-fork-revision: 1"));
                    extra = format!("x-iris-fork-revision: {}\r\n", "a".repeat(64));
                    ("200 OK", serde_json::json!({"session_id":"sample","data":[]}))
                } else if index == 4 {
                    assert!(head.starts_with("POST /p/worker/api/sessions/sample/fork "));
                    assert_eq!(body, "{}");
                    ("201 Created", serde_json::json!({"session":{"id":"whole"}}))
                } else {
                    assert!(head.starts_with("POST /p/worker/api/iris/sessions/sample/fork-through "));
                    assert_eq!(serde_json::from_str::<Value>(body).unwrap(), serde_json::json!({
                        "message_id": 321, "revision": "a".repeat(64), "request_id": "b".repeat(32)
                    }));
                    if index == 3 {
                        ("404 Not Found", serde_json::json!({}))
                    } else {
                        ("201 Created", serde_json::json!({
                            "through_message_id": if index == 1 { 321 } else { 322 },
                            "revision": "a".repeat(64), "session": {
                                "id":"child","source":"api_server","parent_session_id":"sample",
                                "cwd":"/workspace/demo","message_count":230
                            }
                        }))
                    }
                };
                let body = payload.to_string();
                let response = format!(
                    "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
            }
        });
        let page = client.get_session_messages(&cfg, "agent-worker", "sample", Some(200), None, None).await.unwrap();
        let revision = page["forkRevision"].as_str().unwrap();
        let request_id = "b".repeat(32);
        let fork = || client.fork_through_message(&cfg, "agent-worker", "sample", 321, revision, &request_id);
        let child = fork().await.unwrap();
        assert_eq!(child.id, "child");
        assert_eq!(child.model.as_deref(), Some("chosen"));
        assert_eq!(child.cwd.as_deref(), Some("/workspace/demo"));
        assert!(fork().await.unwrap_err().to_string().contains("verify"));
        assert!(fork().await.unwrap_err().to_string().contains("unavailable"));
        let whole = client.fork_session(&cfg, "agent-worker", "sample").await.unwrap();
        assert_eq!(whole.id, "whole");
        handle.await.unwrap();
    }

    #[tokio::test]
    async fn a_chosen_session_model_is_sent_with_every_run_and_survives_refresh_restart_and_fork() {
        // A gateway that accepts a per-session model but, like `/v1/runs` does, serves each run
        // with whatever the run request names and reports the agent default on the session.
        let run_bodies: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
        let recorded = run_bodies.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let recorded = recorded.clone();
                tokio::spawn(async move {
                    let req = read_http_request(&mut socket).await;
                    let first_line = req.lines().next().unwrap_or("").to_string();
                    let mut parts = first_line.split_whitespace();
                    let method = parts.next().unwrap_or("");
                    let path = parts.next().unwrap_or("/");
                    let body = req.split_once("\r\n\r\n").map(|(_, b)| b).unwrap_or("");

                    const SESSION: &str = r#"{"id":"sess-1","source":"api_server","title":"Demo","model":"default-model","billing_provider":"provider-default","started_at":1700000100.0,"last_active":1700000100.0,"message_count":2,"pinned":false,"archived":false}"#;
                    const FORK: &str = r#"{"id":"sess-fork","source":"api_server","title":"Demo fork","model":"default-model","billing_provider":"provider-default","parent_session_id":"sess-1","started_at":1700000200.0,"last_active":1700000200.0,"message_count":2,"pinned":false,"archived":false}"#;
                    const CONTINUED: &str = r#"{"id":"sess-continued","source":"api_server","title":"Demo","model":"default-model","billing_provider":"provider-default","parent_session_id":"sess-1","started_at":1700000300.0,"last_active":1700000300.0,"message_count":2,"pinned":false,"archived":false}"#;

                    let (status, response_body) = match (method, path) {
                        ("POST", "/api/sessions/sess-1/model") => (
                            "200 OK",
                            r#"{"object":"hermes.session.model_lock","session_id":"sess-1","runtime":{"model_lock":"accepted"}}"#.to_string(),
                        ),
                        ("POST", "/api/sessions/sess-missing/model") => (
                            "404 Not Found",
                            r#"{"error":{"message":"Session not found"}}"#.to_string(),
                        ),
                        ("POST", "/v1/runs") => {
                            if let Ok(parsed) = serde_json::from_str::<Value>(body) {
                                recorded.lock().unwrap().push(parsed);
                            }
                            ("202 Accepted", r#"{"run_id":"run-1","status":"queued"}"#.to_string())
                        }
                        ("POST", "/api/sessions/sess-1/fork") => {
                            ("201 Created", format!(r#"{{"session":{FORK}}}"#))
                        }
                        ("POST", "/api/sessions") => (
                            "201 Created",
                            r#"{"session":{"id":"sess-new","source":"api_server","title":"New","started_at":1700000400.0,"last_active":1700000400.0,"message_count":0,"pinned":false,"archived":false}}"#.to_string(),
                        ),
                        ("GET", "/api/sessions/sess-1") => {
                            ("200 OK", format!(r#"{{"session":{SESSION}}}"#))
                        }
                        ("GET", p) if p.starts_with("/api/sessions") => (
                            "200 OK",
                            format!(
                                r#"{{"object":"list","data":[{SESSION},{CONTINUED}],"limit":50,"offset":0,"has_more":false}}"#
                            ),
                        ),
                        ("DELETE", "/api/sessions/sess-1") => {
                            ("200 OK", r#"{"deleted":true}"#.to_string())
                        }
                        _ => ("404 Not Found", r#"{"error":{"message":"Not found"}}"#.to_string()),
                    };
                    let response = format!(
                        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                        response_body.len()
                    );
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });

        let cfg = test_config(format!("http://{addr}"));
        let secrets = Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret"),
        );
        let temp_dir = std::env::temp_dir().join(format!(
            "iris-session-models-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let store_path = temp_dir.join("session-models.json");
        let client =
            GatewayClient::with_local_stores(secrets.clone(), None, Some(store_path.clone()));
        let last_run_body = || run_bodies.lock().unwrap().last().cloned().expect("a run body");
        let run = serde_json::json!({ "session_id": "sess-1", "input": "Hi" });

        // Before a choice, a run names no model and the session shows what the gateway reports.
        client.start_run(&cfg, "agent-root", &run, None).await.expect("start_run");
        assert!(last_run_body().get("model").is_none());
        let before = client.get_session(&cfg, "agent-root", "sess-1").await.expect("get");
        assert_eq!(before.model.as_deref(), Some("default-model"));
        assert_eq!(before.reasoning_effort, None);

        client
            .set_session_model(
                &cfg,
                "agent-root",
                "sess-1",
                &serde_json::json!({
                    "provider": "provider-alpha",
                    "model": "alpha-small",
                    "model_options": { "reasoning_effort": "high" },
                }),
            )
            .await
            .expect("set_session_model");

        // Every later run of the session names the chosen model, not only the next one.
        for _ in 0..3 {
            client.start_run(&cfg, "agent-root", &run, None).await.expect("start_run");
            let sent = last_run_body();
            assert_eq!(sent["model"], "alpha-small");
            assert_eq!(sent["provider"], "provider-alpha");
            assert_eq!(sent["model_options"]["reasoning_effort"], "high");
            assert_eq!(sent["input"], "Hi");
        }

        // The session shows the choice although the gateway still reports its default, on a
        // single fetch and across a list refresh.
        let fetched = client.get_session(&cfg, "agent-root", "sess-1").await.expect("get");
        assert_eq!(fetched.model.as_deref(), Some("alpha-small"));
        assert_eq!(fetched.provider.as_deref(), Some("provider-alpha"));
        // And the reasoning effort its runs are sent with.
        assert_eq!(fetched.reasoning_effort.as_deref(), Some("high"));
        let listed = client
            .list_sessions(&cfg, "agent-root", &SessionListQuery::default())
            .await
            .expect("list");
        let row = listed.sessions.iter().find(|s| s.id == "sess-1").unwrap();
        assert_eq!(row.model.as_deref(), Some("alpha-small"));
        assert_eq!(row.provider.as_deref(), Some("provider-alpha"));
        // A session continued from it under a new id keeps the model and the effort.
        let continued = listed.sessions.iter().find(|s| s.id == "sess-continued").unwrap();
        assert_eq!(continued.model.as_deref(), Some("alpha-small"));
        assert_eq!(continued.reasoning_effort.as_deref(), Some("high"));

        // A choice without a provider is not shown beside the provider of the last turn.
        client
            .session_models
            .remember("agent-root", "sess-continued", SessionModelChoice::new("alpha-large", None, None).unwrap());
        let listed = client
            .list_sessions(&cfg, "agent-root", &SessionListQuery::default())
            .await
            .expect("list");
        let continued = listed.sessions.iter().find(|s| s.id == "sess-continued").unwrap();
        assert_eq!(continued.model.as_deref(), Some("alpha-large"));
        assert_eq!(continued.provider, None);
        assert_eq!(continued.reasoning_effort, None);

        // A choice the gateway refused is not remembered.
        assert!(client
            .set_session_model(
                &cfg,
                "agent-root",
                "sess-missing",
                &serde_json::json!({ "provider": "provider-alpha", "model": "alpha-small" }),
            )
            .await
            .is_err());
        assert!(client.session_model_choice("agent-root", "sess-missing").is_none());

        // After an app restart the choice is still shown and still sent.
        let restarted =
            GatewayClient::with_local_stores(secrets.clone(), None, Some(store_path.clone()));
        let after_restart = restarted.get_session(&cfg, "agent-root", "sess-1").await.expect("get");
        assert_eq!(after_restart.model.as_deref(), Some("alpha-small"));
        restarted.start_run(&cfg, "agent-root", &run, None).await.expect("start_run");
        assert_eq!(last_run_body()["model"], "alpha-small");

        // A fork of the session keeps the model, on screen and in its runs.
        let forked = restarted
            .fork_session(&cfg, "agent-root", "sess-1")
            .await
            .expect("fork_session");
        assert_eq!(forked.id, "sess-fork");
        assert_eq!(forked.model.as_deref(), Some("alpha-small"));
        assert_eq!(forked.reasoning_effort.as_deref(), Some("high"));
        restarted
            .start_run(
                &cfg,
                "agent-root",
                &serde_json::json!({ "session_id": "sess-fork", "input": "Hi" }),
                None,
            )
            .await
            .expect("start_run");
        assert_eq!(last_run_body()["model"], "alpha-small");
        assert_eq!(last_run_body()["provider"], "provider-alpha");

        // A new session's starting model is its first choice.
        let created = restarted
            .create_session(
                &cfg,
                "agent-root",
                &CreateSessionRequest {
                    model: Some("alpha-large".to_string()),
                    provider: Some("provider-alpha".to_string()),
                    ..Default::default()
                },
            )
            .await
            .expect("create_session");
        assert_eq!(created.model.as_deref(), Some("alpha-large"));
        restarted
            .start_run(
                &cfg,
                "agent-root",
                &serde_json::json!({ "session_id": "sess-new", "input": "Hi" }),
                None,
            )
            .await
            .expect("start_run");
        assert_eq!(last_run_body()["model"], "alpha-large");

        // Deleting the session forgets its choice.
        restarted
            .delete_session(&cfg, "agent-root", "sess-1")
            .await
            .expect("delete_session");
        assert!(restarted.session_model_choice("agent-root", "sess-1").is_none());

        let _ = std::fs::remove_dir_all(&temp_dir);
        handle.abort();
    }
}

#[cfg(test)]
mod platform_issue_tests {
    use super::platform_issues;
    use serde_json::json;

    #[test]
    fn lists_failed_platforms_with_their_reason() {
        let platforms = json!({
            "api_server": {"state": "connected"},
            "sms": {"state": "fatal", "error_code": "sms_missing_phone_number",
                    "error_message": "phone number\n not set"},
            "chat": {"state": "FATAL", "error_code": "duplicate_credential", "error_message": ""},
            "mail": {"state": "retrying"},
            "odd": "not an object",
        });
        let issues = platform_issues(Some(&platforms));
        assert_eq!(issues.len(), 2);
        assert!(issues.contains(&"sms: phone number not set".to_string()));
        assert!(issues.contains(&"chat: duplicate_credential".to_string()));
    }

    #[test]
    fn nothing_to_report_without_failed_platforms() {
        assert!(platform_issues(None).is_empty());
        assert!(platform_issues(Some(&json!([]))).is_empty());
        assert!(platform_issues(Some(&json!({"api_server": {"state": "connected"}}))).is_empty());
    }

    #[test]
    fn long_reasons_and_long_lists_are_cut() {
        let mut map = serde_json::Map::new();
        for i in 0..12 {
            map.insert(format!("p{i}"), json!({"state": "fatal", "error_message": "x".repeat(400)}));
        }
        let issues = platform_issues(Some(&serde_json::Value::Object(map)));
        assert_eq!(issues.len(), 8);
        assert!(issues.iter().all(|i| i.chars().count() < 160));
    }
}
