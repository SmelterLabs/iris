//! Native Hermes gateway data plane for local hosts (Phase 2).
//!
//! Routes all local-host reads, lists, history, mutations, models, metrics, crons,
//! provider auth, and bridge extras over the host's single shared WebSocket (`/api/ws`)
//! and ticket-authenticated `native-http` on `api_origin` — never touching port `:8642`.
//!
//! Remote hosts and hosts explicitly set to `sessionConnection: "api"` return `None` from
//! these entry points so callers continue using `GatewayClient` unchanged. Once a local
//! host has passed `tickets --probe` (Rule 1), refusals never fall back to `:8642`.

use crate::account_pool::{AccountPoolSnapshot, ProviderAccountPool};
use crate::agent_models::{
    GatewayDelegationDefaults, GatewayFallbackChain, GatewayToolRoutes, SessionModelEvents,
};
use crate::config::{ComputerUseRouteConfig, FavoriteModel, IrisConfig, SubagentModelConfig};
use crate::gateway::{
    platform_issues, AgentFetchError, AllJobsResponse, AllSessionsResponse,
    GatewayPendingApproval, HostHealthStatus, JobRecord, ModelOptionsResponse, NormalizedSession,
    PatchSessionRequest, RespondPendingApprovalRequest, SessionListPage, SessionListQuery,
    SkillInfo,
};
use crate::provider_auth::{DeviceLoginStart, DeviceLoginStatus, ProviderAuthSnapshot};
use crate::session_link::{parse_native_http_json, HostLink, LinkError};
use crate::session_metrics::{SessionCache, SessionContext, SessionMetrics, SessionTokenCounts};
use crate::session_titles::{TitleCapabilities, TitleRequest, TitleResult};
use crate::AppState;
use futures_util::future::join_all;
use futures_util::stream::{self, StreamExt};
use reqwest::Method;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const RPC_TIMEOUT: Duration = Duration::from_secs(20);
const MODEL_REFRESH_TIMEOUT: Duration = Duration::from_secs(90);
const HTTP_TIMEOUT: Duration = Duration::from_secs(20);
const HEALTH_TIMEOUT: Duration = Duration::from_secs(8);
/// Max concurrent `approval.pending` WS RPCs per agent when the bridge plugin is absent.
const APPROVAL_POLL_CONCURRENCY: usize = 12;

// ---------------------------------------------------------------------------------------
// Startup session cache (instant paint on launch, zero secrets)
// ---------------------------------------------------------------------------------------

#[derive(Debug, Default, Serialize, Deserialize)]
struct SessionCacheDisk {
    version: u32,
    hosts: BTreeMap<String, Vec<NormalizedSession>>,
}

/// Persisted snapshot of recent session metadata per host (`session-cache.json` beside
/// `config.json`) so Iris paints a usable chat list immediately at startup while a local
/// host's ticket channel finishes opening in the background. Holds metadata only; zero secrets.
pub struct SessionCacheStore {
    path: Option<PathBuf>,
    hosts: Mutex<BTreeMap<String, Vec<NormalizedSession>>>,
}

