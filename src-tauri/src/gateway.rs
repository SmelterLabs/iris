use crate::config::{AgentConfig, HostConfig, HostTransportMode, IrisConfig};
use crate::gateway_answers::{
    parse_json, read_body, read_json_body, read_upload_answer, MAX_ANSWER_BYTES, MAX_HEALTH_BYTES,
    MAX_MESSAGES_BYTES, MAX_SESSION_ID_BYTES, UPLOAD_ANSWER_DEADLINE,
};
use crate::native_gateway::path_segment;
use crate::secrets::{SecretError, SecretStore};
use crate::session_models::{SessionModelChoice, SessionModelStore};
use futures_util::future::join_all;
use futures_util::StreamExt;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use reqwest::{Client, Method, RequestBuilder, StatusCode};
use rusqlite::{params_from_iter, Connection, OpenFlags};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalCoverageStatus {
    Current,
    Unsupported,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentApprovalCoverage {
    pub agent_id: String,
    pub host_id: String,
    pub status: ApprovalCoverageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingApprovalsResponse {
    pub approvals: Vec<GatewayPendingApproval>,
    #[serde(default)]
    pub coverage: Vec<AgentApprovalCoverage>,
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
    /// Installed `iris-gateway-bridge` version and currency across this host's profiles.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_plugin: Option<crate::bridge_plugin::HostBridgePluginStatus>,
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
    #[serde(default)]
    pub fast: Option<bool>,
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
    /// `Some(flag)` when the gateway explicitly reported pagination completeness (`has_more` or
    /// `total`), or `None` when omitted so callers can fall back to the page-limit heuristic.
    #[serde(skip)]
    pub has_more_known: Option<bool>,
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
    /// Per-agent pagination flag (`true` when more sessions exist beyond this response, or when
    /// served from a startup cache that may be incomplete).
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub has_more_by_agent: HashMap<String, bool>,
    /// The state and the open approvals of the one host that was asked for; absent when every
    /// host was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub health: Option<HostHealthStatus>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approvals: Option<Vec<GatewayPendingApproval>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval_coverage: Option<Vec<AgentApprovalCoverage>>,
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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

impl SseFrame {
    /// The number of the event in its run, as the frontend reads it (`parseSeq` in `runs.ts`).
    pub fn seq(&self) -> Option<i64> {
        let id = self.id.as_deref().and_then(|id| id.trim().parse().ok());
        id.or_else(|| self.json.as_ref()?.get("seq")?.as_i64())
    }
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

/// Longest texts of a session that are kept. A title or preview is one line in a list, so it is
/// cut; a path or model id that is cut would name something else, so it is left out instead.
const MAX_PREVIEW_CHARS: usize = 1000;
const MAX_TITLE_CHARS: usize = 500;
const MAX_PATH_BYTES: usize = 4096;
const MAX_NAME_BYTES: usize = 512;
/// Rows a gateway may add to a page of sessions beyond those asked for (pinned ones, say).
const MAX_EXTRA_SESSIONS: usize = 2000;

impl RawSession {
    /// The session as Iris takes it in: with texts of a sensible length, or refused when its id
    /// is not one Iris could keep.
    fn admit(mut self) -> Result<Self, GatewayError> {
        if self.id.len() > MAX_SESSION_ID_BYTES {
            return Err(GatewayError::Http("the gateway sent an invalid session id".to_string()));
        }
        for (text, max_chars) in
            [(&mut self.preview, MAX_PREVIEW_CHARS), (&mut self.title, MAX_TITLE_CHARS)]
        {
            if let Some(long) = text.as_mut().filter(|t| t.len() > max_chars) {
                *long = truncate_chars(long.trim(), max_chars);
            }
        }
        for (text, max_bytes) in [
            (&mut self.cwd, MAX_PATH_BYTES),
            (&mut self.git_repo_root, MAX_PATH_BYTES),
            (&mut self.git_branch, MAX_NAME_BYTES),
            (&mut self.model, MAX_NAME_BYTES),
            (&mut self.billing_provider, MAX_NAME_BYTES),
            (&mut self.source, MAX_NAME_BYTES),
            (&mut self.parent_session_id, MAX_SESSION_ID_BYTES),
        ] {
            if text.as_ref().is_some_and(|t| t.len() > max_bytes) {
                *text = None;
            }
        }
        Ok(self)
    }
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
    has_more: Option<bool>,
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

/// Most one subscription to a run's events delivers, each event counted with a flat size on top.
/// It bounds what can queue up for a window that takes events slower than a gateway sends them.
const MAX_STREAM_BYTES: usize = 128 * 1024 * 1024;
const STREAM_EVENT_BYTES: usize = 256;
/// How long a gateway may take to open the stream of a run's events.
const STREAM_OPEN_DEADLINE: Duration = Duration::from_secs(60);
/// Maximum simultaneous attachment uploads Iris sends to one gateway host. Strictly below the
/// companion bridge plugin's `MAX_CONCURRENT_UPLOADS` (4) so attaching up to 20 files at once
/// queues smoothly instead of hitting HTTP 429.
const MAX_PARALLEL_HOST_UPLOADS: usize = 3;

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
    /// Per run followed over `/v1/runs/{id}/events` (`<agentId>:<runId>`), the number of the
    /// last event sent on to the clients.
    run_positions: Mutex<HashMap<String, i64>>,
    /// Per-host concurrency semaphores for bridge attachment uploads (`normalized base_url`).
    upload_semaphores: Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>,
}

impl GatewayClient {
    pub fn run_position(&self, agent_id: &str, run_id: &str) -> Option<i64> {
        self.run_positions.lock().ok()?.get(&format!("{agent_id}:{run_id}")).copied()
    }

    /// The run is followed from now on, after the event `last_event_id`.
    pub fn set_run_position(&self, agent_id: &str, run_id: &str, last_event_id: Option<&str>) {
        let seq = last_event_id.and_then(|id| id.trim().parse().ok()).unwrap_or(-1);
        if let Ok(mut positions) = self.run_positions.lock() {
            positions.insert(format!("{agent_id}:{run_id}"), seq);
        }
    }

    pub fn advance_run_position(&self, agent_id: &str, run_id: &str, frame: &SseFrame) {
        let Some(seq) = frame.seq() else { return };
        if let Ok(mut positions) = self.run_positions.lock() {
            if let Some(position) = positions.get_mut(&format!("{agent_id}:{run_id}")) {
                *position = seq.max(*position);
            }
        }
    }

    pub fn forget_run_position(&self, agent_id: &str, run_id: &str) {
        if let Ok(mut positions) = self.run_positions.lock() {
            positions.remove(&format!("{agent_id}:{run_id}"));
        }
    }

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
        // Neither client follows redirects: whoever answers would choose the address and route of
        // the next request.
        let http = crate::loopback::configure_client(Client::builder())
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(4))
            .timeout(Duration::from_secs(20))
            .pool_idle_timeout(Duration::from_secs(60))
            .build()
            .expect("reqwest client builds");

        let stream_http = crate::loopback::configure_client(Client::builder())
            .redirect(reqwest::redirect::Policy::none())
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
            run_positions: Mutex::default(),
            upload_semaphores: Mutex::default(),
        }
    }

    async fn acquire_upload_slot(&self, host_base_url: &str) -> tokio::sync::OwnedSemaphorePermit {
        let sem = {
            let mut map = self
                .upload_semaphores
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let key = host_base_url.trim().trim_end_matches('/').to_ascii_lowercase();
            Arc::clone(
                map.entry(key)
                    .or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(MAX_PARALLEL_HOST_UPLOADS))),
            )
        };
        sem.acquire_owned().await.expect("upload semaphore is never closed")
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
            session.fast = choice.fast();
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
        let mut raw = serde_json::from_value::<RawSession>(raw_value)?.admit()?;
        if needs_local_meta(&raw) {
            if let Some(meta) = read_local_session_metadata_for_id(host, agent, &raw.id) {
                apply_local_meta(&mut raw, &meta);
            }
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
            .filter_map(|v| serde_json::from_value::<RawSession>(v).ok()?.admit().ok())
            .collect();
        if prune_orphans {
            let live_ids: HashSet<&str> = raw_list.iter().map(|s| s.id.as_str()).collect();
            self.prune_orphan_session_cwds(&agent.id, &live_ids);
        }
        let missing_ids: Vec<&str> = raw_list
            .iter()
            .filter(|s| needs_local_meta(s))
            .map(|s| s.id.as_str())
            .collect();
        let local_meta = read_local_session_metadata_for_ids(host, agent, &missing_ids);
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
        if trimmed.is_empty()
            || session_id.trim().is_empty()
            || session_id.len() > MAX_SESSION_ID_BYTES
        {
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

    #[cfg(test)]
    pub fn with_test_http(secrets: Arc<dyn SecretStore>, http: Client) -> Self {
        Self {
            http: http.clone(),
            stream_http: http,
            secrets,
            session_cwds: Mutex::new(BTreeMap::new()),
            session_cwds_path: None,
            session_models: SessionModelStore::load(None),
            run_positions: Mutex::new(HashMap::new()),
            upload_semaphores: Mutex::new(HashMap::new()),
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

    /// Resolves `(host, url, query)` for raw bridge HTTP calls (`agent_call_raw`,
    /// `agent_get_bytes`, `agent_upload`).
    ///
    /// - `LegacyHttpApi` / `LocalNative`: uses `<base>/p/<profile><path>`.
    /// - `RemoteNative`: uses the validated `https://` root `<base><path>` with `?profile=<name>`
    ///   (matching Hermes's unified HTTPS webapp listener contract).
    fn resolve_agent_raw_target<'a>(
        &self,
        cfg: &'a IrisConfig,
        agent_id: &str,
        path: &str,
        query: &[(&str, &str)],
    ) -> Result<(&'a HostConfig, String, Vec<(String, String)>), GatewayError> {
        let (agent, host, legacy_base_url) = self.resolve_agent(cfg, agent_id)?;
        let mut owned_query: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| ((*k).to_string(), (*v).to_string()))
            .collect();
        if host.transport_mode() == HostTransportMode::RemoteNative {
            let clean_base =
                crate::session_link::ticket_client::validate_remote_native_base_url(&host.base_url)
                    .map_err(GatewayError::Http)?;
            if let Some(profile) = agent
                .profile
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default"))
            {
                if !owned_query.iter().any(|(k, _)| k == "profile") {
                    owned_query.push(("profile".to_string(), profile.to_string()));
                }
            }
            Ok((host, format!("{clean_base}{path}"), owned_query))
        } else {
            Ok((host, format!("{legacy_base_url}{path}"), owned_query))
        }
    }

    fn authed_request(
        &self,
        client: &Client,
        method: Method,
        url: &str,
        host: &HostConfig,
    ) -> Result<RequestBuilder, GatewayError> {
        if host.transport_mode() == HostTransportMode::RemoteNative {
            crate::session_link::ticket_client::validate_remote_native_base_url(&host.base_url)
                .map_err(GatewayError::Http)?;
            if !url.to_ascii_lowercase().starts_with("https://") {
                return Err(GatewayError::Http(
                    "Remote native gateway connections require an https:// address.".to_string(),
                ));
            }
            let token = self.resolve_token(host)?;
            return Ok(client.request(method, url).header(
                crate::session_link::ticket_client::SESSION_TOKEN_HEADER,
                token,
            ));
        }
        let token = self.resolve_token(host)?;
        Ok(client
            .request(method, url)
            .header(AUTHORIZATION, format!("Bearer {token}")))
    }

    async fn send_json<T: serde::de::DeserializeOwned>(
        req: RequestBuilder,
    ) -> Result<T, GatewayError> {
        Self::read_json(crate::loopback::send(req).await?, MAX_ANSWER_BYTES).await
    }

    async fn read_json<T: serde::de::DeserializeOwned>(
        resp: reqwest::Response,
        max_bytes: usize,
    ) -> Result<T, GatewayError> {
        let status = resp.status();
        if !status.is_success() {
            let bytes = read_error_body(resp, ERROR_BODY_DEADLINE).await;
            let message = extract_error_message(&bytes, status);
            return Err(GatewayError::Api {
                status: status.as_u16(),
                message,
            });
        }
        read_json_body(resp, max_bytes).await
    }

    pub async fn host_health(&self, cfg: &IrisConfig, host_id: &str) -> HostHealthStatus {
        self.host_health_with_timeout(cfg, host_id, HEALTH_TIMEOUT).await
    }

    async fn host_health_with_timeout(
        &self,
        cfg: &IrisConfig,
        host_id: &str,
        timeout: Duration,
    ) -> HostHealthStatus {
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
                bridge_plugin: None,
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

        let mut req = self.http.get(&url).timeout(timeout);
        if let Some(tok) = &token_opt {
            req = req.header(AUTHORIZATION, format!("Bearer {tok}"));
        }

        match crate::loopback::send(req).await {
            Ok(resp) => {
                let status_code = resp.status();
                let latency_ms = started.elapsed().as_millis() as u64;
                if status_code.is_success() {
                    let parsed: Result<RawHealth, _> =
                        read_json_body(resp, MAX_HEALTH_BYTES).await;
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
                                bridge_plugin: None,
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
                            bridge_plugin: None,
                        },
                    }
                } else {
                    let body = read_error_body(resp, ERROR_BODY_DEADLINE.min(timeout)).await;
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
                        bridge_plugin: None,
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
                bridge_plugin: None,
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

        let mut raw: RawSessionList = Self::send_json(req).await?;
        let most = query.limit.unwrap_or(0) as usize + MAX_EXTRA_SESSIONS;
        if raw.data.len() > most {
            raw.data.truncate(most);
            raw.has_more = Some(true);
        }
        raw.data = raw.data.into_iter().filter_map(|s| s.admit().ok()).collect();
        let has_more_known = raw.has_more;
        let has_more = has_more_known.unwrap_or(false);
        let is_complete_list = match has_more_known {
            Some(more) => !more,
            None => query.limit.is_none_or(|l| raw.data.len() < l as usize),
        };
        let is_full_unfiltered = query.offset.unwrap_or(0) == 0
            && is_complete_list
            && query.source.is_none()
            && query.title.is_none()
            && query.include_hidden != Some(false);
        if is_full_unfiltered {
            let live_ids: HashSet<&str> = raw.data.iter().map(|s| s.id.as_str()).collect();
            self.prune_orphan_session_cwds(&agent.id, &live_ids);
        }
        let missing_ids: Vec<&str> = raw
            .data
            .iter()
            .filter(|s| needs_local_meta(s))
            .map(|s| s.id.as_str())
            .collect();
        let local_meta = read_local_session_metadata_for_ids(host, agent, &missing_ids);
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
            has_more,
            has_more_known,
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
                    Ok(page) => Ok((page.agent_id, page.has_more_known, page.sessions)),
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
        let mut has_more_by_agent = HashMap::new();
        for res in results {
            match res {
                Ok((agent_id, has_more_known, mut list)) => {
                    if let Some(has_more) = has_more_known {
                        has_more_by_agent.insert(agent_id, has_more);
                    }
                    sessions.append(&mut list);
                }
                Err(err) => errors.push(err),
            }
        }
        AllSessionsResponse {
            sessions,
            errors,
            has_more_by_agent,
            health: None,
            approvals: None,
            approval_coverage: None,
        }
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
        env.session = env.session.admit()?;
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
        let url = format!("{base_url}/api/sessions/{}", session_segment(session_id)?);
        let req = self.authed_request(&self.http, Method::GET, &url, host)?;
        let env: RawSessionEnvelope = Self::send_json(req).await?;
        let mut raw = env.session.admit()?;
        if needs_local_meta(&raw) {
            if let Some(meta) = read_local_session_metadata_for_id(host, agent, &raw.id) {
                apply_local_meta(&mut raw, &meta);
            }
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
        let url = format!("{base_url}/api/sessions/{}", session_segment(session_id)?);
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
        let mut raw = env.session.admit()?;
        if needs_local_meta(&raw) {
            if let Some(meta) = read_local_session_metadata_for_id(host, agent, &raw.id) {
                apply_local_meta(&mut raw, &meta);
            }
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
        let url = format!("{base_url}/api/sessions/{}", session_segment(session_id)?);
        let req = self.authed_request(&self.http, Method::DELETE, &url, host)?;
        let resp = crate::loopback::send(req).await?;
        let status = resp.status();
        if !status.is_success() {
            let bytes = read_error_body(resp, ERROR_BODY_DEADLINE).await;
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
        let url = format!("{base_url}/api/sessions/{}/fork", session_segment(session_id)?);
        let req = self
            .authed_request(&self.http, Method::POST, &url, host)?
            .header(CONTENT_TYPE, "application/json")
            .json(&serde_json::json!({}));
        let env: RawSessionEnvelope = Self::send_json(req).await?;
        Ok(self.finish_fork(env.session.admit()?, agent, cfg, session_id))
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
        Ok(self.finish_fork(reply.session.admit()?, agent, cfg, session_id))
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
        let url = format!("{base_url}/api/sessions/{}/messages", session_segment(session_id)?);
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
        let response = crate::loopback::send(req).await?;
        let revision = response.headers().get(FORK_REVISION).cloned();
        let mut page: Value = Self::read_json(response, MAX_MESSAGES_BYTES).await?;
        if let Some(obj) = page.as_object_mut() {
            obj.remove("forkRevision");
            if let Some(value) = revision.as_ref().and_then(|v| v.to_str().ok()) {
                obj.insert("forkRevision".into(), Value::String(value.into()));
            }
        }
        strip_unused_message_columns(&mut page);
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
        let client = CLIENT.get_or_init(|| crate::loopback::configure_client(Client::builder())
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
        let resp = crate::loopback::send(
            self.authed_request(&self.http, Method::GET, &url, host)?
                .query(query),
        )
        .await?;
        let status = resp.status().as_u16();
        let bytes = read_body(resp, MAX_ANSWER_BYTES).await?;
        Ok((status, parse_json(&bytes, MAX_ANSWER_BYTES).unwrap_or(Value::Null)))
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
        let (host, url, owned_query) =
            self.resolve_agent_raw_target(cfg, agent_id, path, query)?;
        let resp = crate::loopback::send(
            self.authed_request(&self.http, method, &url, host)?
                .query(&owned_query),
        )
        .await?;
        let status = resp.status().as_u16();
        let bytes = read_body(resp, MAX_ANSWER_BYTES).await?;
        Ok((status, parse_json(&bytes, MAX_ANSWER_BYTES).unwrap_or(Value::Null)))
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
            crate::loopback::configure_client(Client::builder())
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .read_timeout(Duration::from_secs(20))
                .build()
                .expect("media client builds")
        });
        let (url, owned_query) = if host.transport_mode() == HostTransportMode::RemoteNative {
            let clean_base =
                crate::session_link::ticket_client::validate_remote_native_base_url(&host.base_url)
                    .map_err(GatewayError::Http)?;
            let mut owned: Vec<(String, String)> = query
                .iter()
                .map(|(k, v)| ((*k).to_string(), v.clone()))
                .collect();
            let suffix = base.trim_end_matches('/').strip_prefix(&clean_base);
            if let Some(profile) = suffix
                .and_then(|s| s.strip_prefix("/p/"))
                .map(str::trim)
                .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default"))
            {
                if !owned.iter().any(|(k, _)| k == "profile") {
                    owned.push(("profile".to_string(), profile.to_string()));
                }
            }
            (format!("{clean_base}{route}"), owned)
        } else {
            let owned: Vec<(String, String)> = query
                .iter()
                .map(|(k, v)| ((*k).to_string(), v.clone()))
                .collect();
            (format!("{base}{route}"), owned)
        };
        Ok(crate::loopback::send(
            self.authed_request(client, Method::GET, &url, host)?
                .query(&owned_query)
                .header("Range", range)
                .header("Accept-Encoding", "identity"),
        )
        .await?)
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
        let (host, url, owned_query) =
            self.resolve_agent_raw_target(cfg, agent_id, path, query)?;
        let request = crate::loopback::send(
            self.authed_request(&self.stream_http, Method::GET, &url, host)?
                .query(&owned_query),
        );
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
        let (host, url, owned_query) =
            self.resolve_agent_raw_target(cfg, agent_id, path, query)?;
        let _upload_slot = self.acquire_upload_slot(&host.base_url).await;
        let resp = crate::loopback::send(
            self.authed_request(&self.stream_http, Method::PUT, &url, host)?
                .query(&owned_query)
                .header(CONTENT_TYPE, "application/octet-stream")
                .body(body),
        )
        .await?;
        let status = resp.status().as_u16();
        Ok((status, read_upload_answer(resp, UPLOAD_ANSWER_DEADLINE).await?))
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
        let url = format!("{base_url}/api/sessions/{}/model", session_segment(session_id)?);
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
        let url = format!("{base_url}/v1/runs/{}", run_segment(run_id)?);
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
        let url = format!("{base_url}/v1/runs/{}/{action}", run_segment(run_id)?);
        let req = self
            .authed_request(&self.stream_http, Method::POST, &url, host)?
            .timeout(Duration::from_secs(45))
            .header(CONTENT_TYPE, "application/json")
            .json(body);
        Self::send_json(req).await
    }

    /// Fetch pending approvals for one agent and capture the bridge plugin metadata reported by
    /// `GET /api/iris/approvals` (or `/p/<profile>/api/iris/approvals`) from the same response.
    pub(crate) async fn list_agent_pending_approvals_with_bridge(
        &self,
        cfg: &IrisConfig,
        agent_id: &str,
    ) -> Result<(Vec<GatewayPendingApproval>, crate::bridge_plugin::ProfileBridgeProbe), String> {
        let (agent, host, base_url) = self
            .resolve_agent(cfg, agent_id)
            .map_err(|e| e.to_string())?;
        let host_id = agent.host_id.clone();
        let url = format!("{base_url}/api/iris/approvals");
        let req = self
            .authed_request(&self.http, Method::GET, &url, host)
            .map_err(|e| e.to_string())?;
        let raw = match Self::send_json::<Value>(req.timeout(Duration::from_secs(4))).await {
            Ok(raw) => raw,
            Err(GatewayError::Api { status, .. }) if matches!(status, 404 | 405 | 501) => {
                return Ok((Vec::new(), crate::bridge_plugin::ProfileBridgeProbe::NotInstalled));
            }
            Err(err) => return Err(err.to_string()),
        };
        let probe = crate::bridge_plugin::extract_bridge_probe(&raw);
        let env: RawApprovalsEnvelope =
            serde_json::from_value(raw).map_err(|e| e.to_string())?;
        let approvals = env
            .approvals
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
            .collect();
        Ok((approvals, probe))
    }

    /// Probe the root profile's bridge plugin on a legacy HTTP host that has no configured agents.
    pub(crate) async fn probe_host_root_bridge(
        &self,
        cfg: &IrisConfig,
        host_id: &str,
    ) -> crate::bridge_plugin::ProfileBridgeProbe {
        let Some(host) = cfg.hosts.iter().find(|h| h.id == host_id) else {
            return crate::bridge_plugin::ProfileBridgeProbe::Unknown;
        };
        let base_url = host.base_url.trim_end_matches('/');
        let url = format!("{base_url}/api/iris/approvals");
        let Ok(req) = self.authed_request(&self.http, Method::GET, &url, host) else {
            return crate::bridge_plugin::ProfileBridgeProbe::Unknown;
        };
        match Self::send_json::<Value>(req.timeout(Duration::from_secs(4))).await {
            Ok(raw) => crate::bridge_plugin::extract_bridge_probe(&raw),
            Err(GatewayError::Api { status, .. }) if matches!(status, 404 | 405 | 501) => {
                crate::bridge_plugin::ProfileBridgeProbe::NotInstalled
            }
            Err(_) => crate::bridge_plugin::ProfileBridgeProbe::Unknown,
        }
    }

    /// Authenticated JSON request to a root-level bridge route on a host (e.g.
    /// `/api/iris/bridge/update`). Uses the host's configured bearer token from the OS secret store.
    pub(crate) async fn host_bridge_json(
        &self,
        cfg: &IrisConfig,
        host_id: &str,
        method: Method,
        path: &str,
        body: Option<&Value>,
        timeout: Duration,
    ) -> Result<Value, GatewayError> {
        let host = cfg
            .hosts
            .iter()
            .find(|h| h.id == host_id)
            .ok_or_else(|| GatewayError::Http(format!("unknown host id '{host_id}'")))?;
        let base_url = host.base_url.trim_end_matches('/');
        let rel = if path.starts_with('/') {
            path.to_string()
        } else {
            format!("/{path}")
        };
        let url = format!("{base_url}{rel}");
        let mut req = self
            .authed_request(&self.http, method, &url, host)?
            .timeout(timeout);
        if let Some(payload) = body {
            req = req
                .header(CONTENT_TYPE, "application/json")
                .json(payload);
        }
        Self::send_json(req).await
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
    ///
    /// An event past `MAX_ANSWER_BYTES` ends the stream with an error. After `MAX_STREAM_BYTES`
    /// the stream ends as if the server had closed it: whoever still follows the run subscribes
    /// again from the last event, once it has taken in those before.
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
        let url = format!("{base_url}/v1/runs/{}/events", run_segment(run_id)?);
        let mut req = self
            .authed_request(&self.stream_http, Method::GET, &url, host)?
            .header(ACCEPT, "text/event-stream");
        if let Some(last_id) = last_event_id.filter(|s| !s.trim().is_empty()) {
            req = req.header("Last-Event-ID", last_id.trim());
        }

        // The stream itself may be silent for as long as a tool runs, but it opens at once.
        let resp = tokio::time::timeout(STREAM_OPEN_DEADLINE, crate::loopback::send(req))
            .await
            .map_err(|_| GatewayError::Stream("the gateway did not answer in time".to_string()))??;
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
        let mut delivered = 0;

        while let Some(chunk) = stream.next().await {
            let bytes = chunk.map_err(|e| GatewayError::Stream(e.to_string()))?;
            delivered += bytes.len();
            for frame in parser.push_bytes(&bytes) {
                delivered += STREAM_EVENT_BYTES;
                if !on_event(frame) {
                    return Ok(());
                }
            }
            if parser.too_large {
                return Err(GatewayError::Stream(format!(
                    "an event is over the limit of {MAX_ANSWER_BYTES} bytes"
                )));
            }
            if delivered > MAX_STREAM_BYTES {
                return Ok(());
            }
        }

        if let Some(frame) = parser.finish() {
            let _ = on_event(frame);
        }
        Ok(())
    }
}

fn session_segment(session_id: &str) -> Result<String, GatewayError> {
    path_segment("session", session_id).map_err(GatewayError::Http)
}

fn run_segment(run_id: &str) -> Result<String, GatewayError> {
    path_segment("run", run_id).map_err(GatewayError::Http)
}

/// Provider-internal and database-bookkeeping columns on `GET /api/sessions/{id}/messages`
/// rows that Iris never reads. Dropped in one place for desktop and web before returning a
/// page; unknown new columns pass through untouched.
const UNUSED_MESSAGE_COLUMNS: &[&str] = &[
    "codex_reasoning_items",
    "reasoning_details",
    "api_content",
    "codex_message_items",
    "platform_message_id",
    "effect_disposition",
    "active",
    "compacted",
    "observed",
];

pub(crate) fn strip_unused_message_columns(page: &mut Value) {
    fn strip_rows(rows: &mut [Value]) {
        for row in rows {
            let Some(obj) = row.as_object_mut() else {
                continue;
            };
            for key in UNUSED_MESSAGE_COLUMNS {
                obj.remove(*key);
            }
        }
    }
    match page {
        Value::Array(rows) => strip_rows(rows),
        Value::Object(obj) => {
            for key in ["messages", "data"] {
                if let Some(rows) = obj.get_mut(key).and_then(Value::as_array_mut) {
                    strip_rows(rows);
                }
            }
        }
        _ => {}
    }
}

/// Incremental Server-Sent Events parser supporting LF and CRLF framing,
/// multi-line `data:` fields, and comment/keepalive lines.
///
/// It holds at most [`MAX_ANSWER_BYTES`] of an unfinished frame. Past that it drops what it
/// holds, sets `too_large` and ignores the rest of the stream.
#[derive(Debug, Default)]
pub struct SseParser {
    /// The start of a line whose end has not arrived yet; never holds a newline.
    buffer: String,
    /// Incomplete trailing UTF-8 byte sequence carried between network chunks (at most 3 bytes).
    utf8_tail: [u8; 4],
    utf8_tail_len: usize,
    event: Option<String>,
    id: Option<String>,
    data: Option<String>,
    /// Bytes of the field lines read since the last blank line.
    frame_bytes: usize,
    too_large: bool,
}

impl SseParser {
    /// Feed raw network bytes into the SSE parser, preserving multi-byte UTF-8 characters
    /// that are split across TCP/TLS chunk boundaries.
    pub fn push_bytes(&mut self, bytes: &[u8]) -> Vec<SseFrame> {
        if self.too_large || bytes.is_empty() {
            return Vec::new();
        }
        let mut combined: Vec<u8> = Vec::with_capacity(self.utf8_tail_len + bytes.len());
        if self.utf8_tail_len > 0 {
            combined.extend_from_slice(&self.utf8_tail[..self.utf8_tail_len]);
            self.utf8_tail_len = 0;
        }
        combined.extend_from_slice(bytes);

        let mut frames = Vec::new();
        let mut slice = combined.as_slice();
        while !slice.is_empty() && !self.too_large {
            match std::str::from_utf8(slice) {
                Ok(valid) => {
                    frames.extend(self.push(valid));
                    break;
                }
                Err(err) => {
                    let valid_up_to = err.valid_up_to();
                    if valid_up_to > 0 {
                        if let Ok(valid) = std::str::from_utf8(&slice[..valid_up_to]) {
                            frames.extend(self.push(valid));
                        }
                    }
                    let remainder = &slice[valid_up_to..];
                    match err.error_len() {
                        Some(bad_len) => {
                            frames.extend(self.push("\u{FFFD}"));
                            slice = &remainder[bad_len..];
                        }
                        None => {
                            // Incomplete UTF-8 sequence at end of chunk (1..=3 bytes); buffer it.
                            let keep = remainder.len().min(self.utf8_tail.len());
                            self.utf8_tail[..keep].copy_from_slice(&remainder[..keep]);
                            self.utf8_tail_len = keep;
                            break;
                        }
                    }
                }
            }
        }
        frames
    }

    pub fn push(&mut self, chunk: &str) -> Vec<SseFrame> {
        let mut frames = Vec::new();
        let mut rest = chunk;
        while let Some(pos) = rest.find('\n').filter(|_| !self.too_large) {
            let (line, after) = (&rest[..pos], &rest[pos + 1..]);
            rest = after;
            if self.buffer.is_empty() {
                self.take_line(line, &mut frames);
            } else {
                let mut whole = std::mem::take(&mut self.buffer);
                whole.push_str(line);
                self.take_line(&whole, &mut frames);
            }
        }
        if !self.too_large {
            self.buffer.push_str(rest);
            if self.frame_bytes + self.buffer.len() > MAX_ANSWER_BYTES {
                self.refuse();
            }
        }
        frames
    }

    fn take_line(&mut self, line: &str, frames: &mut Vec<SseFrame>) {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            frames.extend(self.flush_frame());
            return;
        }
        if line.starts_with(':') {
            // SSE comment / keepalive
            return;
        }
        self.frame_bytes += line.len();
        if self.frame_bytes > MAX_ANSWER_BYTES {
            self.refuse();
            return;
        }
        let (field, value) = match line.split_once(':') {
            Some((k, v)) => (k, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "event" => self.event = Some(value.to_string()),
            "id" => self.id = Some(value.to_string()),
            "data" => match &mut self.data {
                Some(data) => {
                    data.push('\n');
                    data.push_str(value);
                }
                None => self.data = Some(value.to_string()),
            },
            _ => {}
        }
    }

    fn refuse(&mut self) {
        *self = Self { too_large: true, ..Self::default() };
    }

    pub fn finish(&mut self) -> Option<SseFrame> {
        if self.utf8_tail_len > 0 {
            self.utf8_tail_len = 0;
            let _ = self.push("\u{FFFD}");
        }
        if !self.buffer.is_empty() {
            return self.push("\n\n").pop();
        }
        self.flush_frame()
    }

    fn flush_frame(&mut self) -> Option<SseFrame> {
        self.frame_bytes = 0;
        if self.data.is_none() && self.event.is_none() && self.id.is_none() {
            return None;
        }
        let data = self.data.take().unwrap_or_default();
        let json = parse_json(data.as_bytes(), MAX_ANSWER_BYTES).ok();
        Some(SseFrame {
            event: self.event.take(),
            id: self.id.take(),
            data,
            json,
        })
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

/// True when at least one field that `apply_local_meta` can backfill is missing on `raw`.
fn needs_local_meta(raw: &RawSession) -> bool {
    raw.cwd.as_deref().map(str::trim).unwrap_or("").is_empty()
        || raw
            .git_branch
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        || raw
            .git_repo_root
            .as_deref()
            .map(str::trim)
            .unwrap_or("")
            .is_empty()
        || raw.billing_provider.is_none()
        || raw.last_activity_at.is_none()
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

/// Bound variable count per `WHERE id IN (...)` query well below SQLite's default 999 limit.
const LOCAL_META_QUERY_CHUNK: usize = 500;

#[cfg(test)]
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct LocalMetaQueryStats {
    db_opens: usize,
    queries: usize,
    rows_read: usize,
    fullscan_steps: i64,
    vm_steps: i64,
}

#[cfg(test)]
std::thread_local! {
    static LOCAL_META_STATS: std::cell::Cell<LocalMetaQueryStats> =
        const { std::cell::Cell::new(LocalMetaQueryStats {
            db_opens: 0,
            queries: 0,
            rows_read: 0,
            fullscan_steps: 0,
            vm_steps: 0,
        }) };
}

#[cfg(test)]
fn record_local_meta_stmt(stmt: &rusqlite::Statement<'_>, rows_read: usize) {
    let fullscan = i64::from(stmt.get_status(rusqlite::StatementStatus::FullscanStep));
    let vm = i64::from(stmt.get_status(rusqlite::StatementStatus::VmStep));
    LOCAL_META_STATS.with(|cell| {
        let mut s = cell.get();
        s.queries += 1;
        s.rows_read += rows_read;
        s.fullscan_steps += fullscan;
        s.vm_steps += vm;
        cell.set(s);
    });
}

pub(crate) fn local_state_db_path(host: &HostConfig, agent: &AgentConfig) -> Option<PathBuf> {
    if !crate::deploy::is_local_base_url(&host.base_url) {
        return None;
    }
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
    #[cfg(test)]
    LOCAL_META_STATS.with(|cell| {
        let mut s = cell.get();
        s.db_opens += 1;
        cell.set(s);
    });
    let conn = Connection::open_with_flags(
        &db_path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .ok()?;
    let _ = conn.busy_timeout(Duration::from_millis(500));
    Some(conn)
}

/// Reads real session workspace metadata (`cwd`, `git_branch`, `git_repo_root`, `billing_provider`,
/// `last_activity_at`) directly from a local Hermes `state.db` in read-only mode for only the
/// requested session IDs (chunked primary-key lookups, never a full `sessions` table scan).
fn read_local_session_metadata_for_ids(
    host: &HostConfig,
    agent: &AgentConfig,
    session_ids: &[&str],
) -> HashMap<String, LocalSessionMeta> {
    let mut map = HashMap::new();
    if session_ids.is_empty() {
        return map;
    }
    let Some(conn) = open_local_state_db_readonly(host, agent) else {
        return map;
    };

    let mut unique_ids: Vec<&str> = session_ids.to_vec();
    unique_ids.sort_unstable();
    unique_ids.dedup();
    map.reserve(unique_ids.len());

    for chunk in unique_ids.chunks(LOCAL_META_QUERY_CHUNK) {
        let mut sql = String::with_capacity(110 + chunk.len() * 2);
        sql.push_str(
            "SELECT id, cwd, git_branch, git_repo_root, billing_provider, last_activity_at FROM sessions WHERE id IN (",
        );
        for i in 0..chunk.len() {
            if i > 0 {
                sql.push(',');
            }
            sql.push('?');
        }
        sql.push(')');

        let Ok(mut stmt) = conn.prepare(&sql) else {
            return map;
        };

        #[cfg(test)]
        let before_len = map.len();
        {
            let Ok(rows) = stmt.query_map(params_from_iter(chunk.iter().copied()), |row| {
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
        }
        #[cfg(test)]
        record_local_meta_stmt(&stmt, map.len() - before_len);
    }
    map
}

/// Single-row read-only lookup for per-session actions so they never scan the full `sessions` table.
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
    let found = stmt
        .query_row([session_id], |row| {
            Ok(LocalSessionMeta {
                cwd: row.get::<_, Option<String>>(0).ok().flatten(),
                git_branch: row.get::<_, Option<String>>(1).ok().flatten(),
                git_repo_root: row.get::<_, Option<String>>(2).ok().flatten(),
                billing_provider: row.get::<_, Option<String>>(3).ok().flatten(),
                last_activity_at: row.get::<_, Option<f64>>(4).ok().flatten(),
            })
        })
        .ok();
    #[cfg(test)]
    record_local_meta_stmt(&stmt, usize::from(found.is_some()));
    found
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
        fast: None,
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
/// How long a single legacy HTTP health probe may wait before reporting the host offline,
/// matching `native_gateway::HEALTH_TIMEOUT`.
const HEALTH_TIMEOUT: Duration = Duration::from_secs(8);

/// Reads the body of an error answer. Stops at `MAX_ERROR_BODY_BYTES` or after `deadline` and
/// returns what arrived by then; a body that breaks off counts as empty.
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
    if let Ok(val) = parse_json::<Value>(bytes, MAX_ANSWER_BYTES) {
        if let Some(msg) = val
            .pointer("/error/message")
            .or_else(|| val.get("message"))
            .or_else(|| val.get("detail"))
            .and_then(Value::as_str)
        {
            return truncate_chars(msg, 2000);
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
    fn sse_parser_drops_a_frame_past_the_limit_and_ignores_the_rest() {
        let filler = "A".repeat(1024 * 1024);
        let rounds = MAX_ANSWER_BYTES / filler.len() + 1;

        // One line that never ends, and lines that never reach a blank one.
        for chunk in [filler.clone(), format!("data: {filler}\n"), format!("other: {filler}\n")] {
            let mut parser = SseParser::default();
            assert_eq!(parser.push("data: first\n\ndata: ").len(), 1);
            for _ in 0..rounds {
                assert!(parser.push(&chunk).is_empty());
            }
            assert!(parser.too_large);
            assert!(parser.buffer.is_empty() && parser.data.is_none());
            assert!(parser.push("\n\ndata: later\n\n").is_empty());
            assert!(parser.finish().is_none());
        }

        // A frame ahead of the oversized one in the same chunk is still delivered.
        let mut parser = SseParser::default();
        let oversized = "A".repeat(MAX_ANSWER_BYTES);
        let frames = parser.push(&format!("data: first\n\ndata: {oversized}\n\n"));
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data, "first");
        assert!(parser.too_large);
    }

    #[test]
    fn sse_parser_limits_each_frame_not_the_whole_stream() {
        let value = "A".repeat(MAX_ANSWER_BYTES - "data: ".len());
        let mut parser = SseParser::default();
        for _ in 0..2 {
            assert!(parser.push("data: ").is_empty());
            assert!(parser.push(&value).is_empty());
            let frames = parser.push("\n\n");
            assert_eq!(frames.len(), 1);
            assert_eq!(frames[0].data.len(), value.len());
        }

        // The stream may also end without the closing blank line.
        parser.push("data: ");
        parser.push(&value);
        assert_eq!(parser.finish().map(|f| f.data.len()), Some(value.len()));
        assert!(!parser.too_large);
    }

    /// A gateway that answers every request with `answer` and then repeats `filler` until the
    /// reader hangs up. It gives up well past every limit, so a reader without one fails the
    /// test instead of hanging it. Also returns how much of the filler the last request took.
    async fn spawn_endless_gateway(
        answer: String,
        filler: Vec<u8>,
    ) -> (String, Arc<std::sync::atomic::AtomicUsize>, tokio::task::JoinHandle<()>) {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        let sent = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&sent);
        let handle = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                read_http_request(&mut socket).await;
                counter.store(0, Ordering::SeqCst);
                let _ = socket.write_all(answer.as_bytes()).await;
                while !filler.is_empty() && counter.load(Ordering::SeqCst) < 2 * MAX_STREAM_BYTES {
                    if socket.write_all(&filler).await.is_err() {
                        break;
                    }
                    counter.fetch_add(filler.len(), Ordering::SeqCst);
                }
            }
        });
        (format!("http://{addr}"), sent, handle)
    }

    fn endless_client() -> GatewayClient {
        GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret-123456"),
        ))
    }

    const EVENT_STREAM: &str =
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";

    #[tokio::test]
    async fn an_endless_run_event_ends_the_stream_with_an_error() {
        let answer = format!("{EVENT_STREAM}data: first\n\ndata: ");
        let (base_url, _, handle) = spawn_endless_gateway(answer, vec![b'A'; 1024 * 1024]).await;
        let mut frames = Vec::new();
        let result = endless_client()
            .stream_run_events(&test_config(base_url), "agent-root", "run-1", None, |frame| {
                frames.push(frame.data);
                true
            })
            .await;
        assert!(
            matches!(&result, Err(GatewayError::Stream(message)) if message.contains("limit")),
            "{result:?}"
        );
        assert_eq!(frames, ["first"]);
        handle.abort();
    }

    #[tokio::test]
    async fn endless_run_events_end_the_subscription() {
        let event = format!("data: {}\n\n", "A".repeat(1024 * 1024)).into_bytes();
        let most = MAX_STREAM_BYTES / event.len() + 1;
        let (base_url, _, handle) = spawn_endless_gateway(EVENT_STREAM.to_string(), event).await;
        let mut events = 0;
        endless_client()
            .stream_run_events(&test_config(base_url), "agent-root", "run-1", None, |_| {
                events += 1;
                true
            })
            .await
            .expect("ends like a closed stream");
        assert!((most / 2..=most).contains(&events), "{events}");
        handle.abort();
    }

    #[tokio::test]
    async fn answers_past_the_limit_are_refused() {
        use std::sync::atomic::Ordering;
        let filler = vec![b'A'; 1024 * 1024];
        for answer in [
            "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 99999999999\r\nConnection: close\r\n\r\n",
        ] {
            let (base_url, sent, handle) = spawn_endless_gateway(answer.to_string(), filler.clone()).await;
            let cfg = test_config(base_url.clone());
            let client = endless_client();
            let refused = |err: GatewayError| matches!(err, GatewayError::Api { status: 413, .. });
            let cut_short = || sent.load(Ordering::SeqCst) < 2 * MAX_ANSWER_BYTES;

            assert!(refused(client.list_skills(&cfg, "agent-root").await.unwrap_err()));
            assert!(cut_short());
            assert!(refused(client.host_get_raw(&cfg, "host-local", "/x", &[]).await.unwrap_err()));
            assert!(refused(
                client.agent_call_raw(&cfg, "agent-root", Method::GET, "/x", &[]).await.unwrap_err()
            ));
            // The status of an upload counts, not the length of the receipt.
            let receipt = client.agent_upload(&cfg, "agent-root", "/x", &[], "hi".into()).await.unwrap();
            assert_eq!(receipt, (200, Value::Null));
            assert!(sent.load(Ordering::SeqCst) < MAX_ANSWER_BYTES);
            assert!(refused(
                client
                    .get_session_messages(&cfg, "agent-root", "sess-1", None, None, None)
                    .await
                    .unwrap_err()
            ));
            assert_eq!(client.host_health(&cfg, "host-local").await.status, "degraded");
            assert!(cut_short());

            // The connection test of Settings.
            let probe = crate::workspace_settings::probe_connection(&Client::new(), &base_url, None).await;
            assert_eq!(probe.outcome, crate::workspace_settings::ConnectionOutcome::NotAGateway);
            assert!(cut_short());
            handle.abort();
        }
    }

    #[tokio::test]
    async fn a_health_answer_has_a_smaller_limit_than_others() {
        for (padding, status) in [(MAX_HEALTH_BYTES / 2, "ok"), (2 * MAX_HEALTH_BYTES, "degraded")] {
            let answer = format!(
                "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{{\"status\":\"ok\",\"note\":\"{}\"}}",
                "a".repeat(padding)
            );
            let (base_url, _, handle) = spawn_endless_gateway(answer, Vec::new()).await;
            let health = endless_client().host_health(&test_config(base_url), "host-local").await;
            assert_eq!(health.status, status);
            handle.abort();
        }
    }

    #[tokio::test]
    async fn host_health_with_timeout_cuts_off_a_hung_gateway() {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://{}", listener.local_addr().expect("addr"));
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            read_http_request(&mut socket).await;
            std::future::pending::<()>().await;
        });
        let health = tokio::time::timeout(
            Duration::from_secs(3),
            endless_client().host_health_with_timeout(
                &test_config(base_url),
                "host-local",
                Duration::from_millis(150),
            ),
        )
        .await
        .expect("health probe must respect timeout");
        assert!(!health.online);
        assert_eq!(health.status, "offline");
        assert!(health.error.is_some());
        server.abort();
    }

    #[tokio::test]
    async fn host_health_enforces_health_timeout_instead_of_client_default() {
        assert_eq!(HEALTH_TIMEOUT, Duration::from_secs(8));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let base_url = format!("http://{}", listener.local_addr().expect("addr"));
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.expect("accept");
            read_http_request(&mut socket).await;
            std::future::pending::<()>().await;
        });
        // Default HTTP client timeout is 20 s; HEALTH_TIMEOUT is 8 s.
        let health = tokio::time::timeout(
            Duration::from_secs(12),
            endless_client().host_health(&test_config(base_url), "host-local"),
        )
        .await
        .expect("host_health must time out at HEALTH_TIMEOUT (8 s), not the 20 s client default");
        assert!(!health.online);
        assert_eq!(health.status, "offline");
        assert!(health.error.is_some());
        server.abort();
    }

    #[tokio::test]
    async fn an_endless_error_answer_keeps_its_status() {
        use std::sync::atomic::Ordering;
        let (base_url, sent, handle) = spawn_endless_gateway(
            "HTTP/1.1 500 Internal Server Error\r\nConnection: close\r\n\r\n".to_string(),
            vec![b'A'; 1024 * 1024],
        )
        .await;
        let cut_short = || sent.load(Ordering::SeqCst) < 2 * MAX_ANSWER_BYTES;
        let result = endless_client()
            .stream_run_events(&test_config(base_url.clone()), "agent-root", "run-1", None, |_| true)
            .await;
        assert!(
            matches!(&result, Err(GatewayError::Api { status: 500, message }) if message.len() < 300),
            "{result:?}"
        );
        assert!(cut_short());

        let skills = endless_client().list_skills(&test_config(base_url), "agent-root").await;
        assert!(matches!(skills, Err(GatewayError::Api { status: 500, .. })), "{skills:?}");
        assert!(cut_short());
        handle.abort();
    }

    #[tokio::test]
    async fn a_session_list_of_countless_tiny_items_is_refused() {
        let items = r#"{"id":""},"#.repeat(100_000);
        let (base_url, _, handle) = spawn_endless_gateway(
            format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{{\"data\":[{items}{{\"id\":\"\"}}]}}"),
            Vec::new(),
        )
        .await;
        let refused = endless_client()
            .list_sessions(&test_config(base_url), "agent-root", &SessionListQuery::default())
            .await
            .unwrap_err();
        assert!(refused.to_string().contains("JSON values"), "{refused}");
        handle.abort();
    }

    #[tokio::test]
    async fn the_receipt_of_an_upload_has_a_deadline() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            read_http_request(&mut socket).await;
            let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{").await;
            std::future::pending::<()>().await;
        });
        let answer = Client::new().put(url).body("hi").send().await.unwrap();
        let receipt = tokio::time::timeout(
            Duration::from_secs(10),
            read_upload_answer(answer, Duration::from_millis(200)),
        )
        .await
        .expect("gives up");
        assert!(receipt.unwrap_err().to_string().contains("stopped answering"));
        server.abort();
    }

    #[tokio::test]
    async fn a_list_keeps_extra_sessions_but_not_an_endless_number() {
        let rows = |count: usize| {
            let rows: Vec<String> = (0..count).map(|n| format!(r#"{{"id":"sess-{n}"}}"#)).collect();
            let body = format!(r#"{{"data":[{}],"limit":50,"offset":0,"has_more":false}}"#, rows.join(","));
            format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}")
        };
        let query = SessionListQuery { limit: Some(50), ..SessionListQuery::default() };
        for (sent, kept, more) in [(300, 300, false), (5000, 50 + MAX_EXTRA_SESSIONS, true)] {
            let (base_url, _, handle) = spawn_endless_gateway(rows(sent), Vec::new()).await;
            let page = endless_client().list_sessions(&test_config(base_url), "agent-root", &query).await.unwrap();
            assert_eq!((page.sessions.len(), page.has_more), (kept, more));
            handle.abort();
        }
    }

    #[tokio::test]
    async fn list_all_sessions_omits_has_more_by_agent_when_gateway_omits_has_more() {
        let rows: Vec<String> = (0..100).map(|n| format!(r#"{{"id":"sess-{n}"}}"#)).collect();
        let body = format!(r#"{{"data":[{}],"limit":100,"offset":0}}"#, rows.join(","));
        let response = format!("HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n{body}");
        let (base_url, _, handle) = spawn_endless_gateway(response, Vec::new()).await;
        let mut cfg = test_config(base_url);
        cfg.hosts.retain(|h| h.id == "host-local");
        cfg.agents.retain(|a| a.id == "agent-root");
        let query = SessionListQuery {
            limit: Some(100),
            ..SessionListQuery::default()
        };
        let all = endless_client().list_all_sessions(&cfg, &query).await;
        assert!(all.errors.is_empty(), "{:?}", all.errors);
        assert_eq!(all.sessions.len(), 100);
        assert_eq!(all.has_more_by_agent.get("agent-root"), None);
        handle.abort();
    }

    #[test]
    fn oversized_session_fields_are_cut_or_left_out() {
        let cfg = test_config("http://127.0.0.1:1".to_string());
        let client = endless_client();
        let normalize = |raw: Value| client.normalize_native_session(&cfg, "agent-root", raw);

        // Texts are cut; é takes two bytes, so characters count, not bytes.
        let kept = normalize(serde_json::json!({ "id": "sess-1", "preview": "é".repeat(MAX_PREVIEW_CHARS) })).unwrap();
        assert_eq!(kept.preview, "é".repeat(MAX_PREVIEW_CHARS));
        let cut = normalize(serde_json::json!({ "id": "sess-1", "preview": "é".repeat(400_000) })).unwrap();
        assert_eq!(cut.preview, format!("{}…", "é".repeat(MAX_PREVIEW_CHARS)));
        assert_eq!((cut.title, cut.title_origin.as_str()), (kept.title, "preview"));
        let titled = normalize(serde_json::json!({ "id": "sess-1", "title": "a".repeat(400_000) })).unwrap();
        assert_eq!(titled.title.chars().count(), MAX_TITLE_CHARS + 1);

        // A cut path or model would name something else.
        let long = "a".repeat(400_000);
        let bare = normalize(serde_json::json!({
            "id": "sess-1", "cwd": long, "git_repo_root": long, "git_branch": long, "model": long,
            "billing_provider": long, "source": long, "parent_session_id": long
        }))
        .unwrap();
        assert_eq!(
            [bare.cwd, bare.git_repo_root, bare.git_branch, bare.model, bare.provider, bare.source],
            [const { None }; 6]
        );

        // An id is what everything else is kept under.
        assert!(normalize(serde_json::json!({ "id": long })).is_err());
        let rows = vec![serde_json::json!({ "id": long }), serde_json::json!({ "id": "sess-2" })];
        let list = client.normalize_native_sessions(&cfg, "agent-root", rows, false).unwrap();
        assert_eq!(list.iter().map(|s| s.id.as_str()).collect::<Vec<_>>(), ["sess-2"]);
    }

    #[tokio::test]
    async fn an_id_cannot_change_the_gateway_route() {
        // Answers every request, so an id that got through would show up as a request.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = test_config(format!("http://{}", listener.local_addr().unwrap()));
        let requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = Arc::clone(&requests);
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let request = read_http_request(&mut socket).await;
                seen.lock().unwrap().push(request.lines().next().unwrap_or("").to_string());
                let _ = socket
                    .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                    .await;
            }
        });
        let client = endless_client();
        let agent = "agent-root";
        let body = serde_json::json!({ "any": "body" });
        let patch = PatchSessionRequest { title: Some("x".into()), ..Default::default() };

        for id in ["../../other", "x/../other", "..", ".", "a\\b", ""] {
            let refused = [
                ("session", client.get_session(&cfg, agent, id).await.err()),
                ("session", client.patch_session(&cfg, agent, id, &patch).await.err()),
                ("session", client.delete_session(&cfg, agent, id).await.err()),
                ("session", client.fork_session(&cfg, agent, id).await.err()),
                ("session", client.get_session_messages(&cfg, agent, id, None, None, None).await.err()),
                ("session", client.set_session_model(&cfg, agent, id, &body).await.err()),
                ("run", client.get_run(&cfg, agent, id).await.err()),
                ("run", client.control_run(&cfg, agent, id, "approval", &body).await.err()),
                ("run", client.stream_run_events(&cfg, agent, id, None, |_| true).await.err()),
            ];
            for (index, (kind, error)) in refused.into_iter().enumerate() {
                let message = error.map(|e| e.to_string()).unwrap_or_default();
                assert!(message.ends_with(&format!("Invalid {kind} id.")), "{id:?} call {index}: {message}");
            }
        }
        assert!(requests.lock().unwrap().is_empty(), "{requests:?}");

        // What would end the path early is sent as part of the id.
        client.get_run(&cfg, agent, "run_1.a~b").await.unwrap();
        client.control_run(&cfg, agent, "x?y#z%2e", "stop", &body).await.unwrap();
        assert_eq!(
            *requests.lock().unwrap(),
            ["GET /v1/runs/run_1.a~b HTTP/1.1", "POST /v1/runs/x%3Fy%23z%252e/stop HTTP/1.1"]
        );
        server.abort();
    }

    #[tokio::test]
    async fn a_redirect_from_a_gateway_is_never_followed() {
        let other = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = format!("http://{}/elsewhere", other.local_addr().unwrap());
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = test_config(format!("http://{}", listener.local_addr().unwrap()));
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let request = read_http_request(&mut socket).await;
                let status = if request.starts_with("GET ") { "302 Found" } else { "307 Temporary Redirect" };
                let answer = format!(
                    "HTTP/1.1 {status}\r\nLocation: {target}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                );
                let _ = socket.write_all(answer.as_bytes()).await;
            }
        });
        let client = endless_client();
        let body = serde_json::json!({ "any": "body" });

        let read = client.get_run(&cfg, "agent-root", "x").await;
        assert!(matches!(read, Err(GatewayError::Api { status: 302, .. })), "{read:?}");
        let posted = client.control_run(&cfg, "agent-root", "x", "approval", &body).await;
        assert!(matches!(posted, Err(GatewayError::Api { status: 307, .. })), "{posted:?}");
        let streamed = client.stream_run_events(&cfg, "agent-root", "x", None, |_| true).await;
        assert!(matches!(streamed, Err(GatewayError::Api { status: 302, .. })), "{streamed:?}");

        assert!(tokio::time::timeout(Duration::from_millis(200), other.accept()).await.is_err());
        server.abort();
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
                    "model_options": { "reasoning_effort": "high", "fast": true },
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
            assert_eq!(sent["model_options"]["fast"], true);
            assert_eq!(sent["input"], "Hi");
        }

        // The session shows the choice although the gateway still reports its default, on a
        // single fetch and across a list refresh.
        let fetched = client.get_session(&cfg, "agent-root", "sess-1").await.expect("get");
        assert_eq!(fetched.model.as_deref(), Some("alpha-small"));
        assert_eq!(fetched.provider.as_deref(), Some("provider-alpha"));
        // And the reasoning effort its runs are sent with.
        assert_eq!(fetched.reasoning_effort.as_deref(), Some("high"));
        assert_eq!(fetched.fast, Some(true));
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

    #[tokio::test]
    async fn get_session_messages_drops_unused_columns_and_keeps_used_and_unknown_fields() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let cfg = test_config(format!("http://{}", listener.local_addr().unwrap()));
        let client = GatewayClient::new(Arc::new(
            MemorySecretStore::new().with_secret("iris:host:local", "test-secret"),
        ));
        let encrypted_blob = "A".repeat(2_048);
        let rows: Vec<Value> = (1..=200)
            .map(|id| {
                serde_json::json!({
                    "id": id,
                    "session_id": "sess-slim",
                    "role": if id % 2 == 0 { "assistant" } else { "user" },
                    "content": format!("Reply {id}"),
                    "display_content": format!("Shown {id}"),
                    "tool_call_id": serde_json::Value::Null,
                    "tool_calls": [{"id": format!("c{id}"), "function": {"name": "read_file", "arguments": "{\"active\":true}"}}],
                    "tool_name": serde_json::Value::Null,
                    "timestamp": 1_790_000_000 + id,
                    "token_count": 42,
                    "finish_reason": "stop",
                    "reasoning": "thought",
                    "reasoning_content": "thought",
                    "display_kind": serde_json::Value::Null,
                    "display_metadata": {"display_text": "Note", "active": true},
                    "future_gateway_field": {"version": 2, "label": "keep-me"},
                    "codex_reasoning_items": encrypted_blob,
                    "reasoning_details": encrypted_blob,
                    "api_content": [{"type": "output_text", "text": "raw"}],
                    "codex_message_items": [{"id": "rs_1"}],
                    "platform_message_id": "plat-1",
                    "effect_disposition": "normal",
                    "active": 1,
                    "compacted": 0,
                    "observed": 1
                })
            })
            .collect();
        let wire_payload = serde_json::json!({
            "session_id": "sess-slim",
            "messages": rows,
            "pagination": {"has_more": true, "next_cursor": "201"}
        });
        let raw_bytes = serde_json::to_vec(&wire_payload).unwrap().len();
        let body = wire_payload.to_string();
        let handle = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let _req = read_http_request(&mut socket).await;
            let rev = "c".repeat(64);
            let response = format!(
                "HTTP/1.1 200 OK\r\nx-iris-fork-revision: {rev}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });

        let page = client
            .get_session_messages(&cfg, "agent-root", "sess-slim", Some(200), None, None)
            .await
            .unwrap();
        handle.await.unwrap();

        let slim_bytes = serde_json::to_vec(&page).unwrap().len();
        // Holds the win by byte count: dropping the 2x 2 KB encrypted blobs cuts >800 KB.
        assert!(
            slim_bytes * 2 < raw_bytes,
            "expected slim page ({slim_bytes} B) to be less than half of raw ({raw_bytes} B)"
        );
        assert_eq!(page["session_id"], "sess-slim");
        assert_eq!(page["forkRevision"], "c".repeat(64));
        assert_eq!(page["pagination"]["has_more"], true);
        assert_eq!(page["pagination"]["next_cursor"], "201");

        let msgs = page["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 200);
        let first = msgs[0].as_object().unwrap();
        for dropped in UNUSED_MESSAGE_COLUMNS {
            assert!(!first.contains_key(*dropped), "column {dropped} should be dropped");
        }
        for kept in [
            "id", "session_id", "role", "content", "display_content", "tool_call_id",
            "tool_calls", "tool_name", "timestamp", "token_count", "finish_reason",
            "reasoning", "reasoning_content", "display_kind", "display_metadata",
            "future_gateway_field",
        ] {
            assert!(first.contains_key(kept), "column {kept} must be preserved");
        }
        // Nested fields with the same key name as a dropped column stay untouched.
        assert_eq!(first["display_metadata"]["active"], true);
        assert_eq!(first["future_gateway_field"]["label"], "keep-me");
    }

    #[test]
    fn strip_unused_message_columns_handles_data_and_array_shapes() {
        let mut data_shape = serde_json::json!({
            "data": [{"id": 1, "role": "user", "content": "hi", "codex_reasoning_items": "enc", "active": 1, "new_col": "ok"}],
            "active": true
        });
        strip_unused_message_columns(&mut data_shape);
        assert_eq!(data_shape["active"], true, "top-level fields are untouched");
        let row = data_shape["data"][0].as_object().unwrap();
        assert!(!row.contains_key("codex_reasoning_items"));
        assert!(!row.contains_key("active"));
        assert_eq!(row["new_col"], "ok");

        let mut array_shape = serde_json::json!([
            {"id": 2, "role": "assistant", "content": "ok", "reasoning_details": "enc", "compacted": 0, "observed": 1, "extra": 7}
        ]);
        strip_unused_message_columns(&mut array_shape);
        let row = array_shape[0].as_object().unwrap();
        assert!(!row.contains_key("reasoning_details"));
        assert!(!row.contains_key("compacted"));
        assert!(!row.contains_key("observed"));
        assert_eq!(row["extra"], 7);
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

#[cfg(test)]
mod local_state_db_tests {
    use super::*;
    use crate::config::{AgentConfig, HostConfig, IrisConfig, ProjectConfig};
    use crate::secrets::MemorySecretStore;
    use serde_json::json;
    use std::path::Path;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn reset_stats() {
        LOCAL_META_STATS.with(|cell| cell.set(LocalMetaQueryStats::default()));
    }

    fn take_stats() -> LocalMetaQueryStats {
        LOCAL_META_STATS.with(|cell| cell.replace(LocalMetaQueryStats::default()))
    }

    fn seed_state_db(path: &Path, count: usize, prefix: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        let mut conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                cwd TEXT,
                git_branch TEXT,
                git_repo_root TEXT,
                billing_provider TEXT,
                last_activity_at REAL
            );",
        )
        .unwrap();
        let tx = conn.transaction().unwrap();
        {
            let mut stmt = tx
                .prepare(
                    "INSERT INTO sessions (id, cwd, git_branch, git_repo_root, billing_provider, last_activity_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                )
                .unwrap();
            for i in 0..count {
                let id = format!("sess-{i:04}");
                let cwd = format!("/workspace/{prefix}-{i:04}");
                let branch = format!("{prefix}-branch-{i}");
                let repo = format!("/workspace/{prefix}-repo-{i:04}");
                let provider = format!("{prefix}-provider");
                let activity = 1_700_000_000.0 + i as f64;
                stmt.execute(rusqlite::params![id, cwd, branch, repo, provider, activity])
                    .unwrap();
            }
        }
        tx.commit().unwrap();
    }

    fn config_with_home(base_url: String, home: &Path) -> IrisConfig {
        IrisConfig {
            version: 1,
            hosts: vec![HostConfig {
                id: "host-local".to_string(),
                name: "Local".to_string(),
                base_url,
                secret_ref: "iris:host:local".to_string(),
                hermes_home: Some(home.display().to_string()),
                gateway_restart_command: None,
                gateway_restart_timeout_secs: None,
                session_connection: crate::config::SessionConnection::Auto,
            }],
            agents: vec![
                AgentConfig {
                    id: "agent-root".to_string(),
                    host_id: "host-local".to_string(),
                    profile: None,
                    name: "Alpha".to_string(),
                    color: "#6366f1".to_string(),
                    default_project: None,
                },
                AgentConfig {
                    id: "agent-worker".to_string(),
                    host_id: "host-local".to_string(),
                    profile: Some("worker".to_string()),
                    name: "Beta".to_string(),
                    color: "#10b981".to_string(),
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

    fn client() -> GatewayClient {
        let secrets = Arc::new(MemorySecretStore::new().with_secret("iris:host:local", "tok-123"));
        GatewayClient::new(secrets)
    }

    fn incomplete_row(id: &str) -> Value {
        json!({ "id": id, "source": "local", "started_at": 1_699_999_000.0, "title": "Test" })
    }

    fn complete_row(id: &str) -> Value {
        json!({
            "id": id,
            "source": "local",
            "started_at": 1_699_999_000.0,
            "title": "Test",
            "cwd": "/workspace/from-gateway",
            "git_branch": "gw-branch",
            "git_repo_root": "/workspace/from-gateway",
            "billing_provider": "gw-provider",
            "last_activity_at": 1_750_000_000.0,
        })
    }

    #[test]
    fn single_session_lookup_uses_primary_key_without_table_scan() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 2_000, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        reset_stats();
        let s = c
            .normalize_native_session(&cfg, "agent-root", incomplete_row("sess-1234"))
            .unwrap();
        let stats = take_stats();

        assert_eq!(s.cwd.as_deref(), Some("/workspace/root-1234"));
        assert_eq!(s.git_branch.as_deref(), Some("root-branch-1234"));
        assert_eq!(s.git_repo_root.as_deref(), Some("/workspace/root-repo-1234"));
        assert_eq!(s.provider.as_deref(), Some("root-provider"));
        assert_eq!(s.updated_at, 1_700_001_234);
        assert_eq!(stats.db_opens, 1);
        assert_eq!(stats.queries, 1);
        assert_eq!(stats.rows_read, 1, "must fetch only the single requested row");
        assert_eq!(stats.fullscan_steps, 0, "must never full-scan sessions");
        assert!(stats.vm_steps > 0 && stats.vm_steps < 200, "expected O(log N) PK lookup, got {} vm steps", stats.vm_steps);
    }

    #[test]
    fn complete_session_skips_state_db_entirely() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 2_000, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        reset_stats();
        let single = c
            .normalize_native_session(&cfg, "agent-root", complete_row("sess-0005"))
            .unwrap();
        let single_stats = take_stats();
        assert_eq!(single.cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(single.provider.as_deref(), Some("gw-provider"));
        assert_eq!(single_stats, LocalMetaQueryStats::default());

        let rows: Vec<Value> = (0..20).map(|i| complete_row(&format!("sess-{i:04}"))).collect();
        reset_stats();
        let list = c
            .normalize_native_sessions(&cfg, "agent-root", rows, false)
            .unwrap();
        let list_stats = take_stats();
        assert_eq!(list.len(), 20);
        assert!(list.iter().all(|s| s.cwd.as_deref() == Some("/workspace/from-gateway")));
        assert_eq!(list_stats, LocalMetaQueryStats::default());
    }

    #[test]
    fn batch_session_lookup_queries_only_missing_ids_in_chunks() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 2_000, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        // 5 missing + 15 complete -> queries only the 5 missing IDs, zero full-scan steps.
        let mut mixed = Vec::new();
        for i in 0..20 {
            let id = format!("sess-{i:04}");
            if i < 5 {
                mixed.push(incomplete_row(&id));
            } else {
                mixed.push(complete_row(&id));
            }
        }
        reset_stats();
        let list = c
            .normalize_native_sessions(&cfg, "agent-root", mixed, false)
            .unwrap();
        let stats = take_stats();
        assert_eq!(list.len(), 20);
        assert_eq!(list[0].cwd.as_deref(), Some("/workspace/root-0000"));
        assert_eq!(list[4].cwd.as_deref(), Some("/workspace/root-0004"));
        assert_eq!(list[5].cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(stats.db_opens, 1);
        assert_eq!(stats.queries, 1);
        assert_eq!(stats.rows_read, 5);
        assert_eq!(stats.fullscan_steps, 0);

        // 620 unique missing IDs + duplicates -> splits cleanly across LOCAL_META_QUERY_CHUNK (500).
        let mut many: Vec<Value> = (0..620)
            .map(|i| incomplete_row(&format!("sess-{i:04}")))
            .collect();
        many.push(incomplete_row("sess-0000"));
        many.push(incomplete_row("sess-0619"));
        reset_stats();
        let chunked = c
            .normalize_native_sessions(&cfg, "agent-root", many, false)
            .unwrap();
        let stats = take_stats();
        assert_eq!(chunked.len(), 622);
        assert_eq!(chunked[0].cwd.as_deref(), Some("/workspace/root-0000"));
        assert_eq!(chunked[619].cwd.as_deref(), Some("/workspace/root-0619"));
        assert_eq!(chunked[621].cwd.as_deref(), Some("/workspace/root-0619"));
        assert_eq!(stats.db_opens, 1);
        assert_eq!(stats.queries, 2);
        assert_eq!(stats.rows_read, 620);
        assert_eq!(stats.fullscan_steps, 0);

        // Empty batch does not open state.db.
        reset_stats();
        let empty = c
            .normalize_native_sessions(&cfg, "agent-root", Vec::new(), false)
            .unwrap();
        assert!(empty.is_empty());
        assert_eq!(take_stats(), LocalMetaQueryStats::default());
    }

    #[tokio::test]
    async fn legacy_http_paths_use_keyed_lookup_and_skip_complete_rows() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 2_000, "root");

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 4096];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let first = req.lines().next().unwrap_or("");
                let body = if first.starts_with("GET /api/sessions?") || first.starts_with("GET /api/sessions ") {
                    let mut rows = Vec::new();
                    for i in 0..20 {
                        let id = format!("sess-{i:04}");
                        rows.push(if i < 5 { incomplete_row(&id) } else { complete_row(&id) });
                    }
                    json!({ "data": rows, "limit": 100, "offset": 0, "has_more": false }).to_string()
                } else if first.contains("/api/sessions/sess-0005") {
                    json!({ "session": incomplete_row("sess-0005") }).to_string()
                } else if first.contains("/api/sessions/sess-0006") {
                    json!({ "session": complete_row("sess-0006") }).to_string()
                } else {
                    json!({ "session": incomplete_row("sess-0007") }).to_string()
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(resp.as_bytes()).await;
            }
        });

        let cfg = config_with_home(format!("http://{addr}"), dir.path());
        let c = client();

        reset_stats();
        let page = c
            .list_sessions(&cfg, "agent-root", &SessionListQuery::default())
            .await
            .unwrap();
        let list_stats = take_stats();
        assert_eq!(page.sessions.len(), 20);
        assert_eq!(page.sessions[0].cwd.as_deref(), Some("/workspace/root-0000"));
        assert_eq!(page.sessions[5].cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(list_stats.db_opens, 1);
        assert_eq!(list_stats.rows_read, 5);
        assert_eq!(list_stats.fullscan_steps, 0);

        reset_stats();
        let got_incomplete = c.get_session(&cfg, "agent-root", "sess-0005").await.unwrap();
        let got_inc_stats = take_stats();
        assert_eq!(got_incomplete.cwd.as_deref(), Some("/workspace/root-0005"));
        assert_eq!(got_inc_stats.db_opens, 1);
        assert_eq!(got_inc_stats.rows_read, 1);
        assert_eq!(got_inc_stats.fullscan_steps, 0);

        reset_stats();
        let got_complete = c.get_session(&cfg, "agent-root", "sess-0006").await.unwrap();
        let got_cmp_stats = take_stats();
        assert_eq!(got_complete.cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(got_cmp_stats, LocalMetaQueryStats::default());

        let patch = PatchSessionRequest { title: None, pinned: Some(true), archived: None };
        reset_stats();
        let patched = c.patch_session(&cfg, "agent-root", "sess-0007", &patch).await.unwrap();
        let patch_stats = take_stats();
        assert_eq!(patched.cwd.as_deref(), Some("/workspace/root-0007"));
        assert_eq!(patch_stats.db_opens, 1);
        assert_eq!(patch_stats.rows_read, 1);
        assert_eq!(patch_stats.fullscan_steps, 0);

        reset_stats();
        let patched_complete = c.patch_session(&cfg, "agent-root", "sess-0006", &patch).await.unwrap();
        let patch_cmp_stats = take_stats();
        assert_eq!(patched_complete.cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(patch_cmp_stats, LocalMetaQueryStats::default());

        server.abort();
    }

    #[test]
    fn missing_id_in_state_db_degrades_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 200, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        reset_stats();
        let missing = c
            .normalize_native_session(&cfg, "agent-root", incomplete_row("sess-does-not-exist"))
            .unwrap();
        let stats = take_stats();
        assert_eq!(missing.cwd, None);
        assert_eq!(missing.provider, None);
        assert_eq!(stats.db_opens, 1);
        assert_eq!(stats.rows_read, 0);
        assert_eq!(stats.fullscan_steps, 0);

        reset_stats();
        let batch = c
            .normalize_native_sessions(
                &cfg,
                "agent-root",
                vec![incomplete_row("sess-0002"), incomplete_row("sess-absent")],
                false,
            )
            .unwrap();
        let stats = take_stats();
        assert_eq!(batch[0].cwd.as_deref(), Some("/workspace/root-0002"));
        assert_eq!(batch[1].cwd, None);
        assert_eq!(stats.rows_read, 1);
        assert_eq!(stats.fullscan_steps, 0);
    }

    #[test]
    fn corrupted_schemaless_and_missing_state_db_degrade_cleanly() {
        let c = client();

        // 1. Missing state.db file -> no open attempt, clean fallback.
        let missing_dir = tempfile::tempdir().unwrap();
        let cfg_missing = config_with_home("http://127.0.0.1:1".to_string(), missing_dir.path());
        reset_stats();
        let s = c
            .normalize_native_session(&cfg_missing, "agent-root", incomplete_row("sess-0001"))
            .unwrap();
        assert_eq!(s.cwd, None);
        assert_eq!(take_stats(), LocalMetaQueryStats::default());

        // 2. Corrupted bytes in state.db -> fail open for single and batch.
        let corrupt_dir = tempfile::tempdir().unwrap();
        std::fs::write(corrupt_dir.path().join("state.db"), b"not a sqlite database!!!").unwrap();
        let cfg_corrupt = config_with_home("http://127.0.0.1:1".to_string(), corrupt_dir.path());
        let s = c
            .normalize_native_session(&cfg_corrupt, "agent-root", incomplete_row("sess-0001"))
            .unwrap();
        assert_eq!(s.cwd, None);
        let list = c
            .normalize_native_sessions(&cfg_corrupt, "agent-root", vec![incomplete_row("sess-0001")], false)
            .unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].cwd, None);

        // 3. Valid SQLite DB missing the sessions table -> fail open.
        let empty_db_dir = tempfile::tempdir().unwrap();
        let conn = Connection::open(empty_db_dir.path().join("state.db")).unwrap();
        conn.execute_batch("CREATE TABLE other (x INTEGER);").unwrap();
        drop(conn);
        let cfg_empty = config_with_home("http://127.0.0.1:1".to_string(), empty_db_dir.path());
        let s = c
            .normalize_native_session(&cfg_empty, "agent-root", incomplete_row("sess-0001"))
            .unwrap();
        assert_eq!(s.cwd, None);
        let list = c
            .normalize_native_sessions(&cfg_empty, "agent-root", vec![incomplete_row("sess-0001")], false)
            .unwrap();
        assert_eq!(list[0].cwd, None);
    }

    #[test]
    fn locked_state_db_degrades_cleanly_and_complete_rows_never_block() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("state.db");
        seed_state_db(&db_path, 50, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        // Hold an exclusive write lock on state.db from another connection.
        let locker = Connection::open(&db_path).unwrap();
        locker.execute_batch("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE;").unwrap();
        locker
            .execute(
                "UPDATE sessions SET cwd = '/workspace/locked' WHERE id = 'sess-0000'",
                [],
            )
            .unwrap();

        // Complete rows skip state.db entirely and never hit the lock.
        reset_stats();
        let complete = c
            .normalize_native_session(&cfg, "agent-root", complete_row("sess-0000"))
            .unwrap();
        assert_eq!(complete.cwd.as_deref(), Some("/workspace/from-gateway"));
        assert_eq!(take_stats(), LocalMetaQueryStats::default());

        // Incomplete rows time out cleanly and return without error.
        let single = c
            .normalize_native_session(&cfg, "agent-root", incomplete_row("sess-0000"))
            .unwrap();
        assert_eq!(single.cwd, None);
        let batch = c
            .normalize_native_sessions(&cfg, "agent-root", vec![incomplete_row("sess-0000")], false)
            .unwrap();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].cwd, None);

        locker.execute_batch("ROLLBACK;").unwrap();
        drop(locker);
    }

    #[test]
    fn multi_agent_profiles_read_isolated_state_dbs() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 100, "root");
        seed_state_db(&dir.path().join("profiles").join("worker").join("state.db"), 100, "worker");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        // Same session ID in two profiles must resolve strictly from each agent's own state.db.
        reset_stats();
        let root_one = c
            .normalize_native_session(&cfg, "agent-root", incomplete_row("sess-0042"))
            .unwrap();
        let worker_one = c
            .normalize_native_session(&cfg, "agent-worker", incomplete_row("sess-0042"))
            .unwrap();
        let stats = take_stats();
        assert_eq!(root_one.cwd.as_deref(), Some("/workspace/root-0042"));
        assert_eq!(root_one.provider.as_deref(), Some("root-provider"));
        assert_eq!(worker_one.cwd.as_deref(), Some("/workspace/worker-0042"));
        assert_eq!(worker_one.provider.as_deref(), Some("worker-provider"));
        assert_eq!(stats.rows_read, 2);
        assert_eq!(stats.fullscan_steps, 0);

        reset_stats();
        let root_batch = c
            .normalize_native_sessions(&cfg, "agent-root", vec![incomplete_row("sess-0007")], false)
            .unwrap();
        let worker_batch = c
            .normalize_native_sessions(&cfg, "agent-worker", vec![incomplete_row("sess-0007")], false)
            .unwrap();
        let stats = take_stats();
        assert_eq!(root_batch[0].cwd.as_deref(), Some("/workspace/root-0007"));
        assert_eq!(worker_batch[0].cwd.as_deref(), Some("/workspace/worker-0007"));
        assert_eq!(stats.rows_read, 2);
        assert_eq!(stats.fullscan_steps, 0);
    }

    #[test]
    fn whitespace_and_empty_string_precedence_is_preserved() {
        let dir = tempfile::tempdir().unwrap();
        seed_state_db(&dir.path().join("state.db"), 10, "root");
        let cfg = config_with_home("http://127.0.0.1:1".to_string(), dir.path());
        let c = client();

        // Whitespace cwd/git_branch/git_repo_root are treated as empty and backfilled;
        // billing_provider: Some("") is preserved because apply_local_meta checks is_none().
        let row = json!({
            "id": "sess-0003",
            "source": "local",
            "started_at": 1_699_999_000.0,
            "cwd": "   ",
            "git_branch": " ",
            "git_repo_root": "",
            "billing_provider": "",
            "last_activity_at": 1_750_000_000.0,
        });
        let s = c.normalize_native_session(&cfg, "agent-root", row).unwrap();
        assert_eq!(s.cwd.as_deref(), Some("/workspace/root-0003"));
        assert_eq!(s.git_branch.as_deref(), Some("root-branch-3"));
        assert_eq!(s.git_repo_root.as_deref(), Some("/workspace/root-repo-0003"));
        assert_eq!(s.provider.as_deref(), Some(""));
        assert_eq!(s.updated_at, 1_750_000_000);
    }

    #[test]
    fn sse_parser_preserves_multibyte_utf8_split_across_chunks() {
        let payload = "data: Rocket 🚀 — 中文 done\n\n".as_bytes();
        // Feed one byte at a time so every 2-, 3-, and 4-byte UTF-8 character is split.
        let mut parser = SseParser::default();
        let mut frames = Vec::new();
        for byte in payload {
            frames.extend(parser.push_bytes(std::slice::from_ref(byte)));
        }
        if let Some(last) = parser.finish() {
            frames.push(last);
        }
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data, "Rocket 🚀 — 中文 done");
    }

    #[test]
    fn sse_parser_replaces_invalid_utf8_and_flushes_truncated_tail() {
        let mut parser = SseParser::default();
        let mut frames = parser.push_bytes(b"data: ok\xFFend\n\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].data, "ok\u{FFFD}end");

        // Truncated 4-byte emoji at EOF becomes a single replacement char on finish().
        let mut parser2 = SseParser::default();
        frames = parser2.push_bytes(b"data: tail ");
        assert!(frames.is_empty());
        frames = parser2.push_bytes(&[0xF0, 0x9F]);
        assert!(frames.is_empty());
        let last = parser2.finish().expect("flushed frame");
        assert_eq!(last.data, "tail \u{FFFD}");
    }
}