impl SessionCacheStore {
    pub fn beside_config(config_path: &Path) -> Self {
        let path = config_path.parent().map(|d| d.join("session-cache.json"));
        let initial = path
            .as_deref()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str::<SessionCacheDisk>(&raw).ok())
            .map(|d| d.hosts)
            .unwrap_or_default();
        Self {
            path,
            hosts: Mutex::new(initial),
        }
    }

    pub fn get_host(&self, host_id: &str) -> Option<Vec<NormalizedSession>> {
        self.hosts
            .lock()
            .ok()
            .and_then(|m| m.get(host_id).cloned())
            .filter(|rows| !rows.is_empty())
    }

    pub fn set_host(&self, host_id: &str, sessions: &[NormalizedSession]) {
        let mut guard = self.hosts.lock().unwrap_or_else(|p| p.into_inner());
        guard.insert(host_id.to_string(), sessions.to_vec());
        self.persist_locked(&guard);
    }

    pub fn remove_session(&self, host_id: &str, agent_id: &str, session_id: &str) {
        let mut guard = self.hosts.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(list) = guard.get_mut(host_id) {
            let before = list.len();
            list.retain(|s| !(s.agent_id == agent_id && s.id == session_id));
            if list.len() != before {
                self.persist_locked(&guard);
            }
        }
    }

    fn persist_locked(&self, guard: &BTreeMap<String, Vec<NormalizedSession>>) {
        if let Some(path) = self.path.as_deref() {
            let disk = SessionCacheDisk {
                version: 1,
                hosts: guard.clone(),
            };
            if let Ok(json) = serde_json::to_string(&disk) {
                let tmp = path.with_extension("json.tmp");
                if crate::private_files::write(&tmp, json).is_ok() {
                    let _ = std::fs::rename(&tmp, path);
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------

pub(crate) fn profile_query(profile: Option<&str>) -> String {
    match profile
        .map(str::trim)
        .filter(|p| !p.is_empty() && !p.eq_ignore_ascii_case("default"))
    {
        Some(p) => format!("profile={}", urlencoding_simple(p)),
        None => String::new(),
    }
}

fn profile_query_required(profile: Option<&str>) -> String {
    let p = profile
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .unwrap_or("default");
    format!("profile={}", urlencoding_simple(p))
}

fn urlencoding_simple(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => {
                out.push_str(&format!("%{byte:02X}"));
            }
        }
    }
    out
}

/// An id as one segment of a gateway URL. Ids can come from a web client or from a gateway, so
/// one that names no single segment is refused and everything special in the rest is encoded: an
/// id can never lead to another gateway route.
pub(crate) fn path_segment(kind: &str, id: &str) -> Result<String, String> {
    if matches!(id, "" | "." | "..") || id.contains(['/', '\\']) {
        return Err(format!("Invalid {kind} id."));
    }
    Ok(urlencoding_simple(id))
}

// Hermes namespaces RPCs by plugin id, not the Python import name.
pub(crate) fn bridge_method(name: &str) -> String {
    format!("plugin.iris-gateway-bridge.{name}")
}

pub(crate) fn is_method_not_found(err: &LinkError) -> bool {
    match err {
        LinkError::Refused { reason, data } => {
            let r = reason.to_ascii_lowercase();
            r.contains("not found")
                || r.contains("unknown_method")
                || r.contains("method_not_found")
                || r.contains("-32601")
                || data.get("code").and_then(Value::as_i64) == Some(-32601)
        }
        _ => false,
    }
}

pub(crate) fn map_native_err(err: LinkError) -> String {
    match err {
        LinkError::Unavailable(reason) => {
            crate::session_link::format_native_unavailable_error(&reason)
        }
        other => other.to_string(),
    }
}

fn unique_request_id(prefix: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{prefix}-{nanos}-{}", std::process::id())
}

// ---------------------------------------------------------------------------------------
// Health (`native-http GET /api/status`)
// ---------------------------------------------------------------------------------------

pub async fn host_health_native(
    state: &AppState,
    cfg: &IrisConfig,
    host_id: &str,
) -> Option<HostHealthStatus> {
    let host = cfg.hosts.iter().find(|h| h.id == host_id)?;
    let host_link = state.links.host_link(cfg, host_id)?;
    let (link_state, _, _, _) = host_link.host_status();
    let has_secret = state
        .gateway
        .secret_store()
        .has_secret(&host.secret_ref)
        .unwrap_or(false);
    // Instant startup path: while the local host's ticket channel is still booting on startup
    // and we already have a cached session snapshot, do not stall the first paint on `/api/status`;
    // `iris://host-link-ready` triggers a live health check as soon as the socket opens.
    if !host_link.is_connected()
        && matches!(link_state.as_str(), "idle" | "connecting")
        && state.session_cache.get_host(host_id).is_some()
    {
        return Some(HostHealthStatus {
            host_id: host.id.clone(),
            name: host.name.clone(),
            base_url: host.base_url.clone(),
            online: true,
            status: "connecting".to_string(),
            version: None,
            gateway_state: Some("connecting".to_string()),
            active_runs: 0,
            latency_ms: 0,
            has_secret,
            error: None,
            issues: Vec::new(),
        });
    }
    Some(probe_native_host_health_inner(&host_link, &state.gateway, host).await)
}

/// Live health probe for deploy/updater checks without touching `session-cache.json`.
/// Uses native-http `/api/status` for `Native` hosts and `:8642` ONLY for `LegacyHttpApi` hosts.
pub async fn probe_host_health_live(
    links: &crate::session_link::SessionLinks,
    gateway: &crate::gateway::GatewayClient,
    cfg: &IrisConfig,
    host_id: &str,
) -> HostHealthStatus {
    if let Some(host) = cfg.hosts.iter().find(|h| h.id == host_id) {
        if let Some(host_link) = links.host_link(cfg, host_id) {
            return probe_native_host_health_inner(&host_link, gateway, host).await;
        }
    }
    gateway.host_health(cfg, host_id).await
}

async fn probe_native_host_health_inner(
    host_link: &std::sync::Arc<HostLink>,
    gateway: &crate::gateway::GatewayClient,
    host: &crate::config::HostConfig,
) -> HostHealthStatus {
    let has_secret = gateway
        .secret_store()
        .has_secret(&host.secret_ref)
        .unwrap_or(false);
    let started = Instant::now();
    match host_link
        .native_http(
            gateway.http_client(),
            Method::GET,
            "/api/status",
            None,
            None,
            None,
            HEALTH_TIMEOUT,
        )
        .await
    {
        Ok(resp) => {
            let latency_ms = started.elapsed().as_millis() as u64;
            match parse_native_http_json(&resp, "/api/status") {
                Ok(val) => {
                    let running = val
                        .get("gateway_running")
                        .and_then(Value::as_bool)
                        .unwrap_or(true);
                    let raw_version = val
                        .get("version")
                        .and_then(Value::as_str)
                        .filter(|v| !v.is_empty() && !v.eq_ignore_ascii_case("unknown"))
                        .or_else(|| {
                            val.get("release_date")
                                .and_then(Value::as_str)
                                .filter(|v| !v.is_empty())
                        })
                        .map(str::to_string);
                    let gateway_state = val
                        .get("gateway_state")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                    let active_runs = val
                        .get("active_agents")
                        .or_else(|| val.get("active_sessions"))
                        .and_then(Value::as_u64)
                        .unwrap_or(0);
                    let issues = platform_issues(val.get("gateway_platforms"));
                    HostHealthStatus {
                        host_id: host.id.clone(),
                        name: host.name.clone(),
                        base_url: host.base_url.clone(),
                        online: running,
                        status: if running {
                            val.get("overall")
                                .and_then(Value::as_str)
                                .unwrap_or("ok")
                                .to_string()
                        } else {
                            "offline".to_string()
                        },
                        version: raw_version,
                        gateway_state,
                        active_runs,
                        latency_ms,
                        has_secret,
                        error: None,
                        issues,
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
                    error: Some(err.to_string()),
                    issues: Vec::new(),
                },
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
            error: Some(map_native_err(err)),
            issues: Vec::new(),
        },
    }
}

pub async fn all_hosts_health_hybrid(
    state: &AppState,
    cfg: &IrisConfig,
) -> Vec<HostHealthStatus> {
    let futs = cfg.hosts.iter().map(|h| {
        let host_id = h.id.clone();
        async move {
            if let Some(native) = host_health_native(state, cfg, &host_id).await {
                return native;
            }
            state.gateway.host_health(cfg, &host_id).await
        }
    });
    join_all(futs).await
}

// ---------------------------------------------------------------------------------------
// Sessions list & single session (`native-http /api/sessions` with ETag)
// ---------------------------------------------------------------------------------------

const MAX_ACTIVE_SESSION_PAGES: u32 = 5;

fn build_sessions_query_with(
    profile: Option<&str>,
    query: &SessionListQuery,
    archived: &str,
    offset_override: Option<u32>,
) -> String {
    let mut parts: Vec<String> = vec![format!("archived={archived}"), "order=recent".to_string()];
    let pq = profile_query(profile);
    if !pq.is_empty() {
        parts.push(pq);
    }
    let limit = query.limit.unwrap_or(100);
    parts.push(format!("limit={limit}"));
    let effective_offset = offset_override.or(query.offset);
    if let Some(offset) = effective_offset.filter(|&o| o > 0 || query.offset.is_some()) {
        parts.push(format!("offset={offset}"));
    }
    if let Some(source) = query.source.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("source={}", urlencoding_simple(source)));
    }
    if let Some(title) = query.title.as_deref().filter(|s| !s.trim().is_empty()) {
        parts.push(format!("search={}", urlencoding_simple(title)));
    }
    if query.include_hidden == Some(true) {
        parts.push("include_hidden=true".to_string());
    }
    format!("/api/sessions?{}", parts.join("&"))
}

fn build_sessions_query(profile: Option<&str>, query: &SessionListQuery) -> String {
    build_sessions_query_with(profile, query, "include", None)
}

async fn fetch_sessions_page_native(
    state: &AppState,
    host_link: &std::sync::Arc<crate::session_link::HostLink>,
    profile: Option<&str>,
    path: &str,
    default_limit: u32,
    default_offset: u32,
) -> Result<(Vec<Value>, u32, u32, bool), String> {
    let raw = match host_link
        .native_http_get_cached(state.gateway.http_client(), path, profile, HTTP_TIMEOUT)
        .await
    {
        Ok(val) => val,
        Err(err) => return Err(map_native_err(err)),
    };
    let rows = raw
        .get("sessions")
        .or_else(|| raw.get("data"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let limit = raw
        .get("limit")
        .and_then(Value::as_u64)
        .map(|n| n as u32)
        .unwrap_or(default_limit);
    let offset = raw
        .get("offset")
        .and_then(Value::as_u64)
        .map(|n| n as u32)
        .unwrap_or(default_offset);
    let total = raw
        .get("total")
        .and_then(Value::as_u64)
        .unwrap_or(rows.len() as u64);
    let has_more = (offset as u64) + (rows.len() as u64) < total;
    Ok((rows, limit, offset, has_more))
}

fn row_session_id(row: &Value) -> Option<&str> {
    row.get("id")
        .or_else(|| row.get("session_id"))
        .and_then(Value::as_str)
}

pub async fn list_sessions_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    query: &SessionListQuery,
) -> Result<Option<SessionListPage>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let page_limit = query.limit.unwrap_or(100);
    let split_active_archived = query.offset.is_none()
        && query.source.is_none()
        && query.title.is_none()
        && query.include_hidden != Some(true);

    let (rows, limit, offset, has_more, is_full_unfiltered) = if split_active_archived {
        let mut combined: Vec<Value> = Vec::new();
        let mut seen_ids: HashSet<String> = HashSet::new();
        let mut effective_limit = page_limit;
        let mut active_offset: u32 = 0;
        let mut active_has_more = false;

        for _ in 0..MAX_ACTIVE_SESSION_PAGES {
            let path = build_sessions_query_with(
                profile.as_deref(),
                query,
                "exclude",
                Some(active_offset),
            );
            let (page_rows, returned_limit, returned_offset, page_has_more) =
                fetch_sessions_page_native(
                    state,
                    &host_link,
                    profile.as_deref(),
                    &path,
                    page_limit,
                    active_offset,
                )
                .await?;
            effective_limit = returned_limit;
            let page_count = page_rows.len() as u32;
            let mut added = 0usize;
            for row in page_rows {
                if let Some(id) = row_session_id(&row) {
                    if !seen_ids.insert(id.to_string()) {
                        continue;
                    }
                }
                combined.push(row);
                added += 1;
            }
            active_has_more = page_has_more;
            if !page_has_more || page_count == 0 || added == 0 {
                break;
            }
            active_offset = returned_offset.saturating_add(page_count);
        }

        // Fetch the most recently active archived sessions separately so archived chats
        // never consume active-session slots while keeping the sidebar Archived toggle instant.
        let archived_path =
            build_sessions_query_with(profile.as_deref(), query, "only", None);
        let (archived_rows, _, _, archived_has_more) = fetch_sessions_page_native(
            state,
            &host_link,
            profile.as_deref(),
            &archived_path,
            page_limit,
            0,
        )
        .await?;
        for row in archived_rows {
            if let Some(id) = row_session_id(&row) {
                if !seen_ids.insert(id.to_string()) {
                    continue;
                }
            }
            combined.push(row);
        }
        let has_more = active_has_more || archived_has_more;
        let is_full_unfiltered = !has_more && query.include_hidden != Some(false);
        (combined, effective_limit, 0, has_more, is_full_unfiltered)
    } else {
        let path = build_sessions_query(profile.as_deref(), query);
        let (rows, limit, offset, has_more) = fetch_sessions_page_native(
            state,
            &host_link,
            profile.as_deref(),
            &path,
            page_limit,
            query.offset.unwrap_or(0),
        )
        .await?;
        let is_full_unfiltered = offset == 0
            && !has_more
            && query.source.is_none()
            && query.title.is_none()
            && query.include_hidden != Some(false);
        (rows, limit, offset, has_more, is_full_unfiltered)
    };

    let sessions = state
        .gateway
        .normalize_native_sessions(cfg, agent_id, rows, is_full_unfiltered)
        .map_err(|e| e.to_string())?;
    for s in &sessions {
        state
            .links
            .note_source(&s.agent_id, &s.id, s.source.as_deref());
    }
    Ok(Some(SessionListPage {
        agent_id: agent_id.to_string(),
        sessions,
        limit,
        offset,
        has_more,
    }))
}

pub async fn list_all_sessions_hybrid(
    state: &AppState,
    cfg: &IrisConfig,
    query: &SessionListQuery,
) -> AllSessionsResponse {
    // Instant startup path: if a local native host is still booting its ticket channel on
    // startup AND we already have a cached session snapshot on disk for that host, return the
    // cached rows immediately (< 5 ms) and let `iris://host-link-ready` trigger the live refresh.
    let mut cached_hosts: HashSet<String> = HashSet::new();
    let mut sessions: Vec<NormalizedSession> = Vec::new();
    let mut errors: Vec<AgentFetchError> = Vec::new();

    for host in &cfg.hosts {
        if let Some(host_link) = state.links.host_link(cfg, &host.id) {
            let (link_state, _, _, _) = host_link.host_status();
            if !host_link.is_connected() && matches!(link_state.as_str(), "idle" | "connecting") {
                if let Some(cached) = state.session_cache.get_host(&host.id) {
                    cached_hosts.insert(host.id.clone());
                    for s in &cached {
                        state
                            .links
                            .note_source(&s.agent_id, &s.id, s.source.as_deref());
                    }
                    sessions.extend(cached);
                }
            }
        }
    }

    let futs = cfg
        .agents
        .iter()
        .filter(|a| !cached_hosts.contains(&a.host_id))
        .map(|agent| {
            let agent_id = agent.id.clone();
            let host_id = agent.host_id.clone();
            let agent_name = agent.name.clone();
            async move {
                match list_sessions_native(state, cfg, &agent_id, query).await {
                    Ok(Some(page)) => Ok((host_id, page.sessions)),
                    Ok(None) => match state.gateway.list_sessions(cfg, &agent_id, query).await {
                        Ok(page) => {
                            for s in &page.sessions {
                                state
                                    .links
                                    .note_source(&s.agent_id, &s.id, s.source.as_deref());
                            }
                            Ok((host_id, page.sessions))
                        }
                        Err(err) => Err(AgentFetchError {
                            host_id,
                            agent_id,
                            agent_name,
                            message: err.to_string(),
                        }),
                    },
                    Err(message) => Err(AgentFetchError {
                        host_id,
                        agent_id,
                        agent_name,
                        message,
                    }),
                }
            }
        });

    let results = join_all(futs).await;
    let mut by_host: HashMap<String, Vec<NormalizedSession>> = HashMap::new();
    let mut errored_hosts: HashSet<String> = HashSet::new();
    for res in results {
        match res {
            Ok((host_id, mut list)) => {
                by_host.entry(host_id).or_default().extend(list.clone());
                sessions.append(&mut list);
            }
            Err(err) => {
                errored_hosts.insert(err.host_id.clone());
                errors.push(err);
            }
        }
    }
    // Persist fresh full snapshots for each local native host so the next startup is instant.
    let is_unfiltered = query.offset.unwrap_or(0) == 0
        && query.source.is_none()
        && query.title.is_none();
    if is_unfiltered {
        for (host_id, host_sessions) in by_host {
            if !errored_hosts.contains(&host_id)
                && state.links.host_link(cfg, &host_id).is_some()
            {
                state.session_cache.set_host(&host_id, &host_sessions);
            }
        }
    }
    AllSessionsResponse { sessions, errors }
}

pub async fn get_session_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Option<NormalizedSession>, String> {
    let session = path_segment("session", session_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        format!("/api/sessions/{}", session)
    } else {
        format!("/api/sessions/{}?{pq}", session)
    };
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    let row = raw.get("session").cloned().unwrap_or(raw);
    let session = state
        .gateway
        .normalize_native_session(cfg, agent_id, row)
        .map_err(|e| e.to_string())?;
    state
        .links
        .note_source(agent_id, &session.id, session.source.as_deref());
    Ok(Some(session))
}

// ---------------------------------------------------------------------------------------
// Words inside messages (`native-http /api/sessions/search`)
// ---------------------------------------------------------------------------------------

/// Chats asked for per request; Hermes answers with one row per chat.
const MESSAGE_SEARCH_LIMIT: usize = 30;
const MESSAGE_SEARCH_MAX_CHARS: usize = 300;
/// The records of internal workers, which are never listed as chats.
const MESSAGE_SEARCH_EXCLUDED: &str = "tool,subagent,delegate";

/// One chat found by its messages, its name or its id.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchHit {
    pub session_id: String,
    /// The chat's name, or None when it has none.
    pub title: Option<String>,
    /// The matching line, with each matching word between `>>>` and `<<<`.
    pub snippet: String,
    /// Who wrote the matching message; None when the name or the id matched instead.
    pub role: Option<String>,
    /// Last activity of the chat, in epoch seconds.
    pub last_active: Option<f64>,
    pub archived: bool,
    /// The words stand next to each other in the message, in the order they were typed.
    pub exact: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageSearchResult {
    /// False where messages cannot be searched: the HTTP API, and a Hermes without the route.
    pub supported: bool,
    pub hits: Vec<MessageSearchHit>,
}

/// What to ask Hermes for, and whether an answer to it holds the words as typed. Hermes ranks
/// all chats that hold each word somewhere, so a phrase of common words could fall outside the
/// answer: several words are asked for as a phrase first, then as single words.
fn message_search_queries(query: &str) -> Vec<(String, bool)> {
    let query: String = query.trim().chars().take(MESSAGE_SEARCH_MAX_CHARS).collect();
    let words: Vec<&str> = query.split_whitespace().collect();
    match words.len() {
        0 => Vec::new(),
        1 => vec![(query, true)],
        // The user's own quotes already say what belongs together.
        _ if query.contains('"') => vec![(query, true)],
        _ => {
            let words = words.join(" ");
            vec![(format!("\"{words}\""), true), (words, false)]
        }
    }
}

fn message_search_hit(row: &Value, exact: bool) -> Option<MessageSearchHit> {
    let text = |key: &str| {
        row.get(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    Some(MessageSearchHit {
        session_id: text("session_id").or_else(|| text("id"))?,
        title: text("title"),
        snippet: text("snippet").unwrap_or_default(),
        role: text("role"),
        last_active: ["last_active", "session_started", "started_at"]
            .iter()
            .find_map(|key| row.get(key).and_then(Value::as_f64)),
        archived: match row.get("archived") {
            Some(Value::Bool(flag)) => *flag,
            Some(value) => value.as_i64().is_some_and(|n| n != 0),
            None => false,
        },
        exact,
    })
}

/// The chats of one agent whose messages hold the words of `query`, exact phrases first.
/// Includes chats older than the ones the session list shows.
pub async fn search_messages(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    query: &str,
) -> Result<MessageSearchResult, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(MessageSearchResult { supported: false, hits: Vec::new() });
    };
    let pq = profile_query(profile.as_deref());
    let (host_link, profile, pq) = (&host_link, profile.as_deref(), pq.as_str());
    let answers = join_all(message_search_queries(query).into_iter().map(|(q, exact)| async move {
        let mut path = format!(
            "/api/sessions/search?q={}&limit={MESSAGE_SEARCH_LIMIT}&exclude_sources={MESSAGE_SEARCH_EXCLUDED}",
            urlencoding_simple(&q)
        );
        if !pq.is_empty() {
            path.push('&');
            path.push_str(pq);
        }
        let resp = host_link
            .native_http(state.gateway.http_client(), Method::GET, &path, profile, None, None, HTTP_TIMEOUT)
            .await
            .map_err(map_native_err)?;
        // A Hermes without the route reads `search` as the id of a session it does not have.
        if matches!(resp.status, 404 | 405) {
            return Ok(None);
        }
        let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
        let rows = raw
            .get("results")
            .and_then(Value::as_array)
            .ok_or("The gateway sent no search results.")?;
        Ok::<_, String>(Some(
            rows.iter().filter_map(|row| message_search_hit(row, exact)).collect::<Vec<_>>(),
        ))
    }))
    .await;

    let mut hits: Vec<MessageSearchHit> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for answer in answers {
        let Some(found) = answer? else {
            return Ok(MessageSearchResult { supported: false, hits: Vec::new() });
        };
        hits.extend(found.into_iter().filter(|hit| seen.insert(hit.session_id.clone())));
    }
    Ok(MessageSearchResult { supported: true, hits })
}

// ---------------------------------------------------------------------------------------
// Session history (`native-http /api/sessions/{id}/messages` + WS `session.transcript`)
// ---------------------------------------------------------------------------------------

/// `forkRevision` of a page read over the session connection. The gateway itself checks there that
/// the chosen message is still part of the transcript, so no digest of the page is needed.
const NATIVE_FORK_REVISION: &str = "gateway";

fn build_session_messages_path(
    session_id: &str,
    profile: Option<&str>,
    limit: Option<u32>,
    offset: Option<u32>,
    before_cursor: Option<&str>,
) -> Result<String, String> {
    let mut parts: Vec<String> = vec![
        "order=latest".to_string(),
        "include_compacted=true".to_string(),
    ];
    let pq = profile_query(profile);
    if !pq.is_empty() {
        parts.push(pq);
    }
    if let Some(lim) = limit {
        parts.push(format!("limit={lim}"));
    }
    if let Some(cursor) = before_cursor.map(str::trim).filter(|c| !c.is_empty()) {
        parts.push(format!("before_cursor={}", urlencoding_simple(cursor)));
    } else if let Some(off) = offset.filter(|&o| o > 0) {
        parts.push(format!("offset={off}"));
    }
    Ok(format!(
        "/api/sessions/{}/messages?{}",
        path_segment("session", session_id)?,
        parts.join("&")
    ))
}

pub async fn get_session_messages_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
    before_cursor: Option<&str>,
) -> Result<Option<Value>, String> {
    get_session_messages_native_with(
        &state.links,
        &state.gateway,
        cfg,
        agent_id,
        session_id,
        limit,
        offset,
        before_cursor,
    )
    .await
}

pub(crate) async fn get_session_messages_native_with(
    links: &crate::session_link::SessionLinks,
    gateway: &crate::gateway::GatewayClient,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    limit: Option<u32>,
    offset: Option<u32>,
    before_cursor: Option<&str>,
) -> Result<Option<Value>, String> {
    let Some((host_link, profile)) = links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let path = build_session_messages_path(
        session_id,
        profile.as_deref(),
        limit,
        offset,
        before_cursor,
    )?;
    match host_link
        .native_http(
            gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(resp) if (200..300).contains(&resp.status) => {
            let mut parsed = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
            if let Some(page) = parsed.as_object_mut() {
                page.insert("forkRevision".into(), json!(NATIVE_FORK_REVISION));
            }
            return Ok(Some(parsed));
        }
        Err(err @ LinkError::Unavailable(_)) => return Err(map_native_err(err)),
        _ => {}
    }

    // Fallback to WS `session.transcript` (e.g. compaction lineage or subagent transcript).
    let mut params = json!({
        "session_id": session_id,
        "order": "latest",
        "limit": limit.unwrap_or(200),
    });
    if let Some(cursor) = before_cursor.map(str::trim).filter(|c| !c.is_empty()) {
        params["cursor"] = Value::String(cursor.to_string());
    }
    match host_link
        .rpc_call(profile.as_deref(), "session.transcript", params, RPC_TIMEOUT)
        .await
    {
        Ok(val) => {
            let rows = val
                .get("rows")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let messages: Vec<Value> = rows
                .into_iter()
                .map(|row| {
                    let role = row
                        .get("role")
                        .and_then(Value::as_str)
                        .unwrap_or("assistant");
                    json!({
                        "id": row.get("row_id"),
                        "role": role,
                        "content": row.get("text").or_else(|| row.get("content")).cloned().unwrap_or(Value::String(String::new())),
                        "display_content": row.get("display_content"),
                        "tool_name": row.get("name"),
                        "tool_call_id": row.get("tool_call_id"),
                        "timestamp": row.get("timestamp"),
                        "display_kind": row.get("display_kind"),
                        "display_metadata": row.get("display_metadata"),
                    })
                })
                .collect();
            let next_cursor = val.get("next_cursor").cloned().unwrap_or(Value::Null);
            let has_more = next_cursor.as_str().is_some_and(|s| !s.is_empty());
            Ok(Some(json!({
                "session_id": session_id,
                "messages": messages,
                "next_cursor": next_cursor,
                "pagination": {
                    "has_more": has_more,
                    "next_cursor": next_cursor,
                },
            })))
        }
        Err(err) => Err(map_native_err(err)),
    }
}

// ---------------------------------------------------------------------------------------
// Session mutations via WS `session.mutate` (zero `:8642`)
// ---------------------------------------------------------------------------------------

async fn fetch_session_fences(
    host_link: &std::sync::Arc<HostLink>,
    http: &reqwest::Client,
    profile: Option<&str>,
    session_id: &str,
) -> Result<(i64, i64), LinkError> {
    let session = path_segment("session", session_id).map_err(LinkError::Other)?;
    let pq = profile_query(profile);
    let path = if pq.is_empty() {
        format!("/api/sessions/{}", session)
    } else {
        format!("/api/sessions/{}?{pq}", session)
    };
    let resp = host_link
        .native_http(http, Method::GET, &path, profile, None, None, HTTP_TIMEOUT)
        .await?;
    let raw = parse_native_http_json(&resp, &path)?;
    let row = raw.get("session").unwrap_or(&raw);
    let rev = row
        .get("runtime_revision")
        .or_else(|| row.get("revision"))
        .and_then(Value::as_i64)
        .unwrap_or(1);
    let gen = row
        .get("runtime_generation")
        .or_else(|| row.get("execution_generation"))
        .and_then(Value::as_i64)
        .unwrap_or(1);
    Ok((rev, gen))
}

async fn mutate_with_fence_retry(
    host_link: &std::sync::Arc<HostLink>,
    http: &reqwest::Client,
    profile: Option<&str>,
    session_id: &str,
    operation: &str,
    payload: Value,
    needs_generation: bool,
    explicit_request_id: Option<&str>,
) -> Result<Value, LinkError> {
    let (mut rev, mut gen) = fetch_session_fences(host_link, http, profile, session_id).await?;
    let mut request_id = explicit_request_id
        .map(str::to_string)
        .unwrap_or_else(|| unique_request_id(operation));
    for attempt in 0..2 {
        let mut params = Map::new();
        params.insert("session_id".into(), json!(session_id));
        params.insert("request_id".into(), json!(request_id));
        params.insert("expected_revision".into(), json!(rev));
        if needs_generation {
            params.insert("expected_generation".into(), json!(gen));
        }
        params.insert("operation".into(), json!(operation));
        params.insert("payload".into(), payload.clone());
        match host_link
            .rpc_call(profile, "session.mutate", Value::Object(params), RPC_TIMEOUT)
            .await
        {
            Ok(result) => {
                host_link.invalidate_etag_prefix("/api/sessions");
                return Ok(result);
            }
            Err(LinkError::Refused { reason, data })
                if attempt == 0
                    && matches!(
                        reason.as_str(),
                        "revision_conflict" | "stale_generation"
                    ) =>
            {
                if let Some(next_rev) = data.get("revision").and_then(Value::as_i64) {
                    rev = next_rev;
                } else if let Ok((r, g)) =
                    fetch_session_fences(host_link, http, profile, session_id).await
                {
                    rev = r;
                    gen = g;
                }
                if let Some(next_gen) = data.get("execution_generation").and_then(Value::as_i64) {
                    gen = next_gen;
                }
                // New fences require a fresh request_id per Proof E §F.
                request_id = unique_request_id(operation);
            }
            Err(err) => return Err(err),
        }
    }
    Err(LinkError::Other(format!(
        "session.mutate({operation}) failed after fence retry"
    )))
}

pub async fn patch_session_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    patch: &PatchSessionRequest,
) -> Result<Option<NormalizedSession>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let mut payload = Map::new();
    if let Some(title) = &patch.title {
        payload.insert("title".into(), json!(title));
    }
    if let Some(pinned) = patch.pinned {
        payload.insert("pinned".into(), json!(pinned));
    }
    if let Some(archived) = patch.archived {
        payload.insert("archived".into(), json!(archived));
    }
    if !payload.is_empty() {
        match mutate_with_fence_retry(
            &host_link,
            state.gateway.http_client(),
            profile.as_deref(),
            session_id,
            "sidebar",
            Value::Object(payload),
            false,
            None,
        )
        .await
        {
            Ok(_) => {}
            Err(err) => return Err(map_native_err(err)),
        }
    }
    get_session_native(state, cfg, agent_id, session_id).await
}

pub async fn delete_session_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Option<()>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match mutate_with_fence_retry(
        &host_link,
        state.gateway.http_client(),
        profile.as_deref(),
        session_id,
        "delete",
        json!({}),
        true,
        None,
    )
    .await
    {
        Ok(_) => {
            state.gateway.forget_session_stores(agent_id, session_id);
            state.links.forget_session(agent_id, session_id);
            state
                .session_cache
                .remove_session(host_link.host_id(), agent_id, session_id);
            Ok(Some(()))
        }
        Err(err) => Err(map_native_err(err)),
    }
}

/// Why the gateway would not fork at the chosen message, in words the reader can act on.
fn message_fork_refusal(reason: &str) -> String {
    match reason {
        "invalid_params" => {
            "This message is no longer part of the active transcript. Reload the transcript and choose another message.".into()
        }
        // The first try went through, but its answer was lost.
        "admission_conflict" => "This fork may already exist. Refresh the session list, or reload the transcript to make another.".into(),
        "session_busy" => "Wait for this turn to finish before forking from a message.".into(),
        "runtime_coordination_required" => {
            "This chat cannot be forked from a message over the session connection.".into()
        }
        other => format!("The gateway refused to fork from this message ({other})."),
    }
}

pub async fn fork_session_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    through_message_id: Option<u64>,
    request_id: Option<&str>,
) -> Result<Option<NormalizedSession>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let mut payload = Map::new();
    if let Some(mid) = through_message_id {
        payload.insert("through_message_id".into(), json!(mid));
    }
    let result = match mutate_with_fence_retry(
        &host_link,
        state.gateway.http_client(),
        profile.as_deref(),
        session_id,
        "branch",
        Value::Object(payload),
        true,
        request_id,
    )
    .await
    {
        Ok(res) => res,
        Err(LinkError::Refused { reason, .. }) if through_message_id.is_some() => {
            return Err(message_fork_refusal(&reason));
        }
        Err(err) => return Err(map_native_err(err)),
    };
    let child_id = result
        .get("branched_session_id")
        .or_else(|| result.get("child_session_id"))
        .or_else(|| result.pointer("/child/session_id"))
        .or_else(|| result.pointer("/child/id"))
        .or_else(|| {
            result
                .get("session_id")
                .filter(|v| v.as_str() != Some(session_id))
        })
        .and_then(Value::as_str)
        .ok_or_else(|| "Gateway branch did not return a forked session id.".to_string())?
        .to_string();
    state
        .gateway
        .copy_session_model_choice(agent_id, session_id, &child_id);
    get_session_native(state, cfg, agent_id, &child_id).await
}

pub async fn mutate_session_action_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    operation: &str,
    payload: Value,
    needs_generation: bool,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Err("This action requires a local session connection.".to_string());
    };
    mutate_with_fence_retry(
        &host_link,
        state.gateway.http_client(),
        profile.as_deref(),
        session_id,
        operation,
        payload,
        needs_generation,
        None,
    )
    .await
    .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------------------
// Models, skills, and vision (`model.options`, `/api/skills`)
// ---------------------------------------------------------------------------------------

pub async fn get_model_options_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    refresh: bool,
) -> Result<Option<ModelOptionsResponse>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let timeout = if refresh {
        MODEL_REFRESH_TIMEOUT
    } else {
        RPC_TIMEOUT
    };
    let params = if refresh {
        json!({ "refresh": true })
    } else {
        json!({})
    };
    match host_link
        .rpc_call(profile.as_deref(), "model.options", params, timeout)
        .await
    {
        Ok(val) => crate::gateway::GatewayClient::parse_model_options_value(val)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn list_skills_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<Vec<SkillInfo>>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        "/api/skills".to_string()
    } else {
        format!("/api/skills?{pq}")
    };
    match host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(resp) if (200..300).contains(&resp.status) => {
            if let Ok(val) = parse_native_http_json(&resp, &path) {
                let items = val
                    .get("skills")
                    .or_else(|| val.get("data"))
                    .and_then(Value::as_array)
                    .or_else(|| val.as_array())
                    .cloned()
                    .unwrap_or_default();
                let mut skills = Vec::with_capacity(items.len());
                for item in items {
                    let Some(name) = item.get("name").and_then(Value::as_str) else {
                        continue;
                    };
                    skills.push(SkillInfo {
                        name: name.to_string(),
                        description: item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        category: item
                            .get("category")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                    });
                }
                return Ok(Some(skills));
            }
        }
        Err(err @ LinkError::Unavailable(_)) => return Err(map_native_err(err)),
        _ => {}
    }

    // Fallback to WS `commands.catalog` skill pairs (entries starting with `/`).
    match host_link
        .rpc_call(profile.as_deref(), "commands.catalog", json!({}), RPC_TIMEOUT)
        .await
    {
        Ok(val) => {
            let mut skills = Vec::new();
            if let Some(pairs) = val.get("pairs").and_then(Value::as_array) {
                for pair in pairs {
                    let Some(arr) = pair.as_array() else { continue };
                    let Some(cmd) = arr.first().and_then(Value::as_str) else {
                        continue;
                    };
                    if let Some(name) = cmd.strip_prefix('/') {
                        skills.push(SkillInfo {
                            name: name.to_string(),
                            description: arr
                                .get(1)
                                .and_then(Value::as_str)
                                .map(str::to_string),
                            category: None,
                        });
                    }
                }
            }
            Ok(Some(skills))
        }
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn model_supports_vision_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    provider: &str,
    model: &str,
) -> Option<Option<bool>> {
    let Ok(Some(opts)) = get_model_options_native(state, cfg, agent_id, false).await else {
        return None;
    };
    let prov = opts
        .providers
        .iter()
        .find(|p| p.slug.eq_ignore_ascii_case(provider.trim()))?;
    let caps = prov.capabilities.as_ref()?.as_object()?;
    let entry = caps
        .get(model.trim())
        .or_else(|| {
            let suffix = model.trim().rsplit('/').next().unwrap_or("");
            caps.get(suffix)
        })
        .and_then(Value::as_object)?;
    Some(
        entry
            .get("supports_vision")
            .or_else(|| entry.get("vision"))
            .and_then(Value::as_bool),
    )
}

// ---------------------------------------------------------------------------------------
// Session metrics (`session.stats` + `session.context_breakdown`)
// ---------------------------------------------------------------------------------------

pub async fn get_session_metrics_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Option<SessionMetrics>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let stats_fut = host_link.rpc_call(
        profile.as_deref(),
        "session.stats",
        json!({ "session_id": session_id }),
        RPC_TIMEOUT,
    );
    let ctx_fut = host_link.rpc_call(
        profile.as_deref(),
        "session.context_breakdown",
        json!({ "session_id": session_id }),
        RPC_TIMEOUT,
    );
    let (stats_res, ctx_res) = tokio::join!(stats_fut, ctx_fut);
    let stats = match stats_res {
        Ok(v) => v,
        Err(err) => return Err(map_native_err(err)),
    };
    let ctx = ctx_res.ok().unwrap_or(Value::Null);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .ok();
    let u64_of = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64);
    let f64_of = |v: &Value, k: &str| {
        v.get(k)
            .and_then(Value::as_f64)
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let str_of = |v: &Value, k: &str| {
        v.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };

    let used = u64_of(&ctx, "context_used")
        .or_else(|| u64_of(&stats, "context_tokens"))
        .or_else(|| u64_of(&stats, "last_prompt_tokens"));
    let max = u64_of(&ctx, "context_max")
        .or_else(|| u64_of(&stats, "context_length"))
        .filter(|m| *m > 0);
    let context = match (used, max) {
        (Some(used), Some(max)) => Some(SessionContext {
            used,
            max,
            estimated: ctx
                .get("context_estimated")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            max_defaulted: false,
            compressions: u64_of(&stats, "compression_count").unwrap_or(0),
        }),
        _ => None,
    };

    let pc = ctx.get("prompt_cache").unwrap_or(&Value::Null);
    let cache = SessionCache {
        warm_until: f64_of(pc, "guaranteed_until").or_else(|| f64_of(pc, "estimated_until")),
        tier: str_of(pc, "tier"),
        confidence: str_of(pc, "confidence"),
        reason: str_of(pc, "reason"),
    };

    let tokens = SessionTokenCounts {
        input: u64_of(&stats, "input_tokens"),
        prompt: u64_of(&stats, "prompt_tokens"),
        output: u64_of(&stats, "output_tokens"),
        cache_read: u64_of(&stats, "cache_read_tokens"),
        cache_write: u64_of(&stats, "cache_write_tokens"),
        reasoning: u64_of(&stats, "reasoning_tokens"),
        total: u64_of(&stats, "total_tokens"),
        api_calls: u64_of(&stats, "api_calls"),
    };
    let has_any = tokens.total.is_some() || context.is_some();
    Ok(Some(SessionMetrics {
        bridge_available: true,
        source: if has_any { "stored" } else { "none" }.to_string(),
        captured_at: now,
        gateway_now: now,
        model: str_of(&stats, "model").or_else(|| str_of(&ctx, "model")),
        provider: str_of(&stats, "provider"),
        token_scope: "session".to_string(),
        tokens,
        context,
        cache,
    }))
}

// ---------------------------------------------------------------------------------------
// Scheduled jobs (`native-http /api/cron/jobs?profile=<name>`)
// ---------------------------------------------------------------------------------------

pub async fn list_jobs_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<Vec<JobRecord>>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let path = format!("/api/cron/jobs?{}", profile_query_required(profile.as_deref()));
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    state
        .gateway
        .normalize_jobs_value(cfg, agent_id, raw)
        .map(Some)
        .map_err(|e| e.to_string())
}

/// One agent's jobs over the host's session connection, or the HTTP API where the host has
/// none.
pub async fn list_agent_jobs_hybrid(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Vec<JobRecord>, String> {
    match list_jobs_native(state, cfg, agent_id).await? {
        Some(list) => Ok(list),
        None => state
            .gateway
            .list_jobs(cfg, agent_id)
            .await
            .map_err(|e| e.to_string()),
    }
}

pub async fn list_all_jobs_hybrid(state: &AppState, cfg: &IrisConfig) -> AllJobsResponse {
    let futs = cfg.agents.iter().map(|agent| {
        let agent_id = agent.id.clone();
        let host_id = agent.host_id.clone();
        let agent_name = agent.name.clone();
        async move {
            list_agent_jobs_hybrid(state, cfg, &agent_id)
                .await
                .map_err(|message| AgentFetchError {
                    host_id,
                    agent_id,
                    agent_name,
                    message,
                })
        }
    });
    let mut jobs = Vec::new();
    let mut errors = Vec::new();
    for res in join_all(futs).await {
        match res {
            Ok(mut list) => jobs.append(&mut list),
            Err(err) => errors.push(err),
        }
    }
    AllJobsResponse { jobs, errors }
}

/// One run of a job. Its result is in the chat it left behind.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRun {
    /// None for a run without a chat: a script, or a run that failed before it began.
    pub session_id: Option<String>,
    /// Epoch seconds.
    pub started_at: Option<f64>,
    pub ended_at: Option<f64>,
    pub running: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobRuns {
    /// False where no run history is served: the HTTP API, and a Hermes without the route.
    pub supported: bool,
    /// Newest first.
    pub runs: Vec<JobRun>,
}

const JOB_RUNS_LIMIT: usize = 5;

fn job_run(row: &Value) -> JobRun {
    let flag = |key: &str| row.get(key).and_then(Value::as_bool).unwrap_or(false);
    let ended_at = row.get("ended_at").and_then(Value::as_f64);
    JobRun {
        // The gateway lists a run without a chat under a made-up `cron_output:` id.
        session_id: row
            .get("id")
            .and_then(Value::as_str)
            .filter(|id| !id.is_empty() && !id.starts_with("cron_output:"))
            .map(str::to_string),
        started_at: row.get("started_at").and_then(Value::as_f64),
        ended_at,
        running: ended_at.is_none() && (flag("is_active") || flag("scheduler_owned")),
    }
}

/// The newest runs of one job (`native-http /api/cron/jobs/{id}/runs`).
pub async fn list_job_runs(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    job_id: &str,
) -> Result<JobRuns, String> {
    let job_path = job_path(Some(job_id), Some("runs"))?;
    let unsupported = JobRuns { supported: false, runs: Vec::new() };
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(unsupported);
    };
    let path = format!(
        "/api/cron/jobs{job_path}?{}&limit={JOB_RUNS_LIMIT}",
        profile_query_required(profile.as_deref())
    );
    let resp = host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
        .map_err(map_native_err)?;
    if matches!(resp.status, 404 | 405) {
        return Ok(unsupported);
    }
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    let rows = raw
        .get("runs")
        .and_then(Value::as_array)
        .ok_or("The gateway sent no list of runs.")?;
    Ok(JobRuns {
        supported: true,
        runs: rows.iter().take(JOB_RUNS_LIMIT).map(job_run).collect(),
    })
}

/// The path below a jobs route: nothing for the list itself, else one job and the action on it.
pub(crate) fn job_path(job_id: Option<&str>, action: Option<&str>) -> Result<String, String> {
    let Some(job_id) = job_id else {
        return Ok(String::new());
    };
    let job = path_segment("job", job_id)?;
    Ok(match action {
        Some(action) => format!("/{job}/{action}"),
        None => format!("/{job}"),
    })
}

pub async fn job_action_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    method: Method,
    job_id: Option<&str>,
    action: Option<&str>,
    body: Option<&Value>,
) -> Result<Option<Value>, String> {
    // An edit is wrapped on this route; the HTTP API takes the fields themselves.
    let wrapped = (method == Method::PATCH)
        .then(|| body.map(|fields| json!({ "updates": fields })))
        .flatten();
    let body = wrapped.as_ref().or(body);
    let (native_method, native_action) = match (method, action) {
        (Method::PATCH, action) => (Method::PUT, action),
        (_, Some("run")) => (Method::POST, Some("trigger")),
        other => other,
    };
    let job_path = job_path(job_id, native_action)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let path = format!(
        "/api/cron/jobs{job_path}?{}",
        profile_query_required(profile.as_deref())
    );
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            native_method,
            &path,
            profile.as_deref(),
            body,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    parse_native_http_json(&resp, &path)
        .map(Some)
        .map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------------------
// Provider auth (`native-http /api/providers/oauth*` + WS `model.save_key`)
// ---------------------------------------------------------------------------------------

pub async fn get_provider_auth_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<ProviderAuthSnapshot>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        "/api/providers/oauth".to_string()
    } else {
        format!("/api/providers/oauth?{pq}")
    };
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    Ok(Some(crate::provider_auth::parse_snapshot_from_oauth(&raw)))
}

pub async fn start_provider_login_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
) -> Result<Option<DeviceLoginStart>, String> {
    let provider = path_segment("provider", provider_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        format!("/api/providers/oauth/{}/start", provider)
    } else {
        format!(
            "/api/providers/oauth/{}/start?{pq}",
            provider
        )
    };
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            Method::POST,
            &path,
            profile.as_deref(),
            Some(&json!({})),
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    crate::provider_auth::parse_login_start(&raw).map(Some)
}

pub async fn poll_provider_login_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
    session_id: &str,
) -> Result<Option<DeviceLoginStatus>, String> {
    let provider = path_segment("provider", provider_id)?;
    let login = path_segment("sign-in", session_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        format!(
            "/api/providers/oauth/{}/poll/{}",
            provider,
            login
        )
    } else {
        format!(
            "/api/providers/oauth/{}/poll/{}?{pq}",
            provider,
            login
        )
    };
    let resp = match host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(r) => r,
        Err(err) => return Err(map_native_err(err)),
    };
    if resp.status == 404 {
        return Ok(Some(DeviceLoginStatus {
            status: "expired".to_string(),
            error_message: Some(
                "The sign-in session ended on the gateway. Start sign-in again.".into(),
            ),
            account_email: None,
        }));
    }
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    Ok(Some(crate::provider_auth::parse_login_status(&raw)))
}

pub async fn cancel_provider_login_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Option<()>, String> {
    let login = path_segment("sign-in", session_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        format!(
            "/api/providers/oauth/sessions/{}",
            login
        )
    } else {
        format!(
            "/api/providers/oauth/sessions/{}?{pq}",
            login
        )
    };
    match host_link
        .native_http(
            state.gateway.http_client(),
            Method::DELETE,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
    {
        Ok(_) => Ok(Some(())),
        Err(err) => Err(map_native_err(err)),
    }
}

/// The name of the variable the key was stored in, or an empty text when the gateway names none.
pub async fn set_provider_api_key_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    provider_id: &str,
    api_key: &str,
) -> Result<Option<String>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            "model.save_key",
            json!({ "slug": provider_id, "api_key": api_key }),
            RPC_TIMEOUT,
        )
        .await
    {
        // The answer is the provider's refreshed row; it does not name the variable.
        Ok(_) => Ok(Some(String::new())),
        Err(err) => Err(map_native_err(err)),
    }
}

// ---------------------------------------------------------------------------------------
// Gap #1: Gateway-wide pending approvals (`plugin-rpc-v1` + WS `approval.pending`)
// ---------------------------------------------------------------------------------------

pub async fn list_pending_approvals_hybrid(
    state: &AppState,
    cfg: &IrisConfig,
) -> Vec<GatewayPendingApproval> {
    list_pending_approvals_hybrid_with(
        &state.links,
        &state.gateway,
        Some(&state.session_cache),
        cfg,
    )
    .await
}

pub(crate) async fn list_pending_approvals_hybrid_with(
    links: &crate::session_link::SessionLinks,
    gateway: &crate::gateway::GatewayClient,
    session_cache: Option<&SessionCacheStore>,
    cfg: &IrisConfig,
) -> Vec<GatewayPendingApproval> {
    let mut out = Vec::new();
    let futs = cfg.agents.iter().map(|agent| {
        let agent_id = agent.id.clone();
        let host_id = agent.host_id.clone();
        async move {
            if let Some((host_link, profile)) = links.host_link_for_agent(cfg, &agent_id) {
                let (link_state, _, _, _) = host_link.host_status();
                if !host_link.is_connected()
                    && matches!(link_state.as_str(), "idle" | "connecting")
                    && session_cache.is_some_and(|c| c.get_host(&host_id).is_some())
                {
                    return Vec::new();
                }
                // Try `plugin.iris-gateway-bridge.approvals` first (covers cron/messaging too).
                return match host_link
                    .rpc_call(
                        profile.as_deref(),
                        &bridge_method("approvals"),
                        json!({}),
                        Duration::from_secs(4),
                    )
                    .await
                {
                    Ok(val) => parse_pending_approvals(&agent_id, &host_id, &val),
                    Err(err) if is_method_not_found(&err) => {
                        // Native WS fallback: inspect live sessions via `session.list(scope="live")`
                        // -> `approval.pending` for each running session.
                        collect_ws_pending_approvals(
                            &host_link,
                            profile.as_deref(),
                            &agent_id,
                            &host_id,
                        )
                        .await
                    }
                    Err(_) => Vec::new(),
                };
            }
            // Explicit LegacyHttpApi host (remote or switched to older mode): use `:8642` bridge route.
            gateway
                .list_agent_pending_approvals(cfg, &agent_id)
                .await
        }
    });
    for mut list in join_all(futs).await {
        out.append(&mut list);
    }
    out
}

async fn collect_ws_pending_approvals(
    host_link: &std::sync::Arc<HostLink>,
    profile: Option<&str>,
    agent_id: &str,
    host_id: &str,
) -> Vec<GatewayPendingApproval> {
    if !host_link.is_connected() {
        return Vec::new();
    }
    let Ok(list) = host_link
        .rpc_call(
            profile,
            "session.list",
            json!({ "scope": "live", "limit": 50 }),
            Duration::from_secs(4),
        )
        .await
    else {
        return Vec::new();
    };
    let sids: Vec<String> = list
        .get("sessions")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|row| row.get("session_id").and_then(Value::as_str).map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    if sids.is_empty() {
        return Vec::new();
    }
    let concurrency = sids.len().min(APPROVAL_POLL_CONCURRENCY);
    let mut by_slot: Vec<Vec<GatewayPendingApproval>> =
        (0..sids.len()).map(|_| Vec::new()).collect();
    let mut pending = stream::iter(sids.into_iter().enumerate())
        .map(|(idx, sid)| async move {
            if !host_link.is_connected() {
                return (idx, Vec::new());
            }
            let Ok(val) = host_link
                .rpc_call(
                    profile,
                    "approval.pending",
                    json!({ "session_id": sid }),
                    Duration::from_secs(4),
                )
                .await
            else {
                return (idx, Vec::new());
            };
            let mut found = Vec::new();
            if let Some(items) = val.get("approvals").and_then(Value::as_array) {
                for item in items {
                    let Some(request_id) = item.get("request_id").and_then(Value::as_str) else {
                        continue;
                    };
                    found.push(GatewayPendingApproval {
                        agent_id: agent_id.to_string(),
                        host_id: host_id.to_string(),
                        session_id: sid.clone(),
                        run_id: None,
                        request_id: request_id.to_string(),
                        execution_generation: item
                            .get("execution_generation")
                            .and_then(Value::as_i64),
                        tool: item.get("tool").and_then(Value::as_str).map(str::to_string),
                        command: item
                            .get("command")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        description: item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        reason: item
                            .get("reason")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        choices: item
                            .get("choices")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(|c| c.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_else(|| vec!["once".into(), "session".into(), "deny".into()]),
                        timeout_seconds: approval_timeout_seconds(item),
                    });
                }
            }
            (idx, found)
        })
        .buffer_unordered(concurrency);
    while let Some((idx, items)) = pending.next().await {
        by_slot[idx] = items;
    }
    by_slot.into_iter().flatten().collect()
}

fn parse_pending_approvals(
    agent_id: &str,
    host_id: &str,
    val: &Value,
) -> Vec<GatewayPendingApproval> {
    val.get("approvals")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let session_id = item.get("session_id").and_then(Value::as_str)?.to_string();
                    let request_id = item.get("request_id").and_then(Value::as_str)?.to_string();
                    Some(GatewayPendingApproval {
                        agent_id: agent_id.to_string(),
                        host_id: host_id.to_string(),
                        session_id,
                        run_id: item.get("run_id").and_then(Value::as_str).map(str::to_string),
                        request_id,
                        execution_generation: item
                            .get("execution_generation")
                            .and_then(Value::as_i64),
                        tool: item.get("tool").and_then(Value::as_str).map(str::to_string),
                        command: item
                            .get("command")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        description: item
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        reason: item
                            .get("reason")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        choices: item
                            .get("choices")
                            .and_then(Value::as_array)
                            .map(|a| {
                                a.iter()
                                    .filter_map(|c| c.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default(),
                        timeout_seconds: approval_timeout_seconds(item),
                    })
                })
                .collect()
        })
        .unwrap_or_default()
}

/// A positive `timeout_s` of a listed approval, when the gateway reports one.
fn approval_timeout_seconds(item: &Value) -> Option<f64> {
    item.get("timeout_s")
        .and_then(Value::as_f64)
        .filter(|s| s.is_finite() && *s > 0.0)
}

pub async fn respond_pending_approval_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    body: &RespondPendingApprovalRequest,
) -> Result<Option<Value>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let params = json!({
        "session_id": body.session_id,
        "request_id": body.request_id,
        "execution_generation": body.execution_generation,
        "choice": body.choice,
    });
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("approval_respond"),
            params,
            Duration::from_secs(45),
        )
        .await
    {
        Ok(val) => Ok(Some(val)),
        Err(err) if is_method_not_found(&err) => {
            // Fall back to direct WS `approval.respond`.
            let ws_params = json!({
                "session_id": body.session_id,
                "execution_generation": body.execution_generation,
                "prompt_id": body.request_id,
                "choice": body.choice,
            });
            host_link
                .rpc_call(
                    profile.as_deref(),
                    "approval.respond",
                    ws_params,
                    Duration::from_secs(45),
                )
                .await
                .map(Some)
                .map_err(map_native_err)
        }
        Err(err) => Err(map_native_err(err)),
    }
}

// ---------------------------------------------------------------------------------------
// Gap #2: Titles (`plugin-rpc-v1` + native WS `llm.oneshot`)
// ---------------------------------------------------------------------------------------

pub async fn get_title_capabilities_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<TitleCapabilities>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("title_capabilities"),
            json!({}),
            Duration::from_secs(8),
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::session_titles::parse_capabilities(&raw))),
        Err(err) if is_method_not_found(&err) => Ok(Some(TitleCapabilities {
            bridge_available: true,
            available: true,
            native_enabled: Some(true),
            native_model: Some(true),
        })),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn generate_session_title_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    request: &TitleRequest,
) -> Option<TitleResult> {
    let (host_link, profile) = state.links.host_link_for_agent(cfg, agent_id)?;
    if !crate::session_titles::has_user_content(request) {
        return Some(TitleResult::without_title(
            "no_title",
            Some("nothing_to_title".to_string()),
        ));
    }
    let body = crate::session_titles::build_body(request);
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("title_generate"),
            body,
            Duration::from_secs(25),
        )
        .await
    {
        Ok(raw) => Some(crate::session_titles::parse_result(&raw)),
        Err(err) if is_method_not_found(&err) => {
            // Native Hermes WS `llm.oneshot` fallback when bridge plugin isn't installed.
            let excerpt: String = request
                .messages
                .iter()
                .take(4)
                .map(|m| format!("{}: {}", m.role, m.text.trim()))
                .collect::<Vec<_>>()
                .join("\n");
            let prompt = format!(
                "Write one short 3-to-7 word sentence-case title for this conversation (title alone, no quotes or punctuation):\n\n{excerpt}"
            );
            let mut params = Map::new();
            params.insert("prompt".into(), json!(prompt));
            params.insert("max_tokens".into(), json!(64));
            if let (Some(p), Some(m)) = (&request.provider, &request.model) {
                params.insert("provider".into(), json!(p));
                params.insert("model".into(), json!(m));
            }
            match host_link
                .rpc_call(
                    profile.as_deref(),
                    "llm.oneshot",
                    Value::Object(params),
                    Duration::from_secs(25),
                )
                .await
            {
                Ok(val) => {
                    let text = val
                        .get("text")
                        .or_else(|| val.get("content"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .trim()
                        .trim_matches('"')
                        .trim();
                    Some(crate::session_titles::parse_result(&json!({
                        "title": if text.is_empty() { Value::Null } else { json!(text) },
                        "model": val.get("model"),
                        "provider": val.get("provider"),
                    })))
                }
                Err(_) => Some(TitleResult::without_title("failed", None)),
            }
        }
        Err(_) => Some(TitleResult::without_title("failed", None)),
    }
}

// ---------------------------------------------------------------------------------------
// Gap #3: Fallback model chain & live model switch events
// ---------------------------------------------------------------------------------------

pub async fn get_fallback_chain_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<GatewayFallbackChain>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("model_fallback_get"),
            json!({}),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_chain(&raw))),
        Err(err) if is_method_not_found(&err) => Ok(Some(GatewayFallbackChain::bridge_absent())),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn set_fallback_chain_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    chain: &[FavoriteModel],
) -> Result<Option<GatewayFallbackChain>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("model_fallback_set"),
            json!({ "chain": chain }),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_chain(&raw))),
        Err(err) if is_method_not_found(&err) => Err(
            "Fallback chain editing requires syncing the Iris bridge plugin to this gateway."
                .to_string(),
        ),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn get_delegation_defaults_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<GatewayDelegationDefaults>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("delegation_defaults_get"),
            json!({}),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_delegation_defaults(&raw))),
        Err(err) if is_method_not_found(&err) => {
            Ok(Some(GatewayDelegationDefaults::bridge_absent()))
        }
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn set_delegation_defaults_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    defaults: &SubagentModelConfig,
) -> Result<Option<GatewayDelegationDefaults>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let body = crate::agent_models::delegation_defaults_wire_body(defaults);
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("delegation_defaults_set"),
            body,
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_delegation_defaults(&raw))),
        Err(err) if is_method_not_found(&err) => {
            Ok(Some(GatewayDelegationDefaults::bridge_absent()))
        }
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn get_tool_routes_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Option<GatewayToolRoutes>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("tool_routes_get"),
            json!({}),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_tool_routes(&raw))),
        Err(err) if is_method_not_found(&err) => Ok(Some(GatewayToolRoutes::bridge_absent())),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn set_tool_routes_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    computer_use: Option<&ComputerUseRouteConfig>,
) -> Result<Option<GatewayToolRoutes>, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let body = crate::agent_models::tool_routes_wire_body(computer_use);
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("tool_routes_set"),
            body,
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => Ok(Some(crate::agent_models::parse_tool_routes(&raw))),
        Err(err) if is_method_not_found(&err) => Ok(Some(GatewayToolRoutes::bridge_absent())),
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn get_model_events_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Option<SessionModelEvents>, String> {
    let Some((host_link, _)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(None);
    };
    let events = host_link.model_events_for(session_id);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64())
        .unwrap_or(0.0);
    Ok(Some(crate::agent_models::parse_model_events(&json!({
        "bridge": { "version": 1 },
        "now": now,
        "events": events,
    }))))
}

// ---------------------------------------------------------------------------------------
// Gap #4: Account pool (`plugin-rpc-v1` + `native-http GET /api/credentials/pool`)
// ---------------------------------------------------------------------------------------

pub async fn get_account_pool_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: Option<&str>,
) -> Result<Option<AccountPoolSnapshot>, String> {
    let (resolved_id, host_name) = crate::account_pool::resolve_target_agent(cfg, agent_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, &resolved_id) else {
        return Ok(None);
    };
    match host_link
        .rpc_call(
            profile.as_deref(),
            &bridge_method("account_pool_list"),
            json!({}),
            RPC_TIMEOUT,
        )
        .await
    {
        Ok(raw) => {
            let providers = raw
                .get("providers")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(crate::account_pool::parse_provider)
                        .collect()
                })
                .unwrap_or_default();
            Ok(Some(AccountPoolSnapshot {
                bridge_available: true,
                agent_id: resolved_id,
                host_name,
                providers,
            }))
        }
        Err(err) if is_method_not_found(&err) => {
            // Read-only fallback via `native-http GET /api/credentials/pool`.
            let pq = profile_query(profile.as_deref());
            let path = if pq.is_empty() {
                "/api/credentials/pool".to_string()
            } else {
                format!("/api/credentials/pool?{pq}")
            };
            match host_link
                .native_http(
                    state.gateway.http_client(),
                    Method::GET,
                    &path,
                    profile.as_deref(),
                    None,
                    None,
                    HTTP_TIMEOUT,
                )
                .await
            {
                Ok(resp) if (200..300).contains(&resp.status) => {
                    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
                    let providers = raw
                        .get("providers")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|p| {
                                    let prov_id = p.get("provider").and_then(Value::as_str)?;
                                    let entries = p.get("entries").and_then(Value::as_array)?;
                                    let accounts: Vec<Value> = entries
                                        .iter()
                                        .enumerate()
                                        .map(|(idx, e)| {
                                            json!({
                                                "id": e.get("id").and_then(Value::as_str).unwrap_or(""),
                                                "label": e.get("label").and_then(Value::as_str).unwrap_or(""),
                                                "auth_type": e.get("auth_type").and_then(Value::as_str).unwrap_or("oauth"),
                                                "priority": e.get("priority").and_then(Value::as_u64).unwrap_or(idx as u64),
                                                "is_active": idx == 0,
                                                "status": "ready",
                                            })
                                        })
                                        .collect();
                                    crate::account_pool::parse_provider(&json!({
                                        "provider": prov_id,
                                        "name": prov_id,
                                        "accounts": accounts,
                                    }))
                                })
                                .collect()
                        })
                        .unwrap_or_default();
                    Ok(Some(AccountPoolSnapshot {
                        bridge_available: true,
                        agent_id: resolved_id,
                        host_name,
                        providers,
                    }))
                }
                _ => Ok(Some(AccountPoolSnapshot::bridge_absent(
                    resolved_id,
                    host_name,
                ))),
            }
        }
        Err(err) => Err(map_native_err(err)),
    }
}

pub async fn mutate_account_pool_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: Option<&str>,
    rpc_name: &str,
    params: Value,
) -> Result<Option<ProviderAccountPool>, String> {
    let (resolved_id, _) = crate::account_pool::resolve_target_agent(cfg, agent_id)?;
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, &resolved_id) else {
        return Ok(None);
    };
    let method = bridge_method(rpc_name);
    match host_link
        .rpc_call(profile.as_deref(), &method, params, RPC_TIMEOUT)
        .await
    {
        Ok(raw) => crate::account_pool::parse_provider(&raw)
            .map(Some)
            .ok_or_else(|| "Unexpected response from gateway account pool.".to_string()),
        Err(err) if is_method_not_found(&err) => Err(
            "Account pool editing requires syncing the Iris bridge plugin to this gateway."
                .to_string(),
        ),
        Err(err) => Err(map_native_err(err)),
    }
}

// ---------------------------------------------------------------------------------------
// Sub-agents: live WS (`subagent.*` + `session.transcript`) & historical bridge RPC
// ---------------------------------------------------------------------------------------

fn normalize_subagent_row(raw: &Value, is_live: bool) -> Option<Value> {
    let obj = raw.as_object()?;
    let subagent_id = obj
        .get("subagent_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let mut out = Map::new();
    out.insert("subagentId".into(), json!(subagent_id));
    for (src, dst) in [
        ("parent_id", "parentId"),
        ("child_session_id", "childSessionId"),
        ("delegation_id", "delegationId"),
        ("goal", "goal"),
        ("model", "model"),
        ("provider", "provider"),
        ("status", "status"),
        ("last_tool", "lastTool"),
        ("summary", "summary"),
    ] {
        if let Some(val) = obj.get(src).and_then(Value::as_str).filter(|s| !s.is_empty()) {
            out.insert(dst.into(), json!(val));
        }
    }
    for (src, dst) in [
        ("depth", "depth"),
        ("tool_count", "toolCount"),
        ("input_tokens", "inputTokens"),
        ("output_tokens", "outputTokens"),
        ("reasoning_tokens", "reasoningTokens"),
        ("api_calls", "apiCalls"),
    ] {
        if let Some(val) = obj.get(src).and_then(Value::as_i64) {
            out.insert(dst.into(), json!(val));
        }
    }
    for (src, dst) in [
        ("started_at", "startedAt"),
        ("ended_at", "endedAt"),
        ("duration_seconds", "durationSeconds"),
    ] {
        if let Some(val) = obj.get(src).and_then(Value::as_f64) {
            out.insert(dst.into(), json!(val));
        }
    }
    if let Some(accepting) = obj.get("accepting_steer").and_then(Value::as_bool) {
        out.insert("acceptingSteer".into(), json!(accepting));
    }
    out.insert("live".into(), json!(is_live));
    Some(Value::Object(out))
}

fn merge_subagent_rosters(historical: &[Value], active: &[Value]) -> Vec<Value> {
    let mut order: Vec<String> = Vec::new();
    let mut by_id: std::collections::HashMap<String, Map<String, Value>> =
        std::collections::HashMap::new();

    for raw in historical {
        if let Some(Value::Object(map)) = normalize_subagent_row(raw, false) {
            if let Some(id) = map.get("subagentId").and_then(Value::as_str) {
                order.push(id.to_string());
                by_id.insert(id.to_string(), map);
            }
        }
    }
    for raw in active {
        if let Some(Value::Object(live_map)) = normalize_subagent_row(raw, true) {
            if let Some(id) = live_map.get("subagentId").and_then(Value::as_str) {
                if let Some(existing) = by_id.get_mut(id) {
                    for (k, v) in live_map {
                        existing.insert(k, v);
                    }
                } else {
                    order.push(id.to_string());
                    by_id.insert(id.to_string(), live_map);
                }
            }
        }
    }
    order
        .into_iter()
        .filter_map(|id| by_id.remove(&id).map(Value::Object))
        .collect()
}

pub async fn list_session_subagents_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(json!({
            "supported": false,
            "sessionId": session_id,
            "subagents": [],
        }));
    };
    let params = json!({ "session_id": session_id });
    let history_method = bridge_method("subagents_list");
    let (live_res, hist_res) = tokio::join!(
        host_link.rpc_call(profile.as_deref(), "subagent.list", params.clone(), RPC_TIMEOUT),
        host_link.rpc_call(
            profile.as_deref(),
            &history_method,
            params,
            RPC_TIMEOUT,
        )
    );
    let active_rows = match live_res {
        Ok(val) => val
            .get("subagents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        Err(LinkError::Refused { ref reason, .. }) if reason == "not_found" => Vec::new(),
        Err(err) if is_method_not_found(&err) => Vec::new(),
        Err(err) => return Err(map_native_err(err)),
    };
    let historical_rows = match hist_res {
        Ok(val) => val
            .get("subagents")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        Err(_) => Vec::new(),
    };
    let merged = merge_subagent_rosters(&historical_rows, &active_rows);
    Ok(json!({
        "supported": true,
        "sessionId": session_id,
        "subagents": merged,
    }))
}

pub async fn get_subagent_tail_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    subagent_id: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(json!({
            "subagentId": subagent_id,
            "available": false,
            "text": "",
            "truncated": false,
        }));
    };
    let params = json!({
        "session_id": session_id,
        "subagent_id": subagent_id,
    });
    let val = host_link
        .rpc_call(profile.as_deref(), "subagent.tail", params, RPC_TIMEOUT)
        .await
        .map_err(map_native_err)?;
    Ok(json!({
        "subagentId": val.get("subagent_id").and_then(Value::as_str).unwrap_or(subagent_id),
        "available": val.get("available").and_then(Value::as_bool).unwrap_or(false),
        "text": val.get("text").and_then(Value::as_str).unwrap_or(""),
        "truncated": val.get("truncated").and_then(Value::as_bool).unwrap_or(false),
    }))
}

/// Rows `session.transcript` returns when no `limit` is asked for.
const SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT: usize = 200;
/// The gateway refuses a `session.transcript` page larger than this.
const SUBAGENT_TRANSCRIPT_MAX_LIMIT: usize = 500;

/// Params of a sub-agent `session.transcript` read.
///
/// The gateway reads oldest first unless told otherwise, so `order: "latest"` is always sent:
/// the first page is then the newest rows (in display order) and `next_cursor` pages back
/// towards the start, null once the oldest row was served. A cursor is bound to the order it
/// was issued for, so the same order goes with every page.
fn subagent_transcript_params(
    session_id: &str,
    subagent_id: &str,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Value {
    let limit = limit
        .unwrap_or(SUBAGENT_TRANSCRIPT_DEFAULT_LIMIT)
        .clamp(1, SUBAGENT_TRANSCRIPT_MAX_LIMIT);
    let mut params = Map::new();
    params.insert("session_id".into(), json!(session_id));
    params.insert("subagent_id".into(), json!(subagent_id));
    params.insert("order".into(), json!("latest"));
    params.insert("limit".into(), json!(limit));
    if let Some(c) = cursor.map(str::trim).filter(|s| !s.is_empty()) {
        params.insert("cursor".into(), json!(c));
    }
    Value::Object(params)
}

fn non_null<'a>(row: &'a Value, key: &str) -> Option<&'a Value> {
    row.get(key).filter(|v| !v.is_null())
}

/// The call a gateway tool row describes (`name` + `args`), in the stored `tool_calls` shape.
fn tool_call_from_row(row: &Value) -> Option<Value> {
    let name = row
        .get("name")
        .or_else(|| row.get("tool_name"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())?;
    let arguments = match non_null(row, "args") {
        Some(Value::String(raw)) => raw.clone(),
        Some(args) => args.to_string(),
        None => "{}".to_string(),
    };
    let mut call = Map::new();
    if let Some(id) = non_null(row, "tool_call_id") {
        call.insert("id".into(), id.clone());
    }
    call.insert("type".into(), json!("function"));
    call.insert(
        "function".into(),
        json!({ "name": name, "arguments": arguments }),
    );
    Some(Value::Object(call))
}

/// Gateway transcript rows as the stored-message shape the transcript builder reads.
///
/// Reasoning, `display_content` and `tool_calls` are carried over as they are. The gateway's
/// display rows describe a call on its tool row (`name`, `args`) rather than on the assistant
/// row, so a tool row whose call no earlier `tool_calls` names gets that call added to the
/// assistant message it follows, or to an empty assistant message when there is none in the
/// page (the reply had no text of its own, or it lies on an older page).
fn map_subagent_transcript_rows(rows: &[Value]) -> Vec<Value> {
    let mut messages: Vec<Value> = Vec::with_capacity(rows.len());
    let mut known_calls: HashSet<String> = HashSet::new();
    // The assistant message the calls of the tool rows that follow belong to.
    let mut carrier: Option<usize> = None;
    for row in rows {
        let role = row
            .get("role")
            .and_then(Value::as_str)
            .unwrap_or("assistant");
        let mut msg = Map::new();
        msg.insert("id".into(), row.get("row_id").cloned().unwrap_or(Value::Null));
        msg.insert("role".into(), json!(role));
        msg.insert(
            "content".into(),
            row.get("text")
                .or_else(|| row.get("content"))
                .cloned()
                .unwrap_or_else(|| Value::String(String::new())),
        );
        for (to, from) in [
            ("tool_name", "name"),
            ("tool_call_id", "tool_call_id"),
            ("timestamp", "timestamp"),
            ("display_kind", "display_kind"),
            ("display_metadata", "display_metadata"),
        ] {
            msg.insert(to.into(), row.get(from).cloned().unwrap_or(Value::Null));
        }
        for key in [
            "display_content",
            "tool_calls",
            "reasoning",
            "reasoning_content",
            "finish_reason",
            "token_count",
        ] {
            if let Some(value) = non_null(row, key) {
                msg.insert(key.into(), value.clone());
            }
        }
        if let Some(calls) = row.get("tool_calls").and_then(Value::as_array) {
            known_calls.extend(
                calls
                    .iter()
                    .filter_map(|call| call.get("id").and_then(Value::as_str))
                    .map(str::to_string),
            );
        }

        if role != "tool" {
            messages.push(Value::Object(msg));
            carrier = (role == "assistant").then(|| messages.len() - 1);
            continue;
        }

        let call_id = row.get("tool_call_id").and_then(Value::as_str);
        let already_named = call_id.is_some_and(|id| known_calls.contains(id));
        if !already_named {
            if let Some(call) = tool_call_from_row(row) {
                let index = *carrier.get_or_insert_with(|| {
                    messages.push(json!({
                        "id": null,
                        "role": "assistant",
                        "content": "",
                        "timestamp": null,
                    }));
                    messages.len() - 1
                });
                if let Some(holder) = messages[index].as_object_mut() {
                    let calls = holder
                        .entry("tool_calls")
                        .or_insert_with(|| Value::Array(Vec::new()));
                    if !calls.is_array() {
                        *calls = Value::Array(Vec::new());
                    }
                    if let Some(list) = calls.as_array_mut() {
                        list.push(call);
                    }
                }
                if let Some(id) = call_id {
                    known_calls.insert(id.to_string());
                }
            }
        }
        messages.push(Value::Object(msg));
    }
    messages
}

/// The `get_subagent_transcript` reply for one `session.transcript` page.
fn subagent_transcript_response(session_id: &str, subagent_id: &str, val: &Value) -> Value {
    let rows = val
        .get("rows")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    json!({
        "sessionId": session_id,
        "subagentId": val.get("subagent_id").and_then(Value::as_str).unwrap_or(subagent_id),
        "childSessionId": val.get("child_session_id").cloned().unwrap_or(Value::Null),
        "available": val.get("available").and_then(Value::as_bool).unwrap_or(false),
        "running": val.get("running").and_then(Value::as_bool).unwrap_or(false),
        // Older rows: null once the page holds the start of the transcript.
        "nextCursor": val.get("next_cursor").cloned().unwrap_or(Value::Null),
        "messages": map_subagent_transcript_rows(rows),
    })
}

pub async fn get_subagent_transcript_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    subagent_id: &str,
    limit: Option<usize>,
    cursor: Option<&str>,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(json!({
            "sessionId": session_id,
            "subagentId": subagent_id,
            "childSessionId": null,
            "available": false,
            "running": false,
            "nextCursor": null,
            "messages": [],
        }));
    };
    let params = subagent_transcript_params(session_id, subagent_id, limit, cursor);
    let val = host_link
        .rpc_call(
            profile.as_deref(),
            "session.transcript",
            params,
            RPC_TIMEOUT,
        )
        .await
        .map_err(map_native_err)?;
    Ok(subagent_transcript_response(session_id, subagent_id, &val))
}

pub async fn steer_subagent_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    subagent_id: &str,
    text: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Err("Steering sub-agents requires a native gateway session connection.".into());
    };
    let params = json!({
        "session_id": session_id,
        "subagent_id": subagent_id,
        "text": text,
    });
    let val = host_link
        .rpc_call(profile.as_deref(), "subagent.steer", params, RPC_TIMEOUT)
        .await
        .map_err(map_native_err)?;
    Ok(json!({
        "status": val.get("status").and_then(Value::as_str).unwrap_or("rejected"),
        "subagentId": val.get("subagent_id").and_then(Value::as_str).unwrap_or(subagent_id),
        "text": val.get("text").and_then(Value::as_str).unwrap_or(text),
    }))
}

pub async fn stop_subagent_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    session_id: &str,
    subagent_id: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Err("Stopping sub-agents requires a native gateway session connection.".into());
    };
    let params = json!({
        "session_id": session_id,
        "subagent_id": subagent_id,
    });
    let val = host_link
        .rpc_call(profile.as_deref(), "subagent.interrupt", params, RPC_TIMEOUT)
        .await
        .map_err(map_native_err)?;
    Ok(json!({
        "found": val.get("found").and_then(Value::as_bool).unwrap_or(false),
        "subagentId": val.get("subagent_id").and_then(Value::as_str).unwrap_or(subagent_id),
    }))
}

// ---------------------------------------------------------------------------------------
// Delegation routing (native-http /api/delegation/routing + /api/delegation/backend)
// ---------------------------------------------------------------------------------------

pub async fn get_delegation_routing_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Ok(json!({
            "supported": false,
            "configured": "default",
            "blockedReason": null,
            "backends": [],
            "modelMapOptions": [],
        }));
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        "/api/delegation/routing".to_string()
    } else {
        format!("/api/delegation/routing?{pq}")
    };
    let resp = host_link
        .native_http(
            state.gateway.http_client(),
            Method::GET,
            &path,
            profile.as_deref(),
            None,
            None,
            HTTP_TIMEOUT,
        )
        .await
        .map_err(map_native_err)?;
    if resp.status == 404 {
        return Ok(json!({
            "supported": false,
            "configured": "default",
            "blockedReason": null,
            "backends": [],
            "modelMapOptions": [],
        }));
    }
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    let configured = raw
        .get("configured")
        .and_then(Value::as_str)
        .unwrap_or("default");
    let blocked_reason = raw
        .get("blocked_reason")
        .and_then(Value::as_str)
        .map(str::to_string);
    let backends = raw
        .get("backends")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let model_map_options = raw
        .get("model_map")
        .and_then(|m| m.get("options"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(json!({
        "supported": true,
        "configured": configured,
        "blockedReason": blocked_reason,
        "backends": backends,
        "modelMapOptions": model_map_options,
    }))
}

pub async fn set_delegation_backend_native(
    state: &AppState,
    cfg: &IrisConfig,
    agent_id: &str,
    backend: &str,
) -> Result<Value, String> {
    let Some((host_link, profile)) = state.links.host_link_for_agent(cfg, agent_id) else {
        return Err(
            "Changing the delegation backend requires a native gateway session connection.".into(),
        );
    };
    let pq = profile_query(profile.as_deref());
    let path = if pq.is_empty() {
        "/api/delegation/backend".to_string()
    } else {
        format!("/api/delegation/backend?{pq}")
    };
    let body = json!({
        "backend": backend.trim(),
        "profile": profile.as_deref(),
    });
    let resp = host_link
        .native_http(
            state.gateway.http_client(),
            Method::PUT,
            &path,
            profile.as_deref(),
            Some(&body),
            None,
            HTTP_TIMEOUT,
        )
        .await
        .map_err(map_native_err)?;
    let raw = parse_native_http_json(&resp, &path).map_err(|e| e.to_string())?;
    Ok(json!({
        "ok": raw.get("ok").and_then(Value::as_bool).unwrap_or(true),
        "backend": raw.get("backend").and_then(Value::as_str).unwrap_or(backend.trim()),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_switch_uses_the_bridge_manifest_id() {
        let manifest = include_str!("../../plugins/iris-gateway-bridge/plugin.yaml");
        let id = manifest
            .lines()
            .find_map(|line| line.strip_prefix("name: "))
            .unwrap();
        assert_eq!(
            bridge_method("account_pool_priority"),
            format!("plugin.{}.account_pool_priority", id.trim())
        );
    }

    #[test]
    fn session_cache_store_persists_and_reloads_metadata_without_secrets() {
        let dir = tempfile::tempdir().expect("tempdir");
        let config_path = dir.path().join("config.json");
        let store = SessionCacheStore::beside_config(&config_path);
        assert!(store.get_host("host-local").is_none());

        let sample = NormalizedSession {
            id: "local-s1".into(),
            title: "Startup cache test".into(),
            preview: "Hello world".into(),
            host_id: "host-local".into(),
            agent_id: "agent-alpha".into(),
            agent_name: "Alpha".into(),
            agent_color: "#6366f1".into(),
            project_name: "demo-app".into(),
            project_inferred: false,
            cwd: Some("/workspace/demo-app".into()),
            git_branch: Some("main".into()),
            git_repo_root: None,
            model: Some("demo-model".into()),
            provider: Some("demo-provider".into()),
            reasoning_effort: None,
            status: "idle".into(),
            pinned: true,
            archived: false,
            created_at: 1700000000,
            updated_at: 1700000100,
            message_count: 4,
            source: Some("local".into()),
            title_origin: "gateway".into(),
            title_source: Some("auto".into()),
        };
        store.set_host("host-local", &[sample]);
        assert_eq!(store.get_host("host-local").unwrap().len(), 1);

        // Reload from disk beside config.json and verify round-trip.
        let reloaded = SessionCacheStore::beside_config(&config_path);
        let rows = reloaded.get_host("host-local").expect("reloaded host cache");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, "local-s1");
        assert_eq!(rows[0].title, "Startup cache test");

        // Clearing the host cache persists empty state.
        reloaded.set_host("host-local", &[]);
        let after_clear = SessionCacheStore::beside_config(&config_path);
        assert!(after_clear.get_host("host-local").is_none());
    }

    #[test]
    fn map_native_err_formats_unavailable_with_explicit_older_mode_guidance() {
        let msg = map_native_err(LinkError::Unavailable("old hermes".into()));
        assert!(msg.contains("HTTP API (older mode)"));
        assert!(msg.contains("old hermes"));
    }

    #[tokio::test]
    async fn probe_host_health_live_never_falls_back_to_http_api_for_unavailable_native_host() {
        use crate::config::{HostConfig, IrisConfig, SessionConnection};
        use crate::secrets::MemorySecretStore;
        use crate::session_link::SessionLinks;
        use crate::EventEmitter;
        use std::sync::Arc;
        use tokio::sync::broadcast;

        let mut cfg = IrisConfig::default();
        cfg.hosts = vec![HostConfig {
            id: "host-native".to_string(),
            name: "Local Native".to_string(),
            base_url: "http://127.0.0.1:1".to_string(),
            secret_ref: "iris-host:host-native".to_string(),
            hermes_home: None,
            gateway_restart_command: None,
            gateway_restart_timeout_secs: None,
            session_connection: SessionConnection::Auto,
        }];
        let (tx, _rx) = broadcast::channel(16);
        let links = Arc::new(SessionLinks::with_attach(
            EventEmitter::for_channel(tx),
            Arc::new(|_| Box::pin(async { Err("no native tickets".to_string()) })),
        ));
        let gateway = Arc::new(crate::gateway::GatewayClient::new(Arc::new(
            MemorySecretStore::default(),
        )));

        let health = probe_host_health_live(&links, &gateway, &cfg, "host-native").await;
        assert_eq!(health.status, "offline");
        assert!(
            health
                .error
                .as_deref()
                .unwrap_or("")
                .contains("HTTP API (older mode)"),
            "expected actionable native-unavailable health error, got: {:?}",
            health.error
        );
    }

    /// Iris with a local gateway at `origin` that is reached with tickets, and how many it asked for.
    fn native_fixture(
        dir: &tempfile::TempDir,
        origin: String,
    ) -> (AppState, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use crate::session_link::ticket_client::{
            DialError, DialWsFuture, HostDialer, HttpTicketGrant, MintHttpFuture,
        };
        use crate::session_link::SessionLinks;
        use crate::EventEmitter;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        struct Dialer {
            origin: String,
            tickets: Arc<AtomicUsize>,
        }
        impl HostDialer for Dialer {
            fn dial_ws(&self) -> DialWsFuture {
                Box::pin(async { Err(DialError::Unsupported("unused".into())) })
            }
            fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
                self.tickets.fetch_add(1, Ordering::SeqCst);
                let api_origin = self.origin.clone();
                Box::pin(async move {
                    Ok(HttpTicketGrant { api_origin, ticket: "t-1".into(), expires_in: 30 })
                })
            }
            fn probe_succeeded(&self) -> bool {
                true
            }
            fn invalidate_channel(&self) {}
        }

        let mut state = crate::media_stream::tests::fixture(dir, &origin);
        let tickets = Arc::new(AtomicUsize::new(0));
        let minted = Arc::clone(&tickets);
        state.links = Arc::new(SessionLinks::with_dialer_factory(
            EventEmitter::for_channel(state.web_events.clone()),
            Arc::new(move |_, _| {
                Arc::new(Dialer { origin: origin.clone(), tickets: Arc::clone(&minted) })
            }),
        ));
        (state, tickets)
    }

    #[tokio::test]
    async fn a_native_answer_past_the_limit_is_refused() {
        use futures_util::StreamExt;

        // Ends at some point, so a reader without a limit fails the test instead of hanging it.
        let app = axum::Router::new().fallback(|| async {
            let chunks = futures_util::stream::iter(0..100)
                .map(|_| Ok::<_, std::io::Error>(axum::body::Bytes::from(vec![b' '; 1024 * 1024])));
            axum::body::Body::from_stream(chunks)
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let dir = tempfile::tempdir().unwrap();
        let (state, _) = native_fixture(&dir, origin);
        let cfg = state.snapshot_config().unwrap();
        let refused = get_session_native(&state, &cfg, "alpha", "sess-1").await.unwrap_err();
        assert!(refused.contains("over the limit"), "{refused}");
        server.abort();
    }

    /// A gateway that answers every request with `status` and `answer`, and what it was asked.
    async fn answering_gateway(
        status: u16,
        answer: Value,
    ) -> (String, std::sync::Arc<Mutex<Vec<(String, String)>>>, tokio::task::JoinHandle<()>) {
        let seen = std::sync::Arc::new(Mutex::new(Vec::new()));
        let log = std::sync::Arc::clone(&seen);
        let app = axum::Router::new().fallback(
            move |method: axum::http::Method, uri: axum::http::Uri, body: String| {
                log.lock().unwrap().push((format!("{method} {uri}"), body));
                let status = axum::http::StatusCode::from_u16(status).unwrap();
                let answer = answer.clone();
                async move { (status, axum::Json(answer)) }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        (origin, seen, server)
    }

    #[tokio::test]
    async fn an_edited_job_is_sent_the_way_each_route_reads_it() {
        let (origin, seen, server) = answering_gateway(200, json!({})).await;
        let dir = tempfile::tempdir().unwrap();
        let (state, _) = native_fixture(&dir, origin);
        let cfg = state.snapshot_config().unwrap();
        let fields = json!({ "name": "Nightly check", "schedule": "0 9 * * 1-5" });

        for (method, id) in [(Method::PATCH, Some("job-1")), (Method::POST, None)] {
            job_action_native(&state, &cfg, "alpha", method.clone(), id, None, Some(&fields)).await.unwrap();
            state.gateway.job_action(&cfg, "alpha", method, id, None, Some(&fields)).await.unwrap();
        }
        let bodies: Vec<Value> =
            seen.lock().unwrap().iter().map(|(_, body)| serde_json::from_str(body).unwrap()).collect();
        assert_eq!(bodies, [json!({ "updates": fields }), fields.clone(), fields.clone(), fields]);
        server.abort();
    }

    #[tokio::test]
    async fn past_runs_are_listed_with_the_chat_each_one_left() {
        let (origin, seen, server) = answering_gateway(
            200,
            json!({ "runs": [
                { "id": "local-3", "started_at": 300.5, "ended_at": null, "is_active": false, "scheduler_owned": true },
                { "id": "local-2", "started_at": 200, "ended_at": 260.0, "is_active": false },
                { "id": "cron_output:job-1:exec:0", "started_at": 100.0, "ended_at": 100.0 },
                { "id": "local-0", "started_at": 50.0, "ended_at": null, "is_active": false, "scheduler_owned": false },
            ], "limit": 5 }),
        )
        .await;
        let dir = tempfile::tempdir().unwrap();
        let (state, _) = native_fixture(&dir, origin);
        let cfg = state.snapshot_config().unwrap();

        let history = list_job_runs(&state, &cfg, "alpha", "job-1").await.unwrap();
        let run = |id: Option<&str>, started, ended_at, running| JobRun {
            session_id: id.map(str::to_string),
            started_at: Some(started),
            ended_at,
            running,
        };
        assert!(history.supported);
        assert_eq!(
            history.runs,
            [
                run(Some("local-3"), 300.5, None, true),
                run(Some("local-2"), 200.0, Some(260.0), false),
                run(None, 100.0, Some(100.0), false),
                // Its process died: nothing holds it any more.
                run(Some("local-0"), 50.0, None, false),
            ]
        );
        assert_eq!(seen.lock().unwrap()[0].0, "GET /api/cron/jobs/job-1/runs?profile=default&limit=5");

        assert_eq!(list_job_runs(&state, &cfg, "alpha", "../config").await.unwrap_err(), "Invalid job id.");
        assert_eq!(seen.lock().unwrap().len(), 1);
        server.abort();
    }

    #[tokio::test]
    async fn a_host_without_run_history_says_so_and_a_failing_one_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        // A Hermes from before the route existed.
        let (origin, _, server) = answering_gateway(404, json!({ "detail": "Not Found" })).await;
        let (state, _) = native_fixture(&dir, origin);
        let mut cfg = state.snapshot_config().unwrap();
        assert!(!list_job_runs(&state, &cfg, "alpha", "job-1").await.unwrap().supported);
        server.abort();

        let (origin, seen, server) = answering_gateway(503, json!({ "detail": "Not ready" })).await;
        let (state, _) = native_fixture(&dir, origin);
        assert!(list_job_runs(&state, &cfg, "alpha", "job-1").await.is_err());

        // The older HTTP API has no such route, so nothing is asked.
        let asked = seen.lock().unwrap().len();
        cfg.hosts[0].session_connection = crate::config::SessionConnection::Api;
        assert!(!list_job_runs(&state, &cfg, "alpha", "job-1").await.unwrap().supported);
        assert_eq!(seen.lock().unwrap().len(), asked);
        server.abort();
    }

    #[tokio::test]
    async fn words_are_looked_up_in_messages_as_a_phrase_and_one_by_one() {
        let (origin, seen, server) = answering_gateway(
            200,
            json!({ "results": [
                { "session_id": "local-9", "title": "Dark mode", "role": "assistant",
                  "snippet": "...a >>>white<<< >>>flash<<< on load...", "last_active": 300.5, "archived": 1 },
                { "session_id": "local-4", "title": null, "role": null, "snippet": "Hello",
                  "last_active": null, "session_started": 200 },
                { "title": "a row without an id" },
            ] }),
        )
        .await;
        let dir = tempfile::tempdir().unwrap();
        let (state, _) = native_fixture(&dir, origin);
        let cfg = state.snapshot_config().unwrap();

        let found = search_messages(&state, &cfg, "alpha", "  white   flash ").await.unwrap();
        assert!(found.supported);
        // Both requests found the same two chats: each is listed once, as the phrase match.
        assert_eq!(
            found.hits,
            [
                MessageSearchHit {
                    session_id: "local-9".into(),
                    title: Some("Dark mode".into()),
                    snippet: "...a >>>white<<< >>>flash<<< on load...".into(),
                    role: Some("assistant".into()),
                    last_active: Some(300.5),
                    archived: true,
                    exact: true,
                },
                MessageSearchHit {
                    session_id: "local-4".into(),
                    title: None,
                    snippet: "Hello".into(),
                    role: None,
                    last_active: Some(200.0),
                    archived: false,
                    exact: true,
                },
            ]
        );
        let mut asked: Vec<String> = seen.lock().unwrap().iter().map(|(line, _)| line.clone()).collect();
        asked.sort();
        assert_eq!(
            asked,
            [
                "GET /api/sessions/search?q=%22white%20flash%22&limit=30&exclude_sources=tool,subagent,delegate",
                "GET /api/sessions/search?q=white%20flash&limit=30&exclude_sources=tool,subagent,delegate",
            ]
        );
        server.abort();
    }

    #[test]
    fn a_search_never_adds_to_the_request() {
        assert_eq!(message_search_queries("  "), []);
        assert_eq!(message_search_queries("flash"), [("flash".to_string(), true)]);
        assert_eq!(message_search_queries("\"a b\" c"), [("\"a b\" c".to_string(), true)]);
        assert_eq!(message_search_queries(&"x".repeat(900))[0].0.len(), MESSAGE_SEARCH_MAX_CHARS);
        assert_eq!(urlencoding_simple("a&profile=b#c"), "a%26profile%3Db%23c");
    }

    #[tokio::test]
    async fn a_host_that_cannot_search_messages_says_so_and_a_failing_one_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let (origin, _, server) = answering_gateway(404, json!({ "detail": "Session not found" })).await;
        let (state, _) = native_fixture(&dir, origin);
        let mut cfg = state.snapshot_config().unwrap();
        assert!(!search_messages(&state, &cfg, "alpha", "white flash").await.unwrap().supported);
        server.abort();

        let (origin, seen, server) = answering_gateway(500, json!({ "detail": "Search failed" })).await;
        let (state, _) = native_fixture(&dir, origin);
        assert!(search_messages(&state, &cfg, "alpha", "white flash").await.is_err());

        // The older HTTP API has no such route, so nothing is asked.
        let asked = seen.lock().unwrap().len();
        cfg.hosts[0].session_connection = crate::config::SessionConnection::Api;
        assert!(!search_messages(&state, &cfg, "alpha", "white flash").await.unwrap().supported);
        assert_eq!(seen.lock().unwrap().len(), asked);
        server.abort();
    }

    #[tokio::test]
    async fn a_job_id_never_leaves_the_jobs_route() {
        use std::sync::atomic::Ordering;
        use std::sync::Arc;

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let log = Arc::clone(&seen);
        let app = axum::Router::new().fallback(
            move |method: axum::http::Method, uri: axum::http::Uri| {
                log.lock().unwrap().push(format!("{method} {uri}"));
                async { axum::Json(json!({})) }
            },
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let dir = tempfile::tempdir().unwrap();
        let (state, tickets) = native_fixture(&dir, origin);
        let cfg = state.snapshot_config().unwrap();
        let body = json!({ "name": "Nightly check" });

        for (method, id, action, native, api) in [
            (Method::POST, None, None, "POST /api/cron/jobs", "POST /api/jobs"),
            (Method::PATCH, Some("job-1"), None, "PUT /api/cron/jobs/job-1", "PATCH /api/jobs/job-1"),
            (Method::DELETE, Some("job-1"), None, "DELETE /api/cron/jobs/job-1", "DELETE /api/jobs/job-1"),
            (Method::POST, Some("job-1"), Some("pause"), "POST /api/cron/jobs/job-1/pause", "POST /api/jobs/job-1/pause"),
            (Method::POST, Some("job-1"), Some("resume"), "POST /api/cron/jobs/job-1/resume", "POST /api/jobs/job-1/resume"),
            (Method::POST, Some("job-1"), Some("run"), "POST /api/cron/jobs/job-1/trigger", "POST /api/jobs/job-1/run"),
            // What a URL would read as something else stays part of the id.
            (Method::PATCH, Some("a b?c#d"), None, "PUT /api/cron/jobs/a%20b%3Fc%23d", "PATCH /api/jobs/a%20b%3Fc%23d"),
            (Method::PATCH, Some("%2e%2e"), None, "PUT /api/cron/jobs/%252e%252e", "PATCH /api/jobs/%252e%252e"),
            (Method::PATCH, Some(".\t."), None, "PUT /api/cron/jobs/.%09.", "PATCH /api/jobs/.%09."),
        ] {
            seen.lock().unwrap().clear();
            job_action_native(&state, &cfg, "alpha", method.clone(), id, action, Some(&body))
                .await
                .unwrap()
                .expect("a local agent is reached over the session connection");
            state.gateway.job_action(&cfg, "alpha", method, id, action, Some(&body)).await.unwrap();
            assert_eq!(*seen.lock().unwrap(), [format!("{native}?profile=default"), api.to_string()]);
        }

        seen.lock().unwrap().clear();
        tickets.store(0, Ordering::SeqCst);
        for id in ["", ".", "..", "../../config", "../../config#", "..\\..\\config", "job-1/run", "/"] {
            for (method, action) in [
                (Method::PATCH, None),
                (Method::DELETE, None),
                (Method::POST, Some("pause")),
                (Method::POST, Some("run")),
            ] {
                let native =
                    job_action_native(&state, &cfg, "alpha", method.clone(), Some(id), action, Some(&body)).await;
                assert_eq!(native.unwrap_err(), "Invalid job id.", "{id:?}");
                let api = state.gateway.job_action(&cfg, "alpha", method, Some(id), action, Some(&body)).await;
                assert!(api.unwrap_err().to_string().contains("Invalid job id."), "{id:?}");
            }
            // The routes of sessions and sign-ins have the same rule.
            let refused = [
                get_session_native(&state, &cfg, "alpha", id).await.err(),
                get_session_messages_native(&state, &cfg, "alpha", id, None, None, None).await.err(),
                start_provider_login_native(&state, &cfg, "alpha", id).await.err(),
                poll_provider_login_native(&state, &cfg, "alpha", "demo", id).await.err(),
                cancel_provider_login_native(&state, &cfg, "alpha", id).await.err(),
            ];
            for (call, error) in refused.into_iter().enumerate() {
                let message = error.unwrap_or_default();
                assert!(message.starts_with("Invalid ") && message.ends_with(" id."), "{id:?} {call}: {message}");
            }
        }
        assert_eq!(tickets.load(Ordering::SeqCst), 0, "no ticket is asked for");
        assert!(seen.lock().unwrap().is_empty(), "nothing reaches the gateway");
        server.abort();
    }

    #[test]
    fn an_id_stays_one_segment_of_a_url() {
        assert_eq!(path_segment("session", "20260102_030405_ab12cd").unwrap(), "20260102_030405_ab12cd");
        assert_eq!(path_segment("run", "link:1 2?#%2e%2e").unwrap(), "link%3A1%202%3F%23%252e%252e");
        for id in ["", ".", "..", "a/b", "..\\b", "../../v1/runs"] {
            assert_eq!(path_segment("session", id).unwrap_err(), "Invalid session id.", "{id:?}");
            assert!(build_session_messages_path(id, None, None, None, None).is_err(), "{id:?}");
        }
    }

    #[test]
    fn session_messages_path_always_requests_latest_order() {
        assert_eq!(
            build_session_messages_path("local-1", None, Some(200), None, None).unwrap(),
            "/api/sessions/local-1/messages?order=latest&include_compacted=true&limit=200"
        );
        assert_eq!(
            build_session_messages_path("local-1", Some("worker"), Some(200), Some(0), None).unwrap(),
            "/api/sessions/local-1/messages?order=latest&include_compacted=true&profile=worker&limit=200"
        );
        assert_eq!(
            build_session_messages_path("local-1", Some("worker"), Some(50), Some(200), None).unwrap(),
            "/api/sessions/local-1/messages?order=latest&include_compacted=true&profile=worker&limit=50&offset=200"
        );
        assert_eq!(
            build_session_messages_path(
                "local-1",
                Some("worker"),
                Some(200),
                Some(50),
                Some("cur+1/2=")
            )
            .unwrap(),
            "/api/sessions/local-1/messages?order=latest&include_compacted=true&profile=worker&limit=200&before_cursor=cur%2B1%2F2%3D"
        );
    }

    #[test]
    fn sessions_list_query_uses_recent_order_and_archive_scopes() {
        let default_q = SessionListQuery {
            limit: Some(100),
            ..SessionListQuery::default()
        };
        assert_eq!(
            build_sessions_query_with(None, &default_q, "exclude", Some(0)),
            "/api/sessions?archived=exclude&order=recent&limit=100"
        );
        assert_eq!(
            build_sessions_query_with(None, &default_q, "exclude", Some(100)),
            "/api/sessions?archived=exclude&order=recent&limit=100&offset=100"
        );
        assert_eq!(
            build_sessions_query_with(Some("worker"), &default_q, "only", None),
            "/api/sessions?archived=only&order=recent&profile=worker&limit=100"
        );
        let filtered_q = SessionListQuery {
            limit: Some(50),
            offset: Some(0),
            source: Some("api_server".to_string()),
            title: Some("demo".to_string()),
            include_hidden: Some(true),
            include_children: None,
        };
        assert_eq!(
            build_sessions_query(Some("worker"), &filtered_q),
            "/api/sessions?archived=include&order=recent&profile=worker&limit=50&offset=0&source=api_server&search=demo&include_hidden=true"
        );
    }

    #[test]
    fn merge_subagent_rosters_overlays_live_state_and_preserves_order() {
        let historical = vec![
            json!({
                "subagent_id": "sub-1",
                "child_session_id": "child-1",
                "goal": "Check API",
                "model": "model-a",
                "provider": "prov-a",
                "status": "completed",
                "tool_count": 4,
                "input_tokens": 500
            }),
            json!({
                "subagent_id": "sub-2",
                "child_session_id": "child-2",
                "goal": "Check UI",
                "model": "model-b",
                "provider": "prov-b",
                "status": "running",
                "tool_count": 1
            }),
        ];
        let active = vec![
            json!({
                "subagent_id": "sub-2",
                "status": "running",
                "tool_count": 5,
                "last_tool": "read_file",
                "accepting_steer": true
            }),
            json!({
                "subagent_id": "sub-3",
                "goal": "Brand new worker",
                "model": "model-c",
                "status": "queued",
                "accepting_steer": false
            }),
        ];
        let merged = merge_subagent_rosters(&historical, &active);
        assert_eq!(merged.len(), 3);
        assert_eq!(merged[0]["subagentId"], "sub-1");
        assert_eq!(merged[0]["live"], false);
        assert_eq!(merged[1]["subagentId"], "sub-2");
        assert_eq!(merged[1]["live"], true);
        assert_eq!(merged[1]["toolCount"], 5);
        assert_eq!(merged[1]["lastTool"], "read_file");
        assert_eq!(merged[1]["provider"], "prov-b");
        assert_eq!(merged[1]["acceptingSteer"], true);
        assert_eq!(merged[2]["subagentId"], "sub-3");
        assert_eq!(merged[2]["live"], true);
    }

    #[test]
    fn subagent_transcript_params_ask_for_the_latest_page_and_page_back_by_cursor() {
        let first = subagent_transcript_params("sess-1", "sub-1", None, None);
        assert_eq!(
            first,
            json!({
                "session_id": "sess-1",
                "subagent_id": "sub-1",
                "order": "latest",
                "limit": 200,
            })
        );
        // An empty cursor is the first page, not a cursor.
        let blank = subagent_transcript_params("sess-1", "sub-1", Some(50), Some("  "));
        assert!(blank.get("cursor").is_none());
        assert_eq!(blank["limit"], 50);

        // An older page keeps the order its cursor was issued for.
        let older = subagent_transcript_params("sess-1", "sub-1", Some(50), Some("cursor-abc"));
        assert_eq!(older["order"], "latest");
        assert_eq!(older["cursor"], "cursor-abc");

        // The gateway refuses a limit outside 1..=500.
        assert_eq!(
            subagent_transcript_params("sess-1", "sub-1", Some(0), None)["limit"],
            1
        );
        assert_eq!(
            subagent_transcript_params("sess-1", "sub-1", Some(5000), None)["limit"],
            500
        );

        // Every field sent is one the gateway contract knows.
        let spec = crate::gateway_contract::IRIS_CONTRACT_METHODS
            .iter()
            .find(|m| m.method == "session.transcript")
            .expect("session.transcript in the contract manifest");
        for key in older.as_object().unwrap().keys() {
            assert!(
                key == "subagent_id" || spec.required_fields.contains(&key.as_str()),
                "unexpected session.transcript field {key}"
            );
        }
    }

    #[test]
    fn subagent_transcript_rows_keep_tool_calls_reasoning_and_display_content() {
        let rows = vec![
            json!({
                "row_id": 11,
                "role": "user",
                "text": "[wrapped] Check the API",
                "display_content": "Check the API",
                "timestamp": 100.0,
                "display_kind": "steer",
                "display_metadata": { "display_text": "Steer" }
            }),
            json!({
                "row_id": 12,
                "role": "assistant",
                "text": "Looking at the routes.",
                "reasoning": "The routes file is the place to start.",
                "reasoning_content": "Start with routes.",
                "timestamp": 101.0,
                "tool_calls": [{
                    "id": "call-1",
                    "type": "function",
                    "function": { "name": "read_file", "arguments": "{\"path\":\"/workspace/demo-app/routes.py\"}" }
                }]
            }),
            json!({
                "role": "tool",
                "name": "read_file",
                "tool_call_id": "call-1",
                "args": { "path": "/workspace/demo-app/routes.py" },
                "timestamp": 103.5
            }),
        ];
        let messages = map_subagent_transcript_rows(&rows);
        assert_eq!(messages.len(), 3);

        assert_eq!(messages[0]["id"], 11);
        assert_eq!(messages[0]["role"], "user");
        assert_eq!(messages[0]["content"], "[wrapped] Check the API");
        assert_eq!(messages[0]["display_content"], "Check the API");
        assert_eq!(messages[0]["display_kind"], "steer");
        assert_eq!(messages[0]["display_metadata"]["display_text"], "Steer");

        assert_eq!(messages[1]["reasoning"], "The routes file is the place to start.");
        assert_eq!(messages[1]["reasoning_content"], "Start with routes.");
        assert_eq!(messages[1]["timestamp"], 101.0);
        // The call is already named: carried over once, not doubled from the tool row.
        assert_eq!(messages[1]["tool_calls"], rows[1]["tool_calls"]);

        assert_eq!(messages[2]["role"], "tool");
        assert_eq!(messages[2]["tool_name"], "read_file");
        assert_eq!(messages[2]["tool_call_id"], "call-1");
        assert_eq!(messages[2]["timestamp"], 103.5);
        // Absent fields are not invented.
        assert!(messages[2].get("reasoning").is_none());
        assert!(messages[2].get("display_content").is_none());
        assert!(messages[2].get("tool_calls").is_none());
    }

    #[test]
    fn subagent_transcript_tool_rows_give_their_call_to_the_assistant_message() {
        // The gateway's display rows: no `tool_calls` on the assistant row, name and args on
        // the tool row.
        let rows = vec![
            json!({ "row_id": 1, "role": "user", "text": "Check the API", "timestamp": 100.0 }),
            json!({
                "role": "tool",
                "name": "search_files",
                "tool_call_id": "call-0",
                "args": { "pattern": "route" },
                "timestamp": 101.0
            }),
            json!({ "row_id": 3, "role": "assistant", "text": "Reading two files.", "timestamp": 102.0 }),
            json!({
                "role": "tool",
                "name": "read_file",
                "tool_call_id": "call-1",
                "args": { "path": "/workspace/demo-app/a.py" },
                "timestamp": 104.0
            }),
            json!({
                "role": "tool",
                "name": "read_file",
                "tool_call_id": "call-2",
                "timestamp": 105.0
            }),
            json!({ "row_id": 6, "role": "assistant", "text": "Done.", "timestamp": 106.0 }),
        ];
        let messages = map_subagent_transcript_rows(&rows);
        let roles: Vec<&str> = messages
            .iter()
            .map(|m| m["role"].as_str().unwrap())
            .collect();
        assert_eq!(
            roles,
            ["user", "assistant", "tool", "assistant", "tool", "tool", "assistant"]
        );

        // No assistant row before the first tool row: an empty one carries its call.
        assert_eq!(messages[1]["content"], "");
        assert!(messages[1]["timestamp"].is_null());
        assert_eq!(
            messages[1]["tool_calls"],
            json!([{
                "id": "call-0",
                "type": "function",
                "function": { "name": "search_files", "arguments": "{\"pattern\":\"route\"}" }
            }])
        );

        // The assistant row the tool rows follow carries both of their calls.
        assert_eq!(messages[3]["content"], "Reading two files.");
        let calls = messages[3]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["id"], "call-1");
        assert_eq!(
            calls[0]["function"]["arguments"],
            "{\"path\":\"/workspace/demo-app/a.py\"}"
        );
        assert_eq!(calls[1]["id"], "call-2");
        assert_eq!(calls[1]["function"]["arguments"], "{}");

        // The final reply stays the last message and gains no calls.
        assert_eq!(messages[6]["content"], "Done.");
        assert!(messages[6].get("tool_calls").is_none());
    }

    #[test]
    fn subagent_transcript_response_maps_the_page_and_its_cursor() {
        let page = json!({
            "session_id": "sess-1",
            "subagent_id": "sub-1",
            "child_session_id": "child-1",
            "available": true,
            "running": true,
            "next_cursor": "older-page",
            "rows": [{ "row_id": 9, "role": "assistant", "text": "Final answer", "reasoning": "Checked." }]
        });
        let res = subagent_transcript_response("sess-1", "sub-1", &page);
        assert_eq!(res["sessionId"], "sess-1");
        assert_eq!(res["subagentId"], "sub-1");
        assert_eq!(res["childSessionId"], "child-1");
        assert_eq!(res["available"], true);
        assert_eq!(res["running"], true);
        assert_eq!(res["nextCursor"], "older-page");
        assert_eq!(res["messages"][0]["content"], "Final answer");
        assert_eq!(res["messages"][0]["reasoning"], "Checked.");

        // An unknown worker: no rows, no cursor.
        let missing = subagent_transcript_response(
            "sess-1",
            "sub-2",
            &json!({ "available": false, "running": false, "rows": [], "next_cursor": null }),
        );
        assert_eq!(missing["subagentId"], "sub-2");
        assert_eq!(missing["available"], false);
        assert!(missing["nextCursor"].is_null());
        assert!(missing["childSessionId"].is_null());
        assert_eq!(missing["messages"], json!([]));
    }

    struct ApprovalWsConfig {
        live_sessions: Vec<String>,
        bridge_approvals: Option<Value>,
        gate_wave_at: Option<usize>,
        reverse_order_gate: bool,
        fail_sessions: HashSet<String>,
        hang_sessions: HashSet<String>,
        drop_after_approvals: std::sync::atomic::AtomicUsize,
    }

    #[derive(Default)]
    struct ApprovalWsTelemetry {
        session_list_calls: std::sync::atomic::AtomicUsize,
        approval_pending_calls: std::sync::atomic::AtomicUsize,
        cur_inflight: std::sync::atomic::AtomicUsize,
        max_inflight: std::sync::atomic::AtomicUsize,
        hung_inflight: std::sync::atomic::AtomicBool,
        tail_completed_while_hung: std::sync::atomic::AtomicBool,
    }

    fn sample_ws_approvals_payload(sid: &str) -> Value {
        if sid == "live-000" {
            json!({
                "approvals": [
                    { "request_id": "req-000-a", "execution_generation": 1, "tool": "terminal", "command": "echo a", "choices": ["once", "deny"], "timeout_s": 120 },
                    { "tool": "missing_request_id_is_skipped" },
                    { "request_id": "req-000-b", "execution_generation": 2, "tool": "terminal", "command": "echo b", "timeout_s": 0 }
                ]
            })
        } else if sid
            .strip_prefix("live-")
            .and_then(|n| n.parse::<usize>().ok())
            .is_some_and(|n| n % 3 == 0)
        {
            json!({
                "approvals": [
                    { "request_id": format!("req-{sid}"), "execution_generation": 3, "tool": "terminal", "command": format!("echo {sid}"), "description": "Run command", "reason": "Needs check", "timeout_s": 300 }
                ]
            })
        } else {
            json!({ "approvals": [] })
        }
    }

    async fn spawn_approval_ws_fixture(
        dir: &tempfile::TempDir,
        ws_cfg: ApprovalWsConfig,
    ) -> (
        AppState,
        std::sync::Arc<ApprovalWsTelemetry>,
        tokio::task::JoinHandle<()>,
    ) {
        use crate::session_link::ticket_client::{
            DialGrant, DialWsFuture, HostDialer, HttpTicketGrant, MintHttpFuture,
        };
        use crate::session_link::SessionLinks;
        use crate::EventEmitter;
        use futures_util::SinkExt;
        use std::sync::atomic::Ordering;
        use std::sync::Arc;
        use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};
        use tokio_tungstenite::tungstenite::Message;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let ws_url = format!("ws://{addr}/api/ws");
        let http_origin = format!("http://{addr}");
        let ws_cfg = Arc::new(ws_cfg);
        let telemetry = Arc::new(ApprovalWsTelemetry::default());
        let wave_notify = Arc::new(tokio::sync::Notify::new());
        let wave_released = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reverse_notify = Arc::new(tokio::sync::Notify::new());
        let reverse_released = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let drop_seen = Arc::new(std::sync::atomic::AtomicUsize::new(0));

        let cfg_srv = Arc::clone(&ws_cfg);
        let tel_srv = Arc::clone(&telemetry);
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let ws_cfg = Arc::clone(&cfg_srv);
                let telemetry = Arc::clone(&tel_srv);
                let wave_notify = Arc::clone(&wave_notify);
                let wave_released = Arc::clone(&wave_released);
                let reverse_notify = Arc::clone(&reverse_notify);
                let reverse_released = Arc::clone(&reverse_released);
                let drop_seen = Arc::clone(&drop_seen);
                tokio::spawn(async move {
                    #[allow(clippy::result_large_err)]
                    let Ok(sock) = tokio_tungstenite::accept_hdr_async(
                        stream,
                        |_: &Request, mut r: Response| {
                            r.headers_mut().insert(
                                "Sec-WebSocket-Protocol",
                                "hermes-gateway-v1".parse().unwrap(),
                            );
                            Ok(r)
                        },
                    )
                    .await
                    else {
                        return;
                    };
                    let (mut tx, mut rx) = sock.split();
                    let (out, mut outrx) = tokio::sync::mpsc::unbounded_channel::<Option<String>>();
                    let writer = tokio::spawn(async move {
                        while let Some(msg) = outrx.recv().await {
                            match msg {
                                Some(text) => {
                                    if tx.send(Message::text(text)).await.is_err() {
                                        return;
                                    }
                                }
                                None => {
                                    let _ = tx.close().await;
                                    return;
                                }
                            }
                        }
                    });
                    while let Some(Ok(frame)) = rx.next().await {
                        let Message::Text(text) = frame else {
                            continue;
                        };
                        let Ok(req) = serde_json::from_str::<Value>(text.as_str()) else {
                            continue;
                        };
                        let Some(method) = req.get("method").and_then(Value::as_str).map(str::to_string)
                        else {
                            continue;
                        };
                        let id = req.get("id").cloned().unwrap_or(Value::Null);
                        let ws_cfg = Arc::clone(&ws_cfg);
                        let telemetry = Arc::clone(&telemetry);
                        let wave_notify = Arc::clone(&wave_notify);
                        let wave_released = Arc::clone(&wave_released);
                        let reverse_notify = Arc::clone(&reverse_notify);
                        let reverse_released = Arc::clone(&reverse_released);
                        let drop_seen = Arc::clone(&drop_seen);
                        let out = out.clone();
                        tokio::spawn(async move {
                            match method.as_str() {
                                "runtime.describe" => {
                                    let _ = out.send(Some(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": {
                                                "capabilities": ["durable-admission-v1", "event-replay-v1"],
                                                "session_create": { "sources": ["cli", "tui"], "parameters": ["cwd", "title"] }
                                            }
                                        })
                                        .to_string(),
                                    ));
                                }
                                "client.capabilities" => {
                                    let _ = out.send(Some(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": { "ok": true } })
                                            .to_string(),
                                    ));
                                }
                                m if m == bridge_method("approvals") => {
                                    if let Some(val) = &ws_cfg.bridge_approvals {
                                        let _ = out.send(Some(
                                            json!({ "jsonrpc": "2.0", "id": id, "result": val })
                                                .to_string(),
                                        ));
                                    } else {
                                        let _ = out.send(Some(
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": { "code": -32601, "message": "method not found" }
                                            })
                                            .to_string(),
                                        ));
                                    }
                                }
                                "session.list" => {
                                    telemetry.session_list_calls.fetch_add(1, Ordering::SeqCst);
                                    let sessions: Vec<Value> = ws_cfg
                                        .live_sessions
                                        .iter()
                                        .map(|sid| json!({ "session_id": sid, "running": true }))
                                        .collect();
                                    let _ = out.send(Some(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": id,
                                            "result": { "sessions": sessions }
                                        })
                                        .to_string(),
                                    ));
                                }
                                "approval.pending" => {
                                    telemetry.approval_pending_calls.fetch_add(1, Ordering::SeqCst);
                                    let cur =
                                        telemetry.cur_inflight.fetch_add(1, Ordering::SeqCst) + 1;
                                    telemetry.max_inflight.fetch_max(cur, Ordering::SeqCst);

                                    let sid = req["params"]["session_id"]
                                        .as_str()
                                        .unwrap_or("")
                                        .to_string();
                                    let drop_at = ws_cfg.drop_after_approvals.load(Ordering::SeqCst);
                                    if drop_at > 0 {
                                        let seen = drop_seen.fetch_add(1, Ordering::SeqCst) + 1;
                                        if seen == drop_at {
                                            ws_cfg.drop_after_approvals.store(0, Ordering::SeqCst);
                                            telemetry.cur_inflight.fetch_sub(1, Ordering::SeqCst);
                                            let _ = out.send(None);
                                            return;
                                        }
                                    }
                                    if let Some(target) = ws_cfg.gate_wave_at {
                                        if !wave_released.load(Ordering::SeqCst) {
                                            if cur >= target {
                                                wave_released.store(true, Ordering::SeqCst);
                                                wave_notify.notify_waiters();
                                            } else {
                                                let notified = wave_notify.notified();
                                                if !wave_released.load(Ordering::SeqCst) {
                                                    let _ = tokio::time::timeout(
                                                        Duration::from_millis(150),
                                                        notified,
                                                    )
                                                    .await;
                                                }
                                            }
                                        }
                                    }
                                    let mut release_reverse_after_send = false;
                                    if ws_cfg.reverse_order_gate {
                                        let last_sid = ws_cfg
                                            .live_sessions
                                            .last()
                                            .map(String::as_str)
                                            .unwrap_or("");
                                        if sid == last_sid {
                                            release_reverse_after_send = true;
                                        } else if !reverse_released.load(Ordering::SeqCst) {
                                            let notified = reverse_notify.notified();
                                            if !reverse_released.load(Ordering::SeqCst) {
                                                let _ = tokio::time::timeout(
                                                    Duration::from_millis(250),
                                                    notified,
                                                )
                                                .await;
                                            }
                                        }
                                    }
                                    if ws_cfg.hang_sessions.contains(&sid) {
                                        telemetry.hung_inflight.store(true, Ordering::SeqCst);
                                        tokio::time::sleep(Duration::from_millis(4_600)).await;
                                        telemetry.hung_inflight.store(false, Ordering::SeqCst);
                                        telemetry.cur_inflight.fetch_sub(1, Ordering::SeqCst);
                                        return;
                                    }
                                    let last_sid = ws_cfg
                                        .live_sessions
                                        .last()
                                        .map(String::as_str)
                                        .unwrap_or("");
                                    if sid == last_sid
                                        && telemetry.hung_inflight.load(Ordering::SeqCst)
                                    {
                                        telemetry
                                            .tail_completed_while_hung
                                            .store(true, Ordering::SeqCst);
                                    }
                                    telemetry.cur_inflight.fetch_sub(1, Ordering::SeqCst);
                                    if ws_cfg.fail_sessions.contains(&sid) {
                                        let _ = out.send(Some(
                                            json!({
                                                "jsonrpc": "2.0",
                                                "id": id,
                                                "error": { "code": -32000, "message": "session unavailable" }
                                            })
                                            .to_string(),
                                        ));
                                        return;
                                    }
                                    let payload = sample_ws_approvals_payload(&sid);
                                    let _ = out.send(Some(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": payload })
                                            .to_string(),
                                    ));
                                    if release_reverse_after_send {
                                        reverse_released.store(true, Ordering::SeqCst);
                                        reverse_notify.notify_waiters();
                                    }
                                }
                                _ => {
                                    let _ = out.send(Some(
                                        json!({ "jsonrpc": "2.0", "id": id, "result": {} })
                                            .to_string(),
                                    ));
                                }
                            }
                        });
                    }
                    writer.abort();
                });
            }
        });

        struct WsDialer {
            ws_url: String,
            http_origin: String,
        }
        impl HostDialer for WsDialer {
            fn dial_ws(&self) -> DialWsFuture {
                let url = self.ws_url.clone();
                Box::pin(async move {
                    Ok(DialGrant {
                        url,
                        protocols: vec!["hermes-gateway-v1".into(), "t.x".into()],
                        api_origin: None,
                        instance_id: None,
                        code_sha: None,
                        probe_succeeded: true,
                        multiplexed: true,
                    })
                })
            }
            fn mint_http(&self, _profile: Option<String>) -> MintHttpFuture {
                let api_origin = self.http_origin.clone();
                Box::pin(async move {
                    Ok(HttpTicketGrant { api_origin, ticket: "t-1".into(), expires_in: 30 })
                })
            }
            fn probe_succeeded(&self) -> bool {
                true
            }
            fn invalidate_channel(&self) {}
        }

        let mut state = crate::media_stream::tests::fixture(dir, &http_origin);
        state.links = Arc::new(SessionLinks::with_dialer_factory(
            EventEmitter::for_channel(state.web_events.clone()),
            Arc::new(move |_, _| {
                Arc::new(WsDialer {
                    ws_url: ws_url.clone(),
                    http_origin: http_origin.clone(),
                })
            }),
        ));
        let cfg = state.snapshot_config().unwrap();
        state
            .links
            .host_link(&cfg, &cfg.hosts[0].id)
            .unwrap()
            .ensure_connected()
            .await
            .unwrap();
        (state, telemetry, server)
    }

    #[tokio::test]
    async fn ws_pending_approvals_polls_concurrently_within_cap_and_preserves_order() {
        use std::sync::atomic::Ordering;

        let dir = tempfile::tempdir().unwrap();
        let live_sessions: Vec<String> = (0..30).map(|i| format!("live-{i:03}")).collect();
        let (state, telemetry, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions,
                bridge_approvals: None,
                gate_wave_at: Some(APPROVAL_POLL_CONCURRENCY),
                reverse_order_gate: false,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let approvals = list_pending_approvals_hybrid(&state, &cfg).await;
        server.abort();

        assert_eq!(telemetry.session_list_calls.load(Ordering::SeqCst), 1);
        assert_eq!(telemetry.approval_pending_calls.load(Ordering::SeqCst), 30);
        let peak = telemetry.max_inflight.load(Ordering::SeqCst);
        assert!(
            peak > 1,
            "expected concurrent approval.pending RPCs, got peak in-flight {peak}"
        );
        assert!(
            peak <= APPROVAL_POLL_CONCURRENCY,
            "peak in-flight {peak} exceeded cap {APPROVAL_POLL_CONCURRENCY}"
        );
        assert_eq!(peak, APPROVAL_POLL_CONCURRENCY);

        let ids: Vec<(String, String)> = approvals
            .iter()
            .map(|a| (a.session_id.clone(), a.request_id.clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("live-000".into(), "req-000-a".into()),
                ("live-000".into(), "req-000-b".into()),
                ("live-003".into(), "req-live-003".into()),
                ("live-006".into(), "req-live-006".into()),
                ("live-009".into(), "req-live-009".into()),
                ("live-012".into(), "req-live-012".into()),
                ("live-015".into(), "req-live-015".into()),
                ("live-018".into(), "req-live-018".into()),
                ("live-021".into(), "req-live-021".into()),
                ("live-024".into(), "req-live-024".into()),
                ("live-027".into(), "req-live-027".into()),
            ]
        );
        assert_eq!(approvals[0].choices, vec!["once", "deny"]);
        assert_eq!(approvals[0].timeout_seconds, Some(120.0));
        assert_eq!(approvals[1].choices, vec!["once", "session", "deny"]);
        assert_eq!(approvals[1].timeout_seconds, None);
        assert_eq!(approvals[2].timeout_seconds, Some(300.0));
    }

    #[tokio::test]
    async fn ws_pending_approvals_preserves_deterministic_order_when_replies_arrive_out_of_order() {
        let dir = tempfile::tempdir().unwrap();
        let live_sessions: Vec<String> = (0..10).map(|i| format!("live-{i:03}")).collect();
        let (state, _, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions,
                bridge_approvals: None,
                gate_wave_at: None,
                reverse_order_gate: true,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let approvals = list_pending_approvals_hybrid(&state, &cfg).await;
        server.abort();

        let ids: Vec<(String, String)> = approvals
            .iter()
            .map(|a| (a.session_id.clone(), a.request_id.clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("live-000".into(), "req-000-a".into()),
                ("live-000".into(), "req-000-b".into()),
                ("live-003".into(), "req-live-003".into()),
                ("live-006".into(), "req-live-006".into()),
                ("live-009".into(), "req-live-009".into()),
            ]
        );
    }

    #[tokio::test]
    async fn ws_pending_approvals_isolates_failing_and_timed_out_sessions_without_head_of_line_blocking() {
        use std::sync::atomic::Ordering;

        let dir = tempfile::tempdir().unwrap();
        let live_sessions: Vec<String> = (0..20).map(|i| format!("live-{i:03}")).collect();
        let (state, telemetry, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions,
                bridge_approvals: None,
                gate_wave_at: None,
                reverse_order_gate: false,
                fail_sessions: HashSet::from(["live-003".to_string()]),
                hang_sessions: HashSet::from(["live-000".to_string()]),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let approvals = list_pending_approvals_hybrid(&state, &cfg).await;
        server.abort();

        let ids: Vec<(String, String)> = approvals
            .iter()
            .map(|a| (a.session_id.clone(), a.request_id.clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("live-006".into(), "req-live-006".into()),
                ("live-009".into(), "req-live-009".into()),
                ("live-012".into(), "req-live-012".into()),
                ("live-015".into(), "req-live-015".into()),
                ("live-018".into(), "req-live-018".into()),
            ]
        );
        assert!(
            telemetry.tail_completed_while_hung.load(Ordering::SeqCst),
            "expected tail session beyond concurrency cap to finish while live-000 was still hung"
        );
        let peak = telemetry.max_inflight.load(Ordering::SeqCst);
        assert!(peak > 1 && peak <= APPROVAL_POLL_CONCURRENCY, "peak={peak}");
    }

    #[tokio::test]
    async fn ws_pending_approvals_handles_empty_single_session_and_bridge_fast_paths() {
        use std::sync::atomic::Ordering;

        // Empty live list -> zero approval.pending RPCs.
        let dir = tempfile::tempdir().unwrap();
        let (state, telemetry, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions: Vec::new(),
                bridge_approvals: None,
                gate_wave_at: None,
                reverse_order_gate: false,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        assert!(list_pending_approvals_hybrid(&state, &cfg).await.is_empty());
        assert_eq!(telemetry.session_list_calls.load(Ordering::SeqCst), 1);
        assert_eq!(telemetry.approval_pending_calls.load(Ordering::SeqCst), 0);
        server.abort();

        // Single live session -> 1 RPC, exact approvals.
        let dir = tempfile::tempdir().unwrap();
        let (state, telemetry, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions: vec!["live-000".to_string()],
                bridge_approvals: None,
                gate_wave_at: None,
                reverse_order_gate: false,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let one = list_pending_approvals_hybrid(&state, &cfg).await;
        assert_eq!(telemetry.approval_pending_calls.load(Ordering::SeqCst), 1);
        assert_eq!(telemetry.max_inflight.load(Ordering::SeqCst), 1);
        assert_eq!(
            one.iter().map(|a| a.request_id.as_str()).collect::<Vec<_>>(),
            vec!["req-000-a", "req-000-b"]
        );
        server.abort();

        // Bridge plugin installed -> returns bridge payload without session.list or approval.pending.
        let dir = tempfile::tempdir().unwrap();
        let (state, telemetry, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions: vec!["live-000".to_string()],
                bridge_approvals: Some(json!({
                    "approvals": [
                        { "session_id": "cron-1", "request_id": "req-bridge", "tool": "terminal" }
                    ]
                })),
                gate_wave_at: None,
                reverse_order_gate: false,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(0),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let bridged = list_pending_approvals_hybrid(&state, &cfg).await;
        assert_eq!(telemetry.session_list_calls.load(Ordering::SeqCst), 0);
        assert_eq!(telemetry.approval_pending_calls.load(Ordering::SeqCst), 0);
        assert_eq!(bridged.len(), 1);
        assert_eq!(bridged[0].session_id, "cron-1");
        assert_eq!(bridged[0].request_id, "req-bridge");
        server.abort();
    }

    #[tokio::test]
    async fn ws_pending_approvals_recovers_cleanly_after_mid_poll_disconnect() {
        let dir = tempfile::tempdir().unwrap();
        let live_sessions: Vec<String> = (0..15).map(|i| format!("live-{i:03}")).collect();
        let (state, _, server) = spawn_approval_ws_fixture(
            &dir,
            ApprovalWsConfig {
                live_sessions,
                bridge_approvals: None,
                gate_wave_at: None,
                reverse_order_gate: false,
                fail_sessions: HashSet::new(),
                hang_sessions: HashSet::new(),
                drop_after_approvals: std::sync::atomic::AtomicUsize::new(4),
            },
        )
        .await;
        let cfg = state.snapshot_config().unwrap();
        let _during_drop = list_pending_approvals_hybrid(&state, &cfg).await;
        let after_restore = list_pending_approvals_hybrid(&state, &cfg).await;
        server.abort();

        let ids: Vec<(String, String)> = after_restore
            .iter()
            .map(|a| (a.session_id.clone(), a.request_id.clone()))
            .collect();
        assert_eq!(
            ids,
            vec![
                ("live-000".into(), "req-000-a".into()),
                ("live-000".into(), "req-000-b".into()),
                ("live-003".into(), "req-live-003".into()),
                ("live-006".into(), "req-live-006".into()),
                ("live-009".into(), "req-live-009".into()),
                ("live-012".into(), "req-live-012".into()),
            ]
        );
    }
}
